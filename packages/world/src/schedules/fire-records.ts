/** Durable occurrence claims, settlement and the alert outbox. */
import { type Call, type CallRows, type CallTable, NOT_A_RUN, summarize } from '../calltable'
import { type Inbox, warn } from '../inbox'
import type { Store } from '../store'

export interface FireAlert {
  readonly id: string
  readonly text: string
  readonly origin: string
  readonly fire: string
  readonly command: string
  readonly label: 'ws-wake' | 'ws-cron'
  readonly final: boolean
}

/** Persist by id. Return true for a fresh alert, false for an existing
 * receipt. Throw to leave the alert on the row for a later attempt. */
export type FireAlertSink = (alert: FireAlert) => Promise<boolean>

/** Pair runFire and recoverFires with the same session's held inbox.
 * Its durable receipt makes a retry after the turn took the note harmless. */
export function inboxAlerts(inbox: Inbox): FireAlertSink {
  return async ({ text, fire, origin, command, label, final }) =>
    (await inbox.putSchedule(text, { fire, origin, command, label, final })) !== null
}

export interface FireResult {
  readonly state: 'ok' | 'failed' | 'killed' | 'lost' | 'gone' | 'skipped' | 'duplicate' | 'missed'
  readonly exit: number | null
  readonly base: string | null
  readonly commit: string | null
  readonly error: string | null
  readonly missed: number
  readonly outputTail: string
  readonly summary: string
  readonly wake: boolean
}

type Outcome = Omit<FireResult, 'outputTail' | 'wake'>

/** Times here are Unix seconds. Call.started, finished and beat remain milliseconds. */
export interface FireRecord {
  readonly name: string
  readonly due: number
  readonly manual: boolean
  readonly missed: number
  readonly leaseMs: number
  readonly deadline: number
  readonly expires: number
  readonly waitingUntil: number | null
  readonly base: string
  readonly revision: string | null
  readonly command: string
  readonly notify: 'none' | 'fail'
  readonly draft: Outcome | null
  readonly result: Outcome | null
  readonly note: FireAlert | null
}

export type FireCall = Call & { readonly fire: FireRecord }

export function outcome(
  state: FireResult['state'],
  error: string | null,
  missed: number,
  base: string | null = null,
): FireResult {
  return {
    state,
    error,
    missed,
    base,
    exit: null,
    commit: null,
    summary: '',
    outputTail: '',
    wake: false,
  }
}

export function metadata({ outputTail, wake, ...data }: FireResult): Outcome {
  return data
}

function alertFor(
  row: FireCall,
  result: FireResult,
  buffered = '',
  final = false,
): FireAlert | null {
  const { name, notify, command } = row.fire
  const report = notify !== 'none' && ['lost', 'failed', 'missed'].includes(result.state)
  if (!buffered && !report) return null
  const text = report
    ? [buffered, `Schedule ${name} ${result.state}. ${result.error}`, result.outputTail]
        .filter(Boolean)
        .join('\n\n')
    : buffered
  return {
    id: `cron-${row.id}`,
    fire: row.id,
    origin: name,
    command,
    text,
    label: buffered ? 'ws-wake' : 'ws-cron',
    final,
  }
}

function owned(rows: CallRows, id: string, owner: string): FireCall | null {
  const row = rows.calls.get(id)
  return row?.fire && row.owner === owner && row.state === 'running'
    ? { ...row, fire: row.fire }
    : null
}

