/**
 * A toolset's long calls are rows in the workspace's call table: what
 * each row records, what a kill stops, and `ws-ps` over them.
 */

import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import type { CommandContext } from '@agex-ts/termish'
import { beforeAll, describe, expect, it } from 'vitest'
import {
  CallTable,
  Inbox,
  NOT_RUN,
  type Profile,
  Store,
  type Tool,
  type ToolOutput,
  Toolset,
  type Workspace,
  hostFactory,
  stoppedLine,
  typedHost,
  withCall,
  wsPs,
} from '../src/index'
import { newKV } from './backends'

const WORKER = new URL('../dist/worker.node.js', import.meta.url)

beforeAll(() => {
  if (!existsSync(fileURLToPath(WORKER))) {
    throw new Error('build @agex-ts/world first: run_ts runs its built Node worker')
  }
})

/** A promise and what settles it. */
function later<T = void>(): { promise: Promise<T>; settle: (value: T) => void } {
  let settle!: (value: T) => void
  const promise = new Promise<T>((resolve) => {
    settle = resolve
  })
  return { promise, settle }
}

/** `wait` blocks until `gate` settles, telling `started` once it runs. */
function gated(): {
  profile: Profile
  started: Promise<void>
  release: () => void
} {
  const gate = later()
  const started = later()
  return {
    profile: {
      commands: {
        'ws-ps': wsPs,
        wait: async (ctx: CommandContext) => {
          ctx.stdout.write('waiting\n')
          started.settle()
          await gate.promise
        },
      },
    },
    started: started.promise,
    release: () => gate.settle(),
  }
}

async function open(
  profile: Profile = { commands: { 'ws-ps': wsPs } },
  opts: { table?: boolean } = {},
): Promise<{ ws: Workspace; table: CallTable }> {
  const store = await Store.open(await newKV())
  const ws = await store.open('s', {
    profile: { ...profile, code: { worker: { target: 'node', url: WORKER }, ...profile.code } },
  })
  const table = new CallTable({ inbox: new Inbox() })
  if (opts.table !== false) ws.attachCalls(table)
  return { ws, table }
}

function tool(ws: Workspace, name: string, extra: readonly Tool[] = []): Tool {
  const found = new Toolset(ws, { extra }).tools.find((t) => t.name === name)
  if (found === undefined) throw new Error(`no tool ${name}`)
  return found
}

/** An embedder's tool that runs until its signal is aborted, or until
 *  `done` settles. */
function longTool(done: Promise<void>, started: () => void): Tool {
  return {
    name: 'probe',
    description: 'waits',
    parameters: { type: 'object', properties: { target: { type: 'string' } } },
    summary: (args) => `probe ${String(args.target)}`,
    async call(_args, opts = {}): Promise<ToolOutput> {
      started()
      const aborted = new Promise<string>((resolve) => {
        if (opts.signal?.aborted) resolve('aborted')
        opts.signal?.addEventListener('abort', () => resolve('aborted'), { once: true })
      })
      const how = await Promise.race([aborted, done.then(() => 'finished')])
      return { text: how, images: [], isError: false }
    },
  }
}

describe('a long call', () => {
  it('is a row: its tool, its command, how it ended and what the agent read', async () => {
    const { ws, table } = await open()
    const out = await tool(ws, 'terminal').call({ command: 'echo hi' })
    const code = await tool(ws, 'run_ts').call({ code: 'console.log(1 + 1)' })
    const calls = await table.calls()
    expect(calls.map((c) => [c.id, c.tool, c.summary, c.state, c.error])).toEqual([
      ['t1', 'terminal', 'echo hi', 'done', false],
      ['t2', 'run_ts', 'console.log(1 + 1)', 'done', false],
    ])
    expect(await table.output('t1')).toBe(out.text)
    expect(await table.output('t2')).toBe(code.text)
    await ws.close()
  })

  it('is recorded under the turn it belongs to', async () => {
    const { ws, table } = await open()
    const turn = await ws.turn('r1')
    await tool(ws, 'terminal').call({ command: 'echo hi' })
    await turn.end('completed')
    const [call] = await table.calls()
    expect([call?.scope, call?.run]).toEqual([turn.scope, 'r1'])
    await ws.close()
  })

  it('a failed one is a row that says so', async () => {
    const { ws, table } = await open()
    const out = await tool(ws, 'terminal').call({ command: 'false' })
    expect(out.isError).toBe(true)
    const [call] = await table.calls()
    expect([call?.state, call?.error]).toEqual(['done', true])
    await ws.close()
  })

  it('without a table attached runs as before, recorded nowhere', async () => {
    const { ws, table } = await open(undefined, { table: false })
    const out = await tool(ws, 'terminal').call({ command: 'echo hi' })
    expect(out.text).toContain('hi')
    expect(await table.calls()).toEqual([])
    await ws.close()
  })

  it('whose turn was stopped before it started runs nothing', async () => {
    const { ws, table } = await open()
    const turn = await ws.turn('r1')
    await table.cancel({ scopes: [turn.scope] })
    const out = await tool(ws, 'terminal').call({ command: 'echo hi > f.txt' })
    expect(out).toEqual({ text: NOT_RUN, images: [], isError: true })
    expect(await ws.files.exists('f.txt')).toBe(false)
    await turn.end('cancelled')
    await ws.close()
  })
})

