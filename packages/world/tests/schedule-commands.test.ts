import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import {
  Sessions,
  Store,
  type Workspace,
  inboxAlerts,
  recoverFires,
  runFire,
  runForked,
  scheduleCommands,
  scheduleStatuses,
  worldTools,
} from '../src/index'
import { newKV } from './backends'

let ws: Workspace
let store: Store
let now: number
let held: string | null
const root = '/jobs'
const profile = {
  commands: scheduleCommands({ hold: () => held }),
  code: { worker: { target: 'node', url: new URL('../dist/worker.node.js', import.meta.url) } },
} as const
const snapshot = () => store.schedules(ws.session, { root })
beforeEach(async () => {
  held = null
  now = Date.parse('2026-12-11T08:00Z') / 1000
  vi.spyOn(Date, 'now').mockImplementation(() => now * 1000)
  store = await Store.open(await newKV())
  ws = await store.open('main', { root, profile })
})
afterEach(async () => {
  vi.restoreAllMocks()
  await ws.close()
})

it('describes only installed commands and commits the working definitions with the shell', async () => {
  expect(worldTools(ws).find((t) => t.name === 'terminal')?.description).toContain('ws-at')
  const help = (await ws.terminal('ws-cron --help')).stdout
  expect(help).toContain('discards')
  expect(help).toContain('ws-cron next NAME [-n N]')
  expect((await ws.terminal('ws-at -h')).stdout).toContain('--late')
  const out = await ws.terminal(
    "mkdir docs && cd docs && ws-cron add --every 5m 'run-ts scripts/check.ts' && ws-cron ls",
  )
  expect(out.exitCode, out.stderr).toBe(0)
  expect(out.stdout).toContain('cron/check.cron')
  expect(out.stdout).toContain('read-only')
  expect(out.stdout).toContain('takes effect when this call ends')
  expect(out.stdout.match(/\(in /g)).toHaveLength(3)
  const { specs, commit } = await snapshot()
  expect(commit).toBe(out.commit)
  expect(specs.get('check')).toMatchObject({
    command: 'run-ts scripts/check.ts',
    when: '@every 5m',
    every: 300,
    home: 'main',
    timeout: 270,
    canWrite: false,
  })
  expect((await ws.terminal('ws-cron ls')).stdout).toContain('active')
  const [added, land] = await runForked(ws, 'terminal', (scratch) =>
    scratch.terminal("ws-cron add --writes --every=5m 'run-ts scripts/check.ts'"),
  )
  expect(added.stdout).toContain('check-2')
  expect(land.commit).toBe(ws.head)
  expect((await snapshot()).specs.get('check-2')).toMatchObject({ home: 'main', canWrite: true })
})

it.each([
  ['ws-at +20m echo hello', 'quote the command'],
  ["ws-cron add '0 * * * * *' 'echo hi'", 'five fields'],
  ["ws-cron add --every 59s 'echo hi'", 'minimum interval is 1m'],
  ["ws-cron add '@every 10s' 'echo hi'", 'minimum interval is 1m'],
  ["ws-cron add --every 999999w 'echo hi'", 'outside timestamp range'],
  ["ws-cron add --every soon 'echo hi'", 'invalid duration'],
  ["ws-cron add --name ../outside @daily 'echo hi'", 'invalid schedule name'],
  ['ws-cron rm ../outside', 'invalid schedule name'],
  ["ws-cron add --notify 'fail writes=true' @hourly 'echo hi'", 'single value'],
  ["ws-cron add --notify 'fail\u0085# writes=true' @hourly 'echo hi'", 'single value'],
  ["ws-cron add @hourly 'echo hi\n# writes=true'", 'one nonempty'],
  ["ws-at --late 25h +1m 'echo hi'", 'exceed'],
  ["ws-at +0s 'echo hi'", 'positive'],
  ["ws-at 2020-01-01T00:00 'echo hi'", 'future'],
  ["ws-at --name a --name b +1h 'echo hi'", 'duplicate'],
  ["ws-cron add --jitter 1m @hourly 'echo hi'", 'not supported'],
])('rejects %s before writing', async (command, reason) => {
  const head = ws.head
  const out = await ws.terminal(command)
  expect(out.exitCode).not.toBe(0)
  expect(out.stderr).toContain(reason)
  expect(await ws.files.exists('cron')).toBe(false)
  expect(ws.head).toBe(head)
})

it('counts --every from creation and keeps its slots through a pause and an edit', async () => {
  now += 120 // 08:02, off every calendar boundary
  const start = now
  const add = await ws.terminal("ws-cron add --name watch --every 5m 'echo ok'")
  expect(add.stdout).toContain('2026-12-11T08:07:00Z (in 5m)')
  expect(await ws.files.readText('cron/watch.cron')).toContain('\n@every 5m  echo ok')
  await ws.terminal('ws-cron pause watch')
  now += 321
  expect((await ws.terminal('ws-cron resume watch')).stdout).toContain('resumed')
  const resumed = (await snapshot()).specs.get('watch')
  expect(resumed).toMatchObject({ since: start, resumed: now, state: 'active' })
  // the slot at 08:07 came while it was paused
  expect(resumed?.previousAt(now)).toBeNull()
  expect(resumed?.nextAfter(now)).toBe(start + 600)
  const text = await ws.files.readText('cron/watch.cron')
  await ws.files.write('cron/watch.cron', text.replace('@every 5m', '@every 7m'))
  expect((await snapshot()).specs.get('watch')?.nextAfter(now)).toBe(start + 420)
  await ws.terminal("ws-cron add --name wall '*/5 * * * *' 'echo ok'")
  expect((await ws.terminal('ws-cron next wall')).stdout).toContain('08:10:00Z')
  await ws.terminal("ws-cron add --name long '@every  90m' 'echo ok'")
  expect((await snapshot()).specs.get('long')).toMatchObject({ when: '@every 1h30m', every: 5400 })
})

it('resolves --until once, preserving it on resume and retaining expired checks', async () => {
  const add = await ws.terminal("ws-cron add --name watch --every 5m --until +12m 'echo ok'")
  expect(add.exitCode, add.stderr).toBe(0)
  expect(add.stdout).toContain('until 2026-12-11T08:12:00Z')
  expect(add.stdout).not.toContain('08:15:')
  expect(await ws.files.readText('cron/watch.cron')).toContain('until=2026-12-11T08:12:00Z')
  now += 60
  expect((await ws.terminal('ws-cron pause watch && ws-cron resume watch')).exitCode).toBe(0)
  expect((await snapshot()).specs.get('watch')?.until).toBe(now + 660)
  now += 660
  expect((await ws.terminal('ws-cron ls')).stdout).toContain('until 2026-12-11T08:12:00Z  done  -')
  expect((await ws.terminal('ws-cron resume watch')).exitCode).toBe(1)
  expect((await ws.terminal('ws-cron run watch')).stdout).toBe('ok\n')
  await ws.terminal("ws-at +1m 'echo hi'")
  expect(await ws.files.exists('cron/watch.cron')).toBe(true)
})

it('uses the job zone for --until and refuses invalid or empty windows atomically', async () => {
  const before = ws.head
  for (const cmd of [
    'ws-cron add --until +0m @hourly',
    'ws-cron add --until +1m @hourly',
    'ws-cron add --until 2026-12-11T09:00Z @hourly',
    'ws-cron add --until bad @hourly',
    'ws-cron add --until +2h --until +3h @hourly',
    'ws-at --until +2h +1m',
  ]) {
    expect((await ws.terminal(`${cmd} 'echo hi'`)).exitCode, cmd).not.toBe(0)
    expect(ws.head).toBe(before)
  }
  await ws.terminal(
    "ws-cron add --name watch --tz America/New_York --until 2026-12-11T05:00 @hourly 'echo hi'",
  )
  expect((await snapshot()).specs.get('watch')?.until).toBe(now + 7200)
  await ws.files.write('cron/bad.cron', '# until=+2h\n@daily echo hi')
  await ws.files.write('cron/once.cron', '# until=2026-12-11T11:00Z\n@at 2026-12-11T09:00Z echo hi')
  expect((await snapshot()).errors.size).toBe(2)
})

it('previews the working calendar after since without executing or committing it', async () => {
  await ws.terminal("ws-cron add --name job @daily 'touch ran'")
  const head = ws.head
  ws.autocommit = false
  await ws.files.write('cron/job.cron', '# home=main since=2026-12-11T10:00Z\n@hourly touch ran')
  expect((await ws.terminal('ws-cron next job')).stdout).toBe(
    'job  UTC  pending commit\n2026-12-11T11:00:00Z\n2026-12-11T12:00:00Z\n2026-12-11T13:00:00Z\n',
  )
  expect((await ws.terminal('ws-cron ls')).stdout).toContain('pending commit  2026-12-11T11:00:00Z')
  expect((await ws.terminal('ws-cron next job -n 100')).stdout.trim().split('\n')).toHaveLength(101)
  expect(await ws.files.exists('ran')).toBe(false)
  expect(ws.head).toBe(head)
  expect((await scheduleStatuses(ws, { now })).schedules.get('job')?.spec.when).toBe('@daily')
})

it('rejects malformed previews and reports missing or invalid working definitions', async () => {
  await ws.files.write('cron/job.cron', '@oops echo bad')
  for (const args of [
    '',
    'job extra',
    'job -n',
    'job -n 1 -n 2',
    'job --failed',
    ...['0', '101', '-1', '+1', '1.5', '0x5', '1e1', 'NaN'].map((n) => `job -n ${n}`),
  ]) {
    const result = await ws.terminal(`ws-cron next ${args}`)
    expect(result.exitCode, args).toBe(2)
    expect(result.stdout).toBe('')
  }
  expect((await ws.terminal('ws-cron next ../job')).stderr).toContain('invalid schedule name')
  expect((await ws.terminal('ws-cron next missing')).stderr).toContain('no schedule')
  expect((await ws.terminal('ws-cron next job')).stderr).toContain('unknown cron macro')
})

it('shows one-shot calendar times only before their due time and hides live claims', async () => {
  await ws.terminal("ws-at --name once --tz Europe/Berlin +1m 'ws-cron ls && ws-cron next once'")
  expect((await ws.terminal('ws-cron next once')).stdout).toBe(
    'once  Europe/Berlin  active\n2026-12-11T09:01:00+01:00\n',
  )
  now += 60
  expect((await ws.terminal('ws-cron next once')).stdout).toBe('once  Europe/Berlin  active\n-\n')
  const result = await runFire(ws, 'once')
  expect(result.outputTail).toContain('  running  -  ')
  expect(result.outputTail).toContain('once  Europe/Berlin  running\n-')
  expect((await ws.terminal('ws-cron next once')).stdout).toBe('once  Europe/Berlin  done\n-\n')
  expect((await ws.terminal('ws-at -l')).stdout).toContain('  done  -  ')
})

it('orders catch-up before limiting and uses the working zone or UTC for retained history', async () => {
  await ws.files.write(
    'cron/job.cron',
    '# home=main since=2020-01-01T00:00Z\n@hourly echo "$CRON_DUE"',
  )
  await runFire(ws, 'job', { now })
  await runFire(ws, 'job', { now, due: now - 3600 })
  ws.autocommit = false
  await ws.files.write(
    'cron/job.cron',
    '# home=main since=2020-01-01T00:00Z tz=Europe/Berlin\n@hourly echo hi',
  )
  const listing = await ws.terminal('ws-cron ls')
  expect(listing.stdout).toContain('TODAY(UTC)')
  expect(listing.stdout).toContain('2026-12-11T09:00:00+01:00 ok')
  expect(listing.stdout).toContain('[2026-12-11T08:00:00Z]')
  const latest = await ws.terminal('ws-cron log job -n 1')
  expect(latest.stdout).toContain('2026-12-11T09:00:00+01:00  ok')
  expect(latest.stdout).not.toContain('2026-12-11T08:00:00+01:00')
  await ws.files.write('cron/job.cron', '# tz=Europe/Berlin\n@bogus echo bad')
  expect((await ws.terminal('ws-cron log job -n 1')).stdout).toContain('2026-12-11T08:00:00Z  ok')
  await ws.terminal('ws-cron rm job')
  expect((await ws.terminal('ws-cron log job -n 1')).stdout).toContain('2026-12-11T08:00:00Z  ok')
})

it('reports host holds, pauses and adopts without modifying the original', async () => {
  held = 'paused by person'
  const out = await ws.terminal(
    "ws-cron add --name label @daily 'echo hello' && ws-cron pause label && ws-cron ls",
  )
  expect(out.stdout).toContain('held: paused by person')
  expect(out.stdout).toContain('paused (held: paused by person)  -  ')
  expect((await ws.terminal('ws-cron next label -n 1')).stdout).toBe(
    'label  UTC  paused (held: paused by person)\n2026-12-12T00:00:00Z\n',
  )
  expect((await ws.terminal('ws-cron resume label')).stderr).toContain(held)
  expect((await ws.terminal('ws-cron run label')).stdout).toBe('hello\n')
  held = null
  expect((await ws.terminal('ws-cron resume label')).stdout).toContain('resumed')
  const original = (await snapshot()).specs.get('label')
  const child = await ws.fork('copy')
  try {
    now += 100
    expect((await child.terminal('ws-cron ls')).stdout).toContain('not enabled here  -  ')
    expect((await child.terminal('ws-cron next label -n 1')).stdout).toBe(
      'label  UTC  not enabled here\n2026-12-12T00:00:00Z\n',
    )
    expect((await child.terminal('ws-cron resume label')).stdout).toContain('adopted')
    expect((await store.schedules('copy', { root })).specs.get('label')).toMatchObject({
      home: 'copy',
      since: now,
      state: 'active',
    })
    expect((await snapshot()).specs.get('label')?.revision).toBe(original?.revision)
  } finally {
    await child.close()
  }
})

it('keeps comments and commands intact and lists and removes invalid files', async () => {
  await ws.files.write('cron/hand.cron', '# Keep me\n# notify=none\n@daily   echo test\n')
  await ws.files.write('cron/bad.cron', '@oops echo bad')
  expect((await ws.terminal('ws-cron ls')).stdout).toContain('invalid: unknown cron macro')
  const out = await ws.terminal('ws-cron resume hand && ws-cron pause hand && ws-cron rm bad')
  expect(out.exitCode, out.stderr).toBe(0)
  expect(await ws.files.readText('cron/hand.cron')).toContain('# Keep me\n@daily   echo test')
  expect((await snapshot()).specs.get('hand')).toMatchObject({
    home: 'main',
    paused: true,
    notify: 'none',
  })
  expect((await snapshot()).errors.size).toBe(0)
})

it('handles relative and absolute one-shots, expiry, removal and name reuse', async () => {
  const out = await ws.terminal(
    "ws-at --tz Europe/Berlin --name short --late 30s +20s 'echo later' && ws-at --tz Europe/Berlin 2026-12-11T12:00 'echo later'",
  )
  expect(out.stdout).toContain('2026-12-11T09:00:20+01:00')
  expect(out.stdout).toContain('12:00:00+01:00')
  expect((await snapshot()).specs.get('short')).toMatchObject({
    at: now + 20,
    timeout: 3600,
    late: 30,
  })
  now += 51
  expect((await ws.terminal('ws-at -l')).stdout).toContain('done')
  await ws.terminal("ws-cron add --name daily @daily 'echo check'")
  expect((await snapshot()).specs.has('short')).toBe(false)
  expect((await ws.terminal('ws-at -r daily')).exitCode).toBe(1)
  expect((await ws.terminal('ws-at -r at-20261211120000')).exitCode).toBe(0)
  expect((await ws.terminal('ws-at -l')).stdout).toContain('no one-shot')
  await ws.terminal("ws-at --name short +1m 'echo soon'")
  now += 60
  expect((await runFire(ws, 'short')).state).toBe('ok')
  expect((await ws.terminal('ws-at -l')).stdout).toContain('done')
  expect((await ws.terminal("ws-at --name short +1m 'echo again'")).exitCode).toBe(0)
})

it.each([true, false])(
  'tests staged files on a disposable branch with autocommit %s',
  async (autocommit) => {
    await ws.files.write('old', 'remove me')
    const head = ws.head
    ws.autocommit = autocommit
    const result = await ws.terminal(
      `rm old && echo hello > fresh && ws-cron add --name check @hourly 'cat fresh && echo "$CRON_ID" && echo scratch > trial && ws-wake "note" && false | true' && ws-cron run check`,
    )
    expect(result.stdout, result.stderr).toContain('hello\ncheck')
    expect(result.exitCode).toBe(1)
    expect(await ws.files.exists('old')).toBe(false)
    expect(await ws.files.exists('trial')).toBe(false)
    expect(await ws.inbox().pending()).toEqual([])
    expect((await ws.terminal('ws-cron log check')).stdout).toContain('no fires')
    expect(await store.sessions()).toEqual(['main'])
    expect((await snapshot()).specs.has('check')).toBe(autocommit)
    expect(ws.head === head).toBe(!autocommit)
    expect(ws.uncommitted).toBe(!autocommit)
  },
)

it('tests read-only schedules with staged input and enforces fire restrictions', async () => {
  const out = await ws.terminal(
    "echo hello > fresh && ws-cron add --name check --every 5m 'cat fresh && echo no > wrote' && ws-cron run check",
  )
  expect(out.stdout).toContain('hello')
  expect(out.stderr).toMatch(/read.only|EROFS/i)
  expect(await ws.files.exists('wrote')).toBe(false)
  const bad = await ws.terminal(
    "ws-cron add --name other @daily 'rm cron/check.cron' && ws-cron run other",
  )
  expect(bad.stderr).toContain('only remove its own')
  expect(await ws.files.exists('cron/check.cron')).toBe(true)
})

it('keeps fire history after removal, filters before limiting, and deduplicates a recovered alert', async () => {
  await ws.terminal("ws-cron add --name job @hourly 'echo bad && false'")
  const inbox = ws.inbox()
  const sink = inboxAlerts(inbox)
  const failed = await runFire(ws, 'job', {
    manual: true,
    alert: async (alert) => {
      await sink(alert)
      throw new Error('crash before acknowledgement')
    },
  })
  expect(failed.state).toBe('failed')
  expect(await inbox.drain()).toEqual([])
  expect(await inbox.drainOpening()).toMatchObject([
    { origin: 'job', label: 'ws-cron', hold: true },
  ])
  await inbox.settle()
  const reopened = store.inbox('main', { root })
  try {
    expect(await recoverFires(store, 'main', { alert: inboxAlerts(reopened) })).toBe(false)
  } finally {
    reopened.close()
  }
  expect(await inbox.drainOpening()).toEqual([])
  now++
  await ws.terminal("ws-cron rm job && ws-cron add --name job @hourly 'echo good && ws-wake hello'")
  expect((await runFire(ws, 'job', { manual: true, alert: sink })).wake).toBe(true)
  expect(await inbox.drainOpening()).toMatchObject([
    { origin: 'job', label: 'ws-wake', text: 'hello' },
  ])
  expect((await ws.terminal('ws-cron ls')).stdout).toContain('1 ok, 1 failed')
  await ws.terminal('ws-cron rm job')
  const log = await ws.terminal('ws-cron log job -n 1 --failed')
  expect(log.stdout).toContain('bad')
  expect(log.stdout).not.toContain('good')
  expect(log.stdout).toContain(failed.base)
  expect((await ws.terminal('ws-cron log job -n 1')).stdout).toContain('good')
})

it('refuses scheduling from scheduled calls, tests and reopened delegates', async () => {
  await ws.terminal("ws-cron add --name job @daily 'ws-cron ls && ws-cron run job'")
  const out = await ws.terminal('ws-cron run job')
  expect(out.stdout).toContain('active')
  expect(out.stderr).toContain('inside a schedule run')
  const fired = await runFire(ws, 'job', { manual: true })
  expect(fired.outputTail).toContain('inside a schedule run')
  const sessions = new Sessions(ws, { run: async () => 'ok' }, { inbox: ws.inbox() })
  await sessions.ask('test', { name: 'a.b', wait: true })
  const child = await store.open('main.a.b', { root, profile })
  try {
    for (const command of [
      "ws-at +1m 'echo hi'",
      'ws-at -r job',
      "ws-cron add @daily 'echo hi'",
      'ws-cron pause job',
      'ws-cron resume job',
      'ws-cron rm job',
      'ws-cron run job',
    ]) {
      expect((await ws.terminal(command, { scheduled: true })).stderr).toContain(
        'inside a schedule run',
      )
      expect((await child.terminal(command)).stderr).toContain('delegates')
    }
    expect((await child.terminal('ws-cron ls')).exitCode).toBe(0)
    expect((await child.terminal('ws-cron next job')).exitCode).toBe(0)
    const [forked] = await runForked(child, 'terminal', (scratch) =>
      scratch.terminal('ws-cron resume job'),
    )
    expect(forked.stderr).toContain('delegates')
    await child.files.write(
      'cron/child.cron',
      `# home=${child.session} since=2020-01-01T00:00Z\n@daily echo hi`,
    )
    expect((await runFire(child, 'child', { manual: true })).error).toContain('delegate')
  } finally {
    await child.close()
    await sessions.close()
  }
})

it('tests and dispatches the same TypeScript one-shot with a final wake', async () => {
  await ws.files.write(
    'check.ts',
    "console.log(env.CRON_ID); await fs.write('report', env.CRON_DUE)",
  )
  const add = await ws.terminal(
    `ws-at --name reminder +1m 'run-ts check.ts | ws-wake - && rm cron/reminder.cron'`,
  )
  expect(add.exitCode, add.stderr).toBe(0)
  const trial = await ws.terminal('ws-cron run reminder')
  expect(trial.exitCode, trial.stderr).toBe(0)
  expect(trial.commit).toBeNull()
  expect(await ws.files.exists('cron/reminder.cron')).toBe(true)
  expect(await ws.files.exists('report')).toBe(false)
  expect(await ws.inbox().pending()).toEqual([])
  now += 60
  const result = await runFire(ws, 'reminder', { alert: inboxAlerts(ws.inbox()) })
  expect(result.state, result.outputTail).toBe('ok')
  expect(result.wake).toBe(true)
  expect(await ws.files.readText('report')).toBe('2026-12-11T08:01:00Z')
  expect((await snapshot()).specs.size).toBe(0)
  expect(await ws.inbox().drainOpening()).toMatchObject([
    { origin: 'reminder', final: true, text: 'reminder\n' },
  ])
})

it('cleans up after a marker write fails and leaves name collisions alone', async () => {
  const sessions = new Sessions(ws, { run: async () => 'ok' }, { inbox: ws.inbox() })
  const candidate = 'main.test'
  const calls = store.calls(candidate)
  vi.spyOn(calls.records, 'change').mockRejectedValueOnce(new Error('write failed'))
  const original = store.calls.bind(store)
  vi.spyOn(store, 'calls').mockImplementation((name, opts) =>
    name === candidate ? calls : original(name, opts),
  )
  try {
    await expect(sessions.ask('go', { name: 'test' })).rejects.toThrow('write failed')
    expect(await store.exists(candidate)).toBe(false)
    const own = await store.open(candidate, { root, profile })
    try {
      await own.files.write('keep', 'mine')
      await expect(sessions.ask('go', { name: 'test' })).rejects.toThrow('already exists')
      expect(await store.exists(candidate)).toBe(true)
      expect(await own.files.readText('keep')).toBe('mine')
    } finally {
      await own.close()
    }
  } finally {
    await sessions.close()
  }
})

it('deleting a delegate drops its durable marker before a name is reused', async () => {
  const calls = store.calls(ws.session)
  const sessions = new Sessions(ws, { run: async () => 'ok' }, { inbox: ws.inbox(), calls })
  try {
    await sessions.ask('go', { name: 'test', wait: true })
    const legacy = store.calls('main.test')
    try {
      await legacy.records.change((rows) => {
        rows.delegate = false
        return { result: undefined }
      })
    } finally {
      legacy.close()
    }
    const old = await store.open('main.test', { root, profile })
    try {
      expect((await old.terminal('ws-cron run check')).stderr).toContain('delegates')
    } finally {
      await old.close()
    }
  } finally {
    await sessions.close()
    calls.close()
  }
  await store.delete('main.test')
  const fresh = await store.open('main.test', { root, profile })
  try {
    const out = await fresh.terminal("ws-at +1m 'echo hi'")
    expect(out.exitCode, out.stderr).toBe(0)
  } finally {
    await fresh.close()
  }
})
