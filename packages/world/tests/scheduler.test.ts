import { afterEach, expect, it, vi } from 'vitest'
import {
  type Profile,
  type ScheduledFire,
  Scheduler,
  Store,
  type Workspace,
  fireId,
  runFire,
  scheduleStatuses,
} from '../src/index'
import { newKV } from './backends'

const due = Date.parse('2026-01-01T00:00:00Z') / 1000
const once = '@at 2026-01-01T00:00:00Z'
const opened: Workspace[] = []
async function open(store: Store, session = 'main', profile: Profile = {}) {
  const ws = await store.open(session, { profile, root: '/jobs' })
  opened.push(ws)
  return ws
}
async function setup(profile: Profile = {}) {
  const kv = await newKV()
  const store = await Store.open(kv)
  const ws = await open(store, 'main', profile)
  return { kv, store, ws }
}
function write(
  ws: Workspace,
  name: string,
  command = 'echo ok',
  when = '* * * * *',
  options = '',
  home = ws.session,
) {
  return ws.files.write(
    `cron/${name}.cron`,
    `# home=${home} since=2020-01-01T00:00Z ${options}\n${when} ${command}\n`,
  )
}
function results(fires: ScheduledFire[]) {
  return Promise.all(fires.map((f) => f.result))
}
function gate() {
  let release!: () => void
  const pending = new Promise<void>((resolve) => {
    release = resolve
  })
  return { pending, release }
}
afterEach(async () => {
  vi.restoreAllMocks()
  for (const ws of opened.splice(0)) await ws.close()
})

it('skips catch-up when reopened at or after the exclusive end', async () => {
  const { ws, kv } = await setup()
  await write(ws, 'watch', 'touch ran', '*/5 * * * *', 'writes=true until=2026-01-01T00:02Z')
  const first = new Scheduler([ws])
  expect(await first.tick(due - 60)).toEqual([])
  await first.close()
  const other = await open(await Store.open(kv))
  const clock = new Scheduler([other])
  expect(await clock.tick(due + 120)).toEqual([])
  expect(await clock.tick(due + 180)).toEqual([])
  const status = (await scheduleStatuses(other, { now: due + 120 })).schedules.get('watch')
  expect(status).toMatchObject({ state: 'done', nextDue: null, history: [] })
  expect(await runFire(other, 'watch', { due, now: due + 120 })).toMatchObject({
    state: 'skipped',
    wake: false,
    error: 'schedule has expired',
  })
  expect(await other.files.exists('ran')).toBe(false)
  expect(await other.inbox().pending()).toEqual([])
  await clock.close()
})

it('runs an elapsed interval on its own grid, before and after a resume', async () => {
  const { ws } = await setup()
  const file = (options: string) =>
    ws.files.write(
      'cron/poll.cron',
      `# home=main since=2026-01-01T00:02Z ${options}\n@every 7m echo ok\n`,
    )
  await file('')
  const clock = new Scheduler([ws])
  const fired = async (now: number) => (await clock.tick(now)).map((f) => [f.name, f.due - due])
  expect(await fired(due + 120)).toEqual([])
  expect(await fired(due + 539)).toEqual([])
  expect(await fired(due + 540)).toEqual([['poll', 540]])
  expect(await fired(due + 541)).toEqual([])
  // paused over the slot at 00:16, resumed at 00:17
  await file('paused=true')
  expect(await fired(due + 960)).toEqual([])
  await file('resumed=2026-01-01T00:17Z')
  expect(await fired(due + 1020)).toEqual([])
  expect(await fired(due + 1380)).toEqual([['poll', 1380]])
  await clock.close()
})

