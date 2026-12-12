/**
 * The wake policy, after nontainer's wake tests.
 *
 * `Wake` decides what a session does once a turn ends, reading only what
 * the inbox holds; `take` hands a turn what is waiting as its own
 * message. Neither runs a turn.
 */

import { describe, expect, it } from 'vitest'
import { Inbox, KvInboxStore, type RunStatus, Wake, splitNotes } from '../src/index'
import { newKV } from './backends'

function answer(inbox: Inbox, text = 'found it') {
  return inbox.put(text, { kind: 'mechanism', label: 'delegate a.otter' })
}

describe('the policy', () => {
  it('is idle with nothing waiting', async () => {
    expect(await new Wake().next(new Inbox())).toEqual({ kind: 'idle' })
    expect(await new Wake().next(null)).toEqual({ kind: 'idle' })
  })

  it('starts the next turn with a principal message, answers first', async () => {
    const inbox = new Inbox()
    await inbox.put('use the log scale')
    await answer(inbox)
    await inbox.put('and label the axes')
    const decision = await new Wake().next(inbox)
    expect(decision.kind).toBe('message')
    if (decision.kind !== 'message') return
    expect(decision.notes.map((n) => n.kind)).toEqual(['mechanism', 'principal', 'principal'])
    expect(decision.text).toBe('use the log scale\n\nand label the axes')
  })

  it('wakes for answers alone within the budget, and says it is spent once', async () => {
    const inbox = new Inbox()
    await answer(inbox)
    const wake = new Wake(2)
    expect((await wake.next(inbox)).kind).toBe('woken')
    expect((await wake.next(inbox)).kind).toBe('woken')
    const first = await wake.next(inbox)
    const second = await wake.next(inbox)
    expect(first).toMatchObject({ kind: 'spent', say: true })
    expect(second).toMatchObject({ kind: 'spent', say: false })
    expect(first.kind === 'spent' && first.notes).toHaveLength(1)
  })

  it('refills the budget when the principal speaks', async () => {
    const inbox = new Inbox()
    await answer(inbox)
    const wake = new Wake(1)
    await wake.next(inbox)
    expect((await wake.next(inbox)).kind).toBe('spent')
    await inbox.put('carry on')
    expect((await wake.next(inbox)).kind).toBe('message')
    await inbox.drain()
    await answer(inbox)
    expect((await wake.next(inbox)).kind).toBe('woken') // refilled
    expect(await wake.next(inbox)).toMatchObject({ kind: 'spent', say: true }) // and said again
  })

  for (const status of ['cancelled', 'failed', 'interrupted'] as const) {
    it(`keeps a ${status} turn stopped until the principal speaks`, async () => {
      const inbox = new Inbox()
      await inbox.put('queued while it ran')
      await answer(inbox)
      const wake = new Wake()
      await wake.ended(status)
      expect(wake.on).toBe(false)
      expect(await wake.next(inbox)).toEqual({ kind: 'idle' }) // queued messages wait too
      await inbox.put('one after the stop')
      expect(await wake.next(inbox)).toEqual({ kind: 'idle' }) // the host says when it heard
      wake.heard()
      expect((await wake.next(inbox)).kind).toBe('message')
    })
  }

  it('leaves waking on after a completed turn', async () => {
    const inbox = new Inbox()
    await answer(inbox)
    const wake = new Wake()
    await wake.ended('completed' satisfies RunStatus)
    expect((await wake.next(inbox)).kind).toBe('woken')
  })

  it('turns waking off with a zero budget, saying nothing', async () => {
    const inbox = new Inbox()
    await answer(inbox)
    expect(await new Wake(0).next(inbox)).toEqual({ kind: 'idle' })
  })

  it('spends the budget on a principal note without refill', async () => {
    const inbox = new Inbox()
    await inbox.put('from the parent')
    const wake = new Wake(1, { refill: false })
    expect((await wake.next(inbox)).kind).toBe('message')
    const spent = await wake.next(inbox)
    expect(spent.kind).toBe('spent')
    expect(spent.kind === 'spent' && spent.notes[0]?.kind).toBe('principal')
    expect((await new Wake(0, { refill: false }).next(inbox)).kind).toBe('spent')
  })

  it('delivers nothing by deciding', async () => {
    const inbox = new Inbox()
    await inbox.put('hello')
    await answer(inbox)
    await new Wake().next(inbox)
    expect(await inbox.pending()).toHaveLength(2)
    expect(await inbox.delivered()).toEqual([])
  })

  it('refuses a budget that is negative or not whole', () => {
    expect(() => new Wake(-1)).toThrow(/budget/)
    expect(() => new Wake(1.5)).toThrow(/budget/)
  })
})

