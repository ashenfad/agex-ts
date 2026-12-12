import { afterEach, expect, it, vi } from 'vitest'
import {
  KvCallStore,
  type Profile,
  type ScheduleSpec,
  type ScheduleStatus,
  Store,
  type Workspace,
  fireId,
  runFire,
  scheduleStatuses,
} from '../src/index'
import { newKV } from './backends'

const now = Date.parse('2026-01-01T00:00Z') / 1000
const header = '# home=home since=2020-01-01T00:00Z'
const once = '@at 2026-01-01T00:00Z'
const opened: Workspace[] = []

async function setup(profile: Profile = {}) {
  const store = await Store.open(await newKV())
  const ws = await store.open('home', { root: '/tools', profile })
  opened.push(ws)
  return ws
}

afterEach(async () => {
  vi.restoreAllMocks()
  for (const ws of opened.splice(0)) await ws.close()
})

it('reads one set of call rows and batches retained outputs across committed schedules', async () => {
  const ws = await setup()
  await ws.files.write('cron/check.cron', `${header}\n@hourly echo first && echo last`)
  await ws.files.write('cron/bad.cron', `${header}\n@hourly echo panic && false`)
  await ws.files.write('cron/paused.cron', `${header} paused=true\n@hourly true`)
  await ws.files.write('cron/copied.cron', '# home=other since=2020-01-01T00:00Z\n@daily true')
  await ws.files.write('cron/broken.cron', '@bogus true')
  await ws.files.write('cron/future.cron', '# home=home since=2026-01-01T04:10Z\n@hourly true')
  const start = Date.now() / 1000
  await runFire(ws, 'check', { now: now - 3600 })
  await runFire(ws, 'check', { due: now, now: now + 5 })
  await runFire(ws, 'bad', { manual: true, now })
  const end = Date.now() / 1000
  const rows = vi.spyOn(KvCallStore.prototype, 'rows')
  const outputs = vi.spyOn(KvCallStore.prototype, 'outputs')
  const hold = async (session: string, spec: ScheduleSpec) =>
    session === 'home' && ['bad', 'paused'].includes(spec.name) ? 'review' : null
  const snapshot = await scheduleStatuses(ws, { now, hold })
  expect(rows).toHaveBeenCalledTimes(1)
  expect(outputs).toHaveBeenCalledTimes(1)
  expect(snapshot.commit).toBe(ws.head)
  expect(snapshot.errors.get('broken')?.path).toBe('cron/broken.cron')
  const { schedules } = snapshot
  expect(schedules.size).toBe(5)
  expect(schedules.get('paused')).toMatchObject({ state: 'paused', hold: 'review', nextDue: null })
  expect(schedules.get('copied')).toMatchObject({
    spec: { home: 'other' },
    state: 'not enabled here',
    nextDue: null,
  })
  expect(schedules.get('future')).toMatchObject({ nextDue: now + 5 * 3600, last: null })
  expect(schedules.get('bad')).toMatchObject({
    state: 'held',
    hold: 'review',
    nextDue: null,
    last: { manual: true, state: 'failed', error: 'command exited 1', outputTail: 'panic' },
  })
  const check = schedules.get('check')
  expect(check?.spec).toBe(snapshot.specs.get('check'))
  expect(check).toMatchObject({
    state: 'active',
    hold: null,
    running: null,
    nextDue: now + 3600,
    last: {
      id: fireId('check', now),
      due: now,
      state: 'ok',
      summary: 'last',
      outputTail: 'first\nlast',
    },
  })
  expect(check?.history.map((row) => row.due)).toEqual([now, now - 3600])
  expect(check?.counts).toEqual(new Map([['ok', 1]]))
  expect(check?.last?.started).toBeGreaterThanOrEqual(start)
  expect(check?.last?.finished).toBeGreaterThanOrEqual(
    check?.last?.started ?? Number.POSITIVE_INFINITY,
  )
  expect(check?.last?.finished).toBeLessThanOrEqual(end)
})

