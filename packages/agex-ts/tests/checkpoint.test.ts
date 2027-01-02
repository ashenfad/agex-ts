import { Memory } from '@agex-ts/kvgit/backends/memory'
import { Store, type Tool } from '@agex-ts/world'
import type { ModelStep } from '@agex-ts/world/conformance'
import { expect, it } from 'vitest'
import { Agent, Policy, type RunCheckpoint, ScriptedProvider, messageText } from '../src/index'

const reply = (fields: Partial<ModelStep>): ModelStep => ({
  kind: 'model',
  text: '',
  thinking: '',
  tool_calls: [],
  fail: '',
  input_tokens: 0,
  ...fields,
})
const write = { name: 'file_write', args: { path: 'report', content: 'delivered' } }
const finish = reply({ text: 'done' })

// The old runtime can finish normally. The recovered one sees only the
// durable bytes and serialized checkpoint at the simulated crash.
async function capture(kv: Memory, checkpoint: RunCheckpoint) {
  const image = new Memory()
  for await (const [key, value] of kv.items()) await image.set(key, value)
  const saved: RunCheckpoint = JSON.parse(JSON.stringify(checkpoint))
  return { image, saved }
}

it('recovers the original prompt, a completed round and a committed ending independently', async () => {
  const kv = new Memory()
  const ws = await (await Store.open(kv)).open('home')
  const snapshots: Awaited<ReturnType<typeof capture>>[] = []
  const model = new ScriptedProvider([reply({ tool_calls: [write] }), finish])
  const session = new Agent({ model }).session(ws, {
    checkpoint: async (cp) => {
      if (!snapshots.length) expect(model.seen).toHaveLength(0)
      snapshots.push(await capture(kv, cp))
    },
  })
  const out = await session.say('send report')
  expect(out.status).toBe('completed')
  expect(snapshots.map((s) => s.saved.pending.map((p) => p.name))).toEqual([[], ['file_write'], []])
  for (const [index, { image, saved }] of snapshots.entries()) {
    const reopened = await (await Store.open(image)).open('home')
    const provider = new ScriptedProvider([finish])
    const after = new Agent({ model: provider }).session(reopened)
    expect(await after.runs()).toEqual([])
    const recovered = await after.recover(saved)
    expect(recovered.status).toBe('interrupted')
    expect(recovered.runId).toBe(out.runId)
    expect(recovered.messages[0]?.parts[0]).toMatchObject({ kind: 'text', text: 'send report' })
    expect(await reopened.files.exists('report')).toBe(index === 2)
    expect(recovered.messages.map((m) => m.role)).toEqual(
      index === 0 ? ['user'] : ['user', 'assistant', 'tool'],
    )
    const head = reopened.head
    expect((await after.recover(saved)).status).toBe('interrupted')
    expect(reopened.head).toBe(head)
    expect(provider.seen).toHaveLength(0)
    expect((await after.resume()).runId).toBe(out.runId)
    expect(provider.seen).toHaveLength(1)
    expect((await after.runs()).map((r) => r.status)).toEqual(['completed'])
    await after.close()
  }
  const head = ws.head
  const initial = snapshots[0]
  if (!initial) throw new Error('missing initial checkpoint')
  expect((await session.recover(initial.saved)).status).toBe('completed')
  expect(ws.head).toBe(head)
  await session.close()
})

it('keeps earlier results and distinguishes uncertain and undispatched calls even after an edit lands', async () => {
  const kv = new Memory()
  const ws = await (await Store.open(kv)).open('home')
  let latest: RunCheckpoint
  let crash!: Awaited<ReturnType<typeof capture>>
  let effects = 0
  const send: Tool = {
    name: 'send',
    description: 'send report',
    parameters: { type: 'object', properties: {} },
    async call() {
      effects++
      await ws.files.write('receipt', 'sent')
      crash = await capture(kv, latest)
      return { text: 'ok', images: [], isError: false }
    },
  }
  const model = new ScriptedProvider([
    reply({ tool_calls: [write, { name: 'send', args: {} }, write] }),
    finish,
  ])
  const session = new Agent({ model }).session(ws, {
    tools: [send],
    checkpoint: async (cp) => {
      latest = cp
    },
  })
  expect((await session.say('send')).status).toBe('completed')
  const { image, saved } = crash
  expect(saved.pending).toEqual([{ name: 'send', callId: 'call_2' }])
  const reopened = await (await Store.open(image)).open('home')
  const after = new Agent({ model: new ScriptedProvider([finish]) }).session(reopened, {
    tools: [send],
  })
  const recovered = await after.recover(saved)
  expect(await reopened.files.readText('receipt')).toBe('sent')
  expect(recovered.messages.at(-1)?.parts).toMatchObject([
    { callId: 'call_1', isError: false },
    { callId: 'call_2', content: expect.stringContaining('Outcome unknown'), isError: true },
    { callId: 'call_3', content: expect.stringContaining('not run'), isError: true },
  ])
  await after.abandon('check the receipt manually')
  expect(effects).toBe(1)
  await session.close()
  await after.close()
})

