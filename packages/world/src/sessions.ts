/**
 * Delegation, host-side: fork a session, hand it to a runner, and keep
 * each run as a row in a call table. After nontainer's `sessions`
 * module.
 *
 * A subagent is a branch. Everything delegation needs already exists:
 * `fork` gives the child the whole world at a real commit, `merge` and
 * `checkout(ref, {paths})` bring its work back, `diff` says what it
 * touched. What this adds is the calling convention over them: who
 * mints the child's name, who hands it to the loop, where the answer
 * comes back, and who makes the child's work mergeable.
 *
 * {@link Sessions} is built by the embedder over a parent workspace, a
 * {@link SessionRunner} and the parent's inbox, and {@link sessionsTool}
 * exposes it to a model as the `sessions` tool. Two rules earn their
 * place here rather than in the runner:
 *
 * - **The fork point is a commit, and the helper takes it.** `fork`
 *   lands the parent's pending writes first, so the child's base is a
 *   state that existed. The runner is handed that commit (`forkedAt`)
 *   before the first turn, because the provenance header a delegate
 *   arrives with names it.
 * - **Everything a delegate wrote is its answer.** A delegate that
 *   never used ws-git answers at its branch head, where autocommit put
 *   every write. One that committed and then wrote more would answer
 *   with less than it did, so when it answers, the remainder is
 *   committed for it, and the answer names that commit.
 *
 * **Runs are rows.** Each run of a delegate is a row in a
 * {@link CallTable} (tool `sessions`), beside the calls the session's
 * tools run, and what belongs to the child rather than to one run is
 * the table's {@link Child} record. The answer is the run's row output,
 * and it reaches the parent as that row's note in the parent's inbox,
 * the moment it lands: a tool result delivers it, or a woken turn opens
 * with it. {@link Sessions.result} reads an answer again, and
 * {@link Sessions.collect} reads it and takes the pending note back, for
 * a caller that hands it on itself. By default the table is in memory
 * and lasts as long as the helper; on `store.calls(session)` every tab
 * on the store sees the same jobs and answers, and {@link jobs} reads
 * them from that table with no workspace open.
 *
 * A delegate still working can be asked again: the ask goes into the
 * child's own inbox (`store.inbox(child)`, which its runner drives the
 * child's turns with), and the run reads it at its next tool result. One
 * the run never reads starts the next run of the job when it lands, so
 * every ask gets an answer. Each run answers in its own note.
 */

import {
  type Answer,
  type AnswerStatus,
  type Ask,
  type Changed,
  type Job,
  NOTHING_CHANGED,
  bareAnswer,
  killedAnswer,
  leaveUnanswered,
  lostAnswer,
  renderAnswer,
  unansweredText,
} from './answers'
import {
  type Call,
  type CallRows,
  CallTable,
  type Child,
  type Lease,
  type LiveCall,
  decodeAnswer,
  encodeAnswer,
  latestRun,
  noteId,
  noteParts,
  summarize,
} from './calltable'
import {
  BranchExpiredError,
  JobRunningError,
  ScopeClosedError,
  SessionExistsError,
  SessionsError,
  WorldError,
} from './errors'
import { mergeBase } from './history'
import type { Inbox, NoteState } from './inbox'
import { WAKE_HINT, warn } from './inbox'
import { SESSION_ID_RE } from './names'
import type { HostCall } from './profile'
import { repr } from './repr'
import type { Store } from './store'
import { SESSIONS_DESCRIPTION } from './tools/descriptions'
import type { Tool, ToolOutput, WaitStop } from './tools/tools'
import { Wake } from './wake'
import type { Inherit, Workspace } from './workspace'

export type {
  Answer,
  AnswerStatus,
  Ask,
  AskState,
  Changed,
  Job,
  JobStatus,
} from './answers'
export { BranchExpiredError, JobRunningError, SessionsError } from './errors'
export { renderAnswer } from './answers'

// ---------------------------------------------------------------------------
// The runner
// ---------------------------------------------------------------------------

/** What a runner returns: the reply's text, or the parts of an answer
 *  only the runner knows. The host fills in the rest (ref, branch,
 *  changed paths, its share of the provenance). */
export type Reply =
  | string
  | {
      readonly text: string
      readonly status?: AnswerStatus
      readonly artifacts?: readonly (readonly [string, string])[]
      readonly provenance?: Readonly<Record<string, unknown>>
    }

/** What a runner is given beside the session and the task. */
export interface RunOptions {
  /** The ask's budget, or the helper's; the runner interprets it. */
  readonly budget: unknown
  /** The commit the child was forked from: a runner needs it before
   *  the child's first turn, for the header that says who asked. */
  readonly forkedAt: string | null
  /** Aborted when the run is stopped: a cancel, a kill of its row, a
   *  stop of the turn that asked for it. */
  readonly signal: AbortSignal
}

/**
 * The loop seam: run this session with this task, and answer. The
 * embedder's, since the world has no model. A runner that throws
 * doesn't lose the job: it resolves as `failed` with the error's text.
 *
 * A reply is the answer only when the child has nothing outstanding: a
 * delegate that ends its turn to wait for its own delegates, or with a
 * note from its caller unread, replies with that waiting. A runner runs
 * the child's turns through {@link untilSettled}, which wakes it until
 * nothing is outstanding.
 *
 * The runner drives the child's turns with the child's own inbox
 * (`ws.inbox()` on the child's workspace, the same notes as
 * `store.inbox(child)`): a follow-up asked while the child works is put
 * there. A runner that gives the child an inbox of its own loses
 * nothing (an ask it never reads starts the next run), but the child
 * hears it only after it has answered.
 */
export interface SessionRunner {
  run(session: string, task: string, opts: RunOptions): Promise<Reply> | Reply
}

// ---------------------------------------------------------------------------
// Names
// ---------------------------------------------------------------------------

/** What joins a parent's name to a child's: a session id holds no
 *  separator, and a dot keeps the scope visible. */
export const SEPARATOR = '.'

/** How many minted names to try; each miss adds a numeric suffix. Also
 *  how many times an ask defers to a run starting or landing at once. */
const MINT_TRIES = 8

const ADJECTIVES = (
  'amber brave brisk calm clever curious dapper eager fond gentle glad ' +
  'keen lucky merry mild noble patient plucky quiet rapid ready sleepy ' +
  'snug solemn spry steady sunny swift tidy vivid warm wise'
).split(' ')
const ANIMALS = (
  'badger bison crane cricket dingo falcon ferret finch gecko heron ibis ' +
  'jackal koala lemur lynx magpie marten mole narwhal otter owl panda ' +
  'puffin quail raven seal shrew stoat tapir tiger walrus wombat'
).split(' ')

/** Two words, hyphenated: a child's name as a person types it. */
export function petName(random: () => number = Math.random): string {
  const pick = (words: readonly string[]) => words[Math.floor(random() * words.length)] as string
  return `${pick(ADJECTIVES)}-${pick(ANIMALS)}`
}

/** The first non-empty line of a text, without a heading's `#`s, at
 *  most 72 characters. */
function firstLine(text: string): string {
  for (const line of text.split(/\r\n|\r|\n/)) {
    const stripped = line
      .trim()
      .replace(/^[# ]+/, '')
      .trim()
    if (stripped !== '') return Array.from(stripped).slice(0, 72).join('')
  }
  return 'delegated work'
}

/** `work`, unless `signal` aborts first: then the signal's reason,
 *  thrown, and `work` left to go on. */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) return work
  if (signal.aborted) return Promise.reject(signal.reason)
  return new Promise<T>((resolve, reject) => {
    const stop = () => reject(signal.reason)
    signal.addEventListener('abort', stop, { once: true })
    work.then(
      (value) => {
        signal.removeEventListener('abort', stop)
        resolve(value)
      },
      (e) => {
        signal.removeEventListener('abort', stop)
        reject(e)
      },
    )
  })
}

/** A runner's failure as the caller reads it: the error, named, and no
 *  stack (the frames are the embedder's loop). */
function errorText(e: unknown): string {
  if (e instanceof Error) return e.message === '' ? e.name : `${e.name}: ${e.message}`
  return String(e)
}

function answerOf(reply: Reply): Answer {
  const r = typeof reply === 'string' ? { text: reply } : reply
  return {
    ...bareAnswer(
      typeof r.text === 'string' ? r.text : String(r.text),
      r.status ?? 'answered',
      null,
    ),
    artifacts: r.artifacts ?? [],
    provenance: r.provenance ?? {},
  }
}

function mint(): string {
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(6))
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
}

// ---------------------------------------------------------------------------
// The helper
// ---------------------------------------------------------------------------

/** @internal One occurrence owns these replies until the schedule lands. */
interface FireScope {
  readonly id: string
  readonly signal: AbortSignal
  readonly replies: Map<string, Answer>
  readonly collected: Set<string>
}

export interface SessionsOptions {
  /** @internal An isolated occurrence, independent of the home turn. */
  readonly fire?: FireScope
  /** The parent session's inbox, where every answer is put as a note
   *  the moment it lands: `ws.inbox()`, or the inbox the harness hands
   *  its turns. Required: that note is how an answer reaches the
   *  parent. */
  readonly inbox: Inbox
  /** The call table to keep the runs in, which must tell `inbox`: a
   *  table of the helper's own, in memory, unless one is given
   *  (`store.calls(session)` for one every tab shares). The helper's own
   *  is attached to the workspace (`ws.attachCalls`) when none is, and
   *  taken off as the helper closes, so a turn that ends cancelled stops
   *  the delegates it asked; one given is attached by whoever gave it. */
  readonly calls?: CallTable
  /** Handed to the runner when an ask names none. */
  readonly budget?: unknown
  /** How many runs go at once (default 4); the rest wait their turn. */
  readonly maxWorkers?: number
  /** The provenance this session's own work descends from: a runner
   *  that builds a helper for a delegate passes the delegate's, so an
   *  answer three hops down names every source. */
  readonly chain?: readonly string[]
  /** The clock, in milliseconds since the epoch. */
  readonly now?: () => number
}

export interface AskOptions {
  /** A name for the child (scoped as `<session>.<name>`); one already
   *  taken is refused. Left out, a pet name is minted. */
  readonly name?: string
  /** Narrow what the child sees (see `ForkOptions.paths`); `[]` is an
   *  empty view. */
  readonly paths?: readonly string[] | string | null
  /** Whether the conversation at the fork point comes along. Left out:
   *  `'fresh'` from this session, `'full'` from `forkFrom`. */
  readonly inherit?: Inherit
  /** Fork elsewhere: a session as it is now (its bare name), a store
   *  tag, or `session@commit`. A store tag wins over a session of the
   *  same name. */
  readonly forkFrom?: string
  /** Give a new task to a child this session already has: its branch
   *  and conversation kept, no second fork. A child whose run is in
   *  flight gets it in that run. */
  readonly resume?: string
  /** Wait for the job to stop running and return its answer, rather
   *  than the job. */
  readonly wait?: boolean
  /** Allow a first line of NOTHING or an explicit nothing status to
   * retain the answer without posting a note. Applies to this run only. */
  readonly allowNothing?: boolean
  /** Stop waiting: an aborted wait throws the signal's reason, and the
   *  job runs on, its answer coming back as a note as an ask's without
   *  `wait` does. */
  readonly signal?: AbortSignal
  /** This ask's budget, over the helper's. */
  readonly budget?: unknown
  /** Run this job on another runner. */
  readonly runner?: SessionRunner
  /** The code call the ask is made from, for a host method declared
   *  `withCall`: the fork then runs as part of that call, rather than
   *  queueing behind it. */
  readonly call?: HostCall
  /** @internal A terminal ask takes the last commit, excluding pending edits. */
  readonly committedOnly?: boolean
}

/** How long one look of a wait lasts at most, in milliseconds: a run in
 *  another tab, or one whose lease lapses, wakes nobody here. */
export const POLL = 500

/** A branch is taken by a run, here or in another tab: the ask defers
 *  to it. */
class InFlight extends SessionsError {
  override readonly name: string = 'InFlight'
}

/** The helpers open over each session of each store, oldest first. */
const OPEN = new WeakMap<Store, Map<string, Sessions[]>>()

/** What the settling loop and the tool reach of a helper beyond its
 *  public verbs. */
interface Internals {
  outstanding(): Promise<string[]>
  awaitNews(ms: number): Promise<void>
  cancel(name: string): Promise<[Job, boolean | null]>
}

