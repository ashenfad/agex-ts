/** A clock for host-owned live sessions. No timer or model loop. */
import { UnknownBranchError } from '@agex-ts/kvgit'
import type { CallRows, CallTable } from '../calltable'
import { WorldError } from '../errors'
import { warn } from '../inbox'
import { fileKey } from '../layout'
import { joinPath } from '../path'
import { Queue } from '../queue'
import type { Store } from '../store'
import type { Workspace } from '../workspace'
import { type ScheduleHold, type ScheduleSpec, expired } from './definitions'
import { type FireResult, claim, inboxAlerts, outcome, recover } from './fire-records'
import {
  type ScheduledDirectory,
  type ScheduledRunner,
  delegate,
  fireId,
  occurrence,
  runFire,
} from './fires'
import type { ScheduleSnapshot } from './read'
import { DAY } from './zone'

export interface SchedulerOptions {
  /** Optional per-occurrence host grant for scheduled delegation. */
  readonly scheduledRunner?: ScheduledRunner
  /** Optional per-occurrence host grant to list other sessions. */
  readonly scheduledDirectory?: ScheduledDirectory
  /** Concurrent commands on this clock, default 8. */
  readonly maxWorkers?: number
  /** Concurrent commands per session on this clock, default 2. */
  readonly perSession?: number
  /** Supply the same policy as scheduleCommands. */
  readonly hold?: ScheduleHold
  /** A new held note reached this session's shared inbox. */
  readonly onWake?: (session: string) => unknown
}

export interface ScheduledFire {
  readonly session: string
  readonly name: string
  /** Nominal Unix seconds. */
  readonly due: number
  readonly result: Promise<FireResult>
}

type Sessions = Iterable<Workspace> | (() => Iterable<Workspace> | Promise<Iterable<Workspace>>)

interface State {
  snapshot: ScheduleSnapshot
  cursor: number
}

interface Due {
  due: number
  missed: number
  skip?: 'missed' | 'waiting'
}

// Match nontainer's bounded look-back. The interval after the latest
// occurrence can be longer than the one before it, e.g. on Fridays.
function* occurrences(
  spec: ScheduleSpec,
  cursor: number,
  now: number,
  rows: CallRows,
): Generator<Due> {
  if (spec.at !== null) {
    if (spec.at <= now && now <= spec.at + spec.late) yield { due: spec.at, missed: 0 }
    return
  }
  if (expired(spec, now) || spec.since === null || now < cursor) return
  const start = Math.max(cursor, spec.since)
  const latest = spec.previousAt(now)
  if (latest === null || latest <= start) return
  const next = spec.nextAfter(latest)
  const cutoff = now - (next === null ? DAY : Math.min(next - latest, DAY))
  let due = spec.previousAt(latest - 1)
  if (latest < cutoff) {
    yield { due: latest, missed: 0, skip: 'missed' }
  } else {
    let missed = 0
    while (due !== null && due > start && due >= cutoff) {
      const id = fireId(spec.name, due)
      if (!rows.calls.has(id) && !rows.fireClaims?.has(id)) missed++
      due = spec.previousAt(due - 1)
    }
    yield { due: latest, missed }
  }
  for (let i = 0; i < 50 && due !== null && due > start && due >= now - DAY; i++) {
    yield { due, missed: 0, skip: 'missed' }
    due = spec.previousAt(due - 1)
  }
}

async function refresh(ws: Workspace, previous?: ScheduleSnapshot) {
  const { store, session, root } = ws
  if (previous?.commit) {
    const commit = await store.repo.branches.get(session)
    if (previous.commit === commit) return previous
    const dir = fileKey(joinPath(root, 'cron'))
    const diff = await store.repo.diff(previous.commit, commit).catch(() => null)
    if (
      diff &&
      ![...diff.added, ...diff.removed, ...diff.modified].some(
        (key) => key === dir || key.startsWith(`${dir}/`),
      )
    )
      return { ...previous, commit }
  }
  return store.schedules(session, { root })
}

async function reconcile(
  ws: Workspace,
  table: CallTable,
  snapshot: ScheduleSnapshot,
  rows: CallRows,
) {
  for (const row of rows.calls.values()) {
    if (
      row.fire &&
      row.state === 'running' &&
      !row.killRequested &&
      !row.fire.manual &&
      snapshot.specs.get(row.fire.name)?.state !== 'active'
    )
      await table.kill(row.id)
  }
  let wake = false
  for (const error of snapshot.errors.values()) {
    const note = await ws.inbox().putSchedule(`${error.path}: ${error.message}`, {
      origin: error.name,
      fire: `invalid:${error.name}/${error.revision}`,
      label: 'ws-cron',
    })
    if (note) wake = true
  }
  return wake
}

