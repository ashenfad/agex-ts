/**
 * Forked calls: a `terminal` or `run_ts` call run on a scratch session
 * at the session's head, its change landed when the call ends
 * (`calls: 'fork'`). `run_ts` runs the built Node worker (build the
 * package before testing).
 */

import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { beforeAll, describe, expect, it } from 'vitest'
import {
  CallTable,
  type Profile,
  Store,
  type Tool,
  WS_GIT_REFUSAL,
  type Workspace,
  namesWsGit,
  runForked,
  scratchName,
  unforkable,
  worldTools,
  wsGit,
} from '../src/index'
import { newKV } from './backends'

const WORKER = new URL('../dist/worker.node.js', import.meta.url)

beforeAll(() => {
  if (!existsSync(fileURLToPath(WORKER))) {
    throw new Error('build @agex-ts/world first: run_ts runs its built Node worker')
  }
})

const enc = new TextEncoder()
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

const NOTE =
  "[cwd isn't kept between calls: the next one starts at /workspace unless it passes `cwd`]"

async function open(
  opts: { profile?: Profile; autocommit?: boolean } = {},
): Promise<{ store: Store; ws: Workspace }> {
  const store = await Store.open(await newKV())
  const profile = opts.profile ?? {}
  const ws = await store.open('s', {
    profile: { ...profile, code: { worker: { target: 'node', url: WORKER }, ...profile.code } },
    ...(opts.autocommit !== undefined && { autocommit: opts.autocommit }),
  })
  return { store, ws }
}

/** The world's tools for `ws`, its calls forked. */
function forked(ws: Workspace): { terminal: Tool; run: Tool } {
  const list = worldTools(ws, { calls: 'fork' })
  const find = (name: string): Tool => {
    const found = list.find((t) => t.name === name)
    if (found === undefined) throw new Error(`no tool ${name}`)
    return found
  }
  return { terminal: find('terminal'), run: find('run_ts') }
}

/** The scratch sessions calls run on, still in the store. */
const scratches = async (store: Store): Promise<string[]> =>
  (await store.sessions()).filter((name) => name.includes('.call-'))

