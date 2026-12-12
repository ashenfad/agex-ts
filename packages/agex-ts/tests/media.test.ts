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
  mediaInUse,
  messageText,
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

describe('what a session still needs', () => {
  /** The image the `n`th call returns: each one different. */
  const nth = (n: number) => Uint8Array.from({ length: 3000 }, (_, i) => (i * 7 + n) % 256)
  const shaOf = (n: number) => createHash('sha256').update(nth(n)).digest('hex')

  /** A session whose `shot` tool returns a new image each call, kept by
   *  reference. */
  function shooting(steps: ModelStep[]) {
    let n = 0
    const tool: Tool = {
      ...shot,
      async call() {
        n += 1
        return {
          text: `screenshot ${n}`,
          images: [{ data: toBase64(nth(n)), format: 'png' }],
          isError: false,
        }
      },
    }
    return new Agent({ model: new ScriptedProvider(steps) }).session(ws, {
      tools: [tool],
      toolOptions: { vision: true },
      media: { thumbnail },
    })
  }

  /** Three turns, each taking one screenshot. */
  const threeTurns = [
    calls('shot'),
    says('one'),
    calls('shot'),
    says('two'),
    calls('shot'),
    says('three'),
  ]

  async function take3(s: ReturnType<typeof shooting>) {
    await s.say('one')
    await s.say('two')
    await s.say('three')
  }

  it('names every image the model may still be sent, with no fold', async () => {
    const s = shooting(threeTurns)
    await take3(s)
    expect(await mediaInUse(ws, { runs: 0 })).toEqual(new Set([shaOf(1), shaOf(2), shaOf(3)]))
  })

  it('after a fold, names those of its last runs, the reach of an undo', async () => {
    const s = shooting([...threeTurns, says('SUMMARY')])
    await take3(s)
    expect(await s.fold()).not.toBeNull()
    // the fold covers every screenshot: only the horizon keeps them
    expect(await mediaInUse(ws, { runs: 0 })).toEqual(new Set())
    expect(await mediaInUse(ws, { runs: 1 })).toEqual(new Set([shaOf(3)]))
    expect(await mediaInUse(ws, { runs: 2 })).toEqual(new Set([shaOf(2), shaOf(3)]))
    expect(await mediaInUse(ws)).toEqual(new Set([shaOf(1), shaOf(2), shaOf(3)]))
  })

  it("is what a sweep keeps; past it, a run's smaller copies remain", async () => {
    const s = shooting([...threeTurns, says('SUMMARY')])
    await take3(s)
    await s.fold()
    expect(await store.media.sweep(await mediaInUse(ws, { runs: 1 }), { minAge: 0 })).toBe(2)
    expect(await store.media.has(shaOf(1))).toBe(false)
    expect(await store.media.has(shaOf(2))).toBe(false)
    expect(await store.media.has(shaOf(3))).toBe(true)
    // the runs still load, each image its smaller copy with its reference
    const runs = await s.runs()
    expect(runs.flatMap((r) => imagesIn(r.messages)).map((i) => i.data)).toEqual([
      THUMB.data,
      THUMB.data,
      THUMB.data,
    ])
  })

  it("refuses while a turn is running, whose images aren't recorded yet", async () => {
    const turn = await ws.turn('r-open', { harness: 'agex' })
    await expect(mediaInUse(ws)).rejects.toThrow(/a turn is running on this workspace/)
    // ended with no body: no run is stored
    await turn.end('cancelled')
    await expect(mediaInUse(ws)).resolves.toEqual(new Set())
  })

  it('names nothing for a session that keeps its images whole', async () => {
    const { session: s } = session([calls('shot'), says('done')])
    await s.say('take one')
    expect(await mediaInUse(ws)).toEqual(new Set())
  })
})

