/**
 * Images by reference: a tool's image kept in the run record as a
 * smaller copy, with a reference to the full image in the store's media
 * store (`store.media`), which keeps it outside every session's history.
 *
 * The record stays readable without the media store: `data` always holds
 * an image, the full one when there is no reference, the smaller copy
 * when there is. The model is sent the full image while the store has
 * it, and the smaller copy once it doesn't.
 */
import type { MediaStore, Workspace } from '@agex-ts/world'
import { stillSent } from './compaction'
import { type Image, type Message, type Part, readRuns } from './record'

/** How a session keeps the images its tools return and its notes carry. */
export interface MediaOptions {
  /** Where the full images go: the workspace's store's `media` by
   *  default. */
  readonly store?: MediaStore
  /**
   * A smaller copy of `image` for the record: the host's encoder (a
   * canvas's WebP, say), base64 in and out. One that throws, or isn't
   * smaller, leaves the image whole in the record, unreferenced.
   */
  readonly thumbnail: (image: {
    readonly data: string
    readonly mediaType: string
  }) => Promise<{ readonly data: string; readonly mediaType: string }>
}

/** `bytes`, base64-encoded. */
export function toBase64(bytes: Uint8Array): string {
  let binary = ''
  for (let i = 0; i < bytes.length; i += 8192) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 8192))
  }
  return btoa(binary)
}

/** The bytes `base64` encodes. */
export function fromBase64(base64: string): Uint8Array {
  const binary = atob(base64)
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i)
  return out
}

/**
 * `images` as a record keeps them: each put in `store` in full and held
 * as the smaller copy `thumbnail` makes, with a reference to the full
 * one. An image whose copy fails or isn't smaller, or that the store
 * can't take, is kept whole as given.
 */
export async function byReference(
  images: readonly Image[],
  store: MediaStore,
  thumbnail: MediaOptions['thumbnail'],
): Promise<Image[]> {
  const out: Image[] = []
  for (const image of images) {
    if (image.ref !== undefined) {
      out.push(image)
      continue
    }
    try {
      const small = await thumbnail({ data: image.data, mediaType: image.mediaType })
      if (small.data.length >= image.data.length) {
        out.push(image)
        continue
      }
      const put = await store.put(fromBase64(image.data))
      out.push({
        kind: 'image',
        data: small.data,
        mediaType: small.mediaType,
        ref: { sha256: put.sha256, mediaType: image.mediaType, bytes: put.bytes },
      })
    } catch {
      out.push(image)
    }
  }
  return out
}

/**
 * `messages` as the model is sent them: each image's reference resolved
 * to the full image from `store`, `seen` holding the full images this
 * turn has read already; the smaller copy for an image the store doesn't
 * have. What the store lacks is asked again each time, since a tool can
 * put the same image back. A message with no reference is returned as
 * it was.
 */
export async function withFullImages(
  messages: readonly Message[],
  store: MediaStore,
  seen: Map<string, string>,
): Promise<Message[]> {
  const full = async (ref: NonNullable<Image['ref']>): Promise<string | null> => {
    const known = seen.get(ref.sha256)
    if (known !== undefined) return known
    try {
      const bytes = await store.get(ref.sha256)
      if (bytes === null) return null
      const data = toBase64(bytes)
      seen.set(ref.sha256, data)
      return data
    } catch {
      // unreadable: the smaller copy goes
      return null
    }
  }
  const resolved = async (image: Image): Promise<Image> => {
    if (image.ref === undefined) return image
    const data = await full(image.ref)
    return data === null
      ? { kind: 'image', data: image.data, mediaType: image.mediaType }
      : { kind: 'image', data, mediaType: image.ref.mediaType }
  }
  const referring = (p: Part) =>
    (p.kind === 'image' && p.ref !== undefined) ||
    (p.kind === 'tool_result' && p.images?.some((i) => i.ref) === true)
  const out: Message[] = []
  for (const message of messages) {
    if (!message.parts.some(referring)) {
      out.push(message)
      continue
    }
    const parts: Part[] = []
    for (const part of message.parts) {
      if (!referring(part)) parts.push(part)
      else if (part.kind === 'image') parts.push(await resolved(part))
      else if (part.kind === 'tool_result') {
        const images: Image[] = []
        for (const image of part.images ?? []) images.push(await resolved(image))
        parts.push({ ...part, images })
      }
    }
    out.push({ ...message, parts })
  }
  return out
}

/** How many runs back, by default, an undo may reach with its full
 *  images: what {@link mediaInUse} keeps beyond what the model is sent. */
export const MEDIA_RUNS = 20

/**
 * The full images session `ws` still needs, by SHA-256: each one a
 * message the fold in force doesn't cover refers to, which the model may
 * still be sent, and each one its last `runs` runs refer to
 * ({@link MEDIA_RUNS} by default), the reach of an undo that keeps them
 * whole. A sweep of the media store keeps what every session's
 * `mediaInUse` names; past that, a run shows its smaller copies.
 *
 * Asked between turns: a run is stored when its turn ends, so the images
 * a running turn has put aren't named yet. A turn open on another handle
 * of the session (another tab) isn't seen here; the sweep's minimum age
 * keeps what it put.
 *
 * @throws Error while a turn is open on `ws`.
 */
export async function mediaInUse(
  ws: Workspace,
  opts: { runs?: number } = {},
): Promise<Set<string>> {
  if (ws.currentTurn !== null) {
    throw new Error('a turn is running on this workspace: ask what media is in use between turns')
  }
  const runs = await readRuns(ws)
  const out = new Set<string>()
  const add = (messages: readonly Message[]) => {
    for (const message of messages) {
      for (const part of message.parts) {
        if (part.kind === 'image' && part.ref) out.add(part.ref.sha256)
        if (part.kind !== 'tool_result') continue
        for (const image of part.images ?? []) if (image.ref) out.add(image.ref.sha256)
      }
    }
  }
  add(
    await stillSent(
      ws,
      runs.map((run) => run.messages),
    ),
  )
  const recent = Math.max(0, Math.floor(opts.runs ?? MEDIA_RUNS))
  for (const run of recent === 0 ? [] : runs.slice(-recent)) add(run.messages)
  return out
}
