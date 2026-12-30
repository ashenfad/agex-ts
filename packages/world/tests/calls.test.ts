/**
 * Forked calls: a `terminal` or `run_ts` call run on a scratch session
 * at the session's head, its change landed when the call ends
 * (`calls: 'fork'`). `run_ts` runs the built Node worker (build the
 * package before testing).
 */

import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import type { CommandContext } from '@agex-ts/termish'
import { beforeAll, describe, expect, it } from 'vitest'
import {
  CALLS_LABEL,
  CallLostError,
  CallTable,
  HeadMovedError,
  Inbox,
  type Note,
  type Profile,
  Store,
  type Tool,
  Toolset,
  WS_GIT_REFUSAL,
  type Workspace,
  WorldError,
  detachNote,
  landCall,
  namesWsGit,
  runForked,
  scratchName,
  unforkable,
  worldTools,
  wsGit,
  wsPs,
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

  it('refuses when an assignment hides its name', async () => {
    const { ws } = await open({ profile: { commands: { 'ws-git': wsGit } } })
    const command = 'a=ws; $a-git status'
    expect(namesWsGit(command)).toBe(false)
    const out = await forked(ws).terminal.call({ command })
    expect(out.isError).toBe(true)
    expect(JSON.stringify(out)).toContain(WS_GIT_REFUSAL)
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

  it('another tab’s kill reaches the request the call waits on, and nothing lands', async () => {
    const { store, ws } = await open()
    const owner = store.calls(ws.session, { pollEvery: 5 })
    const other = store.calls(ws.session, { pollEvery: 5 })
    const live = await owner.start('worker', "apply the worker's files")
    let staged = false
    const started = Date.now()
    const pending = runForked(
      ws,
      'worker',
      async (scratch) => {
        await scratch.files.write('w.txt', 'staged')
        staged = true
        // a stand-in for a request to the worker, made with live.signal
        await new Promise((_, reject) => {
          const timer = setTimeout(() => reject(new Error('the worker ran out its time')), 10_000)
          live.signal.addEventListener('abort', () => {
            clearTimeout(timer)
            reject(live.signal.reason)
          })
        })
      },
      { live },
    )
    await until('the files are staged', () => staged)
    expect(await other.kill(live.id)).toBe(true)
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    expect(Date.now() - started).toBeLessThan(5000)
    expect(live.killed).toBe(true)
    await live.finish('killed', { error: true })
    expect((await other.wait(live.id, 2000)).state).toBe('killed')
    expect(await ws.files.exists('w.txt')).toBe(false)
    expect(await scratches(store)).toEqual([])
    owner.close()
    other.close()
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

/** A grace window short enough for a test, long enough to see. */
const GRACE = 50

/** A terminal command that waits until the test opens it, or until its
 *  script is stopped. */
function gate() {
  let opened = () => {}
  const open = new Promise<void>((resolve) => {
    opened = resolve
  })
  let begun = () => {}
  const started = new Promise<void>((resolve) => {
    begun = resolve
  })
  const handler = async (ctx: CommandContext): Promise<void> => {
    begun()
    await new Promise<void>((resolve, reject) => {
      open.then(resolve)
      ctx.signal.addEventListener('abort', () => reject(ctx.signal.reason), { once: true })
    })
    ctx.stdout.write('opened\n')
  }
  return { handler, started, open: () => opened() }
}

/** A workspace whose forked calls detach once the person speaks. */
async function detaching(commands: Profile['commands'] = {}) {
  const { store, ws } = await open({ profile: { commands: { 'ws-ps': wsPs, ...commands } } })
  const inbox = new Inbox()
  const table = new CallTable({ inbox })
  ws.attachCalls(table)
  const set = new Toolset(ws, { calls: 'fork', detach: GRACE, inbox })
  const tool = (name: string): Tool => {
    const found = set.tools.find((t) => t.name === name)
    if (found === undefined) throw new Error(`no tool ${name}`)
    return found
  }
  return { store, ws, inbox, table, set, terminal: tool('terminal'), run: tool('run_ts') }
}

/** The notes queued about the toolset's calls. */
const callNotes = async (inbox: Inbox): Promise<Note[]> =>
  (await inbox.pending()).filter((n) => n.label === CALLS_LABEL)

describe('a forked call that detaches', () => {
  it('comes back as a stand-in once the person speaks, then lands its change and tells of it', async () => {
    const g = gate()
    const { ws, inbox, table, set, terminal } = await detaching({ gate: g.handler })
    const out = terminal.call({ command: 'gate && echo hi > out.txt' })
    await g.started
    await inbox.put('look at this')
    const stand = await out
    expect(stand.isError).toBe(false)
    expect(stand.text).toMatch(
      /^\[call t1 \(terminal: gate && echo hi > out\.txt\) is still running after \d+\.\d s\. .* `ws-ps kill t1` stops it, and then nothing it changed is applied\.\]$/,
    )
    expect(await table.get('t1')).toMatchObject({ state: 'running', detached: true })
    // the workspace is free while the call runs on
    await ws.files.write('mine.txt', 'mine\n')
    expect(await ws.files.exists('out.txt')).toBe(false)

    g.open()
    await set.settle()
    expect(await ws.files.readText('out.txt')).toBe('hi\n')
    expect(await ws.files.readText('mine.txt')).toBe('mine\n')
    const call = await table.get('t1')
    expect([call.state, call.detached, call.noted]).toEqual(['done', true, true])
    expect(call.commit).toBe(ws.head)
    const [note] = await callNotes(inbox)
    expect(note?.text).toMatch(
      /^Call t1 \(terminal: gate && echo hi > out\.txt\) finished after \d+\.\d s\. Its result:\nopened/,
    )
    await ws.close()
  })

  it('keeps a change that no longer applies on its scratch session, and its note says where', async () => {
    const g = gate()
    const { store, ws, inbox, table, set, terminal } = await detaching({ gate: g.handler })
    const out = terminal.call({ command: 'gate && echo call > out.txt' })
    await g.started
    await inbox.put('look at this')
    await out
    await ws.files.write('out.txt', 'mine\n')
    await ws.commit()

    g.open()
    await set.settle()
    const call = await table.get('t1')
    expect([call.state, call.detached, call.noted]).toEqual(['held', true, true])
    expect(call.fork).toMatch(/^s\.call-[0-9a-f]{6}$/)
    expect(await scratches(store)).toEqual([call.fork])
    const [note] = await callNotes(inbox)
    expect(note?.text).toMatch(/^Call t1 \(terminal: .*\) ended with an error after /)
    expect(note?.text).toContain(
      `[this call's changes were NOT applied to the workspace: /workspace/out.txt changed in the workspace since the call began. They are held on session ${call.fork}.]`,
    )
    expect(await ws.files.readText('out.txt')).toBe('mine\n')
    await ws.close()
  })

  it('drops its change when killed while it runs on, and says so in its note', async () => {
    const { store, ws, inbox, table, set, run } = await detaching()
    const out = run.call({
      code: "await fs.write('half.txt', 'x')\nawait new Promise((r) => setTimeout(r, 60_000))",
    })
    await until('the call forks', async () => (await scratches(store)).length > 0)
    await inbox.put('look at this')
    expect((await out).text).toMatch(/^\[call t1 \(run_ts: .*\) is still running after /)

    await table.kill('t1')
    await set.settle()
    const call = await table.get('t1')
    expect([call.state, call.detached, call.noted]).toEqual(['killed', true, true])
    const [note] = await callNotes(inbox)
    expect(note?.text).toMatch(/^Call t1 \(run_ts: .*\) was stopped after /)
    expect(note?.text).toContain(
      '[call t1 was stopped (ws-ps kill). Nothing it changed was applied to the workspace.]',
    )
    expect(await ws.files.exists('half.txt')).toBe(false)
    expect(await scratches(store)).toEqual([])
    await ws.close()
  })

  it("holds the workspace's close until its end is recorded and told", async () => {
    const g = gate()
    const { ws, inbox, table, terminal } = await detaching({ gate: g.handler })
    const out = terminal.call({ command: 'gate && echo hi > out.txt' })
    await g.started
    await inbox.put('look at this')
    await out
    let closed = false
    const closing = ws.close().then(() => {
      closed = true
    })
    await sleep(100)
    expect(closed).toBe(false)
    g.open()
    await closing
    const call = await table.get('t1')
    expect([call.state, call.noted]).toEqual(['done', true])
    expect(await callNotes(inbox)).toHaveLength(1)
  })

  it('says it can come back still running only where it runs on a fork', async () => {
    const { ws, terminal, run } = await detaching()
    const note = detachNote({ wsps: true })
    expect(terminal.description.endsWith(note)).toBe(true)
    expect(run.description.endsWith(note)).toBe(true)
    const inPlace = new Toolset(ws, { detach: GRACE, inbox: new Inbox() })
    for (const tool of inPlace.tools) expect(tool.description).not.toContain(note)
    await ws.close()
  })
})

describe('a result made elsewhere, published as a call’s', () => {
  /** A worker's result: a session forked at `ws`'s head, its files
   *  committed. */
  async function workerResult(ws: Workspace, name = 'worker'): Promise<[string, string]> {
    const parent = ws.ref
    const worker = await ws.fork(name)
    await worker.files.write('r.txt', 'result')
    await worker.commit({ tool: 'worker' })
    const result = worker.ref
    await worker.close()
    return [parent, result]
  }

  /** An edit to session `s` through a handle of its own. */
  async function editElsewhere(store: Store): Promise<void> {
    const other = await store.open('s')
    await other.files.write('other.txt', 'x')
    await other.commit({ tool: 'elsewhere' })
    await other.close()
  }

  const at = (ref: string) => ref.split('@')[1] as string

  it('lands with its info on the commit, and a kill after is too late', async () => {
    const { ws } = await open()
    const table = new CallTable()
    const live = await table.start('worker', 'publish')
    const [parent, result] = await workerResult(ws)
    const landing = await landCall(ws, 'worker', parent, result, {
      live,
      info: { op: 'op-1', result: 'r-1' },
      expectHead: at(parent),
    })
    expect(landing).toMatchObject({ killed: false, held: null })
    expect(landing.commit).toBe(ws.head)
    const [entry] = await ws.log({ limit: 1 })
    expect(entry?.info).toMatchObject({ tool: 'worker', op: 'op-1', result: 'r-1' })
    expect(entry?.info?.landed).toHaveLength(2)
    expect(await ws.files.exists('r.txt')).toBe(true)
    expect(await table.kill(live.id)).toBe(false)
    await live.finish('done', { commit: landing.commit })
    await ws.close()
  })

  it('writes nothing after a stop that won', async () => {
    const { store, ws } = await open()
    const owner = store.calls(ws.session, { pollEvery: 5 })
    const other = store.calls(ws.session, { pollEvery: 5 })
    const live = await owner.start('worker', 'publish')
    const [parent, result] = await workerResult(ws)
    expect(await other.kill(live.id)).toBe(true)
    const landing = await landCall(ws, 'worker', parent, result, {
      live,
      expectHead: at(parent),
    })
    expect(landing).toMatchObject({ killed: true, commit: null })
    expect(ws.head).toBe(at(parent))
    expect(await ws.files.exists('r.txt')).toBe(false)
    await live.finish('killed')
    expect((await other.wait(live.id, 2000)).state).toBe('killed')
    owner.close()
    other.close()
    await ws.close()
  })

  it('refuses a moved head before the claim', async () => {
    const { store, ws } = await open()
    const table = store.calls(ws.session) // shared: the claim is in the row
    const live = await table.start('worker', 'publish')
    const [parent, result] = await workerResult(ws)
    await editElsewhere(store)
    await expect(
      landCall(ws, 'worker', parent, result, { live, expectHead: at(parent) }),
    ).rejects.toThrow(HeadMovedError)
    expect((await table.get(live.id)).landing).toBe(false)
    expect(await ws.files.exists('r.txt')).toBe(false)
    expect(await table.kill(live.id)).toBe(true) // still stoppable
    await live.finish('killed')
    table.close()
    await ws.close()
  })

  it('refuses a head moved after the claim, having claimed', async () => {
    const { store, ws } = await open()
    const table = store.calls(ws.session)
    const live = await table.start('worker', 'publish')
    const [parent, result] = await workerResult(ws)
    const claim = live._decide.bind(live)
    live._decide = async () => {
      const verdict = await claim()
      await editElsewhere(store)
      return verdict
    }
    await expect(
      landCall(ws, 'worker', parent, result, { live, expectHead: at(parent) }),
    ).rejects.toThrow(HeadMovedError)
    expect((await table.get(live.id)).landing).toBe(true)
    expect(await table.kill(live.id)).toBe(false)
    expect(await ws.files.exists('r.txt')).toBe(false)
    await live.finish('failed', { output: 'HeadMovedError', error: true })
    expect((await table.get(live.id)).state).toBe('failed')
    table.close()
    await ws.close()
  })

  it('throws CallLostError for a call found lost, and writes nothing', async () => {
    const { store, ws } = await open()
    const clock = { now: 1_000_000 }
    const settings = { now: () => clock.now, liveness: null, beatEvery: 1000, orphanAfter: 10_000 }
    const owner = store.calls(ws.session, settings)
    const other = store.calls(ws.session, settings)
    const live = await owner.start('worker', 'publish')
    const [parent, result] = await workerResult(ws)
    owner.close() // its beats stop, as a stalled process's would
    clock.now += 10_001
    expect(await other.reconcile()).toBe(true)
    expect((await other.get(live.id)).state).toBe('lost')
    await expect(
      landCall(ws, 'worker', parent, result, { live, expectHead: at(parent) }),
    ).rejects.toThrow(CallLostError)
    expect(ws.head).toBe(at(parent))
    expect(await ws.files.exists('r.txt')).toBe(false)
    await live.finish('failed', { error: true }) // recorded over nothing: lost stands
    expect((await other.get(live.id)).state).toBe('lost')
    other.close()
    await ws.close()
  })

  it.each(['tool', 'landed'])('refuses info naming %s before the claim', async (key) => {
    const { store, ws } = await open()
    const table = store.calls(ws.session)
    const live = await table.start('worker', 'publish')
    const [parent, result] = await workerResult(ws)
    await expect(
      landCall(ws, 'worker', parent, result, { live, info: { [key]: 'x' } }),
    ).rejects.toThrow(key)
    expect((await table.get(live.id)).landing).toBe(false)
    await live.finish('failed', { error: true })
    table.close()
    await ws.close()
  })

  it('refuses pending changes before the claim', async () => {
    const { store, ws } = await open({ autocommit: false })
    const table = store.calls(ws.session)
    const live = await table.start('worker', 'publish')
    const [parent, result] = await workerResult(ws)
    await ws.files.write('pending.txt', 'p')
    expect(ws.uncommitted).toBe(true)
    await expect(landCall(ws, 'worker', parent, result, { live })).rejects.toThrow(WorldError)
    expect((await table.get(live.id)).landing).toBe(false)
    await live.finish('failed', { error: true })
    table.close()
    await ws.close()
  })
})

describe("a host's own tool that writes", () => {
  type Work = (ws: Workspace, signal: AbortSignal) => Promise<unknown>

  const writing = (work: Work): Tool => ({
    name: 'run_other',
    description: 'Runs other code.',
    parameters: { type: 'object', properties: { code: { type: 'string' } } },
    summary: (args) => String(args.code),
    writes: true,
    async call(_args, opts = {}) {
      const value = await work(opts.ws as Workspace, opts.signal as AbortSignal)
      return { text: String(value), images: [], isError: false }
    },
  })

  /** Two files by two ways and a cache entry, as one call. */
  const change: Work = async (ws) => {
    await ws.files.fs.write('/workspace/a.txt', enc.encode('a'))
    ws.cache.set('n', { total: 3 })
    await ws.terminal('echo b > b.txt')
    return ws.session
  }

  const stopped = (signal: AbortSignal) =>
    new Promise((_resolve, reject) => {
      signal.throwIfAborted()
      signal.addEventListener('abort', () => reject(signal.reason), { once: true })
    })

  it('works on a scratch session, and its change lands as one commit of its own', async () => {
    const { store, ws } = await open()
    const [tool] = worldTools(ws, { calls: 'fork', extra: [writing(change)] }).slice(-1)
    const before = (await ws.log()).length
    const out = await tool?.call({ code: 'x' })
    expect(out?.text).toMatch(/^s\.call-/)
    expect(await ws.files.readText('a.txt')).toBe('a')
    expect(await ws.files.readText('b.txt')).toBe('b\n')
    expect(await ws.cache.get('n')).toEqual({ total: 3 })
    const log = await ws.log()
    expect(log.length).toBe(before + 1)
    expect(log[0]?.info?.tool).toBe('run_other')
    expect(await scratches(store)).toEqual([])
    await ws.close()
  })

  it('works on the session itself with calls in place, where an interrupt stops it', async () => {
    const { ws } = await open()
    let begun!: () => void
    const started = new Promise<void>((resolve) => {
      begun = resolve
    })
    let work: Work = async (on) => {
      on.cache.set('n', 1)
      return on.session
    }
    const [tool] = worldTools(ws, { extra: [writing((on, signal) => work(on, signal))] }).slice(-1)
    expect((await tool?.call({ code: 'x' }))?.text).toBe('s')
    expect((await ws.log({ limit: 1 }))[0]?.info?.tool).toBe('run_other')

    // What it wrote before it was stopped is kept, as run_ts's is.
    work = async (on, signal) => {
      await on.files.fs.write('/workspace/c.txt', enc.encode('c'))
      begun()
      return stopped(signal)
    }
    const running = tool?.call({ code: 'x' })
    await started
    expect(ws.interrupt()).toBe(true)
    await expect(running).rejects.toThrow()
    expect(ws.uncommitted).toBe(false)
    expect(await ws.files.readText('c.txt')).toBe('c')
    await ws.close()
  })

  it('comes back early once the person speaks, outlives its turn, and is stopped by its row', async () => {
    const { store, ws } = await open({ profile: { commands: { 'ws-ps': wsPs } } })
    const inbox = new Inbox()
    const table = new CallTable({ inbox })
    ws.attachCalls(table)
    let begun!: () => void
    const started = new Promise<void>((resolve) => {
      begun = resolve
    })
    const waits: Work = async (on, signal) => {
      await on.files.fs.write('/workspace/a.txt', enc.encode('a'))
      begun()
      return stopped(signal)
    }
    const set = new Toolset(ws, { calls: 'fork', detach: GRACE, inbox, extra: [writing(waits)] })
    const tool = set.tools.at(-1)
    expect(tool?.description).toBe(`Runs other code.${detachNote({ wsps: true })}`)
    const turn = new AbortController()
    const out = tool?.call({ code: 'x' }, { signal: turn.signal })
    await started
    await inbox.put('look at this')
    expect((await out)?.text).toMatch(/^\[call t1 \(run_other: x\) is still running/)
    turn.abort()
    await sleep(20)
    expect((await table.get('t1')).state).toBe('running')
    expect(await table.kill('t1')).toBe(true)
    await set.settle()
    expect((await table.get('t1')).state).toBe('killed')
    expect(await ws.files.exists('a.txt')).toBe(false)
    expect(await scratches(store)).toEqual([])
    await ws.close()
  })

  it('is stopped with the code it runs', async () => {
    const { ws } = await open()
    const table = new CallTable({ inbox: new Inbox() })
    ws.attachCalls(table)
    let begun!: () => void
    const runs: Work = async (on) => {
      const code = on.runCode('await new Promise((r) => setTimeout(r, 20_000))')
      begun()
      return (await code).error?.name
    }
    const stops = [() => ws.interrupt(), () => table.kill('t2'), () => table.kill('t3')]
    for (const [i, stop] of stops.entries()) {
      const started = new Promise<void>((resolve) => {
        begun = resolve
      })
      const calls = i === 2 ? 'fork' : 'in-place'
      const [tool] = worldTools(ws, { calls, extra: [writing(runs)] }).slice(-1)
      const running = tool?.call({ code: 'x' })
      await started
      await sleep(300)
      const since = Date.now()
      await stop()
      expect((await running)?.text).toContain('CancelledError')
      expect(Date.now() - since).toBeLessThan(3000)
    }
    await ws.close()
  })

  it('needs a summary, since its calls are recorded', async () => {
    const { ws } = await open()
    const { summary: _none, ...tool } = writing(change)
    expect(() => new Toolset(ws, { extra: [tool] })).toThrow(/needs a summary/)
    await ws.close()
  })
})
