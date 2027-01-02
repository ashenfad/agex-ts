/**
 * The world's tools, as an agent loop gives them to a model: nontainer's
 * names, schemas and result text, and results a harness can hand an MCP
 * client as they are.
 *
 * `terminal`, `file_write`, `file_edit`, `view_image` (unless vision is
 * off) and `run_ts`, and `sessions` given a delegation helper. Each call is one workspace call, committed with
 * its tool's name; a failure the agent can act on (a missing file, an
 * edit that didn't match, code that threw) is an error result, not a
 * throw. A workspace that can't take the call (closed, or frozen for a
 * write) throws.
 *
 * The long calls, `terminal` and `run_ts` and an embedder's tools that
 * say how to name a call ({@link Tool.summary}), are rows in the
 * workspace's call table: `ws-ps` lists them, and a kill stops one.
 *
 * **Detaching.** With `detach` (and an inbox), a call that holds no
 * workspace listens to the inbox while it runs: a call of an embedder's
 * tool that says so ({@link Tool.detachable}), and, with `calls: 'fork'`,
 * a `terminal` or `run_ts` call on a scratch session (or one of an
 * embedder's tool that {@link Tool.writes}), which holds the
 * workspace only to start and to land. Once a note from the person the
 * agent works for (a `principal` note) has waited a grace window
 * ({@link DETACH_GRACE}), the call returns a stand-in that says it
 * still runs, the loop delivers the note with it, and the agent can
 * answer at once. The call goes on,
 * and when it ends puts a `mechanism` note in the inbox saying how it
 * ended, with its result and the images it returned; a forked call's
 * change lands first, or stays held on its scratch session, and the
 * note says which. With nobody speaking, every call returns its own
 * result.
 *
 * A note delivered with one call's result counts as waiting until the
 * model is sent it ({@link Toolset.unread}, {@link Toolset.read}): the
 * other calls of the same round, run one after another, would otherwise
 * keep the model from it until they all end.
 *
 * **Waiting for a delegate.** A `sessions` ask with `wait=true` gives
 * the turn back before the answer when its turn is stopped, when a
 * `principal` note has waited the grace window (with an inbox: a wait
 * holds no workspace, so it needs no `detach`), or after
 * {@link WAIT_LIMIT}. The result says what the ask did and why the wait
 * ended; the delegate goes on, and its answer comes as a note.
 */

import { FsError, describeFsError } from '@agex-ts/termish'
import { type Landing, namesWsGit, runForked, scratchName, unforkable } from '../calls'
import { CallTable, type LiveCall, noteId, summarize } from '../calltable'
import { EditError } from '../editing'
import { ReadOnlyError, ScopeClosedError, UnknownCallError } from '../errors'
import { CALLS_LABEL, type Inbox, type Note, type NoteImage, WAKE_HINT, warn } from '../inbox'
import { normalize, resolve } from '../path'
import {
  type SendTo,
  type SessionDirectory,
  type WakePeer,
  directoryReader,
  noteSender,
} from '../peers'
import {
  type CommandFactory,
  type HostCommand,
  type Profile,
  checkProfile,
  grantedHost,
} from '../profile'
import { SERVICES_NOTE, type ServiceOptions, serviceCommand, servicesHost } from '../services'
import { type SessionRunner, type Sessions, sessionsTool } from '../sessions'
import type { CallMark, Workspace } from '../workspace'
import { type PeerCommands, sessionsCommand } from '../ws-sessions'
import { type EnvironmentRunner, environmentCommand } from '../wsenv'
import {
  FILE_EDIT_DESCRIPTION,
  FILE_WRITE_DESCRIPTION,
  VIEW_IMAGE_DESCRIPTION,
  codeDescription,
  detachNote,
  terminalDescription,
} from './descriptions'
import { renderCode, renderTerminal } from './render'

/** An image a tool gives back, base64-encoded. */
export interface ToolImage {
  readonly data: string
  readonly format: 'png' | 'jpeg' | 'gif' | 'webp'
  /** The workspace path it was read from, if it was. */
  readonly source?: string
  /** How the result's text names it (`capture 2`), for a note that
   *  carries it: a detached call's end note. */
  readonly label?: string
}

export interface ToolOutput {
  /** What the model reads. */
  readonly text: string
  readonly images: readonly ToolImage[]
  /** The path a `file_write` wrote, for a harness to link to. */
  readonly written?: string
  /** The call failed in a way the agent can act on. For a harness's
   *  bookkeeping and an MCP result's `isError`; the text already says
   *  what went wrong. */
  readonly isError: boolean
}

export interface Tool {
  readonly name: string
  readonly description: string
  /** JSON Schema of the arguments. */
  readonly parameters: Readonly<Record<string, unknown>>
  call(args: Readonly<Record<string, unknown>>, opts?: CallOptions): Promise<ToolOutput>
  /**
   * How a call of this tool reads in the call table, for a call worth a
   * row there (one that can run long: a browser test, say). Given, a
   * {@link Toolset} records each call, which `ws-ps` lists and kills:
   * the call's `signal` is aborted by a kill as well as by its turn's
   * end, and its result then says it was stopped.
   */
  summary?(args: Readonly<Record<string, unknown>>): string
  /**
   * Its calls hold no workspace (a browser test that reads the app's
   * files and keeps none of what it writes, say), so one can come back
   * still running: with the toolset's `detach`, a recorded call (one with
   * a {@link summary}) returns a stand-in once the person speaks, and
   * runs on. Its description then says so.
   */
  readonly detachable?: boolean
  /**
   * Its calls work on the session's files or cache, as `run_ts`'s do
   * (code in another language, say). A {@link Toolset} hands each one the
   * workspace to work on ({@link CallOptions.ws}) and runs it where
   * `terminal` and `run_ts` calls run ({@link ToolOptions.calls}): in
   * place, or on a scratch session, landed when it ends, from where it
   * can come back still running. Either way, what it changed is one
   * commit under the tool's name. It needs a {@link summary}.
   */
  readonly writes?: boolean
}

/** What a harness hands a tool call beside its arguments. */
export interface CallOptions {
  /** Aborted when the call's turn ends: a tool that waits on something
   *  outside the workspace (a delegate, say) stops waiting. Code and
   *  commands are stopped through the workspace (`ws.interrupt()`). */
  readonly signal?: AbortSignal
  /** From a {@link Toolset}, for a tool that {@link Tool.writes}: the
   *  workspace this call works on, which may be a scratch session's. It
   *  is part of the call, so its own methods don't wait for the call to
   *  end. One that commits (`terminal`, say) does so there and then. */
  readonly ws?: Workspace
  /** From a {@link Toolset}: what ends a wait on a delegate early (a
   *  `sessions` ask with `wait`), the toolset's own rule, for an
   *  embedder's tool that asks as the world's `sessions` does. */
  readonly until?: WaitStop
  /** From a {@link Toolset} with `wakes`: the harness starts a turn when
   *  a note lands, so a tool whose work goes on after it returns tells
   *  the agent to end its turn rather than wait ({@link WAKE_HINT}). */
  readonly wakes?: boolean
}

