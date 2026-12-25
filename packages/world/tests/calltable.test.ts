/**
 * The call table: rows for the calls a session's tools run, shared by
 * every tab on a store, with leases that find a closed tab's calls lost.
 */

import type { KVStore } from '@agex-ts/kvgit'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MAX_SUMMARY } from '../src/calltable'
import {
  CALLS_PREFIX,
  type CallStore,
  CallTable,
  type CallTableOptions,
  Inbox,
  KvCallStore,
  KvInboxStore,
  type Liveness,
  MemoryCallStore,
  NOT_A_RUN,
  ScopeClosedError,
  Store,
  UnknownCallError,
  defaultFrame,
  noteId,
  summarize,
} from '../src/index'
import { newKV } from './backends'

afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})

const nap = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function keysUnder(kv: KVStore, prefix: string): Promise<string[]> {
  const out: string[] = []
  for await (const key of kv.keys(prefix)) out.push(key)
  return out.sort()
}

/** Tables made from here on never look at their calls on a timer, as in
 *  a suspended tab, so none renews its leases just after a test moves
 *  the clock past them. */
function suspended(): void {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
}

/** Owners held until released, as Web Locks would hold them. */
class FakeLiveness implements Liveness {
  readonly held = new Set<string>()

  async hold(owner: string): Promise<void> {
    this.held.add(owner)
  }

  release(owner: string): void {
    this.held.delete(owner)
  }

  async alive(owners: Iterable<string>): Promise<ReadonlySet<string>> {
    return new Set([...owners].filter((owner) => this.held.has(owner)))
  }
}

/** Owners held only once {@link open} is called, as a lock another
 *  holder keeps would be. */
class SlowLiveness extends FakeLiveness {
  #open: () => void = () => {}
  readonly #gate = new Promise<void>((resolve) => {
    this.#open = resolve
  })
  #asked: () => void = () => {}
  /** Resolves once a hold is asked for. */
  readonly asking = new Promise<void>((resolve) => {
    this.#asked = resolve
  })

  open(): void {
    this.#open()
  }

  override async hold(owner: string): Promise<void> {
    this.#asked()
    await this.#gate
    await super.hold(owner)
  }
}

/** Tables on one session's shared calls, with a shared clock and inbox. */
async function shared(opts: Omit<CallTableOptions, 'records' | 'inbox'> = {}) {
  const kv = await newKV()
  const clock = { now: 1_000_000 }
  const inbox = new Inbox({
    store: new KvInboxStore(kv, 's'),
    liveness: null,
    now: () => clock.now,
  })
  const make = (more: Omit<CallTableOptions, 'records' | 'inbox'> = {}) =>
    new CallTable({
      records: new KvCallStore(kv, 's'),
      inbox,
      now: () => clock.now,
      beatEvery: 1000,
      orphanAfter: 10_000,
      pollEvery: 5,
      liveness: null,
      ...opts,
      ...more,
    })
  return { kv, clock, inbox, make }
}

/** A delegate's row, as a runner of its own writes it: its id. */
async function adoptedRow(table: CallTable): Promise<string> {
  const lease = await table._lease()
  return table.records.change((rows) => {
    const id = `t${rows.next}`
    rows.next += 1
    rows.calls.set(id, {
      id,
      tool: 'sessions',
      summary: 'a delegate',
      state: 'running',
      started: lease.beat,
      finished: null,
      error: false,
      commit: null,
      fork: null,
      ...NOT_A_RUN,
      ...lease,
      killRequested: false,
      landing: false,
      detached: false,
      noted: false,
      heard: false,
      scope: null,
      run: null,
      quiet: false,
    })
    return { result: id }
  })
}

