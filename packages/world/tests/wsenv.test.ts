/**
 * `ws-env run`: a command on a throwaway copy of the session. Code runs
 * in a Node worker from the built `dist/worker.node.js` (build the
 * package before testing).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  type EnvironmentContext,
  EnvironmentScope,
  type Profile,
  type ServiceCall,
  Store,
  type Tool,
  type ToolOptions,
  Toolset,
  type Workspace,
} from '../src/index'
import { newKV } from './backends'

const code = { worker: { url: new URL('../dist/worker.node.js', import.meta.url) } }

/** A session's data, and a host object on it. */
class Rows {
  closed = false
  constructor(readonly rows: string[]) {}
  readonly api = {
    list: async () => [...this.rows],
    add: async (row: string) => {
      this.rows.push(row)
      return this.rows.length
    },
    hang: () => new Promise(() => undefined),
  }
}

const APP = (name: string) => ({
  'app/api/rows.js': `import { db } from 'host'
export const GET = async () => Response.json(await db.list())
export async function POST(request) {
  const { row } = await request.json()
  if (!row) return Response.json({ error: 'needs a row' }, { status: 422 })
  return Response.json(await db.add(row))
}
`,
  [`shared/${name}/ABOUT.md`]: `The ${name} rows.\n`,
  [`shared/${name}/service.toml`]: '[service]\nroutes = ["GET /api/rows", "POST /api/rows"]\n',
})

let store: Store
let home: Workspace
let live: Record<string, Rows>
let made: { key: string; rows: Rows }[]
let asked: EnvironmentContext[]
let calls: ServiceCall[]
const opened: Workspace[] = []

const profileOn = (rows: Rows): Profile => ({ code, hostObjects: { db: rows.api } })

/** Test data for each session, made once for a run. */
function trial(ctx: EnvironmentContext): Profile {
  asked.push(ctx)
  const rows = ctx.scope.resource(
    ctx.target,
    () => {
      const rows = new Rows(ctx.scope.copyLive ? [...(live[ctx.target] as Rows).rows] : [])
      made.push({ key: ctx.target, rows })
      return rows
    },
    (rows) => {
      rows.closed = true
    },
  )
  return profileOn(rows)
}

beforeEach(async () => {
  store = await Store.open(await newKV())
  live = { home: new Rows(['mine']), cal: new Rows(['Dentist']) }
  const cal = await store.open('cal', { profile: profileOn(live.cal as Rows) })
  home = await store.open('home', {
    profile: profileOn(live.home as Rows),
    scratch: ['tmp/'],
  })
  opened.push(cal, home)
  for (const [ws, name] of [
    [cal, 'calendar'],
    [home, 'notes'],
  ] as const) {
    for (const [path, text] of Object.entries(APP(name))) await ws.files.write(path, text)
    await ws.commit()
  }
  made = []
  asked = []
  calls = []
})
afterEach(async () => {
  for (const ws of opened.splice(0)) await ws.close()
  // every run cleaned up after itself, however it ended
  expect((await store.sessions()).sort()).toEqual(['cal', 'home'])
  expect(made.filter(({ rows }) => !rows.closed)).toEqual([])
})

function toolset(more: ToolOptions = {}) {
  return new Toolset(home, {
    runTs: true,
    services: {
      sessions: ['cal'],
      open: (ref) =>
        store.resolve(ref, { profile: profileOn(live[ref.split('@')[0] as string] as Rows) }),
      onCall: (call) => calls.push(call),
    },
    environment: { profile: trial },
    ...more,
  })
}

/** What the terminal tool gives an agent. */
async function sh(command: string, tools = toolset(), signal?: AbortSignal) {
  const tool = tools.tools.find((t) => t.name === 'terminal') as Tool
  return tool.call({ command }, signal ? { signal } : {})
}

const ADD = `await db.add('new'); console.log((await db.list()).join())`

