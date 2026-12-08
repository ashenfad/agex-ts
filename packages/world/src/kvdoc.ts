/**
 * One small JSON document plus write-once bodies, changed atomically.
 *
 * The shape a shared inbox has: a state value every change reads and
 * rewrites (rows in order, a few fields each), and bodies too large to
 * rewrite with it (a note's text), each written once under an id and
 * removed with the row that names it. A body may carry blobs, raw bytes
 * too large even for its JSON (a note's images), each under a key of its
 * own, written with the body and removed with it.
 *
 * {@link KvDocument} keeps one in a `KVStore`, beside the repository's
 * keys and outside every commit: a change reads the state, lets the
 * caller decide, and writes back with a compare-and-swap expecting the
 * bytes it read, adding and removing bodies in the same batch. So a
 * change is atomic across every tab and worker on the store.
 * {@link MemoryDocument} is the same contract in memory.
 *
 * Reads through one object come after the changes it was asked for
 * before them, finished or failed, so a caller reads its own writes
 * without awaiting each one.
 *
 * `decide(state, read)` gets a copy of the state to edit in place and
 * `read(ids)`, which reads bodies from inside the change; it returns
 * what the caller gets back, the bodies it adds by id, and the ids whose
 * bodies it removes. It may run more than once, when another writer
 * gets there first, and nothing is written when it throws.
 */

import type { KVStore } from '@agex-ts/kvgit'
import { WorldError } from './errors'

/** How many times a change another writer overtook is tried before it
 *  gives up. */
export const CHANGE_ATTEMPTS = 50

/** Reads bodies by id from inside a change; an id with none is left out. */
export type Read<B> = (ids: Iterable<string>) => Promise<Map<string, B>>

/** What a change decided: what its caller gets back, the bodies it adds
 *  by id, and the ids whose bodies it removes. */
export interface Decision<B, R> {
  readonly result: R
  readonly added?: ReadonlyMap<string, B>
  readonly removed?: ReadonlySet<string>
}

export type Decide<S, B, R> = (state: S, read: Read<B>) => Decision<B, R> | Promise<Decision<B, R>>

/** A document's storage: what {@link MemoryDocument} and
 *  {@link KvDocument} share. */
export interface Document<S, B> {
  state(): Promise<S>
  bodies(ids: Iterable<string>): Promise<Map<string, B>>
  change<R>(decide: Decide<S, B, R>): Promise<R>
}

/** One change at a time, in the order asked: each waits for the last. */
class Queue {
  #tail: Promise<unknown> = Promise.resolve()

  run<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.#tail.then(fn)
    this.#tail = next.catch(() => {})
    return next
  }

  /** Settles once every change asked for so far has. */
  idle(): Promise<unknown> {
    return this.#tail
  }
}

/** The document in memory. `copy` copies the state, so a caller's edits
 *  never reach the held one until the change ends. */
export class MemoryDocument<S, B> implements Document<S, B> {
  #state: S
  readonly #bodies = new Map<string, B>()
  readonly #copy: (state: S) => S
  readonly #queue = new Queue()

  constructor(empty: S, copy: (state: S) => S) {
    this.#state = empty
    this.#copy = copy
  }

  async state(): Promise<S> {
    await this.#queue.idle()
    return this.#copy(this.#state)
  }

  async bodies(ids: Iterable<string>): Promise<Map<string, B>> {
    await this.#queue.idle()
    return this.#held(ids)
  }

  #held(ids: Iterable<string>): Map<string, B> {
    const out = new Map<string, B>()
    for (const id of ids) {
      const body = this.#bodies.get(id)
      if (body !== undefined) out.set(id, body)
    }
    return out
  }

  change<R>(decide: Decide<S, B, R>): Promise<R> {
    return this.#queue.run(async () => {
      const state = this.#copy(this.#state)
      const decision = await decide(state, async (ids) => this.#held(ids))
      this.#state = state
      const added = decision.added ?? new Map<string, B>()
      for (const [id, body] of added) this.#bodies.set(id, body)
      for (const id of decision.removed ?? []) if (!added.has(id)) this.#bodies.delete(id)
      return decision.result
    })
  }
}

/** How a {@link KvDocument} keeps the raw bytes a body carries: blob `n`
 *  of body `id` under `prefix + dir + id + '/' + n`, in a directory of
 *  their own, since an id may hold a `/`. */
