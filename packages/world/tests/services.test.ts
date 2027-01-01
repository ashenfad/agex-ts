/**
 * Calling another session's app: handlers run in a Node worker from the
 * built `dist/worker.node.js` (build the package before testing).
 */

import { setTimeout as sleep } from 'node:timers/promises'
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
  hostFactory,
} from '../src/index'
import { exportedNames } from '../src/kernel/modules'
import { newKV } from './backends'

const code = { worker: { url: new URL('../dist/worker.node.js', import.meta.url) } }

const EVENTS = `import { db } from 'host'
import { titled } from '../lib/calendar.js'

export async function GET(request) {
  const day = new URL(request.url).searchParams.get('day')
  return Response.json({ events: titled(await db.events(day)) })
}

export async function POST(request) {
  const { title, day } = await request.json()
  if (!title) return Response.json({ error: 'private detail' }, { status: 422 })
  return Response.json(await db.add(title, day), { status: 201 })
}

export const DELETE = async () => new Response(null, { status: 204 })
`
const CALENDAR = {
  'app/api/events.js': EVENTS,
  'app/lib/calendar.js': 'export const titled = (rows) => rows.map((row) => row.title)\n',
  'shared/calendar/ABOUT.md': '# Calendar\n\nThe family calendar.\n',
  'shared/calendar/service.toml':
    '[service]\nroutes = ["GET /api/events", "POST /api/events", "DELETE /api/events"]\n',
}
const SOURCE = 'cal:shared/calendar'

let store: Store
let calendar: Workspace
let home: Workspace
let rows: { title: string; day: string }[]
let calls: ServiceCall[]
const opened: Workspace[] = []

/** What the calendar's own session gives its code. */
const profile: Profile = {
  code,
  hostObjects: {
    db: hostFactory((ws) => ({
      events: async (day: string | null) => rows.filter((row) => !day || row.day === day),
      add: async (title: string, day: string) => {
        rows.push({ title, day })
        return { by: ws.session, title }
      },
      hang: () => new Promise(() => undefined),
    })),
  },
}

async function put(ws: Workspace, files: Record<string, string>) {
  for (const [path, text] of Object.entries(files)) await ws.files.write(path, text)
  await ws.commit()
}

beforeEach(async () => {
  store = await Store.open(await newKV())
  calendar = await store.open('cal', { profile })
  home = await store.open('home', { profile: { code } })
  opened.push(calendar, home)
  rows = [
    { title: 'Dentist', day: 'mon' },
    { title: 'Swim', day: 'tue' },
  ]
  calls = []
  await put(calendar, CALENDAR)
})
afterEach(async () => {
  for (const ws of opened.splice(0)) await ws.close()
})

function toolset(services: Partial<ServiceOptions> = {}, more: ToolOptions = {}, ws = home) {
  return new Toolset(ws, {
    services: {
      sessions: ['cal'],
      open: (ref) => store.resolve(ref, { profile }),
      onCall: (call) => calls.push(call),
      ...services,
    },
    ...more,
  })
}

/** What a command printed, as the workspace gave it. */
async function sh(command: string, tools = toolset(), signal?: AbortSignal) {
  const { ws } = tools
  const terminal = ws.terminal
  let shown: Awaited<ReturnType<Workspace['terminal']>> | undefined
  ws.terminal = async (...args) => {
    shown = await terminal.apply(ws, args)
    return shown
  }
  try {
    const tool = tools.tools.find((t) => t.name === 'terminal') as Tool
    await tool.call({ command }, signal ? { signal } : {})
  } finally {
    ws.terminal = terminal
  }
  return shown as NonNullable<typeof shown>
}
const call = (rest: string, ...more: [Toolset?, AbortSignal?]) =>
  sh(`ws-service call ${SOURCE} ${rest}`, ...more)