async function until(what: string, done: () => Promise<boolean> | boolean): Promise<void> {
  const deadline = Date.now() + 10_000
  while (!(await done())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting: ${what}`)
    await sleep(10)
  }
}

/** Code that waits `ms`, then writes `text` at `path`. */
const lateWrite = (path: string, text: string, ms = 400) =>
  `await new Promise((r) => setTimeout(r, ${ms}))\nawait fs.write(${JSON.stringify(path)}, ${JSON.stringify(text)})`

/** Run a forked `run_ts` call that writes `path` after a pause, run
 *  `meanwhile` once the call has forked, and return the call's result. */
async function whileACallWrites(
  store: Store,
  run: Tool,
  path: string,
  meanwhile: () => Promise<unknown>,
) {
  const pending = run.call({ code: lateWrite(path, 'call\n') })
  // forked: what meanwhile writes is after the fork point
  await until('the call forks', async () => (await scratches(store)).length > 0)
  await meanwhile()
  return pending
}

describe('a forked call', () => {
  it('lands its files and not its cd', async () => {
    const { store, ws } = await open()
    const { terminal } = forked(ws)
    const out = await terminal.call({ command: 'mkdir -p d && cd d && echo hi > a.txt && pwd' })
    expect(out.isError).toBe(false)
    expect(out.text).toBe(`/workspace/d\n${NOTE}`)
    expect(await ws.files.readText('/workspace/d/a.txt')).toBe('hi\n')
    const [entry] = await ws.log({ limit: 1 })
    expect(entry?.info?.tool).toBe('terminal')
    const [base, theirs] = entry?.info?.landed as string[]
    expect(base).toMatch(/^s\.call-[0-9a-f]{6}@[0-9a-f]+$/)
    expect(theirs?.split('@')[0]).toBe(base?.split('@')[0])
    expect((await ws.terminal('pwd')).stdout).toBe('/workspace\n')
    expect(await scratches(store)).toEqual([])
    await ws.close()
  })

  it('that only changes directory lands nothing', async () => {
    const { ws } = await open()
    await ws.terminal('mkdir d')
    const head = ws.head
    const [result, landing] = await runForked(ws, 'terminal', (f) => f.terminal('cd d'))
    expect(result.cwd).toBe('/workspace/d')
    expect(landing.commit).toBeNull()
    expect(ws.head).toBe(head)
    await ws.close()
  })

  it('in run_ts lands its cache and ui', async () => {
    const { ws } = await open({ profile: { code: { ui: true } } })
    const out = await forked(ws).run.call({
      code: "await cache.set('n', 41 + 1)\nui.stats = [{ label: 'n', value: 42 }]\nconsole.log('ok')",
    })
    expect(out.isError).toBe(false)
    expect(out.text).toContain('ok')
    expect(await ws.cache.get('n')).toBe(42)
    expect((await ws.log({ limit: 1 }))[0]?.info?.tool).toBe('run_ts')
    expect(await ws.files.exists('/workspace/ui/stats.cards.json')).toBe(true)
    await ws.close()
  })

  it('that changes nothing lands nothing', async () => {
    const { ws } = await open()
    const before = ws.head
    const out = await forked(ws).terminal.call({ command: 'echo hello' })
    expect(out.text).toBe('hello')
    expect(ws.head).toBe(before)
    await ws.close()
  })

  it('lands the writes it leaves pending on its fork', async () => {
    const { ws } = await open()
    const [, landing] = await runForked(ws, 'test_app', async (f) => {
      await f.files.fs.write('/workspace/notes.txt', enc.encode('hi'))
      expect(f.uncommitted).toBe(true)
    })
    expect(landing.commit).not.toBeNull()
    expect(landing.commit).toBe(ws.head)
    expect(await ws.files.readText('/workspace/notes.txt')).toBe('hi')
    expect((await ws.log({ limit: 1 }))[0]?.info?.tool).toBe('test_app')
    await ws.close()
  })

  it("sees the session's pending writes, committed first", async () => {
    const { ws } = await open()
    await ws.files.fs.write('/workspace/raw.txt', enc.encode('raw\n'))
    expect(ws.uncommitted).toBe(true)
    const out = await forked(ws).terminal.call({ command: 'cat /workspace/raw.txt' })
    expect(out.text).toBe('raw')
    expect(ws.uncommitted).toBe(false)
    expect((await ws.log({ limit: 1 }))[0]?.info).toMatchObject({ tool: 'fork', call: 'terminal' })
    await ws.close()
  })

  it("leaves the session's queue free while it runs", async () => {
    const { store, ws } = await open()
    const pending = forked(ws).run.call({ code: lateWrite('/workspace/slow.txt', 'x', 600) })
    await until('the call forks', async () => (await scratches(store)).length > 0)
    const t0 = performance.now()
    await ws.files.write('/workspace/other.txt', 'meanwhile')
    expect(performance.now() - t0).toBeLessThan(300)
    const out = await pending
    expect(out.isError).toBe(false)
    expect(await ws.files.readText('/workspace/slow.txt')).toBe('x')
    expect(await ws.files.readText('/workspace/other.txt')).toBe('meanwhile')
    await ws.close()
  })

  it('whose change no longer applies is held, not landed', async () => {
    const { store, ws } = await open()
    const table = new CallTable()
    ws.attachCalls(table)
    await ws.files.write('/workspace/a.txt', 'base\n')
    const out = await whileACallWrites(store, forked(ws).run, '/workspace/a.txt', () =>
      ws.files.write('/workspace/a.txt', 'session\n'),
    )
    expect(out.isError).toBe(true)
    expect(out.text).toMatch(
      /\[this call's changes were NOT applied to the workspace: \/workspace\/a\.txt changed in the workspace since the call began\. They are held on session s\.call-[0-9a-f]{6}\.\]$/,
    )
    expect(await ws.files.readText('/workspace/a.txt')).toBe('session\n')
    const held = /held on session (\S+)\.\]$/.exec(out.text)?.[1] ?? ''
    expect(await scratches(store)).toEqual([held])
    const [row] = await table.calls()
    expect(row).toMatchObject({ state: 'held', error: true, commit: null, fork: held })
    const orphan = await store.open(held)
    expect(await orphan.files.readText('/workspace/a.txt')).toBe('call\n')
    await orphan.close()
    await ws.close()
  })

  it('lands on a session that moved on elsewhere', async () => {
    const { store, ws } = await open()
    const table = new CallTable()
    ws.attachCalls(table)
    let running: unknown = null
    const out = await whileACallWrites(store, forked(ws).run, '/workspace/mine.txt', async () => {
      running = (await table.calls())[0]?.fork
      expect(await scratches(store)).toEqual([running])
      await ws.files.write('/workspace/theirs.txt', 't')
    })
    expect(running).toMatch(/^s\.call-[0-9a-f]{6}$/)
    expect(out.isError).toBe(false)
    expect(await ws.files.readText('/workspace/mine.txt')).toBe('call\n')
    expect(await ws.files.readText('/workspace/theirs.txt')).toBe('t')
    const [row] = await table.calls()
    expect(row).toMatchObject({ state: 'done', error: false, commit: ws.head, fork: null })
    expect(await scratches(store)).toEqual([])
    await ws.close()
  })

  it("commits the session's pending writes before it lands", async () => {
    const { store, ws } = await open()
    const out = await whileACallWrites(store, forked(ws).run, '/workspace/mine.txt', () =>
      ws.files.fs.write('/workspace/raw.txt', enc.encode('raw\n')),
    )
    expect(out.isError).toBe(false)
    expect(await ws.files.readText('/workspace/mine.txt')).toBe('call\n')
    expect(await ws.files.readText('/workspace/raw.txt')).toBe('raw\n')
    expect(ws.uncommitted).toBe(false)
    const [landed, before] = await ws.log({ limit: 2 })
    expect(landed?.info?.tool).toBe('run_ts')
    expect(before?.info).toMatchObject({ tool: 'land', call: 'run_ts' })
    await ws.close()
  })

  it('is kept off by a pending write to a file it changed', async () => {
    const { store, ws } = await open()
    await ws.files.write('/workspace/a.txt', 'base\n')
    const out = await whileACallWrites(store, forked(ws).run, '/workspace/a.txt', () =>
      ws.files.fs.write('/workspace/a.txt', enc.encode('session\n')),
    )
    expect(out.isError).toBe(true)
    expect(out.text).toContain('NOT applied')
    expect(out.text).toContain('/workspace/a.txt')
    expect(await ws.files.readText('/workspace/a.txt')).toBe('session\n')
    expect(ws.uncommitted).toBe(false)
    await ws.close()
  })
})

describe('the agent’s git', () => {
  it('runs in place when the command names ws-git', async () => {
    const { store, ws } = await open({ profile: { commands: { 'ws-git': wsGit } } })
    const out = await forked(ws).terminal.call({
      command: 'echo a > a.txt && ws-git add a.txt && ws-git commit -m first',
    })
    expect(out.isError).toBe(false)
    expect((await ws.index.log()).map((c) => c.info?.message)).toEqual(['first'])
    const [last] = await ws.log({ limit: 1, kind: 'all' })
    expect(last?.info?.landed).toBeUndefined()
    expect(await scratches(store)).toEqual([])
    await ws.close()
  })

  it('refuses when reached inside a forked call', async () => {
    const { ws } = await open({ profile: { commands: { 'ws-git': wsGit } } })
    const [result, landing] = await runForked(ws, 'terminal', (f) => f.terminal('ws-git status'))
    expect(result.exitCode).toBe(1)
    expect(result.stderr).toBe(`${WS_GIT_REFUSAL}\n`)
    expect(landing).toEqual({
      commit: null,
      held: null,
      reason: null,
      conflicts: [],
      killed: false,
    })
    // the session's own command is untouched
    expect((await ws.terminal('ws-git status')).exitCode).toBe(0)
    await ws.close()
  })

  it.each([
    ['ws-git status', true],
    ['echo x && ws-git commit -m y', true],
    ['cmd=ws-git', true],
    ['echo ws-github', false],
    ['my-ws-git status', false],
    ['ls', false],
  ])('namesWsGit(%j) is %s', (command, named) => {
    expect(namesWsGit(command)).toBe(named)
  })
})

describe('what runs in place', () => {
  it("a workspace whose calls don't commit", async () => {
    const { store, ws } = await open({ autocommit: false })
    expect(unforkable(ws)).toContain('autocommit')
    await forked(ws).terminal.call({ command: 'echo x > x.txt' })
    expect(await scratches(store)).toEqual([])
    expect(ws.uncommitted).toBe(true)
    await expect(runForked(ws, 'terminal', (f) => f.terminal('true'))).rejects.toThrow('autocommit')
    await ws.close()
  })

  it('a workspace with a tree attached', async () => {
    const { store, ws } = await open()
    const other = await store.open('other')
    await other.files.write('/workspace/answer.md', '42\n')
    await ws.files.attach(`other@${other.head}`, 'theirs')
    await other.close()
    expect(unforkable(ws)).toContain('attached')
    const out = await forked(ws).terminal.call({ command: 'cat theirs/answer.md' })
    expect(out.text).toBe('42')
    expect(await scratches(store)).toEqual([])
    await ws.close()
  })

  it('a frozen workspace', async () => {
    const { store, ws } = await open()
    await ws.files.write('/workspace/a.txt', 'a\n')
    const frozen = await store.resolve(`s@${ws.head}`)
    expect(unforkable(frozen)).toContain('frozen')
    const out = await forked(frozen).terminal.call({ command: 'cat a.txt' })
    expect(out.text).toBe('a')
    expect(await scratches(store)).toEqual([])
    await frozen.close()
    await ws.close()
  })

  it("calls is 'in-place' or 'fork'", async () => {
    const { ws } = await open()
    expect(() => worldTools(ws, { calls: 'background' as never })).toThrow(
      "calls must be 'in-place' or 'fork': background",
    )
    await ws.close()
  })
})

describe('stopping and failing', () => {
  it("is out of the workspace's interrupt's reach, and a kill drops its change", async () => {
    const { store, ws } = await open()
    const table = new CallTable()
    ws.attachCalls(table)
    const live = await table.start('run_ts', 'k', { fork: scratchName(ws) })
    let scratch: Workspace | null = null
    let ended = false
    const pending = runForked(
      ws,
      'run_ts',
      (f) => {
        scratch = f
        return f.runCode(
          "await fs.write('k.txt', 'x')\nawait new Promise((r) => setTimeout(r, 30_000))",
        )
      },
      { live },
    ).finally(() => {
      ended = true
    })
    await until('the call runs', async () => (await scratch?.files.exists('k.txt')) === true)
    for (let i = 0; i < 5; i++) {
      ws.interrupt()
      await sleep(20)
    }
    expect(ended).toBe(false)
    expect(await table.kill(live.id)).toBe(true)
    const [result, landing] = await pending
    expect(result.error).toEqual({ name: 'CancelledError', message: 'cancelled' })
    expect(landing).toMatchObject({ commit: null, held: null, killed: true })
    expect(await ws.files.exists('k.txt')).toBe(false)
    expect(await scratches(store)).toEqual([])
    await ws.close()
  })

  it('a killed call says nothing it changed was applied', async () => {
    const { store, ws } = await open()
    const table = new CallTable()
    ws.attachCalls(table)
    const pending = forked(ws).run.call({
      code: "await fs.write('k.txt', 'x')\nawait new Promise((r) => setTimeout(r, 30_000))",
    })
    await until('the call forks', async () => (await scratches(store)).length > 0)
    const [row] = await table.calls()
    expect(await table.kill(row?.id ?? '')).toBe(true)
    const out = await pending
    expect(out.isError).toBe(true)
    expect(out.text).toContain(
      `[call ${row?.id} was stopped (ws-ps kill). Nothing it changed was applied to the workspace.]`,
    )
    expect(await ws.files.exists('k.txt')).toBe(false)
    expect((await table.get(row?.id ?? '')).state).toBe('killed')
    expect(await scratches(store)).toEqual([])
    await ws.close()
  })

  it('a call that throws lands nothing and leaves no session', async () => {
    const { store, ws } = await open()
    const before = ws.head
    await expect(
      runForked(ws, 'terminal', async (f) => {
        await f.terminal('echo x > x.txt')
        throw new Error('boom')
      }),
    ).rejects.toThrow('boom')
    expect(ws.head).toBe(before)
    expect(await scratches(store)).toEqual([])
    await ws.close()
  })

  it('closing the workspace waits for a running call to land', async () => {
    const { store, ws } = await open()
    const table = new CallTable()
    ws.attachCalls(table)
    const pending = forked(ws).run.call({ code: lateWrite('/workspace/late.txt', 'x') })
    await until('the call forks', async () => (await scratches(store)).length > 0)
    await ws.close()
    expect(await scratches(store)).toEqual([])
    const out = await pending
    expect(out.isError).toBe(false)
    const [row] = await table.calls()
    expect(row).toMatchObject({ state: 'done', error: false })
    const again = await store.open('s')
    expect(await again.files.readText('/workspace/late.txt')).toBe('x')
    expect(row?.commit).toBe(again.head)
    await again.close()
  })

  it('one kernel serves call after call', async () => {
    const { ws } = await open()
    const { run } = forked(ws)
    const code = 'globalThis.seen = (globalThis.seen ?? 0) + 1\nreturn globalThis.seen'
    expect((await run.call({ code })).text).toBe('[returned]\n1')
    expect((await run.call({ code })).text).toBe('[returned]\n2')
    await ws.close()
  })
})
