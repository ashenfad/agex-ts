/**
 * Turns: how a harness frames one agent run against a workspace.
 *
 * A turn is opened with `ws.turn(runId)`, the run goes on (its tool
 * calls commit one per call, as always), and the turn ends with the
 * run's status: `turn.end(status, {body, message})` stores the run's
 * body in the conversation and commits what's left, stamped
 * `{tool: 'turn', runs: {[runId]: status}}`. A turn whose run changed
 * nothing makes no commit.
 *
 * - **completed:** the run ran to its end.
 * - **cancelled:** stopped from outside.
 * - **interrupted:** an error the harness may resume from (a provider
 *   failure). The run is kept as it stood, and `ws.turn(runId,
 *   {resume: true})` continues it in place, under the same id.
 * - **failed:** any other error.
 *
 * A cancelled or failed run is an interrupt, not a rollback: its files
 * stay, and the harness keeps the run with a closing note in its body,
 * so the model remembers the work it did before the cut.
 *
 * One turn at a time per workspace; a fork has its own.
 *
 * **The inbox.** A turn opened with an `inbox` delivers its notes as
 * tool results land: `turn.deliver()` hands back what is queued, for a
 * user message after the round's tool results, and the loop calls
 * `turn.sending()` as each model request goes out: until then the
 * person's notes count as `turn.unsent`, so a forked call detaches for
 * them. The end settles them. A turn woken for what is waiting rather
 * than by a prompt opens with `turn.opening()`.
 *
 * **Its scope.** Every turn attempt has a scope of its own
 * (`turn.scope`), a resume of the same run included. The calls it
 * starts are recorded under it in the call table attached to the
 * workspace (`ws.attachCalls`), and a turn that ends cancelled or
 * interrupted closes it (`CallTable.cancel`): its running calls stop,
 * and a tool call still on its way runs nothing. Calls an earlier turn
 * left running go on.
 */

import type { CommitInfo, Worktree } from '@agex-ts/kvgit'
import type { CallTable } from './calltable'
import { readIndex, storeRun } from './conversation'
import { WorldError } from './errors'
import { type Inbox, type Note, type NoteKind, type ScheduleOrigins, warn } from './inbox'
import type { Answer } from './sessions'

export const RUN_STATUSES = ['completed', 'cancelled', 'interrupted', 'failed'] as const
export type RunStatus = (typeof RUN_STATUSES)[number]

/** A turn opened while another is open on the same workspace: its run
 *  would land in the other's commit. */
export class TurnInProgressError extends WorldError {
  override readonly name: string = 'TurnInProgressError'
}

/** How a delivery renders its notes. */
export interface DeliverOptions {
  /** Whether the model takes images (the default): the text names the
   *  images the notes carry, and says they were left out without. The
   *  harness hands the model the images themselves
   *  (`noteImages(notes)`). */
  readonly vision?: boolean
}

export interface TurnOptions {
  /** Continue the run `runId`, which the conversation must hold. */
  readonly resume?: boolean
  /** The harness's name, for storing the run (default: the name the
   *  conversation already has). */
  readonly harness?: string
  /** The session's inbox, whose notes `deliver` hands the model and
   *  the end settles. */
  readonly inbox?: Inbox
}

export interface EndOptions {
  /** The run's body, in the harness's format, stored under its id. */
  readonly body?: unknown
  /** The harness's record of the session: a value, or null to delete
   *  it; omitted leaves it as it is. */
  readonly record?: unknown
  /** Why the run ended as it did; recorded on the commit. */
  readonly message?: string
}

/** What a turn reaches in its workspace. */
export interface TurnHost {
  readonly session: string
  /** Run `fn` as one call of the workspace. */
  run<T>(op: string, fn: (wt: Worktree<unknown>) => Promise<T>): Promise<T>
  /** Commit what's pending, if anything; the new commit or null. */
  commitPending(info: CommitInfo): Promise<string | null>
  /** The turn is over: another may open. */
  release(turn: Turn): void
  scheduleOrigins?: ScheduleOrigins
  /** The call table attached to the workspace, if one is. */
  calls(): CallTable | null
}