describe('recording calls', () => {
  it('records a call from its start to its end, with its output', async () => {
    const table = new CallTable()
    const live = await table.start('terminal', 'ls -la\necho more')
    const running = await table.get(live.id)
    expect(running).toMatchObject({
      id: 't1',
      tool: 'terminal',
      summary: 'ls -la …',
      state: 'running',
      finished: null,
      owner: table.owner,
    })
    expect(await table.output(live.id)).toBeNull()
    await live.finish('done', { output: 'a.txt\nb.txt' })
    expect(await table.get(live.id)).toMatchObject({ state: 'done', error: false })
    expect((await table.get(live.id)).finished).not.toBeNull()
    expect(await table.output(live.id)).toBe('a.txt\nb.txt')
    expect(await live._wait(0)).toBe(true)
  })

  it('numbers calls in the order they start, and lists them oldest first', async () => {
    const table = new CallTable()
    const a = await table.start('terminal', 'one')
    const b = await table.start('run_ts', 'two')
    await b.finish('failed', { output: 'boom', error: true })
    await a.finish('done')
    expect((await table.calls()).map((c) => [c.id, c.state, c.error])).toEqual([
      ['t1', 'done', false],
      ['t2', 'failed', true],
    ])
  })

  it('keeps the first line of a command, cut short', () => {
    expect(summarize('  \n  npm test  \n')).toBe('npm test')
    expect(summarize('a\nb')).toBe('a …')
    const long = summarize('x'.repeat(200))
    expect(long.length).toBeLessThanOrEqual(MAX_SUMMARY + 2)
    expect(long.endsWith(' …')).toBe(true)
    expect(summarize('')).toBe('')
  })

  it('keeps only the newest finished calls, and their outputs', async () => {
    const kv = await newKV()
    const table = new CallTable({ records: new KvCallStore(kv, 's'), keep: 2, liveness: null })
    for (let i = 0; i < 4; i++) {
      const live = await table.start('terminal', `n${i}`)
      await live.finish('done', { output: `out ${i}` })
    }
    const running = await table.start('terminal', 'still going')
    expect((await table.calls()).map((c) => c.id)).toEqual(['t3', 't4', 't5'])
    expect(await keysUnder(kv, `${CALLS_PREFIX}s/out/`)).toEqual([
      `${CALLS_PREFIX}s/out/t3`,
      `${CALLS_PREFIX}s/out/t4`,
    ])
    await expect(table.get('t1')).rejects.toThrow(UnknownCallError)
    await running.finish('done')
    table.close()
  })

  it('forgets the calls that finished longest ago, not those that started first', async () => {
    let now = 1_000
    const table = new CallTable({ keep: 1, now: () => now })
    const long = await table.start('terminal', 'sleep 9')
    const short = await table.start('terminal', 'ls')
    now = 2_000
    await short.finish('done', { output: 'short' })
    now = 3_000
    await long.finish('done', { output: 'long' })
    expect((await table.calls()).map((c) => c.id)).toEqual(['t1'])
    expect(await table.output('t1')).toBe('long')
    table.close()
  })

  it('keeps no output for a table that keeps no calls', async () => {
    const kv = await newKV()
    const table = new CallTable({ records: new KvCallStore(kv, 's'), keep: 0, liveness: null })
    const live = await table.start('terminal', 'ls')
    await live.finish('done', { output: 'x' })
    expect(await table.calls()).toEqual([])
    expect(await keysUnder(kv, `${CALLS_PREFIX}s/`)).toEqual([`${CALLS_PREFIX}s/state`])
  })

  it('refuses settings that cannot work', () => {
    expect(() => new CallTable({ beatEvery: 10, orphanAfter: 10 })).toThrow(RangeError)
    expect(() => new CallTable({ pollEvery: 0 })).toThrow(RangeError)
    expect(() => new CallTable({ keep: -1 })).toThrow(RangeError)
  })

  it('says it keeps no call it never had', async () => {
    const table = new CallTable()
    await expect(table.get('t9')).rejects.toThrow(UnknownCallError)
    await expect(table.output('t9')).rejects.toThrow(UnknownCallError)
    await expect(table.kill('t9')).rejects.toThrow(UnknownCallError)
  })
})