export async function claim(
  table: CallTable,
  id: string,
  fire: FireRecord,
  refusal: FireResult | null,
  now: number,
) {
  const lease = await table._lease()
  return table.records.change((rows) => {
    for (const [key, expires] of rows.fireClaims ?? []) {
      if (expires < now) rows.fireClaims?.delete(key)
    }
    const existing = rows.calls.get(id)
    if (rows.fireClaims?.has(id) || (existing && existing.state !== 'waiting')) {
      return { result: { result: outcome('duplicate', null, fire.missed), last: null } }
    }
    const overlap = [...rows.calls.values()].some(
      (c) => c.fire?.name === fire.name && c.state === 'running',
    )
    const result = refusal ?? (overlap ? outcome('skipped', 'already running', fire.missed) : null)
    const waiting = fire.waitingUntil !== null
    const settled = result && !waiting
    const row: FireCall = {
      ...NOT_A_RUN,
      ...lease,
      id,
      tool: 'ws-cron',
      summary: summarize(fire.command),
      state: waiting ? 'waiting' : settled ? 'skipped' : 'running',
      started: lease.beat,
      finished: settled ? lease.beat : null,
      error: false,
      fork: null,
      commit: null,
      killRequested: false,
      landing: false,
      detached: false,
      noted: !!settled,
      heard: false,
      scope: null,
      run: null,
      quiet: false,
      fire: { ...fire, result: settled ? metadata(result) : null },
    }
    rows.calls.set(id, row)
    return {
      result: { result, last: rows.lastSuccess?.get(fire.name) ?? null },
      removed: table.trim(rows),
    }
  })
}

// Only before execution. A held one-shot must remain eligible until expiry.
// On a policy read failure the clock can retry an unclaimed recurrence.
export async function releaseUnstarted(table: CallTable, id: string, waitingUntil: number | null) {
  return table.records.change((rows) => {
    const row = owned(rows, id, table.owner)
    if (!row) return { result: false }
    if (waitingUntil === null) rows.calls.delete(id)
    else {
      rows.calls.set(id, {
        ...row,
        state: 'waiting',
        killRequested: false,
        fire: { ...row.fire, waitingUntil },
      })
    }
    return { result: true }
  })
}

/** The draft and output must survive even a crash immediately after commit. */
export async function draft(
  table: CallTable,
  id: string,
  result: FireResult,
  text: string,
  final: boolean,
) {
  return table.records.change((rows) => {
    const row = owned(rows, id, table.owner)
    if (!row) return { result: false }
    const note = alertFor(row, result, text, final)
    rows.calls.set(id, { ...row, fire: { ...row.fire, draft: metadata(result), note } })
    return { result: true, added: new Map([[id, result.outputTail]]) }
  })
}

function settle(
  rows: CallRows,
  row: FireCall,
  result: FireResult,
  note: FireAlert | null,
  fork: string | null,
  finished: number,
) {
  const states = {
    ok: 'done',
    failed: fork ? 'held' : 'failed',
    killed: 'killed',
    lost: 'lost',
    gone: 'skipped',
    skipped: 'skipped',
    missed: 'skipped',
    duplicate: 'skipped',
  } as const
  const call: FireCall = {
    ...row,
    state: states[result.state],
    finished,
    error: result.state === 'failed' || result.state === 'lost',
    fork,
    commit: result.commit,
    noted: note === null,
    fire: { ...row.fire, draft: null, result: metadata(result), note },
  }
  rows.calls.set(row.id, call)
  if (result.state === 'ok') {
    const { name, due } = row.fire
    rows.lastSuccess ??= new Map()
    const last = rows.lastSuccess
    last.set(name, Math.max(last.get(name) ?? due, due))
  }
  return { result: call, added: new Map([[row.id, result.outputTail]]) }
}

export async function finish(
  table: CallTable,
  id: string,
  result: FireResult,
  held: string | null = null,
) {
  return table.records.change((rows) => {
    const row = owned(rows, id, table.owner)
    if (!row) return { result: null }
    const final =
      row.killRequested && !row.landing
        ? outcome('killed', 'fire was killed', row.fire.missed, row.fire.base)
        : result
    // A normal nonzero exit can land its changes and explicit messages.
    // An interrupted or refused landing discards that entire draft.
    const accepted = row.landing && final.exit !== null && held === null
    const note = accepted ? row.fire.note : alertFor(row, final)
    return settle(rows, row, final, note, held, Date.now())
  })
}

