/**
 * Calling services from code, by the links a session keeps: scripts,
 * run_ts and handlers, in a Node worker from the built
 * `dist/worker.node.js` (build the package before testing).
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  type Profile,
  type ServiceCall,
  type ServiceOptions,
  Store,
  type Tool,
  type ToolOptions,
  Toolset,
  type Workspace,
} from '../src/index'
import { formatLinks, parseLinks } from '../src/links'
import { newKV } from './backends'

const code = { worker: { url: new URL('../dist/worker.node.js', import.meta.url) } }

const HANDLER = `import { db } from 'host'
export const GET = async (request) =>
  Response.json((await db.rows()).filter((row) => row.includes(new URL(request.url).searchParams.get('has') ?? '')))
export async function POST(request) {
  const { row } = await request.json()
  if (!row) return Response.json({ error: 'private' }, { status: 422 })
  return Response.json(await db.add(row))
}
`
const offer = (name: string, routes = '"GET /api/rows", "POST /api/rows"') => ({
  'app/api/rows.js': HANDLER,
  [`shared/${name}/ABOUT.md`]: `The ${name}.\n`,
  [`shared/${name}/service.toml`]: `[service]\nroutes = [${routes}]\n`,
})
/** A handler that answers with what it asked `name` for. */
const RELAY = (name: string) => `import { services } from 'host'
export const GET = async () => Response.json(['relayed', ...await services.get('${name}', '/api/rows')])
`

let store: Store
let live: Record<string, string[]>
let trial: Record<string, string[]>
let calls: ServiceCall[]
let sessions: ServiceOptions['sessions']
let home: Workspace
const opened = new Map<string, Workspace>()

const dbOf = (data: Record<string, string[]>, session: string): Profile => {
  data[session] ??= []
  const rows = data[session]
  return {
    code,
    hostObjects: {
      db: {
        rows: async () => rows,
        add: async (row: string) => rows.push(row),
        hang: () => new Promise(() => undefined),
      },
    },
  }
}

async function put(name: string, files: Record<string, string>) {
  const ws = opened.get(name) as Workspace
  for (const [path, text] of Object.entries(files)) await ws.files.write(path, text)
  await ws.commit()
}

beforeEach(async () => {
  store = await Store.open(await newKV())
  live = { cal: ['Dentist', 'Swim'], home: ['mine'] }
  trial = {}
  calls = []
  sessions = ['cal', 'trips', 'far']
  for (const name of ['home', 'cal', 'trips', 'far']) {
    opened.set(name, await store.open(name, { profile: dbOf(live, name) }))
  }
  home = opened.get('home') as Workspace
  await put('cal', offer('calendar'))
})
afterEach(async () => {
  for (const ws of opened.values()) await ws.close()
  opened.clear()
})

function toolset(more: ToolOptions = {}, services: Partial<ServiceOptions> = {}) {
  return new Toolset(home, {
    runTs: true,
    services: {
      sessions: (caller) => (typeof sessions === 'function' ? sessions(caller) : sessions),
      open: (ref) => store.resolve(ref, { profile: dbOf(live, ref.split('@')[0] as string) }),
      onCall: (call) => calls.push(call),
      ...services,
    },
    environment: {
      profile: ({ scope, target }) => {
        trial[target] ??= scope.copyLive ? [...(live[target] ?? [])] : []
        return dbOf(trial, target)
      },
    },
    ...more,
  })
}

async function use(
  name: 'terminal' | 'run_ts',
  args: object,
  tools = toolset(),
  signal?: AbortSignal,
) {
  const tool = tools.tools.find((t) => t.name === name) as Tool
  return (await tool.call({ ...args }, signal ? { signal } : {})).text
}
const sh = (command: string, tools?: Toolset) => use('terminal', { command }, tools)
const run = (source: string, tools?: Toolset) => use('run_ts', { code: source }, tools)
const link = (source = 'cal:shared/calendar', as = '') =>
  sh(`ws-service use ${source}${as && ` --as ${as}`}`)

