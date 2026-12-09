/**
 * Detaching: a call of a tool that holds no workspace comes back as a
 * stand-in once the person speaks, runs on, and tells of its end in a
 * note.
 */

import { describe, expect, it } from 'vitest'
import {
  CALLS_LABEL,
  CallTable,
  DETACH_GRACE,
  END_INLINE,
  Inbox,
  type Note,
  type Profile,
  Store,
  type Tool,
  type ToolImage,
  type ToolOptions,
  type ToolOutput,
  Toolset,
  WAKE_HINT,
  type Workspace,
  detachNote,
  noteId,
  wsPs,
} from '../src/index'
import { newKV } from './backends'

/** A grace window short enough for a test, long enough to see. */
const GRACE = 50

/** A promise and what settles it. */
function later<T = void>(): { promise: Promise<T>; settle: (value: T) => void } {
  let settle!: (value: T) => void
  const promise = new Promise<T>((resolve) => {
    settle = resolve
  })
  return { promise, settle }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function open(
  profile: Profile = { commands: { 'ws-ps': wsPs } },
): Promise<{ ws: Workspace; table: CallTable; inbox: Inbox }> {
  const store = await Store.open(await newKV())
  const ws = await store.open('s', { profile })
  const inbox = new Inbox()
  const table = new CallTable({ inbox })
  ws.attachCalls(table)
  return { ws, table, inbox }
}

/** What a probe returns once it is let go: its text, images, and
 *  whether it failed, or an error to throw. */
interface Ending {
  readonly text?: string
  readonly images?: readonly ToolImage[]
  readonly isError?: boolean
  readonly throws?: Error
}

/** A tool that runs until the test lets it go, or until its signal is
 *  aborted (unless `stubborn`). */
class Probe {
  readonly started = later()
  readonly #go = later<Ending>()
  aborted = false

  constructor(
    readonly opts: {
      name?: string
      detachable?: boolean
      stubborn?: boolean
      /** Throw the signal's reason when aborted, as a `fetch` does. */
      rejects?: boolean
    } = {},
  ) {}

  get tool(): Tool {
    return {
      name: this.opts.name ?? 'probe',
      description: 'Probe the app.',
      parameters: { type: 'object', properties: { target: { type: 'string' } } },
      summary: (args) => `probe ${String(args.target)}`,
      ...(this.opts.detachable !== false && { detachable: true }),
      call: async (_args, call = {}): Promise<ToolOutput> => {
        this.started.settle()
        const aborted = new Promise<Ending>((resolve) => {
          if (this.opts.stubborn === true) return
          const stop = () => {
            this.aborted = true
            resolve(
              this.opts.rejects === true ? { throws: call.signal?.reason } : { text: 'aborted' },
            )
          }
          if (call.signal?.aborted === true) stop()
          call.signal?.addEventListener('abort', stop, { once: true })
        })
        const end = await Promise.race([aborted, this.#go.promise])
        if (end.throws !== undefined) throw end.throws
        return {
          text: end.text ?? 'finished',
          images: end.images ?? [],
          isError: end.isError ?? false,
        }
      },
    }
  }

  finish(end: Ending = {}): void {
    this.#go.settle(end)
  }
}

function toolset(ws: Workspace, inbox: Inbox, probe: Probe, opts: ToolOptions = {}): Toolset {
  return new Toolset(ws, { inbox, detach: GRACE, extra: [probe.tool], ...opts })
}

function probeOf(set: Toolset, name = 'probe'): Tool {
  const found = set.tools.find((t) => t.name === name)
  if (found === undefined) throw new Error(`no ${name}`)
  return found
}

/** The notes still queued, of the toolset's calls. */
async function callNotes(inbox: Inbox): Promise<Note[]> {
  return (await inbox.pending()).filter((n) => n.label === CALLS_LABEL)
}

const PNG = btoa(String.fromCharCode(0x89, 0x50, 0x4e, 0x47))

describe('a detachable call', () => {
  it('returns its own result when nobody speaks', async () => {
    const { ws, table, inbox } = await open()
    const probe = new Probe()
    const set = toolset(ws, inbox, probe)
    const out = probeOf(set).call({ target: 'home' })
    await probe.started.promise
    await sleep(GRACE * 3)
    probe.finish({ text: 'all good' })
    expect(await out).toMatchObject({ text: 'all good', isError: false })
    const [call] = await table.calls()
    expect([call?.state, call?.detached, call?.noted]).toEqual(['done', false, false])
    expect(await callNotes(inbox)).toEqual([])
    await ws.close()
  })

  it('comes back as a stand-in once a note from the person has waited the grace window', async () => {
    const { ws, table, inbox } = await open()
    const probe = new Probe()
    const set = toolset(ws, inbox, probe)
    const out = probeOf(set).call({ target: 'home' })
    await probe.started.promise
    const spoke = Date.now()
    await inbox.put('stop and look at this')
    const stand = await out
    expect(Date.now() - spoke).toBeGreaterThanOrEqual(GRACE)
    expect(stand.isError).toBe(false)
    expect(stand.text).toMatch(
      /^\[call t1 \(probe: probe home\) is still running after \d+\.\d s\. It goes on in the background, and its result arrives as a note when it ends: don't assume how it turns out\. `ws-ps kill t1` stops it, and then nothing it changed is applied\.\]$/,
    )
    const running = await table.get('t1')
    // its row says it runs on in the background
    expect([running.state, running.detached]).toEqual(['running', true])

    probe.finish({ text: 'all good' })
    await set.settle()
    const [note] = await callNotes(inbox)
    expect(note).toMatchObject({
      id: noteId('t1', table.owner),
      kind: 'mechanism',
      label: CALLS_LABEL,
      call: 't1',
    })
    expect(note?.text).toMatch(
      /^Call t1 \(probe: probe home\) finished after \d+\.\d s\. Its result:\nall good$/,
    )
    const call = await table.get('t1')
    expect([call.state, call.detached, call.noted]).toEqual(['done', true, true])
    expect(await table.output('t1')).toBe('all good')
    await ws.close()
  })

  it('is told of as having ended with an error, or failed, or been stopped', async () => {
    const { ws, table, inbox } = await open()
    const cases: [Ending | 'kill', RegExp, string][] = [
      [
        { text: 'broke', isError: true },
        /^Call t1 .* ended with an error after .*\nbroke$/,
        'done',
      ],
      [
        { throws: new Error('boom') },
        /^Call t2 .* failed after \d+\.\d s and returned no result: Error: boom$/,
        'failed',
      ],
      ['kill', /^Call t3 .* was stopped after .*\naborted\n\[call t3 was stopped/, 'killed'],
    ]
    for (const [i, [end, text, state]] of cases.entries()) {
      const probe = new Probe()
      const set = toolset(ws, inbox, probe)
      const out = probeOf(set).call({ target: String(i) })
      await probe.started.promise
      const said = await inbox.put(`look ${i}`)
      expect((await out).text).toMatch(/still running/)
      await inbox.withdraw(said.id)
      if (end === 'kill') await table.kill(`t${i + 1}`)
      else probe.finish(end)
      await set.settle()
      const notes = await callNotes(inbox)
      expect(notes.at(-1)?.text).toMatch(text)
      expect((await table.get(`t${i + 1}`)).state).toBe(state)
    }
    await ws.close()
  })

  it('is told of as stopped when it throws once killed', async () => {
    const { ws, table, inbox } = await open()
    const probe = new Probe({ rejects: true })
    const set = toolset(ws, inbox, probe)
    const out = probeOf(set).call({ target: 'home' })
    await probe.started.promise
    await inbox.put('hello')
    expect((await out).text).toMatch(/still running/)
    await table.kill('t1')
    await set.settle()
    const [note] = await callNotes(inbox)
    expect(note?.text).toMatch(
      /^Call t1 \(probe: probe home\) was stopped after \d+\.\d s\. Its result:\n\[call t1 was stopped \(ws-ps kill\)\.\]$/,
    )
    const call = await table.get('t1')
    expect([call.state, call.noted]).toEqual(['killed', true])
    await ws.close()
  })

  it('carries the images it returned, labelled and in their format, in its end note', async () => {
    const { ws, inbox } = await open()
    const probe = new Probe()
    const set = toolset(ws, inbox, probe)
    const out = probeOf(set).call({ target: 'home' })
    await probe.started.promise
    await inbox.put('hello')
    await out
    probe.finish({
      text: 'capture 1, capture 2',
      images: [
        { data: PNG, format: 'png', label: 'capture 1' },
        { data: PNG, format: 'jpeg', label: 'capture 2' },
        { data: PNG, format: 'png', source: '/workspace/shot.png' },
      ],
    })
    await set.settle()
    const [note] = await callNotes(inbox)
    const bytes = [0x89, 0x50, 0x4e, 0x47]
    expect(note?.images.map((i) => [i.label, i.format, [...i.png]])).toEqual([
      ['capture 1', 'png', bytes],
      ['capture 2', 'jpeg', bytes],
      ['/workspace/shot.png', 'png', bytes],
    ])
    await ws.close()
  })

  it('cuts a long result in its note, pointing at ws-ps out where there is one', async () => {
    for (const profile of [{ commands: { 'ws-ps': wsPs } }, {}]) {
      const { ws, inbox } = await open(profile)
      const probe = new Probe()
      const set = toolset(ws, inbox, probe)
      const out = probeOf(set).call({ target: 'home' })
      await probe.started.promise
      await inbox.put('hello')
      expect((await out).text.includes('ws-ps kill')).toBe(profile.commands !== undefined)
      probe.finish({ text: 'x'.repeat(END_INLINE + 10) })
      await set.settle()
      const [note] = await callNotes(inbox)
      const tail =
        profile.commands !== undefined
          ? '`ws-ps out t1` prints all of it'
          : 'cut at 2000 characters'
      expect(note?.text.split('Its result:\n')[1]).toBe(`${'x'.repeat(END_INLINE)}\n… [${tail}]`)
      await ws.close()
    }
  })

  it('is not told of once an unsay took it back', async () => {
    const { ws, table, inbox } = await open()
    const probe = new Probe({ stubborn: true })
    const set = toolset(ws, inbox, probe)
    const turn = await ws.turn('r1')
    const out = probeOf(set).call({ target: 'home' })
    await probe.started.promise
    const said = await inbox.put('hello')
    expect((await out).text).toMatch(/still running/)
    await turn.end('completed')
    await inbox.withdraw(said.id)
    await table.unsay(['r1'])
    probe.finish()
    await set.settle()
    expect(await callNotes(inbox)).toEqual([])
    const call = await table.get('t1')
    expect([call.state, call.quiet, call.noted]).toEqual(['killed', true, false])
    await ws.close()
  })

  it('detaches for a note delivered with an earlier result, until the model is sent it', async () => {
    const { ws, inbox } = await open()
    const first = new Probe()
    const second = new Probe({ name: 'probe2' })
    const set = toolset(ws, inbox, first, { extra: [first.tool, second.tool] })
    const turn = await ws.turn('r1', { inbox })
    await inbox.put('use b instead')
    await inbox.put('a delegate answered', { kind: 'mechanism' })
    expect((await turn.deliver()).notes).toHaveLength(2)
    expect(turn.unsent.size).toBe(1)
    const out = probeOf(set).call({ target: 'a' })
    expect((await out).text).toMatch(/still running/)
    first.finish()
    await set.settle()

    turn.sending()
    await inbox.put('another answered', { kind: 'mechanism' })
    await turn.deliver()
    expect(turn.unsent.size).toBe(0)
    const own = probeOf(set, 'probe2').call({ target: 'b' })
    await second.started.promise
    await sleep(GRACE * 3)
    second.finish({ text: 'mine' })
    expect((await own).text).toBe('mine')
    await turn.end('completed')
    await ws.close()
  })

  it('does not detach for a note of the mechanism, nor once its turn was stopped', async () => {
    const { ws, inbox } = await open()
    const probe = new Probe()
    const set = toolset(ws, inbox, probe)
    await inbox.put('a call ended', { kind: 'mechanism', label: CALLS_LABEL })
    const out = probeOf(set).call({ target: 'a' })
    await probe.started.promise
    await sleep(GRACE * 3)
    probe.finish({ text: 'mine' })
    expect((await out).text).toBe('mine')

    const stubborn = new Probe({ stubborn: true })
    const stopped = toolset(ws, inbox, stubborn)
    const turn = new AbortController()
    const run = probeOf(stopped).call({ target: 'b' }, { signal: turn.signal })
    await stubborn.started.promise
    turn.abort()
    await inbox.put('hello')
    await sleep(GRACE * 4)
    stubborn.finish({ text: 'ran to its end' })
    expect((await run).text).toBe('ran to its end')
    await ws.close()
  })

  it('a tool that is not detachable runs to its end, though the person speaks', async () => {
    const { ws, table, inbox } = await open()
    const probe = new Probe({ detachable: false })
    const set = toolset(ws, inbox, probe)
    expect(probeOf(set).description).toBe('Probe the app.')
    const out = probeOf(set).call({ target: 'a' })
    await probe.started.promise
    await inbox.put('hello')
    await sleep(GRACE * 3)
    probe.finish({ text: 'mine' })
    expect((await out).text).toBe('mine')
    expect((await table.get('t1')).detached).toBe(false)
    await ws.close()
  })

  it('says it can come back still running, and with wakes to end the turn', async () => {
    const { ws, inbox } = await open()
    const probe = new Probe()
    expect(probeOf(toolset(ws, inbox, probe)).description).toBe(
      `Probe the app.${detachNote({ wsps: true })}`,
    )
    const waking = toolset(ws, inbox, probe, { wakes: true })
    expect(probeOf(waking).description).toBe(
      `Probe the app.${detachNote({ wsps: true, wakes: true })}`,
    )
    expect(probeOf(new Toolset(ws, { extra: [probe.tool] })).description).toBe('Probe the app.')

    const out = probeOf(waking).call({ target: 'a' })
    await probe.started.promise
    await inbox.put('hello')
    expect((await out).text).toContain(`don't assume how it turns out. ${WAKE_HINT} \`ws-ps kill`)
    probe.finish()
    await waking.settle()
    await ws.close()
  })

  it('detaches on a table of its own when none is attached', async () => {
    const store = await Store.open(await newKV())
    const ws = await store.open('s')
    const inbox = new Inbox()
    const probe = new Probe()
    const set = toolset(ws, inbox, probe)
    const table = ws.calls
    expect(table?.inbox).toBe(inbox)
    const out = probeOf(set).call({ target: 'a' })
    await probe.started.promise
    await inbox.put('hello')
    expect((await out).text).toMatch(/^\[call t1 \(probe: probe a\) is still running after /)

    probe.finish({ text: 'mine' })
    await set.settle()
    const [note] = await callNotes(inbox)
    expect(note?.text).toMatch(
      /^Call t1 \(probe: probe a\) finished after \d+\.\d s\. Its result:\nmine$/,
    )
    expect((await table?.get('t1'))?.state).toBe('done')
    await ws.close()
  })
})

describe('the detach options', () => {
  it('are checked', async () => {
    const { ws, inbox } = await open()
    await ws.terminal('echo one > a.txt')
    await ws.index.commit('one')
    await ws.tags.add('v1')
    const frozen = await ws.tags.at('v1')
    expect(() => new Toolset(frozen, { detach: true })).toThrow('detach needs an inbox')
    expect(() => new Toolset(frozen, { wakes: true })).toThrow('wakes needs an inbox')
    expect(new Toolset(frozen, { calls: 'fork' }).detach).toBe(null)
    expect(() => new Toolset(ws, { inbox, detach: -1 })).toThrow('detach must be')
    expect(() => new Toolset(ws, { inbox, waitLimit: 0 })).toThrow('waitLimit must be')
    expect(new Toolset(ws, { inbox, detach: true }).detach).toBe(DETACH_GRACE)
    expect(new Toolset(ws, { inbox }).detach).toBe(null)
    expect(new Toolset(ws, { inbox, waitLimit: null }).waitLimit).toBe(null)
    await ws.close()
  })

  it('detach a forked call by default, over the inbox of the table attached', async () => {
    const { ws, table } = await open()
    const set = new Toolset(ws, { calls: 'fork' })
    expect([set.detach, set.inbox]).toEqual([DETACH_GRACE, table.inbox])
    expect(new Toolset(ws, { calls: 'fork', detach: false }).detach).toBe(null)
    await ws.close()
  })

  it('detach by default only where the attached table tells the same inbox', async () => {
    const store = await Store.open(await newKV())
    const ws = await store.open('s')
    ws.attachCalls(new CallTable()) // tells no inbox
    expect(new Toolset(ws, { calls: 'fork' }).detach).toBe(null)
    expect(new Toolset(ws, { calls: 'fork', detach: true }).detach).toBe(DETACH_GRACE)
    ws.attachCalls(new CallTable({ inbox: new Inbox() }))
    expect(new Toolset(ws, { calls: 'fork', inbox: ws.inbox() }).detach).toBe(null)
    expect(new Toolset(ws, { calls: 'fork' }).detach).toBe(DETACH_GRACE)
    await ws.close()
  })

  it("fall back to the session's inbox, attaching a table for the forked calls", async () => {
    const store = await Store.open(await newKV())
    const ws = await store.open('s')
    const set = new Toolset(ws, { calls: 'fork', wakes: true })
    expect(set.inbox).toBe(ws.inbox())
    expect(ws.calls?.inbox).toBe(ws.inbox())
    expect(new Toolset(ws, { calls: 'fork' }).detach).toBe(DETACH_GRACE)
    ws.calls?.close()
    await ws.close()
  })
})
