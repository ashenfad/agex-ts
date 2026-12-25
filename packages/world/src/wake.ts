/**
 * What comes next after a turn ends: the wake policy, without a loop.
 *
 * A session's inbox can hold notes nobody delivered: a message the
 * person sent after the agent's last tool call, a delegate's answer that
 * landed once the turn was over, an event. Something has to decide
 * whether those start another turn, and the rules are the same for every
 * embedder:
 *
 * - **A message from the principal starts the next turn.** The person
 *   (or, for a delegate, the parent) said something the agent has not
 *   read; it is the next turn's message, and saying it refills the wake
 *   budget.
 * - Answers and events can wake the agent. A host may limit the
 *   number of woken turns and regain a wake at a fixed interval.
 * - Failed woken turns retry with backoff. A cancellation, interruption,
 *   failure of a principal turn or three consecutive wake failures
 *   stop waking until the host calls {@link Wake.heard}.
 *
 * {@link Wake} holds that state and {@link Wake.next} reads the inbox
 * and says what comes next. It starts nothing: the embedder runs the
 * turn it is told to (opening it with `turn.opening()`, which delivers
 * the notes and settles them with the turn, or sending what
 * {@link Wake.take} takes as the turn's own message), and tells the
 * policy how that turn ended. `untilSettled` is one loop built on it.
 */

import { type Inbox, type Note, imagesLine } from './inbox'
import type { RunStatus } from './turns'

/** Unbounded by default. Pass 10 for the previous limit. */
export const WAKE_BUDGET = null
const RETRY_DELAYS = [60_000, 300_000]

export interface WakeOptions {
  readonly refill?: boolean
  /** Milliseconds per wake regained, capped at the original budget. */
  readonly regainEvery?: number | null
  /** Epoch milliseconds. */
  readonly now?: () => number
}

/**
 * What {@link Wake.next} says comes next:
 *
 * - `idle`: nothing to start; nothing is waiting, or waking is off.
 * - `message`: the principal said something the agent has not read, so
 *   start the next turn with it. `notes` is everything waiting, answers
 *   and events first, then the principal's notes; `text` is the
 *   principal's words alone. An embedder that sends those words as the
 *   turn's own message takes the notes with {@link Wake.take}, so the
 *   turn's first tool result does not deliver them again.
 * - `woken`: only answers and events are waiting, so start a woken turn
 *   for them, one of the budget's.
 * - `notYet`: retry at `at` (epoch milliseconds).
 * - `spent`: budget depleted or three failures. Announce when `say`.
 */
export type WakeDecision =
  | { readonly kind: 'idle' }
  | { readonly kind: 'message'; readonly notes: readonly Note[]; readonly text: string }
  | { readonly kind: 'woken'; readonly notes: readonly Note[] }
  | { readonly kind: 'notYet'; readonly at: number }
  | {
      readonly kind: 'spent'
      readonly reason: 'failed' | 'budget'
      readonly notes: readonly Note[]
      readonly say: boolean
    }

const IDLE: WakeDecision = { kind: 'idle' }

/** The principal's words in `notes`, one note after another. */
function words(notes: readonly Note[]): string {
  return notes
    .filter((n) => n.kind === 'principal')
    .map((n) => n.text)
    .join('\n\n')
}

/**
 * The wake policy for one session; see the module's comment.
 *
 * A null budget (default) is unbounded. Zero turns waking off.
 * A finite budget and `refill: false` are for a loop whose principal is not a
 * person (a delegate's, whose principal is its parent): a principal note
 * does not refill the budget, and the turn it starts is one of the
 * budget's too, so nothing that keeps leaving notes can keep the loop
 * going. One session's turns run one at a time, and so do the calls a
 * loop makes here between them.
 */
export class Wake {
  readonly budget: number | null
  readonly refill: boolean
  readonly regainEvery: number | null
  readonly #now: () => number
  #left: number | null
  #on = true
  #said = false
  #lastGain: number
  #failures = 0
  #retryAt = 0
  #woken = false
  #taken: { inbox: Inbox; attempt: string } | null = null

  constructor(budget: number | null = WAKE_BUDGET, opts: WakeOptions = {}) {
    if (budget !== null && !(Number.isSafeInteger(budget) && budget >= 0)) {
      throw new RangeError(`a wake budget is a whole number, 0 or more: ${budget}`)
    }
    this.regainEvery = opts.regainEvery ?? null
    if (this.regainEvery !== null && !(Number.isFinite(this.regainEvery) && this.regainEvery > 0)) {
      throw new RangeError('regainEvery must be finite and positive')
    }
    this.#now = opts.now ?? Date.now
    this.#lastGain = this.#now()
    this.budget = budget
    this.refill = opts.refill ?? true
    this.#left = budget
  }

  /** How many woken turns are left before the principal speaks again. */
  get left(): number | null {
    return this.#left
  }

  /** Whether waking is on. A stopped policy waits for {@link heard}. */
  get on(): boolean {
    return this.#on
  }

  /** The principal spoke: waking is on again, with a full budget. A
   *  host calls it when the person sends something (whether it starts a
   *  turn with it or puts it in the inbox), and the only thing that
   *  turns waking back on after a stop. */
  heard(): void {
    this.#on = true
    this.#left = this.budget
    this.#said = false
    this.#lastGain = this.#now()
    this.#woken = false
    this.#failures = 0
    this.#retryAt = 0
  }

