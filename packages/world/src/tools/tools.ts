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
 */

import { FsError, describeFsError } from '@agex-ts/termish'
import type { LiveCall } from '../calltable'
import { EditError } from '../editing'
import { ScopeClosedError } from '../errors'
import { warn } from '../inbox'
import { type SessionRunner, type Sessions, sessionsTool } from '../sessions'
import type { CallMark, Workspace } from '../workspace'
import {
  FILE_EDIT_DESCRIPTION,
  FILE_WRITE_DESCRIPTION,
  VIEW_IMAGE_DESCRIPTION,
  codeDescription,
  terminalDescription,
} from './descriptions'
import { renderCode, renderTerminal } from './render'

/** An image a tool gives back, base64-encoded. */
export interface ToolImage {
  readonly data: string
  readonly format: 'png' | 'jpeg' | 'gif' | 'webp'
  /** The workspace path it was read from, if it was. */
  readonly source?: string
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
}

/** What a harness hands a tool call beside its arguments. */
export interface CallOptions {
  /** Aborted when the call's turn ends: a tool that waits on something
   *  outside the workspace (a delegate, say) stops waiting. Code and
   *  commands are stopped through the workspace (`ws.interrupt()`). */
  readonly signal?: AbortSignal
}

export interface ToolOptions {
  /** Offer `view_image` (default true). */
  readonly vision?: boolean
  /** Text appended to the terminal's description. */
  readonly terminalPrimer?: string
  /** Text appended to run_ts's description. */
  readonly codePrimer?: string
  /** Offer `sessions`, delegating through this helper. No helper, no
   *  tool: an agent that can't delegate is never told about it. */
  readonly sessions?: Sessions
  /** What runs the delegates `sessions` asks for, over the helper's
   *  own (see `ActionOptions.runner`). */
  readonly runner?: SessionRunner
  /** Tools of the embedder's own, offered after the world's; one named
   *  like a world tool replaces it. One that gives a `summary` has its
   *  calls recorded as the world's long calls are. */
  readonly extra?: readonly Tool[]
}

/** What a recorded call reads when its turn was stopped before it
 *  started: it ran nothing. */
export const NOT_RUN = '[not run: this turn was stopped before the call started]'