for (const mode of ['in-place', 'fork'] as const) {
  describe(`services in code, with calls ${mode}`, () => {
    const tools = () => toolset({ calls: mode })

    it('answers run_ts, a script and a module alike', async () => {
      await link()
      const get = `await services.get('calendar', '/api/rows', { params: { has: 'S', no: undefined } })`
      expect(await run(`return ${get}`, tools())).toContain('["Swim"]')
      await home.files.write(
        'lib/calendar.ts',
        `import { services } from 'host'\nexport const swims = async () => ${get}`,
      )
      await home.files.write(
        'check.ts',
        `import { swims } from './lib/calendar.ts'
await services.post('calendar', '/api/rows', { row: "Bob's" })
console.log((await swims()).join(), (await services.get('calendar', '/api/rows?has=Bob')).join())`,
      )
      expect(await sh('run-ts check.ts', tools())).toContain("Swim Bob's")
      expect(live.cal).toEqual(['Dentist', 'Swim', "Bob's"])
      expect(calls[0]).toMatchObject({
        origin: 'home',
        caller: 'home',
        source: 'cal:shared/calendar',
        route: 'GET /api/rows',
        outcome: 'ok',
        test: false,
      })
    })

    it('tests the same code on test data, writes and all', async () => {
      await link()
      await home.files.write(
        'check.ts',
        `import { db, services } from 'host'
await services.post('calendar', '/api/rows', { row: 'Test' })
await db.add('too')
console.log((await services.get('calendar', '/api/rows')).join(), (await db.rows()).join())`,
      )
      expect(await sh('ws-env run --copy-live run-ts check.ts', tools())).toContain(
        'Dentist,Swim,Test mine,too',
      )
      expect(live).toMatchObject({ cal: ['Dentist', 'Swim'], home: ['mine'] })
      expect(calls.map(({ test }) => test)).toEqual([true, true])
    })
  })
}

