/**
 * The smallest harness the corpus's turn and conversation tiers pass:
 * the contract and nothing else, after nontainer's reference harness.
 *
 * Each run is a turn (`ws.turn`) that plays the clock's replies, calls
 * the world's own tools (each commits; `terminal` on a fork, detached
 * once a note from the person has waited while it runs), delivers the
 * inbox's notes as each tool result lands (`turn.deliver`), in a user
 * message after the round's results (`turn.sending` as each request
 * goes out), and ends by handing the turn its
 * body: the messages, with a closing note when the run was cancelled
 * or failed. A provider failure ends the run interrupted, and `resume`
 * continues it in place under the same id.
 */

import type { CommitInfo } from '@agex-ts/kvgit'
import {
  type Clock,
  CorpusDelegates,
  type Harness,
  type HarnessSession,
  type OpenOptions,
  type RunView,
  type Sent,
} from '../src/conformance/index'
import {
  type CallTable,
  type Inbox,
  Policy,
  type RunStatus,
  type Tool,
  Toolset,
  type Turn,
  type TurnEvent,
  type Workspace,
  deliveredNote,
  summaryMessage,
  summaryRequest,
} from '../src/index'

export interface Message {
  readonly role: 'user' | 'assistant' | 'tool' | 'note'
  readonly text: string
  /** The request size the provider reported for an assistant reply. */
  readonly tokens?: number
  /** An earlier run's message: its id, to anchor a fold. */
  readonly id?: string
  /** The summary a fold put in place of the turns it covers. */
  readonly summary?: boolean
}

const HARNESS = 'reference'

/** How long a note from the person waits, in milliseconds, before the
 *  reference detaches the call running: short, since a gated call runs
 *  until the script ends it, and nothing else runs long. */
const GRACE = 50

/** A request as the clock takes it: `[role, text]` per message, a
 *  closing note sent as the user's. */
function sent(messages: readonly Message[]): Sent[] {
  return messages.map((m) => [m.role === 'note' ? 'user' : m.role, m.text] as const)
}

export class ReferenceSession implements HarnessSession {
  readonly inbox: Inbox
  readonly #ws: Workspace
  readonly #clock: Clock
  readonly #toolset: Toolset
  readonly #tools: Map<string, Tool>
  /** The call table the toolset attached, when no helper brought one. */
  readonly #table: CallTable | null
  readonly #budget: number | undefined
  #cancelled = false
  #interrupted: string | null = null
  #runId: string | null = null