async function candidates(
  session: string,
  snapshot: ScheduleSnapshot,
  rows: CallRows,
  cursor: number,
  now: number,
  hold?: ScheduleHold,
) {
  const jobs: { spec: ScheduleSpec; job: Due }[] = []
  for (const spec of snapshot.specs.values()) {
    if (spec.home !== session || (spec.paused && spec.at === null)) continue
    let held: boolean | undefined
    for (const job of occurrences(spec, cursor, now, rows)) {
      const id = fireId(spec.name, job.due)
      const row = rows.calls.get(id)
      if (rows.fireClaims?.has(id) || (row && row.state !== 'waiting')) continue
      held ??= spec.paused || (await hold?.(session, spec)) != null
      if (held) {
        if (spec.at === null || row) break
        job.skip = 'waiting'
      }
      jobs.push({ spec, job })
    }
  }

  // Reserve workers before recording historical misses.
  return jobs.sort((a, b) => Number(!!a.job.skip) - Number(!!b.job.skip))
}

/** Tick a fixed list of open workspaces or ask the host for the live set
 * each tick. Only one workspace per session on a shared store is needed. */
export class Scheduler {
  readonly #sessions: () => Iterable<Workspace> | Promise<Iterable<Workspace>>
  readonly #options: SchedulerOptions
  readonly #maxWorkers: number
  readonly #perSession: number
  readonly #ticks = new Queue()
  readonly #states = new Map<Workspace, State>()
  readonly #pending = new Map<string, ScheduledFire>()
  #store?: Store
  #closed = false

  constructor(sessions: Sessions, options: SchedulerOptions = {}) {
    if (typeof sessions === 'function') this.#sessions = sessions
    else {
      const fixed = [...sessions]
      this.#sessions = () => fixed
    }
    this.#options = options
    this.#maxWorkers = options.maxWorkers ?? 8
    this.#perSession = options.perSession ?? 2
    for (const limit of [this.#maxWorkers, this.#perSession]) {
      if (!Number.isSafeInteger(limit) || limit < 1)
        throw new RangeError('scheduler limits must be positive integers')
    }
  }

  /** Reconcile and dispatch, without waiting for commands. Time is Unix seconds. */
  async tick(at?: number): Promise<ScheduledFire[]> {
    const now = at ?? Date.now() / 1000
    if (this.#closed) throw new WorldError('scheduler is closed')
    if (!Number.isFinite(new Date(now * 1000).getTime()))
      throw new RangeError('now must be a finite timestamp in the Date range')
    return this.#ticks.run(async () => {
      const sessions = new Map<string, Workspace>()
      for (const ws of await this.#sessions()) {
        if (ws.closed || ws.frozen) continue
        this.#store ??= ws.store
        if (this.#store !== ws.store)
          throw new WorldError('a scheduler needs workspaces from one store')
        sessions.set(ws.session, ws)
      }
      for (const ws of this.#states.keys()) {
        if (sessions.get(ws.session) !== ws) this.#states.delete(ws)
      }
      const fires: ScheduledFire[] = []
      for (const ws of sessions.values()) {
        if (ws.closed) continue
        const table = ws.store.calls(ws.session)
        const release = ws._holdClose()
        try {
          await this.#poll(ws, table, now, fires, at)
        } catch (error) {
          if (error instanceof UnknownBranchError) this.#states.delete(ws)
          else warn(`schedule poll failed for ${ws.session}`, error)
        } finally {
          table.close()
          release()
        }
      }
      return fires
    })
  }

  /** Refuse further ticks and drain already accepted work. Workspaces stay open. */
  async close(): Promise<void> {
    this.#closed = true
    await this.#ticks.run(async () => {
      await Promise.allSettled([...this.#pending.values()].map((fire) => fire.result))
      this.#states.clear()
    })
  }

  #wake(session: string) {
    try {
      Promise.resolve(this.#options.onWake?.(session)).catch((error) =>
        warn('onWake failed', error),
      )
    } catch (error) {
      warn('onWake failed', error)
    }
  }