describe('what a call from code says', () => {
  it('names the command that links a service', async () => {
    const missing = `return services.get('calendar', '/api/rows')`
    const said = await run(missing)
    expect(said).toContain("No service is linked as 'calendar'")
    expect(said).toContain('ws-service use cal:shared/calendar')
    await sh('ws-service use cal:shared/calendar')
    expect(await run(missing)).toContain('Dentist')
    const nowhere = await run(`return services.get('weather', '/api/rows')`)
    expect(nowhere).toContain('ws-service use SESSION:shared/NAME --as weather')
  })

  it('throws ServiceError with the status, and never what the handler said', async () => {
    await link()
    const out = await run(`try { await services.post('calendar', '/api/rows', {}) } catch (e) {
  console.log(e instanceof services.ServiceError, e instanceof Error, e.name, e.status, e.message)
}`)
    expect(out).toContain('true true ServiceError 422 service request failed (HTTP 422). Read')
    expect(out).toContain('ws-git show cal:shared/calendar/ABOUT.md')
    expect(out).not.toContain('private')
  })

  it('refuses a call it cannot make', async () => {
    await put('cal', {
      ...offer('calendar'),
      'app/api/more.js': 'export const GET = () => Response.json(1)',
    })
    await link()
    await put('cal', {
      'shared/calendar/service.toml': '[service]\nroutes = ["GET /api/rows", "GET /api/more"]',
    })
    const refusals = [
      ["get('calendar', '/api/more')", 'ws-service refresh calendar'],
      ["post('calendar', '/api/rows', { row: 'x' })", 'unknown route'],
      ["get('calendar', '/api/rows?has=a', { params: { has: 'b' } })", 'Choose either'],
      ["get('calendar', '/api/rows', { day: 'mon' })", 'takes { params }, not day'],
      ["post('calendar', '/api/rows', { row: 1n })", 'BigInt'],
      ["get('calendar')", 'Name a service and a path'],
      ["put('calendar', '/api/rows', {})", 'not PUT /api/rows'],
    ] as const
    for (const [call, said] of refusals) {
      expect(await run(`await services.${call}`), call).toContain(said)
    }
    sessions = []
    expect(await run(`await services.get('calendar', '/api/rows')`)).toContain(
      'service unavailable',
    )
    expect(live.cal).toHaveLength(2)
    expect(calls).toEqual([])
  })

  it('stops with the code that made it', async () => {
    await link()
    await put('cal', {
      'app/api/rows.js': HANDLER.replace(
        'async (request) =>',
        'async (request) => await db.hang() ??',
      ),
    })
    const slow = run(`await services.get('calendar', '/api/rows')`)
    await expect.poll(() => home.interrupt(), { interval: 150 }).toBe(true)
    await slow
    await expect.poll(() => calls.at(-1)?.outcome).toBe('cancelled')
    // code that ends without waiting leaves nothing running
    await run(`services.get('calendar', '/api/rows'); await new Promise((r) => setTimeout(r, 200))`)
    await expect.poll(() => calls.map(({ outcome }) => outcome)).toEqual(['cancelled', 'cancelled'])
  })

  it('keeps code running past calls it never waits for', async () => {
    await link()
    await run('globalThis.kept = 1')
    // one that fails while the code runs, and one the code's end leaves
    const out = await run(`services.get('nothing', '/api/rows')
await new Promise((r) => setTimeout(r, 100))
services.get('calendar', '/api/rows')
return 'done'`)
    expect(out).toContain('done')
    for (let i = 0; i < 3; i++) expect(await run('return [kept]')).toContain('[1]')
  })

  it('takes many calls, a few at a time', async () => {
    await link()
    let open = 0
    let most = 0
    const tools = toolset(
      {},
      {
        open: async (ref) => {
          most = Math.max(most, ++open)
          const ws = await store.resolve(ref, { profile: dbOf(live, 'cal') })
          const close = ws.close.bind(ws)
          ws.close = async () => {
            open--
            await close()
          }
          return ws
        },
      },
    )
    const out = await run(
      `return (await Promise.all(Array.from({ length: 12 }, () => services.get('calendar', '/api/rows')))).length`,
      tools,
    )
    expect(out).toContain('12')
    expect(most).toBe(4)
  })
})