it('orders catch-up history by due time even when the latest occurrence was recorded first', async () => {
  const ws = await setup()
  await ws.files.write('cron/check.cron', `${header}\n@hourly echo latest`)
  await runFire(ws, 'check', { now })
  await runFire(ws, 'check', { now, due: now - 3600 })
  const check = (await scheduleStatuses(ws, { now })).schedules.get('check')
  expect(check?.history.map((row) => row.due)).toEqual([now, now - 3600])
  expect(check?.last).toMatchObject({ due: now, state: 'ok' })
})

it('shows live runs separately from settled skips and respects delegates', async () => {
  let live: ScheduleStatus | undefined
  const inspect = async () => {
    await runFire(ws, 'check', { now: now + 1, manual: true })
    live = (await scheduleStatuses(ws, { now })).schedules.get('check')
  }
  const ws = await setup({ commands: { inspect } })
  await ws.files.write('cron/check.cron', `${header}\n@hourly inspect`)
  expect((await runFire(ws, 'check', { now })).state).toBe('ok')
  expect(live).toMatchObject({
    state: 'running',
    nextDue: now + 3600,
    running: { state: 'running', due: now, started: expect.any(Number), finished: null },
    last: { state: 'skipped', started: null, finished: expect.any(Number) },
  })
  const table = ws.store.calls(ws.session)
  await table.records.change((rows) => {
    rows.delegate = true
    return { result: undefined }
  })
  table.close()
  expect((await scheduleStatuses(ws, { now })).schedules.get('check')).toMatchObject({
    state: 'not enabled here',
    running: null,
    nextDue: null,
  })
})

it('distinguishes a waiting one-shot from completed, compacted and expired occurrences', async () => {
  const ws = await setup()
  await ws.files.write('cron/check.cron', `${header} late=1m\n${once} true`)
  const check = async () => (await scheduleStatuses(ws, { now })).schedules.get('check')
  const expired = await scheduleStatuses(ws, { now: now + 61 })
  expect(expired.schedules.get('check')).toMatchObject({ state: 'done', nextDue: null })
  await runFire(ws, 'check', { now, hold: () => 'review' })
  expect(await check()).toMatchObject({ state: 'active', nextDue: now, last: null })
  await runFire(ws, 'check', { now: now + 1 })
  expect(await check()).toMatchObject({ state: 'done', nextDue: null, last: { state: 'ok' } })
  const table = ws.store.calls(ws.session, { keep: 0 })
  await table.records.change((rows) => ({ result: undefined, removed: table.trim(rows) }))
  table.close()
  expect(await check()).toMatchObject({ state: 'done', nextDue: null, last: null, history: [] })
})

it('retries a moving head, ignores uncommitted edits and never recreates a deleted session', async () => {
  const ws = await setup()
  await ws.files.write('cron/check.cron', `${header}\n@hourly true`)
  const hold = vi
    .fn(async () => null)
    .mockImplementationOnce(async () => {
      await ws.files.write('cron/check.cron', `${header}\n@daily true`)
      return null
    })
  const snapshot = await scheduleStatuses(ws, { now, hold })
  expect(snapshot.commit).toBe(ws.head)
  expect(snapshot.schedules.get('check')?.spec.when).toBe('@daily')
  const tab = await ws.store.open('home', { root: ws.root, autocommit: false })
  opened.push(tab)
  await tab.files.write('cron/check.cron', '@bad')
  expect((await scheduleStatuses(tab, { now })).specs.get('check')?.when).toBe('@daily')
  await expect(scheduleStatuses(ws, { now: Number.NaN })).rejects.toThrow('finite timestamp')
  await ws.store.delete('home')
  expect((await scheduleStatuses(ws)).commit).toBeNull()
  expect(await ws.store.exists('home')).toBe(false)
})