const INTERNALS = new WeakMap<Sessions, Internals>()

function internals(sessions: Sessions): Internals {
  return INTERNALS.get(sessions) as Internals
}

/** One run this helper started, until it ends. */
interface RunEntry {
  readonly token: number
  readonly done: Promise<void>
  ended: boolean
}

/**
 * Delegation over one parent workspace: {@link ask}, {@link list},
 * {@link result}, {@link collect}, {@link cancel}, {@link pin}.
 *
 * Build it over the parent with the parent's inbox, and close it when
 * the session ends. Closing waits for the runs in flight; the branches
 * stay. While open it is the session's helper, which
 * {@link Sessions.of} finds.
 */
export class Sessions {
  readonly #ws: Workspace
  readonly #runner: SessionRunner
  readonly #inbox: Inbox
  readonly #table: CallTable
  readonly #fire: FireScope | undefined
  readonly #ownTable: boolean
  readonly #budget: unknown
  readonly #maxWorkers: number
  readonly #chain: readonly string[]
  readonly #now: () => number
  /** Who this helper is in its runs' ids, unique across tabs: a run id
   *  is `<owner>.<token>`. */
  readonly #owner = mint()
  /** Branches with a run in flight in this helper, each held by the run
   *  (its token) that reserved it, so a run that ends after the next one
   *  took its branch over doesn't hand that branch away. */
  readonly #busy = new Map<string, number>()
  #token = 0
  /** Each run's live handle in the call table, by token: what the table
   *  renews the lease of, and what a kill reaches. */
  readonly #lives = new Map<number, LiveCall>()
  readonly #aborts = new Map<number, AbortController>()
  /** What each run in flight runs on, for the run its unread asks
   *  start. */
  readonly #runArgs = new Map<number, { runner: SessionRunner; budget: unknown }>()
  /** Each child's latest run in this helper. */
  readonly #runs = new Map<string, RunEntry>()
  /** Every run until it ends. */
  readonly #all = new Set<Promise<void>>()
  /** Each child's shared inbox, opened on first use. */
  readonly #inboxes = new Map<string, Inbox>()
  readonly #waiters = new Set<() => void>()
  #running = 0
  readonly #slots: (() => void)[] = []
  #closed = false
  #closing: Promise<void> | null = null

