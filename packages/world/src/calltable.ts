/**
 * The calls a session's tools run, as every tab and worker on its store
 * sees them.
 *
 * A {@link CallTable} keeps one row per call a loop records with
 * {@link CallTable.start}: its id (`t1`, `t2` and on), the tool, the
 * start of the command, when it started and ended, what became of it,
 * and the output the agent read. A host's stop button calls
 * {@link CallTable.kill}, which stops a running call.
 *
 * Where the rows live is a {@link CallStore}. In memory
 * ({@link MemoryCallStore}, the default) they last as long as the table.
 * In the store's KV ({@link KvCallStore}, opened with
 * `store.calls(session)`) they outlive the page, and every tab and worker
 * opening the session sees the same calls: another one lists them, waits
 * for one and reads its output, and its {@link CallTable.kill} is a
 * request that the table running the call carries out.
 *
 * **Leases.** A running call's row names its `owner` (the table running
 * it) and carries a `beat` the owner renews while the call runs. A
 * shared table that reconciles ({@link CallTable.reconcile}) and finds a
 * call whose beat is older than `orphanAfter` marks it `lost` and, with
 * an inbox, tells the session's agent in a note. Where the platform has
 * Web Locks, the owner holds one named by its token for as long as it
 * lives (`liveness.ts`), and a call whose owner's lock nobody holds is
 * lost at once: a closed or reloaded tab's calls settle without waiting
 * out `orphanAfter`. Reading the table never changes it:
 * {@link CallTable.calls}, {@link CallTable.get} and
 * {@link CallTable.output} are only reads. A table reconciles when it
 * starts a call, kills or waits for one, and on its watcher's beat while
 * it runs calls; a host reconciles on its own for news of calls nobody
 * here is running (on opening a session after a reload, say). The owner
 * is a fencing token: a forked call lands only while its row is still
 * running and still names its owner, so a call that was merely slow
 * lands nothing over the loss.
 *
 * **Turn scopes.** A call a turn starts is recorded under the turn
 * attempt's scope (`turn.scope`) and the turn's run. {@link
 * CallTable.cancel} stops the calls of the scopes it names and closes
 * those scopes, so a call on its way when the stop came is refused
 * (`ScopeClosedError`) and runs nothing. A turn that ends cancelled or
 * interrupted closes its own scope this way; calls of earlier turns are
 * in other scopes and go on. {@link CallTable.unsay} takes back what
 * runs started, for an edit that cuts their turns from the
 * conversation: it stops their calls and closes their scopes, and the
 * agent is never told of them.
 *
 * **Delegates.** Each run of a delegate (`sessions.ts`) is a row too,
 * tool `sessions`, naming the child session it drives, what it was
 * asked and the follow-ups sent to it, and once it answers, how; its
 * answer is its output, and the agent hears it in the row's note.
 * Beside the rows the table keeps a {@link Child} record of each
 * delegate's child: what belongs to the child rather than to one run.
 * A turn's stop reaches its delegates' runs as it reaches its calls.
 */

import type { KVStore } from '@agex-ts/kvgit'
import {
  type Answer,
  type AnswerStatus,
  type Ask,
  type Changed,
  NOTHING_CHANGED,
  killedAnswer,
  leaveUnanswered,
  lostAnswer,
  renderAnswer,
} from './answers'
import { BranchExpiredError, ScopeClosedError, SessionsError, UnknownCallError } from './errors'
import { CALLS_LABEL, type Inbox, warn } from './inbox'
import {
  type Decide,
  type Document,
  KvDocument,
  MemoryDocument,
  compactJson,
  dropPrefixes,
} from './kvdoc'
import { BEAT_EVERY, type Liveness, ORPHAN_AFTER, webLocks } from './liveness'
import type { FireRecord } from './schedules/fire-records'

/** Where a session's shared call table is kept in the store's key-value
 *  store, beside the repository and outside every commit:
 *  `world:calls:<session>/state` and `…/out/<id>`. */
export const CALLS_PREFIX = 'world:calls:'

/** How often, in milliseconds, a table running calls on a shared store
 *  looks for kill requests from other tabs, and interrupts again a
 *  killed call that has not stopped yet. */
export const POLL_EVERY = 500

/** How many finished calls a table keeps, newest first. Running calls,
 *  and calls whose work is held on a scratch session, are kept besides. */
export const KEEP = 100

/** The most of a call's output a table keeps, in characters. */
export const MAX_OUTPUT = 256 * 1024

/** The most of a command a call's summary keeps, in characters. */
export const MAX_SUMMARY = 80

/** How many runs a table remembers turns naming after their calls
 *  started: a workspace has one turn open at a time. */
const BOUND_RUNS = 8

/**
 * The id of the one note that tells of call `callId`, run by the table
 * `owner` names: its end, for a detached call, or its loss. The two
 * share it, so whichever is put first stands (`put({ ifAbsent })`) and
 * the agent hears of a call once. The owner is in it because a memory
 * table numbers its calls from `t1` again after a reload, while a shared
 * inbox remembers a done note's id for a day.
 */
export function noteId(callId: string, owner: string): string {
  return `call-${callId}.${owner}`
}

/**
 * What became of a call:
 *
 * - `waiting`: a paused one-shot can still resume;
 * - `skipped`: a scheduled occurrence did not run;
 * - `running`: it has not ended;
 * - `done`: it ended, and its change (if any) is on the session;
 * - `held`: it ended on a fork, and its change no longer applied to the
 *   session, so it is held on the scratch session `fork` names;
 * - `killed`: {@link CallTable.kill} stopped it; a forked call's change
 *   was dropped;
 * - `failed`: running it threw, so it returned no result;
 * - `lost`: the tab running it ended, or stopped renewing its lease,
 *   before it did.
 */
export type CallState =
  | 'waiting'
  | 'skipped'
  | 'running'
  | 'done'
  | 'held'
  | 'killed'
  | 'failed'
  | 'lost'

/** One call in a {@link CallTable}: plain data. Times are milliseconds
 *  since the epoch. */
export interface Call {
  /** A scheduled occurrence, including any alert still owed. */
  readonly fire?: FireRecord
  /** `t1`, `t2` and on, unique within the session. */
  readonly id: string
  /** The tool that ran it: `terminal`, `run_ts`, one of a loop's own,
   *  or `sessions` (a delegate's run). */
  readonly tool: string
  /** The start of the command or code: its first line, cut short. */
  readonly summary: string
  readonly state: CallState
  readonly started: number
  /** When it ended, or when it was found lost; null while it runs. */
  readonly finished: number | null
  /** Whether its result was an error (a command's non-zero exit, a
   *  thrown error, a change not applied). */
  readonly error: boolean
  /** The commit its change landed as, for a forked call that landed one. */
  readonly commit: string | null
  /** The scratch session it runs on (a forked call), and, once it is
   *  `held` or `lost`, the one holding its work. */
  readonly fork: string | null
  /** The table that runs it, or ran it. */
  readonly owner: string
  /** Whether that owner holds a Web Lock named by its token, so another
   *  table can tell at once that it is gone. */
  readonly locked: boolean
  /** When its owner last renewed its lease. */
  readonly beat: number
  /** Whether a kill was asked for while it ran. */
  readonly killRequested: boolean
  /** Whether its owner claimed the landing of its change (a forked call
   *  at its end): from then on a kill is too late, and a loss found
   *  afterwards can't say whether the change landed. */
  readonly landing: boolean
  /** Whether the call came back to the agent as a stand-in while it
   *  ran, so the agent hears how it ended in a note. Set when the
   *  stand-in goes back: a running call that has it runs on in the
   *  background. */
  readonly detached: boolean
  /** Whether the session's agent was told how the call ended in a note:
   *  a detached call's end, or a lost call's loss. */
  readonly noted: boolean
  /** Whether that note has left the inbox's queue for good (read in a
   *  turn that ended, or taken back). Until then the row is kept, so
   *  unsaying its turn ({@link CallTable.unsay}) can still find the note
   *  and take it back. */
  readonly heard: boolean
  /** The turn attempt it started in (`turn.scope`), which
   *  {@link CallTable.cancel} selects by; null for a call started
   *  outside any turn. */
  readonly scope: string | null
  /** The run of the turn it started in, which {@link CallTable.unsay}
   *  selects by; null outside a turn, or until the turn names its run. */
  readonly run: string | null
  /** Whether the agent is never to be told of it: unsaying its turn
   *  ({@link CallTable.unsay}) withdrew any note about it, and none is
   *  put afterwards. */
  readonly quiet: boolean
  /** For a delegate's run (tool `sessions`): the child session it
   *  drives, whose record is in {@link CallRows.children}; null for
   *  every other call. */
  readonly child: string | null
  /** For a delegate's run: the run's own id, unique across tabs, which
   *  an answer lands under only while the row still names it. */
  readonly childRun: string | null
  /** For a delegate's run: what it was asked, verbatim. */
  readonly task: string
  /** For a delegate's run: the follow-ups sent to it while it ran, and
   *  those the last run never read that it was started to answer
   *  (`carried` into it), each with what became of it. */
  readonly asks: readonly Ask[]
  /** For a delegate's run that answered: how the answer resolved. The
   *  answer itself is the row's output. */
  readonly answered: AnswerStatus | null
  /** For a delegate's run that answered: `session@commit` the answer
   *  came from. */
  readonly ref: string | null
  /** For a delegate's run that answered: the paths the child changed. */
  readonly changed: Changed
  /** For a delegate's run that answered: whether it left work its own
   *  ws-git head does not hold. */
  readonly uncommitted: boolean
}

