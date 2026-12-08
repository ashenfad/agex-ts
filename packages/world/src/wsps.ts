/**
 * `ws-ps`: the calls a session's tools run, from its own terminal.
 *
 * One command with subcommands, over the workspace's call table (the
 * one attached with `ws.attachCalls`, read as the command runs):
 *
 *     ws-ps [-a | -n N]          list the calls: the last 20, -n N, or -a all kept
 *     ws-ps kill ID...           stop running calls
 *     ws-ps out ID               the result the agent read for a call
 *
 * A profile offers it as one of its commands (`{'ws-ps': wsPs}`).
 */

import type { CommandHandler } from '@agex-ts/termish'
import { renderAnswer } from './answers'
import { type Call, type CallTable, decodeAnswer } from './calltable'
import { UnknownCallError } from './errors'
import { type CommandFactory, commandFactory } from './profile'
import type { Workspace } from './workspace'

/** The exit status of a command used wrongly. */
const USAGE = 2

/** How many calls a bare `ws-ps` lists. */
export const WSPS_LIMIT = 20

const HELP = `usage: ws-ps [-a | -n N]            list this session's calls (the last 20)
       ws-ps kill ID...             stop running calls
       ws-ps out ID                 the result read for a call

Calls are the terminal and run_ts calls this session's tools ran, the
long calls of the embedder's tools (a browser test, say), and the runs
of its delegates (sessions): t1, t2 and on. A killed delegate's run
stops, and a note says so. A call that runs in another tab and has not
renewed its lease shows how long it has gone without a beat.`

class Usage extends Error {}

/** The `ws-ps` command, for a profile's `commands` (`{'ws-ps': wsPs}`). */
export const wsPs: CommandFactory = commandFactory(({ ws }) => makeWsPs(ws), {
  description:
    "this session's tool calls and delegate runs: ws-ps lists them, ws-ps out ID prints one's result, ws-ps kill ID stops it",
})

function makeWsPs(ws: Workspace): CommandHandler {
  return async (ctx) => {
    const args = [...ctx.args]
    if (args[0] === '-h' || args[0] === '--help' || args[0] === 'help') {
      ctx.stdout.write(`${HELP}\n`)
      return
    }
    const table = ws.calls
    if (table === null) {
      return { exitCode: 1, stderr: 'no calls are recorded for this session\n' }
    }
    try {
      let out: [string, number]
      if (args.length === 0 || (args[0] as string).startsWith('-') || args[0] === 'list') {
        out = await list(table, args[0] === 'list' ? args.slice(1) : args)
      } else if (args[0] === 'kill') {
        out = await kill(table, args.slice(1), ws.callId)
      } else if (args[0] === 'out') {
        out = await output(table, args.slice(1))
      } else {
        throw new Usage(`unknown subcommand '${args[0]}'`)
      }
      ctx.stdout.write(out[0])
      return out[1] === 0 ? undefined : { exitCode: out[1], stderr: '' }
    } catch (e) {
      if (e instanceof Usage) {
        return { exitCode: USAGE, stderr: `${e.message}\n${HELP.split('\n')[0]}\n` }
      }
      if (e instanceof UnknownCallError) return { exitCode: 1, stderr: `${e.message}\n` }
      throw e
    }
  }
}