  constructor(ws: Workspace, runner: SessionRunner, opts: SessionsOptions) {
    const inbox = opts?.inbox
    if (inbox === undefined || inbox === null) {
      throw new SessionsError(
        `sessions needs an inbox: an answer comes back as a note. Pass inbox: ws.inbox() (or store.inbox(${repr(ws.session)})), or the inbox the harness hands its turns`,
      )
    }
    if (inbox.name !== null && inbox.name !== ws.session) {
      throw new SessionsError(
        `that inbox is session ${repr(inbox.name)}'s, and these answers are for ${repr(ws.session)}: pass ws.inbox()`,
      )
    }
    this.#now = opts.now ?? Date.now
    this.#ownTable = opts.calls === undefined
    const calls =
      opts.calls ?? new CallTable({ inbox, store: ws.store, now: this.#now, liveness: null })
    checkTable(calls, inbox, ws.session)
    this.#ws = ws
    this.#runner = runner
    this.#inbox = inbox
    this.#table = calls
    this.#budget = opts.budget
    this.#maxWorkers = opts.maxWorkers ?? 4
    this.#chain = [...(opts.chain ?? [])]
    // The table a turn on the workspace closes its scope on as it ends
    // cancelled or interrupted, so the delegates the turn asked stop with
    // it. A table the embedder passed, or one already attached, is left
    // as it is.
    if (this.#ownTable && ws.calls === null) ws.attachCalls(calls)
    INTERNALS.set(this, {
      outstanding: () => this.#outstanding(),
      awaitNews: (ms) => this.#awaitNews(ms),
      cancel: (name) => this.#cancel(name),
    })
    this.#fire = opts.fire
    if (this.#fire) return
    const sessions = OPEN.get(ws.store) ?? new Map<string, Sessions[]>()
    OPEN.set(ws.store, sessions)
    sessions.set(ws.session, [...(sessions.get(ws.session) ?? []), this])
  }

  /**
   * The helper delegating for `ws`'s session: the one built last over
   * it that isn't closed, or null. A host object built for a world
   * finds it at the call, so its jobs are the world's delegates.
   */
  static of(ws: Workspace): Sessions | null {
    const helpers = OPEN.get(ws.store)?.get(ws.session) ?? []
    for (const helper of [...helpers].reverse()) if (!helper.closed) return helper
    return null
  }

  /** The session this helper delegates for. */
  get session(): string {
    return this.#ws.session
  }

  /** The call table the jobs are kept in: each run a row, each child a
   *  record. */
  get calls(): CallTable {
    return this.#table
  }

  /** The inbox answers are put into as they land. */
  get inbox(): Inbox {
    return this.#inbox
  }

  /** Whether {@link close} has begun: a closed helper asks nothing more,
   *  and a wait on it ends at once. */
  get closed(): boolean {
    return this.#closed
  }

  toString(): string {
    return `<sessions of ${repr(this.#ws.session)}: ${this.#busy.size} running here>`
  }

  // -- the verbs ------------------------------------------------------------

  /**
   * Delegate `task` to a fork of this session: the {@link Job} at once,
   * or with `wait`, the {@link Answer} once the job stops running.
   *
   * The child is a fork under a name scoped to this session
   * (`parent.sleepy-otter`), taken at a real commit: pending writes
   * here land first, and that commit is the merge base. An empty
   * `paths` forks from the last commit, landing nothing. Whatever the
   * child does stays on its branch: merging it, taking files from it
   * or leaving it is the caller's step.
   *
   * The run is a row in the call table, recorded in the turn attempt
   * the ask came in (`ws.turnForCall()`), so a stop of that turn stops
   * it. Its answer comes back as a note in the session's inbox.
   *
   * A resume of a child whose run is in flight goes into that run: the
   * task is put into the child's inbox, recorded on the run's row, and
   * the run's job is returned. Options that would shape a new run are
   * refused then, and so is an ask to a run that was stopped and is
   * still stopping. A resume of a finished job starts its next run; an
   * answer the parent hasn't heard yet stays its own note.
   *
   * @throws ScopeClosedError when the turn the ask came in was stopped:
   *   nothing is asked.
   */
  ask(task: string, opts: AskOptions & { readonly wait: true }): Promise<Answer>
  ask(task: string, opts?: AskOptions & { readonly wait?: false }): Promise<Job>
  ask(task: string, opts?: AskOptions): Promise<Job | Answer>
  async ask(task: string, opts: AskOptions = {}): Promise<Job | Answer> {
    this.#checkOpen()
    await this.#reconcile()
    await this.#checkTurn()
    if (opts.resume !== undefined) return this.#askResume(task, opts.resume, opts)
    return this.#ask(task, opts)
  }

  /** Every job this session has asked for, oldest first: each child as
   *  its latest run left it. A child an edit unsaid is left out. A read:
   *  a run whose tab closed shows running until something reconciles
   *  the table (an ask, a cancel, a wait, or the host). {@link jobs}
   *  reads the same from a call table alone. */
  async list(opts: { scheduled?: boolean } = {}): Promise<Job[]> {
    const rows = await this.#rows()
    return jobsOf(rows, false).filter((job) => {
      const owner = rows.children.get(job.name)?.fire
      return this.#fire ? owner === this.#fire.id : opts.scheduled !== false || !owner
    })
  }

  /**
   * The answer for job `name` (or the child scoped under it): its latest
   * run's. A run that was lost, or stopped before it answered, reads as
   * a failed answer saying so. A read: it changes nothing, the answer's
   * note included.
   *
   * @throws JobRunningError while it runs.
   * @throws BranchExpiredError once the sweep has taken its branch.
   * @throws SessionsError for no such job.
   */
  async result(name: string): Promise<Answer> {
    return (await this.#answer(name))[2]
  }

  /**
   * {@link result}, for a caller that hands the answer on itself: the
   * answer's note is taken back while still pending, so the model
   * doesn't read it twice. One already delivered is the caller's in its
   * turn, and stays. The `sessions result` action and an ask that waited
   * collect this way, and so does a host that returns a delegate's
   * answer to the code that asked for it.
   *
   * The note is put first, in case the run's own put hasn't come yet: a
   * put of the same id later finds it withdrawn, and adds nothing. So is
   * the note of a run being stopped whose runner has yet to return: the
   * caller hands the model the stop now.
   *
   * @throws as {@link result} does.
   */
  async collect(name: string): Promise<Answer> {
    const [, row, answer] = await this.#answer(name)
    if (this.#fire) this.#fire.collected.add(row.id)
    if (row.quiet) return answer
    if (row.state === 'running') await this.#putStopped(row)
    else await this.#post(row.id)
    await this.#withdraw(row)
    return answer
  }

  /**
   * Wait for job `name` to stop running and collect its answer, as an
   * ask's `wait` does. `until` is asked on every look that found no
   * answer to return: once it says to stop, the wait returns null and
   * the job goes on, its answer coming back as a note as if nobody had
   * waited. An aborted `signal` throws its reason, the job going on too.
   *
   * @throws as {@link result} does, for a job this helper doesn't have.
   */
  async wait(
    name: string,
    opts: {
      readonly signal?: AbortSignal
      readonly until?: () => boolean | Promise<boolean>
    } = {},
  ): Promise<Answer | null> {
    const key = this.#resolve(name, await this.#rows())
    return this.#waitJob(key, opts.signal, opts.until)
  }

  /** The commit job `name` was forked from: the merge base for its
   *  work. Recorded in the child's record, so an expired job still
   *  answers. */
  async base(name: string): Promise<string | null> {
    const rows = await this.#rows()
    const child = rows.children.get(name)
    if (child === undefined) throw new SessionsError(this.#unknown(name, rows))
    return child.base
  }

  /**
   * Stop job `name`'s run; returns the job, `killed`. It is a kill of
   * the run's row in the call table, which `ws-ps kill` is too: the row
   * says so at once, and the run, here or in another tab on a shared
   * table, is stopped (its signal aborted) and its answer discarded
   * when it lands. A note tells the agent once it has ended. Nothing is
   * committed for it and nothing deleted. A job that has already
   * answered comes back unchanged.
   *
   * The follow-ups the run was to answer are left unanswered
   * ({@link Job.asks}), and their notes taken back. An answer an
   * earlier run gave stays as it is, with its note.
   */
  async cancel(name: string): Promise<Job> {
    return (await this.#cancel(name))[0]
  }

  /**
   * Pin job `name` out of the retention sweep, or with `pinned: false`
   * put it back in; returns the job. Either way the job is touched:
   * un-pinned, its idle time counts from now.
   *
   * @throws BranchExpiredError for pinning a job the sweep has taken.
   * @throws SessionsError for no such job.
   */
  async pin(name: string, opts: { pinned?: boolean } = {}): Promise<Job> {
    const rows = await this.#rows()
    const key = this.#resolve(name, rows)
    if (!rows.children.has(key)) throw new SessionsError(this.#unknown(key, rows))
    let child: Child
    try {
      child = await this.#table.pin(key, opts)
    } catch (e) {
      if (!(e instanceof BranchExpiredError)) throw e
      throw new BranchExpiredError(
        `job ${repr(key)} expired: its branch was already swept, so there is nothing to pin. Ask again (sessions ask) and pin the new job while its answer is fresh.`,
      )
    }
    return jobOf(child, latestRun(await this.#rows(), key))
  }

  /** Stop taking asks and wait for the runs in flight. The branches
   *  stay. Every call waits, a second as well as the first. */
  close(): Promise<void> {
    this.#closing ??= this.#close()
    return this.#closing
  }

  async #close(): Promise<void> {
    this.#closed = true
    this.#notify()
    const helpers = OPEN.get(this.#ws.store)
    const left = (helpers?.get(this.#ws.session) ?? []).filter((h) => h !== this)
    if (left.length > 0) helpers?.set(this.#ws.session, left)
    else helpers?.delete(this.#ws.session)
    // a run that carries asks into the next starts it as it lands
    while (this.#all.size > 0) await Promise.allSettled([...this.#all])
    for (const inbox of this.#inboxes.values()) inbox.close()
    this.#inboxes.clear()
    if (this.#ownTable) {
      if (this.#ws.calls === this.#table) this.#ws.attachCalls(null)
      this.#table.close()
    }
  }

  // -- asking ---------------------------------------------------------------

  /** {@link ask} with `resume`: into the run in flight on the child when
   *  there is one, else a run of its own. A run may start or land
   *  between the two looks, so each defers to the other a few times. */
  async #askResume(task: string, resume: string, opts: AskOptions): Promise<Job | Answer> {
    // `inherit: 'fresh'` is what every resume is, so only 'full' shapes.
    // A runner says how a run this ask starts would run, and the tool
    // passes its embedder's on every call: the run in flight keeps its own.
    const rows = await this.#rows()
    const name = this.#resolve(resume, rows)
    if (rows.children.get(name)?.fire && !this.#fire)
      throw new SessionsError('Only the originating schedule run can resume this delegate')
    if (this.#fire && latestRun(rows, name)?.state === 'running')
      throw new SessionsError('A schedule can resume only its own completed delegate')
    const shaping: string[] = (['paths', 'inherit', 'forkFrom', 'budget'] as const).filter(
      (key) =>
        opts[key] !== undefined &&
        opts[key] !== null &&
        !(key === 'inherit' && opts[key] === 'fresh'),
    )
    if (opts.allowNothing) shaping.push('allowNothing')
    for (let attempt = 0; attempt < MINT_TRIES; attempt++) {
      const sent = await this.#send(task, resume, opts, shaping)
      if (sent !== null) return sent
      try {
        return await this.#ask(task, opts)
      } catch (e) {
        if (!(e instanceof InFlight)) throw e
        // brought up to date before the next look: a run whose lease
        // lapsed is reported lost first
        await this.#reconcile()
      }
    }
    throw new SessionsError(this.#stillRunning(resume))
  }

  /** {@link ask} once it is known to start a run of its own. */
  async #ask(task: string, opts: AskOptions): Promise<Job | Answer> {
    const runner = opts.runner ?? this.#runner
    const started = this.#now()
    const resuming = opts.resume !== undefined
    const inherit = opts.inherit ?? (opts.forkFrom !== undefined && !resuming ? 'full' : 'fresh')
    if (inherit !== 'fresh' && resuming) {
      throw new SessionsError(
        "inherit must be 'fresh' when resuming: a child resumed keeps the conversation it already has, and there is no second fork to seed. A brief is content the task carries",
      )
    }
    let name: string
    let base: string | null
    let origin: readonly [string, string] | null
    let source: string | null = null
    if (opts.resume !== undefined) {
      const [previous, from] = await this.#resumed(opts.resume, opts.forkFrom)
      name = previous.name
      base = null
      origin = from
    } else {
      origin = null
      if (opts.forkFrom !== undefined) {
        const [given, commit, from] = await this.#origin(opts.forkFrom)
        origin = [given, commit]
        source = from
      }
      ;[name, base] = await this.#fork(opts.name, {
        paths: opts.paths,
        inherit,
        at: origin?.[1] ?? (opts.committedOnly ? this.#ws.head : undefined),
        call: opts.call,
      })
      // The runner reopens the branch, possibly in a different process.
      // The parent's own call table may be in memory only.
      try {
        const calls = this.#ws.store.calls(name)
        try {
          await calls.records.change((rows) => {
            rows.delegate = true
            return { result: undefined }
          })
        } finally {
          calls.close()
        }
      } catch (error) {
        await this.#discardFork(name)
        throw error
      }
    }
    let job: Job
    try {
      job = await this.#submit(name, task, origin, base, opts.budget ?? this.#budget, {
        resuming,
        runner,
        source,
        started,
        allowNothing: opts.allowNothing === true,
      })
    } catch (e) {
      // The turn that asked was stopped while the child was being
      // forked: nothing was asked, and the branch goes too.
      if (!resuming && e instanceof ScopeClosedError) await this.#discardFork(name)
      throw e
    }
    if (opts.wait === true) return this.#waitJob(name, opts.signal)
    return job
  }

  /** Refuse an ask made in a turn attempt that was stopped, before
   *  anything is forked or sent. The change that adds the run checks
   *  again, for a stop that comes while the fork is being made. */
  async #checkTurn(): Promise<void> {
    if (this.#fire) return
    const turn = this.#ws.turnForCall()
    if (turn !== null && (await this.#table.closed(turn.scope))) {
      throw new ScopeClosedError(
        `turn attempt ${JSON.stringify(turn.scope)} was stopped: sessions ask did not start`,
      )
    }
  }

  /** Delete the branch forked for an ask refused before any run of it
   *  started. Never throws: the refusal is what the caller hears. */
  async #discardFork(name: string): Promise<void> {
    try {
      await this.#ws.store.delete([name])
    } catch (e) {
      warn(`sessions: could not delete ${name}'s branch`, e)
    }
  }

  /**
   * Reserve the job's branch, add its run to the table, and start it.
   * The branch is reserved before the first await and given back if
   * anything fails, so two callers resuming one child can't both start
   * a run. The run is a new row, and the child's record is written in
   * the same change: a resumed child keeps its record (where it was
   * forked from, its base, its pin), read in that change, so a pin that
   * lands meanwhile isn't overwritten. On a shared table the same change
   * refuses a child whose run another helper holds, and one a sweep has
   * expired since the resume looked.
   */
  async #submit(
    name: string,
    task: string,
    origin: readonly [string, string] | null,
    base: string | null,
    budget: unknown,
    opts: {
      resuming: boolean
      allowNothing: boolean
      runner: SessionRunner
      source: string | null
      started: number
    },
  ): Promise<Job> {
    this.#checkOpen()
    if (this.#busy.has(name)) throw new InFlight(this.#stillRunning(name))
    const token = ++this.#token
    this.#busy.set(name, token)
    const run = this.#runId(token)
    const turn = this.#fire ? null : this.#ws.turnForCall()
    const scope = turn?.scope ?? null
    const turnRun = turn?.runId ?? null
    let installed: { job: Job; base: string | null; rowId: string }
    try {
      const lease = await this.#table._lease()
      const now = this.#now()
      installed = await this.#table.records.change((rows) => {
        if (this.#fire) {
          const owner = rows.calls.get(this.#fire.id)
          if (
            owner?.state !== 'running' ||
            owner.owner !== this.#table.owner ||
            owner.killRequested ||
            this.#fire.signal.aborted
          )
            throw new ScopeClosedError('schedule run has stopped')
        }
        const askedIn = this.#table.admit(rows, scope, turnRun, 'sessions ask')
        const current = rows.children.get(name)
        const latest = latestRun(rows, name)
        if (this.#held(latest, now)) throw new InFlight(this.#stillRunning(name))
        // a run whose lease lapsed since the ask reconciled: marked lost
        // first, on the retry, so its loss is told
        if (opts.resuming && this.#lapsed(latest, now)) {
          throw new InFlight(this.#stillRunning(name))
        }
        if (opts.resuming && (current === undefined || current.expired)) {
          throw new BranchExpiredError(this.#swept(name))
        }
        let record: Child
        if (opts.resuming && current !== undefined) {
          record = { ...current, touched: now, origin: origin ?? current.origin }
          // asked for again: said, by this turn's run
          if (record.unsaid) record = { ...record, unsaid: false, run: askedIn, scope }
        } else {
          record = {
            ...(this.#fire && { fire: this.#fire.id }),
            name,
            base,
            source: opts.source,
            origin,
            pinned: false,
            touched: now,
            expired: false,
            run: askedIn,
            scope,
            unsaid: false,
          }
        }
        rows.children.set(name, record)
        const row = runCall(rows, name, run, task, lease, now, [], { scope, turnRun: askedIn })
        return {
          result: { job: jobOf(record, row), base: record.base, rowId: row.id },
          removed: this.#table.trim(rows),
        }
      })
    } catch (e) {
      this.#release(name, token)
      throw e
    }
    this.#lives.set(
      token,
      this.#table.adopt(installed.rowId, () => this.#killRun(name, token)),
    )
    this.#start(name, task, budget, token, opts.runner, installed.base, opts.allowNothing)
    // a kill between the row and its live handle found no handle to
    // reach, and left its request in the row
    const row = runRow(await this.#rows(), name, run)
    if (row?.killRequested === true) await this.#doKill(name, token)
    return installed.job
  }

  /** Start run `token` of child `name`, which holds its branch already. */
  #start(
    name: string,
    task: string,
    budget: unknown,
    token: number,
    runner: SessionRunner,
    base: string | null,
    allowNothing = false,
  ): void {
    this.#runArgs.set(token, { runner, budget })
    const abort = new AbortController()
    this.#aborts.set(token, abort)
    let entry: RunEntry | null = null
    const done = this.#work(
      name,
      task,
      budget,
      token,
      runner,
      base,
      abort.signal,
      allowNothing,
    ).finally(() => {
      if (entry !== null) entry.ended = true
      this.#all.delete(done)
      this.#notify()
    })
    entry = { token, done, ended: false }
    this.#runs.set(name, entry)
    this.#all.add(done)
  }

  /**
   * Send `task` to the run in flight on `resume`; null when no run is in
   * flight, and the ask starts one of its own.
   *
   * The note goes into the child's inbox first and the ask is recorded
   * on the run's row second, in a change that checks the same run is
   * still in flight: a note then always exists by the time anyone takes
   * it back, so "not put yet" never reads as "read". When the record
   * fails, the note is taken back with `retire`, and its state before
   * says what happened to it: unread, the ask goes to whatever is
   * current; read, the run that landed covers it.
   */
  async #send(
    task: string,
    resume: string,
    opts: AskOptions,
    shaping: readonly string[],
  ): Promise<Job | Answer | null> {
    // the turn asking, which the change recording the ask checks again
    const turn = this.#fire ? null : this.#ws.turnForCall()
    const scope = turn?.scope ?? null
    const turnRun = turn?.runId ?? null
    let rows = await this.#rows()
    const name = this.#resolve(resume, rows)
    for (let attempt = 0; attempt < MINT_TRIES; attempt++) {
      const row = latestRun(rows, name)
      if (row === null || !this.#inFlight(name, row)) return null
      if (row.state === 'running' && row.killRequested) {
        throw new SessionsError(this.#stopping(name))
      }
      if (row.state !== 'running') return null
      if (this.#fire || rows.children.get(name)?.fire)
        throw new SessionsError('A scheduled delegate cannot receive follow-ups while running')
      if (shaping.length > 0) {
        throw new SessionsError(
          `${name} is still working, so this ask goes into its current run, and ${shaping.join(', ')} would shape a new run there is none of: leave it out, or ask again once it has answered`,
        )
      }
      const run = row.childRun ?? ''
      const id = askId(run)
      await this.#childInbox(name).put(task, {
        id,
        kind: 'principal',
        label: `session ${this.#ws.session}, which delegated this task to you`,
      })
      const now = this.#now()
      type Sent = readonly ['sent', Job] | readonly ['landed' | 'lost' | 'stopping', null]
      const recorded = this.#table.records.change<Sent>((rows) => {
        // a stop of the turn asking that came while the note went in
        // refuses the ask
        this.#table.admit(rows, scope, turnRun, 'sessions ask')
        const row = latestRun(rows, name)
        const child = rows.children.get(name)
        if (row === null || child === undefined || row.childRun !== run) {
          return { result: ['landed', null] }
        }
        if (row.state === 'lost') return { result: ['lost', null] }
        if (row.state !== 'running') return { result: ['landed', null] }
        if (row.killRequested) return { result: ['stopping', null] }
        const sent: Call = {
          ...row,
          asks: [...row.asks, { id, task, state: 'sent', asked: now, run }],
        }
        const touched: Child = { ...child, touched: now }
        rows.calls.set(row.id, sent)
        rows.children.set(name, touched)
        return { result: ['sent', jobOf(touched, sent)] }
      })
      let outcome: Sent[0]
      let job: Job | null
      try {
        ;[outcome, job] = await recorded
      } catch (e) {
        // not recorded: the note is taken back, and the ask refused
        await this.#retire(name, [id])
        throw e
      }
      if (outcome === 'sent' && job !== null) {
        return opts.wait === true ? this.#waitJob(name, opts.signal) : job
      }
      const before = (await this.#retire(name, [id])).get(id)
      if (outcome === 'stopping') throw new SessionsError(this.#stopping(name))
      if (outcome === 'landed' && (before === 'delivered' || before === 'settled')) {
        // the run that just landed read it, and its answer covers it
        await this.#recordRead(name, { id, task, state: 'read', asked: now, run })
        if (opts.wait === true) return this.#waitJob(name, opts.signal)
        rows = await this.#rows()
        return jobOf(rows.children.get(name) as Child, latestRun(rows, name))
      }
      // nobody read it (or a run that died did, which answers nothing):
      // ask again, into whatever is current now
      rows = await this.#rows()
    }
    throw new SessionsError(this.#stillRunning(name))
  }

  /** Add `ask`, which its run read before it landed, to that run's row.
   *  Never throws: the answer covers it either way, and only the record
   *  would be short of it. */
  async #recordRead(name: string, ask: Ask): Promise<void> {
    try {
      await this.#table.records.change((rows) => {
        const row = runRow(rows, name, ask.run)
        if (row !== null) rows.calls.set(row.id, { ...row, asks: [...row.asks, ask] })
        return { result: undefined }
      })
    } catch (e) {
      warn(`sessions: could not record an ask to ${name}`, e)
    }
  }

  /**
   * Wait for job `name` to stop running, through every run that goes
   * on with it, and collect its answer. The table is brought up to date
   * on every look, since a run in another tab whose lease lapses is
   * reported lost only by a reconcile. An answer this helper's own run
   * landed is returned once that run has ended, its branch free.
   */
  async #waitJob(name: string, signal: AbortSignal | undefined): Promise<Answer>
  async #waitJob(
    name: string,
    signal: AbortSignal | undefined,
    until: (() => boolean | Promise<boolean>) | undefined,
  ): Promise<Answer | null>
  async #waitJob(
    name: string,
    signal: AbortSignal | undefined,
    until?: () => boolean | Promise<boolean>,
  ): Promise<Answer | null> {
    for (;;) {
      await untilAborted(this.#reconcile(), signal)
      const row = latestRun(await this.#rows(), name)
      let run: Promise<void> | null = null
      if (row === null || row.state !== 'running' || row.killRequested) {
        run = this.#ending(name, row)
        if (run === null) return this.collect(name)
      } else {
        const entry = this.#runs.get(name)
        if (entry !== undefined && !entry.ended) run = entry.done
      }
      // after the look, so an answer that is there wins
      if (until !== undefined && (await until())) return null
      // nothing of this helper's to wait for, and nothing will wake it
      if (run === null && this.#closed) return this.result(name)
      await untilAborted(
        run === null ? this.#news(POLL) : Promise.race([run, this.#news(POLL)]),
        signal,
      )
    }
  }

  /** The end of this helper's run whose answer `row` shows landed,
   *  while that run has yet to end; null when there is none to wait for.
   *  A run records its answer and then still gives up its branch: a wait
   *  that ended at the record would hand back an answer whose run is
   *  still in flight. Never for a stopped or lost run. */
  #ending(name: string, row: Call | null): Promise<void> | null {
    if (row === null || row.state !== 'done') return null
    const entry = this.#runs.get(name)
    if (entry === undefined || entry.ended) return null
    return this.#runId(entry.token) === row.childRun ? entry.done : null
  }

  // -- reading --------------------------------------------------------------

  /** Job `name`'s key, latest run and answer, all from one read of the
   *  table; throws as {@link result} does. */
  async #answer(asked: string): Promise<[string, Call, Answer]> {
    const rows = await this.#rows()
    const key = this.#resolve(asked, rows)
    const child = rows.children.get(key)
    const row = latestRun(rows, key)
    if (child === undefined || row === null) throw new SessionsError(this.#unknown(key, rows))
    if (row.state === 'running' && !row.killRequested) {
      throw new JobRunningError(
        `job ${repr(key)} is still running; ask again on a later turn (sessions list shows what is outstanding)`,
      )
    }
    if (child.expired) {
      throw new BranchExpiredError(
        `job ${repr(key)} expired: its branch was swept after going idle long enough for the retention sweep to take it, so there is nothing left to read. Ask again (sessions ask), and pin the next one (sessions pin) if it should outlive that.`,
      )
    }
    if (row.state === 'lost') return [key, row, lostAnswer(row)]
    const output =
      row.state === 'done'
        ? ((await this.#table.records.outputs([row.id])).get(row.id) ?? null)
        : null
    // stopped (or being stopped) before it answered
    if (output === null) return [key, row, killedAnswer(row)]
    return [key, row, decodeAnswer(output)]
  }

  /** Put the note that tells run `row` was stopped, before the run has
   *  ended: under the row's note id, only if absent. Never throws: the
   *  run's end puts it later. */
  async #putStopped(row: Call): Promise<void> {
    try {
      const note = noteParts(row, null)
      await this.#inbox.put(note.text, {
        id: noteId(row.id, row.owner),
        kind: 'mechanism',
        label: note.label,
        call: row.id,
        ifAbsent: true,
        answer: note.answer,
      })
    } catch (e) {
      warn(`sessions: could not note run ${row.id}'s stop`, e)
    }
  }

  /** The jobs this session has not heard the end of: a run still going,
   *  or an answer whose note is not yet settled. Oldest ask first: what
   *  {@link untilSettled} asks of a delegate that has just replied. */
  async #outstanding(): Promise<string[]> {
    await this.#reconcile()
    const states = new Map(
      (await this.#inbox.store.rows()).map((row) => [row.id, row.state] as const),
    )
    const rows = await this.#rows()
    const started = new Map<string, number>()
    for (const call of rows.calls.values()) {
      if (call.child === null) continue
      const child = rows.children.get(call.child)
      if (child === undefined || child.fire !== this.#fire?.id) continue
      if (call.state === 'running' || unheard(call, child, states)) {
        const first = started.get(call.child)
        started.set(call.child, first === undefined ? call.started : Math.min(first, call.started))
      }
    }
    return [...started.keys()].sort(
      (a, b) =>
        (started.get(a) as number) - (started.get(b) as number) || (a < b ? -1 : a > b ? 1 : 0),
    )
  }

  /** Wait up to `ms` for news of this helper (an answer recorded, a run
   *  stopped or ended, a close), and on a shared table no longer than
   *  {@link POLL}, since another tab's answer wakes nobody here. At once
   *  when closed, or an answer's note is pending. */
  async #awaitNews(ms: number): Promise<void> {
    if (this.#closed) return
    if ((await this.#inbox.pending({ includeHeld: false })).some((note) => note.answer !== null))
      return
    await this.#news(this.#table.shared ? Math.min(ms, POLL) : ms)
  }

  /** Settles on the next news, or after `ms` milliseconds. */
  #news(ms: number | null): Promise<void> {
    return new Promise((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined
      const wake = () => {
        if (timer !== undefined) clearTimeout(timer)
        this.#waiters.delete(wake)
        resolve()
      }
      this.#waiters.add(wake)
      if (ms !== null) timer = setTimeout(wake, ms)
    })
  }

  #notify(): void {
    for (const wake of [...this.#waiters]) wake()
  }

  // -- stopping -------------------------------------------------------------

  /** {@link cancel}, and whether it stops the run it caught here: true
   *  for a run this helper holds, whose signal is aborted; null for one
   *  another helper drives (it is asked to, through its row), and when
   *  the job had already finished. */
  async #cancel(asked: string): Promise<[Job, boolean | null]> {
    await this.#reconcile()
    type Caught = readonly [string, Job, string | null, Ask[]]
    const [key, job, rowId, unanswered] = await this.#table.records.change<Caught>((rows) => {
      const key = this.#resolve(asked, rows)
      const child = rows.children.get(key)
      const row = latestRun(rows, key)
      if (child === undefined || row === null) throw new SessionsError(this.#unknown(key, rows))
      if (row.state !== 'running' || row.killRequested) {
        return { result: [key, jobOf(child, row), null, []] }
      }
      const [asks, unanswered] = leaveUnanswered(row.asks, row.childRun ?? '')
      const marked: Call = { ...row, killRequested: true, asks }
      rows.calls.set(row.id, marked)
      return { result: [key, jobOf(child, marked), row.id, unanswered] }
    })
    if (rowId === null) return [job, null]
    this.#notify()
    const stops = this.#busy.has(key) ? true : null
    await this.#retire(
      key,
      unanswered.map((a) => a.id),
    )
    // a run here stops now; one another tab runs is asked to, through
    // the row, which is already marked
    try {
      await this.#table.kill(rowId)
    } catch (e) {
      if (!(e instanceof WorldError)) throw e
    }
    return [job, stops]
  }

  /** A kill reached run `token`'s row (a cancel, `ws-ps kill`, a turn's
   *  stop, a request from another tab): the table's callback, which
   *  can't wait. */
  #killRun(name: string, token: number): void {
    void this.#doKill(name, token)
  }

  /** The job is stopped as {@link cancel} stops it, and the run's signal
   *  aborted. Never throws: the run's own end settles the row. */
  async #doKill(name: string, token: number): Promise<void> {
    const run = this.#runId(token)
    try {
      const unanswered = await this.#table.records.change((rows) => {
        const row = runRow(rows, name, run)
        if (row === null || row.state !== 'running') return { result: [] as Ask[] }
        // a kill that came through the table marked the row first
        const [asks, unanswered] = leaveUnanswered(row.asks, run)
        if (row.killRequested && unanswered.length === 0) return { result: [] as Ask[] }
        rows.calls.set(row.id, { ...row, killRequested: true, asks })
        return { result: unanswered }
      })
      this.#notify()
      await this.#retire(
        name,
        unanswered.map((a) => a.id),
      )
      if (this.#busy.get(name) === token) this.#aborts.get(token)?.abort()
    } catch (e) {
      warn(`sessions: stopping ${name} failed`, e)
    }
  }

  // -- running --------------------------------------------------------------

  async #acquire(signal: AbortSignal): Promise<boolean> {
    if (signal.aborted) return false
    if (this.#running < this.#maxWorkers) {
      this.#running += 1
      return true
    }
    return new Promise((resolve) => {
      const go = () => {
        signal.removeEventListener('abort', stop)
        this.#running += 1
        resolve(true)
      }
      const stop = () => {
        const i = this.#slots.indexOf(go)
        if (i >= 0) this.#slots.splice(i, 1)
        resolve(false)
      }
      this.#slots.push(go)
      signal.addEventListener('abort', stop, { once: true })
    })
  }

  #releaseSlot(): void {
    this.#running -= 1
    this.#slots.shift()?.()
  }

  /** The run, then the landing. Never throws: a job that can't resolve
   *  is one its caller waits on forever. */
  async #work(
    name: string,
    task: string,
    budget: unknown,
    token: number,
    runner: SessionRunner,
    base: string | null,
    signal: AbortSignal,
    allowNothing: boolean,
  ): Promise<void> {
    try {
      await this.#retireStrays(name, this.#runId(token))
      const stopped = () => bareAnswer('the run was stopped', 'failed', null)
      let answer: Answer
      if (!(await this.#acquire(signal))) {
        answer = stopped()
      } else {
        try {
          const prompt = allowNothing
            ? `${task}\n\nIf there is nothing to report, answer NOTHING on the first line, then give a short reason.`
            : task
          answer = answerOf(await runner.run(name, prompt, { budget, forkedAt: base, signal }))
          if (!allowNothing && answer.status === 'nothing')
            answer = { ...answer, status: 'answered' }
          if (
            allowNothing &&
            answer.status === 'answered' &&
            /^NOTHING(?:\r?\n|$)/.test(answer.text)
          ) {
            answer = {
              ...answer,
              status: 'nothing',
              text: answer.text.slice('NOTHING'.length).trim(),
            }
          }
        } catch (e) {
          answer = signal.aborted ? stopped() : answerOf({ text: errorText(e), status: 'failed' })
        } finally {
          this.#releaseSlot()
        }
      }
      await this.#settle(name, answer, token)
    } catch (e) {
      warn(`sessions: ${name}'s run could not be settled`, e)
    } finally {
      this.#aborts.delete(token)
      this.#runArgs.delete(token)
      // however it went, including ways that record no answer: freed
      // only while it's still this run's to free
      await this.#releaseRun(name, token)
    }
  }

  /** Land the answer. A failure to land is the answer plus what went
   *  wrong. */
  async #settle(name: string, answer: Answer, token: number): Promise<void> {
    try {
      await this.#land(name, answer, token)
    } catch (e) {
      await this.#record(
        name,
        {
          ...answer,
          status: 'failed',
          text: `${answer.text}\n\n[the delegate answered, and its work could not be landed: ${errorText(e)}]`,
          branch: name,
        },
        token,
      )
    }
  }

  /**
   * Say what the delegate did, and record the answer. The runner drove
   * the child through a handle of its own, so the branch is opened
   * afresh here; nothing is committed for the child but its remainder.
   * A run stopped or no longer this one's to land is left to
   * {@link record}, which says which and lands nothing.
   */
  async #land(name: string, answer: Answer, token: number): Promise<Answer> {
    const rows = await this.#rows()
    const row = runRow(rows, name, this.#runId(token))
    const record = rows.children.get(name)
    if (row === null || record === undefined || row.state !== 'running' || row.killRequested) {
      return this.#record(name, answer, token)
    }
    const store = this.#ws.store
    if (!(await store.exists(name))) {
      throw new SessionsError(`the branch ${repr(name)} is gone`)
    }
    // The parent's root, ignore and scratch patterns: what counts as
    // work is judged by them.
    const { root, ignore, scratch } = this.#ws
    const child = await store.open(name, { root, ignore, scratch })
    try {
      await this.#commitRemainder(name, child)
      const commit = (await child.index.head()) ?? child.head
      const landed: Answer = {
        ...answer,
        ref: `${child.session}@${commit}`,
        branch: child.session,
        changed: await this.#changed(record.base, child),
        uncommitted:
          (await child.index.sourceState(child.session, child.head)).uncommitted.length > 0,
        provenance: await this.#provenance(answer, child, record, row, commit),
      }
      return await this.#record(name, landed, token)
    } finally {
      await child.close()
    }
  }

  /**
   * Commit what the delegate wrote past its own last ws-git commit, so
   * its answer is everything it did. Only a delegate that used ws-git
   * has a remainder. Not while a merge of its own is unresolved: its
   * markers would reach the caller unannounced. That remainder, or one
   * that fails to commit, is left, and the answer says so.
   */
  async #commitRemainder(name: string, child: Workspace): Promise<void> {
    if ((await child.index.head()) === null) return
    try {
      const status = await child.index.status()
      if (status.staged.length === 0 && status.unstaged.length === 0) return
      if (status.mergeUnresolved.length > 0) return
      if (status.unstaged.length > 0) await child.index.stage(status.unstaged)
      await child.index.commit(
        'Work the delegate had not committed when it answered, committed by the delegation mechanism',
        { info: { committedFor: name } },
      )
    } catch (e) {
      warn(`sessions: could not commit what ${name} left uncommitted`, e)
    }
  }

  /**
   * The child's changed paths, grouped seed vs elsewhere: from where the
   * two last met (the fork point, until the parent merges the child)
   * to the child's head. A meeting point that isn't past the fork (a
   * child forked from elsewhere) leaves the fork point.
   */
  async #changed(base: string | null, child: Workspace): Promise<Changed> {
    if (base === null) return NOTHING_CHANGED
    const repo = this.#ws.store.repo
    const head = child.head
    let start = base
    const ours = await this.#parentHead()
    if (ours !== null) {
      const met = await mergeBase(repo, ours, head)
      if (met !== null && met !== base && (await mergeBase(repo, base, met)) === base) start = met
    }
    const diff = await child.diff(start, head)
    return { seed: diff.inSeed, elsewhere: diff.elsewhere }
  }

  /** This session's commit as the store has it now. */
  async #parentHead(): Promise<string | null> {
    const repo = this.#ws.store.repo
    return (await repo.branches.has(this.#ws.session))
      ? await repo.branches.get(this.#ws.session)
      : null
  }

  /**
   * Where the answer came from; the runner's own entries are kept.
   * `chain` is every hop: where the child came from (this session at
   * the fork, or the fork point it was given), then the child at its
   * answer, behind the chain this session's own work carries.
   */
  async #provenance(
    answer: Answer,
    child: Workspace,
    record: Child,
    row: Call,
    commit: string,
  ): Promise<Record<string, unknown>> {
    const source =
      record.origin !== null
        ? (record.source ?? record.origin[1])
        : record.base !== null
          ? `${this.#ws.session}@${record.base}`
          : null
    const hop = [...(source !== null ? [source] : []), `${child.session}@${commit}`]
    const extra: Record<string, unknown> = {}
    if (record.origin !== null) {
      extra.from = record.origin[0]
      // A fork point outside this session's history: a merge would
      // bring that state's files too.
      const ours = await this.#parentHead()
      const holds =
        ours !== null &&
        (await mergeBase(this.#ws.store.repo, record.origin[1], ours)) === record.origin[1]
      if (!holds) extra.outside = true
    }
    return {
      ...answer.provenance,
      session: child.session,
      commit,
      started: row.started,
      finished: this.#now(),
      chain: [...this.#chain, ...hop],
      ...extra,
    }
  }

  /**
   * Store the answer and end the run's row, starting the next run when
   * asks the run never read are left; the answer as recorded.
   *
   * A stop wins: the check and the write are one change to the table, so
   * a run whose row was killed first lands nothing and ends `killed`.
   * So does losing the lease: a run lands only while its row still runs,
   * so a run found lost while it was slow lands nothing, its answer
   * dropped rather than written over the loss.
   *
   * The runner has returned, so nothing reads the child's inbox for this
   * run any more. Every ask sent to it is `read` if its note was
   * delivered, and `carried` otherwise. The answer lands either way, as
   * this run's, with its note; asks carried start the next run of the
   * job, a new row under the same change. `carry: false` (the run could
   * not start) leaves those, and the asks it was carrying, unanswered,
   * and the answer names them.
   */
  async #record(name: string, answer: Answer, token: number, carry = true): Promise<Answer> {
    const run = this.#runId(token)
    const states = await this.#askStates(name, run)
    const seen = states ?? new Map<string, NoteState>()
    // A sender puts its note before it records the ask. A delegate may
    // already have read it and finished while the sender is between the
    // two writes. Publish the right status with the answer, even then.
    // If we cannot verify silence is safe, keep the answer audible.
    const readFollowUp =
      states === null || [...seen.values()].some((s) => s === 'delivered' || s === 'settled')
    // reserved now, so no other run takes it while the change is made
    const next = ++this.#token
    const nextRun = this.#runId(next)
    const lease = await this.#table._lease()
    const now = this.#now()
    const prompt = (asks: readonly Ask[]) => carriedPrompt(this.#ws.session, asks)
    const { outcome, recorded, rowId, carried, following } =
      await this.#table.records.change<Landing>((rows) => {
        const nothing = { recorded: answer, carried: [] as Ask[], following: null }
        const row = runRow(rows, name, run)
        if (row === null) return { result: { ...nothing, outcome: 'superseded', rowId: null } }
        if (row.state === 'running' && (row.killRequested || this.#fire?.signal.aborted)) {
          const [asks] = leaveUnanswered(row.asks, run)
          rows.calls.set(row.id, { ...row, state: 'killed', finished: now, asks })
          return { result: { ...nothing, outcome: 'killed', rowId: row.id } }
        }
        if (row.state !== 'running') {
          return { result: { ...nothing, outcome: 'fenced', rowId: null } }
        }
        const [asks, carried, unanswered] = markAsks(row.asks, seen, run, carry ? nextRun : null)
        let said = answer
        if (unanswered.length > 0) said = { ...said, text: said.text + unansweredText(unanswered) }
        if (asks.length > 0 || readFollowUp) {
          // A follow-up never opted into silence.
          said = {
            ...said,
            status: said.status === 'nothing' ? 'answered' : said.status,
            provenance: {
              ...said.provenance,
              asks: asks.map((a) => ({ task: a.task, state: a.state })),
            },
          }
        }
        rows.calls.set(row.id, {
          ...row,
          state: 'done',
          finished: now,
          answered: said.status,
          quiet: row.quiet || said.status === 'nothing',
          ref: said.ref,
          changed: said.changed,
          uncommitted: said.uncommitted,
          asks,
        })
        const following =
          carried.length > 0
            ? runCall(rows, name, nextRun, prompt(carried), lease, now, carried, {
                scope: row.scope,
                turnRun: row.run,
              }).id
            : null
        const removed = this.#table.trim(rows)
        return {
          result: { outcome: 'recorded', recorded: said, rowId: row.id, carried, following },
          added: removed.has(row.id)
            ? new Map()
            : new Map([[row.id, encodeAnswer(said, { full: true })]]),
          removed,
        }
      })
    if (this.#fire && outcome === 'recorded' && rowId !== null)
      this.#fire.replies.set(rowId, decodeAnswer(encodeAnswer(recorded)))
    let args = { runner: this.#runner, budget: this.#budget }
    if (outcome === 'recorded') {
      // Freed with the answer, before any await: a caller that reads a
      // finished status can give the child its next task at once. The
      // next run holds the branch from here, as the table says it does.
      this.#release(name, token)
      if (following !== null) {
        this.#busy.set(name, next)
        this.#lives.set(
          next,
          this.#table.adopt(following, () => this.#killRun(name, next)),
        )
        args = this.#runArgs.get(token) ?? args
      }
    }
    if ((outcome === 'recorded' || outcome === 'killed') && rowId !== null) {
      // noted before anyone is woken, so a waiter that looks at the
      // inbox finds the answer there
      await this.#post(rowId)
      this.#notify()
    }
    if (outcome === 'fenced' || outcome === 'superseded') {
      warn(
        `sessions: ${name} answered after its run lost the lease (the job was reported lost); the answer is dropped`,
        recorded.text,
      )
    }
    // The run has returned, so nothing reads its notes any more: the
    // ones it read are settled, rather than left delivered for a
    // delivery lease to requeue to whoever reads the inbox next.
    await this.#retire(name, seen.keys())
    if (following !== null) {
      await this.#retire(
        name,
        carried.map((a) => a.id),
      )
      const record = (await this.#rows()).children.get(name)
      await this.#startCarried(
        name,
        next,
        prompt(carried),
        args.runner,
        args.budget,
        record?.base ?? null,
      )
    }
    return recorded
  }

  /** Start run `token`, whose row the table already has, with the asks
   *  the last run did not read. A job stopped meanwhile starts nothing,
   *  and a closing helper lands an answer saying the run couldn't start. */
  async #startCarried(
    name: string,
    token: number,
    prompt: string,
    runner: SessionRunner,
    budget: unknown,
    base: string | null,
  ): Promise<void> {
    const row = runRow(await this.#rows(), name, this.#runId(token))
    if (row === null || row.state !== 'running' || row.killRequested) {
      await this.#releaseRun(name, token)
      return
    }
    if (this.#closed) {
      await this.#failUnstarted(name, token, new SessionsError('the sessions helper closed first'))
      return
    }
    this.#start(name, prompt, budget, token, runner, base)
  }

  /** Land an answer for run `token`, which could not start: what went
   *  wrong, with the asks it was to answer left unanswered and named.
   *  The branch is released however that goes. */
  async #failUnstarted(name: string, token: number, e: unknown): Promise<void> {
    const answer = bareAnswer(
      `the follow-ups sent after its last answer could not be started: ${errorText(e)}`,
      'failed',
      name,
    )
    try {
      await this.#record(name, answer, token, false)
    } finally {
      await this.#releaseRun(name, token)
    }
  }

  /** Give up a branch, if run `token` is the one still holding it, and
   *  end the run's row: one it never recorded an end on (a run stopped
   *  before it began, or one that could not start) ends killed, and the
   *  table lets its live handle go, which ends its lease. Never throws. */
  async #releaseRun(name: string, token: number): Promise<void> {
    this.#release(name, token)
    const run = this.#runId(token)
    const now = this.#now()
    let ended: string | null = null
    try {
      ended = await this.#table.records.change((rows) => {
        const row = runRow(rows, name, run)
        if (row === null || row.state !== 'running') return { result: null }
        const [asks] = leaveUnanswered(row.asks, run)
        rows.calls.set(row.id, { ...row, state: 'killed', finished: now, asks })
        return { result: row.id }
      })
    } catch (e) {
      warn(`sessions: could not end ${name}'s run`, e)
    }
    const live = this.#lives.get(token)
    this.#lives.delete(token)
    live?.forget()
    if (ended !== null) {
      await this.#post(ended)
      this.#notify()
    }
  }

  /** Free a branch, if this run is the one still holding it. */
  #release(name: string, token: number): void {
    if (this.#busy.get(name) === token) this.#busy.delete(name)
  }

  // -- the child's inbox ----------------------------------------------------

  /** Child `name`'s shared inbox, where an ask to its running delegate
   *  is put. */
  #childInbox(name: string): Inbox {
    let inbox = this.#inboxes.get(name)
    if (inbox === undefined) {
      inbox = this.#ws.store.inbox(name)
      this.#inboxes.set(name, inbox)
    }
    return inbox
  }

  /** End these notes in child `name`'s inbox; their states before.
   *  Never throws: a note left behind is retired as a stray when the
   *  next run starts. */
  async #retire(name: string, ids: Iterable<string>): Promise<Map<string, NoteState>> {
    const list = [...ids]
    if (list.length === 0) return new Map()
    try {
      return await this.#childInbox(name).retire(list)
    } catch (e) {
      warn(`sessions: could not retire asks to ${name}`, e)
      return new Map()
    }
  }

  /** The state of every note sent to run `run` of `name`, by id. Null
   *  when the inbox can't be read: every ask is then carried, which may
   *  repeat one and never loses one. */
  async #askStates(name: string, run: string): Promise<Map<string, NoteState> | null> {
    const prefix = askIdPrefix(run)
    try {
      const rows = await this.#childInbox(name).store.rows()
      return new Map(rows.filter((r) => r.id.startsWith(prefix)).map((r) => [r.id, r.state]))
    } catch (e) {
      warn(`sessions: could not read ${name}'s inbox`, e)
      return null
    }
  }