/**
 * What ends a wait on a delegate early: called with the call's signal
 * as the wait starts, it gives what the wait asks on every look, which
 * returns why to stop (words that go on from "stopped waiting for it",
 * such as "after 41 s: the run was cancelled") or null to wait on.
 */
export type WaitStop = (
  signal: AbortSignal | undefined,
) => () => string | null | Promise<string | null>

export interface ToolOptions {
  /** Offer `view_image` (default true). */
  readonly vision?: boolean
  /** Text appended to the terminal's description. */
  readonly terminalPrimer?: string
  /** Allow the terminal to run TypeScript with the workspace's runCode
   *  capabilities. Off by default in worldTools and Toolset. */
  readonly runTs?: boolean
  /** Text appended to run_ts's description. */
  readonly codePrimer?: string
  /** Offer `sessions`, delegating through this helper. No helper, no
   *  tool: an agent that can't delegate is never told about it. */
  readonly sessions?: Sessions
  /** Offer delegation as ws-sessions in the terminal instead of a separate tool. */
  readonly sessionsInterface?: 'tool' | 'terminal'
  /** Offer `ws-sessions directory` in the terminal: the sessions this
   *  returns, asked for at each command (see {@link SessionDirectory}).
   *  A delegate isn't granted it by its parent having it. Like
   *  delegation, it takes the name `ws-sessions` from any of the
   *  embedder's own `terminalCommands`. */
  readonly sessionDirectory?: SessionDirectory
  /** Offer `ws-sessions send` in the terminal, to these sessions alone:
   *  a note that a turn running there reads with its next tool result,
   *  or that opens the next one. It starts none without `wakePeer`.
   *  Being in the directory isn't enough. Not granted to delegates either. */
  readonly sendTo?: SendTo
  /** Let a `ws-sessions send` note start a turn in an idle recipient,
   *  unless the agent passes `--no-wake` (see {@link WakePeer}). Needs
   *  `sendTo`. */
  readonly wakePeer?: WakePeer
  /** Offer `ws-service` in the terminal, and `services` in code, to
   *  call the routes other sessions' apps offer (see
   *  {@link ServiceOptions}), and show those routes in `ws-sessions
   *  directory`. Not granted to delegates either. The profile can have
   *  no `services` of its own. */
  readonly services?: ServiceOptions
  /** Offer `ws-env run` in the terminal: one command on a throwaway copy
   *  of the session, with the resources this gives it, which services it
   *  calls share (see {@link EnvironmentRunner}). Not granted to
   *  delegates either. */
  readonly environment?: EnvironmentRunner
  /** Additional terminal commands scoped to these tools. Never inherited by forks or schedules. */
  readonly terminalCommands?: Readonly<Record<string, HostCommand>>
  /** Host objects for this toolset's direct run_ts calls, including
   * scratch calls. Access ends when the call returns or detaches. */
  readonly runTsHosts?: NonNullable<Profile['hostObjects']>
  /** Abort to revoke these hosts across all current and future calls. */
  readonly runTsHostSignal?: AbortSignal
  /** What runs the delegates `sessions` asks for, over the helper's
   *  own (see `ActionOptions.runner`). */
  readonly runner?: SessionRunner
  /** Tools of the embedder's own, offered after the world's; one named
   *  like a world tool replaces it. One that gives a `summary` has its
   *  calls recorded as the world's long calls are. */
  readonly extra?: readonly Tool[]
  /** Where the person's notes wait: a detachable call listens to it, a
   *  `sessions` wait ends for one, and a detached call's end is told in
   *  it. The helper's (`sessions.inbox`) unless given, else the attached
   *  call table's, else, where the toolset needs one (to detach, or for
   *  `wakes`), the session's shared inbox (`ws.inbox()`). The loop
   *  delivers from the same inbox (`ws.turn(id, { inbox })`). */
  readonly inbox?: Inbox
  /**
   * Let a call of a {@link Tool.detachable} tool, and a `terminal` or
   * `run_ts` call on a scratch session (`calls: 'fork'`), come back
   * before it ends, when a `principal` note waits in `inbox`: `true`
   * once the note has waited {@link DETACH_GRACE}, a number of
   * milliseconds for another grace window. With `calls: 'fork'` it is on
   * unless `false`, or with no inbox to default to, or when the call
   * table attached tells another inbox (an unsay takes a detached
   * call's end note back from the table's). The call returns a
   * stand-in, runs on, and puts a note in `inbox` saying how it ended;
   * its row is in the call table attached to the workspace, or one the
   * toolset attaches (as it does for forked calls). A note the loop has delivered still counts as
   * waiting until the model is sent it (`turn.deliver`,
   * `turn.sending`). Also the grace window a `sessions` wait gives a
   * note before it ends.
   */
  readonly detach?: boolean | number
  /** The longest a `sessions` ask with `wait=true` waits, in
   *  milliseconds ({@link WAIT_LIMIT} unless given); null for no limit. */
  readonly waitLimit?: number | null
  /** For a harness that starts a turn when a note lands while the agent
   *  is idle: a stand-in, a delegate sent off and a wait that ended early
   *  tell the agent to end its turn rather than sleep or poll
   *  ({@link WAKE_HINT}). Needs `inbox`. */
  readonly wakes?: boolean
  /**
   * Where `terminal` and `run_ts` calls run: `'in-place'` (the default)
   * on the workspace itself, holding it until they end; `'fork'` on a
   * scratch session at its head, their change landed when they end
   * (`runForked`), so the workspace is held only to start and to land
   * one. A call whose change no longer applies is held on its scratch
   * session, and its result says so and is an error. A workspace that
   * can't fork its calls (`unforkable`), and a terminal command that
   * names `ws-git`, run in place.
   */
  readonly calls?: Calls
}

/** Where a toolset runs `terminal` and `run_ts` calls (see
 *  {@link ToolOptions.calls}). */
export type Calls = 'in-place' | 'fork'

/** How long, in milliseconds, a note from the person the agent works
 *  for waits while a detachable call runs before the call comes back as
 *  a stand-in: with `calls: 'fork'` or `detach: true`, unless `detach`
 *  says otherwise. Long enough that a note arriving
 *  during a quick call waits for its result instead of costing the
 *  agent a round for the call's end later. */
export const DETACH_GRACE = 1500

/** The longest, in milliseconds, a `sessions` ask with `wait=true`
 *  waits before giving the turn back, by default: a safety net for a
 *  delegate that runs far longer than its asker expected, and for a
 *  client whose tool calls time out. */
export const WAIT_LIMIT = 600_000

