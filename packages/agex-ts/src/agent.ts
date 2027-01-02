/**
 * Agents, and the sessions they drive, after Python agex's `agex.agent`.
 *
 * An {@link Agent} is a loop: a model (a {@link Provider}, or an AI SDK
 * model), a primer and
 * the settings it calls the model with. It holds no state and owns no
 * world. A session gives it one: `agent.session(ws)` drives a workspace
 * turn by turn, its conversation stored in the session's branch, so a
 * checkout rewinds the agent's memory with the files and a fork carries
 * it.
 *
 * Each turn is one run inside `ws.turn`. The model is asked; the tools
 * it calls run against the workspace (each mutating call committed as it
 * lands); notes queued mid-turn go to the model in a message of their
 * own after the round's tool results; and the loop goes round until the
 * model answers without calling a tool. The turn's end
 * stores the run (agex's own record), settles the inbox, and lands one
 * commit stamped with how the run ended.
 */

import {
  type Call,
  CallTable,
  type Fold,
  HarnessMismatchError,
  Inbox,
  type MediaStore,
  type Note,
  type Policy,
  type Profile,
  type RunStatus,
  Sessions,
  type Store,
  type Tool,
  type ToolOptions,
  type ToolOutput,
  Toolset,
  type TurnEvent,
  UnknownCallError,
  type Workspace,
  deliveredNote,
  noteImages,
  toolInstructions,
} from '@agex-ts/world'
import type { LanguageModelV4 } from '@ai-sdk/provider'
import type { StandardSchemaV1 } from '@standard-schema/spec'
import { AiSdkProvider, isLanguageModel } from './ai-sdk'
import { cancelTasks } from './code-tasks'
import { measureContext, prepare } from './compaction'
import { Runner } from './delegation'
import { type MediaOptions, byReference, toBase64, withFullImages } from './media'
import { type Provider, type Settings, type ToolSpec, toolSpec, untilAborted } from './provider'
import {
  type Image,
  type Message,
  type Part,
  type Run,
  type ToolCall,
  type ToolResult,
  type Usage,
  addUsage,
  dumpRun,
  loadRun,
  messageText,
  newId,
  readRuns,
} from './record'
import { type Params, type Task, type TaskOptions, makeTask } from './task'

/** The name agex's conversations are stored under, in the workspace's
 *  conversation index. */
export const HARNESS = 'agex'

/** How many model calls a run may make before it is stopped. */
export const MAX_STEPS = 100

/** How the note closing a cancelled or failed run begins: the run keeps
 *  the work it did, and the model reads that it was cut short. */
export const CLOSING_NOTE = '[turn ended early:'

/** Why a turn `cancel` stopped ended, when the cancel gave no reason. */
export const STOPPED = 'stopped'

/** What a woken turn opens with when nothing is waiting after all. */
export const WOKEN = '(You were woken, and nothing new is waiting.)'

/** The result a tool call gets when its turn ended before running it,
 *  saying why (`note`, the run's closing note). */
export function unanswered(note: string): string {
  return `not run: the turn ended before this call started (${note})`
}

/** The result a tool call gets when its turn ended while it ran. Told
 *  only that the turn ended, a model guesses at why. */
export function cutOff(note: string): string {
  return `no result: the turn ended while this call was running (${note}); it may have finished anyway, so check the workspace before repeating it`
}

/** What the model reads once its run has made `limit` tool calls. */
export function limitReached(limit: number): string {
  return `this turn has made its ${limit} tool calls: reply now with what you have, without calling a tool`
}

const notice = (limit: number) => `[${limitReached(limit)}]`

/** Notes delivered during a round, rendered, with the images they
 *  carry: waiting for the round's tool message. */
interface Held {
  readonly text: string
  readonly images: readonly Image[]
}

/** The user message a round's notes go to the model in, after its tool
 *  results: a model reads that slot as someone speaking, where text
 *  inside a tool result reads as the tool's output, or as an injection.
 *  Their images come after the text that names them. */
function notesMessage(held: readonly Held[]): Message {
  return {
    id: newId(),
    role: 'user',
    parts: [
      { kind: 'text', text: held.map((h) => h.text).join('\n\n') },
      ...held.flatMap((h) => h.images),
    ],
  }
}

/** The assistant message closing a cancelled or failed run. */
export function closingNote(reason: string): Message {
  return {
    id: newId(),
    role: 'assistant',
    parts: [
      {
        kind: 'text',
        text: `${CLOSING_NOTE} ${reason}. The work above this point is real and done.]`,
      },
    ],
  }
}

/** How a run ended: a run status, or for a task, `success` (it handed
 *  back its value) or `needs_input`. */
export type Status = RunStatus | 'success' | 'needs_input'

/**
 * How a run went: `status` is how it ended, `text` the model's last
 * reply, `head` the commit the workspace stands at afterwards, `events`
 * what the run streamed, and `message` why it didn't complete, when it
 * didn't.
 */
export interface Outcome {
  readonly status: Status
  readonly text: string
  readonly runId: string
  readonly head: string
  readonly events: readonly TurnEvent[]
  readonly message: string | null
}

export interface AgentOptions {
  /** A {@link Provider}, or an AI SDK model (`anthropic('claude-...')`
   *  and the like), driven through {@link AiSdkProvider}. */
  readonly model: Provider | LanguageModelV4
  /** Opens every request, ahead of the workspace's own tool
   *  instructions. */
  readonly primer?: string
  readonly settings?: Settings
  /** The model calls one run may make (default {@link MAX_STEPS}). */
  readonly maxSteps?: number
  /** The tool calls one run may make: once reached the model is told to
   *  reply, each call past it is answered without running, and a reply
   *  that calls a tool after the model was told fails the run. */
  readonly maxToolCalls?: number | null
  /** When to fold the conversation into a summary, within a run too
   *  (see `compaction.ts`); without one, nothing is folded, though a
   *  fold already recorded is still sent. */
  readonly compaction?: Policy | null
  /** What the worlds the agent makes for itself are given: a task's
   *  scratch world. */
  readonly profile?: Profile
  /** Where a task's scratch worlds go: a store of the embedder's, where
   *  a task that asks resumes by ref after a restart too (on a store
   *  that persists). Without one, each goes on a memory store of its
   *  own, and resumes only in this process. */
  readonly scratch?: Store | null
}