  /** Retire every ask in `name`'s inbox sent to a run other than `run`,
   *  before `run` starts: one left by an asker that went away between
   *  putting and recording it, or delivered to a run that has since gone.
   *  Never throws. */
  async #retireStrays(name: string, run: string): Promise<void> {
    const own = askIdPrefix(run)
    let strays: string[]
    try {
      strays = (await this.#childInbox(name).store.rows())
        .filter(
          (r) =>
            r.id.startsWith(ASK_PREFIX) &&
            !r.id.startsWith(own) &&
            (r.state === 'pending' || r.state === 'delivered'),
        )
        .map((r) => r.id)
    } catch (e) {
      warn(`sessions: could not read ${name}'s inbox`, e)
      return
    }
    await this.#retire(name, strays)
  }

  // -- the table ------------------------------------------------------------

  #rows(): Promise<CallRows> {
    return this.#table.records.rows()
  }

  /** Bring the table up to date before a verb reads it: a run in another
   *  tab whose lease lapsed is marked lost (its asks left unanswered,
   *  the session told in a note), and every run's end the session is
   *  owed a note about is told. */
  async #reconcile(): Promise<void> {
    if (await this.#table.reconcile()) this.#notify()
  }

  /** Tell the session how run `rowId` ended, in a note, unless it was
   *  told already. Never throws: a reconcile puts it later. */
  async #post(rowId: string): Promise<void> {
    try {
      await this.#table.tell([rowId])
    } catch (e) {
      warn(`sessions: could not note run ${rowId}'s answer`, e)
    }
  }

  /** Take `row`'s note back out of the inbox while it is pending. Never
   *  throws. */
  async #withdraw(row: Call): Promise<void> {
    try {
      await this.#inbox.withdraw(noteId(row.id, row.owner))
    } catch (e) {
      warn(`sessions: could not withdraw ${row.child}'s note`, e)
    }
  }

  #runId(token: number): string {
    return `${this.#owner}.${token}`
  }

  /** Whether `row` is a run this helper started. */
  #started(row: Call): boolean {
    return (row.childRun ?? '').startsWith(`${this.#owner}.`)
  }

  /** Whether a run in another helper holds `row`'s child: the row runs,
   *  and on a shared table its lease has not lapsed. */
  #held(row: Call | null, now: number): boolean {
    return (
      row !== null &&
      row.state === 'running' &&
      !this.#started(row) &&
      !(this.#table.shared && this.#table.lapsed(row, now))
    )
  }

  /** Whether `row` is a run in another tab whose lease lapsed, which the
   *  next reconcile marks lost. */
  #lapsed(row: Call | null, now: number): boolean {
    return row !== null && this.#table.shared && !this.#started(row) && this.#table.lapsed(row, now)
  }

  /** Whether a run drives `name` now, here or in another helper. */
  #inFlight(name: string, row: Call | null): boolean {
    return this.#busy.has(name) || this.#held(row, this.#now())
  }

  // -- names ----------------------------------------------------------------

  #checkOpen(): void {
    if (this.#closed) {
      throw new SessionsError(
        `the sessions helper for ${repr(this.#ws.session)} is closed; no new job can be asked`,
      )
    }
  }

  /** The job `name` means: itself, or the child scoped under it. */
  #resolve(asked: string, rows: CallRows): string {
    const name = String(asked).trim()
    const scoped = `${this.#ws.session}${SEPARATOR}${name}`
    const key = !rows.children.has(name) && rows.children.has(scoped) ? scoped : name
    if (this.#fire && rows.children.get(key)?.fire !== this.#fire.id)
      throw new SessionsError('A schedule can only manage its own delegates')
    return key
  }

  #unknown(name: string, rows: CallRows): string {
    const known = [...rows.children.keys()].sort().join(', ') || 'none'
    return `no job named ${repr(name)} on session ${repr(this.#ws.session)} (have: ${known})`
  }

  #stillRunning(name: string): string {
    return `a run on ${repr(name)} kept starting and landing while this ask tried to reach it; ask again in a moment (sessions list shows where it stands)`
  }

  #stopping(name: string): string {
    return `${name}'s run was stopped and is still stopping: whatever it would have answered is discarded, so there is nothing to send this to. Ask again once it has stopped (sessions list shows when)`
  }

  #swept(name: string): string {
    return `${repr(name)} expired: its branch was swept, so there is nothing to resume — a resume continues a child, and the child is the branch. Ask afresh (sessions ask), and pin the next one (sessions pin) if it should outlive the sweep.`
  }

  /** `[the job a resume continues, where its child was forked from]`. A
   *  child carries the conversation of the state it was forked from, so
   *  it answers from there alone. */
  async #resumed(
    asked: string,
    forkFrom: string | undefined,
  ): Promise<[Job, readonly [string, string] | null]> {
    const rows = await this.#rows()
    const resume = this.#resolve(asked, rows)
    const child = rows.children.get(resume)
    const row = latestRun(rows, resume)
    if (child === undefined) throw new SessionsError(this.#unknown(resume, rows))
    const job = jobOf(child, row)
    if (job.status === 'expired') throw new BranchExpiredError(this.#swept(resume))
    // in flight, which isn't what the status says: a stopped job's run
    // holds its branch until the runner returns
    if (this.#inFlight(resume, row)) throw new InFlight(this.#stillRunning(resume))
    if (forkFrom !== undefined) {
      const given = forkFrom.trim()
      if (job.origin === null) {
        throw new SessionsError(
          `${repr(resume)} was forked from this session, not from ${repr(given)}: leave the fork point out to continue it, or ask afresh from ${repr(given)}`,
        )
      }
      if (given !== job.origin[0]) {
        throw new SessionsError(
          `${repr(resume)} was forked from ${repr(job.origin[0])} and carries that state's conversation, so it cannot answer from ${repr(given)}: leave the fork point out to continue it, or ask afresh from ${repr(given)}`,
        )
      }
    }
    return [job, job.origin]
  }

  /**
   * `[the child's name, the fork point]`. The fork is the authority on
   * collision, since a branch may exist that no job here remembers. A
   * name the caller gave is refused when taken, not suffixed: every
   * later verb spelled with it would go to the wrong child.
   */
  async #fork(
    name: string | undefined,
    opts: {
      paths: AskOptions['paths']
      inherit: Inherit
      at: string | undefined
      call: HostCall | undefined
    },
  ): Promise<[string, string | null]> {
    const minted = name === undefined
    const wanted = name ?? petName()
    const parent = opts.call?.ws ?? this.#ws
    const paths =
      opts.paths === undefined || opts.paths === null
        ? undefined
        : typeof opts.paths === 'string'
          ? [opts.paths]
          : opts.paths
    let candidate = ''
    for (let attempt = 0; attempt < (minted ? MINT_TRIES : 1); attempt++) {
      candidate = this.#scoped(wanted, attempt)
      try {
        const child = await parent.fork(candidate, {
          inherit: opts.inherit,
          ...(opts.at !== undefined && { at: opts.at }),
          ...(paths !== undefined && { paths }),
        })
        await child.close()
        return [candidate, opts.at ?? parent.head]
      } catch (e) {
        if (!(e instanceof SessionExistsError)) throw e
        if (!minted) {
          throw new SessionsError(
            `session ${repr(candidate)} already exists, so name=${repr(wanted)} cannot start a new child there. To give that child its next task, resume=${repr(wanted)}; to start another one, ask under a different name or leave name off and take a minted one.`,
            { cause: e },
          )
        }
      }
    }
    throw new SessionsError(
      `could not mint a free name for a child of ${repr(this.#ws.session)} in ${MINT_TRIES} tries (last: ${repr(candidate)})`,
    )
  }

  /** `parent.pet`, and `.2`, `.3`… past attempt zero. */
  #scoped(wanted: string, attempt: number): string {
    let candidate = `${this.#ws.session}${SEPARATOR}${wanted}`
    if (attempt > 0) candidate = `${candidate}${SEPARATOR}${attempt + 1}`
    if (!SESSION_ID_RE.test(candidate)) {
      throw new SessionsError(
        `${repr(wanted)} cannot name a child session: ${repr(candidate)} is not a session id (letters, digits, '_', '-' and '.', and a session id is a branch name, so it holds no separators)`,
      )
    }
    return candidate
  }

  /**
   * `[the fork point as spelled, its commit, the ref an answer from
   * there descends from]`. `session@commit` resolves as every
   * cross-session read does; a bare name is a store tag, else a session
   * as it is now. The third part is settled now: a tag or session made
   * or removed during the run would otherwise change it.
   */
  async #origin(forkFrom: string): Promise<[string, string, string]> {
    const given = String(forkFrom).trim()
    if (given === '') {
      throw new SessionsError(
        "a fork point must be named: a store tag, or a 'session@commit' ref. Leave it out to fork this session",
      )
    }
    const store = this.#ws.store
    const at = given.lastIndexOf('@')
    if (at > 0) {
      const { commit } = await this.#ws.resolveRef(given)
      return [given, commit, `${given.slice(0, at)}@${commit}`]
    }
    const tags = await store.tags.list()
    const tagged = tags.get(given)
    if (tagged !== undefined) return [given, tagged, tagged]
    if (await store.exists(given)) {
      const head = await store.repo.branches.get(given)
      return [given, head, `${given}@${head}`]
    }
    const known = [...tags.keys()].sort().join(', ') || 'none'
    const sessions = await store.sessions()
    const shown = sessions.slice(0, 12).join(', ') + (sessions.length > 12 ? ' …' : '')
    throw new SessionsError(
      `nothing named ${repr(given)} on this store (sessions: ${shown || 'none'}; store tags: ${known}). A fork point is a session (as it is now), a store tag, or a commit spelled 'session@commit'`,
    )
  }
}