it('rechecks the cutoff after a delayed admission and a concurrent edit', async () => {
  const { ws } = await setup()
  const now = vi.spyOn(Date, 'now').mockReturnValue(due * 1000)
  for (const name of ['slow', 'edited']) {
    await write(ws, name, 'touch ran', '@hourly', 'until=2026-01-01T00:02Z')
    let checks = 0
    now.mockReturnValue(due * 1000)
    const result = await runFire(ws, name, {
      due,
      hold: async () => {
        if (++checks === 2) {
          if (name === 'slow') now.mockReturnValue((due + 120) * 1000)
          else await write(ws, name, 'touch ran', '@hourly', 'until=2026-01-01T00:00Z')
        }
        return null
      },
    })
    expect(result).toMatchObject({ state: 'skipped', error: 'schedule has expired' })
    expect(await ws.files.exists('ran')).toBe(false)
  }
})

it('lets an admitted run finish and keeps its claim when the end is extended', async () => {
  const started = gate()
  const blocked = gate()
  const { ws } = await setup({
    commands: {
      block: async () => {
        started.release()
        await blocked.pending
      },
    },
  })
  const job = (end: string) =>
    write(ws, 'watch', 'block && echo ok >> result', '@hourly', `until=${end}`)
  await job('2026-01-01T00:02Z')
  const clock = new Scheduler([ws])
  await clock.tick(due - 10)
  const fires = await clock.tick(due)
  try {
    await started.pending
    expect(await clock.tick(due + 120)).toEqual([])
    expect((await scheduleStatuses(ws, { now: due + 120 })).schedules.get('watch')).toMatchObject({
      state: 'running',
      nextDue: null,
    })
  } finally {
    blocked.release()
  }
  expect(await results(fires)).toMatchObject([{ state: 'ok' }])
  expect((await scheduleStatuses(ws, { now: due + 120 })).schedules.get('watch')?.state).toBe(
    'done',
  )
  await job('2026-01-01T02:02Z')
  expect((await runFire(ws, 'watch', { now: due + 120, due })).state).toBe('duplicate')
  expect(await results(await clock.tick(due + 3600))).toMatchObject([{ state: 'ok' }])
  expect(await ws.files.readText('result')).toBe('ok\nok\n')
  await clock.close()
})

it('uses committed definitions, keeps unrelated edits cheap and observes a new schedule at the next tick', async () => {
  const { store, ws } = await setup()
  await write(ws, 'watch', 'echo old', '@daily')
  const reads = vi.spyOn(store, 'schedules')
  const clock = new Scheduler([ws, ws])
  expect(await clock.tick(due - 10)).toEqual([])
  await ws.files.write('unrelated', 'hi')
  expect(await clock.tick(due - 5)).toEqual([])
  expect(reads).toHaveBeenCalledTimes(1)
  await write(ws, 'watch', 'echo ready > result', '@hourly')
  const [fire] = await clock.tick(due)
  expect(fire).toMatchObject({ name: 'watch', session: 'main', due })
  expect(await fire?.result).toMatchObject({ state: 'ok' })
  expect(await ws.files.readText('result')).toBe('ready\n')
  expect(await clock.tick(due + 1)).toEqual([])
  expect(await clock.tick(due - 10)).toEqual([])
  await clock.close()
})

it('uses a persisted cursor, collapses recent misses and bounds older records without replaying commands', async () => {
  const { ws, kv } = await setup()
  await write(ws, 'watch', 'echo "$CRON_MISSED"')
  const first = new Scheduler([ws])
  expect(await first.tick(due - 365 * 86400)).toEqual([])
  await first.close()
  const other = await open(await Store.open(kv))
  const clock = new Scheduler([other])
  const fires = await clock.tick(due)
  expect(fires).toHaveLength(51)
  expect(fires[0]?.due).toBe(due)
  expect(await fires[0]?.result).toMatchObject({ state: 'ok', missed: 1, outputTail: '1' })
  expect(fires[1]?.due).toBe(due - 120)
  expect((await results(fires.slice(1))).every((r) => r.state === 'missed')).toBe(true)
  expect(await clock.tick(due + 1)).toEqual([])
  expect(await other.inbox().pending()).toEqual([])
  await clock.close()
})