export interface Blobs<B> {
  readonly dir: string
  /** The blobs a body carries, in order. */
  of(body: B): readonly Uint8Array[]
  /** How many blobs a stored body (its dumped bytes) carries. */
  count(raw: Uint8Array): number
  /** A loaded body with its blobs put back, in order. */
  attach(body: B, blobs: readonly Uint8Array[]): B
}

export interface KvDocumentOptions<S, B> {
  /** Where bodies go under the prefix (`note/`). */
  readonly bodyDir: string
  readonly empty: () => S
  /** The state as bytes, the same bytes every time: a change that
   *  leaves them as they were writes nothing. */
  readonly encode: (state: S) => Uint8Array
  readonly decode: (raw: Uint8Array) => S
  readonly dump: (body: B) => Uint8Array
  readonly load: (raw: Uint8Array) => B
  /** What the document is, for an error. */
  readonly what: string
  readonly blobs?: Blobs<B>
}

/**
 * The document in a `KVStore`, under `prefix`: `prefix + 'state'` holds
 * the state and `prefix + bodyDir + id` each body. Changes made through
 * one object run one at a time; two objects (or two tabs) on the same
 * keys meet at the compare-and-swap.
 */
export class KvDocument<S, B> implements Document<S, B> {
  readonly #kv: KVStore
  readonly #stateKey: string
  readonly #bodyPrefix: string
  readonly #blobPrefix: string
  readonly #opts: KvDocumentOptions<S, B>
  readonly #queue = new Queue()

  constructor(kv: KVStore, prefix: string, opts: KvDocumentOptions<S, B>) {
    this.#kv = kv
    this.#stateKey = `${prefix}state`
    this.#bodyPrefix = prefix + opts.bodyDir
    this.#blobPrefix = opts.blobs === undefined ? '' : prefix + opts.blobs.dir
    this.#opts = opts
  }