describe('stopping calls', () => {
  it('aborts the signal and interrupts a call it kills', async () => {
    const table = new CallTable()
    const live = await table.start('terminal', 'sleep 100')
    const interrupt = vi.fn()
    live._bind(interrupt)
    expect(await table.kill(live.id)).toBe(true)
    expect(live.signal.aborted).toBe(true)
    expect(live.killed).toBe(true)
    expect(interrupt).toHaveBeenCalled()
    await live.finish('killed')
    expect((await table.get(live.id)).state).toBe('killed')
    expect(await table.kill(live.id)).toBe(false)
  })

  it('interrupts a call killed before it was bound as soon as it is', async () => {
    const table = new CallTable()
    const live = await table.start('run_ts', 'while (true) {}')
    live._kill()
    const interrupt = vi.fn()
    live._bind(interrupt)
    expect(interrupt).toHaveBeenCalledOnce()
    await live.finish('killed')
  })

  it('keeps interrupting a killed call until it ends', async () => {
    const table = new CallTable({ pollEvery: 5 })
    const live = await table.start('run_ts', 'stubborn')
    const interrupt = vi.fn()
    live._bind(interrupt)
    live._kill()
    await vi.waitFor(() => expect(interrupt.mock.calls.length).toBeGreaterThan(2), 4000)
    await live.finish('killed')
    const after = interrupt.mock.calls.length
    await nap(30)
    expect(interrupt.mock.calls.length).toBe(after)
  })

  it('is too late for a call that let go of a shared runtime', async () => {
    const table = new CallTable()
    const live = await table.start('terminal', 'ls')
    live._release()
    expect(live._kill()).toBe(false)
    await live.finish('done')
  })

  it('drops a killed forked call’s change, and is too late once it lands', async () => {
    const table = new CallTable()
    const killed = await table.start('terminal', 'make', { fork: 's.call-1' })
    killed._kill()
    expect(await killed._decide()).toBe('drop')
    await killed.finish('killed')
    const landing = await table.start('terminal', 'make', { fork: 's.call-2' })
    expect(await landing._decide()).toBe('land')
    expect(landing._kill()).toBe(false)
    await landing.finish('done', { commit: 'abc' })
    expect((await table.get(landing.id)).commit).toBe('abc')
  })

  it('hands the kill of an adopted call to its runner, once', async () => {
    const table = new CallTable()
    const id = await adoptedRow(table)
    const onKill = vi.fn()
    const live = table.adopt(id, onKill)
    expect(await table.kill(id)).toBe(true)
    live._kill()
    expect(onKill).toHaveBeenCalledOnce()
    const waiting = table.wait(id)
    live.forget()
    expect((await waiting).id).toBe(id)
  })

  it('reports an adopted call’s onKill that throws, and the kill stands', async () => {
    const table = new CallTable()
    const id = await adoptedRow(table)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const live = table.adopt(id, () => {
      throw new Error('the runner is gone')
    })
    expect(await table.kill(id)).toBe(true)
    expect(live.killed).toBe(true)
    expect(warn).toHaveBeenCalledOnce()
    expect(String(warn.mock.calls[0]?.[0])).toContain(`stopping call ${id}'s work failed`)
    live.forget()
  })
})

describe('waiting', () => {
  it('waits for a call to end, or for its timeout', async () => {
    const table = new CallTable()
    const live = await table.start('terminal', 'sleep 1')
    expect((await table.wait(live.id, 10)).state).toBe('running')
    const waiting = table.wait(live.id)
    await live.finish('done', { output: 'ok' })
    expect((await waiting).state).toBe('done')
    expect(await live._wait(0)).toBe(true)
  })
})