/** How a run's answer went into the table: `recorded` (and the run its
 *  carried asks start, `following`), `killed` (its row was stopped
 *  first), `fenced` (found lost first) or `superseded` (its row is
 *  gone). */
interface Landing {
  readonly outcome: 'recorded' | 'killed' | 'fenced' | 'superseded'
  readonly recorded: Answer
  readonly rowId: string | null
  readonly carried: Ask[]
  readonly following: string | null
}

/** Refuse a call table that would tell another inbox than the
 *  helper's, or that is another session's. */
function checkTable(calls: CallTable, inbox: Inbox, session: string): void {
  const named = (calls.records as { session?: unknown }).session
  if (typeof named === 'string' && named !== session) {
    throw new SessionsError(
      `that call table is session ${repr(named)}'s, and these jobs are ${repr(session)}'s: pass store.calls(${repr(session)})`,
    )
  }
  const theirs = calls.inbox
  if (theirs === null) {
    throw new SessionsError(
      "that call table has no inbox, and a delegate's answer is its row's note: build it with an inbox (store.calls(session) has the session's)",
    )
  }
  const same =
    theirs === inbox ||
    (theirs.store.shared &&
      inbox.store.shared &&
      theirs.name !== null &&
      theirs.name === inbox.name)
  if (!same) {
    throw new SessionsError(
      'the call table tells another inbox than this helper’s, so an answer would go where nothing reads it: build the table with the same inbox',
    )
  }
}