describe('ws-service call', () => {
  it("answers from the app's own data, and changes it", async () => {
    const before = calendar.head
    const monday = await call("GET '/api/events?day=mon'")
    expect(monday).toMatchObject({ exitCode: 0, stdout: '{"events":["Dentist"]}\n' })

    const added = await call(`POST /api/events --json '{"title":"Lunch","day":"mon"}'`)
    expect(JSON.parse(added.stdout)).toEqual({ by: 'cal', title: 'Lunch' })
    expect((await call("get '/api/events?day=mon'")).stdout).toBe(
      '{"events":["Dentist","Lunch"]}\n',
    )
    // no turn, note or commit in the session that answered
    expect(await store.inbox('cal').pending()).toEqual([])
    expect(await store.repo.branches.get('cal')).toBe(before)
    expect(calls[1]).toMatchObject({
      caller: 'home',
      source: SOURCE,
      route: 'POST /api/events',
      commit: before,
      outcome: 'ok',
      status: 201,
      error: null,
    })
  })

  it('takes a body from a file, and an answer with no body as null', async () => {
    await home.files.write('event.json', '{"title":"Bob\'s party","day":"wed"}')
    expect((await call('POST /api/events --json @event.json')).exitCode).toBe(0)
    expect(rows.at(-1)?.title).toBe("Bob's party")
    expect((await call('DELETE /api/events')).stdout).toBe('null\n')
  })

  it('reads the latest commit, and TypeScript', async () => {
    await calendar.files.remove('app/api/events.js')
    await put(calendar, {
      'app/api/events.ts':
        'export async function GET(_: Request): Promise<Response> { return Response.json([1 as number]) }',
      'shared/calendar/service.toml': '[service]\nroutes = ["GET /api/events"]',
    })
    expect((await call('GET /api/events')).stdout).toBe('[1]\n')
  })

  it('says only that a handler failed, and tells the host why', async () => {
    const refused = await call(`POST /api/events --json '{}'`)
    expect(refused).toMatchObject({
      exitCode: 1,
      stdout: '',
      stderr: expect.stringContaining('service request failed (HTTP 422)'),
    })
    expect(refused.stderr).not.toContain('private')

    const answers = {
      'throw new Error("private")': ['(HTTP 500)', 'private'],
      'return { events: [] }': ['(HTTP 500)', 'must return a Response'],
      'return new Response("private")': ['service request failed', 'not JSON'],
      'return Response.json("x".repeat(2 ** 20))': ['(HTTP 500)', 'more than 1 MiB'],
    }
    for (const [body, [shown, told]] of Object.entries(answers)) {
      await put(calendar, {
        'app/api/events.js': `${EVENTS.replace(/GET\(request\) \{/, `GET(request) { ${body}`)}`,
      })
      const out = await call('GET /api/events')
      expect(out.exitCode, body).toBe(1)
      expect(out.stderr, body).toContain(shown)
      expect(out.stderr, body).not.toContain('private')
      expect(calls.at(-1)?.error, body).toContain(told)
    }
  })

  it("can't change the files of the session it asks", async () => {
    await put(calendar, {
      'app/api/events.js': `${EVENTS}
import { fs } from 'host'
export async function PUT() { await fs.write('/workspace/x', 'x'); return Response.json(1) }`,
      'shared/calendar/service.toml': '[service]\nroutes = ["PUT /api/events"]',
    })
    expect((await call('PUT /api/events')).stderr).toContain('(HTTP 500)')
    expect(calls[0]?.error).toMatch(/read-only/i)
  })

  it('calls only what is offered, by sessions it was granted', async () => {
    const all = 'GET /api/events, POST /api/events'
    await put(calendar, {
      'app/api/_remind.js': 'export const POST = () => Response.json(1)',
      'app/api/admin.js': 'export const GET = () => Response.json(1)',
      'shared/calendar/service.toml': `[service]\nroutes = ["GET /api/events", "POST /api/events"]`,
    })
    for (const route of [
      'GET /api/admin',
      'POST /api/_remind',
      'PUT /api/events',
      'GET /api/../api/events',
      'GET /api/events/',
      "GET '/api/events#x'",
    ]) {
      const out = await call(route)
      expect(out.exitCode, route).toBe(1)
      expect(out.stderr, route).toContain('unknown route')
    }
    expect((await call('GET /api/admin')).stderr).toContain(`${SOURCE} offers ${all}`)

    let sessions: string[] = []
    const tools = toolset({ sessions: () => sessions })
    expect((await call('GET /api/events', tools)).stderr).toContain('service unavailable')
    sessions = ['cal', 'gone', 'home']
    expect((await call('GET /api/events', tools)).exitCode).toBe(0)
    const at = (source: string) => sh(`ws-service call ${source} GET /api/events`, tools)
    expect((await at('gone:shared/calendar')).stderr).toContain('service unavailable')
    expect((await at('home:shared/calendar')).stderr).toContain("this session's own app")
    expect((await at('cal:shared/other')).stderr).toContain('Missing service.toml')
    expect((await at('calendar')).stderr).toContain('SESSION:shared/NAME')
    expect(calls).toHaveLength(1)
  })

  it('refuses a body it cannot send', async () => {
    expect((await call(`GET /api/events --json '{}'`)).stderr).toContain('GET takes a query')
    expect((await call('POST /api/events --json {')).stderr).toContain('Invalid --json')
    expect((await call('POST /api/events --json @none')).stderr).toContain('Cannot read')
    expect((await call('POST /api/events --body x')).stderr).toContain('usage:')
    expect(rows).toHaveLength(2)
  })

  it('stops at its deadline, and when the call is stopped', async () => {
    await put(calendar, {
      'app/api/events.js': EVENTS.replace(
        'GET(request) {',
        'GET(request) { await db.hang()',
      ).replace('POST(request) {', 'POST(request) { for (;;);'),
    })
    const quick = toolset({ timeout: 0.5 })
    for (const route of ['GET /api/events', 'POST /api/events']) {
      const out = await call(route, quick)
      expect(out.stderr, route).toContain('deadline exceeded, outcome unknown')
      expect(calls.at(-1)).toMatchObject({ outcome: 'timeout', status: null })
    }
    // the session is closed even when it opens too late
    let late: Workspace | undefined
    const slow = toolset({
      timeout: 0.05,
      open: async (ref) => {
        await sleep(150)
        late = await store.resolve(ref, { profile })
        return late
      },
    })
    expect((await call('GET /api/events', slow)).stderr).toContain('deadline exceeded')
    await expect.poll(() => late?.closed).toBe(true)

    const stop = new AbortController()
    const running = call('GET /api/events', toolset(), stop.signal)
    setTimeout(() => stop.abort(), 200)
    expect((await running).exitCode).toBe(130)
    expect(calls.at(-1)?.outcome).toBe('cancelled')
  })

  it('refuses a session opened anywhere but at the commit it checked', async () => {
    const live = toolset({ open: () => store.open('cal', { profile }) })
    expect((await call('GET /api/events', live)).stderr).toContain('service request failed')
    expect(calls[0]?.error).toContain(`must open cal@${calendar.head}`)
  })

  it('is granted to nobody else', async () => {
    expect((await home.terminal('ws-service --help')).exitCode).toBe(127)
    expect(() => toolset({ timeout: 0 })).toThrow('positive')
    expect(() => toolset({ sessions: 'cal' as never })).toThrow('list')
    const described = (tools: Toolset) =>
      tools.tools.find((t) => t.name === 'terminal')?.description
    expect(described(toolset())).toContain('ws-service call')
    expect(described(new Toolset(home))).not.toContain('ws-service')
  })
})

describe('ws-service check', () => {
  const check = async (files: Record<string, string>) => {
    await put(home, files)
    return sh('ws-service check calendar')
  }

  it('looks over what is written, before it is committed', async () => {
    const out = await check(CALENDAR)
    expect(out.exitCode).toBe(0)
    expect(out.stdout).toContain('DELETE /api/events\nGET /api/events\nPOST /api/events\n')
    expect(out.stdout).toContain('Commit with ws-git')
    const now = await sh(
      `echo '[service]' > shared/calendar/service.toml; ws-service check calendar`,
    )
    expect(now.stderr).toContain('Expected 1 to 128 routes')
  })

  it('names every problem', async () => {
    const wrong = (routes: string) => check({ ...CALENDAR, 'shared/calendar/service.toml': routes })
    const bad = await wrong(
      `[service]\nroutes = ["GET /api/gone", "PATCH /api/events", "GET /api/_x", "get /api/events", 3]\nname = "x"`,
    )
    expect(bad.exitCode).toBe(1)
    for (const said of [
      'GET /api/gone: missing handler module',
      'PATCH /api/events: missing export PATCH',
      'routes[2] "GET /api/_x": expected METHOD /api/NAME',
      'routes[3] "get /api/events"',
      'routes[4]: expected',
      'Only [service] with routes',
    ]) {
      expect(bad.stderr).toContain(said)
    }
    expect((await wrong('routes = [')).stderr).toContain('Invalid TOML')
    expect((await wrong('[other]')).stderr).toContain('Expected [service]')
    expect(
      (await wrong(`[service]\nroutes = ["GET /api/events","GET /api/events"]`)).stderr,
    ).toContain('Duplicate route')
    expect((await check({ ...CALENDAR, 'shared/calendar/ABOUT.md': ' ' })).stderr).toContain(
      'Missing ABOUT.md',
    )
    expect((await sh('ws-service check other')).stderr).toContain('Missing service.toml')
  })

  it('reads the exports a module names', async () => {
    const names = await exportedNames(`
export async function GET() {}
export const POST = 1; export let other
export { a as PUT, DELETE }
export { PATCH } from './x.js'
// export function HEAD() {}
const text = \`
export function OPTIONS() {}
\`
`)
    expect([...names].sort()).toEqual(['DELETE', 'GET', 'PATCH', 'POST', 'PUT', 'other'])
  })

  it('recognizes later routes in one variable declaration', async () => {
    const names = await exportedNames(`
export const GET: Handler<A, B> = make('a', 'b'),
  /* route two */ POST = (req, context) => ({ req, context })
const other = 1, DELETE = 2
`)
    expect([...names].sort()).toEqual(['GET', 'POST'])
  })
})

describe('routes in the directory', () => {
  const peers = { sessionDirectory: () => [{ session: 'cal', title: 'Calendar' }] }

  it('are listed for an agent that can call them', async () => {
    await put(calendar, { 'shared/kit/ABOUT.md': 'A library.', 'shared/odd/ABOUT.md': 'Odd.' })
    await put(calendar, { 'shared/odd/service.toml': 'routes' })
    const tools = toolset({}, peers)
    expect((await sh('ws-sessions directory', tools)).stdout.split('\n').slice(1)).toEqual([
      '  cal:shared/calendar "The family calendar." DELETE /api/events, GET /api/events, POST /api/events',
      '  cal:shared/kit "A library."',
      '  cal:shared/odd "Odd."',
      '',
    ])
    const [row] = JSON.parse((await sh('ws-sessions directory --json', tools)).stdout)
    expect(row.offers.map((offer: { routes: string[] }) => offer.routes.length)).toEqual([3, 0, 0])

    const without = await sh('ws-sessions directory --json', new Toolset(home, peers))
    expect(JSON.parse(without.stdout)[0].offers[0]).not.toHaveProperty('routes')
  })
})