describe('a kill', () => {
  it('stops a terminal call where it runs, and its result says so', async () => {
    const { profile, started, release } = gated()
    const { ws, table } = await open(profile)
    const running = tool(ws, 'terminal').call({ command: 'wait; echo after' })
    await started
    expect(await table.kill('t1')).toBe(true)
    release()
    const out = await running
    expect(out.isError).toBe(true)
    expect(out.text).not.toContain('after')
    expect(out.text.endsWith(stoppedLine('t1'))).toBe(true)
    const [call] = await table.calls()
    expect(call?.state).toBe('killed')
    expect(await table.output('t1')).toBe(out.text)
    await ws.close()
  })

  it('stops a run_ts call where it runs', async () => {
    const started = later()
    const { ws, table } = await open({ hostObjects: { gate: { started: () => started.settle() } } })
    const running = tool(ws, 'run_ts').call({
      code: 'await gate.started(); await new Promise((r) => setTimeout(r, 30000))',
    })
    await started.promise
    expect(await table.kill('t1')).toBe(true)
    const out = await running
    expect(out.isError).toBe(true)
    expect(out.text.endsWith(stoppedLine('t1'))).toBe(true)
    expect((await table.get('t1')).state).toBe('killed')
    await ws.close()
  })

  it('of a call that has ended comes too late, and leaves the next call alone', async () => {
    const { profile, started, release } = gated()
    const { ws, table } = await open(profile)
    await tool(ws, 'terminal').call({ command: 'echo first' })
    const running = tool(ws, 'terminal').call({ command: 'wait; echo after' })
    await started
    // t1 ended: its kill stops nothing, t2 above all
    expect(await table.kill('t1')).toBe(false)
    expect(ws.interrupt({ call: 't1' })).toBe(false)
    release()
    const out = await running
    expect(out.isError).toBe(false)
    expect(out.text).toContain('after')
    await ws.close()
  })

  it('aborts the signal of an embedder tool that gives a summary', async () => {
    const { ws, table } = await open()
    const done = later()
    const started = later()
    const probe = tool(ws, 'probe', [longTool(done.promise, () => started.settle())])
    const running = probe.call({ target: '#go' })
    await started.promise
    const [call] = await table.calls()
    expect([call?.tool, call?.summary, call?.state]).toEqual(['probe', 'probe #go', 'running'])
    expect(await table.kill('t1')).toBe(true)
    const out = await running
    expect(out.text).toBe(`aborted\n${stoppedLine('t1')}`)
    expect(out.isError).toBe(true)
    expect((await table.get('t1')).state).toBe('killed')
    await ws.close()
  })

  it('stops a call killed while it waits its turn, before it runs', async () => {
    const { profile, started, release } = gated()
    const { ws, table } = await open(profile)
    const first = tool(ws, 'terminal').call({ command: 'wait' })
    await started
    const queued = tool(ws, 'terminal').call({ command: 'echo changed > f.txt' })
    // its row is started before it queues behind t1
    while ((await table.calls()).length < 2) await new Promise((r) => setTimeout(r, 2))
    expect(await table.kill('t2')).toBe(true)
    release()
    await first
    expect(await queued).toMatchObject({ text: stoppedLine('t2'), isError: true })
    expect(await ws.files.exists('/workspace/f.txt')).toBe(false)
    expect((await table.get('t2')).state).toBe('killed')
    await ws.close()
  })

  it('reads as killed when an embedder tool throws once killed', async () => {
    const { ws, table } = await open()
    const thrown = [(signal: AbortSignal) => signal.reason, () => new Error('fetch failed')]
    for (const [i, error] of thrown.entries()) {
      const started = later()
      const rejecting: Tool = {
        name: 'probe',
        description: 'waits',
        parameters: { type: 'object' },
        summary: () => 'probe',
        call: (_args, opts = {}) =>
          new Promise((_resolve, reject) => {
            started.settle()
            const signal = opts.signal as AbortSignal
            signal.addEventListener('abort', () => reject(error(signal)), { once: true })
          }),
      }
      const running = tool(ws, 'probe', [rejecting]).call({})
      await started.promise
      const id = `t${i + 1}`
      await table.kill(id)
      const line = stoppedLine(id)
      expect(await running).toMatchObject({
        text: i === 0 ? line : `Error: fetch failed\n${line}`,
        isError: true,
      })
      expect((await table.get(id)).state).toBe('killed')
    }
    await ws.close()
  })

  it('leaves an embedder tool without a summary unrecorded', async () => {
    const { ws, table } = await open()
    const plain: Tool = {
      name: 'plain',
      description: 'quick',
      parameters: { type: 'object' },
      call: async () => ({ text: 'ok', images: [], isError: false }),
    }
    expect((await tool(ws, 'plain', [plain]).call({})).text).toBe('ok')
    expect(await table.calls()).toEqual([])
    await ws.close()
  })
})