// ---------------------------------------------------------------------------
// Rows: a delegate's runs in the call table
// ---------------------------------------------------------------------------

/** What {@link jobs} takes. */
export interface JobsOptions {
  /** Keep the children an edit unsaid too, each as its latest run left
   *  it: for a reader that must know what a name is even then. */
  readonly unsaid?: boolean
}

/**
 * Every job recorded in `table`, oldest first: each delegate's child as
 * its latest run left it, as {@link Sessions.list} gives them. A child
 * an edit unsaid is left out unless `unsaid` is set.
 *
 * For a reader that holds only a session's call table, such as
 * `store.calls(session)` for a session no workspace has open: the table
 * is the session's record of its calls and of the delegates they made.
 * A read: it changes nothing.
 */
export async function jobs(table: CallTable, opts: JobsOptions = {}): Promise<Job[]> {
  return jobsOf(await table.records.rows(), opts.unsaid === true)
}

/** The jobs `rows` record, oldest first (by when each started, then by
 *  name), leaving out the children an edit unsaid unless `unsaid`. */
function jobsOf(rows: CallRows, unsaid: boolean): Job[] {
  const found = [...rows.children.values()]
    .filter((child) => unsaid || !child.unsaid)
    .map((child) => jobOf(child, latestRun(rows, child.name)))
  return found.sort(
    (a, b) => a.started - b.started || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0),
  )
}