/** The most of a detached call's result its end note carries, in
 *  characters; `ws-ps out` prints the rest. */
export const END_INLINE = 2000

/** How often, in milliseconds, a detachable call looks for a note from
 *  the person the agent works for while it runs. On a shared inbox each
 *  look reads the store. */
const LISTEN_EVERY = 100

/** What a recorded call reads when its turn was stopped before it
 *  started: it ran nothing. */
export const NOT_RUN = '[not run: this turn was stopped before the call started]'

/** The line a killed call's result ends with; for one that ran on a
 *  scratch session (`dropped`), that its change was dropped. */
export function stoppedLine(id: string, dropped = false): string {
  const more = dropped ? ' Nothing it changed was applied to the workspace.' : ''
  return `[call ${id} was stopped (ws-ps kill).${more}]`
}

/** The line a forked call's result ends with when its change did not
 *  land; '' for one that landed, or changed nothing. */
export function heldLine(landing: Landing): string {
  if (landing.held === null) return ''
  const why =
    landing.conflicts.length > 0
      ? `${landing.conflicts.join(', ')} changed in the workspace since the call began`
      : landing.reason
  return `[this call's changes were NOT applied to the workspace: ${why}. They are held on session ${landing.held}.]`
}

/** The largest image `view_image` returns, in bytes. */
export const MAX_VIEW_IMAGE_BYTES = 10_000_000

const IMAGE_FORMATS: Readonly<Record<string, ToolImage['format']>> = {
  png: 'png',
  jpg: 'jpeg',
  jpeg: 'jpeg',
  gif: 'gif',
  webp: 'webp',
}

const object = (properties: Record<string, unknown>, required: string[]) => ({
  type: 'object',
  properties,
  required,
})

/** A call's arguments didn't fit its schema. */
class BadArguments extends Error {}

function str(args: Readonly<Record<string, unknown>>, name: string): string {
  const v = args[name]
  if (typeof v !== 'string') throw new BadArguments(`${name} must be a string`)
  return v
}

/** An optional string argument; an empty one counts as left out. */
function optStr(args: Readonly<Record<string, unknown>>, name: string): string | undefined {
  const v = args[name]
  if (v === undefined || v === null || v === '') return undefined
  if (typeof v !== 'string') throw new BadArguments(`${name} must be a string`)
  return v
}

function bool(args: Readonly<Record<string, unknown>>, name: string): boolean {
  const v = args[name]
  if (v === undefined || v === null) return false
  if (typeof v !== 'boolean') throw new BadArguments(`${name} must be a boolean`)
  return v
}

const text = (t: string, isError = false): ToolOutput => ({ text: t, images: [], isError })

/** Run a call, turning bad arguments into an error result. */
function guarded(
  name: string,
  call: (args: Readonly<Record<string, unknown>>, opts: CallOptions) => Promise<ToolOutput>,
): (args: Readonly<Record<string, unknown>>, opts?: CallOptions) => Promise<ToolOutput> {
  return async (args, opts) => {
    try {
      return await call(args ?? {}, opts ?? {})
    } catch (e) {
      if (e instanceof BadArguments) return text(`${name}: invalid arguments: ${e.message}`, true)
      throw e
    }
  }
}

/** The tools for a workspace, in nontainer's order (a {@link Toolset}'s). */
export function worldTools(ws: Workspace, opts: ToolOptions = {}): Tool[] {
  return new Toolset(ws, opts).tools
}

/** How a recorded call runs: holding the workspace (a kill interrupts
 *  it there), on a scratch session landed when it ends (a kill
 *  interrupts that, and drops its change), or apart from it all (a kill
 *  aborts its signal). */
type Holds = 'workspace' | 'fork' | 'nothing'

/** What a recorded call's work is handed. */
interface Recorded {
  /** Its row, for the workspace's mark (`CallMark.call`). */
  readonly call?: string
  /** Aborted by a kill of its row. */
  readonly signal?: AbortSignal
}

/** How a recorded call ended: what it returned, or what it threw. */
type Settled = { readonly out: ToolOutput } | { readonly out: null; readonly error: unknown }

/** How a detachable call's work ended, with where a forked call's
 *  change went. */
type Ran =
  | { readonly out: ToolOutput; readonly landing: Landing | null }
  | { readonly out: null; readonly landing: null; readonly error: unknown }

/**
 * A workspace's tools, as an agent loop offers them: the world's, in
 * nontainer's order, then the embedder's ({@link ToolOptions.extra}).
 *
 * Each long call is a row in the workspace's call table (`ws.calls`,
 * read as the call starts: with none attached, nothing is recorded),
 * under the turn it belongs to (`ws.turnForCall()`). A kill (`ws-ps
 * kill`, `calls.kill`, a stop of that turn) interrupts a `terminal` or
 * `run_ts` call where it runs, or aborts an embedder tool's signal, and
 * the call's result ends saying it was stopped. A call whose turn was
 * stopped before it started runs nothing and reads {@link NOT_RUN}.
 *
 * With `detach`, a detachable call can come back still running, and a
 * `sessions` wait can end early (see the module's comment). The loop
 * tells the toolset which notes it delivered ({@link unread}) and when
 * the model is sent them ({@link read}).
 */
export class Toolset {
  readonly ws: Workspace
  /** Where the person's notes wait, or null. */
  readonly inbox: Inbox | null
  /** How long a `principal` note waits before a detachable call comes
   *  back as a stand-in, in milliseconds; null when calls never detach. */
  readonly detach: number | null
  /** The longest a `sessions` ask with `wait=true` waits, in
   *  milliseconds; null for no limit. */
  readonly waitLimit: number | null
  /** Whether the agent is told to end its turn rather than wait for work
   *  that goes on after a call returns. */
  readonly wakes: boolean
  /** Where `terminal` and `run_ts` calls run. */
  readonly calls: Calls
  readonly #tools: Map<string, Tool>
  #delegate: ((signal?: AbortSignal) => HostCommand) | null = null
  readonly #peers: PeerCommands
  /** The ends of detachable calls still running, told or not. */
  readonly #background = new Set<Promise<unknown>>()