  /** `detach` is the grace window in milliseconds, or false for a
   *  reference that never detaches a call (for the checks' own tests). */
  constructor(ws: Workspace, clock: Clock, opts: OpenOptions = {}, detach: number | false = GRACE) {
    const { sessions, budget } = opts
    this.#ws = ws
    this.#clock = clock
    this.#budget = budget
    const attached = ws.calls
    // Forks each call and detaches it over the helper's inbox, else the
    // session's, recording it on the helper's table (attached by the
    // helper) or on one the toolset attaches.
    this.#toolset = new Toolset(ws, {
      ...(sessions !== undefined && { sessions }),
      calls: 'fork',
      detach,
    })
    this.inbox = this.#toolset.inbox ?? sessions?.inbox ?? ws.inbox()
    this.#table = attached === null ? ws.calls : null
    this.#tools = new Map(this.#toolset.tools.map((t) => [t.name, t]))
  }

  async turn(prompt: string): Promise<TurnEvent[]> {
    const turn = await this.#begin()
    // held notes (a schedule's) go first, in a message of their own
    const held = await turn.opening({ woken: false })
    return this.#run(turn, [
      ...(held === null ? [] : [{ role: 'user' as const, text: held.text }]),
      { role: 'user', text: prompt },
    ])
  }

  /** A woken turn: it opens with what is waiting to be delivered. */
  async wake(): Promise<TurnEvent[]> {
    const turn = await this.#begin()
    return this.#run(turn, [{ role: 'user', text: (await turn.opening())?.text ?? '' }])
  }

  #begin(): Promise<Turn> {
    return this.#ws.turn(crypto.randomUUID(), { harness: HARNESS, inbox: this.inbox })
  }

  async resume(): Promise<TurnEvent[]> {
    const runId = this.#interrupted
    if (runId === null) throw new Error('no interrupted run to resume')
    const body = (await this.#ws.conversation.runs([runId])).get(runId) as { messages: Message[] }
    const turn = await this.#ws.turn(runId, {
      resume: true,
      harness: HARNESS,
      inbox: this.inbox,
    })
    return this.#run(turn, [...body.messages])
  }

  cancel(): void {
    this.#cancelled = true
  }

  async runs(): Promise<RunView[]> {
    return [...(await this.#ws.conversation.runs()).values()].map((body) => {
      const messages = (body as { messages: Message[] }).messages
      return {
        closingNote: messages.at(-1)?.role === 'note',
        toolResults: messages.filter((m) => m.role === 'tool').length,
      }
    })
  }

  runStatuses(info: CommitInfo | null): string[] {
    const runs = info?.runs
    return typeof runs === 'object' && runs !== null ? Object.values(runs).map(String) : []
  }

  async close(): Promise<void> {
    await this.#toolset.settle()
    if (this.#table !== null) {
      this.#ws.attachCalls(null)
      this.#table.close()
    }
  }

  async #run(turn: Turn, messages: Message[]): Promise<TurnEvent[]> {
    const runId = turn.runId as string
    this.#runId = runId
    const events: TurnEvent[] = [{ kind: 'RunStarted', runId }]
    this.#cancelled = false
    let status: RunStatus = 'completed'
    let message: string | null = null
    let calls = 0
    for (;;) {
      const request = await this.request(messages, events)
      turn.sending() // every note delivered so far goes out now
      const step = await this.#clock.next(sent(request))
      if (this.#cancelled) {
        status = 'cancelled'
        message = 'stopped'
        break
      }
      if (step.fail !== '') {
        status = step.fail === 'provider' ? 'interrupted' : 'failed'
        message = `${step.fail} error`
        break
      }
      if (step.thinking !== '') events.push({ kind: 'ThinkingDelta', text: step.thinking })
      if (step.text !== '') {
        events.push({ kind: 'TextDelta', text: step.text })
        messages.push({ role: 'assistant', text: step.text, tokens: step.input_tokens })
      }
      if (step.tool_calls.length === 0) break
      const held: string[] = []
      for (const call of step.tool_calls) {
        const callId = `${runId}-${++calls}`
        events.push({ kind: 'ToolStarted', callId, name: call.name, args: call.args })
        const tool = this.#tools.get(call.name)
        const out =
          tool === undefined
            ? { text: `no tool named ${call.name}`, isError: true }
            : await tool.call(call.args)
        // A note from the person among them counts as waiting until the
        // model is sent them: it detaches the round's later calls as a
        // queued one would.
        const { text, notes } = await turn.deliver()
        if (notes.length > 0) {
          held.push(text)
          events.push({ kind: 'Delivered', notes: notes.map(deliveredNote) })
        }
        messages.push({ role: 'tool', text: out.text })
        events.push({
          kind: 'ToolEnded',
          callId,
          name: call.name,
          result: out.text,
          isError: out.isError,
        })
      }
      if (held.length > 0) messages.push({ role: 'user', text: held.join('\n\n') })
    }
    if (status === 'cancelled' || status === 'failed') {
      messages.push({ role: 'note', text: `ended early: ${message}` })
    }
    await turn.end(status, { body: { messages }, ...(message !== null && { message }) })
    this.#interrupted = status === 'interrupted' ? runId : null
    events.push({ kind: 'RunEnded', status, message })
    return events
  }

  // -- compaction: the reference's own folding, on the world's record --

  /** The earlier runs' messages, each with an id to anchor a fold. */
  protected async earlier(): Promise<Message[]> {
    const index = await this.#ws.conversation.index()
    if (index === null) return []
    const bodies = await this.#ws.conversation.runs()
    return index.runs
      .filter((id) => id !== this.#runId)
      .flatMap((id) =>
        ((bodies.get(id) as { messages: Message[] } | undefined)?.messages ?? []).map((m, i) => ({
          ...m,
          id: `${id}:${i}`,
        })),
      )
  }

  protected async spliced(earlier: Message[]): Promise<Message[]> {
    const fold = await this.#ws.compaction.inForce(earlier.map((m) => m.id as string))
    if (fold === null) return earlier
    const end = earlier.findIndex((m) => m.id === fold.through)
    return [
      { role: 'user', text: summaryMessage(fold.summary), summary: true },
      ...earlier.slice(end + 1),
    ]
  }

  /** What the model is sent: the earlier turns with the fold in force
   *  spliced in, then the run in progress. Over budget, every earlier
   *  turn is folded first, the model writing the summary. */
  protected async request(current: Message[], events: TurnEvent[]): Promise<Message[]> {
    const earlier = await this.earlier()
    if (this.#budget === undefined) return [...earlier, ...current]
    let view = await this.spliced(earlier)
    const reported = [...view, ...current].filter((m) => (m.tokens ?? 0) > 0)
    const size = reported.at(-1)?.tokens ?? 0
    const unfolded = view.filter((m) => m.summary !== true)
    if (new Policy(this.#budget).due(size) && unfolded.length > 0) {
      const step = await this.#clock.next([
        ...sent([...view, ...current]),
        ['user', summaryRequest()],
      ])
      const through = earlier.at(-1)?.id as string
      const runs = earlier.filter((m) => m.role === 'user').length
      await this.#ws.compaction.record({ through, summary: step.text, runs, tokensBefore: size })
      events.push({ kind: 'Compacted', through, runs })
      view = await this.spliced(earlier)
    }
    return [...view, ...current]
  }
}

export const referenceHarness: Harness = {
  name: HARNESS,
  capabilities: new Set(['resume', 'keeps-aborted-runs', 'compaction', 'delegation', 'detach']),
  async open(ws, clock, opts = {}) {
    return new ReferenceSession(ws, clock, opts)
  },
  delegation(store, scenario) {
    return new CorpusDelegates(this, store, scenario)
  },
}