/** What a row that is no delegate's run holds in the delegate's fields. */
export const NOT_A_RUN = {
  child: null,
  childRun: null,
  task: '',
  asks: [],
  answered: null,
  ref: null,
  changed: NOTHING_CHANGED,
  uncommitted: false,
} as const satisfies Partial<Call>

/** A delegate's child session, as the table that runs its delegate's
 *  runs keeps it: what belongs to the child rather than to one run of
 *  it. Plain data, which `Sessions` gives meaning to. Times are
 *  milliseconds since the epoch. */
export interface Child {
  /** The occurrence that alone may resume this child. */
  readonly fire?: string
  /** The child session: `parent.sleepy-otter`. */
  readonly name: string
  /** The commit the child was forked from: the merge base for its work. */
  readonly base: string | null
  /** The ref the child's answers descend from, for a child forked
   *  somewhere other than the asking session. */
  readonly source: string | null
  /** Where the child was forked from when that was not the asking
   *  session: the fork point as spelled, and the commit it resolved to. */
  readonly origin: readonly [string, string] | null
  /** Whether a sweep spares the child's branch until this is taken back. */
  readonly pinned: boolean
  /** When the child was last asked something, or pinned or un-pinned:
   *  with the end of its last run, where its idle time counts from. */
  readonly touched: number
  /** Whether a sweep took the child's branch. The record stays, so a
   *  later resume is told so. */
  readonly expired: boolean
  /** The turn's run that asked for the child ({@link Call.run}), or that
   *  resumed it once it was unsaid; null for one asked outside a turn.
   *  {@link CallTable.unsay} of that run unsays it. */
  readonly run: string | null
  /** The turn attempt that asked for the child ({@link Call.scope}), so
   *  a run the turn names only later is recorded as {@link run} then, as
   *  it is on the attempt's rows. */
  readonly scope: string | null
  /** Whether an edit cut the run that asked for the child ({@link run}):
   *  as far as the agent knows it never asked for it, so it is not
   *  listed. A resume says it again. */
  readonly unsaid: boolean
}

/** What a {@link CallStore} holds besides outputs: every call by id,
 *  oldest first, the number the next call takes, the scopes
 *  {@link CallTable.cancel} and {@link CallTable.unsay} closed, with
 *  when, and every delegate's child by name, kept as long as the table. */
export interface CallRows {
  /** Persists even when the parent records its delegates in memory only. */
  delegate?: boolean
  /** Occurrence ids retained after trimming, with their expiry in Unix seconds. */
  fireClaims?: Map<string, number>
  /** Last safe scheduler cursor (Unix seconds), shared across clock restarts. */
  scheduleHeartbeat?: number
  /** Last successful due time by schedule (Unix seconds). */
  lastSuccess?: Map<string, number>
  next: number
  readonly calls: Map<string, Call>
  readonly closed: Map<string, number>
  readonly children: Map<string, Child>
}

/** Child `child`'s runs that `rows` still hold, oldest first. */
export function childRuns(rows: CallRows, child: string): Call[] {
  return [...rows.calls.values()]
    .filter((call) => call.child === child)
    .sort((a, b) => numberOf(a) - numberOf(b))
}

/** Child `child`'s latest run in `rows`, or null when no row names it. */
export function latestRun(rows: CallRows, child: string): Call | null {
  let found: Call | null = null
  for (const call of rows.calls.values()) {
    if (call.child === child && (found === null || numberOf(call) > numberOf(found))) found = call
  }
  return found
}

/** A change to a table's rows (a copy it may edit in place), with the
 *  outputs it adds by id and the ids whose outputs it removes. */
export type CallChange<R> = Decide<CallRows, string, R>

/**
 * Where a {@link CallTable} keeps its rows and the calls' outputs: the
 * seam for a backend of an embedder's own. `change(decide)` runs
 * `decide` on a copy of the rows and keeps the result atomically,
 * deciding again when another writer got there first; reads through
 * one store object come after the changes it was asked for before them.
 */
export interface CallStore {
  /** Whether other tabs and workers see the same rows. */
  readonly shared: boolean
  rows(): Promise<CallRows>
  outputs(ids: Iterable<string>): Promise<Map<string, string>>
  change<R>(decide: CallChange<R>): Promise<R>
}

const copyRows = (rows: CallRows): CallRows => ({
  next: rows.next,
  ...(rows.delegate && { delegate: true }),
  ...(rows.fireClaims && { fireClaims: new Map(rows.fireClaims) }),
  ...(rows.scheduleHeartbeat !== undefined && { scheduleHeartbeat: rows.scheduleHeartbeat }),
  ...(rows.lastSuccess && { lastSuccess: new Map(rows.lastSuccess) }),
  calls: new Map(rows.calls),
  closed: new Map(rows.closed),
  children: new Map(rows.children),
})

const emptyRows = (): CallRows => ({
  next: 1,
  calls: new Map(),
  closed: new Map(),
  children: new Map(),
})

/** The order calls started in: `t12` is 12. */
function numberOf(call: Call): number {
  return Number(call.id.slice(1))
}

/** A {@link CallStore} in memory: the default. */
export class MemoryCallStore implements CallStore {
  readonly shared = false
  readonly #doc: Document<CallRows, string> = new MemoryDocument<CallRows, string>(
    emptyRows(),
    copyRows,
  )

  rows(): Promise<CallRows> {
    return this.#doc.state()
  }

  outputs(ids: Iterable<string>): Promise<Map<string, string>> {
    return this.#doc.bodies(ids)
  }

  change<R>(decide: CallChange<R>): Promise<R> {
    return this.#doc.change(decide)
  }
}

const STATES: readonly CallState[] = [
  'waiting',
  'skipped',
  'running',
  'done',
  'held',
  'killed',
  'failed',
  'lost',
]

/** A row as stored: a call that is no delegate's run leaves the
 *  delegate's fields out. */
function encodeCall(call: Call): Record<string, unknown> {
  if (call.child !== null) return { ...call }
  const { child, childRun, task, asks, answered, ref, changed, uncommitted, ...plain } = call
  return plain
}

function encodeRows(rows: CallRows): Uint8Array {
  return compactJson({
    v: 1,
    next: rows.next,
    ...(rows.delegate && { delegate: true }),
    ...(rows.fireClaims?.size && { fireClaims: [...rows.fireClaims] }),
    scheduleHeartbeat: rows.scheduleHeartbeat,
    ...(rows.lastSuccess?.size && { lastSuccess: [...rows.lastSuccess] }),
    calls: [...rows.calls.values()].map(encodeCall),
    closed: Object.fromEntries(rows.closed),
    children: [...rows.children.values()],
  })
}

function decodeRows(raw: Uint8Array): CallRows {
  const data = JSON.parse(new TextDecoder().decode(raw)) as {
    next: number
    delegate?: boolean
    fireClaims?: [string, number][]
    scheduleHeartbeat?: number
    lastSuccess?: [string, number][]
    calls: Record<string, unknown>[]
    closed?: Record<string, unknown>
    children?: Record<string, unknown>[]
  }
  const calls = new Map<string, Call>()
  for (const c of data.calls) {
    const call = decodeCall(c)
    calls.set(call.id, call)
  }
  const closed = new Map(Object.entries(data.closed ?? {}).map(([k, at]) => [k, Number(at)]))
  const children = new Map<string, Child>()
  for (const c of data.children ?? []) {
    const child = decodeChild(c)
    children.set(child.name, child)
  }
  return {
    next: Number(data.next),
    ...(data.delegate && { delegate: true }),
    calls,
    closed,
    children,
    ...(data.fireClaims && { fireClaims: new Map(data.fireClaims) }),
    ...(typeof data.scheduleHeartbeat === 'number' && {
      scheduleHeartbeat: data.scheduleHeartbeat,
    }),
    ...(data.lastSuccess && { lastSuccess: new Map(data.lastSuccess) }),
  }
}

function decodeChild(c: Record<string, unknown>): Child {
  const str = (v: unknown) => (typeof v === 'string' ? v : null)
  if (typeof c.name !== 'string') {
    throw new TypeError(`a child record doesn't read as one: ${JSON.stringify(c.name)}`)
  }
  const origin = Array.isArray(c.origin) ? [String(c.origin[0]), String(c.origin[1])] : null
  return {
    name: c.name,
    ...(typeof c.fire === 'string' && { fire: c.fire }),
    base: str(c.base),
    source: str(c.source),
    origin: origin as readonly [string, string] | null,
    pinned: c.pinned === true,
    touched: Number(c.touched ?? 0),
    expired: c.expired === true,
    run: str(c.run),
    scope: str(c.scope),
    unsaid: c.unsaid === true,
  }
}

function decodeAsk(a: Record<string, unknown>): Ask {
  return {
    id: String(a.id),
    task: String(a.task ?? ''),
    state: a.state as Ask['state'],
    asked: Number(a.asked ?? 0),
    run: String(a.run ?? ''),
  }
}