describe("taking a decision's notes as the turn's message", () => {
  it('renders the answers first, then the principal words', async () => {
    const inbox = new Inbox()
    await inbox.put('use the log scale')
    await answer(inbox)
    await inbox.put('and label the axes')
    const wake = new Wake()
    const [text, notes] = await wake.take(inbox, await wake.next(inbox))
    expect(notes.map((n) => n.kind)).toEqual(['mechanism', 'principal', 'principal'])
    const rendered = inbox.render(notes.slice(0, 1))
    expect(text).toBe(`${rendered}\n\nuse the log scale\n\nand label the axes`)
    expect(splitNotes(rendered)).toEqual(['', rendered])
  })

  it('settles what it took, so nothing delivers it again', async () => {
    const inbox = new Inbox()
    await inbox.put('hello')
    await answer(inbox)
    const wake = new Wake()
    const [, notes] = await wake.take(inbox, await wake.next(inbox))
    expect(notes).toHaveLength(2)
    expect(await inbox.pending()).toEqual([])
    expect(await inbox.delivered()).toEqual([])
    // the run starting an attempt puts back what is delivered and
    // unsettled: none of these
    await inbox.begin()
    expect(await inbox.pending()).toEqual([])
    expect(await inbox.drain()).toEqual([])
    expect(await wake.next(inbox)).toEqual({ kind: 'idle' })
  })

  it('settles only what it took', async () => {
    const inbox = new Inbox()
    await inbox.put('mid-turn')
    const onAToolResult = await inbox.drain()
    await inbox.put('after the turn')
    const wake = new Wake()
    const [, notes] = await wake.take(inbox, await wake.next(inbox))
    expect(notes.map((n) => n.text)).toEqual(['after the turn'])
    expect(await inbox.delivered()).toEqual(onAToolResult)
  })

  it('takes what is left when another tab drained first', async () => {
    const kv = await newKV()
    const here = new Inbox({ liveness: null, store: new KvInboxStore(kv, 's') })
    const elsewhere = new Inbox({ liveness: null, store: new KvInboxStore(kv, 's') })
    await here.put('look at the logs')
    await answer(here, 'first answer')
    const wake = new Wake()
    const decision = await wake.next(here)
    expect('notes' in decision && decision.notes).toHaveLength(2)
    expect((await elsewhere.drain()).map((n) => n.text)).toEqual([
      'look at the logs',
      'first answer',
    ])
    await answer(here, 'second answer')
    const [text, notes] = await wake.take(here, decision)
    expect(notes.map((n) => n.text)).toEqual(['second answer'])
    expect(text).toBe(here.render(notes))
    expect(text).not.toContain('look at the logs')
    await elsewhere.drain()
    expect(await wake.take(here, decision)).toEqual(['', []])
    here.close()
    elsewhere.close()
  })

  it("renders a woken turn's notes alone", async () => {
    const inbox = new Inbox()
    await answer(inbox, 'one')
    await inbox.put('the build passed', { kind: 'event', label: 'ci' })
    const wake = new Wake(1)
    const decision = await wake.next(inbox)
    expect(decision.kind).toBe('woken')
    const [text, notes] = await wake.take(inbox, decision)
    expect(text).toBe(inbox.render(notes))
    expect(notes).toHaveLength(2)
    expect(await inbox.pending()).toEqual([])
    expect(await inbox.delivered()).toEqual(notes)
    await inbox.begin()
    expect(await inbox.drain()).toEqual([])
    await expect(wake.next(inbox)).rejects.toThrow(/ended/)
    await wake.ended('completed')
    expect(await inbox.delivered()).toEqual([])
  })

  it('refills the budget when a woken turn finds the principal', async () => {
    const inbox = new Inbox()
    await answer(inbox)
    const wake = new Wake(1)
    const decision = await wake.next(inbox)
    expect(wake.left).toBe(0)
    await inbox.put('one more thing')
    const [text, notes] = await wake.take(inbox, decision)
    expect(text.endsWith('\n\none more thing')).toBe(true)
    expect(notes).toHaveLength(2)
    expect(wake.left).toBe(1)
  })

  it('takes nothing for idle or spent', async () => {
    const inbox = new Inbox()
    await answer(inbox)
    const wake = new Wake(0, { refill: false })
    expect(await wake.take(inbox, { kind: 'idle' })).toEqual(['', []])
    const spent = await wake.next(inbox)
    expect(spent.kind).toBe('spent')
    expect(await wake.take(inbox, spent)).toEqual(['', []])
    expect(await inbox.pending()).toHaveLength(1)
  })

  it('takes nothing with no inbox', async () => {
    expect(await new Wake().take(null, { kind: 'woken', notes: [] })).toEqual(['', []])
  })

  it('puts notes it cannot render back in the queue', async () => {
    const inbox = new Inbox({
      frame: () => {
        throw new Error('no frame')
      },
    })
    await inbox.put('first')
    await answer(inbox)
    const wake = new Wake()
    await expect(wake.take(inbox, await wake.next(inbox))).rejects.toThrow('no frame')
    expect((await inbox.pending()).map((n) => n.text)).toEqual(['first', 'found it'])
    expect(await inbox.delivered()).toEqual([])
  })

  it('names the images a principal note carries', async () => {
    const png = new Uint8Array([137, 80, 78, 71])
    const inbox = new Inbox()
    await inbox.put('does this look right?', { images: [{ png, label: 'sketch' }] })
    const wake = new Wake()
    const [text, notes] = await wake.take(inbox, await wake.next(inbox))
    expect(text).toBe('does this look right?\n[1 image (sketch) comes with this note]')
    expect(notes[0]?.images[0]?.label).toBe('sketch')
    await inbox.put('and this?', { images: [{ png, label: 'sketch 2' }] })
    const [blind] = await wake.take(inbox, await wake.next(inbox), { vision: false })
    expect(blind).toContain('left out because this model takes no images')
  })
})