it('does not count claimed fires as missed on minute boundaries and respects the timeout cutoff', async () => {
  const { ws } = await setup()
  const clock = new Scheduler([ws])
  await write(ws, 'check')
  expect(await clock.tick(due - 1)).toEqual([])
  for (const now of [due, due + 60, due + 120]) {
    expect(await results(await clock.tick(now))).toMatchObject([{ state: 'ok', missed: 0 }])
  }
  expect(await results(await clock.tick(due + 220))).toMatchObject([
    { state: 'missed', wake: false },
  ])
  await clock.close()
})

it('retries a poll and a failed dispatch before claim, even across a restart', async () => {
  const { store, ws } = await setup()
  const clock = new Scheduler([ws])
  await write(ws, 'check')
  const reads = vi.spyOn(store, 'schedules').mockRejectedValueOnce(Error('read failed'))
  const warning = vi.spyOn(console, 'warn').mockImplementation(() => {})
  expect(await clock.tick(due - 60)).toEqual([])
  expect(warning).toHaveBeenCalledOnce()
  expect((await store.calls(ws.session).records.rows()).scheduleHeartbeat).toBe(due - 60)
  expect(await clock.tick(due - 1)).toEqual([])
  reads.mockRejectedValueOnce(Error('preclaim error'))
  await expect(results(await clock.tick(due))).rejects.toThrow('preclaim error')
  await clock.close()
  const next = new Scheduler([ws])
  const [retry] = await next.tick(due + 3)
  expect(retry?.due).toBe(due)
  expect(await retry?.result).toMatchObject({ state: 'ok' })
  expect(await next.tick(due + 4)).toEqual([])
  await next.close()
})

it('keeps a recurrence eligible across a tick during a failing post-claim hold check', async () => {
  const { ws, store } = await setup()
  await write(ws, 'check', 'echo retry', '@hourly')
  const entered = gate()
  const blocked = gate()
  const table = store.calls(ws.session)
  let fail = true
  const clock = new Scheduler([ws], {
    hold: async () => {
      if (fail && (await table.records.rows()).calls.has(fireId('check', due))) {
        entered.release()
        await blocked.pending
        throw Error('policy unavailable')
      }
      return null
    },
  })
  await clock.tick(due - 60)
  const [first] = await clock.tick(due)
  try {
    await entered.pending
    expect(await clock.tick(due + 1)).toEqual([])
  } finally {
    blocked.release()
    table.close()
  }
  await expect(first?.result).rejects.toThrow('policy unavailable')
  fail = false
  const ledger = store.calls(ws.session)
  expect((await ledger.records.rows()).scheduleHeartbeat).toBeLessThan(due)
  ledger.close()
  const [retry] = await clock.tick(due + 2)
  expect(retry?.due).toBe(due)
  expect(await retry?.result).toMatchObject({ state: 'ok', summary: 'retry' })
  await clock.close()
  const restarted = new Scheduler([ws])
  expect(await restarted.tick(due + 3)).toEqual([])
  await restarted.close()
})

it('serves only live eligible sessions and checks policy on the actual dispatch revision', async () => {
  const { store, ws } = await setup()
  const child = await open(store, 'child')
  const gone = await open(store, 'gone')
  await write(child, 'forged', 'echo no', once)
  const table = store.calls(child.session)
  await table.records.change((rows) => {
    rows.delegate = true
    return { result: undefined }
  })
  table.close()
  await store.delete('gone')
  const frozen = await store.resolve(ws.ref, { root: ws.root })
  opened.push(frozen)
  await write(ws, 'adopt', 'echo no', once, '', 'other')
  await write(ws, 'paused', 'echo no', '@hourly', 'paused=true')
  await write(ws, 'held', 'echo no')
  await write(ws, 'review', 'echo approved')
  let approved = ''
  const clock = new Scheduler(() => [child, gone, ws, frozen], {
    maxWorkers: 1,
    hold: async (_session, spec) => {
      if (spec.name === 'review' && !approved) {
        approved = spec.revision
        await write(ws, 'review', 'echo unapproved')
      }
      return spec.revision === approved ? null : 'awaiting approval'
    },
  })
  expect(await clock.tick(due - 1)).toEqual([])
  const fires = await clock.tick(due)
  expect(fires.map((f) => f.name)).toEqual(['review'])
  expect(await results(fires)).toMatchObject([{ state: 'skipped', error: 'awaiting approval' }])
  expect(await store.exists('gone')).toBe(false)
  await clock.close()
})