for (const mode of ['in-place', 'fork'] as const) {
  describe('several commands in one run', () => {
    const rows = 'ws-service call home:shared/notes'
    const both = `${rows} POST /api/rows --json '{"row":"new"}' && ${rows} GET /api/rows`

    it('runs them with sh, on the same test data', async () => {
      const tools = toolset()
      await home.files.write('steps.sh', `#!/bin/sh\n${both}\n`)
      await home.commit()
      const { head } = home
      for (const command of [
        `ws-env run --copy-live sh -c "${both.replaceAll('"', '\\"')}"`,
        'ws-env run --copy-live bash steps.sh',
        `ws-env run --copy-live sh <<'E'\n${both}\nE`,
      ]) {
        expect((await sh(command, tools)).text, command).toContain('["mine","new"]')
      }
      expect((live.home as Rows).rows).toEqual(['mine'])
      expect(home.head).toBe(head)
      // its files too, and its exit code
      const files = `ws-env run sh -c 'echo x > made.txt && cat made.txt | tr x y; cat none.txt'`
      const out = (await sh(files, tools)).text
      expect(out).toContain('y')
      expect(out).toContain('none.txt')
      expect(out).toContain('[exit code 1]')
      expect(await home.files.exists('made.txt')).toBe(false)
    })

    it('passes on everything a command prints', async () => {
      const print = `run-ts -e 'for (let i = 0; i < 50000; i++) console.log(i)'`
      expect((await sh(`ws-env run ${print} | wc -l`)).text.trim()).toBe('50000')
      expect((await sh(`ws-env run ${print}`)).text).toContain('[output truncated]')
    })

    it('says how sh is used, and leaves a host its own', async () => {
      for (const args of ['', '-c', '-x steps.sh', '-c true more']) {
        expect((await sh(`ws-env run sh ${args}`)).text, args).toContain("sh takes -c 'COMMANDS'")
      }
      expect((await sh('ws-env run sh none.sh')).text).toContain('none.sh')
      const profile = (ctx: EnvironmentContext): Profile => ({
        ...trial(ctx),
        commands: {
          sh: async ({ args, stdout }) => {
            stdout.write(`theirs: ${args.join()}`)
          },
        },
      })
      const tools = toolset({ environment: { profile } })
      expect((await sh(`ws-env run sh -c 'echo no'`, tools)).text).toContain('theirs: -c,echo no')
    })
  })

  describe(`ws-env run, with calls ${mode}`, () => {
    const run = (command: string) => sh(command, toolset({ calls: mode }))

    it('gives code a copy of the data, or none, and keeps nothing', async () => {
      const head = home.head
      expect((await run(`ws-env run --copy-live run-ts -e "${ADD}"`)).text).toContain('mine,new')
      expect((await run(`ws-env run run-ts -e "${ADD}"`)).text).toMatch(/^new$/m)
      expect(live.home?.rows).toEqual(['mine'])
      expect(home.head).toBe(head)
      expect(
        asked.map(({ scope, target, caller, route }) => [scope.copyLive, target, caller, route]),
      ).toEqual([
        [true, 'home', 'home', null],
        [false, 'home', 'home', null],
      ])
    })

    it("sees the call's own edits, and drops the run's", async () => {
      const out = await run(
        'mkdir -p /tmp && echo draft > note.txt && echo temp > /tmp/t.txt && cd shared && ws-env run cat note.txt /tmp/t.txt && ws-env run rm /workspace/note.txt /tmp/t.txt && ws-env run cp /workspace/note.txt /workspace/gone.txt && cat /workspace/note.txt /tmp/t.txt && ls /workspace',
      )
      expect(out.text).toMatch(/draft\ntemp\ndraft\ntemp/)
      expect(out.text).not.toContain('gone.txt')
      expect(await home.files.exists('note.txt')).toBe(true)
      expect(await home.files.exists('gone.txt')).toBe(false)
    })

    it("calls the session's own service as it is written now", async () => {
      const own = 'ws-service call home:shared/notes'
      expect((await run(`ws-env run --copy-live ${own} GET /api/rows`)).text).toContain('["mine"]')
      expect(
        (await run(`ws-env run --copy-live ${own} POST /api/rows --json '{"row":"it'\\''s"}'`))
          .text,
      ).toContain('2')
      expect(live.home?.rows).toEqual(['mine'])
      const edited = await run(
        `sed -i 's/await db.list()/"edited"/' app/api/rows.js && ws-env run ${own} GET /api/rows`,
      )
      expect(edited.text).toContain('"edited"')
      expect(calls.map((call) => [call.source, call.test])).toEqual([
        ['home:shared/notes', true],
        ['home:shared/notes', true],
        ['home:shared/notes', true],
      ])
    })

    it("asks another session's service on test data", async () => {
      const call = 'ws-service call cal:shared/calendar'
      const add = `${call} POST /api/rows --json '{"row":"Lunch"}'`
      expect((await run(`ws-env run --copy-live ${add}`)).text).toContain('2')
      expect((await run(`ws-env run ${call} GET /api/rows`)).text).toContain('[]')
      expect(live.cal?.rows).toEqual(['Dentist'])
      expect(asked.filter(({ target }) => target === 'cal').map(({ route }) => route)).toEqual([
        'POST /api/rows',
        'GET /api/rows',
      ])
      // the same call outside a run is live
      expect((await run(add)).text).toContain('2')
      expect(live.cal?.rows).toEqual(['Dentist', 'Lunch'])
      expect(calls.map(({ test }) => test)).toEqual([true, true, false])
    })
  })
}