describe('ws-ps', () => {
  it('lists the calls, oldest first, with how each ended', async () => {
    const { ws } = await open()
    await tool(ws, 'terminal').call({ command: 'echo hi' })
    await tool(ws, 'terminal').call({ command: 'false' })
    const out = await ws.terminal('ws-ps')
    const lines = out.stdout.trimEnd().split('\n')
    expect(lines[0]).toMatch(/^ID\s+STATE\s+TIME\s+TOOL\s+COMMAND$/)
    expect(lines[1]).toMatch(/^t1\s+done\s+\S+\s+terminal\s+echo hi$/)
    expect(lines[2]).toMatch(/^t2\s+error\s+\S+\s+terminal\s+false$/)
    expect(lines).toHaveLength(3)
    // run as a recorded call, ws-ps lists itself, running
    const self = await tool(ws, 'terminal').call({ command: 'ws-ps' })
    expect(self.text).toMatch(/^t3\s+running\s+\S+\s+terminal\s+ws-ps$/m)
    await ws.close()
  })

  it('prints a call’s result with out, and refuses one still running', async () => {
    const { ws } = await open()
    const first = await tool(ws, 'terminal').call({ command: 'echo hello' })
    const out = await ws.terminal('ws-ps out t1')
    expect(out.stdout).toBe(first.text.endsWith('\n') ? first.text : `${first.text}\n`)
    const self = await tool(ws, 'terminal').call({ command: 'ws-ps out t2' })
    expect(self.text).toContain('t2: still running')
    expect(self.isError).toBe(true)
    await ws.close()
  })

  it('kills a running call, and refuses its own, an ended one and an unknown one', async () => {
    const { ws, table } = await open()
    const done = later()
    const started = later()
    const probe = tool(ws, 'probe', [longTool(done.promise, () => started.settle())])
    const running = probe.call({ target: '#go' })
    await started.promise
    const killed = await tool(ws, 'terminal').call({ command: 'ws-ps kill t1' })
    expect(killed.text).toContain('t1: stopping; what it changed will not be applied')
    expect((await running).text).toContain(stoppedLine('t1'))
    const self = await tool(ws, 'terminal').call({ command: 'ws-ps kill t3' })
    expect(self.text).toContain('t3: that is this call, which runs ws-ps')
    expect(self.isError).toBe(true)
    const ended = await tool(ws, 'terminal').call({ command: 'ws-ps kill t1' })
    expect(ended.text).toContain('t1: already ended (killed)')
    const unknown = await tool(ws, 'terminal').call({ command: 'ws-ps kill t99' })
    expect(unknown.isError).toBe(true)
    expect(unknown.text).toContain('t99')
    expect((await table.get('t1')).state).toBe('killed')
    await ws.close()
  })

  it('keeps to the last calls unless told, and hides quiet ones', async () => {
    const { ws, table } = await open()
    const turn = await ws.turn('r1')
    for (let i = 0; i < 3; i += 1) await tool(ws, 'terminal').call({ command: `echo ${i}` })
    await turn.end('completed')
    await table.unsay(['r1'])
    for (let i = 3; i < 6; i += 1) await tool(ws, 'terminal').call({ command: `echo ${i}` })
    const last = await ws.terminal('ws-ps -n 2')
    const lines = last.stdout.trimEnd().split('\n')
    expect(lines.slice(1, 3).map((l) => l.split(/\s+/)[0])).toEqual(['t5', 't6'])
    expect(lines.at(-1)).toBe('(1 earlier; ws-ps -a lists them)')
    const all = await ws.terminal('ws-ps -a')
    // r1's three calls were unsaid
    expect(all.stdout).not.toMatch(/^t[123]\s/m)
    expect(all.stdout).toMatch(/^t4\s/m)
    await ws.close()
  })

  it('says so with no table, and on a wrong use', async () => {
    const bare = await open(undefined, { table: false })
    const none = await bare.ws.terminal('ws-ps')
    expect(none.exitCode).toBe(1)
    expect(none.stderr).toContain('no calls are recorded for this session')
    await bare.ws.close()
    const { ws } = await open()
    const wrong = await ws.terminal('ws-ps frob')
    expect(wrong.exitCode).toBe(2)
    expect(wrong.stderr).toContain("unknown subcommand 'frob'")
    const help = await ws.terminal('ws-ps --help')
    expect(help.stdout).toContain('usage: ws-ps')
    await ws.close()
  })
})

