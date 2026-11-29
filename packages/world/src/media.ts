/**
 * The media store: full images (and any other bytes worth keeping once)
 * by the SHA-256 of their bytes, one per {@link Store}, shared by every
 * session in it.
 *
 * It keeps raw keys beside the repository in the same `KVStore`, outside
 * every commit:
 *
 * | key | value |
 * |---|---|
 * | `world:media:<sha256>` | the bytes |
 * | `world:media-at:<sha256>` | when they were last put, seconds, a big-endian float64 |
 *
 * kvgit's sweep removes only kvgit's own keys, so it never touches
 * these; a checkout, an undo or a fork doesn't copy them, and the same
 * bytes are stored once however many sessions refer to them. Nothing
 * is versioned: what a session's history refers to stays only while a
 * {@link MediaStore.sweep} keeps it.
 */
import type { KVStore } from '@agex-ts/kvgit'

/** Where the media store's bytes are kept, by their SHA-256. */
export const MEDIA_PREFIX = 'world:media:'
/** Where the time each was last put is kept, by its SHA-256. */
export const MEDIA_AT_PREFIX = 'world:media-at:'

/** How long, in seconds, a sweep leaves an image it isn't told to keep
 *  by default: one a turn has put and not yet committed a reference to. */
export const MEDIA_MIN_AGE = 3600

const SHA256 = /^[0-9a-f]{64}$/

/** @throws TypeError unless `sha256` is 64 lowercase hex digits. */
function checkSha(sha256: string): string {
  if (!SHA256.test(sha256)) throw new TypeError(`not a SHA-256: ${JSON.stringify(sha256)}`)
  return sha256
}

/** The lowercase hex SHA-256 of `bytes`. */
export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>)
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('')
}

function encodeTime(seconds: number): Uint8Array {
  const out = new Uint8Array(8)
  new DataView(out.buffer).setFloat64(0, seconds)
  return out
}

/** A stored time, or 0 for one that doesn't read as one (so it is
 *  never taken as recent). */
function decodeTime(bytes: Uint8Array): number {
  if (bytes.byteLength !== 8) return 0
  const t = new DataView(bytes.buffer, bytes.byteOffset, 8).getFloat64(0)
  return Number.isFinite(t) ? t : 0
}

export class MediaStore {
  readonly #kv: KVStore
  readonly #now: () => number

  /** @param now the clock, in seconds (wall time by default) */
  constructor(kv: KVStore, now: () => number = () => Date.now() / 1000) {
    this.#kv = kv
    this.#now = now
  }

  /** Keep `bytes`; their SHA-256 and length. Putting bytes already kept
   *  stores nothing more, and counts as putting them now: a sweep's
   *  minimum age starts again. */
  async put(bytes: Uint8Array): Promise<{ sha256: string; bytes: number }> {
    // a copy, so what is hashed is what is kept whatever the caller does next
    const kept = bytes.slice()
    const sha256 = await sha256Hex(kept)
    await this.#kv.setMany([
      [`${MEDIA_PREFIX}${sha256}`, kept],
      [`${MEDIA_AT_PREFIX}${sha256}`, encodeTime(this.#now())],
    ])
    return { sha256, bytes: kept.byteLength }
  }

  /** The bytes kept under `sha256`, or null. */
  get(sha256: string): Promise<Uint8Array | null> {
    return this.#kv.get(`${MEDIA_PREFIX}${checkSha(sha256)}`)
  }

  /** Whether bytes are kept under `sha256`. */
  has(sha256: string): Promise<boolean> {
    return this.#kv.has(`${MEDIA_PREFIX}${checkSha(sha256)}`)
  }

  /** Stop keeping these, whether or not they were kept. */
  async delete(sha256s: Iterable<string>): Promise<void> {
    const keys: string[] = []
    for (const sha256 of sha256s) {
      checkSha(sha256)
      keys.push(`${MEDIA_PREFIX}${sha256}`, `${MEDIA_AT_PREFIX}${sha256}`)
    }
    if (keys.length > 0) await this.#kv.removeMany(keys)
  }

  /** Everything kept, with when it was last put (seconds). */
  async *list(): AsyncIterable<{ sha256: string; at: number }> {
    for await (const [key, value] of this.#kv.items(MEDIA_AT_PREFIX)) {
      yield { sha256: key.slice(MEDIA_AT_PREFIX.length), at: decodeTime(value) }
    }
  }

  /**
   * Stop keeping everything not in `keep` that was last put more than
   * `minAge` seconds ago (one put exactly `minAge` ago stays); how many
   * went. Each removal expects the put
   * time the sweep read, so bytes put again meanwhile stay.
   */
  async sweep(keep: ReadonlySet<string>, opts: { minAge?: number } = {}): Promise<number> {
    const cutoff = this.#now() - (opts.minAge ?? MEDIA_MIN_AGE)
    const stale: Array<{ sha256: string; at: Uint8Array }> = []
    for await (const [key, value] of this.#kv.items(MEDIA_AT_PREFIX)) {
      const sha256 = key.slice(MEDIA_AT_PREFIX.length)
      if (keep.has(sha256) || decodeTime(value) >= cutoff) continue
      stale.push({ sha256, at: value })
    }
    let removed = 0
    for (const { sha256, at } of stale) {
      const atKey = `${MEDIA_AT_PREFIX}${sha256}`
      const landed = await this.#kv.casMany(new Map([[atKey, at]]), new Map(), [
        `${MEDIA_PREFIX}${sha256}`,
        atKey,
      ])
      if (landed) removed++
    }
    return removed
  }
}