describe('the images notes carry', () => {
  /** The image parts of the user messages in `messages`. */
  const noteImagesIn = (messages: readonly Message[]): Image[] =>
    messages.flatMap((m) =>
      m.role === 'user' ? m.parts.flatMap((p) => (p.kind === 'image' ? [p] : [])) : [],
    )

  it('go to the model after the text naming them, in the notes message', async () => {
    const { provider, session: s } = session([calls('shot'), says('done')])
    await s.inbox.put('this is what I see', { images: [{ png: FULL, label: 'my screen' }] })
    await s.say('look')
    const [run] = await s.runs()
    const notes = (run as Run).messages[3] as Message
    expect(notes.role).toBe('user')
    expect(notes.parts[0]?.kind === 'text' && notes.parts[0].text).toContain(
      '[1 image (my screen) comes with this note]',
    )
    expect(notes.parts.slice(1)).toEqual([
      { kind: 'image', data: FULL_B64, mediaType: 'image/png' },
    ])
    expect(noteImagesIn(provider.seen[1] ?? [])).toEqual([
      { kind: 'image', data: FULL_B64, mediaType: 'image/png' },
    ])
  })

  it('are kept by reference as a tool’s are, and the model is sent them whole', async () => {
    const { provider, session: s } = session([calls('shot'), says('done')], { thumbnail })
    await s.inbox.put('see', { images: [{ png: FULL }] })
    await s.say('look')
    const [run] = await s.runs()
    expect(noteImagesIn((run as Run).messages)).toEqual([
      { kind: 'image', ...THUMB, ref: { sha256: SHA, mediaType: 'image/png', bytes: 3000 } },
    ])
    expect(noteImagesIn(provider.seen[1] ?? [])).toEqual([
      { kind: 'image', data: FULL_B64, mediaType: 'image/png' },
    ])
    expect(await mediaInUse(ws, { runs: 0 })).toEqual(new Set([SHA]))
  })

  it('opens a prompted turn with only the held images before the prompt', async () => {
    const { provider, session: s } = session([says('done')])
    await s.inbox.put('wait for a tool')
    await s.inbox.putSchedule('report', {
      origin: 'build',
      fire: '1',
      final: true,
      images: [{ png: FULL }],
    })
    await s.say('read the report')
    const messages = provider.seen[0] ?? []
    expect(noteImagesIn(messages)).toHaveLength(1)
    expect(messageText(messages.at(-2) as Message)).toContain('report')
    expect(messageText(messages.at(-1) as Message)).toBe('read the report')
    expect((await s.inbox.pending()).map((n) => n.text)).toEqual(['wait for a tool'])
  })

  it('open a woken turn with the text naming them', async () => {
    const { provider, session: s } = session([says('I see it')])
    await s.inbox.put('see', { images: [{ png: FULL }] })
    await s.wake()
    const first = provider.seen[0]?.at(-1) as Message
    expect(first.role).toBe('user')
    expect(first.parts.map((p) => p.kind)).toEqual(['text', 'image'])
  })

  it('stay out of the record for a model that takes none', async () => {
    const provider = new ScriptedProvider([calls('shot'), says('done')])
    const s = new Agent({ model: provider }).session(ws, { tools: [shot] })
    await s.inbox.put('see', { images: [{ png: FULL }] })
    await s.say('look')
    const [run] = await s.runs()
    expect(noteImagesIn((run as Run).messages)).toEqual([])
    expect(messageText((run as Run).messages[3] as Message)).toContain('left out because')
  })

  it('load back from a record as an image part', () => {
    const image = { kind: 'image', data: FULL_B64, mediaType: 'image/png' }
    const run = {
      format: 1,
      runId: 'r',
      status: 'completed',
      messages: [{ id: 'm', role: 'user', parts: [{ kind: 'text', text: 'see' }, image] }],
    }
    const loaded = loadRun(JSON.parse(JSON.stringify(dumpRun(loadRun(run)))))
    expect(loaded.messages[0]?.parts[1]).toEqual(image)
  })
})