/** Job `child` as the caller sees it: the child's record, and its
 *  latest run's row. A child whose runs the table no longer keeps reads
 *  as started when it was last dealt with. */
function jobOf(child: Child, row: Call | null): Job {
  if (row === null) {
    return {
      name: child.name,
      task: '',
      status: child.expired ? 'expired' : 'killed',
      ref: null,
      started: child.touched,
      finished: null,
      touched: child.touched,
      changed: NOTHING_CHANGED,
      pinned: child.pinned,
      uncommitted: false,
      origin: child.origin,
      asks: [],
      call: null,
    }
  }
  let asks = row.asks
  let status: Job['status']
  if (child.expired) status = 'expired'
  else if (row.state === 'running') status = row.killRequested ? 'killed' : 'running'
  else if (row.state === 'done') status = row.answered ?? 'answered'
  else if (row.state === 'lost') {
    status = 'lost'
    ;[asks] = leaveUnanswered(asks, row.childRun ?? '')
  } else if (row.state === 'killed') status = 'killed'
  else status = 'failed'
  return {
    name: child.name,
    task: row.task,
    status,
    ref: row.ref,
    started: row.started,
    finished: row.finished,
    touched: Math.max(child.touched, row.finished ?? 0),
    changed: row.changed,
    pinned: child.pinned,
    uncommitted: row.uncommitted,
    origin: child.origin,
    asks,
    call: row.id,
  }
}

/** The row of child `name`'s run `run`, while the table keeps it. */
function runRow(rows: CallRows, name: string, run: string): Call | null {
  for (const call of rows.calls.values()) {
    if (call.child === name && call.childRun === run) return call
  }
  return null
}

/** Add a row for run `run` of child `name`, asked `task`, under
 *  `lease`, in turn attempt `scope` of the parent's run `turnRun`;
 *  returns it. A run started by asks the last run never read holds them
 *  (carried into it), so a stop or a failed start leaves them
 *  unanswered. */
function runCall(
  rows: CallRows,
  name: string,
  run: string,
  task: string,
  lease: Lease,
  now: number,
  asks: readonly Ask[],
  where: { scope: string | null; turnRun: string | null },
): Call {
  const id = `t${rows.next}`
  rows.next += 1
  const row: Call = {
    id,
    tool: 'sessions',
    summary: summarize(`${name}: ${task}`),
    state: 'running',
    started: now,
    finished: null,
    error: false,
    commit: null,
    fork: null,
    owner: lease.owner,
    locked: lease.locked,
    beat: lease.beat,
    killRequested: false,
    landing: false,
    detached: false,
    noted: false,
    heard: false,
    scope: where.scope,
    run: where.turnRun,
    quiet: !!rows.children.get(name)?.fire,
    child: name,
    childRun: run,
    task,
    asks,
    answered: null,
    ref: null,
    changed: NOTHING_CHANGED,
    uncommitted: false,
  }
  rows.calls.set(id, row)
  return row
}

/** Whether the end of run `call` is still to reach its caller: over,
 *  and not yet told in a note, or its note pending or delivered and not
 *  yet settled. */
function unheard(call: Call, child: Child, states: ReadonlyMap<string, NoteState>): boolean {
  if (call.quiet || child.expired || call.state === 'running') return false
  if (!call.noted) return true
  const state = states.get(noteId(call.id, call.owner))
  return state === 'pending' || state === 'delivered'
}

/** What the id of every ask starts with: `ask:<run>:<token>`. */
const ASK_PREFIX = 'ask:'

/** What the id of every ask sent to run `run` starts with. */
function askIdPrefix(run: string): string {
  return `${ASK_PREFIX}${run}:`
}

/** A fresh id for an ask sent to run `run`; also its note's id. Run ids
 *  hold no colon, so the run reads back out of it. */
function askId(run: string): string {
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(4))
  return `${askIdPrefix(run)}${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')}`
}

/**
 * Settle every ask run `run` was to answer, now it has returned. One
 * sent to it is `read` when its note was delivered, and else `carried`
 * into `next`. With no next run (null: the run could not start, so
 * nothing will carry them), those, and the asks `run` itself was
 * carrying, are left `unanswered`. Returns the asks, the ones newly
 * carried and the ones newly unanswered.
 */
function markAsks(
  asks: readonly Ask[],
  seen: ReadonlyMap<string, NoteState>,
  run: string,
  next: string | null,
): [Ask[], Ask[], Ask[]] {
  const marked: Ask[] = []
  const carried: Ask[] = []
  const unanswered: Ask[] = []
  for (let ask of asks) {
    if (ask.state === 'sent') {
      const state = seen.get(ask.id)
      if (state === 'delivered' || state === 'settled') ask = { ...ask, state: 'read' }
      else if (next !== null) {
        ask = { ...ask, state: 'carried', run: next }
        carried.push(ask)
      } else {
        ask = { ...ask, state: 'unanswered' }
        unanswered.push(ask)
      }
    } else if (ask.state === 'carried' && ask.run === run && next === null) {
      ask = { ...ask, state: 'unanswered' }
      unanswered.push(ask)
    }
    marked.push(ask)
  }
  return [marked, carried, unanswered]
}

/** What a run started by asks the last run never read is given: the
 *  requests, numbered when there are several, framed as the caller's. */
function carriedPrompt(parent: string, asks: readonly Ask[]): string {
  if (asks.length === 1) {
    return `[a request from session ${parent}, which delegated this task to you; it arrived after your last answer]\n${(asks[0] as Ask).task}`
  }
  const numbered = asks.map((a, n) => `${n + 1}. ${a.task}`).join('\n\n')
  return `[${asks.length} requests from session ${parent}, which delegated this task to you; they arrived after your last answer]\n\n${numbered}`
}

// ---------------------------------------------------------------------------
// Settling: a delegate answers once nothing it waits on is outstanding
// ---------------------------------------------------------------------------

/** How a delegate's turns ended. */
export interface Settled {
  /** Its last reply. */
  readonly reply: string
  /** The woken turns it took. */
  readonly wakes: number
  /** The delegates of its own it hadn't heard back from. */
  readonly unread: readonly string[]
  /** Notes left undelivered. */
  readonly notes: number
  /** The reply as an answer: as it is, or saying which delegates it
   *  answered without. */
  readonly text: string
}

function settled(reply: string, wakes: number, unread: readonly string[], notes: number): Settled {
  const text =
    unread.length === 0
      ? reply
      : `${reply}\n\n[answered before hearing back from ${unread.join(', ')}, whose work is on their own branches]`
  return { reply, wakes, unread, notes, text }
}

/** The inbox a settling loop reads: `inbox`, or the one `sessions` puts
 *  answers in. Two inboxes that share no notes are refused: an answer
 *  put in the helper's would never wake a loop reading the other. */
function settlingInbox(sessions: Sessions | null, inbox: Inbox | null): Inbox | null {
  if (sessions === null) return inbox
  if (inbox === null) return sessions.inbox
  const theirs = sessions.inbox
  const same =
    inbox === theirs ||
    (inbox.store.shared && theirs.store.shared && inbox.name !== null && inbox.name === theirs.name)
  if (!same) {
    throw new SessionsError(
      "untilSettled reads one inbox: the delegate's own, where its sessions helper puts the answers. Pass the helper's inbox, or null",
    )
  }
  return inbox
}

/**
 * Run a delegate's turns until nothing it waits on is outstanding.
 *
 * `runTurn(prompt)` runs one turn and returns its reply; `runTurn(null)`
 * is a woken turn, which opens with what is waiting to be delivered
 * (`turn.opening()`). After each reply the delegate is settled when its
 * own delegates (`sessions`) have nothing outstanding and its inbox
 * holds no note: a reply given while either is pending is the delegate
 * waiting. A delegate's answer comes back as a note in
 * `sessions.inbox`, which is the default `inbox` and should be the
 * delegate's own (`ws.inbox()`). While delegates run it waits for news,
 * `poll` milliseconds at a time; then it wakes the delegate to read what
 * came.
 *
 * What wakes it is {@link Wake}'s policy, with `maxWakes` as the budget
 * and no refill: a delegate's principal is its parent, so every woken
 * turn counts, a note from the parent's included. Once they are spent it
 * stops waiting and returns the last reply, with what was left
 * outstanding: `text` names the unread delegates. A helper that closes
 * while its delegates still run ends the wait the same way.
 */
export async function untilSettled(
  runTurn: (prompt: string | null) => Promise<string>,
  sessions: Sessions | null,
  inbox: Inbox | null,
  opts: { readonly prompt: string; readonly maxWakes?: number; readonly poll?: number },
): Promise<Settled> {
  const maxWakes = opts.maxWakes ?? 10
  const poll = opts.poll ?? POLL
  const reads = settlingInbox(sessions, inbox)
  const spent = async (reply: string, wakes: number, outstanding: readonly string[]) =>
    settled(
      reply,
      wakes,
      outstanding,
      // a passive note asks for no turn, so it isn't one left unread
      (await reads?.pending())?.filter((note) => !note.passive).length ?? 0,
    )
  const policy = new Wake(maxWakes, { refill: false })
  let reply = await runTurn(opts.prompt)
  let wakes = 0
  for (;;) {
    const decision = await policy.next(reads)
    if (decision.kind === 'message' || decision.kind === 'woken') {
      reply = await runTurn(null)
      wakes += 1
      continue
    }
    const outstanding = sessions === null ? [] : await internals(sessions).outstanding()
    if (decision.kind === 'spent') return spent(reply, wakes, outstanding)
    if (outstanding.length === 0) return settled(reply, wakes, [], 0)
    // nothing that comes could wake it: spent, or a closed helper, whose
    // waits end at once
    if (sessions === null || policy.left === 0 || sessions.closed) {
      return spent(reply, wakes, outstanding)
    }
    if ((await sessions.list()).some((job) => job.status === 'running')) {
      await internals(sessions).awaitNews(poll)
    } else if (reads !== null) {
      await reads.wait(poll)
    } else {
      await new Promise((r) => setTimeout(r, poll))
    }
  }
}

// ---------------------------------------------------------------------------
// The tool half: what a model sends, and what it reads back
// ---------------------------------------------------------------------------

/**
 * A loosely typed `paths` argument, normalized: models send a list as a
 * JSON string often, and one path as a bare string.
 *
 * @throws SessionsError for anything else, in words a model can act on.
 */
export function coercePaths(paths: unknown): string[] | null {
  if (paths === null || paths === undefined || paths === '') return null
  let value = paths
  if (typeof value === 'string') {
    const text = value.trim()
    if (!text.startsWith('[')) return [text]
    try {
      value = JSON.parse(text)
    } catch (e) {
      throw new SessionsError(`paths must be a JSON list of paths (${errorText(e)})`)
    }
  }
  if (Array.isArray(value) && value.every((p) => typeof p === 'string')) {
    return value.filter((p) => p !== '')
  }
  throw new SessionsError(
    `paths must be a list of workspace paths like ["report.md", "src/"] — got ${Array.isArray(value) ? 'a list with non-strings' : typeof value}`,
  )
}