function decodeChanged(c: unknown): Changed {
  const paths = (v: unknown) => (Array.isArray(v) ? v.map(String) : [])
  const data = (c ?? {}) as { seed?: unknown; elsewhere?: unknown }
  return { seed: paths(data.seed), elsewhere: paths(data.elsewhere) }
}

function decodeCall(c: Record<string, unknown>): Call {
  const str = (v: unknown) => (typeof v === 'string' ? v : null)
  if (typeof c.id !== 'string' || !STATES.includes(c.state as CallState)) {
    throw new TypeError(`a call row doesn't read as one: ${JSON.stringify([c.id, c.state])}`)
  }
  return {
    id: c.id,
    ...(c.fire !== undefined && { fire: c.fire as FireRecord }),
    tool: String(c.tool ?? ''),
    summary: String(c.summary ?? ''),
    state: c.state as CallState,
    started: Number(c.started),
    finished: typeof c.finished === 'number' ? c.finished : null,
    error: c.error === true,
    commit: str(c.commit),
    fork: str(c.fork),
    owner: String(c.owner ?? ''),
    locked: c.locked === true,
    beat: Number(c.beat ?? 0),
    killRequested: c.killRequested === true,
    landing: c.landing === true,
    detached: c.detached === true,
    noted: c.noted === true,
    heard: c.heard === true,
    scope: str(c.scope),
    run: str(c.run),
    quiet: c.quiet === true,
    child: str(c.child),
    childRun: str(c.childRun),
    task: String(c.task ?? ''),
    asks: Array.isArray(c.asks) ? c.asks.map((a) => decodeAsk(a as Record<string, unknown>)) : [],
    answered: str(c.answered) as AnswerStatus | null,
    ref: str(c.ref),
    changed: decodeChanged(c.changed),
    uncommitted: c.uncommitted === true,
  }
}

/** Encode a preview by default, or the full body stored separately from the rows. */
export function encodeAnswer(answer: Answer, options: { full?: boolean } = {}): string {
  const text = JSON.stringify(answer)
  if (options.full) return text
  const over = text.length - MAX_OUTPUT
  if (over <= 0) return text
  const marker = `\n[Preview shortened. Read the full reply with result for ${answer.branch ?? 'the delegate'}.]`
  const keep = Math.max(0, answer.text.length - over - marker.length - 64)
  const prefix = answer.text.slice(0, keep).replace(/[\uD800-\uDBFF]$/, '')
  const preview = JSON.stringify({ ...answer, text: prefix + marker })
  return preview.length < text.length ? preview : text
}

function preview(output: string): string {
  return output.length > MAX_OUTPUT ? encodeAnswer(decodeAnswer(output)) : output
}

/** The answer {@link encodeAnswer} kept. */
export function decodeAnswer(text: string): Answer {
  const data = JSON.parse(text) as Record<string, unknown>
  const artifacts = Array.isArray(data.artifacts)
    ? data.artifacts.map((p) => [String((p as unknown[])[0]), String((p as unknown[])[1])] as const)
    : []
  return {
    text: String(data.text ?? ''),
    status: (data.status as AnswerStatus | undefined) ?? 'answered',
    ref: typeof data.ref === 'string' ? data.ref : null,
    branch: typeof data.branch === 'string' ? data.branch : null,
    changed: decodeChanged(data.changed),
    artifacts,
    provenance: (data.provenance ?? {}) as Record<string, unknown>,
    uncommitted: data.uncommitted === true,
  }
}

/**
 * A {@link CallStore} in a `KVStore` (the store's own, beside its
 * repository), which every tab and worker opening the same session
 * shares: `state`, one JSON value holding every row, and `out/<id>`,
 * each call's output, written once. Every change is a compare-and-swap
 * on `state`.
 */
export class KvCallStore implements CallStore {
  readonly shared = true
  readonly session: string
  readonly #doc: Document<CallRows, string>

  constructor(kv: KVStore, session: string) {
    if (session === '') throw new TypeError('a shared call table needs a session name')
    this.session = session
    this.#doc = new KvDocument<CallRows, string>(kv, `${CALLS_PREFIX}${session}/`, {
      bodyDir: 'out/',
      empty: emptyRows,
      encode: encodeRows,
      decode: decodeRows,
      dump: (text) => new TextEncoder().encode(text),
      load: (raw) => new TextDecoder().decode(raw),
      what: 'call table',
    })
  }

  rows(): Promise<CallRows> {
    return this.#doc.state()
  }

  outputs(ids: Iterable<string>): Promise<Map<string, string>> {
    return this.#doc.bodies(ids)
  }

  change<R>(decide: CallChange<R>): Promise<R> {
    return this.#doc.change(decide)
  }
}

/** Remove the shared call tables of these sessions from `kv`: what
 *  deleting a session does to its calls. */
export function dropCalls(kv: KVStore, sessions: Iterable<string>): Promise<void> {
  return dropPrefixes(
    kv,
    [...sessions].map((name) => `${CALLS_PREFIX}${name}/`),
  )
}

/** A call's summary: the first non-blank line of `command`, cut to
 *  {@link MAX_SUMMARY} characters, with `…` where anything was left out. */
export function summarize(command: string): string {
  const lines = command
    .trim()
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '')
  let first = lines[0] ?? ''
  let more = lines.length > 1
  if (first.length > MAX_SUMMARY) {
    first = first.slice(0, MAX_SUMMARY - 1).trimEnd()
    more = true
  }
  return first + (more ? ' …' : '')
}

/** At the end of a forked call: land its change, drop it (the call was
 *  killed), or hold it on its scratch session (its row was found lost,
 *  or no longer names this table). */
export type Verdict = 'land' | 'drop' | 'hold'

/** How a call ended, as {@link LiveCall.finish} records it. */
export interface FinishOptions {
  /** What the agent read as the call's result. */
  readonly output?: string
  readonly error?: boolean
  /** The commit a landed change made. */
  readonly commit?: string | null
  /** The scratch session a `held` change is on. */
  readonly held?: string | null
  /** The call came back to the agent as a stand-in while it ran: its
   *  end is told in a note, put before this. */
  readonly detached?: boolean
  /** Whether that note went in. */
  readonly noted?: boolean
}

/** What a {@link LiveCall} needs of its table. */
interface Seat {
  finish(live: LiveCall, state: CallState, opts: FinishOptions): Promise<void>
  verdict(id: string): Promise<Verdict>
  setFork(id: string, fork: string): Promise<void>
  setDetached(id: string): Promise<void>
  forget(id: string): void
  watch(): void
}

/**
 * A call this tab is running, as its {@link CallTable} holds it
 * ({@link CallTable.start}): the handle that stops it, and where its end
 * is recorded.
 *
 * The code running the call watches {@link signal}, which the first kill
 * aborts, and records how the call ended ({@link finish}). A forked
 * call run with `runForked` asks its table whether its change lands
 * before landing it.
 */
export class LiveCall {
  readonly id: string
  /** The scratch session it runs on, for a forked call. */
  fork: string | null
  readonly #seat: Seat
  readonly #onKill: (() => void) | null
  readonly #abort = new AbortController()
  #interrupt: (() => void) | null = null
  #killed = false
  #landing = false
  #released = false
  #done = false
  readonly #finished: Promise<void>
  #resolve: () => void = () => {}

