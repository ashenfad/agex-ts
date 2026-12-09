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
 * - **Answers and events alone wake the agent, within a budget.** A
 *   woken turn can delegate again, and that delegate's answer wakes it
 *   again, with nobody in the loop; `budget` bounds how many such turns
 *   run before the principal speaks. Running out is said once.
 * - **A turn that was stopped stays stopped.** After a turn ends
 *   without completing (cancelled, failed, interrupted) nothing starts
 *   another on the principal's behalf, queued messages included, until
 *   the principal speaks again. The host says so with {@link Wake.heard}:
 *   it is the one that knows a person typed something, while a note
 *   in the inbox may have been queued before the stop.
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

/** How many turns answers and events may start before the principal
 *  speaks again, unless the policy is told otherwise. */
export const WAKE_BUDGET = 10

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
 * - `spent`: answers or events are waiting and the budget is spent, so
 *   they wait for the principal. `say` is true the first time since the
 *   budget was last refilled, so the embedder says so once.
 */
export type WakeDecision =
  | { readonly kind: 'idle' }
  | { readonly kind: 'message'; readonly notes: readonly Note[]; readonly text: string }
  | { readonly kind: 'woken'; readonly notes: readonly Note[] }
  | { readonly kind: 'spent'; readonly notes: readonly Note[]; readonly say: boolean }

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
 * `budget` is how many turns answers and events may start before the
 * principal speaks again; 0 turns waking off, so they always wait for
 * the principal. `refill: false` is for a loop whose principal is not a
 * person (a delegate's, whose principal is its parent): a principal note
 * does not refill the budget, and the turn it starts is one of the
 * budget's too, so nothing that keeps leaving notes can keep the loop
 * going. One session's turns run one at a time, and so do the calls a
 * loop makes here between them.
 */
export class Wake {
  readonly budget: number
  readonly refill: boolean
  #left: number
  #on = true
  #said = false

  constructor(budget = WAKE_BUDGET, opts: { readonly refill?: boolean } = {}) {
    if (!(Number.isInteger(budget) && budget >= 0)) {
      throw new RangeError(`a wake budget is a whole number, 0 or more: ${budget}`)
    }
    this.budget = budget
    this.refill = opts.refill ?? true
    this.#left = budget
  }

  /** How many woken turns are left before the principal speaks again. */
  get left(): number {
    return this.#left
  }

  /** Whether waking is on: off from a turn that did not complete until
   *  {@link heard}. */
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
  }

  /** A turn ended with `status`. One that did not complete (cancelled,
   *  failed, or interrupted and waiting to be resumed) turns waking off
   *  until the principal speaks: a stopped session must stay stopped, an
   *  answer arriving must not take the stop back, and a run to resume is
   *  not one to start afresh. */
  ended(status: RunStatus): void {
    if (status !== 'completed') this.#on = false
  }

  /**
   * What comes next, read off what `inbox` holds pending. While waking
   * is off it reads nothing and says `idle`, principal notes included.
   *
   * A `message` refills the budget, as the principal speaking does (with
   * `refill: false` it spends one instead); a `woken` spends one.
   * Nothing is delivered here: the turn that follows does that.
   */
  async next(inbox: Inbox | null): Promise<WakeDecision> {
    if (!this.#on) return IDLE
    const pending = inbox === null ? [] : await inbox.pending()
    const principal = pending.filter((n) => n.kind === 'principal')
    const waiting = [...pending.filter((n) => n.kind !== 'principal'), ...principal]
    if (principal.length > 0 && this.refill) {
      this.heard()
      return { kind: 'message', notes: waiting, text: words(waiting) }
    }
    if (waiting.length === 0) return IDLE
    if (this.#left > 0) {
      this.#left -= 1
      return principal.length > 0
        ? { kind: 'message', notes: waiting, text: words(waiting) }
        : { kind: 'woken', notes: waiting }
    }
    // waking is off by setting, not by a budget run out
    if (this.budget === 0 && this.refill) return IDLE
    const say = !this.#said
    this.#said = true
    return { kind: 'spent', notes: waiting, say }
  }

  /**
   * Take what is waiting for a turn that sends it as its own message;
   * the message's text and the notes taken.
   *
   * For `message` and `woken`. What is pending now is drained and
   * settled at once: the notes are the run's own message, which a retry
   * of the run keeps, so no tool result delivers them and no
   * `inbox.begin()` puts them back. The text is the answers and events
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
   * `['', []]` when nothing is left, when `inbox` is null, and for
   * `idle` and `spent`, which start nothing. Notes that cannot be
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
    const vision = opts.vision ?? true
    const [attempt, notes] = await inbox._claim()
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
    await inbox.settle({ attempt })
    if (principal.length > 0 && this.refill) this.heard()
    const said = principal
      .map((n) => [n.text, imagesLine(n, vision)].filter((part) => part !== '').join('\n'))
      .join('\n\n')
    return [[rendered, said].filter((part) => part !== '').join('\n\n'), [...others, ...principal]]
  }
}