describe('handlers that call services', () => {
  /** `from` offers what it relays from `to`. */
  async function relay(from: string, to: string, name: string) {
    await put(from, {
      ...offer(from, '"GET /api/rows"'),
      'app/api/rows.js': RELAY(name),
      'ws-services.toml': formatLinks(
        new Map([[name, { source: `${to}:shared/${name}`, routes: ['GET /api/rows'] }]]),
      ),
    })
  }

  it("use their own session's links, and answer on test data in a test run", async () => {
    await relay('trips', 'cal', 'calendar')
    await link('trips:shared/trips')
    const get = `return services.get('trips', '/api/rows')`
    expect(await run(get)).toContain('["relayed","Dentist","Swim"]')
    expect(calls.map(({ origin, caller, source }) => [origin, caller, source])).toEqual([
      ['home', 'trips', 'cal:shared/calendar'],
      ['home', 'home', 'trips:shared/trips'],
    ])
    expect(await sh('ws-env run ws-service call trips:shared/trips GET /api/rows')).toContain(
      '["relayed"]',
    )
    // the host is asked for whoever calls
    sessions = (caller) => (caller === 'home' ? ['trips'] : [])
    expect(await run(get)).toContain('(HTTP 500)')
    expect(calls.at(-1)).toMatchObject({ caller: 'home', status: 500 })
    expect(calls.at(-1)?.error).toContain('service unavailable')
  })

  it('cannot come back to a session that waits', async () => {
    await relay('trips', 'far', 'far')
    await relay('far', 'trips', 'trips')
    await link('trips:shared/trips')
    expect(await run(`return services.get('trips', '/api/rows')`)).toContain('(HTTP 500)')
    expect(calls.map(({ error }) => error).join()).toContain('is waiting for this answer')
  })

  it("share one call's budget", async () => {
    await relay('trips', 'far', 'far')
    await put('far', offer('far'))
    await put('trips', {
      'app/api/rows.js': `import { services } from 'host'
export const GET = async () => {
  const made = await Promise.allSettled(Array.from({ length: 34 }, () => services.get('far', '/api/rows')))
  const failed = made.filter(({ status }) => status === 'rejected')
  return Response.json([made.length - failed.length, ...failed.map(({ reason }) => reason.message)])
}`,
    })
    await link('trips:shared/trips')
    const over = '"service call limit exceeded"'
    expect(await run(`return services.get('trips', '/api/rows')`)).toContain(
      `[31,${over},${over},${over}]`,
    )
  })

  it('reaches its own service from code, in a test run alone', async () => {
    await put('home', offer('notes'))
    const code = `import { services } from 'host'
await services.post('notes', '/api/rows', { row: 'too' })
console.log((await services.get('notes', '/api/rows')).join())`
    await home.files.write('check.ts', code)
    expect(await sh('ws-env run --copy-live run-ts check.ts')).toContain('mine,too')
    expect(await sh('run-ts check.ts')).toContain('Try it on a copy of its data')
    expect(live.home).toEqual(['mine'])
    const linked = await link('home:shared/notes')
    expect(linked).toContain("reaches it as services.get('notes', '/api/PATH')")
    expect(await home.files.exists('ws-services.toml')).toBe(false)
    // a link to another session's comes first
    await link('cal:shared/calendar', 'notes')
    expect(await sh('ws-env run --copy-live run-ts check.ts')).toContain('Dentist,Swim,too')
    // and one that isn't right says why
    await sh('ws-service remove notes')
    await home.files.write('shared/notes/service.toml', '[service]\nroutes = ["GET /api/none"]')
    expect(await sh('ws-env run run-ts check.ts')).toContain('missing handler module')
  })

  it("lets a session try its own handler's calls", async () => {
    await relay('home', 'cal', 'calendar')
    expect(
      await sh('ws-env run --copy-live ws-service call home:shared/home GET /api/rows'),
    ).toContain('["relayed","Dentist","Swim"]')
  })
})