export async function deliver(
  table: CallTable,
  row: FireCall,
  alert?: FireAlertSink,
): Promise<boolean> {
  if (!alert || !row.fire.note || !row.fire.result || row.noted) return false
  let fresh: boolean
  try {
    fresh = await alert(row.fire.note)
  } catch {
    return false
  }
  await table.records.change((rows) => {
    const current = rows.calls.get(row.id)
    if (current?.owner === row.owner && current.fire?.result && !current.noted) {
      rows.calls.set(row.id, { ...current, noted: true, fire: { ...current.fire, note: null } })
    }
    return { result: undefined }
  })
  return fresh
}

async function landed(store: Store, session: string, row: FireCall) {
  if (row.landing && row.fire.draft) {
    for await (const commit of store.repo.log({ branch: session }, { firstParent: true })) {
      if (commit.hash === row.fire.base) break
      if (
        commit.info?.tool === 'ws-cron' &&
        commit.info.fire === row.id &&
        commit.info.owner === row.owner
      )
        return commit
    }
  }
  return null
}

/** Keep the latest unresolved fork per schedule, after settling ambiguous lands. */
export async function discardOlderHolds(store: Store, table: CallTable, calls: Call[]) {
  const held = new Set<string>()
  for (const row of [...calls].reverse()) {
    if (!row.fire?.result || (row.state !== 'held' && row.state !== 'lost') || !row.fork) continue
    if (!held.has(row.fire.name)) {
      held.add(row.fire.name)
      continue
    }
    try {
      await store._dropScratch(row.fork)
    } catch (error) {
      warn(`could not remove old schedule fork ${row.fork}`, error)
      continue
    }
    await table.records.change((rows) => {
      const current = rows.calls.get(row.id)
      if (current?.fork === row.fork) rows.calls.set(row.id, { ...current, fork: null })
      return { result: undefined }
    })
  }
}

export interface RecoveryOptions {
  readonly alert?: FireAlertSink
  /** Current Unix seconds for schedule decisions. Leases use the wall clock. */
  readonly now?: number
}

export async function recover(
  store: Store,
  session: string,
  table: CallTable,
  now: number,
  alert?: FireAlertSink,
) {
  await table.reconcile()
  let wake = false
  const calls = await table.calls()
  for (const call of calls) {
    if (!call.fire || call.noted || call.state === 'running') continue
    let row: FireCall = { ...call, fire: call.fire }
    if (!call.fire.result) {
      const waiting = call.state === 'waiting'
      if (waiting && now <= (call.fire.waitingUntil ?? 0)) continue
      const commit = await landed(store, session, row)
      const { draft, missed, base } = row.fire
      const result =
        commit && draft
          ? {
              ...draft,
              commit: commit.hash,
              outputTail: (await table.records.outputs([call.id])).get(call.id) ?? '',
              wake: false,
            }
          : waiting
            ? outcome('missed', 'one-shot expired while paused or held', missed)
            : outcome('lost', 'fire owner stopped renewing its lease', missed, base)
      const note = commit ? row.fire.note : alertFor(row, result)
      const ended = await table.records.change((rows) => {
        const current = rows.calls.get(call.id)
        if (
          current?.owner !== call.owner ||
          current.state !== call.state ||
          !current.fire ||
          current.fire.result
        )
          return { result: null }
        return settle(
          rows,
          { ...current, fire: current.fire },
          result,
          note,
          commit ? null : current.fork,
          commit?.time ? commit.time * 1000 : (current.finished ?? Date.now()),
        )
      })
      if (!ended) continue
      if (commit && row.fork) await store._dropScratch(row.fork)
      row = ended
    }
    wake = (await deliver(table, row, alert)) || wake
  }
  if (calls.some((c) => c.fire && c.fork && (c.state === 'held' || c.state === 'lost'))) {
    await discardOlderHolds(store, table, await table.calls())
  }
  return wake
}

/** Reconcile expired owners, then retry any outstanding alert handoffs. */
export async function recoverFires(
  store: Store,
  session: string,
  options: RecoveryOptions = {},
): Promise<boolean> {
  if (!(await store.exists(session))) return false
  const table = store.calls(session)
  try {
    return await recover(store, session, table, options.now ?? Date.now() / 1000, options.alert)
  } finally {
    table.close()
  }
}