describe('failed woken turns', () => {
  it('requeues with a warning, backs off twice and reports three failures once', async () => {
    let now = 10
    const wake = new Wake(undefined, { now: () => now })
    const inbox = new Inbox()
    await answer(inbox)
    expect(wake.left).toBeNull()
    for (const delay of [60000, 300000, 0]) {
      const decision = await wake.next(inbox)
      expect(decision.kind).toBe('woken')
      const [text] = await wake.take(inbox, decision)
      if (now > 10) expect(text).toContain('failed after 2 tool calls')
      await wake.ended('failed', { toolCalls: 2 })
      expect(await inbox.pending()).toHaveLength(1)
      if (delay) {
        const wait = await wake.next(inbox)
        expect(wait).toEqual({ kind: 'notYet', at: now + delay })
        expect(await wake.take(inbox, wait)).toEqual(['', []])
        now += delay
      }
    }
    expect(await wake.next(inbox)).toMatchObject({ kind: 'spent', reason: 'failed', say: true })
    expect(await wake.next(inbox)).toEqual({ kind: 'idle' })
    wake.heard()
    expect((await wake.next(inbox)).kind).toBe('woken')
  })

  it('waits for both the failure delay and a finite budget to regain', async () => {
    let now = 0
    const wake = new Wake(1, { regainEvery: 90000, now: () => now })
    const inbox = new Inbox()
    await answer(inbox)
    await wake.next(inbox)
    await wake.ended('failed')
    expect(await wake.next(inbox)).toEqual({ kind: 'notYet', at: 90000 })
    now = 90000
    expect((await wake.next(inbox)).kind).toBe('woken')
    await wake.ended('failed')
    expect(await wake.next(inbox)).toEqual({ kind: 'notYet', at: 390000 })
    await inbox.put('continue')
    expect((await wake.next(inbox)).kind).toBe('message')
    expect(wake.left).toBe(1)
    for (const regainEvery of [0, Number.POSITIVE_INFINITY, -1, Number.NaN])
      expect(() => new Wake(1, { regainEvery })).toThrow(/regainEvery/)
  })

  it('settles immediately when a principal arrives during a wake decision', async () => {
    const inbox = new Inbox()
    await answer(inbox)
    const wake = new Wake()
    const decision = await wake.next(inbox)
    await inbox.put('resume')
    await wake.take(inbox, decision)
    expect(await inbox.delivered()).toEqual([])
    await wake.ended('failed')
    expect(wake.on).toBe(false)
    expect(await inbox.pending()).toEqual([])
  })
})