it('stops before dispatch on a failed save and refuses stale or foreign recovery', async () => {
  const store = await Store.open(new Memory())
  const ws = await store.open('home')
  const model = new ScriptedProvider([reply({ tool_calls: [write] })])
  let snapshot!: RunCheckpoint
  const session = new Agent({ model }).session(ws, {
    checkpoint: async (cp) => {
      if (cp.pending.length) throw new Error('disk full')
      snapshot = cp
    },
  })
  const out = await session.say('write')
  expect(out.status).toBe('failed')
  expect(out.message).toContain('disk full')
  expect(await ws.files.exists('report')).toBe(false)
  await expect(session.recover({ ...snapshot, session: 'foreign' })).rejects.toThrow(
    /does not match/,
  )
  await ws.checkout(snapshot.head)
  await expect(session.recover(snapshot)).rejects.toThrow(/stale/)
  expect(await session.runs()).toEqual([])
  await session.close()
})

it.each([true, false])(
  'recovers before or after a sample, including a pending fold (sample present %s)',
  async (present) => {
    const kv = new Memory()
    const ws = await (await Store.open(kv)).open('home')
    const snapshots: Awaited<ReturnType<typeof capture>>[] = []
    const model = new ScriptedProvider([
      reply({ text: 'first', input_tokens: 4000 }),
      reply({ text: 'summary' }),
      finish,
    ])
    const compaction = new Policy(6000)
    const agent = new Agent({ model, compaction })
    await agent.session(ws).say('first')
    const session = agent.session(ws, {
      checkpoint: async (cp) => {
        snapshots.push(await capture(kv, cp))
      },
      toolOptions: { vision: true },
      beforeInference: async () =>
        present
          ? { text: 'recorded', images: [{ data: 'AQIDBA==', mediaType: 'image/png' }] }
          : null,
      media: { thumbnail: async () => ({ data: 'AA==', mediaType: 'image/png' }) },
    })
    const out = await session.say('inspect')
    expect(out.status).toBe('completed')
    expect(model.seen).toHaveLength(3)
    expect(snapshots.map(({ saved }) => saved.run.inferenceReady)).toEqual([undefined, true])
    for (const { image, saved } of snapshots) {
      const reopened = await (await Store.open(image)).open('home')
      const ready = saved.run.inferenceReady === true
      const provider = new ScriptedProvider(ready ? [finish] : [reply({ text: 'summary' }), finish])
      const samples: string[] = []
      const after = new Agent({ model: provider, compaction }).session(reopened, {
        toolOptions: { vision: true },
        beforeInference: async ({ runId, step }) => {
          samples.push(`${runId}/${step}`)
          return { text: 'new' }
        },
      })
      await after.recover(saved)
      expect((await after.resume()).status).toBe('completed')
      expect(samples).toEqual(ready ? [] : [`${out.runId}/0`])
      expect(provider.seen).toHaveLength(ready ? 1 : 2)
      expect((await reopened.compaction.folds()).map((f) => f.summary)).toEqual(['summary'])
      const input = provider.seen.at(-1) ?? []
      expect(input.map(messageText).join(' ')).toContain('summary')
      expect(input.filter((m) => m.observation).map(messageText)).toEqual(
        ready ? (present ? ['recorded'] : []) : ['new'],
      )
      if (ready && present) {
        expect(input.at(-1)?.parts[1]).toMatchObject({ data: 'AQIDBA==' })
        expect(saved.run.messages.at(-1)?.parts[1]).toMatchObject({
          data: 'AA==',
          ref: { bytes: 4 },
        })
      }
      await after.close()
    }
    await session.close()
  },
)