export class Turn {
  readonly resume: boolean
  readonly harness: string | null
  readonly inbox: Inbox | null
  /** How the run ended; null while the turn is open. */
  status: RunStatus | null = null
  /** The commit the end made; null when it made none. */
  commit: string | null = null
  /** This attempt's scope, fresh for every turn (a resume of the same
   *  run included): the calls it starts are recorded under it
   *  (`Call.scope`), and `CallTable.cancel({ scopes: [turn.scope] })`
   *  stops them. A turn that ends cancelled or interrupted closes it
   *  itself. */
  readonly scope: string = `turn-${hex(6)}`
  #runId: string | null
  #ending = false
  /** The naming of the run on the calls already started, while it
   *  lands. */
  #naming: Promise<void> | null = null
  readonly #host: TurnHost

  /** @internal Opened by `ws.turn`. */
  constructor(host: TurnHost, runId: string | null, opts: TurnOptions) {
    this.#host = host
    this.#runId = runId
    this.resume = opts.resume ?? false
    this.harness = opts.harness ?? null
    this.inbox = opts.inbox ?? null
  }

  /** Opening attempts and whether each was woken. */
  readonly #openings = new Map<string, boolean>()
  /** The person's notes delivered and not yet sent. */
  readonly #unsent = new Set<string>()

  get runId(): string | null {
    return this.#runId
  }

  /** The turn hasn't ended. */
  get open(): boolean {
    return this.status === null && !this.#ending
  }

  /** Name the run once its id is known, for a loop that mints it after
   *  the run starts. */
  bind(runId: string): void {
    if (this.#runId !== null && this.#runId !== runId) {
      throw new WorldError(`this turn's run is ${this.#runId}; it can't be ${runId} too`)
    }
    this.#runId = runId
    // A naming that fails leaves the calls findable by scope.
    this.#naming =
      this.#host
        .calls()
        ?._bindRun(this.scope, runId)
        .catch((e) => warn(`naming run ${runId} on its calls failed`, e)) ?? null
  }

  // ---------- delivery ----------