describe('ws-env run', () => {
  it('passes words, input, output and failures through', async () => {
    const echo = `ws-env run run-ts -e 'console.log(JSON.stringify([argv, stdin]))'`
    const words = `"it's" '$HOME * ; "x"' '' 'a
b'`
    expect((await sh(`printf 'one\\ntwo' | ${echo} ${words}`)).text).toContain(
      JSON.stringify([["it's", '$HOME * ; "x"', '', 'a\nb'], 'one\ntwo']),
    )
    expect((await sh('ws-env run cat < app/api/rows.js')).text).toContain("from 'host'")
    const failed = await sh(`ws-env run -- run-ts -e 'console.log("out"); return 3'`)
    expect(failed.isError).toBe(true)
    expect(failed.text).toContain('out')
    expect(failed.text).toContain('3')
    await sh('ws-env run cat app/api/rows.js > kept.js')
    expect(await home.files.exists('kept.js')).toBe(true)
  })

  it('refuses what it cannot run', async () => {
    for (const args of ['', '--copy-live', '--', '--from cal ls', '--copy-live --copy-live ls']) {
      const out = await sh(`ws-env run ${args}`)
      expect(out.isError, args).toBe(true)
      expect(out.text, args).toContain('usage: ws-env run')
    }
    expect((await sh('ws-env reset test')).text).toContain('usage: ws-env run')
    // nothing in a run can start a run, or reach a session's agent
    for (const command of ['ws-env run ls', 'ws-sessions directory']) {
      expect((await sh(`ws-env run ${command}`)).text).toContain('not found')
    }
    const refused = toolset({ environment: { profile: () => null } })
    expect((await sh('ws-env run ls', refused)).text).toContain('unavailable')
    const broken = toolset({
      environment: {
        profile: async () => {
          throw new Error('no database')
        },
      },
    })
    expect((await sh('ws-env run ls', broken)).text).toContain('no database')
  })

  it('never falls back to the live service', async () => {
    const environment = {
      profile: (ctx: EnvironmentContext) => (ctx.route === null ? trial(ctx) : null),
    }
    const out = await sh(
      'ws-env run --copy-live ws-service call cal:shared/calendar GET /api/rows',
      toolset({ environment }),
    )
    expect(out.text).toContain('service unavailable in a test run')
    expect(out.text).not.toContain('Dentist')
  })

  it('stops with its call', async () => {
    const stop = new AbortController()
    const running = sh(`ws-env run run-ts -e 'await db.hang()'`, toolset(), stop.signal)
    await expect.poll(() => made.length).toBe(1)
    stop.abort()
    home.interrupt()
    expect((await running).isError).toBe(true)
  })

  it('is granted to nobody else', async () => {
    expect((await home.terminal('ws-env --help')).exitCode).toBe(127)
    const described = (tools: Toolset) =>
      tools.tools.find((t) => t.name === 'terminal')?.description
    expect(described(toolset())).toContain('ws-env run --copy-live')
    expect(described(new Toolset(home))).not.toContain('ws-env')
    expect((await sh('ws-env --help')).text).toContain('ws-service call SESSION')
  })
})

describe('what a failed call says', () => {
  const bad = (source: string) => `ws-service call ${source} POST /api/rows --json '{}'`

  it('points a caller at the guide', async () => {
    const out = await sh(bad('cal:shared/calendar'))
    expect(out.text).toContain(
      'service request failed (HTTP 422). Read its guide: ws-git show cal:shared/calendar/ABOUT.md',
    )
    expect(out.text).not.toContain('needs a row')
    expect(out.text).not.toContain('test data')
  })

  it("tells a session its own handler's error, and that a run began empty", async () => {
    const out = await sh(`ws-env run ${bad('home:shared/notes')}`)
    expect(out.text).toContain('the handler answered 422: {"error":"needs a row"}')
    expect(out.text).toContain('began with empty test data')
    const copied = await sh(`ws-env run --copy-live ${bad('cal:shared/calendar')}`)
    expect(copied.text).toContain('(HTTP 422)')
    expect(copied.text).not.toContain('needs a row')
    expect(copied.text).not.toContain('empty')
  })

  it('names the test run for its own service, if there is one', async () => {
    const own = 'ws-service call home:shared/notes GET /api/rows'
    expect((await sh(own)).text).toContain(`ws-env run --copy-live ${own}`)
    expect((await sh('ws-service check notes')).text).toContain(`ws-env run --copy-live ${own}`)
    const plain = new Toolset(home, { services: { sessions: [], open: () => home } })
    expect((await sh(own, plain)).text).toContain('Import its handler in code instead')
    expect((await sh('ws-service check notes', plain)).text).toContain('uses your live data')
  })
})

describe('EnvironmentScope', () => {
  it('makes each resource once, and closes them last first', async () => {
    const scope = new EnvironmentScope(false)
    const log: string[] = []
    const make = (key: string) =>
      scope.resource(
        key,
        async () => {
          log.push(`make ${key}`)
          if (key === 'bad') throw new Error('bad')
          return key
        },
        (value) => {
          log.push(`close ${value}`)
          if (value === 'b') throw new Error('stuck')
        },
      )
    const [a, again] = [make('a'), make('a')]
    expect(a).toBe(again)
    await make('b')
    await expect(make('bad')).rejects.toThrow('bad')
    const warned = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    await scope._close()
    expect(warned).toHaveBeenCalledOnce()
    warned.mockRestore()
    expect(log).toEqual(['make a', 'make b', 'make bad', 'close b', 'close a'])
    expect(() => make('c')).toThrow('ended')
  })
})
