/** Run one nominal occurrence. The host decides when to call this. */
import { landCall } from '../calls'
import { type CallRows, type CallTable, type LiveCall, summarize } from '../calltable'
import { CallLostError, HeadMovedError, WorldError } from '../errors'
import { FILE_PREFIX, META_PREFIX, fileKey, metaKey } from '../layout'
import { checkSessionName } from '../names'
import { joinPath } from '../path'
import { type SessionDirectory, directoryReader } from '../peers'
import { type Profile, commandFactory, makeCommands } from '../profile'
import { type SessionRunner, Sessions } from '../sessions'
import type { Workspace } from '../workspace'
import { type PeerCommands, sessionsCommand } from '../ws-sessions'
import { type ScheduleHold, type ScheduleSpec, expired } from './definitions'
import {
  type FireRecord,
  type FireResult,
  type RecoveryOptions,
  claim,
  deliver,
  discardOlderHolds,
  draft,
  finish,
  outcome,
  recover,
  releaseUnstarted,
} from './fire-records'
import { DAY } from './zone'

/** Resolve the host's delegation grant for this occurrence. Return null
 * to leave ws-sessions unavailable. Runners must honor cancellation. */
export type ScheduledRunner = (
  home: Workspace,
  spec: ScheduleSpec,
  id: string,
) => SessionRunner | null

/** Resolve the host's directory grant for this occurrence: the
 * sessions `ws-sessions directory` lists to it. Return null for none. A
 * scheduled command is never given `ws-sessions send`. */
export type ScheduledDirectory = (
  home: Workspace,
  spec: ScheduleSpec,
  id: string,
) => SessionDirectory | null

export interface FireOptions extends RecoveryOptions {
  readonly scheduledRunner?: ScheduledRunner
  readonly scheduledDirectory?: ScheduledDirectory
  /** Evaluate host policy on the revision used to run this command. */
  readonly hold?: ScheduleHold
  /** Nominal Unix seconds. Defaults to the latest due occurrence. */
  readonly due?: number
  readonly missed?: number
  /** A separate occurrence at now, allowed even for a paused schedule. */
  readonly manual?: boolean
}

export function fireId(name: string, due: number, manual = false): string {
  checkSessionName(name)
  if (!Number.isSafeInteger(Math.round(due * 1000)))
    throw new RangeError('due must be a finite timestamp')
  return `${(manual ? 'manual:' : '') + name}.${Math.round(due * 1000)}`
}

function admission(
  session: string,
  spec: ScheduleSpec | undefined,
  invalid: string | undefined,
  fire: FireRecord,
  now: number,
) {
  const { due, manual, missed, deadline } = fire
  const skip = (why: string) => outcome('skipped', why, missed)
  const miss = (why: string) => outcome('missed', why, missed)
  if (!spec)
    return invalid
      ? skip(`invalid schedule: ${invalid}`)
      : outcome('gone', 'schedule file is gone', missed)
  if (!manual) {
    if (expired(spec, now)) return skip('schedule has expired')
    if ((spec.at === null && spec.since !== null && due < spec.since) || !spec.matches(due))
      return skip('stale schedule time')
    if (spec.at !== null && now > spec.at + spec.late)
      return miss('one-shot is past its late window')
    if (spec.at === null && now >= due + DAY)
      return miss('scheduled occurrence is more than a day late')
    if (deadline - now < spec.timeout / 2 - 0.001)
      return miss('less than half the timeout remained')
    if (spec.paused) return skip('schedule paused')
  }
  if (spec.home !== session) return skip('not enabled here')
  return null
}

// A delegate can itself have dots in the parent or child name.
export async function delegate(ws: Workspace, rows: CallRows) {
  if (rows.delegate) return true
  // Also recognize delegates created before the child marker was added.
  const name = ws._scheduleHome
  for (let i = name.indexOf('.'); i >= 0; i = name.indexOf('.', i + 1)) {
    const table = ws.store.calls(name.slice(0, i))
    try {
      const child = (await table.children()).get(name)
      if (!child || child.expired) continue
      // A parent keeps old job records after a child is deleted. A new
      // session reusing that name does not descend from the old fork.
      for await (const { info, parents } of ws.store.repo.log(
        { branch: name },
        { firstParent: true },
      )) {
        if (info?.tool === 'fork' && typeof info.parent === 'string') {
          if (info.parent === name.slice(0, i) && (!child.base || parents[0] === child.base))
            return true
          break
        }
      }
    } finally {
      table.close()
    }
  }
  return false
}