  /**
   * The notes to deliver on the tool result landing now: the inbox's
   * queue. They are delivered, not settled. Empty without an inbox.
   *
   * To place the notes some other way, call this, render them yourself
   * (`inbox.render(notes)`), and `inbox.restore(notes)` if they can't
   * be sent; otherwise use {@link deliver}. Either way the person's
   * notes count as {@link unsent} until {@link sending}.
   */
  async collect(): Promise<Note[]> {
    const inbox = this.inbox
    if (inbox === null) return []
    const notes = await inbox.drain()
    for (const attempt of this.#openings.keys()) inbox._progress(attempt)
    for (const note of notes) if (note.kind === 'principal') this.#unsent.add(note.id)
    return notes
  }

  /**
   * The notes waiting as a tool result lands, rendered for a message of
   * their own, and those notes (`''` and none when nothing waits). Call
   * it as each result lands (not on one that threw, so the notes wait
   * for the next), and send the text in a user message after the
   * round's tool results (several results' text joined): the slot a
   * model reads as someone speaking, where text inside a tool result
   * can read as the tool's output, or as an injection. The notes are
   * delivered, not settled: the end settles them, or puts them back for
   * the next turn when it can't store the run, and a retry that throws
   * the attempt away puts them back with `inbox.begin()`. Notes that
   * can't be rendered go back to the queue.
   *
   * Until {@link sending}, the person's notes count as {@link unsent}:
   * the model is sent them only once the round's other calls end, so
   * one detaches those calls, and ends a delegate wait, as one still
   * queued does.
   */
  async deliver(opts: DeliverOptions = {}): Promise<{ text: string; notes: Note[] }> {
    const [rendered, notes] = await this.#render(opts.vision ?? true)
    if (rendered === null) return { text: '', notes: [] }
    await this.inbox?.announce(notes)
    return { text: rendered, notes }
  }

  /** The model is being sent every note delivered so far: call it as
   *  each model request goes out, the first included. None of them
   *  counts as {@link unsent} any more. */
  sending(): void {
    this.#unsent.clear()
  }

  /** The ids of the notes from the person (`principal` notes) this
   *  turn delivered that the model has not been sent yet: they still
   *  count as waiting, so a forked call detaches for them and a
   *  delegate wait ends, as for a queued one. Delivered since the last
   *  {@link sending}. */
  get unsent(): ReadonlySet<string> {
    return new Set(this.#unsent)
  }

  /**
   * What a WOKEN turn opens with, and the notes in it: a turn started
   * for what is waiting (its delegates' answers, a queued note) rather
   * than by a prompt sends `text` as its first message, with the notes'
   * images (`noteImages(notes)`). For a prompted turn, pass `woken:false`
   * to claim only held notes. A failed wake returns its opening notes to
   * the queue. Null when nothing is waiting.
   */
  async opening(
    opts: DeliverOptions & { readonly woken?: boolean } = {},
  ): Promise<{ text: string; notes: Note[] } | null> {
    if (!this.inbox) return null
    const woken = opts.woken ?? true
    const scheduleOrigins = this.inbox.scheduleOrigins ?? this.#host.scheduleOrigins
    const [attempt, notes] = await this.inbox._claim(undefined, {
      heldOnly: !woken,
      ...(scheduleOrigins && { scheduleOrigins }),
    })
    if (notes.length === 0) return null
    let rendered: string
    try {
      rendered = this.inbox.render(notes, { vision: opts.vision ?? true })
    } catch (error) {
      await this.inbox._requeue({ attempt })
      warn('opening notes could not be rendered', error)
      return null
    }
    this.#openings.set(attempt, woken)
    for (const note of notes) if (note.kind === 'principal') this.#unsent.add(note.id)
    await this.inbox?.announce(notes)
    return { text: rendered, notes }
  }

  async #render(vision: boolean): Promise<[string | null, Note[]]> {
    const notes = await this.collect()
    if (notes.length === 0 || this.inbox === null) return [null, []]
    try {
      return [this.inbox.render(notes, { marked: false, vision }), notes]
    } catch (e) {
      warn(`${notes.length} note(s) could not be rendered; they wait for the next delivery`, e)
      await this.inbox.restore(notes)
      return [null, []]
    }
  }

  // ---------- ending ----------

  complete(opts: Omit<EndOptions, 'message'> = {}): Promise<string | null> {
    return this.end('completed', opts)
  }

  interrupt(message: string, opts: Omit<EndOptions, 'message'> = {}): Promise<string | null> {
    return this.end('interrupted', { ...opts, message })
  }

  /**
   * End the turn: store the run's body (and record) if given, settle
   * the inbox's delivered notes, and commit what's pending, stamped
   * with the status. Returns the commit, or null when nothing was
   * pending.
   *
   * A turn ends once, and once the end has begun the turn is released
   * whatever happens, so an end that throws doesn't leave the workspace
   * refusing turns. What it stored then stays pending, as after any
   * failed commit: `ws.refresh()` drops it and moves to the session's
   * latest commit, and a new turn can store the run again. Left
   * pending, it lands in the next call's commit without the turn's
   * stamp.
   *
   * The inbox's delivered notes settle once the run is stored. If
   * storing it fails, they go back to the queue instead (no stored run
   * holds what the model saw), for the next delivery. A failure after
   * that (the commit) finds them settled, and the run they're in is
   * pending, as above.
   *
   * @throws WorldError when the turn already ended, or a body comes
   *   with no run id or no harness name.
   * @throws CommitConflictError when a concurrent commit to the session
   *   conflicts (two workspaces ending turns, say).
   */
  async end(status: RunStatus, opts: EndOptions = {}): Promise<string | null> {
    if (!(RUN_STATUSES as readonly string[]).includes(status)) {
      throw new TypeError(`not a run status: ${JSON.stringify(status)}`)
    }
    if (this.status !== null) throw new WorldError(`this turn already ended '${this.status}'`)
    if (this.#ending) throw new WorldError('this turn already ended: another end is landing it')
    this.#ending = true
    try {
      await this.#naming
      // Before the workspace's queue: a call running in place holds it
      // until a kill stops it.
      if (status === 'cancelled' || status === 'interrupted') await this.#closeScope()
      return await this.#host.run('turn', async (wt) => {
        if (opts.body !== undefined || 'record' in opts) {
          try {
            await this.#store(wt, opts)
          } catch (e) {
            // No stored run holds what the model saw, so the notes it
            // was given haven't reached the conversation: they wait for
            // the next delivery rather than being lost.
            await this.inbox
              ?._requeue()
              .catch((r) => warn('requeueing what the turn delivered failed', r))
            await this.#finishOpening(status, false)
            throw e
          }
        }
        // A settle that fails leaves the notes delivered under an attempt
        // nobody renews any more: they lapse and are delivered again.
        await this.inbox?.settle().catch((e) => warn('settling what the turn delivered failed', e))
        await this.#finishOpening(status, true)
        const runId = this.#runId
        const info: CommitInfo = {
          tool: 'turn',
          ...(runId !== null && { runs: { [runId]: status } }),
          ...(opts.message !== undefined && opts.message !== '' && { message: opts.message }),
        }
        this.commit = await this.#host.commitPending(info)
        return this.commit
      })
    } finally {
      this.status = status
      this.#ending = false
      this.#host.release(this)
    }
  }

