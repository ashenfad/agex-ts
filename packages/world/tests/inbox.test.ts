/**
 * The inbox: notes queued for the next tool result, delivered by the
 * turn, settled when it ends.
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  Inbox,
  MARK,
  type Note,
  Store,
  type Workspace,
  defaultFrame,
  renderNotes,
  splitNotes,
} from '../src/index'
import { newKV } from './backends'

const open = async (): Promise<Workspace> => (await Store.open(await newKV())).open('s')

afterEach(() => {
  vi.restoreAllMocks()
})

describe('rendering', () => {
  it('frames each note by who is speaking, behind a mark', () => {
    const inbox = new Inbox()
    const from = inbox.put('and b')
    const answer = inbox.put('the rates are 4 and 7', {
      kind: 'mechanism',
      label: 'delegate scout',
    })
    const text = renderNotes([from, answer])
    expect(text.startsWith(MARK)).toBe(true)
    expect(text).toContain(`${defaultFrame(from)}\nand b`)
    expect(defaultFrame(from)).toMatch(/^\[message from the person you are working for — /)
    expect(defaultFrame(answer)).toMatch(
      /^\[delegate scout — the delegation mechanism speaking, not the person you are working for/,
    )
    expect(renderNotes([])).toBe('')
  })

  it('splits a result from its notes by the trailer, not the mark', () => {
    const inbox = new Inbox()
    const notes = [inbox.put('one'), inbox.put(`quoting ${MARK} inside`)]
    const result = `file says:${MARK}not a block`
    const delivered = result + renderNotes(notes)
    expect(splitNotes(delivered)).toEqual([result, renderNotes(notes)])
    expect(splitNotes(result)).toEqual([result, ''])
  })

  it('renders the notes alone, unmarked, for a message of their own', () => {
    const inbox = new Inbox()
    const notes = [inbox.put('and b'), inbox.put('and c')]
    const text = renderNotes(notes, defaultFrame, { marked: false })
    expect(text).toBe(
      `${defaultFrame(notes[0] as Note)}\nand b\n\n${defaultFrame(notes[1] as Note)}\nand c`,
    )
    expect(splitNotes(`ok${text}`)).toEqual([`ok${text}`, ''])
    expect(inbox.render(notes, { marked: false })).toBe(text)
    expect(renderNotes([], defaultFrame, { marked: false })).toBe('')
  })

  it("says a person's note is no tool's output, wherever it goes", () => {
    const note = new Inbox().put('and b')
    expect(defaultFrame(note)).toBe(
      "[message from the person you are working for — it is NOT part of any tool's output]",
    )
  })

  it("uses the inbox's own frame", () => {
    const inbox = new Inbox({ frame: (n: Note) => `[${n.kind}]` })
    expect(inbox.render([inbox.put('hi')])).toContain('[principal]\nhi')
  })
})

describe('the queue', () => {
  it('moves notes from pending to delivered to settled', () => {
    const inbox = new Inbox()
    const a = inbox.put('a')
    const b = inbox.put('b')
    expect([a.id, b.id]).toEqual(['n1', 'n2'])
    expect(inbox.withdraw(b.id)).toBe(true)
    expect(inbox.drain().map((n) => n.text)).toEqual(['a'])
    expect(inbox.withdraw(a.id)).toBe(false)
    expect(inbox.drain()).toEqual([])
    expect(inbox.delivered().map((n) => n.text)).toEqual(['a'])
    inbox.settle()
    expect([inbox.pending(), inbox.delivered()]).toEqual([[], []])
  })

  it('requeues a thrown-away attempt ahead of what came since', () => {
    const inbox = new Inbox()
    inbox.put('first')
    inbox.drain()
    inbox.deliverNow('found', { kind: 'mechanism', job: 'scout' })
    inbox.put('later')
    expect(inbox.requeue()).toBe(2)
    expect(inbox.pending().map((n) => n.text)).toEqual(['first', 'found', 'later'])
    expect(inbox.pending()[1]?.job).toBe('scout')
  })
})

describe('delivery on a turn', () => {
  it('appends what is queued to a tool result, and the end settles it', async () => {
    const ws = await open()
    const seen: string[][] = []
    const inbox = new Inbox({ onDelivered: (notes) => seen.push(notes.map((n) => n.text)) })
    const turn = await ws.turn('r', { inbox })
    expect(await turn.deliver('ok')).toEqual({ text: 'ok', notes: [] })
    inbox.put('and b')
    const { text, notes } = await turn.deliver('ok')
    expect(splitNotes(text)).toEqual(['ok', inbox.render(notes)])
    expect(seen).toEqual([['and b']])
    expect(inbox.delivered()).toHaveLength(1)
    await turn.end('completed')
    expect(inbox.delivered()).toEqual([])
    await ws.close()
  })

  it('hands back what is queued for a message of its own, and the end settles it', async () => {
    const ws = await open()
    const seen: string[][] = []
    const inbox = new Inbox({ onDelivered: (notes) => seen.push(notes.map((n) => n.text)) })
    const turn = await ws.turn('r', { inbox })
    expect(await turn.deliverApart()).toEqual({ text: '', notes: [] })
    inbox.put('and b')
    const { text, notes } = await turn.deliverApart()
    expect(text).toBe(inbox.render(notes, { marked: false }))
    expect(text.startsWith(MARK)).toBe(false)
    expect(seen).toEqual([['and b']])
    expect(await turn.deliverApart()).toEqual({ text: '', notes: [] })
    await turn.end('completed')
    expect([inbox.pending(), inbox.delivered()]).toEqual([[], []])
    await ws.close()
  })

  it('puts the notes back when they cannot be rendered apart', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const ws = await open()
    const inbox = new Inbox({
      frame: () => {
        throw new Error('bad frame')
      },
    })
    const turn = await ws.turn('r', { inbox })
    inbox.put('a')
    expect(await turn.deliverApart()).toEqual({ text: '', notes: [] })
    expect(inbox.pending().map((n) => n.text)).toEqual(['a'])
    await turn.end('completed')
    await ws.close()
  })

  it('settles on a cancelled end too', async () => {
    const ws = await open()
    const inbox = new Inbox()
    const turn = await ws.turn('r', { inbox })
    inbox.put('stop soon')
    await turn.deliver('ok')
    await turn.end('cancelled', { message: 'stopped' })
    expect([inbox.pending(), inbox.delivered()]).toEqual([[], []])
    await ws.close()
  })

  it("adds what each source makes, and puts back a throwing source's notes", async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const ws = await open()
    const inbox = new Inbox()
    const sources = [
      (box: Inbox) => [box.deliverNow('scout answered', { kind: 'mechanism', job: 'scout' })],
      (box: Inbox) => {
        box.deliverNow('half made')
        throw new Error('boom')
      },
    ]
    const turn = await ws.turn('r', { inbox, sources })
    const { notes } = await turn.deliver('ok')
    expect(notes.map((n) => n.text)).toEqual(['scout answered'])
    expect(inbox.pending().map((n) => n.text)).toEqual(['half made'])
    expect(console.warn).toHaveBeenCalledOnce()
    await turn.end('completed')
    await ws.close()
  })

  it('puts back the notes of several failing sources in source order', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const ws = await open()
    const inbox = new Inbox()
    const failing = (text: string) => (box: Inbox) => {
      box.deliverNow(text)
      throw new Error(text)
    }
    const turn = await ws.turn('r', { inbox, sources: [failing('first'), failing('second')] })
    expect((await turn.deliver('ok')).notes).toEqual([])
    expect(inbox.pending().map((n) => n.text)).toEqual(['first', 'second'])
    await turn.end('completed')
    await ws.close()
  })

  it('requeues what it delivered when the run cannot be stored', async () => {
    const ws = await open()
    const inbox = new Inbox()
    const turn = await ws.turn(null, { inbox })
    inbox.put('a correction')
    await turn.deliver('ok')
    await expect(turn.end('completed', { body: { messages: [] } })).rejects.toThrow(
      'storing a run needs its id',
    )
    expect(turn.open).toBe(false)
    expect(inbox.delivered()).toEqual([])
    expect(inbox.pending().map((n) => n.text)).toEqual(['a correction'])
    const next = await ws.turn('r2', { inbox, harness: 'h' })
    expect((await next.deliver('ok')).notes.map((n) => n.text)).toEqual(['a correction'])
    await next.end('completed', { body: { messages: [] } })
    expect([inbox.pending(), inbox.delivered()]).toEqual([[], []])
    await ws.close()
  })

  it('leaves the result as it was when the notes cannot be rendered', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const ws = await open()
    const inbox = new Inbox({
      frame: () => {
        throw new Error('bad frame')
      },
    })
    const turn = await ws.turn('r', { inbox })
    inbox.put('a')
    expect(await turn.deliver('ok')).toEqual({ text: 'ok', notes: [] })
    expect(inbox.pending().map((n) => n.text)).toEqual(['a'])
    await turn.end('completed')
    await ws.close()
  })

  it('awaits onDelivered, and a throwing one costs the delivery nothing', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const ws = await open()
    const order: string[] = []
    const inbox = new Inbox({
      onDelivered: async () => {
        await new Promise((r) => setTimeout(r, 5))
        order.push('heard')
        throw new Error('recorder down')
      },
    })
    const turn = await ws.turn('r', { inbox })
    inbox.put('a')
    const { notes } = await turn.deliver('ok')
    order.push('delivered')
    expect(order).toEqual(['heard', 'delivered'])
    expect(notes).toHaveLength(1)
    await turn.end('completed')
    await ws.close()
  })

  it('opens a woken turn with what is waiting, or with nothing', async () => {
    const ws = await open()
    const inbox = new Inbox()
    const quiet = await ws.turn('r1', { inbox })
    expect(await quiet.opening()).toBeNull()
    await quiet.end('completed')
    inbox.put('and b')
    const woken = await ws.turn('r2', { inbox })
    const opening = await woken.opening()
    expect(splitNotes(opening ?? '')).toEqual(['', opening])
    expect(inbox.delivered().map((n) => n.text)).toEqual(['and b'])
    await woken.end('completed')
    await ws.close()
  })

  it('delivers nothing on a turn without an inbox', async () => {
    const ws = await open()
    const turn = await ws.turn('r')
    expect(turn.collect()).toEqual([])
    expect(await turn.deliver('ok')).toEqual({ text: 'ok', notes: [] })
    expect(await turn.opening()).toBeNull()
    await turn.end('completed')
    await ws.close()
  })
})

describe('listening', () => {
  it('a listener hears deliveries after onDelivered, until it lets go', async () => {
    const ws = await open()
    const heard: string[] = []
    const inbox = new Inbox({ onDelivered: (notes) => heard.push(`own ${notes[0]?.text}`) })
    const stop = inbox.listen(async (notes) => {
      await new Promise((r) => setTimeout(r, 1))
      heard.push(`listener ${notes[0]?.text}`)
    })
    const turn = await ws.turn('r', { inbox })
    inbox.put('a')
    await turn.deliver('ok')
    stop()
    inbox.put('b')
    await turn.deliver('ok')
    expect(heard).toEqual(['own a', 'listener a', 'own b'])
    await turn.end('completed')
    await ws.close()
  })

  it('a listener that throws costs the delivery and the others nothing', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const inbox = new Inbox()
    const heard: number[] = []
    inbox.listen(() => {
      throw new Error('down')
    })
    const same = (notes: readonly Note[]) => heard.push(notes.length)
    const first = inbox.listen(same)
    inbox.listen(same)
    first()
    await inbox.announce([inbox.put('a')])
    expect(heard).toEqual([1])
    await inbox.announce([])
    expect(heard).toEqual([1])
  })
})

describe('named notes and their states', () => {
  it('a put of an id already here returns that note, in whatever state', () => {
    const inbox = new Inbox()
    const note = inbox.put('first', { id: 'ask:1' })
    expect(inbox.put('again', { id: 'ask:1' })).toBe(note)
    expect(inbox.pending()).toEqual([note])
    inbox.drain()
    inbox.settle()
    expect(inbox.put('again', { id: 'ask:1' })).toBe(note)
    expect(inbox.pending()).toEqual([])
  })

  it('state follows a note from pending to settled, and a withdrawn one', () => {
    const inbox = new Inbox()
    const a = inbox.put('a')
    const b = inbox.put('b')
    expect(inbox.state(a.id)).toBe('pending')
    expect(inbox.withdraw(b.id)).toBe(true)
    expect(inbox.state(b.id)).toBe('withdrawn')
    inbox.drain()
    expect(inbox.state(a.id)).toBe('delivered')
    inbox.settle()
    expect(inbox.state(a.id)).toBe('settled')
    expect(inbox.state('never')).toBeNull()
  })

  it('retire ends notes in any state and says where each was', () => {
    const inbox = new Inbox()
    const read = inbox.put('read')
    inbox.drain()
    const unread = inbox.put('unread')
    const done = inbox.put('done')
    inbox.withdraw(done.id)
    const before = inbox.retire([read.id, unread.id, done.id, 'never'])
    expect([...before]).toEqual([
      [read.id, 'delivered'],
      [unread.id, 'pending'],
      [done.id, 'withdrawn'],
    ])
    expect(inbox.state(read.id)).toBe('settled')
    expect(inbox.state(unread.id)).toBe('withdrawn')
    expect(inbox.pending()).toEqual([])
    expect(inbox.delivered()).toEqual([])
  })

  it('a done note is forgotten after doneTtl, and its id can be put again', () => {
    let now = 0
    const inbox = new Inbox({ doneTtl: 100, now: () => now })
    const note = inbox.put('once', { id: 'x' })
    inbox.withdraw(note.id)
    now = 99
    expect(inbox.state('x')).toBe('withdrawn')
    now = 100
    expect(inbox.state('x')).toBeNull()
    expect(inbox.put('twice', { id: 'x' }).text).toBe('twice')
  })

  it('notes ending later forget the done ones past doneTtl', () => {
    let now = 0
    const inbox = new Inbox({ doneTtl: 100, now: () => now })
    const old = inbox.put('old')
    inbox.drain()
    inbox.settle()
    now = 150
    inbox.put('new')
    inbox.drain()
    inbox.settle()
    // forgotten as the new one ended, with no lookup in between
    now = 0
    expect(inbox.state(old.id)).toBeNull()
  })

  it('a minted id skips one a caller named', () => {
    const inbox = new Inbox()
    inbox.put('named', { id: 'n1' })
    const minted = inbox.put('minted')
    expect(minted.id).not.toBe('n1')
    expect(inbox.retire(['n1']).size).toBe(1)
    expect(inbox.pending()).toEqual([minted])
  })

  it('deliverNow refuses an id already here', () => {
    const inbox = new Inbox()
    inbox.put('a', { id: 'x' })
    expect(() => inbox.deliverNow('b', { id: 'x' })).toThrow(/already here/)
  })
})