it('respects both caps while workers span ticks, records overflow and drains on close', async () => {
  const blocked = gate()
  const started = gate()
  const block = vi.fn(async () => {
    started.release()
    await blocked.pending
  })
  const { ws, store } = await setup({ commands: { block } })
  const second = await open(store, 'second', { commands: { block } })
  const third = await open(store, 'third', { commands: { block } })
  await write(ws, 'a', 'block', once)
  await write(ws, 'b', 'block', once)
  await write(second, 'c', 'block', once)
  await write(third, 'd', 'block', once)
  const clock = new Scheduler([ws, second, third], { maxWorkers: 2, perSession: 1 })
  const fires = await clock.tick(due)
  try {
    await started.pending
    expect(await results(fires.filter((f) => ['b', 'd'].includes(f.name)))).toMatchObject([
      { state: 'skipped', error: 'queue full' },
      { state: 'skipped', error: 'queue full' },
    ])
    await write(second, 'e', 'block', once)
    expect(await results(await clock.tick(due + 1))).toMatchObject([
      { state: 'skipped', error: 'queue full' },
    ])
    expect(await clock.tick(due + 2)).toEqual([])
    const done = vi.fn()
    const closing = clock.close().then(done)
    await expect(clock.tick(due + 3)).rejects.toThrow('closed')
    expect(done).not.toHaveBeenCalled()
    blocked.release()
    await closing
    expect(done).toHaveBeenCalledOnce()
    expect(block).toHaveBeenCalledTimes(2)
    expect(ws.closed).toBe(false)
  } finally {
    blocked.release()
    await clock.close()
  }
})

it('admits at most one command through concurrent ticks and independent clocks', async () => {
  const perform = vi.fn()
  const profile = { commands: { perform } }
  const { ws, kv } = await setup(profile)
  await write(ws, 'once', 'perform && ws-wake ready', once)
  const other = await open(await Store.open(kv), 'main', profile)
  const onWake = vi.fn()
  const a = new Scheduler([ws], { onWake })
  const b = new Scheduler([other], { onWake })
  const fires = (await Promise.all([a.tick(due), a.tick(due), b.tick(due)])).flat()
  const outcomes = await results(fires)
  expect(outcomes.filter((r) => r.state === 'ok')).toHaveLength(1)
  expect(perform).toHaveBeenCalledOnce()
  expect(onWake.mock.calls).toEqual([['main']])
  expect(await ws.inbox().pending()).toMatchObject([{ text: 'ready', hold: true }])
  expect(await b.tick(due + 1)).toEqual([])
  await Promise.all([a.close(), b.close()])
})

it('leaves a passive note to wait when the note it recovers is for a schedule that is gone', async () => {
  const { ws } = await setup()
  await write(ws, 'watch', 'ws-wake recovered', '@hourly')
  await runFire(ws, 'watch', { now: due })
  await ws.terminal('rm cron/watch.cron')
  const note = await ws.inbox().put('fyi', { kind: 'event', passive: true })
  const onWake = vi.fn()
  const clock = new Scheduler([ws], { onWake })
  await clock.tick(due + 1)
  expect(await ws.inbox().pending()).toEqual([note])
  expect(onWake).not.toHaveBeenCalled()
  await clock.close()
})