describe('ws-service use, ls, refresh and remove', () => {
  it('keeps links in ws-services.toml', async () => {
    expect(await sh('ws-service ls')).toContain('No services linked')
    expect(await link()).toContain('Linked calendar to cal:shared/calendar: GET /api/rows, POST')
    await link('cal:shared/calendar', 'family')
    const file = `format = 1

[services."calendar"]
source = "cal:shared/calendar"
routes = ["GET /api/rows", "POST /api/rows"]

[services."family"]
source = "cal:shared/calendar"
routes = ["GET /api/rows", "POST /api/rows"]
`
    expect(await home.files.readText('ws-services.toml')).toBe(file)
    expect(home.uncommitted).toBe(false)
    const { head } = home
    await link()
    expect(home.head).toBe(head)

    await sh('ws-service remove family')
    expect(await sh('ws-service ls')).toContain(
      'calendar cal:shared/calendar ok GET /api/rows, POST /api/rows',
    )
    await sh('ws-service remove calendar')
    expect(await home.files.exists('ws-services.toml')).toBe(false)
    expect(await sh('ws-service remove calendar')).toContain('No service is linked')
  })

  it('shows what changed, and takes it on when asked', async () => {
    await link()
    await put('cal', {
      'app/api/more.js': 'export const GET = () => Response.json(1)',
      'shared/calendar/service.toml': '[service]\nroutes = ["GET /api/rows", "GET /api/more"]',
    })
    expect(await sh('ws-service ls')).toContain(
      'calendar cal:shared/calendar restricted GET /api/rows | available: GET /api/more (ws-service refresh calendar)',
    )
    expect(await link()).toContain('ws-service refresh calendar')
    expect(await sh('ws-service refresh calendar')).toMatch(
      /\+ GET \/api\/more\n- POST \/api\/rows/,
    )
    expect(await sh('ws-service refresh calendar')).toContain('up to date')
    sessions = []
    expect(JSON.parse(await sh('ws-service ls --json'))).toEqual([
      {
        local: 'calendar',
        source: 'cal:shared/calendar',
        routes: ['GET /api/more', 'GET /api/rows'],
        effective: [],
        additions: [],
        status: 'unavailable',
      },
    ])
  })

  it('refuses what it cannot link', async () => {
    expect(await link('home:shared/notes')).toContain("this session's own app")
    expect(await link('cal:shared/none')).toContain('Missing service.toml')
    expect(await link('calendar')).toContain('SESSION:shared/NAME')
    expect(await link('cal:shared/calendar', "'a b'")).toContain('A name is letters')
    await put('trips', offer('calendar'))
    await link()
    expect(await link('trips:shared/calendar')).toContain('Pick another with --as NAME')
    await home.files.write('ws-services.toml', 'mine = 1')
    for (const said of [
      await sh('ws-service ls'),
      await run(`await services.get('a', '/api/b')`),
    ]) {
      expect(said).toContain('ws-services.toml')
    }
    expect(await link()).toContain('Fix or remove the file')
    expect(await home.files.readText('ws-services.toml')).toBe('mine = 1')
  })

  it('reads the file strictly, and back as written', () => {
    const links = new Map([['a.b', { source: 'x:shared/y', routes: ['GET /api/z'] }]])
    const text = formatLinks(links)
    const read = (raw: string) => parseLinks(new TextEncoder().encode(raw))
    expect(read(text)).toEqual(links)
    expect(read(formatLinks(new Map()))).toEqual(new Map())
    for (const [from, to] of [
      ['format = 1', 'format = 2'],
      ['x:shared/y', 'x/y'],
      ['GET /api/z', 'GET /z'],
      ['source', 'from'],
      ['[services', '[other'],
      ['format', '= '],
    ] as const) {
      expect(() => read(text.replace(from, to)), to).toThrow('ws-services.toml')
    }
  })
})

describe('the grant', () => {
  it('is for this toolset alone, and described', async () => {
    const about = (tools: Toolset) => tools.tools.find((t) => t.name === 'run_ts')?.description
    expect(about(toolset())).toContain('services.get(')
    const plain = new Toolset(home)
    expect(about(plain)).not.toContain('services.get(')
    expect(await run(`import { services } from 'host'`, plain)).toContain('services')
    expect((await home.runCode('return typeof services')).value).toBe('undefined')
    const taken = await store.open('taken', { profile: { code, hostObjects: { services: {} } } })
    opened.set('taken', taken)
    expect(() => new Toolset(taken, { services: { sessions: [], open: () => taken } })).toThrow(
      'services',
    )
  })

  it('never hides what a profile already calls services', async () => {
    const theirs = { rows: async () => ['theirs'] }
    const own: Profile[] = [
      { code, hostObjects: { services: theirs } },
      { code, values: { services: 1 } },
    ]
    for (const profile of own) {
      calls = []
      const tools = toolset(
        { environment: { profile: () => profile } },
        { open: (ref) => store.resolve(ref, { profile }) },
      )
      const call = 'ws-service call cal:shared/calendar GET /api/rows'
      expect(await sh(call, tools)).toContain('service request failed')
      expect(calls[0]?.error).toContain("the profile's own `services`")
      expect(await sh('ws-env run run-ts -e 1', tools)).toContain("the profile's own `services`")

      const ws = await store.open('theirs', { profile })
      opened.set('theirs', ws)
      const given = { hostObjects: { services: {} } }
      await expect(ws.runCode('1', given)).rejects.toThrow("the profile's own `services`")
      // and it runs on as before
      expect((await ws.runCode('return typeof services')).value).not.toBe('undefined')
      await ws.close()
      opened.delete('theirs')
    }
  })
})
