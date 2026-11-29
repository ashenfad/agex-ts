import { createHash } from 'node:crypto'
import type { KVStore } from '@agex-ts/kvgit'
import { describe, expect, it } from 'vitest'
import { MEDIA_AT_PREFIX, MEDIA_PREFIX, MediaStore, Store } from '../src/index'
import { enc, newKV } from './backends'

const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')

/** Every key under `prefix`. */
async function keysUnder(kv: KVStore, prefix: string): Promise<string[]> {
  const out: string[] = []
  for await (const key of kv.keys(prefix)) out.push(key)
  return out.sort()
}

/** A clock the test moves, in seconds. */
function clock(start = 1_000_000) {
  let t = start
  return {
    now: () => t,
    advance: (s: number) => {
      t += s
    },
  }
}

describe('the media store', () => {
  it('keeps bytes once, by their SHA-256', async () => {
    const kv = await newKV()
    const media = new MediaStore(kv)
    const png = enc.encode('a screenshot')
    const put = await media.put(png)
    expect(put).toEqual({ sha256: sha(png), bytes: png.byteLength })
    expect(await media.get(put.sha256)).toEqual(png)
    expect(await media.has(put.sha256)).toBe(true)
    // the same bytes again: one copy
    await media.put(new Uint8Array(png))
    expect(await keysUnder(kv, MEDIA_PREFIX)).toEqual([`${MEDIA_PREFIX}${put.sha256}`])
  })

  it('keeps the bytes it was given, whatever the caller does to them meanwhile', async () => {
    const media = new MediaStore(await newKV())
    const given = enc.encode('original bytes')
    const putting = media.put(given)
    given.fill(0)
    const put = await putting
    expect(put.sha256).toBe(sha(enc.encode('original bytes')))
    expect(await media.get(put.sha256)).toEqual(enc.encode('original bytes'))
  })

  it("answers null and false for what it doesn't keep, and refuses a name that isn't a SHA-256", async () => {
    const media = new MediaStore(await newKV())
    const absent = sha(enc.encode('never put'))
    expect(await media.get(absent)).toBeNull()
    expect(await media.has(absent)).toBe(false)
    for (const bad of ['', 'abc', `${absent}x`, absent.toUpperCase(), '../../etc']) {
      expect(() => media.get(bad)).toThrow(TypeError)
      expect(() => media.has(bad)).toThrow(TypeError)
      await expect(media.delete([bad])).rejects.toThrow(TypeError)
    }
  })

  it('lists what it keeps with when each was last put, and deletes', async () => {
    const t = clock()
    const media = new MediaStore(await newKV(), t.now)
    const a = await media.put(enc.encode('a'))
    t.advance(10)
    const b = await media.put(enc.encode('b'))
    const listed = []
    for await (const entry of media.list()) listed.push(entry)
    expect(listed.sort((x, y) => x.at - y.at)).toEqual([
      { sha256: a.sha256, at: 1_000_000 },
      { sha256: b.sha256, at: 1_000_010 },
    ])
    await media.delete([a.sha256])
    expect(await media.has(a.sha256)).toBe(false)
    expect(await media.has(b.sha256)).toBe(true)
  })

  it('is one per store, the same for every session in it', async () => {
    const kv = await newKV()
    const store = await Store.open(kv)
    const put = await store.media.put(enc.encode('shared'))
    await store.open('one')
    await store.open('two')
    // another handle on the same KV store sees it too
    expect(await (await Store.open(kv)).media.has(put.sha256)).toBe(true)
  })

  it("is outside the repository: kvgit's sweep and a session's deletion leave it", async () => {
    const kv = await newKV()
    const store = await Store.open(kv)
    const ws = await store.open('s')
    const put = await store.media.put(enc.encode('kept outside the history'))
    await ws.files.write('/workspace/a.txt', enc.encode('hello'))
    await ws.commit({ tool: 't' })
    await store.delete('s', { minAge: 0 })
    await store.repo.gc({ minAge: 0 })
    expect(await store.media.get(put.sha256)).toEqual(enc.encode('kept outside the history'))
  })
})

describe('a sweep', () => {
  it('removes what it isn’t told to keep, once past the minimum age', async () => {
    const t = clock()
    const kv = await newKV()
    const media = new MediaStore(kv, t.now)
    const kept = await media.put(enc.encode('in use'))
    const old = await media.put(enc.encode('no longer in use'))
    t.advance(60)
    const fresh = await media.put(enc.encode('put a moment ago'))
    t.advance(30)
    // past 60 s: the first two; `kept` is in use
    expect(await media.sweep(new Set([kept.sha256]), { minAge: 60 })).toBe(1)
    expect(await media.has(kept.sha256)).toBe(true)
    expect(await media.has(old.sha256)).toBe(false)
    expect(await media.has(fresh.sha256)).toBe(true)
    // both of its keys go
    expect(await keysUnder(kv, MEDIA_AT_PREFIX)).not.toContain(`${MEDIA_AT_PREFIX}${old.sha256}`)
  })

  it('leaves alone, by default, what was put within the hour', async () => {
    const t = clock()
    const media = new MediaStore(await newKV(), t.now)
    const put = await media.put(enc.encode('a turn in flight'))
    t.advance(3600)
    // exactly the minimum age: still kept
    expect(await media.sweep(new Set())).toBe(0)
    t.advance(1)
    expect(await media.sweep(new Set())).toBe(1)
    expect(await media.has(put.sha256)).toBe(false)
  })

  it('keeps bytes put again while it runs', async () => {
    const t = clock()
    const kv = await newKV()
    const bytes = enc.encode('put again mid-sweep')
    // the put lands between the sweep reading the time and removing
    let media: MediaStore | null = null
    const racing: KVStore = new Proxy(kv, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target)
        if (prop !== 'casMany') return typeof value === 'function' ? value.bind(target) : value
        return async (...args: Parameters<KVStore['casMany']>) => {
          await (media as MediaStore).put(bytes)
          return target.casMany(...args)
        }
      },
    })
    media = new MediaStore(racing, t.now)
    const put = await media.put(bytes)
    t.advance(7200)
    expect(await media.sweep(new Set())).toBe(0)
    expect(await media.get(put.sha256)).toEqual(bytes)
  })
})