/** The line a killed call's result ends with. */
export function stoppedLine(id: string): string {
  return `[call ${id} was stopped (ws-ps kill).]`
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
  call: (args: Readonly<Record<string, unknown>>) => Promise<ToolOutput>,
): (args: Readonly<Record<string, unknown>>) => Promise<ToolOutput> {
  return async (args) => {
    try {
      return await call(args ?? {})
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
 *  it there), or apart from it (a kill aborts its signal). */
type Holds = 'workspace' | 'nothing'

/** What a recorded call's work is handed. */
interface Recorded {
  /** Its row, for the workspace's mark (`CallMark.call`). */
  readonly call?: string
  /** Aborted by a kill of its row. */
  readonly signal?: AbortSignal
}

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
 */
export class Toolset {
  readonly ws: Workspace
  readonly #tools: Map<string, Tool>

  constructor(ws: Workspace, opts: ToolOptions = {}) {
    this.ws = ws
    this.#tools = new Map(this.#world(opts).map((t) => [t.name, t]))
    for (const tool of opts.extra ?? []) this.#tools.set(tool.name, this.#extra(tool))
  }

  /** The tools, the world's first. */
  get tools(): Tool[] {
    return [...this.#tools.values()]
  }

  /** An embedder's tool, recorded when it says how to name a call. */
  #extra(tool: Tool): Tool {
    const summary = tool.summary
    if (summary === undefined) return tool
    return {
      name: tool.name,
      get description() {
        return tool.description
      },
      parameters: tool.parameters,
      summary: (args) => summary.call(tool, args),
      call: (args, opts = {}) =>
        this.#record(tool.name, summary.call(tool, args ?? {}), 'nothing', ({ signal }) => {
          const signals = [opts.signal, signal].filter((s): s is AbortSignal => s !== undefined)
          const both = signals.length > 1 ? AbortSignal.any(signals) : signals[0]
          return tool.call(args, { ...opts, ...(both !== undefined && { signal: both }) })
        }),
    }
  }

  /**
   * Run `work` as a call of `tool` running `command`, recorded in the
   * workspace's call table when one is attached, and return its result.
   */
  async #record(
    tool: string,
    command: string,
    holds: Holds,
    work: (recorded: Recorded) => Promise<ToolOutput>,
  ): Promise<ToolOutput> {
    const table = this.ws.calls
    if (table === null) return work({})
    const turn = this.ws.turnForCall()
    let live: LiveCall
    try {
      live = await table.start(tool, command, {
        scope: turn?.scope ?? null,
        run: turn?.runId ?? null,
      })
    } catch (e) {
      if (e instanceof ScopeClosedError) return text(NOT_RUN, true)
      throw e
    }
    if (holds === 'workspace') live.bind(() => this.ws.interrupt({ call: live.id }))
    let out: ToolOutput
    try {
      out = await work({ call: live.id, signal: live.signal })
    } catch (e) {
      live.release()
      if (!live.killed) {
        await finish(live, 'failed', { output: describe(e), error: true })
        throw e
      }
      // a call that throws once killed (stopped on its signal, or killed
      // before its turn on the workspace came) was stopped, not failed
      out = thrownOnKill(live, e)
      await finish(live, 'killed', { output: out.text, error: true })
      return out
    }
    // a kill from here on comes too late to stop anything
    live.release()
    if (live.killed) out = { ...out, text: `${out.text}\n${stoppedLine(live.id)}`, isError: true }
    await finish(live, live.killed ? 'killed' : 'done', { output: out.text, error: out.isError })
    return out
  }

  #world(opts: ToolOptions): Tool[] {
    const ws = this.ws
    const tools: Tool[] = [
      {
        name: 'terminal',
        // read at each request: it names the secrets there are now
        get description() {
          return terminalDescription(ws, opts.terminalPrimer)
        },
        parameters: object({ command: { type: 'string' } }, ['command']),
        call: guarded('terminal', async (args) => {
          const command = str(args, 'command')
          return this.#record('terminal', command, 'workspace', async (recorded) => {
            const result = await ws.terminal(command, mark(recorded))
            return text(renderTerminal(result), result.exitCode !== 0)
          })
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
        return codeDescription(ws, opts.codePrimer)
      },
      parameters: object({ code: { type: 'string' } }, ['code']),
      call: guarded('run_ts', async (args) => {
        const code = str(args, 'code')
        return this.#record('run_ts', code, 'workspace', async (recorded) => {
          const result = await ws.runCode(code, mark(recorded))
          return {
            text: renderCode(result, { resolver: ws.settings.profile.code?.resolve !== undefined }),
            images: result.images,
            isError: result.error !== null,
          }
        })
      }),
    })
    if (opts.sessions !== undefined) {
      tools.push(
        sessionsTool(opts.sessions, opts.runner !== undefined ? { runner: opts.runner } : {}),
      )
    }
    return tools
  }
}

/** Record how a call ended. The record is bookkeeping: the call ran,
 *  and a table that can't take the record is warned about, not raised. */
async function finish(
  live: LiveCall,
  state: 'done' | 'killed' | 'failed',
  opts: { output: string; error: boolean },
): Promise<void> {
  try {
    await live.finish(state, opts)
  } catch (e) {
    warn(`tools: recording call ${live.id}'s end failed`, e)
  }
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
function thrownOnKill(live: LiveCall, e: unknown): ToolOutput {
  const line = stoppedLine(live.id)
  return text(e === live.signal.reason ? line : `${describe(e)}\n${line}`, true)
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