async function list(table: CallTable, args: string[]): Promise<[string, number]> {
  let limit: number | null = WSPS_LIMIT
  while (args.length > 0) {
    const flag = args.shift() as string
    if (flag === '-a' || flag === '--all') limit = null
    else if (flag === '-n') {
      const n = args.shift()
      if (n === undefined || !/^\d+$/.test(n))
        throw new Usage('-n needs a number that is not negative')
      limit = Number(n)
    } else throw new Usage(`unknown option '${flag}'`)
  }
  // A quiet row was cut along with the turn that made it: as far as the
  // agent knows, that call never happened.
  const calls = (await table.calls()).filter((c) => !c.quiet).sort(byId)
  const shown = limit === null ? calls : limit === 0 ? [] : calls.slice(-limit)
  if (shown.length === 0) return ['no calls\n', 0]
  const now = Date.now()
  const rows: string[][] = [['ID', 'STATE', 'TIME', 'TOOL', 'COMMAND']]
  for (const call of shown) {
    let state = stateOf(call)
    // A read changes nothing: the next reconcile marks it lost.
    if (table.lapsed(call, now)) state += `, no beat for ${seconds(now - call.beat)}`
    rows.push([call.id, state, seconds(elapsed(call, now)), call.tool, call.summary])
  }
  const widths = [0, 1, 2, 3].map((i) => Math.max(...rows.map((r) => (r[i] as string).length)))
  const lines = rows.map(
    (r) =>
      `${[0, 1, 2, 3].map((i) => (r[i] as string).padEnd(widths[i] as number)).join('  ')}  ${r[4]}`,
  )
  const hidden = calls.length - shown.length
  if (hidden > 0) lines.push(`(${hidden} earlier; ws-ps -a lists them)`)
  return [`${lines.join('\n')}\n`, 0]
}

async function kill(table: CallTable, ids: string[], me: string | null): Promise<[string, number]> {
  if (ids.length === 0) throw new Usage('kill needs a call id')
  const lines: string[] = []
  let code = 0
  for (const id of ids) {
    if (id === me) {
      lines.push(`${id}: that is this call, which runs ws-ps`)
      code = 1
      continue
    }
    let call: Call
    try {
      call = await table.get(id)
    } catch (e) {
      if (!(e instanceof UnknownCallError)) throw e
      lines.push(e.message)
      code = 1
      continue
    }
    if (call.state !== 'running') {
      lines.push(`${id}: already ended (${call.state})`)
      code = 1
    } else if (await table.kill(id)) {
      lines.push(
        call.child !== null
          ? `${id}: stopping ${call.child}'s run; its answer will be discarded, and its branch is left as it is`
          : `${id}: stopping; what it changed will not be applied`,
      )
    } else {
      const now = await table.get(id)
      // the kill reconciled first, and found its tab gone
      lines.push(
        now.state !== 'running'
          ? `${id}: already ended (${now.state})`
          : `${id}: too late, it has begun to land`,
      )
      code = 1
    }
  }
  return [`${lines.join('\n')}\n`, code]
}

async function output(table: CallTable, args: string[]): Promise<[string, number]> {
  if (args.length !== 1) throw new Usage('out takes one call id')
  const call = await table.get(args[0] as string)
  if (call.state === 'running') {
    return [`${call.id}: still running; its result is kept once it ends\n`, 1]
  }
  let text = await table.output(call.id)
  if (text === null) return [`${call.id}: no result was kept (${call.state})\n`, 1]
  if (call.child !== null) text = renderAnswer(decodeAnswer(text))
  return [text.endsWith('\n') ? text : `${text}\n`, 0]
}

/** Calls in the order they started: t2 before t10. */
function byId(a: Call, b: Call): number {
  return Number(a.id.slice(1)) - Number(b.id.slice(1)) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
}

function stateOf(call: Call): string {
  if (call.state === 'running' && call.landing) return 'landing'
  if (call.state === 'running' && call.killRequested) return 'stopping'
  if (call.state === 'done' && call.error) return 'error'
  return call.state
}

function elapsed(call: Call, now: number): number {
  return Math.max(0, (call.finished ?? now) - call.started)
}

/** Milliseconds as a short duration: 1.5s, 42s, 3m07s, 2h05m. */
function seconds(ms: number): string {
  const s = ms / 1000
  if (s < 10) return `${s.toFixed(1)}s`
  if (s < 60) return `${Math.round(s)}s`
  const m = Math.floor(s / 60)
  const sec = Math.floor(s % 60)
  if (m < 60) return `${m}m${String(sec).padStart(2, '0')}s`
  return `${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}m`
}