  /** @internal The table's: {@link CallTable.start} and
   *  {@link CallTable.adopt} make these. */
  constructor(seat: Seat, id: string, fork: string | null, onKill: (() => void) | null = null) {
    this.#seat = seat
    this.id = id
    this.fork = fork
    this.#onKill = onKill
    this.#finished = new Promise<void>((resolve) => {
      this.#resolve = resolve
    })
  }

  /** Aborted by the first kill that reaches the call: what the code
   *  running it watches. */
  get signal(): AbortSignal {
    return this.#abort.signal
  }

  /** Whether a kill reached this call. */
  get killed(): boolean {
    return this.#killed
  }

  /** @internal What interrupts the call where it runs (a kernel's
   *  interrupt): a kill calls it, and again on the table's watch until
   *  the call ends. A kill that came first calls it at once. */
  _bind(interrupt: () => void): void {
    this.#interrupt = interrupt
    if (this.#killed) interrupt()
  }

  /** @internal The call's work has returned on a runtime other calls
   *  run on (a call run in place): nothing interrupts that runtime for
   *  this call from now on, since the next call may already be running
   *  there, and a kill comes too late. Called before the next call can
   *  start. */
  _release(): void {
    this.#released = true
    this.#interrupt = null
  }

  /** @internal Stop the call: abort its signal, interrupt it, and see
   *  that a forked one lands nothing. False once it has ended, begun to
   *  land, or let go of a runtime it shared. */
  _kill(): boolean {
    if (this.#landing || this.#released || this.#done) return false
    const first = !this.#killed
    this.#killed = true
    if (first) this.#abort.abort(new DOMException('the call was killed', 'AbortError'))
    this.#interrupt?.()
    if (this.#onKill !== null) {
      if (first) {
        try {
          this.#onKill()
        } catch (e) {
          // the kill stands all the same
          warn(`stopping call ${this.id}'s work failed`, e)
        }
      }
      return true
    }
    // a call not yet where its interrupt reaches it is not stopped by
    // one: the table keeps interrupting until the call ends
    this.#seat.watch()
    return true
  }

  /** @internal Interrupt a killed call that is still running. */
  _interruptAgain(): void {
    if (this.#killed && !this.#done) this.#interrupt?.()
  }

  /** @internal At the end of a forked call: whether its change lands.
   *  Once this has said `'land'`, a kill comes too late. */
  async _decide(): Promise<Verdict> {
    if (this.#killed) return 'drop'
    this.#landing = true
    const verdict = await this.#seat.verdict(this.id)
    if (verdict === 'drop') this.#killed = true
    return verdict
  }

  /** @internal The call runs on scratch session `fork`, not the one it
   *  was started with: the name was taken when the session was made. */
  async _moved(fork: string): Promise<void> {
    this.fork = fork
    await this.#seat.setFork(this.id, fork)
  }

  /** The call came back to the agent as a stand-in and runs on: its row
   *  says so from now on, not only once it ends. */
  async markDetached(): Promise<void> {
    await this.#seat.setDetached(this.id)
  }

  /** Record how the call ended. A detached call's end is told in a note,
   *  put before this, so a reader who finds the call ended finds the
   *  note too. Nothing is recorded over a row another table marked lost. */
  async finish(state: CallState, opts: FinishOptions = {}): Promise<void> {
    try {
      await this.#seat.finish(this, state, opts)
    } finally {
      this.forget()
    }
  }

  /** @internal Wait for the call's end to be recorded; whether it was
   *  within `timeout` milliseconds (none: for as long as it takes). */
  async _wait(timeout?: number): Promise<boolean> {
    if (this.#done) return true
    if (timeout === undefined) {
      await this.#finished
      return true
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    const late = new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), timeout)
    })
    try {
      return await Promise.race([this.#finished.then(() => true as const), late])
    } finally {
      clearTimeout(timer)
    }
  }

  /** The call's end was recorded in a row change of its runner's own (a
   *  run handed over by {@link CallTable.adopt}): wake its waiters, and
   *  let the table forget it, which ends its lease. */
  forget(): void {
    this.#done = true
    this.#resolve()
    this.#seat.forget(this.id)
  }
}

/** What a table writes into a row it adds: its owner, whether
 *  liveness vouches for it, and the beat. */
export interface Lease {
  readonly owner: string
  readonly locked: boolean
  readonly beat: number
}

/** Where a call {@link CallTable.start}s. */
export interface StartOptions {
  /** The scratch session it runs on, for a forked call. */
  readonly fork?: string | null
  /** The turn attempt that started it (`turn.scope`). */
  readonly scope?: string | null
  /** That turn's run, once known; the table fills it in from the
   *  turn's naming otherwise. */
  readonly run?: string | null
}

/** What {@link CallTable.cancel} stops. */
export interface CancelOptions {
  /** Turn attempts whose calls stop, and which are closed. */
  readonly scopes?: Iterable<string>
  /** Which of their running calls stop: all of them (the default), or
   *  only those running on a scratch session. The scopes close either
   *  way, so nothing starts in them after. */
  readonly stop?: 'all' | 'forked'
}

export interface CallTableOptions {
  /** Where the rows live: in memory unless one is given
   *  (`store.calls(session)` builds a table on the store's KV). */
  readonly records?: CallStore
  /** The session's inbox, where the table tells the agent about a call
   *  it is owed a note about. */
  readonly inbox?: Inbox | null
  /** The `Store` the session is in: where each delegate child's inbox
   *  is, so a run found lost has the follow-ups sent to it taken back out
   *  of its child's, and where {@link CallTable.sweep} deletes the
   *  sessions finished work left behind. */
  readonly store?: SessionSource | null
  /** How many finished calls are kept ({@link KEEP}). */
  readonly keep?: number
  /** The lease and polling periods, in milliseconds. */
  readonly beatEvery?: number
  readonly orphanAfter?: number
  readonly pollEvery?: number
  /** The clock, in milliseconds since the epoch. */
  readonly now?: () => number
  /** How a shared table tells at once that another tab is gone: Web
   *  Locks where there are any (`webLocks()`), null for beats alone. */
  readonly liveness?: Liveness | null
}

/** What {@link CallTable.sweep} takes. */
export interface SweepOptions {
  /** How long, in milliseconds, a session goes unused before it goes. */
  readonly idle: number
  /** Children this sweep leaves alone, by their full names as
   *  `store.sessions()` lists them; a name no child has is ignored. */
  readonly spare?: string | Iterable<string>
}

/** The sessions a table reaches by name, besides its own: the `Store`. */
export interface SessionSource {
  inbox(session: string): Inbox
  exists(session: string): Promise<boolean>
  delete(sessions: string | Iterable<string>): Promise<void>
}

/** One session's record of the calls its tools run and of the
 *  delegates they made: see the module's comment. Both live in one set
 *  of rows, changed together, and anyone holding the store can read
 *  them (`store.calls(session)`) without opening the session. */
export class CallTable {
  readonly #records: CallStore
  readonly #inbox: Inbox | null
  readonly #store: SessionSource | null
  readonly #keep: number
  readonly #beatEvery: number
  readonly #orphanAfter: number
  readonly #pollEvery: number
  readonly #now: () => number
  readonly #liveness: Liveness | null
  /** Who this table is in the rows: the owner its calls' leases name,
   *  unique across tabs. */
  readonly #owner = mint()
  readonly #live = new Map<string, LiveCall>()
  /** The runs turns named late ({@link _bindRun}), by scope, for a call
   *  whose row goes in after the naming. Only the newest few. */
  readonly #bound = new Map<string, string>()
  readonly #seat: Seat
  #locked: Promise<boolean> | null = null
  #watcher: ReturnType<typeof setInterval> | null = null
  #ticking = false
  #beaten = 0
  #closed = false

  constructor(opts: CallTableOptions = {}) {
    const beatEvery = opts.beatEvery ?? BEAT_EVERY
    const orphanAfter = opts.orphanAfter ?? ORPHAN_AFTER
    const pollEvery = opts.pollEvery ?? POLL_EVERY
    const keep = opts.keep ?? KEEP
    if (!(beatEvery > 0 && beatEvery < orphanAfter)) {
      throw new RangeError(
        `beatEvery (${beatEvery}) must be positive and shorter than orphanAfter (${orphanAfter}), or every lease lapses between beats`,
      )
    }
    if (!(pollEvery > 0)) throw new RangeError(`pollEvery must be positive: ${pollEvery}`)
    if (!(keep >= 0)) throw new RangeError(`keep must not be negative: ${keep}`)
    this.#records = opts.records ?? new MemoryCallStore()
    this.#inbox = opts.inbox ?? null
    this.#store = opts.store ?? null
    this.#keep = keep
    this.#beatEvery = beatEvery
    this.#orphanAfter = orphanAfter
    this.#pollEvery = pollEvery
    this.#now = opts.now ?? Date.now
    this.#liveness = opts.liveness === undefined ? webLocks() : opts.liveness
    this.#seat = {
      finish: (live, state, o) => this.#finish(live, state, o),
      verdict: (id) => this.#verdict(id),
      setFork: (id, fork) => this.#setFork(id, fork),
      setDetached: (id) => this.#setDetached(id),
      forget: (id) => {
        this.#live.delete(id)
      },
      watch: () => this.#watch(),
    }
  }

  /** Whether other tabs and workers see these calls. */
  get shared(): boolean {
    return this.#records.shared
  }

  /** This table's name in the rows' `owner`. */
  get owner(): string {
    return this.#owner
  }

  /** Where the rows live. A runner that keeps rows of its own here
   *  changes them through it, trims in the same change ({@link trim})
   *  and tells of an end with {@link tell}. */
  get records(): CallStore {
    return this.#records
  }

  /** The inbox the table tells the agent in, if it has one. */
  get inbox(): Inbox | null {
    return this.#inbox
  }

  // ---------- recording calls ----------

  /** @internal What a row this table adds says of its lease: for a
   *  runner that adds rows of its own through {@link records}, then
   *  {@link adopt}s them. On a shared table, liveness holds the owner
   *  first; a lock that comes only after the table closed is let go at
   *  once, and vouches for nothing. */
  async _lease(): Promise<Lease> {
    let locked = false
    if (this.shared && this.#liveness !== null && !this.#closed) {
      const liveness = this.#liveness
      this.#locked ??= liveness.hold(this.#owner).then(
        () => {
          if (!this.#closed) return true
          liveness.release(this.#owner)
          return false
        },
        () => false,
      )
      locked = (await this.#locked) && !this.#closed
    }
    return { owner: this.#owner, locked, beat: this.#now() }
  }

  /**
   * Record a call starting: `tool` runs `command` (summarized with
   * {@link summarize}), on scratch session `fork` when it runs on one,
   * in turn attempt `scope` of run `run` when a turn started it. Returns
   * the live handle the code running it watches and finishes, and (for
   * a forked call) asks whether its change lands.
   *
   * @throws ScopeClosedError when {@link cancel} or {@link unsay}
   *   closed `scope`: the turn was stopped, and the call runs nothing.
   */
  async start(tool: string, command: string, opts: StartOptions = {}): Promise<LiveCall> {
    const fork = opts.fork ?? null
    const scope = opts.scope ?? null
    const lease = await this._lease()
    const lost = await this.#lostOwners(await this.#records.rows())
    const now = this.#now()
    const [id, owed, left] = await this.#records.change((rows) => {
      const [owed, left] = this.#markLapsed(rows, now, lost)
      const run = this.admit(rows, scope, opts.run ?? null, tool)
      const id = `t${rows.next}`
      rows.next += 1
      rows.calls.set(id, {
        id,
        tool,
        summary: summarize(command),
        state: 'running',
        started: now,
        finished: null,
        error: false,
        commit: null,
        fork,
        owner: lease.owner,
        locked: lease.locked,
        beat: lease.beat,
        killRequested: false,
        landing: false,
        detached: false,
        noted: false,
        heard: false,
        scope,
        run,
        quiet: false,
        ...NOT_A_RUN,
      })
      return { result: [id, owed, left] as const, removed: this.trim(rows) }
    })
    await this.#retireAsks(left)
    const live = new LiveCall(this.#seat, id, fork)
    this.#live.set(id, live)
    const bound = scope === null ? undefined : this.#bound.get(scope)
    const row = (await this.#records.rows()).calls.get(id)
    // a kill or cancel between the row and the handle found no handle
    // to stop, and left its request in the row
    if (row?.killRequested === true) live._kill()
    // A run named while the row went in: the naming missed the row, or
    // the row missed the naming; whichever came second names it.
    if (row !== undefined && row.run === null && scope !== null && bound !== undefined) {
      await this._bindRun(scope, bound)
    }
    if (this.shared) this.#watch()
    if (owed) await this.tell()
    return live
  }

  /**
   * The live handle for row `id`, which its runner added itself through
   * {@link records} under this table's lease: the table renews
   * its lease while it runs and hands a kill to `onKill`. The runner
   * records the end in its own row change, then calls
   * {@link LiveCall.forget}.
   */
  adopt(id: string, onKill: () => void): LiveCall {
    const live = new LiveCall(this.#seat, id, null, onKill)
    this.#live.set(id, live)
    if (this.shared) this.#watch()
    return live
  }

  /** Whether {@link cancel} or {@link unsay} closed turn attempt
   *  `scope`, so a call starting in it is refused. A read, for a runner
   *  that checks before it prepares anything; {@link admit} checks again
   *  in the change that adds the row. */
  async closed(scope: string | null): Promise<boolean> {
    return scope !== null && (await this.#records.rows()).closed.has(scope)
  }

  /**
   * For a row about to be added to `rows` in turn attempt `scope` of
   * run `run`, inside a change of {@link records}: the run it records
   * (`run`, or the one the turn named after the attempt began).
   *
   * @throws ScopeClosedError when {@link cancel} or {@link unsay}
   *   closed `scope`, naming `what` as what did not start.
   */
  admit(rows: CallRows, scope: string | null, run: string | null, what: string): string | null {
    if (scope !== null && rows.closed.has(scope)) {
      throw new ScopeClosedError(
        `turn attempt ${JSON.stringify(scope)} was stopped: ${what} did not start`,
      )
    }
    if (run !== null || scope === null) return run
    return this.#bound.get(scope) ?? null
  }

  /** @internal Name run `run` on the calls of turn attempt `scope` that
   *  started before the turn named it, and on those that start after:
   *  what `turn.bind` does on the table attached to its workspace. */
  _bindRun(scope: string, run: string): Promise<void> {
    this.#bound.delete(scope)
    this.#bound.set(scope, run)
    while (this.#bound.size > BOUND_RUNS) {
      this.#bound.delete(this.#bound.keys().next().value as string)
    }
    // asked for at once, so a read after this call sees the naming
    return this.#records.change((rows) => {
      for (const [id, call] of rows.calls) {
        if (call.scope === scope && call.run === null) rows.calls.set(id, { ...call, run })
      }
      for (const [name, child] of rows.children) {
        if (child.scope === scope && child.run === null) rows.children.set(name, { ...child, run })
      }
      return { result: undefined }
    })
  }

  async #finish(live: LiveCall, state: CallState, opts: FinishOptions): Promise<void> {
    const now = this.#now()
    const output = opts.output ?? ''
    const text = output.length <= MAX_OUTPUT ? output : output.slice(0, MAX_OUTPUT)
    await this.#records.change((rows) => {
      const row = rows.calls.get(live.id)
      const claimed = row?.state === 'lost' && row.landing
      if (row === undefined || row.owner !== this.#owner || !(row.state === 'running' || claimed)) {
        // Marked lost by another table before its landing was claimed
        // (or forgotten): what it says stands. A loss found after the
        // claim couldn't say how the call ended, so the owner's word on
        // that replaces it.
        return { result: undefined }
      }
      rows.calls.set(live.id, {
        ...row,
        state,
        finished: now,
        error: opts.error ?? false,
        commit: opts.commit ?? null,
        fork: state === 'held' ? (opts.held ?? null) : null,
        detached: opts.detached ?? false,
        noted: opts.noted ?? false,
      })
      const trimmed = this.trim(rows)
      // A row trimmed as it finishes (keep 0) takes no output with it:
      // an output no row names would never be removed.
      return {
        result: undefined,
        added: trimmed.has(live.id) ? new Map() : new Map([[live.id, text]]),
        removed: trimmed,
      }
    })
  }

  async #setFork(id: string, fork: string): Promise<void> {
    await this.#records.change((rows) => {
      const row = rows.calls.get(id)
      if (row !== undefined && row.owner === this.#owner && row.state === 'running') {
        rows.calls.set(id, { ...row, fork })
      }
      return { result: undefined }
    })
  }

  async #setDetached(id: string): Promise<void> {
    await this.#records.change((rows) => {
      const row = rows.calls.get(id)
      if (row !== undefined && row.owner === this.#owner && row.state === 'running') {
        rows.calls.set(id, { ...row, detached: true })
      }
      return { result: undefined }
    })
  }

  /** Whether a forked call's change lands. On a shared table the landing
   *  is claimed in the same change that checks the row is still running
   *  and this table's, so a loss and a kill are decided either before
   *  it (and the change does not land) or after it (and they know the
   *  change may have). */
  async #verdict(id: string): Promise<Verdict> {
    if (!this.shared) return 'land'
    return this.#records.change((rows) => {
      const row = rows.calls.get(id)
      if (row === undefined || row.owner !== this.#owner || row.state !== 'running') {
        return { result: 'hold' as const }
      }
      if (row.killRequested) return { result: 'drop' as const }
      rows.calls.set(id, { ...row, landing: true })
      return { result: 'land' as const }
    })
  }

  /**
   * Forget the calls in `rows` that finished longest ago, past `keep`,
   * inside a change of {@link records}; the ids whose outputs go with
   * them, for the change to remove. Oldest by when each ended, not when
   * it started, so a long call isn't forgotten as it finishes. A call
   * whose work is kept on a scratch session stays, and so does a
   * delegate's latest run, as long as its child's record. With an inbox,
   * so does a call the agent is still owed a note about, until a
   * reconcile has told it (the note is made from the row), and one whose
   * note is still queued, until a reconcile finds it gone (an unsay
   * finds the note by the row).
   */
  trim(rows: CallRows): Set<string> {
    const latest = new Set<string>()
    for (const name of new Set([...rows.calls.values()].map((c) => c.child))) {
      if (name === null) continue
      const run = latestRun(rows, name)
      if (run !== null) latest.add(run.id)
    }
    const finished = [...rows.calls.values()]
      .filter(
        (c) =>
          c.state !== 'running' &&
          (!c.fire || (c.fire.result && c.noted)) &&
          c.fork === null &&
          !latest.has(c.id) &&
          !(this.#inbox !== null && (owed(c) || unheard(c))),
      )
      // stable: calls that ended together go in the order they started
      .sort((a, b) => (a.finished ?? a.started) - (b.finished ?? b.started))
    const doomed = finished.slice(0, Math.max(0, finished.length - this.#keep))
    for (const call of doomed) {
      if (call.fire) {
        rows.fireClaims ??= new Map()
        rows.fireClaims.set(call.id, call.fire.expires)
      }
      rows.calls.delete(call.id)
    }
    return new Set(doomed.map((c) => c.id))
  }

  // ---------- reading and stopping calls ----------

  /** Every call kept, oldest first. A read: a call whose tab closed
   *  shows as running until a {@link reconcile} finds it. */
  async calls(): Promise<Call[]> {
    return [...(await this.#records.rows()).calls.values()]
  }

  /** The call `id`. A read, as {@link calls} is.
   *  @throws UnknownCallError for a call not kept. */
  async get(id: string): Promise<Call> {
    const call = (await this.#records.rows()).calls.get(id)
    if (call === undefined) throw new UnknownCallError(unknown(id))
    return call
  }

  /** What the agent read as call `id`'s result, once it has ended; null
   *  while it runs, and for a call that never returned one.
   *  @throws UnknownCallError for a call not kept. */
  async output(id: string): Promise<string | null> {
    const row = await this.get(id)
    const body = (await this.#records.outputs([id])).get(id) ?? null
    return row.child && body ? preview(body) : body
  }

  /** Every delegate's child the table records, by name. A read. */
  async children(): Promise<Map<string, Child>> {
    return new Map((await this.#records.rows()).children)
  }

  /**
   * Spare child `name`'s branch from the sweep until it is un-pinned
   * (`pinned: false`); returns its record. Either way the child is
   * touched: un-pinned, it is idle from now.
   *
   * @throws BranchExpiredError for pinning a child the sweep already
   *   took: there is no branch left to spare. Un-pinning one changes
   *   nothing.
   * @throws SessionsError for a child the table has no record of.
   */
  pin(name: string, opts: { pinned?: boolean } = {}): Promise<Child> {
    const pinned = opts.pinned ?? true
    const now = this.#now()
    return this.#records.change((rows) => {
      const child = rows.children.get(name)
      if (child === undefined) throw new SessionsError(noChild(name))
      if (child.expired) {
        if (pinned) {
          throw new BranchExpiredError(
            `delegate ${JSON.stringify(name)} expired: its branch was swept, so there is nothing to pin`,
          )
        }
        return { result: child }
      }
      const marked = { ...child, pinned, touched: now }
      rows.children.set(name, marked)
      return { result: marked }
    })
  }

  /**
   * Stop call `id`; whether it was running to be stopped.
   *
   * A call this table runs is killed at once, and interrupted again
   * until it ends; one running on a fork then lands nothing. Too late
   * once its change has begun to land. A call another table runs (on a
   * shared table, another tab) is asked to stop: its owner kills it
   * within `pollEvery`, unless it has already begun landing. Either way
   * {@link wait} says what became of it.
   *
   * @throws UnknownCallError for a call not kept.
   */
  async kill(id: string): Promise<boolean> {
    const live = this.#live.get(id)
    if (live !== undefined) {
      if (!live._kill()) return false
      if (this.shared) await this.#requestKill(id)
      return true
    }
    // a call whose owner is gone is lost, not stopping: settle that
    // before asking an owner that will never answer
    await this.reconcile()
    await this.get(id)
    return this.#requestKill(id)
  }

  async #requestKill(id: string): Promise<boolean> {
    return this.#records.change((rows) => {
      const row = rows.calls.get(id)
      if (row === undefined) throw new UnknownCallError(unknown(id))
      if (row.state !== 'running' || row.landing) return { result: false }
      if (!row.killRequested) rows.calls.set(id, { ...row, killRequested: true })
      return { result: true }
    })
  }

  /**
   * Stop the calls started in turn attempts `scopes` (`turn.scope`); the
   * ids of the running ones it stopped, or asked another table to stop.
   *
   * Each running call selected is killed as {@link kill} kills it. The
   * scopes are closed: a {@link start} in one throws `ScopeClosedError`,
   * so a tool call already on its way when the stop came runs nothing,
   * whichever of the two comes first. A closed scope is forgotten after
   * `orphanAfter`. A turn that ends cancelled or interrupted closes its
   * own scope this way, so a host stops a turn by stopping its loop;
   * calls of earlier turns, left running in the background, are in
   * other scopes and go on.
   */
  async cancel(opts: CancelOptions): Promise<string[]> {
    return this.#stop(new Set(opts.scopes ?? []), new Set(), {
      quiet: false,
      forkedOnly: opts.stop === 'forked',
    })
  }

  /**
   * Take back what runs `runs` started, as an edit that cuts them from
   * the conversation does; the ids of the running calls it stopped, or
   * asked another table to stop.
   *
   * The agent is never told of a call started in one of `runs`, in any
   * attempt: a running one is killed as {@link kill} kills it and puts
   * no note when it ends, and a finished one's note, if still pending in
   * the table's inbox, is withdrawn. The calls' scopes are closed, so
   * nothing more starts in them. A delegate's child asked in one of
   * `runs` ({@link Child.run}) is unsaid ({@link Child.unsaid}).
   *
   * @throws TypeError for a single run id given as a string, which would
   *   otherwise be read as one run per character.
   */
  async unsay(runs: Iterable<string>): Promise<string[]> {
    if (typeof runs === 'string') {
      throw new TypeError('unsay takes a collection of run ids, not one id')
    }
    return this.#stop(new Set(), new Set(runs), { quiet: true, forkedOnly: false })
  }

  /** Close `scopes` and those of the calls in them or in `runs`, and stop
   *  the running ones (with `forkedOnly`, only those on a scratch
   *  session); `quiet` unsays them. */
  async #stop(
    scopes: ReadonlySet<string>,
    runs: ReadonlySet<string>,
    opts: { readonly quiet: boolean; readonly forkedOnly: boolean },
  ): Promise<string[]> {
    const { quiet, forkedOnly } = opts
    const now = this.#now()
    const [picked, stopping] = await this.#records.change((rows) => {
      const picked = [...rows.calls.values()].filter(
        (c) => (c.scope !== null && scopes.has(c.scope)) || (c.run !== null && runs.has(c.run)),
      )
      for (const scope of scopes) rows.closed.set(scope, now)
      for (const call of picked) if (call.scope !== null) rows.closed.set(call.scope, now)
      const stopping: string[] = []
      for (const call of picked) {
        let row = quiet ? { ...call, quiet: true } : call
        if (call.state === 'running' && !call.landing && (!forkedOnly || call.fork !== null)) {
          stopping.push(call.id)
          row = { ...row, killRequested: true }
        }
        rows.calls.set(call.id, row)
      }
      if (quiet) {
        for (const [name, child] of rows.children) {
          if (child.run !== null && runs.has(child.run)) {
            rows.children.set(name, { ...child, unsaid: true })
          }
        }
      }
      return { result: [picked, stopping] as const }
    })
    const stopped: string[] = []
    for (const id of stopping) {
      const live = this.#live.get(id)
      // another table's call: the request in the row is its stop
      if (live === undefined || live._kill()) stopped.push(id)
    }
    if (quiet) await this.#withdraw(picked)
    return stopped
  }

  /** Take back the notes about `calls` still pending. */
  async #withdraw(calls: Iterable<Call>): Promise<void> {
    const inbox = this.#inbox
    if (inbox === null) return
    for (const call of calls) {
      try {
        await inbox.withdraw(noteId(call.id, call.owner))
      } catch (e) {
        warn(`withdrawing call ${call.id}'s note failed`, e)
      }
    }
  }

  /** Wait up to `timeout` milliseconds (none: for as long as it takes)
   *  for call `id` to end; the call as it is then, still `running` if it
   *  did not.
   *  @throws UnknownCallError for a call not kept. */
  async wait(id: string, timeout?: number): Promise<Call> {
    const live = this.#live.get(id)
    if (live !== undefined && !this.shared) {
      await live._wait(timeout)
      return this.get(id)
    }
    if (live !== undefined) {
      // Another table may find it lost (its lease lapsed while this tab
      // was suspended): its row is looked at between waits.
      let left = timeout ?? null
      for (;;) {
        const slice = left === null ? this.#pollEvery : Math.min(left, this.#pollEvery)
        if (await live._wait(slice)) return this.get(id)
        const call = await this.get(id)
        if (call.state !== 'running') return call
        if (left !== null) {
          left -= slice
          if (left <= 0) return call
        }
      }
    }
    const deadline = timeout === undefined ? null : this.#now() + timeout
    for (;;) {
      // a call whose tab closed would otherwise be waited on for ever:
      // reconciling ends the wait with it lost
      await this.reconcile()
      const call = await this.get(id)
      if (call.state !== 'running') return call
      const left = deadline === null ? null : deadline - this.#now()
      if (left !== null && left <= 0) return call
      await new Promise((r) =>
        setTimeout(r, left === null ? this.#pollEvery : Math.min(left, this.#pollEvery)),
      )
    }
  }

  // ---------- sweeping ----------

  /**
   * Delete the sessions the table's finished work left behind once they
   * have gone `idle` milliseconds unused; returns the sessions deleted,
   * sorted. Needs the `store` the table was built with.
   *
   * Two kinds go. The scratch session of a call that ended `held` or
   * `lost`, holding work that never landed, `idle` after the call ended;
   * its row stays, without a {@link Call.fork}, until the table forgets
   * it. And the branch of a delegate's child that is not pinned
   * ({@link pin}), has no run in flight (anywhere on a shared table, or
   * here until its runner lets go), has no answer a turn is reading (its
   * note delivered and not yet settled), and has gone `idle` since the
   * later of its last ask, pin or un-pin ({@link Child.touched}) and the
   * end of its last run. Reads change nothing of that. The child's record
   * stays, marked {@link Child.expired}, so a later resume is told why it
   * cannot; its runs' answers go with the branch they describe, and so
   * do their notes while pending.
   *
   * Only what the table records is swept: a delegate's own delegates are
   * in its child's table, and a session whose name merely looks like a
   * child's is not one. `spare` is for an embedder with retention rules
   * of its own, where a pin would outlast the reason.
   *
   * A child is marked expired before its branch is deleted, in one
   * change, so no run starts on a branch about to go: a run starting
   * meanwhile is found in flight and spares it. Its answers' notes are
   * then taken back together, unless a turn has begun reading one, which
   * spares it too. A child whose run the agent has yet to be told of
   * waits for the telling. A branch already gone counts as swept. A
   * delete that fails puts back the records of the children still there
   * (their notes stay taken back; their answers stay readable) and
   * throws. A scratch session that fails to go is left for the next
   * sweep.
   *
   * @throws Error for a table built without `store`.
   */
  async sweep(opts: SweepOptions): Promise<string[]> {
    const store = this.#store
    if (store === null) {
      throw new Error('this call table was built without store, so it has no sessions to sweep')
    }
    await this.reconcile()
    const cutoff = this.#now() - opts.idle
    const spare = opts.spare ?? []
    const spared = new Set(typeof spare === 'string' ? [spare] : spare)
    const states = await this.#noteStates()
    const [forks, before] = await this.#records.change((rows) => {
      // Read after the rows, so a run whose row reads finished but whose
      // runner is still letting go of its branch counts as in flight.
      const live = new Set(this.#live.keys())
      const forks = new Map<string, string>()
      for (const c of rows.calls.values()) {
        if (
          (c.state === 'held' || c.state === 'lost') &&
          c.fork !== null &&
          c.finished !== null &&
          c.finished <= cutoff
        ) {
          forks.set(c.id, c.fork)
        }
      }
      const before = new Map<string, Child>()
      for (const [name, child] of rows.children) {
        const runs = childRuns(rows, name)
        const last = runs.at(-1)
        if (
          spared.has(name) ||
          child.expired ||
          child.pinned ||
          last === undefined ||
          runs.some((r) => r.state === 'running' || live.has(r.id)) ||
          (this.#inbox !== null && runs.some(owed)) ||
          Math.max(child.touched, last.finished ?? 0) > cutoff ||
          runs.some((r) => states.get(noteId(r.id, r.owner)) === 'delivered')
        ) {
          continue
        }
        before.set(name, child)
      }
      for (const [name, child] of before) rows.children.set(name, { ...child, expired: true })
      return { result: [forks, before] as const }
    })
    const swept = await this.#dropForks(store, new Set(forks.values()))
    if (forks.size > 0) {
      const gone = new Set(swept)
      await this.#records.change((rows) => {
        for (const [id, fork] of forks) {
          const row = rows.calls.get(id)
          if (row !== undefined && row.fork === fork && gone.has(fork)) {
            rows.calls.set(id, { ...row, fork: null })
          }
        }
        return { result: undefined, removed: this.trim(rows) }
      })
    }
    if (before.size > 0) swept.push(...(await this.#expire(store, before)))
    return swept.sort()
  }

  /** Delete calls' scratch sessions, in one delete while they all go;
   *  the names that are gone. After a failure each is tried alone, and
   *  one that still fails is left for the next sweep. */
  async #dropForks(store: SessionSource, forks: ReadonlySet<string>): Promise<string[]> {
    try {
      const present: string[] = []
      for (const fork of forks) if (await store.exists(fork)) present.push(fork)
      if (present.length > 0) await store.delete(present)
      return [...forks]
    } catch {
      const swept: string[] = []
      for (const fork of forks) {
        try {
          if (await store.exists(fork)) await store.delete(fork)
          swept.push(fork)
        } catch (e) {
          warn(`sweeping session ${fork} failed; the next sweep tries again`, e)
        }
      }
      return swept
    }
  }

  /** Delete the branches of the children a sweep marked expired, given
   *  their records from before; the names whose branches are gone. */
  async #expire(store: SessionSource, before: ReadonlyMap<string, Child>): Promise<string[]> {
    const unexpire = (names: Iterable<string>) =>
      this.#records.change((rows) => {
        for (const name of names) {
          const old = before.get(name)
          if (old !== undefined && rows.children.get(name)?.expired === true) {
            rows.children.set(name, old)
          }
        }
        return { result: undefined }
      })
    const names = [...before.keys()].sort()
    const rows = await this.#records.rows()
    // A turn may have begun reading an answer since the sweep looked:
    // each child's notes are taken back in one step, or it stays.
    const doomed: string[] = []
    const reading: string[] = []
    try {
      for (const name of names) {
        const ids = childRuns(rows, name).map((r) => noteId(r.id, r.owner))
        if (this.#inbox === null || (await this.#inbox._withdrawAll(ids))) doomed.push(name)
        else reading.push(name)
      }
    } catch (e) {
      await unexpire(names)
      throw e
    }
    if (reading.length > 0) await unexpire(reading)
    if (doomed.length === 0) return []
    let failure: { error: unknown } | null = null
    try {
      const present: string[] = []
      for (const name of doomed) if (await store.exists(name)) present.push(name)
      if (present.length > 0) await store.delete(present)
    } catch (error) {
      failure = { error }
    }
    // A branch that is gone is swept, however it went (deleted by hand,
    // or by a delete that failed afterwards); one still there stays the
    // child it was.
    const gone: string[] = []
    const left: string[] = []
    for (const name of doomed) {
      if (failure === null || !(await store.exists(name))) gone.push(name)
      else left.push(name)
    }
    if (left.length > 0) await unexpire(left)
    if (gone.length > 0) {
      const after = await this.#records.rows()
      const runs = new Set(gone.flatMap((name) => childRuns(after, name)).map((r) => r.id))
      await this.#records.change(() => ({ result: undefined, removed: runs }))
    }
    if (failure !== null) throw failure.error
    return gone
  }

  /** Every note's state in the table's inbox, by id. */
  async #noteStates(): Promise<Map<string, string>> {
    if (this.#inbox === null) return new Map()
    return new Map((await this.#inbox.store.rows()).map((row) => [row.id, row.state]))
  }

  // ---------- leases ----------

  /** Whether `call` runs under another table whose lease on it lapsed
   *  (at `now`): `orphanAfter` without a beat, or an owner `lost` names
   *  (gone, by the liveness). A call the next reconcile marks lost. */
  lapsed(call: Call, now = this.#now(), lost: ReadonlySet<string> | null = null): boolean {
    return (
      call.state === 'running' &&
      call.owner !== this.#owner &&
      (now - call.beat >= (call.fire?.leaseMs ?? this.#orphanAfter) ||
        (call.locked && lost?.has(call.owner) === true))
    )
  }

  /** The owners of running calls not this table's, under a lease not
   *  yet run out, whose locks nobody holds; null when liveness can't
   *  say, or there are none to ask about. Gone stays gone, so a change
   *  may use what was read before it. */
  async #lostOwners(rows: CallRows): Promise<ReadonlySet<string> | null> {
    if (!this.shared || this.#liveness === null) return null
    const now = this.#now()
    const owners = new Set<string>()
    for (const call of rows.calls.values()) {
      if (
        call.state === 'running' &&
        call.locked &&
        call.owner !== this.#owner &&
        now - call.beat < this.#orphanAfter
      ) {
        owners.add(call.owner)
      }
    }
    if (owners.size === 0) return null
    const alive = await this.#liveness.alive(owners)
    return new Set([...owners].filter((owner) => !alive.has(owner)))
  }

  /** Mark lost every call whose lease lapsed, on a shared table, and
   *  forget scopes closed longer ago than `orphanAfter`. Returns whether
   *  the agent is owed a note about a call it has not had, and the asks
   *  to take back out of children's inboxes ({@link #retireAsks}), by
   *  child. A delegate's run marked lost leaves the follow-ups it was to
   *  answer unanswered, in the same change. */
  #markLapsed(
    rows: CallRows,
    now: number,
    lost: ReadonlySet<string> | null,
  ): [boolean, [string, string[]][]] {
    for (const [scope, at] of rows.closed) {
      if (now - at >= this.#orphanAfter) rows.closed.delete(scope)
    }
    const left: [string, string[]][] = []
    if (this.shared) {
      for (const [id, call] of rows.calls) {
        if (!this.lapsed(call, now, lost)) continue
        let marked: Call = { ...call, state: 'lost', finished: now, error: true }
        if (call.child !== null && call.childRun !== null) {
          const [asks, unanswered] = leaveUnanswered(call.asks, call.childRun)
          marked = { ...marked, asks }
          if (unanswered.length > 0) left.push([call.child, unanswered.map((a) => a.id)])
        }
        rows.calls.set(id, marked)
      }
    }
    return [[...rows.calls.values()].some(owed), left]
  }

  /** End the notes of asks a lost run left unanswered, in each child's
   *  inbox: the dead run may live on (a tab suspended past its lease)
   *  and read a note at a tool result, and must not get one requeued to
   *  it when its delivery lease lapses. Needs the `store` the table was
   *  built with. Never throws: a note left behind is retired as a stray
   *  when the child's next run starts. */
  async #retireAsks(left: readonly [string, string[]][]): Promise<void> {
    if (left.length === 0 || this.#store === null) return
    for (const [child, ids] of left) {
      try {
        await this.#store.inbox(child).retire(ids)
      } catch (e) {
        warn(`could not retire ${child}'s unanswered asks`, e)
      }
    }
  }

  /**
   * On a shared table, mark lost the calls whose lease lapsed; on any
   * table, tell the agent about every call it is owed a note about (a
   * lost call, a delegate's run that ended, or a detached call whose own
   * note telling of its end did not go in), and forget scopes closed
   * longer ago than `orphanAfter`. Whether it marked a call lost or told
   * of one. A delegate's run found lost leaves the follow-ups sent to it
   * unanswered, and their notes are taken back out of the child's inbox.
   *
   * The one way rows change without a call running here. The table does
   * it when it starts a call, kills or waits for one, and on its
   * watcher's beat; a host calls it to hear about calls another tab was
   * running when it closed, which no call here would otherwise look at
   * (on opening a session after a reload, say).
   */
  async reconcile(): Promise<boolean> {
    const rows = await this.#records.rows()
    const lost = await this.#lostOwners(rows)
    const now = this.#now()
    const calls = [...rows.calls.values()]
    const lapsed = calls.some((c) => this.lapsed(c, now, lost))
    const stale = [...rows.closed.values()].some((at) => now - at >= this.#orphanAfter)
    if (!lapsed && !calls.some(owed) && !stale) {
      await this.#markHeard(calls)
      return false
    }
    const [owes, left] = await this.#records.change((rows) => ({
      result: this.#markLapsed(rows, now, lost),
    }))
    await this.#retireAsks(left)
    const told = owes ? await this.tell() : 0
    await this.#markHeard([...(await this.#records.rows()).calls.values()])
    return lapsed || told > 0
  }

  /** Mark heard the told calls among `calls` whose notes have left the
   *  inbox's queue for good, so a trim may forget them. A delivered note
   *  isn't gone yet: an attempt thrown away queues it again. */
  async #markHeard(calls: readonly Call[]): Promise<void> {
    const inbox = this.#inbox
    const waiting = calls.filter(unheard)
    if (inbox === null || waiting.length === 0) return
    const queued = new Set(
      (await inbox.store.rows())
        .filter((row) => row.state === 'pending' || row.state === 'delivered')
        .map((row) => row.id),
    )
    const heard = new Set(
      waiting.filter((c) => !queued.has(noteId(c.id, c.owner))).map((c) => c.id),
    )
    if (heard.size === 0) return
    await this.#records.change((rows) => {
      for (const id of heard) {
        const row = rows.calls.get(id)
        if (row !== undefined && unheard(row)) rows.calls.set(id, { ...row, heard: true })
      }
      return { result: undefined, removed: this.trim(rows) }
    })
  }

  /**
   * Put the notes the agent is owed, as {@link reconcile} does, for
   * calls `ids` only (none: every call); how many went in. Each note's
   * id is its call's ({@link noteId}) and goes in only if absent: a put
   * a reload repeats queues one note, and a call whose end was told
   * before it was found lost is not told of again. A runner that
   * records a row's end itself (a delegate's run) tells of it with this.
   */
  async tell(ids?: Iterable<string>): Promise<number> {
    const inbox = this.#inbox
    if (inbox === null) return 0
    const wanted = ids === undefined ? null : new Set(ids)
    const due = [...(await this.#records.rows()).calls.values()].filter(
      (c) => owed(c) && (wanted === null || wanted.has(c.id)),
    )
    const outputs = await this.#records.outputs(
      due.filter((c) => c.child !== null && c.state === 'done').map((c) => c.id),
    )
    const told: Call[] = []
    for (const call of due) {
      try {
        const note = noteParts(call, outputs.get(call.id) ?? null)
        await inbox.put(note.text, {
          id: noteId(call.id, call.owner),
          kind: 'mechanism',
          label: note.label,
          call: call.id,
          ifAbsent: true,
          ...(note.answer !== null && { answer: note.answer }),
        })
        told.push(call)
      } catch (e) {
        warn(`noting call ${call.id} failed; the next reconcile tries again`, e)
      }
    }
    if (told.length > 0) {
      const unsaid = await this.#records.change((rows) => {
        const unsaid: Call[] = []
        for (const call of told) {
          const row = rows.calls.get(call.id)
          if (row?.quiet === true) unsaid.push(row)
          else if (row !== undefined && row.state === call.state && owed(row)) {
            rows.calls.set(call.id, { ...row, noted: true })
          }
        }
        return { result: unsaid }
      })
      // An unsay that reached a call while its note went in may have
      // looked for the note before it was there: take it back here.
      await this.#withdraw(unsaid)
    }
    return told.length
  }

  async #renew(now: number): Promise<void> {
    const mine = new Set(this.#live.keys())
    await this.#records.change((rows) => {
      for (const id of mine) {
        const row = rows.calls.get(id)
        if (row !== undefined && row.owner === this.#owner && row.state === 'running') {
          rows.calls.set(id, { ...row, beat: now })
        }
      }
      return { result: undefined }
    })
  }

  /** Run the watcher while this table has calls running: it renews
   *  their leases and carries out kill requests (shared tables), and
   *  keeps interrupting killed calls until they end. */
  #watch(): void {
    if (this.#watcher !== null || this.#live.size === 0 || this.#closed) return
    this.#beaten = this.#now()
    // Held weakly: a table dropped isn't kept alive by its watcher, and
    // its calls' leases lapse.
    const ref = new WeakRef(this)
    const timer = setInterval(
      () => {
        const table = ref.deref()
        if (table === undefined) {
          clearInterval(timer)
          return
        }
        table.#tick().catch((e) => warn('a call table watch round failed', e))
      },
      Math.min(this.#pollEvery, this.#beatEvery),
    )
    ;(timer as { unref?: () => void }).unref?.()
    this.#watcher = timer
  }

  /** One watcher round; ends the watch once no call runs here. */
  async #tick(): Promise<void> {
    if (this.#ticking) return
    this.#ticking = true
    try {
      const live = [...this.#live.values()]
      if (live.length === 0 || this.#closed) {
        this.#stopWatch()
        return
      }
      if (this.shared) {
        const rows = (await this.#records.rows()).calls
        // closed while it read: a lease let go of is not renewed
        if (this.#closed) return
        for (const call of live) {
          if (rows.get(call.id)?.killRequested === true && !call.killed) call._kill()
        }
        const now = this.#now()
        if (now - this.#beaten >= this.#beatEvery) {
          this.#beaten = now
          await this.#renew(now)
          // another tab's calls lapse while this one runs its own: its
          // beat is a reconcile too
          await this.reconcile()
        }
      }
      for (const call of live) call._interruptAgain()
    } finally {
      this.#ticking = false
    }
  }

  #stopWatch(): void {
    if (this.#watcher !== null) clearInterval(this.#watcher)
    this.#watcher = null
  }

  /** Stop watching and let go of this table's liveness: the calls it
   *  still runs lapse for another table to find lost. Rows stay. */
  close(): void {
    this.#closed = true
    this.#stopWatch()
    if (this.#locked !== null) this.#liveness?.release(this.#owner)
    this.#locked = null
  }
}

function mint(): string {
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(6))
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
}

function unknown(id: string): string {
  return `no call ${JSON.stringify(id)} is kept here`
}

function noChild(name: string): string {
  return `no delegate ${JSON.stringify(name)} is recorded here`
}

/** Whether the agent is owed a note about `call` it has not had: a lost
 *  call, a delegate's run that ended, or a detached call that ended,
 *  none of them told of yet nor unsaid. */
function owed(call: Call): boolean {
  if (call.fire || call.noted || call.quiet) return false
  if (call.state === 'lost') return true
  if (call.child !== null) return call.state !== 'running'
  return call.detached && call.state !== 'running'
}

/** Whether `call`'s note went in and may still be queued, so a
 *  {@link CallTable.unsay} of its turn would take it back. */
function unheard(call: Call): boolean {
  return !call.fire && call.noted && !call.heard && !call.quiet
}

/** The note that tells of `call`'s end or loss, given its output: its
 *  text, its label, and the answer it carries. A delegate's run is told
 *  of with its answer: the one it gave, or, for one lost or stopped, an
 *  answer saying so. */
export function noteParts(
  call: Call,
  output: string | null,
): { text: string; label: string; answer: Answer | null } {
  if (call.child === null) return { text: noteText(call), label: CALLS_LABEL, answer: null }
  const answer =
    call.state === 'done' && output !== null
      ? decodeAnswer(preview(output))
      : call.state === 'lost'
        ? lostAnswer(call)
        : killedAnswer(call)
  return { text: renderAnswer(answer), label: `delegate ${call.child}`, answer }
}

/** The note that tells of `call`'s end or loss. */
export function noteText(call: Call): string {
  const what = `Call ${call.id} (${call.tool}: ${call.summary})`
  if (call.state === 'lost') {
    let where: string
    if (call.landing) {
      where = ` It was landing its change by then, so the change may already be in the workspace (ws-git log shows it); if it is not, it is on session ${call.fork}.`
    } else if (call.fork !== null) {
      where = ` Nothing it did was applied to the workspace; anything it did is on session ${call.fork} (ws-git diff ${call.fork} shows it).`
    } else {
      where = ' Whatever it wrote before then may be partly in the workspace.'
    }
    return `${what} was lost: the tab running it closed, or stopped renewing its hold on the call, before it finished.${where}`
  }
  let how: string
  if (call.state === 'killed') how = 'was stopped'
  else if (call.state === 'failed') how = 'failed'
  else if (call.state === 'held') {
    how = `finished, but its change was not applied to the workspace; it is on session ${call.fork}`
  } else if (call.error) how = 'ended with an error'
  else how = 'finished'
  return `${what} ${how}.`
}
