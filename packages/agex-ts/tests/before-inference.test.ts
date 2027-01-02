/** Each distinct byte string stands for a frame. */
import { Memory } from '@agex-ts/kvgit/backends/memory'
import { Store, type Workspace } from '@agex-ts/world'
import type { ModelStep } from '@agex-ts/world/conformance'
import { beforeEach, describe, expect, it } from 'vitest'
import {
  Agent,
  AgexTraces,
  type BeforeInference,
  type Message,
  Policy,
  ScriptOverloaded,
  ScriptedProvider,
  messageText,
  toBase64,
} from '../src/index'

const step = (opts: Partial<ModelStep> = {}): ModelStep => ({
  kind: 'model',
  text: '',
  thinking: '',
  tool_calls: [],
  fail: '',
  input_tokens: 0,
  ...opts,
})
const lookup = { name: 'terminal', args: { command: 'echo diagram' } }
const frame = (n: number) => ({
  text: `[observation] frame ${n}`,
  images: [{ mediaType: 'image/jpeg', data: toBase64(new Uint8Array(3000).fill(n)) }],
})
const labels = (messages: readonly Message[] = []) =>
  messages.map(messageText).filter((s) => s.startsWith('[observation]'))
const images = (messages: readonly Message[] = []) =>
  messages.flatMap((m) => m.parts.flatMap((p) => (p.kind === 'image' ? [p] : [])))

let ws: Workspace
beforeEach(async () => {
  ws = await (await Store.open(new Memory())).open('box')
})