it('lets a schedule list sessions when the host grants it, beside delegation or not', async () => {
  const { ws } = await setup()
  await write(ws, 'look', 'ws-sessions directory', '@hourly')
  const scheduledDirectory = vi.fn(() => () => [{ session: 'main', title: 'Main' }])
  const runner = { run: async () => 'done' }
  for (const [i, grant] of [{}, { scheduledRunner: () => runner }].entries()) {
    const clock = new Scheduler([ws], { scheduledDirectory, ...grant })
    const at = due + (i + 1) * 3600
    await clock.tick(at - 1)
    const [result] = await results(await clock.tick(at))
    expect(result?.outputTail).toMatch(/^main@[0-9a-f]{40} \[this session\] "Main"$/)
    await clock.close()
  }
  expect(scheduledDirectory).toHaveBeenCalledTimes(2)
})

it('signals new invalid revisions once and recovers owed held notes even with an unchanged head', async () => {
  const { ws } = await setup()
  await ws.files.write('cron/bad.cron', '@reboot echo bad')
  await write(ws, 'watch', 'ws-wake recovered', '@hourly')
  const onWake = vi.fn()
  const clock = new Scheduler([ws], { onWake })
  expect(await clock.tick(due)).toEqual([])
  expect(await ws.inbox().pending()).toMatchObject([
    { text: expect.stringContaining('unknown cron macro'), hold: true },
  ])
  await runFire(ws, 'watch', { now: due })
  expect(await clock.tick(due + 1)).toEqual([])
  expect(onWake).toHaveBeenCalledTimes(2)
  await ws.files.write('cron/bad.cron', '@reboot echo changed')
  expect(await clock.tick(due + 2)).toEqual([])
  expect(onWake).toHaveBeenCalledTimes(3)
  await clock.close()
  const next = new Scheduler([ws], { onWake })
  await next.tick(due + 3)
  expect(onWake).toHaveBeenCalledTimes(3)
  expect(await ws.inbox().drain()).toEqual([])
  expect(await ws.inbox().drainOpening()).toMatchObject([{ origin: 'bad' }, { text: 'recovered' }])
  await next.close()
})

it('waits once for a paused or held one-shot and only alerts for expiration after waiting', async () => {
  const { ws } = await setup()
  await write(ws, 'paused', 'echo paused', once, 'paused=true late=1m')
  await write(ws, 'held', 'echo released', once)
  await write(ws, 'old', 'echo old', '@at 2025-12-31T23:30:00Z', 'late=10s')
  let held = true
  const onWake = vi.fn()
  const clock = new Scheduler([ws], {
    hold: (_session, spec) => (held && spec.name === 'held' ? 'paused' : null),
    onWake,
  })
  expect(await results(await clock.tick(due))).toMatchObject([
    { state: 'skipped' },
    { state: 'skipped' },
  ])
  expect(await clock.tick(due + 1)).toEqual([])
  held = false
  expect(await results(await clock.tick(due + 2))).toMatchObject([
    { state: 'ok', outputTail: 'released' },
  ])
  expect(onWake).not.toHaveBeenCalled()
  expect(await clock.tick(due + 61)).toEqual([])
  expect(await clock.tick(due + 62)).toEqual([])
  expect(onWake).toHaveBeenCalledOnce()
  expect(await ws.inbox().pending()).toMatchObject([{ origin: 'paused', hold: true }])
  await clock.close()
})