function tempPath(ws: Workspace) {
  return ws.root === '/tmp' || ws.root.startsWith('/tmp/') ? '/var/tmp' : '/tmp'
}

function fireProfile(
  ws: Workspace,
  id: string,
  fire: Pick<FireRecord, 'name' | 'due' | 'missed'>,
  last: number | null,
  notes: string[],
): Profile {
  const profile = ws.settings.profile
  const { variables } = profile
  const iso = (seconds: number) => new Date(seconds * 1000).toISOString().replace('.000Z', 'Z')
  const env = {
    TMPDIR: tempPath(ws),
    CRON_ID: fire.name,
    CRON_DUE: iso(fire.due),
    CRON_LAST: last === null ? '' : iso(last),
    CRON_FIRE: `${ws._scheduleHome}/${id}`,
    CRON_MISSED: String(fire.missed),
  }
  const git = profile.commands?.['ws-git']
  return {
    ...profile,
    variables: () => ({ ...(typeof variables === 'function' ? variables() : variables), ...env }),
    commands: {
      ...profile.commands,
      ...(git && {
        'ws-git': commandFactory((world) => {
          const read = makeCommands({ commands: { 'ws-git': git } }, world).get('ws-git')
          return async (ctx) => {
            if (!['log', 'diff', 'show'].includes(ctx.args[0] ?? ''))
              return { exitCode: 1, stderr: 'fires can only use ws-git log, diff, and show' }
            return read?.(ctx)
          }
        }),
      }),
      'ws-wake': async ({ args, stdin }) => {
        const words = args[0] === '--' ? args.slice(1) : args
        if (words.length !== 1)
          return { exitCode: 2, stderr: 'usage: ws-wake TEXT (use - to read stdin)' }
        const text = words[0] === '-' ? stdin.text() : words[0]
        if (text?.trim()) notes.push(text)
        return undefined
      },
    },
  }
}

/** Inspect raw keys so ignored paths and directory replacements cannot bypass the check. */
async function validate(scratch: Workspace, base: string, spec: ScheduleSpec) {
  if (scratch.head === base) return false
  const diff = await scratch.store.repo.diff(base, scratch.head)
  const cron = joinPath(scratch.root, 'cron')
  const own = joinPath(scratch.root, spec.path)
  const final = diff.removed.has(fileKey(own))
  for (const key of [...diff.added, ...diff.removed, ...diff.modified]) {
    const prefix = [FILE_PREFIX, META_PREFIX].find((p) => key.startsWith(p))
    if (!prefix) continue
    const path = key.slice(prefix.length)
    if (path === own && final && diff.removed.has(key)) continue
    if (key === metaKey(cron) && diff.modified.has(key)) continue
    if (path === cron || path.startsWith(`${cron}/`))
      throw new WorldError(`a fire can only remove its own schedule file; tried to change ${path}`)
  }
  return final
}

/** A foreground test sees this call's edits. The fork, output notes and
 * writes are discarded. Nothing is claimed or delivered as an occurrence. */
export async function testSchedule(
  ws: Workspace,
  spec: ScheduleSpec,
  now: number,
  last: number | null,
  signal: AbortSignal,
) {
  const id = fireId(spec.name, now, true)
  const profile = fireProfile(ws, id, { name: spec.name, due: now, missed: 0 }, last, [])
  const options = { ...ws.settings, autocommit: true, profile }
  const branch = await ws.store.scratch(
    ws.ref,
    `${ws.session}.test-${crypto.randomUUID()}`,
    options,
  )
  let scratch = branch
  try {
    await ws._stageTest(branch)
    const base = branch.head
    if (!spec.canWrite) scratch = await ws.store.resolve(branch.ref, options)
    scratch._fireTemp(tempPath(ws), ws._scheduleHome)
    const out = await scratch.terminal(spec.command, { scheduled: true, cwd: ws.root, signal })
    await validate(scratch, base, spec)
    return out
  } finally {
    if (scratch !== branch) await scratch.close()
    await branch.close()
    await ws.store._dropScratch(branch.session)
  }
}