/** A loop over a model. It holds no state: a change of model or primer
 *  is a new agent for the next turn. */
export class Agent {
  readonly provider: Provider
  readonly primer: string
  readonly settings: Settings
  readonly maxSteps: number
  readonly maxToolCalls: number | null
  readonly compaction: Policy | null
  readonly profile: Profile
  readonly scratch: Store | null

  constructor(opts: AgentOptions) {
    this.provider = isLanguageModel(opts.model) ? new AiSdkProvider(opts.model) : opts.model
    this.primer = opts.primer ?? ''
    this.settings = opts.settings ?? {}
    this.maxSteps = opts.maxSteps ?? MAX_STEPS
    this.maxToolCalls = opts.maxToolCalls ?? null
    this.compaction = opts.compaction ?? null
    this.profile = opts.profile ?? {}
    this.scratch = opts.scratch ?? null
  }

  toString(): string {
    return `<Agent ${this.provider.name}>`
  }

  /** A session driving `ws`, which may already hold an agex
   *  conversation (it continues) or none (it starts one). */
  session(ws: Workspace, opts: SessionOptions = {}): Session {
    return new Session(this, ws, opts)
  }

  /** @internal This agent with `more` added to its primer: a helper's
   *  for an agent-defined task. */
  _primed(more: string): Agent {
    if (more === '') return this
    return new Agent({
      model: this.provider,
      primer: [this.primer, more].filter((p) => p !== '').join('\n\n'),
      settings: this.settings,
      maxSteps: this.maxSteps,
      maxToolCalls: this.maxToolCalls,
      compaction: this.compaction,
      profile: this.profile,
      scratch: this.scratch,
    })
  }

  /** A task: a typed call that runs this agent on a world of its own
   *  (see `task.ts`). */
  task<P extends Params = Record<never, never>, R extends StandardSchemaV1 | undefined = undefined>(
    opts: TaskOptions<P, R>,
  ): Task<P, R> {
    return makeTask(this, opts)
  }
}

/** A JSON snapshot retained by the host outside the session branch.
 *  The run has null status. Its messages include a result for every
 *  tool call, including an explicit warning for an unknown outcome. */
export interface RunCheckpoint {
  readonly session: string
  readonly head: string
  readonly runId: string
  readonly run: Run
  /** The latest fold made before sampling. It may still be waiting
   * for the turn's commit when a process exits. */
  readonly fold?: Fold
  /** A call that may have started but has no known result. */
  readonly pending: readonly Pick<ToolCall, 'callId' | 'name'>[]
}

/** One observation for an ordinary model request after folding. The
 * zero-based step counts assistant replies. Return null to skip, or
 * up to 4096 characters and one base64 image of at most 2 MiB. */
export type BeforeInference = (context: {
  readonly runId: string
  readonly step: number
  readonly signal: AbortSignal
  readonly vision: boolean
}) => Promise<{
  readonly text: string
  readonly images?: readonly Pick<Image, 'data' | 'mediaType'>[]
} | null>

const OBSERVATION_CHARS = 4096
const OBSERVATION_BYTES = 2 * 1024 * 1024
// A token estimate, like the rest of the fold decision. Providers price
// images differently. The actual input usage supersedes it on reply.
const IMAGE_TOKENS = 2048

export interface SessionOptions {
  /** Session-local, including wakes and tool follow-ups. The completed
   * read is checkpointed and reused on a retry, even when null. */
  readonly beforeInference?: BeforeInference
  /** Persist the latest snapshot for this admission before the first
   *  model request, before each tool dispatch and after each round.
   *  Awaited before proceeding. A rejection stops the turn. Keep the
   *  snapshot until the turn has durably ended. See Session.recover. */
  readonly checkpoint?: (snapshot: RunCheckpoint) => Promise<void>
  /** Notes for the running turn, each sent to the model after the next
   *  round's tool results. The session's shared inbox (`ws.inbox()`)
   *  unless one is given, so a note any tab or worker on the store puts
   *  reaches it, and outlives an agent replaced between turns; an
   *  in-memory one on a frozen or closed workspace, which has none. */
  readonly inbox?: Inbox
  /** Tools of the embedder's own, in the world's tool shape; one named
   *  like a world tool replaces it. One that gives a `summary` has its
   *  calls recorded in the call table, as `terminal` and `run_ts` are. */
  readonly tools?: readonly Tool[]
  /** How the world's tools are offered (`vision` is off unless given).
   *  `detach`, `wakes` and `waitLimit` work over the session's inbox,
   *  which is the one the tools listen to. */
  readonly toolOptions?: ToolOptions
  /**
   * Keep the images tools return by reference: each one's full image in
   * the store's media store, a smaller copy the `thumbnail` encoder
   * makes in the run record. Without it, images are kept whole in the
   * record. Either way, an image a record refers to is sent to the model
   * in full while the media store has it.
   */
  readonly media?: MediaOptions
  /**
   * Let the agent delegate through the `sessions` tool or, with
   * `toolOptions.sessionsInterface: 'terminal'`, ws-sessions. `true` asks
   * through the workspace's helper (the open one `Sessions.of(ws)`
   * finds, or a new one), and each ask runs its delegate as a session
   * of this agent ({@link Runner}): a new agent for the next turn finds
   * the same jobs, its delegates run on it, and those in flight finish
   * on theirs. Or pass a `Sessions` of your own, whose runner runs
   * every ask.
   */
  readonly sessions?: boolean | Sessions
  /** @internal How a task's loop differs from a session's. */
  readonly hooks?: Hooks
}

/** @internal Where a run may end, as a task's loop decides it. */
export interface Hooks {
  /** Appended to the system message. */
  readonly instructions?: string
  /** A tool call's result as the model will read it. */
  afterCall?(output: ToolOutput): ToolOutput
  /** Whether the run is over once the call just made returns, leaving
   *  any calls after it in the same reply unrun. */
  done?(): boolean
  /** What follows a reply that calls no tool: null ends the run
   *  completed, a message goes back to the model and the run goes on,
   *  and text fails the run, saying why. */
  onStop?(reply: Message): Message | string | null
}

