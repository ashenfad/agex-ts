/**
 * Inbox stores: the same rules in memory and in a store's KV, a session's
 * shared inbox, and the leases that give back what a closed tab held.
 */

import type { KVStore } from '@agex-ts/kvgit'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  INBOX_PREFIX,
  Inbox,
  type InboxOptions,
  type InboxStore,
  InvalidNameError,
  KvInboxStore,
  type Liveness,
  MemoryInboxStore,
  ReadOnlyError,
  Store,
  Wake,
  webLocks,
} from '../src/index'
import { newKV } from './backends'

afterEach(() => {
  vi.restoreAllMocks()
})

const png = (...bytes: number[]) => new Uint8Array([137, 80, 78, 71, ...bytes])

/** Every key under `prefix` in `kv`. */
async function keysUnder(kv: KVStore, prefix: string): Promise<string[]> {
  const out: string[] = []
  for await (const key of kv.keys(prefix)) out.push(key)
  return out.sort()
}

/** Owners held until released, as Web Locks would hold them. */
class FakeLiveness implements Liveness {
  readonly held = new Set<string>()
  asked = 0

  async hold(owner: string): Promise<void> {
    this.held.add(owner)
  }

  release(owner: string): void {
    this.held.delete(owner)
  }

  async alive(owners: Iterable<string>): Promise<ReadonlySet<string>> {
    this.asked += 1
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

type Opener = () => Promise<(opts?: Omit<InboxOptions, 'store'>) => Inbox>

/** Each store, opened as a function making inbox objects on the same
 *  notes: one store object in memory, a store object each on a KV. */
const STORES: ReadonlyArray<readonly [string, Opener]> = [
  [
    'memory',
    async () => {
      const store = new MemoryInboxStore()
      return (opts = {}) => new Inbox({ liveness: null, ...opts, store })
    },
  ],
  [
    'kv',
    async () => {
      const kv = await newKV()
      return (opts = {}) => new Inbox({ liveness: null, ...opts, store: new KvInboxStore(kv, 's') })
    },
  ],
]

describe.each(STORES)('the %s store', (_name, open) => {
  it('is an inbox store', async () => {
    const store: InboxStore = (await open())().store
    expect(typeof store.change).toBe('function')
  })

  it('keeps arrival order across objects', async () => {
    const make = await open()
    const [a, b] = [make(), make()]
    await a.put('one')
    await b.put('two')
    await a.put('three')
    expect((await b.pending()).map((n) => n.text)).toEqual(['one', 'two', 'three'])
  })

  it('returns the note already there to a retried put', async () => {
    const make = await open()
    const [a, b] = [make(), make()]
    const note = await a.put('hello', { id: 'msg-1', label: 'pat' })
    expect(await b.put('hello', { id: 'msg-1', label: 'pat' })).toEqual(note)
    expect(await a.pending()).toEqual([note])
    await a.drain()
    expect(await b.put('hello', { id: 'msg-1', label: 'pat' })).toEqual(note)
    expect(await b.pending()).toEqual([])
  })

  it('refuses an id reused for a different note', async () => {
    const inbox = (await open())()
    await inbox.put('hello', { id: 'msg-1' })
    await expect(inbox.put('goodbye', { id: 'msg-1' })).rejects.toThrow(/different text/)
    await expect(inbox.put('hello', { id: 'msg-1', kind: 'event' })).rejects.toThrow(
      /different kind/,
    )
    await expect(inbox.put('hello', { id: 'msg-1', label: 'x' })).rejects.toThrow(/different label/)
    await expect(inbox.put('hello', { id: 'msg-1', call: 't1.x' })).rejects.toThrow(
      /different call/,
    )
  })

  it('keeps whichever note came first for an ifAbsent put', async () => {
    const make = await open()
    const [a, b] = [make(), make()]
    const first = await a.put('push to main', { id: 'evt-9', kind: 'event', ifAbsent: true })
    const second = await b.put('main was pushed', { id: 'evt-9', kind: 'event', ifAbsent: true })
    expect(second).toEqual(first)
    expect((await a.pending()).map((n) => n.text)).toEqual(['push to main'])
  })

  it('needs an id for an ifAbsent put', async () => {
    const inbox = (await open())()
    await expect(inbox.put('x', { ifAbsent: true })).rejects.toThrow(TypeError)
  })

  it('takes a note id only as a short printable token', async () => {
    const inbox = (await open())()
    for (const id of ['', 'has space', 'tab\there', 'x'.repeat(201)]) {
      await expect(inbox.put('x', { id })).rejects.toThrow(TypeError)
    }
    expect((await inbox.put('x', { id: 'x'.repeat(200) })).id).toHaveLength(200)
    expect((await inbox.put('x', { id: 'a/b:c' })).id).toBe('a/b:c')
  })

  it('remembers a done note, minted or named, until doneTtl', async () => {
    let now = 1000
    const inbox = (await open())({ doneTtl: 100, now: () => now })
    const minted = await inbox.put('minted')
    const named = await inbox.put('named', { id: 'n-1' })
    await inbox.drain()
    await inbox.settle()
    now = 1099
    expect(await inbox._state(minted.id)).toBe('settled')
    expect(await inbox.put('named', { id: 'n-1' })).toEqual(named)
    expect(await inbox.pending()).toEqual([])
    now = 1100
    expect(await inbox._state(minted.id)).toBeNull()
    expect((await inbox.put('again', { id: 'n-1' })).text).toBe('again')
    expect((await inbox.pending()).map((n) => n.text)).toEqual(['again'])
  })

  it('ends a withdrawn note withdrawn, and a retried put leaves it so', async () => {
    const inbox = (await open())()
    const note = await inbox.put('x', { id: 'w-1' })
    expect(await inbox.withdraw(note.id)).toBe(true)
    expect(await inbox._state('w-1')).toBe('withdrawn')
    await inbox.put('x', { id: 'w-1' })
    expect(await inbox.pending()).toEqual([])
    expect(await inbox.withdraw('w-1')).toBe(false)
  })

  it('retires notes in any state and says what each was', async () => {
    const inbox = (await open())()
    const read = await inbox.put('read')
    await inbox.drain()
    const unread = await inbox.put('unread')
    const done = await inbox.put('done')
    await inbox.withdraw(done.id)
    const before = await inbox.retire([read.id, unread.id, done.id, 'never'])
    expect([...before]).toEqual([
      [read.id, 'delivered'],
      [unread.id, 'pending'],
      [done.id, 'withdrawn'],
    ])
    expect(await inbox._state(read.id)).toBe('settled')
    expect(await inbox._state(unread.id)).toBe('withdrawn')
    expect([await inbox.pending(), await inbox.delivered()]).toEqual([[], []])
  })

  it('never delivers a retired note again', async () => {
    const inbox = (await open())()
    const note = await inbox.put('x', { id: 'r-1' })
    await inbox.drain()
    await inbox.retire([note.id])
    expect(await inbox._requeue()).toBe(0)
    expect(await inbox._recover()).toBe(0)
    await inbox.put('x', { id: 'r-1' })
    expect(await inbox.drain()).toEqual([])
  })

  it('writes nothing to retire nothing', async () => {
    const inbox = (await open())()
    const change = vi.spyOn(inbox.store, 'change')
    expect((await inbox.retire([])).size).toBe(0)
    expect(change).not.toHaveBeenCalled()
  })

  it('settles and requeues only its own attempt', async () => {
    const make = await open()
    const [a, b] = [make(), make()]
    await a.put('one')
    await a.drain()
    await a.put('two')
    await b.drain()
    expect(await b._requeue()).toBe(1)
    await a.settle()
    expect((await a.pending()).map((n) => n.text)).toEqual(['two'])
    expect(await a.delivered()).toEqual([])
  })

  it('requeues what was delivered ahead of what came since', async () => {
    const inbox = (await open())()
    await inbox.put('first')
    await inbox.drain()
    await inbox.put('later')
    expect(await inbox._requeue()).toBe(1)
    expect((await inbox.pending()).map((n) => n.text)).toEqual(['first', 'later'])
  })

  it('restores just the notes given, in the order given', async () => {
    const inbox = (await open())()
    await inbox.put('a')
    await inbox.put('b')
    await inbox.put('c')
    const [a, b, c] = await inbox.drain()
    await inbox.put('d')
    await inbox.restore([c, a].map((n) => n as NonNullable<typeof n>))
    expect((await inbox.pending()).map((n) => n.text)).toEqual(['c', 'a', 'd'])
    expect((await inbox.delivered()).map((n) => n.text)).toEqual([b?.text])
  })

  it('puts back what the last attempt delivered when it begins another', async () => {
    const inbox = (await open())()
    await inbox.put('a')
    await inbox.drain()
    const before = inbox._attempt
    const after = await inbox.begin()
    expect(after).not.toBe(before)
    expect(inbox._attempt).toBe(after)
    expect((await inbox.pending()).map((n) => n.text)).toEqual(['a'])
  })

  it('keeps a claim as its own attempt until it is begun', async () => {
    const make = await open()
    const [a, b] = [make(), make()]
    await a.put('waiting')
    const [attempt, claimed] = await b._claim()
    expect(claimed.map((n) => n.text)).toEqual(['waiting'])
    expect(attempt).not.toBe(b._attempt)
    // the current attempt's settle leaves the claim alone
    await b.settle()
    expect(await b.delivered({ attempt })).toHaveLength(1)
    await a.begin(attempt)
    expect(a._attempt).toBe(attempt)
    await a.settle()
    expect(await a.delivered()).toEqual([])
  })

  it('hands back a claim not taken up', async () => {
    const inbox = (await open())()
    await inbox.put('waiting')
    const [attempt] = await inbox._claim()
    expect(await inbox._requeue({ attempt })).toBe(1)
    expect((await inbox.pending()).map((n) => n.text)).toEqual(['waiting'])
  })

  it('requeues a note behind one still pending from before it', async () => {
    const inbox = (await open())()
    await inbox.put('said first')
    await inbox.drain()
    await inbox.put('said second')
    const [attempt] = await inbox._claim()
    await inbox.put('said third')
    expect(await inbox._requeue()).toBe(1)
    expect(await inbox._requeue({ attempt })).toBe(1)
    expect((await inbox.pending()).map((n) => n.text)).toEqual([
      'said first',
      'said second',
      'said third',
    ])
  })

  it('claims just the notes named', async () => {
    const inbox = (await open())()
    const a = await inbox.put('a')
    await inbox.put('b')
    const [attempt, claimed] = await inbox._claim([a.id])
    expect(claimed.map((n) => n.id)).toEqual([a.id])
    expect((await inbox.pending()).map((n) => n.text)).toEqual(['b'])
    expect((await inbox.delivered({ attempt })).map((n) => n.text)).toEqual(['a'])
    await inbox.begin(attempt)
    await inbox.settle()
    expect(await inbox.delivered()).toEqual([])
    expect((await inbox.pending()).map((n) => n.text)).toEqual(['b'])
  })

  it('claims the named notes still pending, in queue order', async () => {
    const inbox = (await open())()
    const [a, b, c] = [await inbox.put('a'), await inbox.put('b'), await inbox.put('c')]
    const [, claimed] = await inbox._claim([c.id, a.id, 'never-here'])
    expect(claimed.map((n) => n.id)).toEqual([a.id, c.id])
    expect((await inbox.pending()).map((n) => n.id)).toEqual([b.id])
  })

  it('claims nothing of a note another took first, and leaves the rest', async () => {
    const make = await open()
    const [host, other] = [make(), make()]
    const a = await host.put('a')
    await other.drain()
    const b = await host.put('b')
    const [attempt, claimed] = await host._claim([a.id])
    expect(claimed).toEqual([])
    expect((await host.pending()).map((n) => n.id)).toEqual([b.id])
    expect(await host.delivered({ attempt })).toEqual([])
    const withdrawn = await host.put('c')
    expect(await host.withdraw(withdrawn.id)).toBe(true)
    expect((await host._claim([withdrawn.id]))[1]).toEqual([])
  })

  it('requeues a note claimed out of order behind the earlier one', async () => {
    const inbox = (await open())()
    await inbox.put('said first')
    const second = await inbox.put('said second')
    const [attempt] = await inbox._claim([second.id])
    await inbox.put('said third')
    expect(await inbox._requeue({ attempt })).toBe(1)
    expect((await inbox.pending()).map((n) => n.text)).toEqual([
      'said first',
      'said second',
      'said third',
    ])
  })

  it('claims nothing for no ids, and wants a collection of ids', async () => {
    const inbox = (await open())()
    const note = await inbox.put('a')
    const [attempt, claimed] = await inbox._claim([])
    expect(claimed).toEqual([])
    expect(await inbox.delivered({ attempt })).toEqual([])
    await expect(inbox._claim(note.id)).rejects.toThrow(/collection of note ids/)
    expect((await inbox.pending()).map((n) => n.id)).toEqual([note.id])
  })

  it('keeps a note’s fields and its answer', async () => {
    const make = await open()
    const answer = {
      text: 'the rates are 4 and 7',
      status: 'completed',
      ref: 's.scout@abc',
      branch: 's.scout',
      changed: ['/workspace/rates.md'],
      uncommitted: false,
      provenance: null,
    }
    const note = await make({ now: () => 77 }).put('found', {
      kind: 'mechanism',
      label: 'delegate scout',
      call: 't3.tab',
      answer: answer as never,
    })
    const [read] = await make().pending()
    expect(read).toEqual(note)
    expect(read).toMatchObject({ kind: 'mechanism', label: 'delegate scout', call: 't3.tab' })
    expect(read?.answer).toEqual(answer)
    expect(read?.created).toBe(77)
  })

  it('keeps a note’s images, and a retried put must carry the same', async () => {
    const make = await open()
    const note = await make().put('see', {
      id: 'img-1',
      images: [{ png: png(1), label: 'before' }, { png: png(2) }],
    })
    const [read] = await make().pending()
    expect(read?.images.map((image) => [[...image.png], image.label])).toEqual([
      [[...png(1)], 'before'],
      [[...png(2)], ''],
    ])
    expect(await make().put('see', { id: 'img-1', images: note.images })).toEqual(read)
    await expect(make().put('see', { id: 'img-1', images: [{ png: png(9) }] })).rejects.toThrow(
      /different images/,
    )
  })

  it('keeps each image’s format, PNG unless given', async () => {
    const make = await open()
    const note = await make().put('see', {
      id: 'img-2',
      images: [{ png: png(1), label: 'shot', format: 'webp' }, { png: png(2) }],
    })
    const [read] = await make().pending()
    expect(read?.images.map((image) => [image.label, image.format])).toEqual([
      ['shot', 'webp'],
      ['', 'png'],
    ])
    expect(await make().put('see', { id: 'img-2', images: note.images })).toEqual(read)
    await expect(
      make().put('see', {
        id: 'img-2',
        images: [{ ...note.images[0], format: 'jpeg' }, note.images[1]] as never,
      }),
    ).rejects.toThrow(/different images/)
    await expect(
      make().put('x', { images: [{ png: png(1), format: 'bmp' as never }] }),
    ).rejects.toThrow(/png, jpeg, gif or webp/)
  })

  it('takes a note image only as bytes', async () => {
    const inbox = (await open())()
    await expect(inbox.put('x', { images: [{ png: 'base64' as never }] })).rejects.toThrow(
      TypeError,
    )
  })

  it('never lets a delivery and a claim both take a note', async () => {
    const make = await open()
    const [a, b] = [make(), make()]
    for (let round = 0; round < 5; round++) {
      await a.put(`n${round}`)
      const [drained, [, claimed]] = await Promise.all([a.drain(), b._claim()])
      expect(drained.length + claimed.length).toBe(1)
    }
  })

  it('never lets a delivery and a claim by id both take a note', async () => {
    const make = await open()
    const [a, b] = [make(), make()]
    for (let round = 0; round < 5; round++) {
      const wanted = await a.put(`wanted ${round}`)
      const behind = await a.put(`behind ${round}`)
      const [drained, [, claimed]] = await Promise.all([a.drain(), b._claim([wanted.id])])
      expect(claimed.map((n) => n.id)).not.toContain(behind.id)
      const left = (await a.pending()).map((n) => n.id)
      expect(
        [...drained, ...claimed]
          .map((n) => n.id)
          .concat(left)
          .sort(),
      ).toEqual([wanted.id, behind.id].sort())
    }
  })

  it('makes one note of one id put by two objects at once', async () => {
    const make = await open()
    const [a, b] = [make(), make()]
    const [x, y] = await Promise.all([a.put('hi', { id: 'once' }), b.put('hi', { id: 'once' })])
    expect(x).toEqual(y)
    expect(await a.pending()).toHaveLength(1)
  })

  it('keeps every put two objects make at once', async () => {
    const make = await open()
    const [a, b] = [make(), make()]
    await Promise.all(Array.from({ length: 10 }, (_, i) => (i % 2 === 0 ? a : b).put(`n${i}`)))
    expect((await a.pending()).map((n) => n.text).sort()).toEqual(
      Array.from({ length: 10 }, (_, i) => `n${i}`).sort(),
    )
  })
})

describe('waiting', () => {
  it('wakes at once for a put through the same object', async () => {
    const inbox = new Inbox()
    const waiting = inbox.wait()
    await inbox.put('here')
    expect((await waiting).map((n) => n.text)).toEqual(['here'])
  })

  it('returns what is already pending without waiting', async () => {
    const inbox = new Inbox()
    await inbox.put('here')
    expect(await inbox.wait(0)).toHaveLength(1)
  })

  it('gives up after its timeout with nothing', async () => {
    expect(await new Inbox().wait(5)).toEqual([])
  })

  it('sees what another object puts on a shared store, by polling', async () => {
    const kv = await newKV()
    const [a, b] = [
      new Inbox({ store: new KvInboxStore(kv, 's'), liveness: null }),
      new Inbox({ store: new KvInboxStore(kv, 's'), liveness: null }),
    ]
    const waiting = a.wait(2000, { poll: 5 })
    await b.put('from the other tab')
    expect((await waiting).map((n) => n.text)).toEqual(['from the other tab'])
  })

  it('stops on its signal', async () => {
    const stop = new AbortController()
    const waiting = new Inbox().wait(undefined, { signal: stop.signal })
    stop.abort(new Error('enough'))
    await expect(waiting).rejects.toThrow('enough')
  })
})

describe('a session’s shared inbox', () => {
  it('is shared by every workspace on the store', async () => {
    const store = await Store.open(await newKV())
    const [one, two] = [await store.open('s'), await store.open('s')]
    await one.inbox().put('hello')
    expect((await two.inbox().pending()).map((n) => n.text)).toEqual(['hello'])
    expect((await store.inbox('s').pending()).map((n) => n.text)).toEqual(['hello'])
    expect(one.inbox()).toBe(one.inbox())
    expect(store.inbox('s')).not.toBe(store.inbox('s'))
    expect(one.inbox().name).toBe('s')
    await one.close()
    await two.close()
  })

  it('keeps notes outside the session’s history', async () => {
    const store = await Store.open(await newKV())
    const ws = await store.open('s')
    const head = ws.head
    await ws.inbox().put('hello')
    expect(ws.head).toBe(head)
    const fork = await ws.fork('t')
    expect(await fork.inbox().pending()).toEqual([])
    await fork.close()
    await ws.close()
  })

  it('goes with the session when it is deleted', async () => {
    const kv = await newKV()
    const store = await Store.open(kv)
    const [s, sx] = [await store.open('s'), await store.open('s.x')]
    await s.inbox().put('a', { images: [{ png: png(1) }] })
    await sx.inbox().put('b')
    await s.close()
    await sx.close()
    expect(await keysUnder(kv, `${INBOX_PREFIX}s/`)).not.toEqual([])
    await store.delete('s')
    expect(await keysUnder(kv, `${INBOX_PREFIX}s/`)).toEqual([])
    expect((await store.inbox('s.x').pending()).map((n) => n.text)).toEqual(['b'])
  })

  it('is no frozen workspace’s', async () => {
    const store = await Store.open(await newKV())
    const ws = await store.open('s')
    await store.tags.add('s', 'v1')
    const frozen = await store.tags.at('v1')
    expect(() => frozen.inbox()).toThrow(ReadOnlyError)
    await frozen.close()
    await ws.close()
    expect(() => ws.inbox()).toThrow(ReadOnlyError)
  })

  it('needs a session’s name', async () => {
    const store = await Store.open(await newKV())
    expect(() => store.inbox('a/b')).toThrow(InvalidNameError)
    expect(() => store.inbox('')).toThrow(InvalidNameError)
  })

  it('keeps images out of the rows and the note bodies', async () => {
    const kv = await newKV()
    const inbox = new Inbox({ store: new KvInboxStore(kv, 's'), liveness: null })
    const note = await inbox.put('see', {
      id: 'note-137',
      images: [{ png: png(1), label: 'a' }, { png: png(2) }],
    })
    const prefix = `${INBOX_PREFIX}s/`
    expect(await keysUnder(kv, prefix)).toEqual([
      `${prefix}image/${note.id}/0`,
      `${prefix}image/${note.id}/1`,
      `${prefix}note/${note.id}`,
      `${prefix}state`,
    ])
    const body = new TextDecoder().decode((await kv.get(`${prefix}note/${note.id}`)) as Uint8Array)
    expect(JSON.parse(body)).toEqual({
      id: note.id,
      text: 'see',
      kind: 'principal',
      label: '',
      created: note.created,
      images: [{ label: 'a' }, { label: '' }],
    })
    expect(await kv.get(`${prefix}image/${note.id}/0`)).toEqual(png(1))
    expect(await kv.get(`${prefix}image/${note.id}/1`)).toEqual(png(2))
  })

  it('keeps the images of notes whose ids nest apart', async () => {
    const kv = await newKV()
    const inbox = new Inbox({ store: new KvInboxStore(kv, 's'), liveness: null })
    await inbox.put('outer', { id: 'x', images: [{ png: png(1) }] })
    await inbox.put('inner', { id: 'x/0', images: [{ png: png(2) }] })
    const notes = await inbox.pending()
    expect(notes.map((n) => [...(n.images[0]?.png ?? [])])).toEqual([[...png(1)], [...png(2)]])
    await inbox.retire(['x'])
    await inbox.put('newer', { id: 'y' })
    const [inner] = await inbox.pending()
    expect([...(inner?.images[0]?.png ?? [])]).toEqual([...png(2)])
  })

  it('drops the old images of a note put again under a forgotten id', async () => {
    const kv = await newKV()
    let now = 0
    const inbox = new Inbox({
      store: new KvInboxStore(kv, 's'),
      liveness: null,
      doneTtl: 10,
      now: () => now,
    })
    await inbox.put('old', { id: 'x', images: [{ png: png(1) }, { png: png(2) }] })
    await inbox.withdraw('x')
    now = 10
    await inbox.put('new', { id: 'x', images: [{ png: png(3) }] })
    const prefix = `${INBOX_PREFIX}s/`
    expect(await keysUnder(kv, `${prefix}image/`)).toEqual([`${prefix}image/x/0`])
    const [note] = await inbox.pending()
    expect(note?.text).toBe('new')
    expect([...(note?.images[0]?.png ?? [])]).toEqual([...png(3)])
  })
})

describe('leases', () => {
  /** Two tabs on one store, a shared clock and a shared liveness. */
  async function tabs(opts: Omit<InboxOptions, 'store'> = {}) {
    const kv = await newKV()
    const clock = { now: 1_000_000 }
    const make = (more: Omit<InboxOptions, 'store'> = {}) =>
      new Inbox({
        store: new KvInboxStore(kv, 's'),
        now: () => clock.now,
        beatEvery: 1000,
        orphanAfter: 10_000,
        liveness: null,
        ...opts,
        ...more,
      })
    return { kv, clock, make }
  }

  it('puts an abandoned delivery back where it stood', async () => {
    const { clock, make } = await tabs()
    const [a, b] = [make(), make()]
    await a.put('held')
    await a.drain()
    await a.put('later')
    clock.now += 9_999
    expect(await b._recover()).toBe(0)
    clock.now += 1
    expect(await b._recover()).toBe(1)
    expect((await b.pending()).map((n) => n.text)).toEqual(['held', 'later'])
    a.close()
  })

  it('never recovers its own attempt', async () => {
    const { clock, make } = await tabs()
    const a = make()
    await a.put('held')
    await a.drain()
    clock.now += 60_000
    expect(await a._recover()).toBe(0)
    expect(await a.delivered()).toHaveLength(1)
    a.close()
  })

  it('has nothing to recover once an attempt settles', async () => {
    const { clock, make } = await tabs()
    const [a, b] = [make(), make()]
    await a.put('read')
    await a.drain()
    await a.settle()
    clock.now += 60_000
    expect(await b._recover()).toBe(0)
  })

  it('keeps a delivery renewed before it lapses', async () => {
    const { clock, make } = await tabs()
    const [a, b] = [make(), make()]
    await a.put('held')
    await a.drain()
    clock.now += 9_000
    await a._renew()
    clock.now += 9_000
    expect(await b._recover()).toBe(0)
    clock.now += 1_000
    expect(await b._recover()).toBe(1)
    a.close()
  })

  it('recovers as a shared inbox drains, counts and claims', async () => {
    const { clock, make } = await tabs()
    const [a, b, c, d] = [make(), make(), make(), make()]
    await a.put('one')
    await a.drain()
    clock.now += 10_000
    expect((await b.pending()).map((n) => n.text)).toEqual(['one'])
    await b.drain()
    clock.now += 10_000
    expect((await c.drain()).map((n) => n.text)).toEqual(['one'])
    clock.now += 10_000
    const [, claimed] = await d._claim()
    expect(claimed.map((n) => n.text)).toEqual(['one'])
    for (const tab of [a, b, c, d]) tab.close()
  })

  it('stops renewing an attempt stuck past maxHold', async () => {
    const { clock, make } = await tabs({ maxHold: 30_000 })
    const [a, b] = [make(), make()]
    await a.put('held')
    await a.drain()
    for (let i = 0; i < 3; i++) {
      clock.now += 9_000
      await a._renew()
    }
    expect(await b._recover()).toBe(0)
    clock.now += 9_000
    await a._renew()
    clock.now += 9_000
    await a._renew()
    // the last renewal that counted was at 27 s; 45 s in, it has lapsed
    expect(await b._recover()).toBe(1)
    a.close()
  })

  it('keeps the lease of a turn that keeps draining, even with nothing new', async () => {
    const { clock, make } = await tabs({ maxHold: 30_000 })
    const [a, b] = [make(), make()]
    await a.put('held')
    await a.drain()
    for (let i = 0; i < 6; i++) {
      clock.now += 9_000
      expect(await a.drain()).toEqual([])
      await a._renew()
    }
    expect(await b._recover()).toBe(0)
    a.close()
  })

  it('renews the wake opening across retries only while the turn makes progress', async () => {
    const { clock, make } = await tabs({ maxHold: 30_000 })
    const [a, b] = [make(), make()]
    try {
      await a.putSchedule('alert', { origin: 'watch', fire: '1' })
      const wake = new Wake()
      const [, notes] = await wake.take(a, await wake.next(a))
      expect(notes.map((n) => n.text)).toEqual(['alert'])
      for (let i = 0; i < 6; i++) {
        clock.now += 9_000
        if (i === 2) await a.begin()
        expect(await a.drain()).toEqual([])
        await a._renew()
      }
      expect(await b.pending()).toEqual([])
      // Draining a separate attempt doesn't keep a stalled wake alive.
      for (let i = 0; i < 6; i++) {
        clock.now += 9_000
        await a.drain({ attempt: 'other' })
        await a._renew()
      }
      expect((await b.pending()).map((n) => n.text)).toEqual(['alert'])
    } finally {
      a.close()
      b.close()
    }
  })

  it('holds an adopted claim for its adopter', async () => {
    const { clock, make } = await tabs()
    const [host, turn, other] = [make(), make(), make()]
    await host.put('waiting')
    const [attempt] = await host._claim()
    await turn.begin(attempt)
    host.close()
    clock.now += 9_000
    await turn._renew()
    clock.now += 9_000
    expect(await other._recover()).toBe(0)
    turn.close()
  })

  it('leaves an adopted claim to its adopter, though the claimer beats on', async () => {
    const liveness = new FakeLiveness()
    const { make } = await tabs({ liveness })
    const [host, turn, other] = [make(), make(), make()]
    await host.put('waiting')
    const [attempt] = await host._claim()
    await turn.begin(attempt)
    await host._renew()
    host.close()
    expect(await other._recover()).toBe(0)
    turn.close()
    expect((await other.pending()).map((n) => n.text)).toEqual(['waiting'])
  })

  it('takes a positive maxHold, and beats shorter than orphanAfter', () => {
    expect(() => new Inbox({ maxHold: 0 })).toThrow(RangeError)
    expect(() => new Inbox({ beatEvery: 10, orphanAfter: 10 })).toThrow(RangeError)
    expect(() => new Inbox({ maxHold: null })).not.toThrow()
  })

  it('recovers in memory only when asked', async () => {
    let now = 0
    const store = new MemoryInboxStore()
    const [a, b] = [
      new Inbox({ store, now: () => now, liveness: null }),
      new Inbox({ store, now: () => now, liveness: null }),
    ]
    await a.put('held')
    await a.drain()
    now += 10 * 60_000
    expect(await b.pending()).toEqual([])
    expect(await b.drain()).toEqual([])
    expect(await b._recover()).toBe(1)
    expect(await b.drain()).toHaveLength(1)
  })

  it('gives back at once what a closed tab held, where liveness can tell', async () => {
    const liveness = new FakeLiveness()
    const { make } = await tabs({ liveness })
    const [a, b] = [make(), make()]
    await a.put('held')
    await a.drain()
    expect(await b.pending()).toEqual([])
    a.close()
    expect((await b.pending()).map((n) => n.text)).toEqual(['held'])
  })

  it('leaves alone what a live tab holds, however long it is quiet', async () => {
    const liveness = new FakeLiveness()
    const { clock, make } = await tabs({ liveness })
    const [a, b] = [make(), make()]
    await a.put('held')
    await a.drain()
    clock.now += 9_999
    expect(await b._recover()).toBe(0)
    // beats still decide past orphanAfter: a tab alive and stuck lapses
    clock.now += 1
    expect(await b._recover()).toBe(1)
    a.close()
  })

  it('lets go of a lock that comes only after it closed', async () => {
    const liveness = new SlowLiveness()
    const { make } = await tabs({ liveness })
    const [a, b] = [make(), make()]
    await a.put('held')
    const drained = a.drain()
    await liveness.asking
    a.close()
    liveness.open()
    expect(await drained).toHaveLength(1)
    expect(liveness.held.size).toBe(0)
    const [row] = await a.store.rows()
    expect(row).toMatchObject({ state: 'delivered', owner: null })
    // nothing vouches for the delivery, so it lapses by its beats alone
    expect(await b.pending()).toEqual([])
  })

  it('writes no owner where liveness can’t vouch for it', async () => {
    const { make } = await tabs()
    const a = make()
    await a.put('held')
    await a.drain()
    const [row] = await a.store.rows()
    expect(row).toMatchObject({ state: 'delivered', attempt: a._attempt, owner: null })
    a.close()
  })

  it('asks no liveness when nothing is held elsewhere', async () => {
    const liveness = new FakeLiveness()
    const { make } = await tabs({ liveness })
    const a = make()
    await a.put('one')
    await a.pending()
    await a.drain()
    expect(liveness.asked).toBe(0)
    a.close()
  })

  it('renews on its beat while it lives, and lapses once closed', async () => {
    const kv = await newKV()
    const make = () =>
      new Inbox({
        store: new KvInboxStore(kv, 's'),
        beatEvery: 10,
        orphanAfter: 120,
        liveness: null,
      })
    const [a, b] = [make(), make()]
    await a.put('held')
    await a.drain()
    await new Promise((r) => setTimeout(r, 250))
    expect(await b._recover()).toBe(0)
    a.close()
    await new Promise((r) => setTimeout(r, 250))
    expect(await b._recover()).toBe(1)
  })

  it.skipIf(webLocks() === null)(
    'gives back at once what a closed workspace delivered, by Web Locks',
    async () => {
      const store = await Store.open(await newKV())
      const ws = await store.open('s')
      await ws.inbox().put('held')
      await ws.inbox().drain()
      const other = store.inbox('s')
      expect(await other.pending()).toEqual([])
      await ws.close()
      await new Promise((r) => setTimeout(r, 0))
      expect((await other.pending()).map((n) => n.text)).toEqual(['held'])
      other.close()
    },
  )
})

describe('web locks', () => {
  const locks = webLocks()

  it.skipIf(locks === null)('holds an owner until it is released', async () => {
    const live = locks as Liveness
    const owner = `test-${Math.random()}`
    expect(await live.alive([owner])).toEqual(new Set())
    await live.hold(owner)
    await live.hold(owner)
    expect(await live.alive([owner, 'nobody'])).toEqual(new Set([owner]))
    live.release(owner)
    await new Promise((r) => setTimeout(r, 0))
    expect(await live.alive([owner])).toEqual(new Set())
  })
})

describe.each(STORES)('schedule delivery on %s', (_name, open) => {
  it('never withdraws fires arriving during the opening schedule read', async () => {
    const make = await open()
    const writer = make()
    await writer.putSchedule('previous', { origin: 'watch', fire: '1' })
    const reader = make({
      scheduleOrigins: async () => {
        // The snapshot saw neither schedule. Both now exist and have fired.
        await writer.putSchedule('again', { origin: 'watch', fire: '2' })
        await writer.putSchedule('new', { origin: 'another', fire: '3' })
        return new Set<string>()
      },
    })
    expect(await reader.drainOpening()).toEqual([])
    const notes = await writer.drainOpening({
      scheduleOrigins: () => new Set(['watch', 'another']),
    })
    expect(notes.map((n) => n.text)).toEqual(['previous\n\nagain', 'new'])
    await writer.settle()
    writer.close()
    reader.close()
  })

  it('deduplicates concurrent puts until the group has been settled for the full TTL', async () => {
    const make = await open()
    let now = 0
    const opts = { now: () => now, doneTtl: 10 }
    const a = make(opts)
    const b = make(opts)
    const fire = { origin: 'status', fire: 'same/id' }
    const results = await Promise.all([a.putSchedule('ok', fire), b.putSchedule('ok', fire)])
    expect(results.filter(Boolean)).toHaveLength(1)
    now = 100
    expect(await b.putSchedule('retry', fire)).toBeNull()
    expect(await a.pending({ includeHeld: false })).toEqual([])
    expect(await a.drain()).toEqual([])
    expect(await a.drainOpening()).toMatchObject([{ hold: true, origin: 'status', text: 'ok' }])
    now += 100
    expect(await b.putSchedule('retry', fire)).toBeNull()
    await a.settle()
    a.close()
    b.close()
    const reopened = make(opts)
    now += 9
    expect(await reopened.putSchedule('retry', fire)).toBeNull()
    now++
    expect(await reopened.putSchedule('new', fire)).toMatchObject({ text: 'new' })
    for (const id of ['_schedule/x', '_schedule-receipt/y'])
      await expect(reopened.put('spoof', { id })).rejects.toThrow(/reserved/)
    reopened.close()
  })

  it('keeps four distinct texts, latest images, repeat counts and command provenance', async () => {
    const make = await open()
    const a = make()
    for (const [i, text] of ['old', 'build', 'ok', 'fail', 'ok', 'done'].entries()) {
      await a.putSchedule(text, {
        origin: 'daily',
        fire: String(i),
        images: [{ png: png(i) }],
        label: i === 5 ? 'ws-cron' : 'ws-wake',
        command: `check ${i}`,
        final: i === 0,
      })
    }
    const b = make({ scheduleOrigins: () => new Set() })
    const notes = await b.drainOpening()
    expect(notes).toMatchObject([
      { final: true, text: 'build\n\nfail\n\nok\n(and 1 earlier fire said the same)\n\ndone' },
    ])
    expect(notes[0]?.images.map((i) => i.png)).toEqual([1, 3, 4, 5].map((i) => png(i)))
    const text = b.render(notes)
    expect(text).toContain('check 4')
    expect(text).not.toContain('check 2')
    expect(text).toContain('ws-cron')
    expect(text).toContain('ws-wake')
    await b.settle()
    expect(await b.putSchedule('old', { origin: 'daily', fire: '0' })).toBeNull()
    b.close()
  })

  it('reads origins only for an opening and preserves final notes and ordinary tool deliveries', async () => {
    const origins = vi.fn(() => new Set(['exists']))
    const a = (await open())({ scheduleOrigins: origins })
    await a.putSchedule('gone', { origin: 'gone', fire: '1' })
    await a.putSchedule('still here', { origin: 'exists', fire: '2' })
    await a.putSchedule('last', { origin: 'removed', fire: '3', final: true })
    await a.put('ordinary')
    expect((await a.drain()).map((n) => n.text)).toEqual(['ordinary'])
    expect(origins).not.toHaveBeenCalled()
    expect((await a.drainOpening()).map((n) => n.text)).toEqual(['still here', 'last'])
    expect(origins).toHaveBeenCalledOnce()
    await a.settle()
    expect(await a.pending()).toEqual([])
    a.close()
  })

  it('rejoins a failed delivery and a newer group, including both receipts', async () => {
    const make = await open()
    const a = make()
    const b = make()
    const put = (fire: string) => b.putSchedule(fire, { origin: 'daily', fire })
    await put('one')
    const wake = new Wake()
    await wake.take(a, await wake.next(a))
    await put('two')
    expect((await a.delivered()).map((n) => n.text)).toEqual(['one'])
    await wake.ended('failed', { toolCalls: 1 })
    const notes = await b.drainOpening()
    expect(notes.map((n) => n.text)).toEqual(['one\n\ntwo'])
    expect(b.render(notes)).toContain('failed after 1 tool call.')
    await b.settle()
    expect(await put('one')).toBeNull()
    expect(await put('two')).toBeNull()
    a.close()
    b.close()
  })
})

it('recovers an abandoned wake into a newer group on the first drain after restart', async () => {
  const kv = await newKV()
  let now = 0
  const make = () =>
    new Inbox({
      store: new KvInboxStore(kv, 's'),
      liveness: null,
      now: () => now,
      beatEvery: 10,
      orphanAfter: 20,
    })
  const a = make()
  const wake = new Wake()
  await a.putSchedule('before', { origin: 'watch', fire: '1' })
  await wake.take(a, await wake.next(a))
  a.close()
  const b = make()
  await b.putSchedule('after', { origin: 'watch', fire: '2' })
  now = 21
  expect((await b.drainOpening()).map((n) => n.text)).toEqual(['before\n\nafter'])
  await b.settle()
  for (const fire of ['1', '2'])
    expect(await b.putSchedule('retry', { origin: 'watch', fire })).toBeNull()
  b.close()
})

describe.each(STORES)('concurrent schedule puts on %s', (_name, open) => {
  it('queues one group and remembers every competing writer', async () => {
    const make = await open()
    const ids = Array.from({ length: 16 }, (_, i) => String(i))
    const put = (fire: string) => make().putSchedule('failed', { origin: 'jobs', fire })
    expect((await Promise.all([...ids, ...ids].map(put))).filter(Boolean)).toHaveLength(16)
    const inbox = make()
    expect((await inbox.drainOpening()).map((n) => n.text)).toEqual([
      'failed\n(and 15 earlier fires said the same)',
    ])
    await inbox.settle()
    expect((await Promise.all(ids.map(put))).filter(Boolean)).toHaveLength(0)
    inbox.close()
  })
})