  #bodyKey(id: string): string {
    return this.#bodyPrefix + id
  }

  #blobKeys(id: string, count: number): string[] {
    return Array.from({ length: count }, (_, n) => `${this.#blobPrefix}${id}/${n}`)
  }

  async #read(): Promise<[Uint8Array | null, S]> {
    const raw = await this.#kv.get(this.#stateKey)
    return raw === null ? [null, this.#opts.empty()] : [raw, this.#opts.decode(raw)]
  }

  async state(): Promise<S> {
    await this.#queue.idle()
    return (await this.#read())[1]
  }

  /** Read every time rather than cached: once a row is forgotten another
   *  writer may put a new body under the same id. */
  async bodies(ids: Iterable<string>): Promise<Map<string, B>> {
    await this.#queue.idle()
    return this.#bodies(ids)
  }

  async #bodies(ids: Iterable<string>): Promise<Map<string, B>> {
    const keys = new Map<string, string>()
    for (const id of ids) keys.set(this.#bodyKey(id), id)
    if (keys.size === 0) return new Map()
    const found = await this.#kv.getMany(keys.keys())
    const raws = new Map<string, Uint8Array>()
    for (const [key, raw] of found) raws.set(keys.get(key) as string, raw)
    if (this.#opts.blobs === undefined) {
      return new Map([...raws].map(([id, raw]) => [id, this.#opts.load(raw)]))
    }
    return this.#withBlobs(raws, this.#opts.blobs)
  }

  /**
   * The bodies read as `raws`, each with its blobs, or left out once gone.
   * A body is read again after its blobs, and they are kept only when it
   * is still the bytes read before them: a body forgotten and replaced
   * under the same id in between would otherwise lend its text to the
   * new body's blobs. A replaced body is read again with its own blobs.
   */
  async #withBlobs(raws: Map<string, Uint8Array>, blobs: Blobs<B>): Promise<Map<string, B>> {
    const out = new Map<string, B>()
    let todo = raws
    for (let i = 0; i < CHANGE_ATTEMPTS && todo.size > 0; i++) {
      const wanted = new Map(
        [...todo].map(([id, raw]) => [id, this.#blobKeys(id, blobs.count(raw))]),
      )
      const blobKeys = [...wanted.values()].flat()
      const held = blobKeys.length > 0 ? await this.#kv.getMany(blobKeys) : new Map()
      const again = await this.#kv.getMany([...todo.keys()].map((id) => this.#bodyKey(id)))
      const changed = new Map<string, Uint8Array>()
      for (const [id, raw] of todo) {
        const now = again.get(this.#bodyKey(id))
        if (now === undefined) continue // removed since it was read
        if (!sameBytes(now, raw)) {
          changed.set(id, now)
          continue
        }
        const parts = (wanted.get(id) as string[]).map((key) => held.get(key))
        if (parts.some((part) => part === undefined)) continue
        out.set(id, blobs.attach(this.#opts.load(raw), parts as Uint8Array[]))
      }
      todo = changed
    }
    return out
  }

  change<R>(decide: Decide<S, B, R>): Promise<R> {
    return this.#queue.run(() => this.#change(decide))
  }

  async #change<R>(decide: Decide<S, B, R>): Promise<R> {
    const opts = this.#opts
    for (let attempt = 0; attempt < CHANGE_ATTEMPTS; attempt++) {
      const [raw, state] = await this.#read()
      const before = opts.encode(state)
      const decision = await decide(state, (ids) => this.#bodies(ids))
      const after = opts.encode(state)
      const added = decision.added ?? new Map<string, B>()
      const removed = new Set([...(decision.removed ?? [])].filter((id) => !added.has(id)))
      if (sameBytes(after, before) && added.size === 0 && removed.size === 0) {
        return decision.result
      }
      const expected = new Map<string, Uint8Array | null>([[this.#stateKey, raw]])
      const writes = new Map<string, Uint8Array>([[this.#stateKey, after]])
      // A body may already sit under an added id: one whose row was
      // forgotten in this very change. No row holds it any more, so it
      // is replaced, expecting the bytes it holds now.
      const existing =
        added.size > 0
          ? await this.#kv.getMany([...added.keys()].map((id) => this.#bodyKey(id)))
          : new Map<string, Uint8Array>()
      const removes = [...removed].map((id) => this.#bodyKey(id))
      for (const [id, body] of added) {
        const key = this.#bodyKey(id)
        const old = existing.get(key) ?? null
        expected.set(key, old)
        writes.set(key, opts.dump(body))
        if (opts.blobs !== undefined) {
          const held = opts.blobs.of(body)
          const keys = this.#blobKeys(id, held.length)
          keys.forEach((k, n) => writes.set(k, held[n] as Uint8Array))
          // the body this one replaces may have carried more
          if (old !== null)
            removes.push(...this.#blobKeys(id, opts.blobs.count(old)).slice(held.length))
        }
      }
      if (opts.blobs !== undefined) removes.push(...(await this.#removedBlobs(removed, opts.blobs)))
      if (await this.#kv.casMany(expected, writes, removes)) return decision.result
      // Another writer landed between the read and the write: back off a
      // little, at random, so writers retrying together spread out.
      await new Promise((resolve) =>
        setTimeout(resolve, Math.random() * Math.min(50, 2 ** attempt)),
      )
    }
    throw new WorldError(
      `the ${opts.what} at ${JSON.stringify(this.#stateKey)} kept changing under this call: ${CHANGE_ATTEMPTS} attempts, each overtaken by another writer; nothing was written`,
    )
  }

  /** The blob keys of bodies being removed, read off the bodies: under
   *  the state's compare-and-swap, so a body read here is the one the
   *  change removes. */
  async #removedBlobs(removed: ReadonlySet<string>, blobs: Blobs<B>): Promise<string[]> {
    if (removed.size === 0) return []
    const keys = new Map([...removed].map((id) => [this.#bodyKey(id), id]))
    const found = await this.#kv.getMany(keys.keys())
    return [...found].flatMap(([key, raw]) =>
      this.#blobKeys(keys.get(key) as string, blobs.count(raw)),
    )
  }
}

/** `data` as compact JSON bytes, the same bytes every time. */
export function compactJson(data: unknown): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(data))
}

/** Whether two byte arrays hold the same bytes. */
export function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false
  for (let i = 0; i < a.byteLength; i++) if (a[i] !== b[i]) return false
  return true
}

/** Remove every key under these prefixes from `kv`. */
export async function dropPrefixes(kv: KVStore, prefixes: Iterable<string>): Promise<void> {
  const keys: string[] = []
  for (const prefix of prefixes) for await (const key of kv.keys(prefix)) keys.push(key)
  if (keys.length > 0) await kv.removeMany(keys)
}