/** Keep delegate answers private until the fire's draft is accepted.
 * A preview takes a separate path and never obtains this grant. */
async function delegatedShell(
  home: Workspace,
  scratch: Workspace,
  table: CallTable,
  live: LiveCall,
  command: string,
  runner: SessionRunner,
  peers: PeerCommands,
  notes: string[],
) {
  const { signal, id } = live
  const fire = {
    id,
    signal,
    replies: new Map<string, import('../sessions').Answer>(),
    collected: new Set<string>(),
  }
  const helper = new Sessions(
    home,
    {
      async run(name, task, opts) {
        const combined = AbortSignal.any([opts.signal, signal])
        combined.throwIfAborted()
        return runner.run(name, task, { ...opts, signal: combined })
      },
    },
    { inbox: table.inbox ?? home.inbox(), calls: table, fire },
  )
  try {
    return await scratch.terminal(command, {
      scheduled: true,
      cwd: home.root,
      signal,
      commands: { 'ws-sessions': sessionsCommand(helper, { signal }, peers) },
    })
  } finally {
    await helper.close()
    if (!signal.aborted)
      for (const [row, answer] of fire.replies) {
        if (answer.status === 'nothing' || fire.collected.has(row)) continue
        notes.push(`Delegate ${answer.branch} (${answer.status})\n${answer.text}`)
      }
  }
}