describe('beforeInference', () => {
  it('samples once after all results and spoken notes, sends full images and checkpoints references', async () => {
    const model = new ScriptedProvider([
      step({ tool_calls: [lookup, lookup] }),
      step({ text: 'done' }),
    ])
    const seen: number[] = []
    const checkpoints: number[] = []
    const session = new Agent({ model }).session(ws, {
      toolOptions: { vision: true },
      media: { thumbnail: async () => ({ data: 'AA==', mediaType: 'image/webp' }) },
      checkpoint: async ({ run }) => {
        checkpoints.push(images(run.messages).length)
      },
      beforeInference: async ({ step, vision }) => {
        expect(vision).toBe(true)
        seen.push(step)
        return frame(step)
      },
    })
    await session.inbox.put('Look lower left', { kind: 'principal' })
    const outcome = await session.say('Check both diagrams')
    expect(outcome.status).toBe('completed')
    expect(seen).toEqual([0, 1])
    const second = model.seen[1] ?? []
    expect(second.slice(-3).map((m) => m.role)).toEqual(['tool', 'user', 'user'])
    expect(second.at(-3)?.parts).toHaveLength(2)
    expect(messageText(second.at(-2) as Message)).toContain('Look lower left')
    expect(labels(second)).toEqual([frame(0).text, frame(1).text])
    expect(images(second).map((i) => i.data)).toEqual([
      frame(0).images[0]?.data,
      frame(1).images[0]?.data,
    ])
    const [run] = await session.runs()
    expect(run?.messages.filter((m) => m.observation).map((m) => m.observation?.step)).toEqual([
      0, 1,
    ])
    expect(
      run?.messages.find((m) => messageText(m) === 'Check both diagrams')?.observation,
    ).toBeUndefined()
    expect(
      new AgexTraces()
        .read(run)
        .events.filter((e) => e.kind === 'user')
        .map((e) => e.text)
        .join(' '),
    ).not.toContain('[observation]')
    const stored = images(run?.messages)
    expect(stored).toHaveLength(2)
    expect(stored.every((i) => i.ref?.bytes === 3000)).toBe(true)
    expect(checkpoints.at(-1)).toBe(2)
  })

  it('admits a text-only wake and lets the resulting observation end silently', async () => {
    const model = new ScriptedProvider([step()])
    const session = new Agent({ model }).session(ws, {
      toolOptions: { vision: true },
      beforeInference: async () => frame(1),
    })
    await session.inbox.put('Sample due', { kind: 'event', label: 'camera' })
    const out = await session.wake()
    expect(out.status).toBe('completed')
    expect(out.text).toBe('')
    expect(images(model.seen[0])).toHaveLength(1)
    expect(model.seen[0]?.map(messageText).join(' ')).toContain('Sample due')
  })

  it('skips the fold call and samples only after the fold returns', async () => {
    const model = new ScriptedProvider([
      step({ text: 'first', input_tokens: 4000 }),
      step({ text: 'summary' }),
      step({ text: 'again' }),
    ])
    const sampled: number[] = []
    const session = new Agent({ model, compaction: new Policy(1000) }).session(ws, {
      beforeInference: async () => {
        sampled.push(model.seen.length)
        return frame(sampled.length)
      },
    })
    await session.say('first')
    expect((await session.say('second')).status).toBe('completed')
    expect(sampled).toEqual([0, 2])
    expect(labels(model.seen[1])).not.toContain(frame(2).text)
    expect(labels(model.seen[2])).toEqual([frame(2).text])
    expect(images(model.seen[2])).toHaveLength(0)
  })

  it('replays the interrupted input and resumes sampling after another tool round', async () => {
    const model = new ScriptedProvider([
      step({ fail: 'provider' }),
      step({ tool_calls: [lookup] }),
      step(),
    ])
    let calls = 0
    const session = new Agent({ model }).session(ws, {
      beforeInference: async () => frame(++calls),
    })
    expect((await session.say('inspect')).status).toBe('interrupted')
    expect((await session.resume()).status).toBe('completed')
    expect(calls).toBe(2)
    expect(labels(model.seen[0])).toEqual([frame(1).text])
    expect(labels(model.seen[1])).toEqual([frame(1).text])
    expect(labels(model.seen[2])).toEqual([frame(1).text, frame(2).text])
  })

  it('does not change messages when the source skips a step', async () => {
    const model = new ScriptedProvider([step({ tool_calls: [lookup] }), step()])
    const session = new Agent({ model }).session(ws, {
      beforeInference: async ({ step }) => (step === 0 ? null : frame(step)),
      toolOptions: { vision: true },
    })
    expect((await session.say('check')).status).toBe('completed')
    expect(model.seen[0]?.map((m) => m.role)).toEqual(['system', 'user'])
    expect(model.seen[1]?.slice(-2).map((m) => m.role)).toEqual(['tool', 'user'])
    expect(labels(model.seen[1])).toEqual([frame(1).text])
  })

  it('does not install the parent hook on a delegate', async () => {
    const model = new ScriptedProvider([
      step({
        tool_calls: [
          {
            name: 'sessions',
            args: { action: 'ask', name: 'helper', task: 'inspect', wait: true },
          },
        ],
      }),
      step({ text: 'child done' }),
      step({ text: 'done' }),
    ])
    const ids: string[] = []
    const session = new Agent({ model }).session(ws, {
      sessions: true,
      beforeInference: async ({ runId, step }) => {
        ids.push(runId)
        return frame(step)
      },
    })
    try {
      const outcome = await session.say('ask the helper')
      expect(outcome.text).toBe('done')
      expect(ids).toEqual([outcome.runId, outcome.runId])
      expect(labels(model.seen[1])).toEqual([])
    } finally {
      await session.close()
    }
  })

  it('does not retry a null sample or mistake a host error for provider overload', async () => {
    const model = new ScriptedProvider([step({ fail: 'provider' }), step({ tool_calls: [lookup] })])
    const calls: number[] = []
    const session = new Agent({ model }).session(ws, {
      beforeInference: async ({ step }) => {
        calls.push(step)
        if (step === 1) throw new ScriptOverloaded()
        return null
      },
    })
    expect((await session.say('look')).status).toBe('interrupted')
    expect((await session.resume()).status).toBe('failed')
    expect(calls).toEqual([0, 1])
    expect(model.seen).toHaveLength(2)
  })

  it.each(['text', 'image', 'count'])(
    'bounds the observation before storing or sending it (%s)',
    async (kind) => {
      const model = new ScriptedProvider([])
      const session = new Agent({ model }).session(ws, {
        toolOptions: { vision: true },
        beforeInference: async () => {
          if (kind === 'text') return { text: 'a'.repeat(4097) }
          if (kind === 'image')
            return {
              text: 'large',
              images: [{ mediaType: 'image/png', data: 'A'.repeat(3_000_000) }],
            }
          return { text: 'two', images: [...frame(0).images, ...frame(1).images] }
        },
      })
      expect(await session.say('inspect')).toMatchObject({
        status: 'failed',
        message: expect.stringContaining('beforeInference'),
      })
      expect(model.seen).toHaveLength(0)
      expect(images((await session.runs())[0]?.messages)).toHaveLength(0)
    },
  )

  it('does not send or keep an observation cancelled during checkpointing', async () => {
    const model = new ScriptedProvider([])
    const session = new Agent({ model }).session(ws, {
      beforeInference: async () => frame(0),
      checkpoint: async ({ run }) => {
        if (run.inferenceReady) session.cancel()
      },
    })
    expect((await session.say('look')).status).toBe('cancelled')
    expect(model.seen).toHaveLength(0)
    expect(labels((await session.runs())[0]?.messages)).toEqual([])
  })

  it('does not wait for an unresponsive source after cancellation', async () => {
    const model = new ScriptedProvider([])
    const session = new Agent({ model }).session(ws, {
      beforeInference: async () => {
        queueMicrotask(() => session.cancel())
        return new Promise<never>(() => {})
      },
    })
    expect((await session.say('look')).status).toBe('cancelled')
    expect(model.seen).toHaveLength(0)
  })

  it('drops a late sample on cancellation without starting a request', async () => {
    const model = new ScriptedProvider([])
    let markReady!: () => void
    const ready = new Promise<void>((resolve) => {
      markReady = resolve
    })
    const beforeInference: BeforeInference = async ({ signal }) => {
      markReady()
      await new Promise<void>((resolve) =>
        signal.addEventListener('abort', () => resolve(), { once: true }),
      )
      return frame(1)
    }
    const session = new Agent({ model }).session(ws, { beforeInference })
    const result = session.say('watch')
    await ready
    session.cancel()
    expect((await result).status).toBe('cancelled')
    expect(model.seen).toHaveLength(0)
    expect(labels((await session.runs())[0]?.messages)).toEqual([])
  })
})