  /** Finish any attempt held by take. Await this before deciding again.
   * A failed wake gives back its notes and warns about prior tool calls. */
  async ended(
    status: RunStatus,
    opts: { readonly toolCalls?: number; readonly woken?: boolean } = {},
  ): Promise<void> {
    const failedWake = (opts.woken ?? this.#woken) && status === 'failed'
    if (this.#taken) {
      const { inbox, attempt } = this.#taken
      if (failedWake) await inbox._requeue({ attempt, toolCalls: opts.toolCalls ?? null })
      else await inbox.settle({ attempt })
      this.#taken = null
    }
    this.#woken = false
    if (failedWake) {
      const delay = RETRY_DELAYS[this.#failures++]
      if (delay === undefined) {
        this.#on = false
        this.#said = false
      } else this.#retryAt = this.#now() + delay
    } else {
      this.#failures = 0
      this.#retryAt = 0
      if (status !== 'completed') this.#on = false
    }
  }

  /**
   * Read pending notes. A stopped policy reports repeated failures
   * once, then returns `idle` until the principal speaks.
   *
   * A `message` refills the budget, as the principal speaking does (with
   * `refill: false` it spends one instead); a `woken` spends one.
   * Nothing is delivered here: the turn that follows does that.
   */
  async next(inbox: Inbox | null): Promise<WakeDecision> {
    if (this.#taken) throw new Error('await wake.ended(status) before deciding again')
    if (!this.#on && (this.#failures <= RETRY_DELAYS.length || this.#said)) return IDLE
    const pending = inbox === null ? [] : await inbox.pending()
    // passive notes ask for no turn, and wait for one unannounced
    if (pending.length > 0 && pending.every((n) => n.passive)) return IDLE
    const principal = pending.filter((n) => n.kind === 'principal')
    const waiting = [...pending.filter((n) => n.kind !== 'principal'), ...principal]
    if (!this.#on) {
      this.#said = true
      return { kind: 'spent', reason: 'failed', say: true, notes: waiting }
    }
    if (principal.length > 0 && this.refill) {
      this.heard()
      return { kind: 'message', notes: waiting, text: words(waiting) }
    }
    if (waiting.length === 0) return IDLE
    if (this.budget === 0 && this.refill) return IDLE
    const now = this.#now()
    const interval = this.regainEvery
    if (
      interval !== null &&
      this.budget !== null &&
      this.#left !== null &&
      this.#left < this.budget
    ) {
      const earned = Math.floor((now - this.#lastGain) / interval)
      if (earned > 0) {
        this.#left = Math.min(this.budget, this.#left + earned)
        this.#lastGain += earned * interval
      }
    }
    let at = this.#retryAt
    if (this.#left === 0) {
      if (interval === null || this.budget === 0) {
        const say = !this.#said
        this.#said = true
        return { kind: 'spent', reason: 'budget', notes: waiting, say }
      }
      at = Math.max(at, this.#lastGain + interval)
    }
    if (at > now) return { kind: 'notYet', at }
    if (this.#left !== null) {
      if (this.#left === this.budget) this.#lastGain = now
      this.#left--
    }
    this.#woken = principal.length === 0
    return this.#woken
      ? { kind: 'woken', notes: waiting }
      : { kind: 'message', notes: waiting, text: words(waiting) }
  }

  /**
   * Take what is waiting for a turn that sends it as its own message;
   * the message's text and the notes taken.
   *
   * Principal messages settle at once. A woken turn's notes stay in
   * their own attempt until `await wake.ended(status)`, across tool
   * results and `inbox.begin()`. The text is the answers and events
   * rendered and framed as `inbox.render` does, then the principal's
   * words as plain text: answers come first, and the message is the
   * instruction. A `woken` turn's text is its rendered notes alone,
   * unless a principal note arrived since.
   *
   * The notes are what the drain got, not `decision.notes`: another tab
   * may have delivered some in between, and more may have arrived.
   * Taking a principal note is the principal speaking, so it refills the
   * budget as {@link heard} does (unless `refill: false`). The inbox's
   * `onDelivered` is not told: the notes ride on no tool result, and the
   * embedder records the message it sends.
   *
   * `['', []]` when nothing is left but passive notes, when `inbox` is null, and for
   * `idle`, `notYet` and `spent`, which start nothing. Notes that cannot be
   * rendered (a frame that throws) go back in the queue, where they
   * stood, and the error goes on.
   *
   * The text names the images the notes carry, which the embedder sends
   * with the message (`note.images`); `vision: false` is for a model
   * that takes none, and the text then says they were left out.
   */
  async take(
    inbox: Inbox | null,
    decision: WakeDecision,
    opts: { readonly vision?: boolean } = {},
  ): Promise<[string, Note[]]> {
    if (inbox === null || (decision.kind !== 'message' && decision.kind !== 'woken')) {
      return ['', []]
    }
    if (this.#taken) throw new Error('await wake.ended(status) before taking again')
    const vision = opts.vision ?? true
    const [attempt, notes] = await inbox._claim(undefined, { requireTrigger: true })
    if (notes.length === 0) return ['', []]
    const others = notes.filter((n) => n.kind !== 'principal')
    const principal = notes.filter((n) => n.kind === 'principal')
    let rendered: string
    try {
      rendered = inbox.render(others, { vision })
    } catch (e) {
      await inbox._requeue({ attempt })
      throw e
    }
    if (principal.length > 0 && this.refill) this.heard()
    this.#woken = decision.kind === 'woken' && principal.length === 0
    if (this.#woken) {
      inbox._trackWake(attempt)
      this.#taken = { inbox, attempt }
    } else await inbox.settle({ attempt })
    const said = principal
      .map((n) => [n.text, imagesLine(n, vision)].filter((part) => part !== '').join('\n'))
      .join('\n\n')
    return [[rendered, said].filter((part) => part !== '').join('\n\n'), [...others, ...principal]]
  }
}