async function execute(
  ws: Workspace,
  table: CallTable,
  live: LiveCall,
  fire: FireRecord,
  spec: ScheduleSpec,
  last: number | null,
  started: number,
  now: number,
  clock: () => number,
  scheduledRunner?: ScheduledRunner,
  scheduledDirectory?: ScheduledDirectory,
) {
  const { id } = live
  const { base, missed, name } = fire
  const notes: string[] = []
  const options = { ...ws.settings, profile: fireProfile(ws, id, fire, last, notes) }
  const ref = `${ws.session}@${base}`
  let scratch: Workspace | undefined
  let keep = false
  let landing = false
  let timedOut = false
  const left = () => (fire.deadline - now) * 1000 - (performance.now() - started)
  const timeout = () => {
    if (live._kill()) timedOut = true
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  const arm = () => {
    const remaining = left()
    timer = setTimeout(
      remaining > 2147483647 ? arm : timeout,
      Math.max(0, Math.min(2147483647, remaining)),
    )
  }
  arm()
  function lost() {
    // Recovery owns the row and its fork now, as on a worker crash.
    keep = live.fork !== null
    return outcome('lost', 'fire lease lapsed', missed, base)
  }
  function interrupted() {
    if (left() <= 0) timeout()
    return timedOut
      ? outcome('failed', 'fire timed out', missed, base)
      : outcome('killed', 'fire was killed', missed, base)
  }
  try {
    scratch = spec.canWrite
      ? await ws.store.scratch(ref, `${ws.session}.fire-${crypto.randomUUID()}`, options)
      : await ws.store.resolve(ref, options)
    if (spec.canWrite) await live._moved(scratch.session)
    scratch._fireTemp(tempPath(ws), ws.session)
    live._bind(() => scratch?.interrupt())
    // An edit during admission can shorten the window. Keep the pinned
    // command, but never start it past either cutoff.
    let current = spec
    if (!fire.manual && (await ws.store.repo.branches.get(ws.session)) !== base) {
      const revised = (await ws.store.schedules(ws.session, { root: ws.root })).specs.get(name)
      if (revised?.state !== 'active')
        return outcome('skipped', 'schedule was stopped', missed, base)
      current = revised
    }
    const row = await table.get(id)
    if (row.state !== 'running' || row.owner !== table.owner) return lost()
    if (live.killed || row.killRequested || left() <= 0) return interrupted()
    const start = clock()
    if (!fire.manual && (expired(spec, start) || expired(current, start)))
      return outcome('skipped', 'schedule has expired', missed, base)
    const runner = scheduledRunner?.(ws, spec, id)
    const directory = scheduledDirectory?.(ws, spec, id)
    const peers = directory ? { directory: directoryReader(ws, directory) } : {}
    const { signal } = live
    const opts = {
      scheduled: true,
      cwd: ws.root,
      signal,
      ...(directory && {
        commands: { 'ws-sessions': sessionsCommand(null, { signal }, peers) },
      }),
    }
    const out = runner
      ? await delegatedShell(ws, scratch, table, live, fire.command, runner, peers, notes)
      : await scratch.terminal(fire.command, opts)
    if (live.killed || left() <= 0) return interrupted()
    const tail = [out.stdout.trimEnd(), out.stderr.trimEnd()]
      .filter(Boolean)
      .join('\n')
      .slice(-8192)
    const result: FireResult = {
      ...outcome(
        out.exitCode ? 'failed' : 'ok',
        out.exitCode ? `command exited ${out.exitCode}` : null,
        missed,
        base,
      ),
      exit: out.exitCode,
      outputTail: tail,
      summary: summarize(tail.split('\n').at(-1) ?? ''),
    }
    if (scratch.uncommitted) await scratch.commit({ tool: 'ws-cron' })
    const final = await validate(scratch, base, spec)
    for (let attempt = 0; attempt < 8; attempt++) {
      if (scratch.head !== base && ws.uncommitted)
        await ws.commit({ tool: 'land', call: 'ws-cron' })
      const snapshot = await ws.store.schedules(ws.session, { root: ws.root })
      const current = snapshot.specs.get(name)
      if (
        !snapshot.commit ||
        !current ||
        current.home !== ws.session ||
        (current.paused && !(fire.manual && spec.paused))
      ) {
        return outcome('killed', 'schedule was stopped', missed, base)
      }
      const text = [...notes]
      if (notes.length && current.command !== fire.command)
        text.push(`Ran the earlier line: ${fire.command}`)
      if (!(await draft(table, id, result, text.join('\n\n'), final))) return lost()
      if (live.killed || left() <= 0) return interrupted()
      // Claim the draft even without file changes. landCall checks the
      // owner again inside the workspace queue after resolving both refs.
      const verdict = await live._decide()
      if (verdict === 'drop') return interrupted()
      if (verdict === 'hold') return lost()
      if (scratch.head === base) return result
      landing = true
      try {
        const landed = await landCall(ws, 'ws-cron', `${scratch.session}@${base}`, scratch.ref, {
          live,
          expectHead: snapshot.commit,
          info: { fire: id, owner: table.owner, schedule: name, due: fire.due },
        })
        return landed.killed ? interrupted() : { ...result, commit: landed.commit }
      } catch (error) {
        if (error instanceof HeadMovedError) continue
        if (error instanceof CallLostError) return lost()
        keep = true
        if (!(error instanceof WorldError)) throw error
        return { ...result, state: 'failed' as const, error: error.message }
      }
    }
    keep = true
    return { ...result, state: 'failed' as const, error: 'session kept moving during land' }
  } catch (error) {
    // An ambiguous write must be resolved from history by recovery.
    if (landing) throw error
    if (live.killed) return interrupted()
    return outcome('failed', error instanceof Error ? error.message : String(error), missed, base)
  } finally {
    clearTimeout(timer)
    if (scratch) {
      await scratch.close()
      if (!scratch.frozen && !keep) await ws.store._dropScratch(scratch.session)
      if (!keep) live.fork = null
    }
  }
}

export function occurrence(
  name: string,
  spec: ScheduleSpec | undefined,
  base: string,
  due: number,
  now: number,
  missed: number,
  manual = false,
): FireRecord {
  const next = !manual && spec?.at === null ? spec.nextAfter(due) : null
  const deadline = Math.min(
    now + (spec?.timeout ?? 3600),
    next === null ? Number.POSITIVE_INFINITY : next - 0.001,
  )
  return {
    leaseMs: Math.min(90000, (spec?.shortestGapSeconds ?? 180) * 500),
    name,
    due,
    manual,
    missed,
    deadline,
    expires: Math.max(deadline, due + DAY),
    waitingUntil: null,
    base,
    revision: spec?.revision ?? null,
    command: spec?.command ?? '',
    notify: spec?.notify ?? 'none',
    draft: null,
    note: null,
    result: null,
  }
}

/** Atomically claim and run one occurrence on its committed definition.
 * A duplicate may retry an alert, but never executes the command again. */
export async function runFire(
  ws: Workspace,
  name: string,
  options: FireOptions = {},
): Promise<FireResult> {
  const started = performance.now()
  const now = options.now ?? Date.now() / 1000
  const clock =
    options.now === undefined
      ? () => Date.now() / 1000
      : () => now + (performance.now() - started) / 1000
  const manual = options.manual ?? false
  const missed = manual ? 0 : (options.missed ?? 0)
  if (!Number.isSafeInteger(missed) || missed < 0)
    throw new RangeError('missed must be a nonnegative integer')
  if (!Number.isFinite(now)) throw new RangeError('now must be a finite timestamp')
  if (ws.closed || ws.frozen) throw new WorldError('a fire needs an open live workspace')
  const { store, session } = ws
  const release = ws._holdClose()
  const table = store.calls(session, { beatEvery: 10000 })
  try {
    const wake = await recover(store, session, table, now, options.alert)
    const snapshot = await store.schedules(session, { root: ws.root })
    if (snapshot.commit === null) return outcome('gone', 'session is gone', missed)
    const spec = snapshot.specs.get(name)
    const due = manual
      ? now
      : (options.due ?? (spec ? spec.previousAt(now) : Math.floor(now / 60) * 60))
    if (
      due === null ||
      (!manual &&
        options.due === undefined &&
        spec?.at === null &&
        spec.since !== null &&
        due < spec.since)
    ) {
      return { ...outcome('skipped', 'schedule has no due occurrence yet', missed), wake }
    }
    const id = fireId(name, due, manual)
    if (due > now) return { ...outcome('skipped', 'occurrence is not yet due', missed), wake }
    const fire = occurrence(name, spec, snapshot.commit, due, now, missed, manual)
    let refusal = (await delegate(ws, await table.records.rows()))
      ? outcome('skipped', 'delegate sessions cannot run schedules', missed)
      : admission(session, spec, snapshot.errors.get(name)?.message, fire, now)
    let stopped = refusal?.error === 'schedule paused'
    if (!refusal && spec && options.hold) {
      const reason = await options.hold(session, spec)
      if (reason !== null) {
        refusal = outcome('skipped', reason, missed)
        stopped = true
      }
    }
    const until =
      !manual && spec && spec.home === session && spec.at !== null ? spec.at + spec.late : null
    const waitingUntil = stopped ? until : null
    const claimed = await claim(table, id, { ...fire, waitingUntil }, refusal, now)
    if (claimed.result) return { ...claimed.result, wake }
    if (!spec) throw new WorldError('cannot run a missing schedule')
    const live = table.adopt(id, () => {})
    try {
      // A host setting a hold then killing live rows could have seen no
      // row between our first policy read and claim. Now it can see us.
      let reason: string | null = null
      if (options.hold) {
        try {
          reason = await options.hold(session, spec)
        } catch (error) {
          await releaseUnstarted(table, id, until)
          throw error
        }
        if (reason !== null && until !== null) {
          const released = await releaseUnstarted(table, id, until)
          return released
            ? { ...outcome('skipped', reason, missed), wake }
            : { ...outcome('lost', 'fire lease lapsed', missed, fire.base), wake }
        }
      }
      const result =
        reason !== null
          ? outcome('skipped', reason, missed)
          : await execute(
              ws,
              table,
              live,
              fire,
              spec,
              claimed.last,
              started,
              now,
              clock,
              options.scheduledRunner,
              options.scheduledDirectory,
            )
      const row = await finish(table, id, result, live.fork)
      if (!row?.fire.result)
        return { ...outcome('lost', 'fire lease lapsed', missed, fire.base), wake }
      if (row.state === 'held') await discardOlderHolds(store, table, await table.calls())
      return {
        ...result,
        ...row.fire.result,
        wake: (await deliver(table, row, options.alert)) || wake,
      }
    } finally {
      live.forget()
    }
  } finally {
    table.close()
    release()
  }
}
