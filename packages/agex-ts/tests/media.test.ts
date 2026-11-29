import { createHash } from 'node:crypto'
import { Memory } from '@agex-ts/kvgit/backends/memory'
import { Store, type Tool, type Workspace } from '@agex-ts/world'
import type { ModelStep } from '@agex-ts/world/conformance'
import { beforeEach, describe, expect, it } from 'vitest'
import {
  Agent,
  type Image,
  type MediaOptions,
  type Message,
  RecordError,
  type Run,
  ScriptedProvider,
  dumpRun,
  fromBase64,
  loadRun,
  toBase64,
} from '../src/index'

const step = (over: Partial<ModelStep>): ModelStep => ({
  kind: 'model',
  text: '',
  thinking: '',
  tool_calls: [],
  fail: '',
  input_tokens: 0,
  ...over,
})
const says = (text: string) => step({ text })
const calls = (name: string) => step({ tool_calls: [{ name, args: {} }] })

/** A "screenshot": 3,000 bytes that aren't text. */
const FULL = Uint8Array.from({ length: 3000 }, (_, i) => (i * 7) % 256)
const FULL_B64 = toBase64(FULL)
const SHA = createHash('sha256').update(FULL).digest('hex')
const THUMB = { data: toBase64(new TextEncoder().encode('thumb')), mediaType: 'image/webp' }

const shot: Tool = {
  name: 'shot',
  description: 'Takes a screenshot.',
  parameters: { type: 'object', properties: {} },
  async call() {
    return {
      text: 'screenshot 1: attached',
      images: [{ data: FULL_B64, format: 'png' }],
      isError: false,
    }
  },
}

const thumbnail: MediaOptions['thumbnail'] = async () => THUMB

/** The images of the tool results in `messages`. */
const imagesIn = (messages: readonly Message[]): Image[] =>
  messages.flatMap((m) =>
    m.parts.flatMap((p) => (p.kind === 'tool_result' ? (p.images ?? []) : [])),
  )

let store: Store
let ws: Workspace

beforeEach(async () => {
  store = await Store.open(new Memory())
  ws = await store.open('s')
})

function session(steps: ModelStep[], media?: MediaOptions) {
  const provider = new ScriptedProvider(steps)
  const s = new Agent({ model: provider }).session(ws, {
    tools: [shot],
    toolOptions: { vision: true },
    ...(media !== undefined && { media }),
  })
  return { provider, session: s }
}

describe('images by reference', () => {
  it("keeps a tool's image as a smaller copy in the record, the full image in the media store", async () => {
    const { session: s } = session([calls('shot'), says('done')], { thumbnail })
    await s.say('take one')
    const [run] = await s.runs()
    expect(imagesIn((run as Run).messages)).toEqual([
      { kind: 'image', ...THUMB, ref: { sha256: SHA, mediaType: 'image/png', bytes: 3000 } },
    ])
    expect(await store.media.get(SHA)).toEqual(FULL)
  })

  it('sends the model the full image while the media store has it', async () => {
    const { provider, session: s } = session([calls('shot'), says('done')], { thumbnail })
    await s.say('take one')
    // the request after the call carries its result
    expect(imagesIn(provider.seen[1] ?? [])).toEqual([
      { kind: 'image', data: FULL_B64, mediaType: 'image/png' },
    ])
  })

  it('sends the smaller copy once the media store no longer has it', async () => {
    const { provider, session: s } = session([calls('shot'), says('done'), says('again')], {
      thumbnail,
    })
    await s.say('take one')
    await store.media.delete([SHA])
    await s.say('and now?')
    expect(imagesIn(provider.seen.at(-1) ?? [])).toEqual([{ kind: 'image', ...THUMB }])
  })

  it('sends the full image again once a tool puts it back, in the same turn', async () => {
    const { provider, session: s } = session(
      [calls('shot'), says('done'), calls('shot'), says('back')],
      {
        thumbnail,
      },
    )
    await s.say('take one')
    await store.media.delete([SHA])
    // this turn's first request finds it swept; the call puts it back
    await s.say('take it again')
    expect(imagesIn(provider.seen.at(-1) ?? [])).toEqual([
      { kind: 'image', data: FULL_B64, mediaType: 'image/png' },
      { kind: 'image', data: FULL_B64, mediaType: 'image/png' },
    ])
  })

  it('reads the full image for a session that keeps images whole, too', async () => {
    // written by reference, then read by a session without the option
    const first = session([calls('shot'), says('done')], { thumbnail })
    await first.session.say('take one')
    const { provider, session: s } = session([says('seen it')])
    await s.say('what did it show?')
    expect(imagesIn(provider.seen.at(-1) ?? [])).toEqual([
      { kind: 'image', data: FULL_B64, mediaType: 'image/png' },
    ])
  })

  it('keeps images whole without the option, as before', async () => {
    const { session: s } = session([calls('shot'), says('done')])
    await s.say('take one')
    const [run] = await s.runs()
    expect(imagesIn((run as Run).messages)).toEqual([
      { kind: 'image', data: FULL_B64, mediaType: 'image/png' },
    ])
    expect(await store.media.has(SHA)).toBe(false)
  })

  it("keeps an image whole when its smaller copy fails, or isn't smaller", async () => {
    for (const bad of [
      async () => {
        throw new Error('no encoder')
      },
      async () => ({ data: `${FULL_B64}AAAA`, mediaType: 'image/webp' }),
    ] satisfies MediaOptions['thumbnail'][]) {
      ws = await store.open(`s-${Math.random().toString(36).slice(2)}`)
      const { session: s } = session([calls('shot'), says('done')], { thumbnail: bad })
      await s.say('take one')
      const [run] = await s.runs()
      expect(imagesIn((run as Run).messages)).toEqual([
        { kind: 'image', data: FULL_B64, mediaType: 'image/png' },
      ])
    }
    expect(await store.media.has(SHA)).toBe(false)
  })

  it('puts an image the tools return twice once', async () => {
    const { session: s } = session([calls('shot'), calls('shot'), says('done')], { thumbnail })
    await s.say('take two')
    const listed = []
    for await (const entry of store.media.list()) listed.push(entry.sha256)
    expect(listed).toEqual([SHA])
  })
})

describe("a record's image reference", () => {
  const run = (image: Record<string, unknown>): unknown => ({
    format: 1,
    runId: 'r',
    status: 'completed',
    messages: [
      {
        id: 'm',
        role: 'tool',
        parts: [{ kind: 'tool_result', callId: 'c', name: 'shot', content: '', images: [image] }],
      },
    ],
  })

  it('is kept through a store and a load', () => {
    const image = {
      kind: 'image',
      ...THUMB,
      ref: { sha256: SHA, mediaType: 'image/png', bytes: 3000 },
    }
    const loaded = loadRun(JSON.parse(JSON.stringify(dumpRun(loadRun(run(image))))))
    expect(imagesIn(loaded.messages)).toEqual([image])
  })

  it('is optional: an image without one loads as before', () => {
    const image = { kind: 'image', data: FULL_B64, mediaType: 'image/png' }
    expect(imagesIn(loadRun(run(image)).messages)).toEqual([image])
  })

  it('is refused when it names no SHA-256', () => {
    const image = {
      kind: 'image',
      ...THUMB,
      ref: { sha256: 'nope', mediaType: 'image/png', bytes: 1 },
    }
    expect(() => loadRun(run(image))).toThrow(RecordError)
  })

  it('round-trips base64', () => {
    expect(fromBase64(FULL_B64)).toEqual(FULL)
  })
})