  async #poll(ws: Workspace, table: CallTable, now: number, fires: ScheduledFire[], at?: number) {
    const { session, store } = ws
    const initial = await table.records.rows()
    if (!(await store.exists(session)) || (await delegate(ws, initial))) {
      this.#states.delete(ws)
      return
    }
    // Establish the first look-back bound before any fallible definition
    // reads. A failed first poll must not silently lose the next minute.
    if (initial.scheduleHeartbeat === undefined) {
      await table.records.change((rows) => {
        rows.scheduleHeartbeat ??= now
        return { result: undefined }
      })
    }
    const before = this.#states.get(ws)
    const snapshot = await refresh(ws, before?.snapshot)
    if (!snapshot.commit) {
      this.#states.delete(ws)
      return
    }
    const inbox = ws.inbox()
    const alert = inboxAlerts(inbox)
    const recovered = await recover(store, session, table, now, alert)
    const rows = await table.records.rows()
    const changed = snapshot.specs !== before?.snapshot.specs
    const invalid = changed && (await reconcile(ws, table, snapshot, rows))
    if (changed || recovered) {
      const pending = await inbox.pending()
      if (
        pending.some(
          (note) =>
            note.hold &&
            !note.final &&
            note.origin != null &&
            !snapshot.specs.has(note.origin) &&
            !snapshot.errors.has(note.origin),
        )
      ) {
        await inbox._withdrawGoneSchedules()
      }
      if ((invalid || recovered) && (await inbox.pending()).some((note) => !note.passive))
        this.#wake(session)
    }

    const cursor = before?.cursor ?? rows.scheduleHeartbeat ?? now
    const jobs = await candidates(session, snapshot, rows, cursor, now, this.#options.hold)

    // Keep the heartbeat before each unclaimed recurrence, even if
    // runFire rejects while another job is being recorded.
    let safe = Math.max(cursor, now)
    for (const fire of this.#pending.values()) {
      if (fire.session === session && !rows.calls.has(fireId(fire.name, fire.due)))
        safe = Math.min(safe, Math.max(cursor, fire.due - 1))
    }
    // A claimed run can still release its row if the second policy
    // check fails. Protect the cursor on every clock until a scratch
    // fork proves admission succeeded, or the run settles (read-only
    // runs have no fork). Manual runs never move the schedule cursor.
    for (const row of rows.calls.values()) {
      if (row.fire && !row.fire.manual && row.state === 'running' && row.fork === null)
        safe = Math.min(safe, Math.max(cursor, row.fire.due - 1))
    }
    for (const { spec, job } of jobs) {
      const { name } = spec
      const { due, missed } = job
      const id = fireId(name, due)
      const key = `${session}/${id}`
      if (this.#pending.has(key)) continue
      const busy =
        this.#pending.size >= this.#maxWorkers ||
        [...this.#pending.values()].filter((f) => f.session === session).length >= this.#perSession
      const skip = job.skip ?? (busy ? 'queue full' : null)
      if (skip) {
        const fire = occurrence(name, spec, snapshot.commit, due, now, missed)
        const waitingUntil = skip === 'waiting' && spec.at !== null ? spec.at + spec.late : null
        const refusal =
          skip === 'missed'
            ? outcome('missed', 'missed while the clock was down', missed)
            : outcome('skipped', skip === 'waiting' ? 'schedule paused or held' : skip, missed)
        const { result } = await claim(table, id, { ...fire, waitingUntil }, refusal, now)
        fires.push({ session, name, due, result: Promise.resolve(result ?? refusal) })
        continue
      }

      if (spec.at === null) safe = Math.min(safe, Math.max(cursor, due - 1))
      const result = runFire(ws, name, {
        due,
        // Let live clocks sample time again after queuing and policy checks.
        ...(at !== undefined && { now: at }),
        missed,
        alert,
        ...(this.#options.hold && { hold: this.#options.hold }),
        ...(this.#options.scheduledRunner && { scheduledRunner: this.#options.scheduledRunner }),
        ...(this.#options.scheduledDirectory && {
          scheduledDirectory: this.#options.scheduledDirectory,
        }),
      })
      const fire = { session, name, due, result }
      this.#pending.set(key, fire)
      fires.push(fire)
      result.then(
        (outcome) => {
          this.#pending.delete(key)
          if (outcome.wake) this.#wake(session)
        },
        () => this.#pending.delete(key),
      )
    }

    if (rows.scheduleHeartbeat === undefined || safe >= rows.scheduleHeartbeat + 60) {
      await table.records.change((current) => {
        current.scheduleHeartbeat = Math.max(current.scheduleHeartbeat ?? safe, safe)
        return { result: undefined }
      })
    }
    this.#states.set(ws, { snapshot, cursor: safe })
  }
}