/**
 * An agent driving one workspace, turn by turn.
 *
 * `say` runs a turn and returns its {@link Outcome}; `stream` starts one
 * and hands back its events as they happen. A turn belongs to the
 * session, not to whoever watches it: leaving a stream early stops
 * watching, and the turn goes on to its end; `cancel` stops it.
 *
 * A turn ends `completed`, `cancelled`, `failed` (an error, or `maxSteps`
 * model calls) or `interrupted` (a provider error worth retrying), which
 * `resume` continues in place and `abandon` ends. A cancelled or failed
 * turn keeps its work with a closing note, so the model remembers what
 * it did; none of the endings throw.
 */
export class Session {
  readonly agent: Agent
  readonly ws: Workspace
  readonly inbox: Inbox
  /** The outcome of the last turn that ended. */
  last: Outcome | null = null
  readonly #tools: Map<string, Tool>
  readonly #vision: boolean
  /** How the images tools return are kept, if by reference. */
  readonly #media: MediaOptions | null
  /** Where full images are read from, and put when kept by reference. */
  readonly #mediaStore: MediaStore
  /** What each ask runs on, for `sessions: true`. */
  readonly #runner: Runner | null = null
  readonly #terminalSessions: boolean
  /** The names of the embedder's own tools, which no tool replaces. */
  readonly #embedded: ReadonlySet<string>
  /** The call table this session attached to its workspace, which had
   *  none: its calls' rows, and its helper's delegates'. */
  readonly #ownTable: CallTable | null = null
  /** The tools' calls, and which of them detach. */
  readonly #toolset: Toolset
  #helper: Sessions | null = null
  readonly #hooks: Hooks
  readonly #beforeInference: BeforeInference | undefined
  readonly #checkpoint: SessionOptions['checkpoint']
  #turn: TurnState | null = null
  /** The tool call running now, settling when it's done. */
  #calling: Promise<unknown> | null = null

  constructor(agent: Agent, ws: Workspace, opts: SessionOptions = {}) {
    this.agent = agent
    this.ws = ws
    this.inbox = opts.inbox ?? (ws.frozen || ws.closed ? new Inbox() : ws.inbox())
    this.#vision = opts.toolOptions?.vision ?? false
    this.#media = opts.media ?? null
    this.#mediaStore = opts.media?.store ?? ws.store.media
    this.#hooks = opts.hooks ?? {}
    this.#beforeInference = opts.beforeInference
    this.#checkpoint = opts.checkpoint
    this.#terminalSessions = opts.toolOptions?.sessionsInterface === 'terminal'
    if (opts.sessions === true)
      this.#runner = new Runner(agent, ws, { terminalSessions: this.#terminalSessions })
    else if (opts.sessions instanceof Sessions) this.#helper = opts.sessions
    this.#embedded = new Set((opts.tools ?? []).map((t) => t.name))
    if (ws.calls === null && !ws.frozen && !ws.closed) {
      // the calls are rows `ws-ps` lists and a stop of their turn kills,
      // with or without a delegation helper
      this.#ownTable = new CallTable({ inbox: this.inbox, store: ws.store, liveness: null })
      ws.attachCalls(this.#ownTable)
    }
    this.#toolset = new Toolset(ws, {
      ...opts.toolOptions,
      runTs: opts.toolOptions?.runTs ?? !this.#embedded.has('run_ts'),
      vision: this.#vision,
      inbox: this.inbox,
      ...(this.#helper !== null && { sessions: this.#helper }),
      extra: opts.tools ?? [],
    })
    this.#tools = new Map(this.#toolset.tools.map((t) => [t.name, t]))
    this.#delegation()
  }

  /** The tools as the model is told of them now: a description can
   *  change while the session is open (the secrets the world has). */
  get #specs(): ToolSpec[] {
    return [...this.#tools.values()].map(toolSpec)
  }

  toString(): string {
    return `<Session ${this.ws.session} of ${this.agent}>`
  }

  /** Whether a turn is running. */
  get running(): boolean {
    return this.#turn !== null
  }

  /** The helper the agent delegates through, if it can. */
  get sessions(): Sessions | null {
    return this.#helper
  }