describe('toolset-scoped run_ts hosts', () => {
  function run(set: Toolset, code: string) {
    const direct = set.tools.find((tool) => tool.name === 'run_ts')
    if (!direct) throw new Error('missing run_ts')
    return direct.call({ code })
  }

  it.each(['fork', 'in-place'] as const)(
    'grants only direct %s calls, preserving factory and method contracts',
    async (calls) => {
      const { ws } = await open()
      const owners: string[] = []
      const source = typedHost(
        hostFactory((on) => {
          owners.push(on.session)
          return { read: () => 'granted', hidden: () => 'private' }
        }),
        { read: {} },
      )
      const owner = new Toolset(ws, { calls, runTs: true, runTsHosts: { source } })
      try {
        expect(
          await run(
            owner,
            "import {source} from 'host'; return [await source.read(), typeof source.hidden]",
          ),
        ).toMatchObject({
          isError: false,
          text: expect.stringMatching(/granted.*undefined/s),
        })
        expect(owners).toHaveLength(1)
        expect(owners[0] === ws.session).toBe(calls === 'in-place')
        expect(ws.settings.profile.hostObjects).toBeUndefined()
        expect((await run(new Toolset(ws), 'return typeof source')).text).toContain('undefined')
        expect((await ws.runCode('return typeof source')).value).toContain('undefined')

        const command = "run-ts -e 'console.log(typeof source)'"
        const terminal = owner.tools.find((tool) => tool.name === 'terminal')
        expect(await terminal?.call({ command })).toMatchObject({
          isError: false,
          text: expect.stringContaining('undefined'),
        })
        expect(await ws.terminal(command, { scheduled: true })).toMatchObject({
          exitCode: 0,
          stdout: 'undefined\n',
        })
        await ws.files.write('handler.js', 'export const GET = () => new Response(typeof source)')
        const response = await ws._respond(
          '/workspace/handler.js',
          { url: 'https://example.org/', method: 'GET', headers: {}, body: null },
          new AbortController().signal,
        )
        expect(response).toMatchObject({ status: 200, body: new TextEncoder().encode('undefined') })
        expect(owners).toHaveLength(1)
      } finally {
        await ws.close()
      }
    },
  )

  it('rejects collisions before dispatch', async () => {
    const { ws } = await open({ hostObjects: { own: {} }, values: { key: 'value' } })
    for (const name of [
      'own',
      'key',
      'services',
      'fs',
      'cache',
      'ui',
      '__import',
      '__proto__',
      'invalid-name',
    ]) {
      expect(() => new Toolset(ws, { runTsHosts: { [name]: {} } })).toThrow()
    }
    await ws.close()
  })

  it.each(['detach', 'revoke'])('blocks late answers and further reads after %s', async (mode) => {
    const { ws } = await open()
    const grant = new AbortController()
    const started = later<AbortSignal>()
    const release = later()
    let reads = 0
    const source = {
      read: withCall(async (call) => {
        if (!call) throw new Error('missing call')
        reads++
        started.settle(call.signal)
        await release.promise
        return 'private'
      }),
    }
    const owner = new Toolset(ws, {
      calls: 'fork',
      detach: 0,
      runTsHosts: { source },
      runTsHostSignal: grant.signal,
    })
    try {
      const running = run(
        owner,
        `
        for(let i=0; i<2; i++) {
          try { console.log(await source.read()) }
          catch (err) { console.log(err.message) }
        }`,
      )
      const signal = await started.promise
      if (mode === 'detach') {
        await owner.inbox?.put('one more thing')
        expect((await running).text).toContain('still running')
      } else {
        grant.abort()
      }
      expect(signal.aborted).toBe(true)
      release.settle()
      await owner.settle()
      const text =
        mode === 'detach'
          ? (await owner.inbox?.pending())?.find((n) => n.call)?.text
          : (await running).text
      expect(text).toMatch(/host access revoked.*host access revoked/s)
      expect(text).not.toContain('private')
      expect(reads).toBe(1)
      if (mode === 'revoke') {
        expect((await run(owner, 'return typeof source')).text).toContain('undefined')
      }
    } finally {
      release.settle()
      await ws.close()
    }
  })
})