describe('a shared table', () => {
  it('is the same calls for every table on the store', async () => {
    const store = await Store.open(await newKV())
    const [a, b] = [store.calls('s', { liveness: null }), store.calls('s', { liveness: null })]
    const live = await a.start('terminal', 'npm test')
    expect((await b.calls()).map((c) => c.id)).toEqual([live.id])
    await live.finish('done', { output: 'passed' })
    expect(await b.output(live.id)).toBe('passed')
    expect(a.owner).not.toBe(b.owner)
    a.close()
    b.close()
  })

  it('is too late for another table once the landing is claimed, and aborts nothing', async () => {
    const { make } = await shared()
    const [a, b] = [make(), make()]
    const live = await a.start('worker', 'apply', { fork: 's.call-claimed' })
    expect(await live._decide()).toBe('land')
    expect(await b.kill(live.id)).toBe(false)
    expect(live.signal.aborted).toBe(false)
    expect(await a.get(live.id)).toMatchObject({ landing: true, killRequested: false })
    await live.finish('done', { commit: 'abc' })
    expect(await b.wait(live.id, 2000)).toMatchObject({ state: 'done', commit: 'abc' })
    a.close()
    b.close()
  })

  it('lets another table wait for a call and stop it', async () => {
    const { make } = await shared()
    const [a, b] = [make(), make()]
    const live = await a.start('terminal', 'sleep 100')
    live.signal.addEventListener('abort', () => {
      void live.finish('killed')
    })
    expect(await b.kill(live.id)).toBe(true)
    expect((await b.wait(live.id, 2000)).state).toBe('killed')
    a.close()
    b.close()
  })

  it('finds a call lost once its lease lapses, and tells the agent once', async () => {
    const { clock, inbox, make } = await shared()
    const [a, b] = [make(), make()]
    const live = await a.start('terminal', 'npm run build')
    a.close()
    clock.now += 9_999
    expect(await b.reconcile()).toBe(false)
    clock.now += 1
    expect(await b.reconcile()).toBe(true)
    expect(await b.get(live.id)).toMatchObject({ state: 'lost', error: true, noted: true })
    const [note] = await inbox.pending()
    expect(note).toMatchObject({
      id: noteId(live.id, a.owner),
      kind: 'mechanism',
      label: 'ws-ps',
      call: live.id,
    })
    expect(note?.text).toMatch(/^Call t1 \(terminal: npm run build\) was lost: /)
    expect(defaultFrame(note as NonNullable<typeof note>)).toMatch(
      /^\[ws-ps — the workspace reporting on your own tool calls/,
    )
    expect(await b.reconcile()).toBe(false)
    expect(await inbox.pending()).toHaveLength(1)
  })

  it('finds a closed tab’s calls lost at once, where liveness can tell', async () => {
    const liveness = new FakeLiveness()
    const { make } = await shared({ liveness })
    const [a, b] = [make(), make()]
    const live = await a.start('terminal', 'sleep 100')
    expect((await a.get(live.id)).locked).toBe(true)
    expect(await b.reconcile()).toBe(false)
    a.close()
    expect(await b.reconcile()).toBe(true)
    expect((await b.get(live.id)).state).toBe('lost')
  })

  it('does not tell again of a call told of before it was lost', async () => {
    const { clock, inbox, make } = await shared()
    const [a, b] = [make(), make()]
    const live = await a.start('terminal', 'deploy')
    await inbox.put('deploy finished', {
      id: noteId(live.id, a.owner),
      kind: 'mechanism',
      label: 'ws-ps',
      ifAbsent: true,
    })
    a.close()
    clock.now += 10_000
    expect(await b.reconcile()).toBe(true)
    expect((await inbox.pending()).map((n) => n.text)).toEqual(['deploy finished'])
  })

  it('ends a wait on a lost call with it lost, and a kill finds it lost', async () => {
    const { clock, make } = await shared()
    const [a, b] = [make(), make()]
    const one = await a.start('terminal', 'one')
    const two = await a.start('terminal', 'two')
    a.close()
    clock.now += 10_000
    expect((await b.wait(one.id)).state).toBe('lost')
    expect(await b.kill(two.id)).toBe(false)
    expect((await b.get(two.id)).state).toBe('lost')
  })

  it('ends its own wait on a call another table found lost', async () => {
    const { clock, make } = await shared()
    const [a, b] = [make(), make()]
    const live = await a.start('terminal', 'sleep 9')
    a.close() // as a suspended tab: its lease lapses
    clock.now += 10_000
    expect(await b.reconcile()).toBe(true)
    expect((await a.wait(live.id)).state).toBe('lost')
    expect((await a.wait(live.id, 20)).state).toBe('lost')
  })

  it('renews no lease once closed, even when closed as it looks at its calls', async () => {
    const { clock, make } = await shared()
    const [a, b] = [make(), make()]
    const live = await a.start('terminal', 'sleep 9')
    // hold the watcher's next look until after the close
    const rows = a.records.rows.bind(a.records)
    let release = () => {}
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    await new Promise<void>((looking) => {
      a.records.rows = () => {
        const read = rows()
        looking()
        return held.then(() => read)
      }
    })
    a.close()
    clock.now += 10_000
    release()
    await nap(20)
    expect(await b.reconcile()).toBe(true)
    expect((await b.get(live.id)).state).toBe('lost')
  })

  it('records nothing over a call another table found lost', async () => {
    suspended()
    const { clock, make } = await shared()
    const [a, b] = [make(), make()]
    const live = await a.start('terminal', 'slow')
    clock.now += 10_000
    await b.reconcile()
    await live.finish('done', { output: 'late' })
    expect((await b.get(live.id)).state).toBe('lost')
    expect(await b.output(live.id)).toBeNull()
    a.close()
  })

  it('holds a forked call found lost, and says a claimed landing may have landed', async () => {
    suspended()
    const { clock, make } = await shared()
    const [a, b] = [make(), make()]
    const lost = await a.start('terminal', 'make', { fork: 's.call-1' })
    const landing = await a.start('terminal', 'make', { fork: 's.call-2' })
    expect(await landing._decide()).toBe('land')
    expect(await b.kill(landing.id)).toBe(false)
    clock.now += 10_000
    await b.reconcile()
    expect(await lost._decide()).toBe('hold')
    expect(await b.get(landing.id)).toMatchObject({ state: 'lost', landing: true })
    const notes = await b.inbox?.pending()
    expect(notes?.find((n) => n.call === landing.id)?.text).toContain(
      'the change may already be in the workspace',
    )
    // the owner's word on how a claimed landing ended replaces the loss
    await landing.finish('done', { commit: 'abc' })
    expect(await b.get(landing.id)).toMatchObject({ state: 'done', commit: 'abc' })
    a.close()
  })

  it('renews leases on the beat, and reconciles there too', async () => {
    const kv = await newKV()
    const make = () =>
      new CallTable({
        records: new KvCallStore(kv, 's'),
        beatEvery: 20,
        orphanAfter: 150,
        pollEvery: 5,
        liveness: null,
      })
    const [a, b] = [make(), make()]
    const kept = await a.start('terminal', 'kept alive')
    const before = (await a.get(kept.id)).beat
    const dropped = await b.start('terminal', 'left behind')
    b.close()
    await nap(300)
    expect((await a.get(kept.id)).beat).toBeGreaterThan(before)
    expect((await a.get(kept.id)).state).toBe('running')
    expect((await a.get(dropped.id)).state).toBe('lost')
    await kept.finish('done')
    a.close()
  })

  it('changes nothing when a memory table reconciles', async () => {
    let now = 0
    const table = new CallTable({ now: () => now })
    const live = await table.start('terminal', 'x')
    now += 60 * 60_000
    expect(await table.reconcile()).toBe(false)
    expect((await table.get(live.id)).state).toBe('running')
    await live.finish('done')
  })

  it('keeps a call the agent is owed a note about until it is told', async () => {
    const kv = await newKV()
    let now = 0
    const inbox = new Inbox({ store: new KvInboxStore(kv, 's'), liveness: null })
    const store = new KvCallStore(kv, 's')
    const opts = { records: store, now: () => now, liveness: null, beatEvery: 10, orphanAfter: 100 }
    const a = new CallTable({ ...opts })
    const b = new CallTable({ ...opts, inbox, keep: 0 })
    const live = await a.start('terminal', 'lost one')
    a.close()
    now += 100
    // marked lost with a trim in the same change: owed a note, it stays
    await b.records.change((rows) => {
      for (const [id, call] of rows.calls) {
        if (b.lapsed(call, now)) rows.calls.set(id, { ...call, state: 'lost', finished: now })
      }
      return { result: undefined, removed: b.trim(rows) }
    })
    expect((await b.get(live.id)).state).toBe('lost')
    expect(await b.tell()).toBe(1)
    const done = await b.start('terminal', 'next')
    await done.finish('done')
    // told, its note still queued: it stays until the note is read
    expect((await b.get(live.id)).noted).toBe(true)
    await inbox.drain()
    await inbox.settle()
    await b.reconcile()
    await expect(b.get(live.id)).rejects.toThrow(UnknownCallError)
  })

  it('goes with the session when it is deleted', async () => {
    const kv = await newKV()
    const store = await Store.open(kv)
    const ws = await store.open('s')
    await ws.close()
    const table = store.calls('s', { liveness: null })
    await (await table.start('terminal', 'x')).finish('done', { output: 'y' })
    expect(await keysUnder(kv, `${CALLS_PREFIX}s/`)).not.toEqual([])
    await store.delete('s')
    expect(await keysUnder(kv, `${CALLS_PREFIX}s/`)).toEqual([])
  })

  it('writes a lease liveness vouches for only on a shared table', async () => {
    const liveness = new FakeLiveness()
    expect((await new CallTable({ liveness })._lease()).locked).toBe(false)
    const { make } = await shared({ liveness })
    const table = make()
    expect(await table._lease()).toMatchObject({ owner: table.owner, locked: true })
    table.close()
    expect(liveness.held.size).toBe(0)
  })

  it('lets go of a lock that comes only after it closed', async () => {
    const liveness = new SlowLiveness()
    const { make } = await shared({ liveness })
    const table = make()
    const leasing = table._lease()
    await liveness.asking
    table.close()
    liveness.open()
    expect((await leasing).locked).toBe(false)
    expect(liveness.held.size).toBe(0)
  })
})

/** `store` with its first change followed by `then`, before the change's
 *  caller hears it went in. */
function afterFirstChange(store: CallStore, then: () => Promise<unknown>): CallStore {
  const change = store.change.bind(store)
  let first = true
  store.change = async (decide) => {
    const out = await change(decide)
    if (first) {
      first = false
      await then()
    }
    return out
  }
  return store
}

describe('turn scopes', () => {
  it('stops a scope’s calls and refuses its later starts', async () => {
    const table = new CallTable()
    const mine = await table.start('terminal', 'sleep 9', { scope: 'turn-a', run: 'r1' })
    const theirs = await table.start('terminal', 'sleep 9', { scope: 'turn-b', run: 'r2' })
    const unscoped = await table.start('terminal', 'sleep 9')
    expect(await table.cancel({ scopes: ['turn-a'] })).toEqual([mine.id])
    expect([mine.killed, theirs.killed, unscoped.killed]).toEqual([true, false, false])
    expect(mine.signal.aborted).toBe(true)
    await expect(table.start('terminal', 'echo late', { scope: 'turn-a' })).rejects.toThrow(
      ScopeClosedError,
    )
    // nothing was recorded for the refused start
    expect((await table.calls()).map((c) => c.id)).toEqual([mine.id, theirs.id, unscoped.id])
    await (await table.start('terminal', 'echo', { scope: 'turn-b' })).finish('done')
    for (const live of [mine, theirs, unscoped]) await live.finish(live.killed ? 'killed' : 'done')
  })

  it('with stop forked, stops only the forked calls and still closes the scope', async () => {
    const table = new CallTable()
    const inPlace = await table.start('terminal', 'sleep 9', { scope: 'turn-a' })
    const forked = await table.start('run_ts', 'while (true) {}', {
      scope: 'turn-a',
      fork: 's.call-1',
    })
    expect(await table.cancel({ scopes: ['turn-a'], stop: 'forked' })).toEqual([forked.id])
    expect([inPlace.killed, forked.killed]).toEqual([false, true])
    await expect(
      table.start('run_ts', 'late', { scope: 'turn-a', fork: 's.call-2' }),
    ).rejects.toThrow(ScopeClosedError)
    await inPlace.finish('done')
    await forked.finish('killed')
  })

  it('closes a scope before any call starts in it', async () => {
    const table = new CallTable()
    expect(await table.cancel({ scopes: ['turn-a'] })).toEqual([])
    expect(await table.closed('turn-a')).toBe(true)
    expect(await table.closed(null)).toBe(false)
    await expect(table.start('terminal', 'echo', { scope: 'turn-a' })).rejects.toThrow(
      /turn attempt "turn-a" was stopped: terminal did not start/,
    )
  })

  it('unsay takes run ids, not one id', async () => {
    const table = new CallTable()
    const refused = table.unsay('r1')
    await expect(refused).rejects.toBeInstanceOf(TypeError)
    await expect(refused).rejects.toThrow(/collection of run ids/)
  })

  it('unsays every attempt of a run', async () => {
    const table = new CallTable()
    const first = await table.start('terminal', 'echo', { scope: 'turn-a', run: 'r1' })
    await first.finish('done')
    const second = await table.start('terminal', 'sleep 9', { scope: 'turn-b', run: 'r1' })
    const other = await table.start('terminal', 'sleep 9', { scope: 'turn-c', run: 'r2' })
    expect(await table.unsay(['r1'])).toEqual([second.id])
    expect([second.killed, other.killed]).toEqual([true, false])
    for (const scope of ['turn-a', 'turn-b']) {
      await expect(table.start('terminal', 'echo', { scope })).rejects.toThrow(ScopeClosedError)
    }
    await second.finish('killed')
    await other.finish('done')
  })

  it('forgets a closed scope after orphanAfter', async () => {
    let now = 0
    const table = new CallTable({ now: () => now, beatEvery: 10, orphanAfter: 100 })
    await table.cancel({ scopes: ['turn-a'] })
    await expect(table.start('terminal', 'echo', { scope: 'turn-a' })).rejects.toThrow(
      ScopeClosedError,
    )
    now += 100
    await (await table.start('terminal', 'echo', { scope: 'turn-a' })).finish('done')
    // a reconcile forgets it too
    await table.cancel({ scopes: ['turn-b'] })
    now += 100
    expect(await table.reconcile()).toBe(false)
    expect(await table.closed('turn-b')).toBe(false)
  })

  it('marks finished and running calls quiet when it unsays them', async () => {
    const table = new CallTable()
    const done = await table.start('terminal', 'echo', { scope: 'turn-a', run: 'r1' })
    await done.finish('done')
    const running = await table.start('terminal', 'sleep 9', { scope: 'turn-a', run: 'r1' })
    expect(await table.unsay(['r1'])).toEqual([running.id])
    await running.finish('killed')
    expect(await table.get(done.id)).toMatchObject({ quiet: true, state: 'done' })
    expect(await table.get(running.id)).toMatchObject({ quiet: true, state: 'killed' })
  })

  it('asks another table’s call to stop, and closes the scope for it too', async () => {
    const { make } = await shared()
    const owner = make()
    const live = await owner.start('terminal', 'sleep 9', { scope: 'turn-a', run: 'r1' })
    const other = make()
    expect(await other.cancel({ scopes: ['turn-a'] })).toEqual([live.id])
    expect((await other.get(live.id)).killRequested).toBe(true)
    for (let i = 0; !live.killed; i++) {
      expect(i, 'the owner never stopped its call').toBeLessThan(500)
      await nap(5)
    }
    await live.finish('killed')
    await expect(owner.start('terminal', 'echo', { scope: 'turn-a' })).rejects.toThrow(
      ScopeClosedError,
    )
    owner.close()
  })

  it('names a run named late on the calls already started', async () => {
    const table = new CallTable()
    const live = await table.start('terminal', 'sleep 9', { scope: 'turn-a' })
    expect((await table.get(live.id)).run).toBeNull()
    void table._bindRun('turn-a', 'r1')
    expect((await table.get(live.id)).run).toBe('r1')
    expect(await table.unsay(['r1'])).toEqual([live.id])
    await live.finish('killed')
  })

  it('names a run named late on a call that starts after', async () => {
    const table = new CallTable()
    await table._bindRun('turn-a', 'r1')
    const live = await table.start('terminal', 'echo', { scope: 'turn-a' })
    expect((await table.get(live.id)).run).toBe('r1')
    await live.finish('done')
    // named while the row goes in
    let named: Promise<void> | null = null
    const records = new KvCallStore(await newKV(), 's')
    const midway = new CallTable({ records, liveness: null })
    const change = records.change.bind(records)
    records.change = (decide) =>
      change(async (rows, read) => {
        const out = await decide(rows, read)
        named ??= midway._bindRun('turn-b', 'r2')
        return out
      })
    const late = await midway.start('terminal', 'echo', { scope: 'turn-b' })
    await named
    expect((await midway.get(late.id)).run).toBe('r2')
    await late.finish('done')
  })

  it('kills a call cancelled before its handle is registered', async () => {
    const kv = await newKV()
    for (const records of [new MemoryCallStore(), new KvCallStore(kv, 's')]) {
      let table: CallTable | null = null
      let stopped: string[] = []
      afterFirstChange(records, async () => {
        // the row is in; the live handle isn't registered yet
        stopped = await (table as CallTable).cancel({ scopes: ['turn-a'] })
      })
      table = new CallTable({ records, liveness: null })
      const live = await table.start('terminal', 'sleep 9', { scope: 'turn-a', run: 'r1' })
      expect(stopped).toEqual([live.id])
      expect(live.killed).toBe(true)
      expect(await live._decide()).toBe('drop')
      await live.finish('killed')
    }
  })

  it('keeps scopes and quiet in the shared encoding', async () => {
    const kv = await newKV()
    const table = new CallTable({ records: new KvCallStore(kv, 's'), liveness: null })
    const live = await table.start('terminal', 'echo', { scope: 'turn-a', run: 'r1' })
    await live.finish('done')
    await table.unsay(['r1'])
    const again = new CallTable({ records: new KvCallStore(kv, 's'), liveness: null })
    expect(await again.get(live.id)).toMatchObject({ scope: 'turn-a', run: 'r1', quiet: true })
    expect(await again.closed('turn-a')).toBe(true)
  })

  it('withdraws the pending note of a call it unsays, and tells of it no more', async () => {
    const inbox = new Inbox()
    const table = new CallTable({ inbox })
    const live = await table.start('terminal', 'slow', { scope: 'turn-a', run: 'r1' })
    await live.finish('done', { output: 'slow done', detached: true })
    expect(await table.tell()).toBe(1)
    expect((await inbox.pending()).map((n) => n.call)).toEqual([live.id])
    expect(await table.unsay(['r1'])).toEqual([])
    expect(await inbox.pending()).toEqual([])
    expect(await table.reconcile()).toBe(false)
    expect(await inbox.pending()).toEqual([])
  })

  it('keeps a told call while its note is queued, so an unsay still takes it back', async () => {
    const inbox = new Inbox()
    const table = new CallTable({ inbox, keep: 0 })
    const live = await table.start('terminal', 'slow', { scope: 'turn-a', run: 'r1' })
    await live.finish('done', { output: 'slow done', detached: true })
    expect(await table.tell()).toBe(1)
    // later calls finish, and trim: the row stays while its note is queued
    await (await table.start('terminal', 'echo')).finish('done')
    expect(await table.reconcile()).toBe(false)
    expect(await table.get(live.id)).toMatchObject({ noted: true, heard: false })
    await table.unsay(['r1'])
    expect(await inbox.pending()).toEqual([])
    // unsaid, its note taken back: the next trim lets it go
    await (await table.start('terminal', 'echo')).finish('done')
    await expect(table.get(live.id)).rejects.toThrow(UnknownCallError)
  })

  it('lets a told call go once its note was read in a turn that ended', async () => {
    const inbox = new Inbox()
    const table = new CallTable({ inbox, keep: 0 })
    const live = await table.start('terminal', 'slow')
    await live.finish('done', { detached: true })
    await table.tell()
    await inbox.drain()
    // delivered, not settled: an attempt thrown away would queue it again
    expect(await table.reconcile()).toBe(false)
    expect((await table.get(live.id)).heard).toBe(false)
    await inbox.settle()
    expect(await table.reconcile()).toBe(false)
    await expect(table.get(live.id)).rejects.toThrow(UnknownCallError)
  })

  it('takes back a note that goes in as its call is unsaid', async () => {
    const inbox = new Inbox()
    const table = new CallTable({ inbox })
    const put = inbox.put.bind(inbox)
    const withdraw = inbox.withdraw.bind(inbox)
    inbox.put = async (text, opts = {}) => {
      const note = await put(text, opts)
      if (opts.call != null) {
        // the unsay looked for the note just before it went in
        inbox.withdraw = async () => false
        await table.unsay(['r1'])
        inbox.withdraw = withdraw
      }
      return note
    }
    const live = await table.start('terminal', 'slow', { scope: 'turn-a', run: 'r1' })
    await live.finish('done', { detached: true })
    expect(await table.tell()).toBe(1)
    expect(await table.get(live.id)).toMatchObject({ quiet: true, noted: false })
    expect(await inbox.pending()).toEqual([])
  })
})

describe('the sweep', () => {
  it('needs the store the table was built with', async () => {
    await expect(new CallTable().sweep({ idle: 0 })).rejects.toThrow(/without store/)
  })

  it('deletes the scratch session a lost call left, once the call is over for idle', async () => {
    const store = await Store.open(await newKV())
    await (await store.open('s')).close()
    await (await store.fork('s', 's.call-t1')).close()
    const table = store.calls('s', { liveness: null })
    const now = Date.now()
    await table.records.change((rows) => {
      rows.calls.set('t1', {
        ...NOT_A_RUN,
        id: 't1',
        tool: 'run_ts',
        summary: 'print(1)',
        state: 'lost',
        started: now,
        finished: now,
        error: false,
        commit: null,
        fork: 's.call-t1',
        owner: 'gone',
        locked: false,
        beat: now,
        killRequested: false,
        landing: false,
        detached: false,
        noted: false,
        heard: false,
        scope: null,
        run: null,
        quiet: false,
      })
      rows.next = 2
      return { result: undefined }
    })

    expect(await table.sweep({ idle: 3_600_000 })).toEqual([])
    expect(await store.sessions()).toContain('s.call-t1')
    expect(await table.sweep({ idle: 0 })).toEqual(['s.call-t1'])
    expect(await store.sessions()).not.toContain('s.call-t1')
    expect((await table.get('t1')).fork).toBeNull()
    table.close()
  })
  async function lostForks(names: string[]) {
    const store = await Store.open(await newKV())
    await (await store.open('s')).close()
    for (const name of names) await (await store.fork('s', name)).close()
    const table = store.calls('s', { liveness: null })
    const now = Date.now()
    await table.records.change((rows) => {
      names.forEach((fork, i) => {
        const id = `t${i + 1}`
        rows.calls.set(id, {
          ...NOT_A_RUN,
          id,
          tool: 'run_ts',
          summary: 'print(1)',
          state: 'lost',
          started: now,
          finished: now,
          error: false,
          commit: null,
          fork,
          owner: 'gone',
          locked: false,
          beat: now,
          killRequested: false,
          landing: false,
          detached: false,
          noted: false,
          heard: false,
          scope: null,
          run: null,
          quiet: false,
        })
      })
      rows.next = names.length + 1
      return { result: undefined }
    })
    return { store, table }
  }

  it("deletes calls' scratch sessions in one delete", async () => {
    const forks = ['s.call-t1', 's.call-t2', 's.call-t3']
    const { store, table } = await lostForks(forks)
    const remove = vi.spyOn(store, 'delete')
    expect(await table.sweep({ idle: 0 })).toEqual(forks)
    expect(remove).toHaveBeenCalledTimes(1)
    expect(await store.sessions()).toEqual(['s'])
    table.close()
  })

  it('tries each scratch session alone after a delete fails, leaving the one that still fails', async () => {
    const forks = ['s.call-t1', 's.call-t2', 's.call-t3']
    const { store, table } = await lostForks(forks)
    const remove = store.delete.bind(store)
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.spyOn(store, 'delete').mockImplementation(async (names) => {
      const list = typeof names === 'string' ? [names] : [...names]
      if (list.includes('s.call-t2')) throw new Error('refused')
      await remove(list)
    })
    expect(await table.sweep({ idle: 0 })).toEqual(['s.call-t1', 's.call-t3'])
    expect(await store.sessions()).toEqual(['s', 's.call-t2'])
    expect((await table.get('t2')).fork).toBe('s.call-t2')
    expect((await table.get('t1')).fork).toBeNull()
    table.close()
  })
})