  /**
   * Close the helper the agent delegates through, which waits for its
   * delegates' runs; one passed in is its owner's to close. Waits too
   * for the calls that came back still running to end and be told of.
   * The call table this session attached, if it did, comes off the
   * workspace. For when the workspace is done with, not between agents:
   * a session for the next turn finds the helper open, its jobs with it.
   */
  async close(): Promise<void> {
    if (this.#runner !== null) await this.#helper?.close()
    await this.#toolset.settle()
    if (this.#ownTable !== null) {
      if (this.ws.calls === this.#ownTable) this.ws.attachCalls(null)
      this.#ownTable.close()
    }
  }

  /** The helper for the turn starting, with `sessions: true`: the
   *  workspace's, or a new one once it was closed. Each ask runs on this
   *  agent. */
  #delegation(): Sessions | null {
    if (this.#runner === null) return this.#helper
    if (this.#helper === null || this.#helper.closed) {
      // the session's own table, if it made one: one table for its calls
      // and its delegates, the one a stopped turn cancels through
      const calls = this.#ownTable !== null && this.ws.calls === this.#ownTable
      this.#helper =
        Sessions.of(this.ws) ??
        new Sessions(this.ws, this.#runner, {
          inbox: this.inbox,
          ...(calls && { calls: this.#ownTable as CallTable }),
        })
      if (this.#terminalSessions) {
        this.#toolset.bindTerminalSessions(this.#helper, this.#runner)
      } else if (!this.#embedded.has('sessions')) {
        this.#tools.set(
          'sessions',
          this.#toolset.sessionsTool(this.#helper, { runner: this.#runner }),
        )
      }
    }
    return this.#helper
  }

  /** The runs the workspace holds, oldest first. */
  runs(): Promise<Run[]> {
    return readRuns(this.ws)
  }

  /**
   * The context the next turn starts from: the size of its first
   * request in tokens, measured as a fold's policy measures it (the
   * provider's count for the latest reply, adjusted for any fold since,
   * plus an estimate for what came after), and the fold in force.
   */
  async context(): Promise<{ tokens: number; fold: Fold | null }> {
    await this.#ownConversation()
    const runs = await this.runs()
    return measureContext({
      ws: this.ws,
      specs: this.#specs,
      system: await this.#system(),
      earlier: runs.map((run) => run.messages.map((m) => this.#sendable(m))),
      current: [],
    })
  }

  /**
   * Fold the conversation so far into a summary now, between turns,
   * whatever the budget: the next turn's requests start from the
   * summary. The fold is made as one past the budget is (the agent's
   * model writes it; see `compaction.ts`), recorded, emitted as
   * `Compacted` to `onEvent`, and committed (`{ tool: 'fold', through,
   * folded }`, `folded` the number of runs it covers), so a checkout
   * before it takes it back. `cancel` stops it.
   *
   * Returns the fold and the summary calls' usage, or null when there
   * was nothing to fold (no turn since the last fold) or the summary
   * couldn't be written.
   *
   * @throws Error while a turn runs on the workspace (from any
   *   session), or when the last turn was interrupted (resume or abandon
   *   it first); HarnessMismatchError when another harness wrote the
   *   conversation.
   */
  async fold(
    opts: { signal?: AbortSignal; onEvent?: (event: TurnEvent) => void } = {},
  ): Promise<{ fold: Fold; usage: Usage | null } | null> {
    if (this.#turn !== null || this.ws.currentTurn !== null) {
      throw new Error('a turn is running on this workspace: fold between turns')
    }
    // holds the turn's place: no turn starts meanwhile, and cancel stops it
    const state: TurnState = { abort: new AbortController(), reason: null }
    this.#turn = state
    const stop = () => state.abort.abort()
    opts.signal?.addEventListener('abort', stop, { once: true })
    try {
      if (opts.signal?.aborted) stop()
      await this.#ownConversation()
      const runs = await this.runs()
      if (runs.at(-1)?.status === 'interrupted') {
        throw new Error('the last turn was interrupted: resume or abandon it before folding')
      }
      const before = (await this.ws.compaction.folds()).length
      let made: Fold | null = null
      const prepared = await prepare({
        ws: this.ws,
        policy: this.agent.compaction,
        provider: this.agent.provider,
        specs: this.#specs,
        settings: this.agent.settings,
        system: await this.#system(),
        earlier: runs.map((run) => run.messages.map((m) => this.#sendable(m))),
        current: [],
        emit: (event) => opts.onEvent?.(event),
        // no request follows: every call may go to the summary
        spare: this.agent.maxSteps,
        signal: state.abort.signal,
        force: true,
      })
      const folds = await this.ws.compaction.folds()
      if (folds.length > before) made = folds.at(-1) ?? null
      if (made === null || made.through !== prepared.fold) return null
      // a turn another session opened meanwhile commits the fold with its
      // own work; committing here would put that work under the fold
      if (this.ws.currentTurn === null) {
        await this.ws.commit({ tool: 'fold', through: made.through, folded: made.runs })
      }
      return { fold: made, usage: prepared.usage }
    } finally {
      opts.signal?.removeEventListener('abort', stop)
      this.#turn = null
    }
  }

  /** @throws HarnessMismatchError when another harness wrote the
   *  workspace's conversation: agex reads and writes only its own. */
  async #ownConversation(): Promise<void> {
    const index = await this.ws.conversation.index()
    if (index !== null && index.harness !== HARNESS) {
      throw new HarnessMismatchError(
        `session '${this.ws.session}' holds a conversation '${index.harness}' wrote; agex reads only its own`,
      )
    }
  }

  /** A tool's images as the run record keeps them: by reference when
   *  the session keeps them so, else whole. */
  #kept(images: Image[]): Promise<Image[]> | Image[] {
    return this.#media === null
      ? images
      : byReference(images, this.#mediaStore, this.#media.thumbnail)
  }

  async #observe(
    hook: BeforeInference,
    runId: string,
    step: number,
    signal: AbortSignal,
  ): Promise<Message | null> {
    signal.throwIfAborted()
    const observation = await hook({ runId, step, signal, vision: this.#vision })
    signal.throwIfAborted()
    if (observation === null) return null
    const { text } = observation
    const images = this.#vision ? (observation.images ?? []) : []
    if (!this.#vision && text === '' && observation.images?.length) return null
    if (typeof text !== 'string' || text.length > OBSERVATION_CHARS || (!text && !images.length)) {
      throw new RangeError('beforeInference needs text up to 4096 characters or an image')
    }
    if (images.length > 1) throw new RangeError('beforeInference allows one image')
    const kept = await this.#kept(
      images.map(({ data, mediaType }) => {
        if (!data || !/^image\/[a-z0-9.+-]{1,64}$/i.test(mediaType)) {
          throw new TypeError('beforeInference requires image data and an image media type')
        }
        if (
          data.length > 4 * Math.ceil(OBSERVATION_BYTES / 3) ||
          atob(data).length > OBSERVATION_BYTES
        ) {
          throw new RangeError('beforeInference image exceeds 2 MiB')
        }
        return { kind: 'image', data, mediaType }
      }),
    )
    signal.throwIfAborted()
    return { ...notesMessage([{ text, images: kept }]), observation: { step } }
  }

  /** The images notes carry, as the run record keeps them; none for a
   *  model that doesn't see them (the notes' text says they were left
   *  out). */
  async #noteImages(notes: readonly Note[]): Promise<Image[]> {
    if (!this.#vision) return []
    const images: Image[] = noteImages(notes).map((image) => ({
      kind: 'image',
      data: toBase64(image.png),
      mediaType: `image/${image.format}`,
    }))
    return images.length === 0 ? [] : this.#kept(images)
  }

  /** A message as the model is sent it: without images, for a model
   *  that doesn't see them. */
  #sendable(m: Message): Message {
    return this.#vision ? m : withoutImages(m)
  }

  /** Run one turn; its outcome. */
  say(prompt: string, opts: { onEvent?: (event: TurnEvent) => void } = {}): Promise<Outcome> {
    return this.stream(prompt, opts).wait()
  }

  /**
   * After a crash, record the latest checkpoint as an interrupted turn.
   * The host must hold exclusive ownership of the workspace and recover
   * before allowing new turns. A committed ending wins, even if the
   * host died before acknowledging it. Never calls the model or tools.
   * Inspect pending effects before deciding to resume or abandon.
   */
  async recover(checkpoint: RunCheckpoint): Promise<Run> {
    const ws = this.ws
    if (this.running || ws.currentTurn || ws.uncommitted || ws.closed || ws.frozen) {
      throw new Error('recovery needs a clean, idle, writable workspace')
    }
    const { session, runId, head, pending } = checkpoint
    const saved = loadRun(checkpoint.run)
    if (
      session !== ws.session ||
      runId !== saved.runId ||
      !runId ||
      saved.status !== null ||
      !Array.isArray(pending)
    ) {
      throw new Error('checkpoint does not match this session or run')
    }
    this.#turn = { abort: new AbortController(), reason: null }
    try {
      await this.#ownConversation()
      const runs = await this.runs()
      const prior = runs.find((run) => run.runId === runId)
      const repo = ws.store.repo
      if ((await repo.branches.get(session)) !== ws.head) {
        throw new Error('reopen the workspace at its latest head before recovery')
      }
      if (prior && prior.status !== 'interrupted') return prior

      // A resumed attempt can share its run id with an older interrupted
      // record. Only replace that record if no turn ended since the save.
      // Tool commits between the checkpoint and the crash must survive.
      let found = false
      for await (const c of repo.log({ commit: ws.head }, { firstParent: true })) {
        if (c.hash === head) {
          found = true
          break
        }
        if (c.info?.tool === 'turn' || c.info?.tool === 'checkout') break
      }
      if (!found || (prior && prior !== runs.at(-1))) {
        if (prior) return prior
        throw new Error('stale checkpoint for a different workspace history')
      }
      const fold = checkpoint.fold
      if (fold && !(await ws.compaction.folds()).some((f) => f.through === fold.through)) {
        const covers = (m: Message) => m.id === fold.through
        if (
          typeof fold.summary !== 'string' ||
          !(saved.messages.some(covers) || runs.some((r) => r.messages.some(covers)))
        ) {
          throw new Error('checkpoint fold does not match this history')
        }
        await ws.compaction.record(fold)
      }
      const interrupted: Run = { ...saved, status: 'interrupted', endedAt: Date.now() }
      const turn = await ws.turn(runId, { harness: HARNESS, resume: prior !== undefined })
      await turn.interrupt(
        pending.length ? 'process stopped with an uncertain tool outcome' : 'process stopped',
        { body: dumpRun(interrupted) },
      )
      return interrupted
    } finally {
      this.#turn = null
    }
  }

  /** Continue the last turn in place, which an interruption cut short. */
  resume(): Promise<Outcome> {
    return new RunStream(this, { resume: true }).wait()
  }

  /** Run a woken turn: one with no prompt, which opens with what is
   *  waiting to be delivered. */
  wake(): Promise<Outcome> {
    return new RunStream(this, { wake: true }).wait()
  }

  /** A turn on `prompt`, started when first iterated or waited on; its
   *  events as they happen. */
  stream(prompt: string, opts: { onEvent?: (event: TurnEvent) => void } = {}): RunStream {
    return new RunStream(this, { prompt, ...(opts.onEvent && { onEvent: opts.onEvent }) })
  }

  /**
   * End the last turn, which an interruption cut short, without resuming
   * it; the run as it now stands, `status` and closed with a note saying
   * `reason`, so the next turn's model reads that its work stopped there.
   */
  async abandon(reason: string, opts: { status?: 'cancelled' | 'failed' } = {}): Promise<Run> {
    const status = opts.status ?? 'failed'
    if (status !== 'cancelled' && status !== 'failed') {
      throw new TypeError(
        `an abandoned run ends cancelled or failed, not ${JSON.stringify(status)}`,
      )
    }
    const prior = await this.#lastInterrupted()
    const { inferenceReady: _, ...abandoned } = prior
    const run: Run = {
      ...abandoned,
      status,
      messages: [...prior.messages, closingNote(reason)],
      endedAt: Date.now(),
    }
    const turn = await this.ws.turn(prior.runId, { resume: true, harness: HARNESS })
    await turn.end(status, { body: dumpRun(run), message: reason })
    return run
  }

  /**
   * Stop the turn that is running; whether one was. It stops at the
   * next point it can (between calls, or by interrupting the model call
   * or the code in flight) and ends `cancelled`, its work kept with a
   * closing note. `reason` is why, in that note and the outcome; when a
   * turn is cancelled more than once, the first reason stands.
   */
  cancel(reason?: string): boolean {
    const turn = this.#turn
    if (turn === null) return false
    if (reason !== undefined && turn.reason === null) turn.reason = reason
    turn.abort.abort()
    this.ws.interrupt()
    // the helpers its code's agent-defined tasks have running stop too
    cancelTasks(this.ws)
    return true
  }

  async #lastInterrupted(): Promise<Run> {
    const runs = await this.runs()
    const last = runs.at(-1)
    if (last === undefined || last.status !== 'interrupted') {
      const ended = last === undefined ? 'never ran' : `ended ${last.status}`
      throw new Error(`there is no interrupted turn to resume: the last turn ${ended}`)
    }
    return last
  }

  async #system(): Promise<Message> {
    const instructions = await toolInstructions(this.ws)
    const text = [this.agent.primer, instructions, this.#hooks.instructions ?? '']
      .filter((t) => t !== '')
      .join('\n\n')
    return { id: 'system', role: 'system', parts: [{ kind: 'text', text }] }
  }

  /** @internal One turn, start to end; every event goes to `emit` as it
   *  happens. Throws only for a turn that couldn't begin. */
  async _run(
    opts: { prompt?: string; resume?: boolean; wake?: boolean },
    emit: (event: TurnEvent) => void,
  ): Promise<Outcome> {
    if (this.#turn !== null) throw new Error('a turn is already running on this session')
    // registered before anything is awaited, so a cancel made as the turn
    // starts reaches it at its first check
    const state: TurnState = { abort: new AbortController(), reason: null }
    this.#turn = state
    try {
      await this.#ownConversation()
      return await this.#turnBody(opts, emit, state)
    } finally {
      this.#turn = null
    }
  }

  async #turnBody(
    opts: { prompt?: string; resume?: boolean; wake?: boolean },
    emit: (event: TurnEvent) => void,
    state: TurnState,
  ): Promise<Outcome> {
    const signal = state.abort.signal
    const events: TurnEvent[] = []
    const push = (event: TurnEvent) => {
      events.push(event)
      emit(event)
    }
    let runId: string
    let started: number
    let messages: Message[]
    let compaction: Usage | null = null
    // the summary calls this run made, a resumed run's before it stopped
    // among them
    let summaries = 0
    let inferenceReady = false
    let sampledFold: Fold | undefined
    let earlier: (readonly Message[])[]
    const runs = await this.runs()
    if (opts.resume === true) {
      const prior = await this.#lastInterrupted()
      runId = prior.runId
      started = prior.startedAt ?? Date.now()
      messages = [...prior.messages]
      compaction = prior.compaction ?? null
      summaries = prior.compactionCalls ?? 0
      inferenceReady = prior.inferenceReady === true
      earlier = runs.slice(0, -1).map((r) => r.messages)
    } else {
      runId = newId()
      started = Date.now()
      messages =
        opts.wake === true
          ? []
          : [{ id: newId(), role: 'user', parts: [{ kind: 'text', text: opts.prompt ?? '' }] }]
      earlier = runs.map((r) => r.messages)
    }
    const system = await this.#system()
    let status: RunStatus = 'completed'
    let message: string | null = null
    let text = ''
    let calls: ToolCall[] = []
    let results: ToolResult[] = []
    // the round's notes, rendered, for the message after its results
    let held: Held[] = []
    // the full images this turn has read, by SHA-256
    const fullImages = new Map<string, string>()
    // the ToolEnded a call still owes the stream, while it runs
    let unended: Extract<TurnEvent, { kind: 'ToolEnded' }> | null = null
    // the call running now, whose result is cut off if the turn ends
    let cutting: ToolCall | null = null
    let inRequest = false
    let spent = 0
    this.#delegation()
    const turn = await this.ws.turn(runId, {
      ...(opts.resume === true && { resume: true }),
      inbox: this.inbox,
      harness: HARNESS,
    })
    // Keep a provider-valid transcript even mid-round. Already returned
    // results stand. Only the call about to cross the dispatch boundary
    // might have run. Later calls in the same reply were never dispatched.
    const save = async (next?: ToolCall, observation?: Message | null) => {
      const snapshot = [...messages]
      if (observation) snapshot.push(observation)
      if (next) {
        const missing: ToolResult[] = calls.slice(results.length).map((call) => ({
          kind: 'tool_result',
          callId: call.callId,
          name: call.name,
          content:
            call === next
              ? 'Outcome unknown after a process interruption. Check for external effects before repeating this call.'
              : unanswered('process stopped'),
          isError: true,
        }))
        snapshot.push({ id: newId(), role: 'tool', parts: [...results, ...missing] })
        if (held.length) snapshot.push(notesMessage(held))
      }
      const run: Run = {
        format: 1,
        runId,
        status: null,
        messages: snapshot,
        ...(inferenceReady && { inferenceReady: true }),
        startedAt: started,
        compaction,
        ...(summaries > 0 && { compactionCalls: summaries }),
      }
      await this.#checkpoint?.({
        session: this.ws.session,
        head: this.ws.head,
        runId,
        run: loadRun(dumpRun(run)),
        ...(sampledFold && { fold: { ...sampledFold } }),
        pending: next ? [{ callId: next.callId, name: next.name }] : [],
      })
    }
    const checkCancel = () => {
      if (signal.aborted) throw new Cancelled()
    }
    try {
      push({ kind: 'RunStarted', runId })
      if (opts.resume !== true) {
        const woken = opts.wake === true
        const opening = await turn.opening({ vision: this.#vision, woken })
        if (woken || opening)
          messages.unshift({
            id: newId(),
            role: 'user',
            parts: [
              { kind: 'text', text: opening?.text ?? WOKEN },
              ...(opening === null ? [] : await this.#noteImages(opening.notes)),
            ],
          })
      }
      if (this.#checkpoint) await save()
      // every model call counts against maxSteps, summaries too; a
      // resumed run's replies and summaries were calls of this run, made
      // before it stopped
      let step = messages.filter((m) => m.role === 'assistant').length
      let made = step + summaries
      const limit = this.agent.maxToolCalls
      spent = messages.reduce((n, m) => n + m.parts.filter((p) => p.kind === 'tool_call').length, 0)
      let told =
        limit !== null &&
        messages.some(
          (m) => m.role === 'user' && !m.observation && messageText(m) === notice(limit),
        )
      let finished = false
      while (made < this.agent.maxSteps) {
        checkCancel()
        let reply: Message | null = null
        inRequest = true
        const sendable = (m: Message) => this.#sendable(m)
        // what the model is told this step: measured and sent the same
        const specs = this.#specs
        const prepared = await prepare({
          ws: this.ws,
          // A retry already has its sample and fold. A fresh step
          // reserves room for its sample before we know what it is.
          policy: inferenceReady ? null : this.agent.compaction,
          reserve: this.#beforeInference
            ? OBSERVATION_CHARS / 4 + 4 + (this.#vision ? IMAGE_TOKENS : 0)
            : 0,
          provider: this.agent.provider,
          specs,
          settings: this.agent.settings,
          system,
          earlier: earlier.map((run) => run.map(sendable)),
          current: messages.map(sendable),
          emit: push,
          spare: this.agent.maxSteps - made - 1,
          signal,
        })
        made += prepared.calls + 1
        summaries += prepared.calls
        if (prepared.usage !== null) {
          compaction = compaction === null ? prepared.usage : addUsage(compaction, prepared.usage)
        }
        inRequest = false
        let added: Message | null = null
        if (this.#beforeInference && !inferenceReady) {
          added = await untilAborted(
            this.#observe(this.#beforeInference, runId, step, signal),
            signal,
          )
          sampledFold = prepared.newFold ?? sampledFold
          checkCancel()
          inferenceReady = true
          if (this.#checkpoint) await save(undefined, added)
        }
        checkCancel()
        const input = added ? [...prepared.messages, added] : prepared.messages
        const request = this.#vision
          ? await withFullImages(input, this.#mediaStore, fullImages)
          : input
        checkCancel()
        // A cancellation during storage or image resolution must not
        // retain an unsent observation in the completed history.
        if (added) messages.push(added)
        const afterNotice = told
        // every note delivered so far goes out with this request: none
        // keeps a call detaching for it any more
        turn.sending()
        inRequest = true
        for await (const event of this.agent.provider.stream(request, specs, this.agent.settings, {
          signal,
        })) {
          checkCancel()
          if (event.kind === 'Reply') reply = event.message
          else push(event)
        }
        inRequest = false
        if (reply === null) throw new Error("the provider's stream ended without a reply")
        if (prepared.fold !== null) reply = { ...reply, fold: prepared.fold }
        messages.push(reply)
        inferenceReady = false
        step++
        if (reply.usage) {
          push({
            kind: 'Usage',
            inputTokens: reply.usage.inputTokens,
            cachedTokens: reply.usage.cacheReadTokens,
          })
        }
        calls = reply.parts.filter((p): p is ToolCall => p.kind === 'tool_call')
        if (calls.length === 0) {
          text = messageText(reply)
          const after = this.#hooks.onStop?.(reply) ?? null
          if (typeof after === 'object' && after !== null) {
            messages.push(after)
            continue
          }
          if (typeof after === 'string') {
            status = 'failed'
            message = after
          }
          finished = true
          break
        }
        results = []
        let done = false
        for (const call of calls) {
          checkCancel()
          if (this.#checkpoint && (limit === null || spent < limit)) {
            await save(call)
            checkCancel()
          }
          push({
            kind: 'ToolStarted',
            callId: call.callId,
            name: call.name,
            args: { ...call.args },
          })
          unended = {
            kind: 'ToolEnded',
            callId: call.callId,
            name: call.name,
            result: '',
            isError: true,
          }
          cutting = call
          let called: ToolOutput
          if (limit !== null && spent >= limit) {
            called = { text: `not run: ${limitReached(limit)}`, images: [], isError: true }
          } else {
            spent += 1
            called = await this.#call(call, signal)
          }
          if (this.#hooks.afterCall !== undefined) called = this.#hooks.afterCall(called)
          cutting = null
          // the tool ran, and may have changed the workspace: its result
          // stands from here, however the turn ends
          unended = {
            kind: 'ToolEnded',
            callId: call.callId,
            name: call.name,
            result: called.text,
            isError: called.isError,
          }
          results.push({
            kind: 'tool_result',
            callId: call.callId,
            name: call.name,
            content: called.text,
            isError: called.isError,
            images: this.#vision ? await this.#kept(imagesOf(called)) : [],
          })
          done = this.#hooks.done?.() ?? false
          if (!done) {
            // a run that is done has no round left to read them in: they
            // wait for the next turn
            // the model reads them after the round's other calls, which
            // detach for a note of the person's among them meanwhile
            // (the turn counts it unsent until `turn.sending()`)
            const delivered = await turn.deliver({ vision: this.#vision })
            if (delivered.notes.length > 0) {
              push({ kind: 'Delivered', notes: delivered.notes.map(deliveredNote) })
              held.push({
                text: delivered.text,
                images: await this.#noteImages(delivered.notes),
              })
            }
          }
          push(unended)
          unended = null
          if (done) break
        }
        if (done) {
          // the calls left in `calls` get their results as the run
          // ends, as a cut-short run's do
          finished = true
          break
        }
        if (afterNotice) {
          status = 'failed'
          message = `the model kept calling tools past its ${limit} tool calls`
          break
        }
        messages.push({ id: newId(), role: 'tool', parts: results })
        if (held.length > 0) {
          messages.push(notesMessage(held))
          held = []
        }
        calls = []
        if (limit !== null && spent >= limit && !told) {
          // a message of the person's, not a tool's result: models read a
          // tool's output as data, and carry on
          messages.push({
            id: newId(),
            role: 'user',
            parts: [{ kind: 'text', text: notice(limit) }],
          })
          told = true
        }
        if (this.#checkpoint) await save()
      }
      if (!finished && status === 'completed') {
        status = 'failed'
        message = `the model made ${this.agent.maxSteps} calls without finishing the turn`
      }
    } catch (e) {
      if (e instanceof Cancelled || signal.aborted) {
        status = 'cancelled'
        message = state.reason ?? STOPPED
      } else {
        const transient = inRequest && this.agent.provider.transient(e)
        status = transient ? 'interrupted' : 'failed'
        message = (inRequest ? this.agent.provider.describe?.(e) : null) ?? describe(e)
      }
    } finally {
      if (turn.open) {
        const note = message ?? status
        if (unended !== null && cutting !== null) unended = { ...unended, result: cutOff(note) }
        if (unended !== null) push(unended)
        if (calls.length > 0) {
          // every tool call needs its result, or the next request is
          // refused: the ones the turn never answered say so
          const answered = new Set(results.map((r) => r.callId))
          const left: ToolResult[] = calls
            .filter((c) => !answered.has(c.callId))
            .map((c) => ({
              kind: 'tool_result',
              callId: c.callId,
              name: c.name,
              content: c.callId === cutting?.callId ? cutOff(note) : unanswered(note),
              isError: true,
            }))
          messages.push({ id: newId(), role: 'tool', parts: [...results, ...left] })
          // delivered: the stored run keeps them, as the turn's end
          // settles them
          if (held.length > 0) messages.push(notesMessage(held))
        }
        if (status === 'cancelled' || status === 'failed') messages.push(closingNote(note))
        const cut = cutting !== null ? this.#calling : null
        if (status === 'cancelled' || cut !== null) await this.#stopCalls(cut, turn.scope)
        const run: Run = {
          format: 1,
          runId,
          status,
          ...(status === 'interrupted' && inferenceReady && { inferenceReady: true }),
          messages,
          startedAt: started,
          endedAt: Date.now(),
          compaction,
          ...(summaries > 0 && { compactionCalls: summaries }),
        }
        await turn.end(status, {
          body: dumpRun(run),
          toolCalls: spent,
          ...(message !== null && { message }),
        })
      }
    }
    push({ kind: 'RunEnded', status, message })
    this.last = { status, text, runId, head: this.ws.head, events, message }
    return this.last
  }

  /** What the tool returned. A tool the model made up, or one that
   *  throws, is a failed call the model reads, not an error out of the
   *  turn. A stop while it runs interrupts it and ends the turn at once;
   *  the call's own end follows on the workspace's queue, and one that
   *  waits on something else (a delegate) stops waiting on the turn's
   *  signal. */
  async #call(call: ToolCall, signal: AbortSignal): Promise<ToolOutput> {
    const tool = this.#tools.get(call.name)
    if (tool === undefined) {
      const known = [...this.#tools.keys()].sort().join(', ')
      return {
        text: `there is no tool named '${call.name}'; the tools are ${known}`,
        images: [],
        isError: true,
      }
    }
    const running = tool
      .call(call.args, { signal })
      .catch((e): ToolOutput => ({ text: describe(e), images: [], isError: true }))
    this.#calling = running
    running.then(() => {
      if (this.#calling === running) this.#calling = null
    })
    const stopped = new Promise<never>((_, reject) => {
      if (signal.aborted) reject(new Cancelled())
      signal.addEventListener('abort', () => reject(new Cancelled()), { once: true })
    })
    stopped.catch(() => {})
    return Promise.race([running, stopped])
  }

  /**
   * Stop a stopped turn's calls, and wait until they end: the call the
   * stop cut off (`running`, if it cut one off), then every call of the
   * turn's scope (`scope`) still running on a scratch session (a
   * toolset's `calls: 'fork'`), those that came back early as stand-ins
   * and ran on among them. The scope closes in the call table at once,
   * so a call still starting is refused, and its calls on scratch
   * sessions are killed there, which is what reaches them and drops
   * their change: the workspace's interrupt doesn't. A call whose change
   * had begun to land when the stop came is past stopping; waiting for
   * it lands that change ahead of the turn's end commit, not after it.
   * The turn's delegates are not waited for: they work on branches of
   * their own, and are stopped as the turn ends, with the rest of its
   * calls. The workspace is interrupted until the cut-off call ends: one
   * that hadn't reached its kernel when the stop came would otherwise
   * run on to its timeout, holding up the turn's end.
   */
  async #stopCalls(running: Promise<unknown> | null, scope: string): Promise<void> {
    let settled = running === null
    running?.then(() => {
      settled = true
    })
    const table = this.ws.calls
    try {
      await table?.cancel({ scopes: [scope], stop: 'forked' })
    } catch (e) {
      console.warn(`agex: stopping the turn's forked calls failed: ${describe(e)}`)
    }
    while (running !== null && !settled) {
      this.ws.interrupt()
      await Promise.race([running, new Promise((resolve) => setTimeout(resolve, 100))])
    }
    if (table === null) return
    let rows: Call[]
    try {
      rows = await table.calls()
    } catch (e) {
      console.warn(`agex: reading the turn's calls failed: ${describe(e)}`)
      return
    }
    for (const row of rows) {
      if (row.scope !== scope || row.state !== 'running' || row.fork === null) continue
      try {
        // the table interrupts a killed call again until it ends
        await table.wait(row.id)
      } catch (e) {
        // a call the table no longer keeps has ended
        if (!(e instanceof UnknownCallError)) {
          console.warn(`agex: waiting for call ${row.id} to end failed: ${describe(e)}`)
        }
      }
    }
  }
}

interface TurnState {
  readonly abort: AbortController
  /** Why it was stopped: the first reason a cancel gave. */
  reason: string | null
}

/** One turn's events, as they happen. The turn starts on the first
 *  iteration or `wait()`; leaving an iteration early stops watching, and
 *  the turn goes on to its end. */
export class RunStream implements AsyncIterable<TurnEvent> {
  readonly #session: Session
  readonly #opts: { prompt?: string; resume?: boolean; wake?: boolean }
  readonly #onEvent: ((event: TurnEvent) => void) | undefined
  readonly #queued: TurnEvent[] = []
  #wakeup: (() => void) | null = null
  #ended = false
  #outcome: Promise<Outcome> | null = null

  constructor(
    session: Session,
    opts: {
      prompt?: string
      resume?: boolean
      wake?: boolean
      onEvent?: (event: TurnEvent) => void
    },
  ) {
    this.#session = session
    this.#opts = opts
    this.#onEvent = opts.onEvent
  }

  #start(): Promise<Outcome> {
    if (this.#outcome === null) {
      const settle = () => {
        this.#ended = true
        this.#wakeup?.()
      }
      this.#outcome = this.#session._run(this.#opts, (event) => {
        this.#queued.push(event)
        this.#onEvent?.(event)
        this.#wakeup?.()
      })
      this.#outcome.then(settle, settle)
    }
    return this.#outcome
  }

  /** Run the turn to its end, if it isn't running already; its
   *  outcome. */
  wait(): Promise<Outcome> {
    return this.#start()
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<TurnEvent> {
    const outcome = this.#start()
    let seen = 0
    for (;;) {
      if (seen < this.#queued.length) {
        yield this.#queued[seen++] as TurnEvent
        continue
      }
      if (this.#ended) {
        await outcome // a turn that couldn't begin throws here
        return
      }
      await new Promise<void>((resolve) => {
        this.#wakeup = () => {
          this.#wakeup = null
          resolve()
        }
      })
    }
  }
}

/** A stop asked for, reaching the loop. */
class Cancelled extends Error {
  override readonly name = 'Cancelled'
}

function describe(e: unknown): string {
  if (e instanceof Error) return e.message === '' ? e.name : `${e.name}: ${e.message}`
  // a thrown object that isn't an Error: what it says, not "[object Object]"
  if (typeof e === 'object' && e !== null) {
    const message = (e as { message?: unknown }).message
    if (typeof message === 'string' && message !== '') return message
    try {
      const text = JSON.stringify(e)
      if (text !== undefined) return text.length > 300 ? `${text.slice(0, 300)}…` : text
    } catch {
      // circular: fall through
    }
  }
  return String(e)
}

function imagesOf(output: ToolOutput): Image[] {
  return output.images.map((image) => ({
    kind: 'image',
    data: image.data,
    mediaType: `image/${image.format}`,
  }))
}

function withoutImages(message: Message): Message {
  const carries = (p: Part) =>
    p.kind === 'image' || (p.kind === 'tool_result' && (p.images?.length ?? 0) > 0)
  if (!message.parts.some(carries)) return message
  return {
    ...message,
    parts: message.parts.flatMap((p): Part[] =>
      p.kind === 'image' ? [] : p.kind === 'tool_result' ? [{ ...p, images: [] }] : [p],
    ),
  }
}