  async #finishOpening(status: RunStatus, stored: boolean): Promise<void> {
    if (!this.inbox || !this.#openings.size) return
    let toolCalls = 0
    if (status === 'failed' && [...this.#openings.values()].includes(true)) {
      const calls = await this.#host
        .calls()
        ?.calls()
        .catch((e) => warn('counting calls for a failed turn failed', e))
      if (calls) toolCalls = calls.filter((c) => c.scope === this.scope).length
    }
    for (const [attempt, woken] of this.#openings) {
      try {
        if (!stored || (status === 'failed' && woken)) {
          await this.inbox._requeue({ attempt, ...(woken && status === 'failed' && { toolCalls }) })
        } else await this.inbox.settle({ attempt })
      } catch (error) {
        warn('finishing opening notes failed', error)
      }
    }
  }

  /** Stop the calls this attempt started, and refuse any it starts from
   *  now on (`CallTable.cancel`). */
  async #closeScope(): Promise<void> {
    try {
      await this.#host.calls()?.cancel({ scopes: [this.scope] })
    } catch (e) {
      warn(`closing turn ${this.#runId ?? '(unnamed)'}'s scope failed`, e)
    }
  }

  async #store(wt: Worktree<unknown>, opts: EndOptions): Promise<void> {
    if (this.#runId === null) throw new WorldError('storing a run needs its id: bind it first')
    const harness = this.harness ?? (await readIndex(wt))?.harness
    if (harness === undefined || harness === '') {
      throw new WorldError("storing a run needs the harness's name: harness")
    }
    await storeRun(wt, this.#host.session, harness, this.#runId, {
      ...(opts.body !== undefined && { body: opts.body }),
      ...('record' in opts && { record: opts.record }),
    })
  }
}

/** The status an error ends a run with: an abort is `cancelled`,
 *  anything else `failed`. */
export function statusOf(error: unknown): RunStatus {
  const name = (error as { name?: unknown } | null)?.name
  return name === 'AbortError' || name === 'CancelledError' ? 'cancelled' : 'failed'
}

// ---------- the events a harness streams ----------

/** A note as it reached the model, for a transcript. */
export interface DeliveredNote {
  readonly id: string
  readonly text: string
  readonly kind: NoteKind
  readonly label: string
  /** The call table row the note tells of (`t3`); null otherwise. */
  readonly call: string | null
  /** The answer behind a delegate's note, so a transcript can show what
   *  the delegate said and did without asking its helper; null
   *  otherwise. */
  readonly answer: Answer | null
}

/** A delivered note as a {@link TurnEvent} carries it. */
export function deliveredNote(note: Note): DeliveredNote {
  return {
    id: note.id,
    text: note.text,
    kind: note.kind,
    label: note.label,
    call: note.call,
    answer: note.answer,
  }
}

/** What a harness streams while a run goes on, for its caller and for
 *  the conformance corpus: `RunStarted` first and `RunEnded` last,
 *  always. `Delivered` comes before the `ToolEnded` whose result
 *  carried its notes (and the result there leaves them out). Never
 *  stored. */
export type TurnEvent =
  | { readonly kind: 'RunStarted'; readonly runId: string }
  | { readonly kind: 'TextDelta'; readonly text: string }
  | { readonly kind: 'ThinkingDelta'; readonly text: string }
  | {
      readonly kind: 'ToolStarted'
      readonly callId: string
      readonly name: string
      readonly args: Readonly<Record<string, unknown>>
    }
  | {
      readonly kind: 'ToolEnded'
      readonly callId: string
      readonly name: string
      readonly result: string
      readonly isError: boolean
    }
  | { readonly kind: 'Delivered'; readonly notes: readonly DeliveredNote[] }
  | {
      /** A new fold: the turns through message `through` are replaced by
       *  `summary` in what the model is sent from here on. */
      readonly kind: 'Compacted'
      readonly through: string
      readonly runs?: number
      readonly summary?: string
      readonly tokensBefore?: number
      readonly tokensAfter?: number
      readonly first?: string | null
    }
  | { readonly kind: 'Usage'; readonly inputTokens: number; readonly cachedTokens?: number }
  | { readonly kind: 'RunEnded'; readonly status: RunStatus; readonly message: string | null }

function hex(bytes: number): string {
  const raw = globalThis.crypto.getRandomValues(new Uint8Array(bytes))
  return Array.from(raw, (b) => b.toString(16).padStart(2, '0')).join('')
}