/** The run's row id, as an ask names it. */
function asCall(job: Job): string {
  return job.call !== null ? ` (call ${job.call})` : ''
}

/** The hint that ends a line, for a harness that wakes the agent. */
function wake(wakes: boolean | undefined): string {
  return wakes === true ? ` ${WAKE_HINT}` : ''
}

/** The line a caller reads when a delegate is sent off. With `wakes`,
 *  for a harness that starts a turn when the answer's note lands, it is
 *  told to end its turn rather than wait ({@link WAKE_HINT}). */
export function renderJob(job: Job, opts: { readonly wakes?: boolean } = {}): string {
  const where = job.origin !== null ? `, forked from ${job.origin[0]}` : ''
  return `delegated to ${job.name}${where}${asCall(job)}: ${firstLine(job.task)}\nthe answer arrives on a later turn; \`sessions list\` shows progress and \`sessions result ${job.name}\` collects it.${wake(opts.wakes)}`
}

/** What a caller reads once an ask has gone to a delegate it already
 *  has: the same either way, since which run answers is the helper's
 *  business, not the caller's. `wakes` as for {@link renderJob}. */
export function renderSent(
  job: Job,
  task: string,
  opts: { readonly wakes?: boolean } = {},
): string {
  return `sent to ${job.name}${asCall(job)}: ${firstLine(task)}\na delegate still working reads it at its next tool result; otherwise it starts the next run. Either way its answer covers it, and \`sessions result ${job.name}\` collects that once it lands.${wake(opts.wakes)}`
}

/** What a caller reads when it stopped waiting for a delegate before
 *  the answer: what the ask did, as it reads without a wait, and why the
 *  wait ended (`why` goes on from "stopped waiting for it", as "after
 *  41 s: the run was cancelled" does). The delegate goes on either way.
 *  `wakes` as for {@link renderJob}. */
export function renderUnwaited(
  job: Job,
  task: string,
  why: string,
  opts: { readonly sent: boolean; readonly wakes?: boolean },
): string {
  const head = (opts.sent ? renderSent(job, task) : renderJob(job)).split('\n')[0]
  const stop = job.call !== null ? ` (ws-ps kill ${job.call} stops it)` : ''
  return `${head}\n[stopped waiting for it ${why}. ${job.name} goes on working${stop}, and its answer arrives as a note when it lands: don't assume what it says.${wake(opts.wakes)}]`
}

/** Every job, one per line. */
export function renderJobs(jobs: readonly Job[], command = 'sessions'): string {
  if (jobs.length === 0) {
    return `no delegated jobs yet. \`${command} ask\` with a task forks this session and puts an agent on it.`
  }
  const lines = [`${jobs.length} job(s):`]
  for (const job of jobs) {
    let line = `  ${job.name}  ${job.status}  ${firstLine(job.task)}`
    if (job.asks.length > 0) line += ` [+${job.asks.length} follow-up(s)]`
    if (job.status === 'running') line += '  (no answer yet)'
    else if (job.status === 'killed') line += '  (answer discarded)'
    else if (job.status === 'expired') line += `  (branch swept; ${command} ask to run it again)`
    else if (job.status === 'lost')
      line += `  (its run stopped; ${command === 'sessions' ? 'sessions resume' : 'ws-sessions ask --resume'} ${job.name} to go on)`
    else {
      const paths = job.changed.seed.length + job.changed.elsewhere.length
      line += `  (${paths} path(s); ${command} result ${job.name})`
      if (job.uncommitted) line += ' [left work uncommitted]'
    }
    if (job.origin !== null) line += ` [from ${job.origin[0]}]`
    if (job.pinned) line += ' [pinned]'
    lines.push(line)
  }
  return lines.join('\n')
}

/** One `sessions` tool call's arguments, as the model sends them. */
export interface SessionsArgs {
  readonly action: string
  readonly task?: string
  readonly name?: string
  readonly paths?: unknown
  readonly inherit?: string
  readonly fork_from?: string
  readonly resume?: string
  readonly wait?: boolean
  readonly allow_nothing?: boolean
  readonly all_jobs?: boolean
}

/** How a `sessions` tool call is run, beside its arguments. */
export interface ActionOptions {
  /** What runs the delegates this call asks for, over the helper's: an
   *  embedder whose loop changes between turns hands the current one,
   *  so new delegates run on it and those in flight finish on theirs. */
  readonly runner?: SessionRunner
  /** The call's turn ending: an ask that waits stops waiting, and its
   *  delegate runs on (see `AskOptions.signal`). */
  readonly signal?: AbortSignal
  /**
   * Let an ask with `wait` give the turn back before the answer: called
   * once as the wait starts, it gives what the wait asks on every look,
   * which returns why to stop (words that go on from "stopped waiting
   * for it", such as "after 41 s: the run was cancelled") or null to
   * wait on. The delegate goes on, and its answer comes back as a note,
   * as if the ask had not waited; a kill of its row ends the wait with
   * its run. It is handed the call's `signal`, which then no longer ends
   * the wait by itself: the stop is the one to watch it.
   */
  readonly until?: WaitStop
  /** Tell the caller to end its turn rather than wait for an answer that
   *  comes as a note, for a harness that starts a turn for one
   *  ({@link WAKE_HINT}). */
  readonly wakes?: boolean
}

/**
 * Dispatch one `sessions` tool call and render its result. Every
 * refusal is text rather than an error: "no job named x" is something
 * a model can act on.
 */
export async function runAction(
  sessions: Sessions,
  args: SessionsArgs,
  opts: ActionOptions = {},
): Promise<string> {
  return (await act(sessions, args, opts)).text
}

/** {@link runAction}, saying whether the call was refused. A job with
 *  no answer yet isn't a refusal: it says when to ask again. */
export async function act(
  sessions: Sessions,
  args: SessionsArgs,
  opts: ActionOptions,
  terminal?: HostCall,
): Promise<{ text: string; isError: boolean; answer?: Answer; jobs?: Job[] }> {
  const ok = (text: string) => ({ text, isError: false })
  const refused = (text: string) => ({ text, isError: true })
  const reply = (answer: Answer) => (terminal ? { ...ok(''), answer } : ok(renderAnswer(answer)))
  let action = String(args.action ?? '')
  let name = String(args.name ?? '')
  let resume = String(args.resume ?? '')
  const task = String(args.task ?? '')
  const inherit = String(args.inherit ?? '')
  const forkFrom = String(args.fork_from ?? '')
  try {
    if (action === 'resume') {
      // What the description's `resume=<name>` reads as to a model that
      // has an action to fill in.
      resume = resume || name
      if (resume.trim() === '') {
        return refused(
          'sessions resume needs the delegate\'s name: action="ask", resume="<name>", task="..."',
        )
      }
      action = 'ask'
      name = ''
    }
    if (action === 'ask') {
      if (task.trim() === '')
        return refused('sessions ask needs a task: what should the delegate do?')
      if (inherit !== '' && inherit !== 'full' && inherit !== 'fresh') {
        throw new SessionsError(`inherit is 'full' or 'fresh', not ${repr(inherit)}`)
      }
      const paths = coercePaths(args.paths)
      const stoppable = args.wait === true && opts.until !== undefined
      const out = await sessions.ask(task, {
        ...(terminal && !terminal.ws._scheduled && { call: terminal, committedOnly: true }),
        ...(args.allow_nothing && { allowNothing: true }),
        ...(name !== '' && { name }),
        ...(paths !== null && { paths }),
        ...(inherit !== '' && { inherit: inherit as Inherit }),
        ...(forkFrom !== '' && { forkFrom }),
        ...(resume !== '' && { resume }),
        wait: args.wait === true && !stoppable,
        ...(opts.runner !== undefined && { runner: opts.runner }),
        ...(opts.signal !== undefined && !stoppable && { signal: opts.signal }),
      })
      if (!('task' in out)) return reply(out)
      const wakes = opts.wakes === true
      if (stoppable && opts.until !== undefined) {
        const stop = opts.until(opts.signal)
        const ended = { why: '' }
        const answer = await sessions.wait(out.name, {
          until: async () => {
            const why = await stop()
            if (why !== null) ended.why = why
            return why !== null
          },
        })
        if (answer !== null) return reply(answer)
        if (args.allow_nothing)
          return ok(
            `Stopped waiting for ${out.name} ${ended.why}. A quiet answer sends no note. Use ws-sessions result ${out.name} to check.`,
          )
        return ok(renderUnwaited(out, task, ended.why, { sent: resume !== '', wakes }))
      }
      if (terminal?.ws._scheduled)
        return ok(`Asked ${out.name}. Uncollected reports go into the schedule note.`)
      if (terminal) {
        if (args.allow_nothing)
          return ok(
            `Asked ${out.name}. If it finds nothing, nothing wakes you. Read it with ws-sessions result ${out.name}.`,
          )
        const head = (resume ? renderSent(out, task) : renderJob(out)).split('\n')[0]
        return ok(
          `${head}\nThe answer arrives as a note. Use ws-sessions result ${out.name} to collect it.${wake(wakes)}`,
        )
      }
      return ok(resume !== '' ? renderSent(out, task, { wakes }) : renderJob(out, { wakes }))
    }
    if (action === 'list') {
      const jobs = await sessions.list({ scheduled: args.all_jobs === true })
      return {
        ...ok(renderJobs(jobs, terminal ? 'ws-sessions' : 'sessions')),
        ...(terminal && { jobs }),
      }
    }
    if (action === 'result' || action === 'cancel' || action === 'pin') {
      if (name.trim() === '') {
        return refused(`sessions ${action} needs a name (\`sessions list\` has them).`)
      }
      // read here, the answer's pending note would only say it again
      if (action === 'result') return reply(await sessions.collect(name))
      // The job's own name in what follows: ws-git knows no short one.
      if (action === 'cancel') {
        const [job, stops] = await internals(sessions).cancel(name)
        if (job.status !== 'killed') {
          return ok(`${job.name} had already finished (${job.status}); nothing to stop.`)
        }
        const unanswered = job.asks.filter((a) => a.state === 'unanswered')
        const how = stops === true ? 'its run is stopped' : 'its run is asked to stop'
        return ok(
          `${job.name} cancelled: ${how}, and its answer will be discarded. Its branch is left as it is (ws-git diff ${job.name}).${unansweredText(unanswered)}`,
        )
      }
      const job = await sessions.pin(name)
      return ok(`${job.name} pinned: the retention sweep will leave its branch alone from now on.`)
    }
    return refused(
      `unknown action ${repr(action)} — sessions takes ask, list, result, cancel or pin. A delegate you already have gets its next task with action="ask", resume="<name>".`,
    )
  } catch (e) {
    if (e instanceof JobRunningError) return terminal ? refused(e.message) : ok(e.message)
    if (e instanceof ScopeClosedError)
      return refused(`sessions ${action} was not run: ${e.message}`)
    if (e instanceof WorldError) return refused(`sessions ${action} failed: ${e.message}`)
    throw e
  }
}

/** The `sessions` tool over a helper: one tool with an `action`, as
 *  nontainer's adapters expose it. */
export function sessionsTool(sessions: Sessions, opts: ActionOptions = {}): Tool {
  const string = { type: 'string' }
  return {
    name: 'sessions',
    description: SESSIONS_DESCRIPTION,
    parameters: {
      type: 'object',
      properties: {
        action: string,
        task: string,
        name: string,
        paths: { anyOf: [{ type: 'array', items: string }, string, { type: 'null' }] },
        inherit: string,
        fork_from: string,
        resume: string,
        wait: { type: 'boolean' },
      },
      required: ['action'],
    },
    async call(args, call = {}): Promise<ToolOutput> {
      // a toolset's call options win over the tool's own: they are the
      // loop's as it runs now
      const signal = call.signal ?? opts.signal
      const until = call.until ?? opts.until
      const wakes = call.wakes ?? opts.wakes
      const given: ActionOptions = {
        ...opts,
        ...(signal !== undefined && { signal }),
        ...(until !== undefined && { until }),
        ...(wakes !== undefined && { wakes }),
      }
      return { ...(await act(sessions, args as unknown as SessionsArgs, given)), images: [] }
    },
  }
}
