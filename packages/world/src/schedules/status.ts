import { UnknownBranchError } from '@agex-ts/kvgit'
import type { CallRows, CallTable } from '../calltable'
import { WorldError } from '../errors'
import type { Workspace } from '../workspace'
import type { ScheduleHold, ScheduleSpec } from './definitions'
import type { FireCall, FireResult } from './fire-records'
import { delegate, fireId } from './fires'
import type { ScheduleSnapshot } from './read'
import { DAY } from './zone'

export interface ScheduleStatusOptions {
  /** The same host policy used for dispatch. */
  readonly hold?: ScheduleHold
  /** Unix seconds for next due times and today's counts. Defaults to wall time. */
  readonly now?: number
}

/** An occurrence in the shared call table. All times are Unix seconds. */
export interface ScheduleRun {
  readonly id: string
  readonly name: string
  readonly due: number
  readonly manual: boolean
  readonly state: FireResult['state'] | 'running'
  /** Actual admission time, null for an occurrence that never ran. */
  readonly started: number | null
  readonly finished: number | null
  readonly summary: string
  readonly error: string | null
  readonly outputTail: string
  readonly exit: number | null
  readonly commit: string | null
  readonly base: string
  readonly missed: number
}

export interface ScheduleStatus {
  readonly spec: ScheduleSpec
  readonly state: ScheduleSpec['state'] | 'held' | 'done' | 'running'
  readonly nextDue: number | null
  readonly hold: string | null
  /** Visible even if a pause or hold took effect during the run. */
  readonly running: ScheduleRun | null
  readonly last: ScheduleRun | null
  /** Retained outcomes by schedule name, newest occurrence first. */
  readonly history: readonly ScheduleRun[]
  /** Retained outcomes by state for occurrences due today (UTC). */
  readonly counts: ReadonlyMap<string, number>
}

export interface ScheduleStatusSnapshot extends ScheduleSnapshot {
  readonly schedules: ReadonlyMap<string, ScheduleStatus>
}

export function oneShotSettled(spec: ScheduleSpec, rows: CallRows, now: number) {
  if (spec.at === null || spec.state === 'not enabled here') return false
  const id = fireId(spec.name, spec.at)
  if (rows.fireClaims?.has(id)) return true
  const row = rows.calls.get(id)
  return row ? !!row.fire?.result : now > spec.at + spec.late
}

function run(row: FireCall, outputTail = ''): ScheduleRun {
  const { name, due, manual, base, missed, result } = row.fire
  const state = result?.state ?? 'running'
  const skipped = state === 'skipped' || state === 'missed' || state === 'gone'
  return {
    id: row.id,
    name,
    due,
    manual,
    base,
    missed,
    state,
    started: skipped ? null : row.started / 1000,
    finished: row.finished === null ? null : row.finished / 1000,
    summary: result?.summary ?? '',
    error: result?.error ?? null,
    outputTail,
    exit: result?.exit ?? null,
    commit: result?.commit ?? null,
  }
}

function effective(
  spec: ScheduleSpec,
  rows: CallRows,
  now: number,
  delegated: boolean,
  hold: string | null,
  running: ScheduleRun | null,
): Pick<ScheduleStatus, 'state' | 'nextDue'> {
  if (delegated || spec.state === 'not enabled here')
    return { state: 'not enabled here', nextDue: null }
  if (oneShotSettled(spec, rows, now)) return { state: 'done', nextDue: null }
  if (spec.paused) return { state: 'paused', nextDue: null }
  if (hold !== null) return { state: 'held', nextDue: null }
  const state = running ? 'running' : 'active'
  if (spec.at === null) return { state, nextDue: spec.nextAfter(Math.max(now, spec.since ?? now)) }
  const claimed = running?.id === fireId(spec.name, spec.at)
  return { state, nextDue: claimed || now > spec.at + spec.late ? null : spec.at }
}

async function statuses(
  ws: Workspace,
  table: CallTable,
  snapshot: ScheduleSnapshot,
  now: number,
  policy?: ScheduleHold,
) {
  const rows = await table.records.rows()
  const delegated = await delegate(ws, rows)
  const running = new Map<string, ScheduleRun>()
  const history = new Map<string, FireCall[]>()
  const ids: string[] = []
  for (const row of rows.calls.values()) {
    const { fire } = row
    if (!fire || !snapshot.specs.has(fire.name)) continue
    if (row.state === 'running') running.set(fire.name, run({ ...row, fire }))
    else if (fire.result) {
      const calls = history.get(fire.name) ?? []
      calls.push({ ...row, fire })
      history.set(fire.name, calls)
      ids.push(row.id)
    }
  }

  const outputs = ids.length ? await table.records.outputs(ids) : new Map<string, string>()
  const schedules = new Map<string, ScheduleStatus>()
  for (const [name, spec] of snapshot.specs) {
    const hold = (await policy?.(ws._scheduleHome, spec)) ?? null
    const live = running.get(name) ?? null
    const counts = new Map<string, number>()
    // Catch-up can record the latest run before older misses.
    const runs = (history.get(name) ?? [])
      .reverse()
      .sort((a, b) => b.fire.due - a.fire.due)
      .map((row) => {
        const item = run(row, outputs.get(row.id))
        if (Math.floor(item.due / DAY) === Math.floor(now / DAY))
          counts.set(item.state, (counts.get(item.state) ?? 0) + 1)
        return item
      })
    schedules.set(name, {
      spec,
      ...effective(spec, rows, now, delegated, hold, live),
      hold,
      running: live,
      last: runs[0] ?? null,
      history: runs,
      counts,
    })
  }
  return schedules
}

/** Read committed definitions and retained runtime state without ticking the
 * clock. Retry if the session head moves while reading the shared call rows. */
export async function scheduleStatuses(
  ws: Workspace,
  options: ScheduleStatusOptions = {},
): Promise<ScheduleStatusSnapshot> {
  const now = options.now ?? Date.now() / 1000
  if (!Number.isFinite(new Date(now * 1000).getTime()))
    throw new RangeError('now must be a finite timestamp in the Date range')
  const session = ws._scheduleHome
  const table = ws.store.calls(session)
  try {
    for (let attempt = 0; attempt < 8; attempt++) {
      const snapshot = await ws.store.schedules(session, { root: ws.root })
      if (!snapshot.specs.size) return { ...snapshot, schedules: new Map() }
      const schedules = await statuses(ws, table, snapshot, now, options.hold)
      try {
        if ((await ws.store.repo.branches.get(session)) === snapshot.commit)
          return { ...snapshot, schedules }
      } catch (error) {
        if (!(error instanceof UnknownBranchError)) throw error
      }
    }
    throw new WorldError(`schedule status for ${session} kept changing`)
  } finally {
    table.close()
  }
}