  constructor(ws: Workspace, opts: ToolOptions = {}) {
    const limit = opts.waitLimit === undefined ? WAIT_LIMIT : opts.waitLimit
    if (limit !== null && !(limit > 0)) {
      throw new RangeError(`waitLimit must be a number of milliseconds > 0, or null: ${limit}`)
    }
    const calls = opts.calls ?? 'in-place'
    if (calls !== 'in-place' && calls !== 'fork') {
      throw new TypeError(`calls must be 'in-place' or 'fork': ${String(calls)}`)
    }
    let grace =
      opts.detach === undefined ? (calls === 'fork' ? DETACH_GRACE : null) : graceOf(opts.detach)
    let inbox = opts.inbox ?? opts.sessions?.inbox ?? ws.calls?.inbox ?? null
    if (inbox === null && (grace !== null || opts.wakes === true)) inbox = sessionInbox(ws)
    // Nothing to listen to: the default doesn't detach.
    if (inbox === null && opts.detach === undefined) grace = null
    // A detached call tells its end in the toolset's inbox, and an unsay
    // takes the note back from the table's: by default, calls detach
    // only where the two are one.
    if (opts.detach === undefined && ws.calls !== null && ws.calls.inbox !== inbox) grace = null
    if (grace !== null && inbox === null) {
      throw new TypeError(
        'detach needs an inbox: a call detaches when a note from the person the agent works for waits there',
      )
    }
    if (opts.wakes === true && inbox === null) {
      throw new TypeError('wakes needs an inbox: a note landing there is what wakes the agent')
    }
    // A forked or detached call is a row of the table attached to the
    // workspace, which `ws-ps` reads and stops.
    if ((calls === 'fork' || grace !== null) && ws.calls === null) {
      ws.attachCalls(new CallTable({ inbox, store: ws.store, liveness: null }))
    }
    this.calls = calls
    this.ws = ws
    this.inbox = inbox
    this.detach = grace
    this.waitLimit = limit
    this.wakes = opts.wakes === true
    if (opts.wakePeer && !opts.sendTo) throw new TypeError('wakePeer needs sendTo')
    this.#peers = {
      directory: opts.sessionDirectory
        ? directoryReader(ws, opts.sessionDirectory, opts.services !== undefined)
        : null,
      send: opts.sendTo ? noteSender(ws, opts.sendTo, opts.wakePeer) : null,
      wakes: opts.wakePeer !== undefined,
      routes: opts.services !== undefined,
    }
    // Made now too, so options it refuses fail here and not at a call.
    if (opts.services) serviceCommand(ws, opts.services)
    const { hostObjects, values } = ws.settings.profile
    if (opts.services && (hostObjects?.services !== undefined || values?.services !== undefined))
      throw new TypeError("the profile's own `services` would hide the toolset's: rename it")
    this.#tools = new Map(this.#world(opts).map((t) => [t.name, t]))
    for (const tool of opts.extra ?? []) this.#tools.set(tool.name, this.#extra(tool))
  }

  /** The tools, the world's first. */
  get tools(): Tool[] {
    return [...this.#tools.values()]
  }

  /**
   * The `sessions` tool over `helper`, its waits ending as this
   * toolset's do: for a loop whose helper changes between turns.
   * `runner` runs the delegates it asks for, over the helper's own.
   */
  sessionsTool(helper: Sessions, opts: { readonly runner?: SessionRunner } = {}): Tool {
    return sessionsTool(helper, {
      ...(opts.runner !== undefined && { runner: opts.runner }),
      until: (signal) => this.#waitStop(signal),
      wakes: this.wakes,
    })
  }

  /** Bind a turn's helper for ws-sessions, including after a session reopens. */
  bindTerminalSessions(helper: Sessions, runner?: SessionRunner): void {
    if (helper.session !== this.ws.session)
      throw new TypeError('ws-sessions needs this workspace’s helper')
    this.#delegate = (signal) =>
      sessionsCommand(
        helper,
        {
          ...(runner && { runner }),
          ...(signal && { signal }),
          until: (stop) => this.#waitStop(stop),
          wakes: this.wakes,
        },
        this.#peers,
      )
  }

  /** Wait until every call that came back still running has ended, and
   *  the note telling of its end has gone in. */
  async settle(): Promise<void> {
    while (this.#background.size > 0) await Promise.allSettled([...this.#background])
  }

  /** Whether a note from the person the agent works for waits: one
   *  queued in the inbox, or one the open turn delivered that the model
   *  has not been sent yet (`turn.sending`). */
  async #principalHeard(): Promise<boolean> {
    if ((this.ws.currentTurn?.unsent.size ?? 0) > 0) return true
    if (this.inbox === null) return false
    return (await this.inbox.pending()).some((note) => note.kind === 'principal')
  }

  /** Whether `ws-ps` is among the profile's commands, for the texts
   *  that point at it. */
  get #wsps(): boolean {
    return Object.hasOwn(this.ws.settings.profile.commands ?? {}, 'ws-ps')
  }

  /** An embedder's tool: handed the toolset's wait rule and `wakes`
   *  with each call, and recorded when it says how to name a call. */
  #extra(tool: Tool): Tool {
    const summary = tool.summary
    const given = (opts: CallOptions): CallOptions => ({
      ...opts,
      until: (signal) => this.#waitStop(signal),
      wakes: this.wakes,
    })
    if (tool.writes === true) return this.#writing(tool, given)
    if (summary === undefined) {
      return {
        name: tool.name,
        get description() {
          return tool.description
        },
        parameters: tool.parameters,
        call: (args, opts = {}) => tool.call(args, given(opts)),
      }
    }
    const detaches = tool.detachable === true && this.detach !== null
    const toolset = this
    return {
      name: tool.name,
      get description() {
        if (!detaches) return tool.description
        return tool.description + detachNote({ wsps: toolset.#wsps, wakes: toolset.wakes })
      },
      parameters: tool.parameters,
      summary: (args) => summary.call(tool, args),
      ...(tool.detachable === true && { detachable: true }),
      call: (args, opts = {}) =>
        this.#record(
          tool.name,
          summary.call(tool, args ?? {}),
          'nothing',
          ({ signal }) => {
            const signals = [opts.signal, signal].filter((s): s is AbortSignal => s !== undefined)
            const both = signals.length > 1 ? AbortSignal.any(signals) : signals[0]
            return tool.call(args, { ...given(opts), ...(both !== undefined && { signal: both }) })
          },
          detaches ? { turn: opts.signal } : null,
        ),
    }
  }

  /** An embedder's tool that works on the session, run as `run_ts` is. */
  #writing(tool: Tool, given: (opts: CallOptions) => CallOptions): Tool {
    const summary = tool.summary
    if (summary === undefined)
      throw new TypeError(
        `the tool '${tool.name}' writes, so it needs a summary: calls are recorded`,
      )
    const toolset = this
    return {
      name: tool.name,
      get description() {
        return tool.description + toolset.#forkedDetachNote
      },
      parameters: tool.parameters,
      summary: (args) => summary.call(tool, args),
      writes: true,
      call: (args, opts = {}) => {
        const command = summary.call(tool, args ?? {})
        const holds = this.#forks(tool.name, command)
        return this.#record(
          tool.name,
          command,
          holds,
          (recorded, on) => {
            // One on a scratch session can outlive its turn: only its row
            // stops it.
            const turn = holds === 'fork' ? undefined : opts.signal
            return on._toolCall(
              tool.name,
              (ws, stop) => {
                const signal = turn === undefined ? stop : AbortSignal.any([turn, stop])
                return tool.call(args, { ...given(opts), signal, ws })
              },
              mark(recorded),
            )
          },
          holds === 'fork' ? { turn: opts.signal } : null,
        )
      },
    }
  }

  /**
   * Run `work` as a call of `tool` running `command`, recorded in the
   * workspace's call table when one is attached, and return its result.
   * Given `detaching` (with `detach` on and a table attached), the call
   * can come back as a stand-in while it runs on (see {@link #detached});
   * its `turn` signal, once aborted, keeps it from detaching. A forked
   * call holds the workspace's close until its row records how it ended,
   * not only until its change lands: a close that takes the store down
   * would otherwise race that record.
   */
  async #record(
    tool: string,
    command: string,
    holds: Holds,
    work: (recorded: Recorded, on: Workspace) => Promise<ToolOutput>,
    detaching: { readonly turn: AbortSignal | undefined } | null = null,
  ): Promise<ToolOutput> {
    const table = this.ws.calls
    if (table === null) {
      if (holds !== 'fork') return work({}, this.ws)
      const [out, landing] = await runForked(this.ws, tool, (scratch) => work({}, scratch))
      return withLanding(out, landing)
    }
    const turn = this.ws.turnForCall()
    let live: LiveCall
    try {
      live = await table.start(tool, command, {
        fork: holds === 'fork' ? scratchName(this.ws) : null,
        scope: turn?.scope ?? null,
        run: turn?.runId ?? null,
      })
    } catch (e) {
      if (e instanceof ScopeClosedError) return text(NOT_RUN, true)
      throw e
    }
    if (holds === 'workspace') live._bind(() => this.ws.interrupt({ call: live.id }))
    if (detaching !== null && holds !== 'workspace' && this.detach !== null) {
      return this.#detached(table, live, tool, command, holds, work, this.detach, detaching.turn)
    }
    const release = holds === 'fork' ? this.ws._holdClose() : null
    try {
      return await this.#ran(live, tool, holds, work)
    } finally {
      release?.()
    }
  }

  /** A recorded call run to its end: its result, its end recorded. */
  async #ran(
    live: LiveCall,
    tool: string,
    holds: Holds,
    work: (recorded: Recorded, on: Workspace) => Promise<ToolOutput>,
  ): Promise<ToolOutput> {
    const recorded: Recorded = { call: live.id, signal: live.signal }
    let out: ToolOutput
    let landing: Landing | null = null
    try {
      if (holds === 'fork') {
        ;[out, landing] = await runForked(this.ws, tool, (scratch) => work(recorded, scratch), {
          live,
        })
      } else {
        out = await work(recorded, this.ws)
      }
    } catch (e) {
      live._release()
      if (!live.killed) {
        await finish(live, 'failed', { output: describe(e), error: true })
        throw e
      }
      // a call that throws once killed (stopped on its signal, or killed
      // before its turn on the workspace came) was stopped, not failed
      out = thrownOnKill(live, e, holds === 'fork')
      await finish(live, 'killed', { output: out.text, error: true })
      return out
    }
    // a kill from here on comes too late to stop anything
    live._release()
    if (live.killed) out = stopped(out, live.id, landing !== null)
    else if (landing !== null) out = withLanding(out, landing)
    const state = live.killed
      ? 'killed'
      : landing !== null && landing.held !== null
        ? 'held'
        : 'done'
    await finish(live, state, {
      output: out.text,
      error: out.isError,
      commit: landing?.commit ?? null,
      held: landing?.held ?? null,
    })
    return out
  }

  /** Whether a call of `tool` running `command` runs on a scratch
   *  session: with `calls: 'fork'`, unless the workspace can't fork, or
   *  the command is the agent's git, which runs on the session itself. */
  #forks(tool: string, command: string): Holds {
    if (this.calls !== 'fork' || unforkable(this.ws) !== null) return 'workspace'
    if (
      tool === 'terminal' &&
      (namesWsGit(command) || (this.#delegate && command.includes('ws-sessions')))
    )
      return 'workspace'
    return 'fork'
  }

  /**
   * A recorded call that may come back before it ends. It runs while
   * this listens to the inbox ({@link #listen}); once a `principal` note
   * has waited `grace` milliseconds, this returns a stand-in, and the
   * call's end puts a note in the inbox before its row finishes, so the
   * row never reads ended before the agent can hear of it. Either the
   * result comes back here or a note tells of it: never both, never
   * neither.
   */
  async #detached(
    table: CallTable,
    live: LiveCall,
    tool: string,
    command: string,
    holds: 'fork' | 'nothing',
    work: (recorded: Recorded, on: Workspace) => Promise<ToolOutput>,
    grace: number,
    turn: AbortSignal | undefined,
  ): Promise<ToolOutput> {
    const started = Date.now()
    const race = { closed: false, detached: false }
    const recorded: Recorded = { call: live.id, signal: live.signal }
    const forked = holds === 'fork'
    // taken now: a close that comes while the call runs on waits for its
    // row to record how it ended
    const release = forked ? this.ws._holdClose() : null
    let running: Promise<[ToolOutput, Landing | null]>
    try {
      running = forked
        ? runForked(this.ws, tool, (scratch) => work(recorded, scratch), { live })
        : work(recorded, this.ws).then((out) => [out, null])
    } catch (e) {
      running = Promise.reject(e)
    }
    const ended: Promise<Settled> = running
      .then(
        ([out, landing]): Ran => ({ out, landing }),
        (error: unknown): Ran => ({ out: null, landing: null, error }),
      )
      .then(async (settled) => {
        // read with the close, in one step: no listen detaches the call
        // from here on
        race.closed = true
        const detached = race.detached
        // a kill from here on comes too late to stop anything
        live._release()
        const { landing } = settled
        // a call that throws once killed was stopped, not failed
        let out: ToolOutput | null = null
        let error: unknown = null
        if (settled.out !== null) {
          out = live.killed
            ? stopped(settled.out, live.id, landing !== null)
            : landing !== null
              ? withLanding(settled.out, landing)
              : settled.out
        } else if (live.killed) out = thrownOnKill(live, settled.error, forked)
        else error = settled.error
        const noted =
          detached &&
          (await this.#tellEnd(table, live, tool, command, Date.now() - started, out, error))
        if (out !== null) {
          const state = live.killed
            ? 'killed'
            : landing !== null && landing.held !== null
              ? 'held'
              : 'done'
          await finish(live, state, {
            output: out.text,
            error: out.isError,
            commit: landing?.commit ?? null,
            held: landing?.held ?? null,
            detached,
            noted,
          })
          return { out }
        }
        await finish(live, 'failed', { output: describe(error), error: true, detached, noted })
        return { out: null, error }
      })
      .finally(() => release?.())
    this.#background.add(ended)
    const drop = () => this.#background.delete(ended)
    ended.then(drop, drop)
    if (await this.#listen(race, ended, grace, turn)) {
      // its row says it runs on in the background, for a host to show
      try {
        await live.markDetached()
      } catch (e) {
        warn(`tools: marking call ${live.id} detached failed`, e)
      }
      return text(standIn(live.id, tool, command, Date.now() - started, this.#wsps, this.wakes))
    }
    const settled = await ended
    if (settled.out === null) throw settled.error
    return settled.out
  }

  /**
   * Wait for a detachable call to end, or for a note from the person
   * the agent works for to have waited `grace` milliseconds; whether the
   * call was detached. A stopped turn listens no more: nobody reads a
   * stand-in after it, so the call runs to its end.
   */
  async #listen(
    race: { closed: boolean; detached: boolean },
    ended: Promise<unknown>,
    grace: number,
    turn: AbortSignal | undefined,
  ): Promise<boolean> {
    let heard: number | null = null
    let warned = false
    // asked afresh after every wait: either may change meanwhile
    const over = () => race.closed || turn?.aborted === true
    // One reaction to the call's end for the whole wait, which cuts the
    // nap in progress short: a reaction a look would pile up on a call
    // that runs long.
    let settled = false
    let wake = () => {}
    const done = () => {
      settled = true
      wake()
    }
    ended.then(done, done)
    const nap = (ms: number) =>
      new Promise<void>((resolve) => {
        if (settled) {
          resolve()
          return
        }
        const timer = setTimeout(resolve, ms)
        wake = () => {
          clearTimeout(timer)
          resolve()
        }
      })
    for (;;) {
      await nap(
        Math.max(
          0,
          heard === null ? LISTEN_EVERY : Math.min(LISTEN_EVERY, heard + grace - Date.now()),
        ),
      )
      if (settled || over()) return false
      if (heard === null) {
        const now = Date.now()
        try {
          if (await this.#principalHeard()) heard = now
        } catch (e) {
          // an inbox that can't be read detaches nothing
          if (!warned) warn('tools: reading the inbox failed; the call runs to its end', e)
          warned = true
        }
      }
      if (heard !== null && Date.now() - heard >= grace) {
        if (over()) return false
        race.detached = true
        return true
      }
    }
  }

  /**
   * Put the note telling of a detached call's end in the inbox, before
   * its row finishes; whether it went in. One that didn't is put by the
   * call table's next reconcile, from the row. A call an unsay took
   * back is never told of.
   */
  async #tellEnd(
    table: CallTable,
    live: LiveCall,
    tool: string,
    command: string,
    elapsed: number,
    out: ToolOutput | null,
    error: unknown,
  ): Promise<boolean> {
    const inbox = this.inbox
    if (inbox === null) return false
    const id = noteId(live.id, table.owner)
    try {
      if (await unsaid(table, live.id)) return false
      await inbox.put(endText(live, tool, command, elapsed, out, error, this.#wsps), {
        id,
        kind: 'mechanism',
        label: CALLS_LABEL,
        call: live.id,
        images: imagesOf(out),
        ifAbsent: true,
      })
      // An unsay that reached the call while the note went in may have
      // looked for it before it was there: take it back here.
      if (await unsaid(table, live.id)) {
        await inbox.withdraw(id)
        return false
      }
    } catch (e) {
      warn(`tools: noting detached call ${live.id}'s end failed`, e)
      return false
    }
    return true
  }

  /** Why a `sessions` ask should stop waiting now, or null while it
   *  should wait on: asked on every look of one wait, its clock started
   *  as the wait does. `signal` is the call's: its turn was stopped. */
  #waitStop(signal: AbortSignal | undefined): () => Promise<string | null> {
    const grace = this.detach ?? DETACH_GRACE
    const limit = this.waitLimit
    const started = Date.now()
    let heard: number | null = null
    let warned = false
    return async () => {
      const now = Date.now()
      const took = seconds(now - started)
      if (signal?.aborted === true) return `after ${took}: the run was cancelled`
      if (this.inbox !== null) {
        if (heard === null) {
          try {
            if (await this.#principalHeard()) heard = now
          } catch (e) {
            // an inbox that can't be read stops nothing
            if (!warned) warn('tools: reading the inbox failed; the wait goes on', e)
            warned = true
          }
        }
        if (heard !== null && now - heard >= grace)
          return `after ${took}, as a note for you came in`
      }
      if (limit !== null && now - started >= limit) {
        return `after ${took}, the longest a wait lasts here`
      }
      return null
    }
  }

  /** What `terminal` and `run_ts` descriptions add when their calls can
   *  come back still running: on scratch sessions, with `detach` on. */
  get #forkedDetachNote(): string {
    if (this.detach === null || this.calls !== 'fork' || unforkable(this.ws) !== null) return ''
    return detachNote({ wsps: this.#wsps, wakes: this.wakes })
  }

  #world(opts: ToolOptions): Tool[] {
    const ws = this.ws
    const toolset = this
    const runTs = opts.runTs ?? false
    // The peer commands act for the home session wherever a call runs.
    const peers = (signal?: AbortSignal): ToolOptions['terminalCommands'] => {
      const granted: Record<string, CommandFactory> = {}
      if (this.#peers.directory || this.#peers.send)
        granted['ws-sessions'] = sessionsCommand(null, signal ? { signal } : {}, this.#peers)
      const { services, environment } = opts
      if (services)
        granted['ws-service'] = serviceCommand(ws, services, {
          ...(signal && { signal }),
          testable: environment !== undefined,
        })
      if (environment)
        granted['ws-env'] = environmentCommand(ws, environment, {
          runTs,
          services: services !== undefined,
          // Not a note, a delegate or a run of its own: those are live.
          commands: (run, stop): Record<string, CommandFactory> =>
            services ? { 'ws-service': serviceCommand(ws, services, { signal: stop, run }) } : {},
          hostObjects: (run): NonNullable<Profile['hostObjects']> =>
            services ? { services: servicesHost(ws, services, { run }) } : {},
          ...(signal && { signal }),
        })
      return Object.keys(granted).length > 0
        ? { ...opts.terminalCommands, ...granted }
        : opts.terminalCommands
    }
    const hostObjects = opts.services && {
      services: servicesHost(ws, opts.services, { testable: opts.environment !== undefined }),
    }
    // Snapshot the names once. No subsequent change to the options
    // can shadow services or inject new authority into this toolset.
    const scoped = { ...opts.runTsHosts }
    const names = Object.keys(scoped).sort()
    const grant = opts.runTsHostSignal
    if (names.length) {
      checkProfile({ hostObjects: scoped })
      const profile = ws.settings.profile
      for (const name of names) {
        if (
          ['services', 'ui', '__ui', '__import', '__proto__'].includes(name) ||
          Object.hasOwn(profile.hostObjects ?? {}, name) ||
          Object.hasOwn(profile.values ?? {}, name)
        ) {
          throw new TypeError(`runTsHosts: ${name} is already reserved or in use`)
        }
      }
    }
    const local = (signal?: AbortSignal) =>
      this.#delegate ? { ...peers(signal), 'ws-sessions': this.#delegate(signal) } : peers(signal)
    const tools: Tool[] = [
      {
        name: 'terminal',
        // read at each request: it names the secrets there are now
        get description() {
          return (
            terminalDescription(ws, opts.terminalPrimer, runTs, local()) + toolset.#forkedDetachNote
          )
        },
        parameters: object({ command: { type: 'string' }, cwd: { type: 'string' } }, ['command']),
        call: guarded('terminal', async (args, call) => {
          const command = str(args, 'command')
          const cwd = optStr(args, 'cwd')
          const holds = this.#forks('terminal', command)
          return this.#record(
            'terminal',
            command,
            holds,
            async (recorded, on) => {
              // Only the home workspace may start a delegate. A scratch
              // call can detach and outlive the turn that authorized it.
              const commands = on === ws ? local(call.signal) : peers(recorded.signal)
              const result = await on.terminal(command, {
                ...(commands && { commands }),
                ...(hostObjects && { hostObjects }),
                runTs,
                ...mark(recorded),
                ...(cwd !== undefined && { cwd }),
              })
              return text(
                renderTerminal(result) + cwdNote(result.cwd, cwd, ws.root),
                result.exitCode !== 0,
              )
            },
            holds === 'fork' ? { turn: call.signal } : null,
          )
        }),
      },
      {
        name: 'file_write',
        description: FILE_WRITE_DESCRIPTION,
        parameters: object({ path: { type: 'string' }, content: { type: 'string' } }, [
          'path',
          'content',
        ]),
        call: guarded('file_write', async (args) => {
          const path = str(args, 'path')
          try {
            const out = await ws.files.write(path, str(args, 'content'))
            return { ...text(`wrote ${out.path} (${out.size} bytes)`), written: out.path }
          } catch (e) {
            if (e instanceof FsError)
              return text(`write failed: ${path}: ${describeFsError(e)}`, true)
            throw e
          }
        }),
      },
      {
        name: 'file_edit',
        description: FILE_EDIT_DESCRIPTION,
        parameters: object(
          {
            path: { type: 'string' },
            old_string: { type: 'string' },
            new_string: { type: 'string' },
            replace_all: { type: 'boolean' },
          },
          ['path', 'old_string', 'new_string'],
        ),
        call: guarded('file_edit', async (args) => {
          const path = str(args, 'path')
          try {
            const out = await ws.files.edit(
              path,
              str(args, 'old_string'),
              str(args, 'new_string'),
              {
                replaceAll: bool(args, 'replace_all'),
              },
            )
            if (out.mode === 'already_applied')
              return text(`no-op: replacement already present in ${path}`)
            const how = out.mode === 'exact' ? '' : ` (matched via ${out.mode})`
            return text(`replaced ${out.count} occurrence(s) in ${path}${how}`)
          } catch (e) {
            if (e instanceof EditError || e instanceof FsError) {
              return text(
                `edit failed: ${e instanceof FsError ? describeFsError(e) : e.message}`,
                true,
              )
            }
            throw e
          }
        }),
      },
    ]

    if (opts.vision !== false) {
      tools.push({
        name: 'view_image',
        description: VIEW_IMAGE_DESCRIPTION,
        parameters: object({ path: { type: 'string' } }, ['path']),
        call: guarded('view_image', async (args) => {
          const path = str(args, 'path')
          const ext = path.slice(path.lastIndexOf('.') + 1).toLowerCase()
          const format = path.includes('.') ? IMAGE_FORMATS[ext] : undefined
          if (format === undefined) {
            return text(
              `view_image failed: not a viewable image: ${path} (supported: .gif, .jpeg, .jpg, .png, .webp)`,
              true,
            )
          }
          let bytes: Uint8Array
          try {
            bytes = await ws.files.read(path)
          } catch (e) {
            return text(`view_image failed: cannot read ${path}: ${describeFsError(e)}`, true)
          }
          if (bytes.byteLength > MAX_VIEW_IMAGE_BYTES) {
            return text(
              `view_image failed: ${path} is ${bytes.byteLength} bytes (cap ${MAX_VIEW_IMAGE_BYTES}); downscale or re-save it smaller`,
              true,
            )
          }
          return {
            text: `${path} (${format}, ${bytes.byteLength} bytes)`,
            images: [{ data: toBase64(bytes), format, source: path }],
            isError: false,
          }
        }),
      })
    }

    tools.push({
      name: 'run_ts',
      get description() {
        return (
          codeDescription(ws, opts.codePrimer, [
            ...(opts.services ? [SERVICES_NOTE] : []),
            ...(names.length && !grant?.aborted
              ? [
                  `- extra host objects for this run_ts tool only (await their methods): ${names.join(', ')}`,
                ]
              : []),
          ]) + toolset.#forkedDetachNote
        )
      },
      parameters: object({ code: { type: 'string' }, cwd: { type: 'string' } }, ['code']),
      call: guarded('run_ts', async (args, call) => {
        const code = str(args, 'code')
        const cwd = optStr(args, 'cwd')
        const holds = this.#forks('run_ts', code)
        const untilReturn = names.length ? new AbortController() : null
        try {
          return await this.#record(
            'run_ts',
            code,
            holds,
            async (recorded, on) => {
              let hosts: Profile['hostObjects'] = hostObjects
              if (untilReturn) {
                const signals = [untilReturn.signal]
                if (grant) signals.push(grant)
                if (call.signal) signals.push(call.signal)
                if (recorded.signal) signals.push(recorded.signal)
                const signal = AbortSignal.any(signals)
                hosts = {
                  ...hostObjects,
                  ...Object.fromEntries(
                    Object.entries(scoped).map(([name, host]) => [name, grantedHost(host, signal)]),
                  ),
                }
              }
              const result = await on.runCode(code, {
                ...mark(recorded),
                ...(hosts && { hostObjects: hosts }),
                ...(cwd !== undefined && { cwd }),
              })
              return {
                text:
                  renderCode(result, {
                    resolver: ws.settings.profile.code?.resolve !== undefined,
                  }) + cwdNote(result.cwd, cwd, ws.root),
                images: result.images,
                isError: result.error !== null,
              }
            },
            holds === 'fork' ? { turn: call.signal } : null,
          )
        } finally {
          // A detached scratch worker outlives the direct tool call.
          untilReturn?.abort()
        }
      }),
    })
    if (opts.sessions && opts.sessionsInterface === 'terminal') {
      this.bindTerminalSessions(opts.sessions, opts.runner)
    } else if (opts.sessions !== undefined) {
      tools.push(
        this.sessionsTool(opts.sessions, opts.runner !== undefined ? { runner: opts.runner } : {}),
      )
    }
    return tools
  }
}

/** Record how a call ended. The record is bookkeeping: the call ran,
 *  and a table that can't take the record is warned about, not raised.
 *  `detached` for a call whose agent got a stand-in, `noted` once a note
 *  told it of the end. */
async function finish(
  live: LiveCall,
  state: 'done' | 'held' | 'killed' | 'failed',
  opts: {
    output: string
    error: boolean
    commit?: string | null
    held?: string | null
    detached?: boolean
    noted?: boolean
  },
): Promise<void> {
  try {
    await live.finish(state, opts)
  } catch (e) {
    warn(`tools: recording call ${live.id}'s end failed`, e)
  }
}

/** A line for a call that ended in another directory than it started
 *  in: the next call won't start there. */
export function cwdNote(ended: string | null, cwd: string | undefined, root: string): string {
  if (ended === null) return ''
  if (ended === normalize(resolve(cwd ?? root, root))) return ''
  return `\n[cwd isn't kept between calls: the next one starts at ${root} unless it passes \`cwd\`]`
}

/** The workspace's mark for a recorded call: its row, and its kill. */
function mark(recorded: Recorded): CallMark {
  return {
    ...(recorded.call !== undefined && { call: recorded.call }),
    ...(recorded.signal !== undefined && { signal: recorded.signal }),
  }
}

/** What a killed call that threw reads: what it threw, unless that was
 *  its kill's own abort, then the stopped line. */
function thrownOnKill(live: LiveCall, e: unknown, dropped = false): ToolOutput {
  const line = stoppedLine(live.id, dropped)
  return text(e === live.signal.reason ? line : `${describe(e)}\n${line}`, true)
}

/** A killed call's result, saying it was stopped. */
function stopped(out: ToolOutput, id: string, dropped = false): ToolOutput {
  return { ...out, text: `${out.text}\n${stoppedLine(id, dropped)}`, isError: true }
}

/** A forked call's result, saying so when its change did not land. */
function withLanding(out: ToolOutput, landing: Landing): ToolOutput {
  const line = heldLine(landing)
  return line === '' ? out : { ...out, text: `${out.text}\n${line}`, isError: true }
}

/** The session's shared inbox, or null for a workspace that has none
 *  (a frozen view). */
function sessionInbox(ws: Workspace): Inbox | null {
  try {
    return ws.inbox()
  } catch (e) {
    if (e instanceof ReadOnlyError) return null
    throw e
  }
}

/** `detach`, given, as the grace window in milliseconds, or null for
 *  calls that never detach. */
function graceOf(detach: boolean | number): number | null {
  if (detach === false) return null
  if (detach === true) return DETACH_GRACE
  if (typeof detach === 'number' && Number.isFinite(detach) && detach >= 0) return detach
  throw new RangeError(`detach must be a boolean or a number of milliseconds >= 0: ${detach}`)
}

/** Whether an unsay took back call `id` (`Call.quiet`): the agent
 *  never hears of it. */
async function unsaid(table: CallTable, id: string): Promise<boolean> {
  try {
    return (await table.get(id)).quiet
  } catch (e) {
    if (e instanceof UnknownCallError) return false
    throw e
  }
}

/** Milliseconds as a stand-in and a note say them: 1.5 s, 42 s. */
function seconds(ms: number): string {
  const s = ms / 1000
  return s < 10 ? `${s.toFixed(1)} s` : `${Math.round(s)} s`
}

/** What the agent reads for a call that was detached. */
function standIn(
  id: string,
  tool: string,
  command: string,
  elapsed: number,
  wsps: boolean,
  wakes: boolean,
): string {
  let line = `[call ${id} (${tool}: ${summarize(command)}) is still running after ${seconds(elapsed)}. It goes on in the background, and its result arrives as a note when it ends: don't assume how it turns out.`
  if (wakes) line += ` ${WAKE_HINT}`
  if (wsps) line += ` \`ws-ps kill ${id}\` stops it, and then nothing it changed is applied.`
  return `${line}]`
}

/** The note telling the agent how a detached call ended. */
function endText(
  live: LiveCall,
  tool: string,
  command: string,
  elapsed: number,
  out: ToolOutput | null,
  error: unknown,
  wsps: boolean,
): string {
  const what = `Call ${live.id} (${tool}: ${summarize(command)})`
  const took = seconds(elapsed)
  if (out === null) return `${what} failed after ${took} and returned no result: ${describe(error)}`
  let head: string
  if (live.killed) head = `${what} was stopped after ${took}.`
  else if (out.isError) head = `${what} ended with an error after ${took}.`
  else head = `${what} finished after ${took}.`
  let body = out.text
  if (body.length > END_INLINE) {
    const rest = wsps
      ? `\`ws-ps out ${live.id}\` prints all of it`
      : `cut at ${END_INLINE} characters`
    body = `${body.slice(0, END_INLINE)}\n… [${rest}]`
  }
  return `${head} Its result:\n${body}`
}

/** The images a detached call returned, for the note telling of its
 *  end, labelled as its text names them. */
function imagesOf(out: ToolOutput | null): NoteImage[] {
  if (out === null) return []
  return out.images.map((image) => ({
    png: fromBase64(image.data),
    label: image.label ?? image.source ?? '',
    format: image.format,
  }))
}

function fromBase64(data: string): Uint8Array {
  const binary = atob(data)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return bytes
}

/** An error as a line of text. */
function describe(e: unknown): string {
  return e instanceof Error ? `${e.name}: ${e.message}` : String(e)
}

/** An MCP `CallToolResult` content block. */
export type McpContent =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'image'; readonly data: string; readonly mimeType: string }
  | { readonly type: 'resource_link'; readonly uri: string; readonly name: string }

/**
 * A tool output as an MCP `CallToolResult`: the text, then each image,
 * then a `workspace://` link to what `file_write` wrote. `isError` is
 * the output's, so a client sees a failure the agent can act on as
 * one.
 */
export function toMcpResult(out: ToolOutput): { content: McpContent[]; isError: boolean } {
  const content: McpContent[] = [{ type: 'text', text: out.text }]
  for (const image of out.images) {
    content.push({ type: 'image', data: image.data, mimeType: `image/${image.format}` })
  }
  if (out.written !== undefined) {
    const path = out.written.replace(/^\/+/, '')
    content.push({
      type: 'resource_link',
      uri: `workspace://${path}`,
      name: path.slice(path.lastIndexOf('/') + 1),
    })
  }
  return { content, isError: out.isError }
}

function toBase64(bytes: Uint8Array): string {
  let binary = ''
  for (let i = 0; i < bytes.length; i += 8192) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 8192))
  }
  return btoa(binary)
}