it('asks an active command to stop when its file changes home', async () => {
  const blocked = gate()
  const entered = gate()
  const { ws, store } = await setup({
    commands: {
      block: async () => {
        entered.release()
        await blocked.pending
      },
    },
  })
  await write(ws, 'stop', 'block && ws-wake nope', once)
  const clock = new Scheduler([ws])
  const [fire] = await clock.tick(due)
  try {
    await entered.pending
    await write(ws, 'stop', 'echo ignored', once, '', 'elsewhere')
    expect(await clock.tick(due + 1)).toEqual([])
    const table = store.calls('main')
    expect((await table.get(fireId('stop', due))).killRequested).toBe(true)
    table.close()
  } finally {
    blocked.release()
    await clock.close()
  }
  expect(await fire?.result).toMatchObject({ state: 'killed' })
  expect(await ws.inbox().pending()).toEqual([])
})

it('validates clock and host boundaries', async () => {
  const { ws } = await setup()
  expect(() => new Scheduler([ws], { maxWorkers: 0 })).toThrow('positive integers')
  expect(() => new Scheduler([ws], { perSession: 1.5 })).toThrow('positive integers')
  const clock = new Scheduler([ws, (await setup()).ws])
  await expect(clock.tick(Number.NaN)).rejects.toThrow('finite')
  await expect(clock.tick(due)).rejects.toThrow('one store')
  await clock.close()
})

it('withdraws obsolete notes on removal but preserves a final self-removal alongside ordinary notes', async () => {
  const { ws } = await setup()
  await write(ws, 'obsolete', 'ws-wake obsolete', once)
  await write(ws, 'final', 'rm cron/final.cron && ws-wake finished', once)
  const clock = new Scheduler([ws])
  expect(await results(await clock.tick(due))).toMatchObject([{ state: 'ok' }, { state: 'ok' }])
  await ws.inbox().put('ordinary')
  await ws.terminal('rm cron/obsolete.cron')
  expect(await clock.tick(due + 1)).toEqual([])
  expect(await ws.inbox().pending()).toMatchObject([
    { text: 'finished', final: true },
    { text: 'ordinary' },
  ])
  await clock.close()
})

it('does not mistake a live owner for a lost one when another tick comes due', async () => {
  const blocked = gate()
  const entered = gate()
  const block = vi.fn(async () => {
    entered.release()
    await blocked.pending
  })
  const { ws } = await setup({ commands: { block } })
  await write(ws, 'long', 'block')
  const clock = new Scheduler([ws])
  await clock.tick(due - 1)
  const [first] = await clock.tick(due)
  try {
    await entered.pending
    expect(await clock.tick(due + 1)).toEqual([])
    expect(await results(await clock.tick(due + 60))).toMatchObject([
      { state: 'skipped', error: 'already running' },
    ])
    expect(block).toHaveBeenCalledOnce()
    expect(await ws.inbox().pending()).toEqual([])
  } finally {
    blocked.release()
    await clock.close()
  }
  expect(await first?.result).toMatchObject({ state: 'ok' })
})

it('keeps a failed preclaim eligible while the rest of the tick records misses', async () => {
  const { ws, store } = await setup()
  await write(ws, 'check')
  const clock = new Scheduler([ws])
  await clock.tick(due - 3600)
  vi.spyOn(store, 'schedules').mockRejectedValueOnce(Error('preclaim unavailable'))
  const [failed, ...missed] = await clock.tick(due)
  await expect(failed?.result).rejects.toThrow('preclaim unavailable')
  expect(missed.length).toBe(50)
  expect(await results(await clock.tick(due + 1))).toMatchObject([{ state: 'ok' }])
  await clock.close()
})

it('advances the idle heartbeat at most once per minute and forgets it with the session', async () => {
  const { ws, store } = await setup()
  const clock = new Scheduler([ws])
  const table = store.calls(ws.session)
  for (const offset of [0, 1, 30, 59, 60, 61]) {
    expect(await clock.tick(due + offset)).toEqual([])
    expect((await table.records.rows()).scheduleHeartbeat).toBe(due + (offset >= 60 ? 60 : 0))
  }
  await clock.close()
  await store.delete(ws.session)
  expect((await table.records.rows()).scheduleHeartbeat).toBeUndefined()
  table.close()
})
