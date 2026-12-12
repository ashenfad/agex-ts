/**
 * A session: an agent driving a workspace turn by turn, its conversation
 * stored in the session's branch. After agex's test_session.py and
 * test_endings.py: how a turn runs, and how each ending lands.
 */

import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { Memory } from '@agex-ts/kvgit/backends/memory'
import {
  type CallChange,
  type CallRows,
  type CallStore,
  CallTable,
  Inbox,
  MemoryCallStore,
  Store,
  type Tool,
  type TurnEvent,
  type Workspace,
} from '@agex-ts/world'
import type { ModelStep } from '@agex-ts/world/conformance'
import { beforeEach, describe, expect, it } from 'vitest'
import {
  Agent,
  CLOSING_NOTE,
  HARNESS,
  type Message,
  type Provider,
  type ProviderEvent,
  STOPPED,
  ScriptedProvider,
  type Session,
  type ToolSpec,
  aborted,
  cutOff,
  limitReached,
  messageText,
  newId,
  readRuns,
  unanswered,
} from '../src/index'

const WORKER = new URL('../../world/dist/worker.node.js', import.meta.url)

const step = (over: Partial<ModelStep>): ModelStep => ({
  kind: 'model',
  text: '',
  thinking: '',
  tool_calls: [],
  fail: '',
  input_tokens: 0,
  ...over,
})
const says = (text: string, inputTokens = 0) => step({ text, input_tokens: inputTokens })
const calls = (name: string, args: Record<string, unknown> = {}) =>
  step({ tool_calls: [{ name, args }] })
const writes = (path: string, content: string) => calls('file_write', { path, content })
const fails = (fail: 'provider' | 'error') => step({ fail })

let store: Store
let ws: Workspace

beforeEach(async () => {
  store = await Store.open(new Memory())
  ws = await store.open('s')
})

const agent = (steps: ModelStep[], opts: { maxSteps?: number; maxToolCalls?: number } = {}) =>
  new Agent({ model: new ScriptedProvider(steps), ...opts })

const kinds = (events: readonly TurnEvent[]) =>
  events.filter((e) => e.kind !== 'Usage').map((e) => e.kind)

const ended = (events: readonly TurnEvent[]) =>
  events.filter((e): e is Extract<TurnEvent, { kind: 'ToolEnded' }> => e.kind === 'ToolEnded')

/** A model that waits to be released, or stopped, before it says
 *  anything. */
class Slow implements Provider {
  readonly name = 'slow'
  started: () => void = () => {}
  readonly whenStarted = new Promise<void>((resolve) => {
    this.started = resolve
  })
  release: () => void = () => {}

  async *stream(
    _messages: readonly Message[],
    _tools: unknown,
    _settings: unknown,
    opts: { signal?: AbortSignal } = {},
  ): AsyncIterable<ProviderEvent> {
    this.started()
    await new Promise<void>((resolve, reject) => {
      this.release = resolve
      opts.signal?.addEventListener('abort', () => reject(aborted(opts.signal as AbortSignal)), {
        once: true,
      })
    })
    yield { kind: 'TextDelta', text: 'slowly' }
    yield {
      kind: 'Reply',
      message: { id: newId(), role: 'assistant', parts: [{ kind: 'text', text: 'slowly' }] },
    }
  }

  transient(): boolean {
    return false
  }
}

/** A shared call store that holds the change claiming call `id`'s
 *  landing until `release`: from `claimed` on, the call is landing and
 *  has not landed, so a kill comes too late and its change is still to
 *  come. */
class HeldLanding implements CallStore {
  readonly shared = true
  readonly claimed: Promise<void>
  release: () => void = () => {}
  readonly #rows = new MemoryCallStore()
  readonly #id: string
  readonly #gate: Promise<void>
  #claim: () => void = () => {}

  constructor(id: string) {
    this.#id = id
    this.claimed = new Promise((resolve) => {
      this.#claim = resolve
    })
    this.#gate = new Promise((resolve) => {
      this.release = resolve
    })
  }

  rows(): Promise<CallRows> {
    return this.#rows.rows()
  }

  outputs(ids: Iterable<string>): Promise<Map<string, string>> {
    return this.#rows.outputs(ids)
  }

  async change<R>(decide: CallChange<R>): Promise<R> {
    let claims = false
    const result = await this.#rows.change(async (rows, read) => {
      const before = rows.calls.get(this.#id)?.landing === true
      const decision = await decide(rows, read)
      claims = !before && rows.calls.get(this.#id)?.landing === true
      return decision
    })
    if (claims) {
      this.#claim()
      await this.#gate
    }
    return result
  }
}

describe('a turn', () => {
  it('replies and lands one commit, stamped with how it ended', async () => {
    const head = ws.head
    const outcome = await agent([says('hello')])
      .session(ws)
      .say('say hello')
    expect([outcome.status, outcome.text]).toEqual(['completed', 'hello'])
    expect(outcome.head).toBe(ws.head)
    expect(outcome.head).not.toBe(head)
    expect(kinds(outcome.events)).toEqual(['RunStarted', 'TextDelta', 'RunEnded'])
    expect((await ws.log({ limit: 1 }))[0]?.info).toEqual({
      tool: 'turn',
      runs: { [outcome.runId]: 'completed' },
    })
    const index = await ws.conversation.index()
    expect([index?.harness, index?.runs]).toEqual([HARNESS, [outcome.runId]])
  })

  it('runs tools against the workspace, and the run keeps them', async () => {
    const session = agent([writes('/workspace/a.txt', 'A'), says('wrote it')]).session(ws)
    const outcome = await session.say('write a')
    expect(await ws.files.readText('/workspace/a.txt')).toBe('A')
    expect(kinds(outcome.events)).toEqual([
      'RunStarted',
      'ToolStarted',
      'ToolEnded',
      'TextDelta',
      'RunEnded',
    ])
    const started = outcome.events.find((e) => e.kind === 'ToolStarted')
    expect(started).toMatchObject({
      callId: 'call_1',
      args: { path: '/workspace/a.txt', content: 'A' },
    })
    expect(ended(outcome.events)[0]).toMatchObject({ callId: 'call_1', isError: false })
    expect((await ws.log({ limit: 2 })).map((c) => c.info?.tool).reverse()).toEqual([
      'file_write',
      'turn',
    ])
    const [run] = await session.runs()
    expect(run?.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'assistant'])
    expect(run?.status).toBe('completed')
    expect(run?.startedAt).toBeGreaterThan(0)
    const result = run?.messages[2]?.parts[0]
    expect(result?.kind === 'tool_result' && result.callId).toBe('call_1')
  })

  it('carries the conversation from turn to turn, primer first', async () => {
    const provider = new ScriptedProvider([says('one'), says('two')])
    const session = new Agent({ model: provider, primer: 'You are terse.' }).session(ws)
    await session.say('first')
    await session.say('second')
    const sent = provider.seen[1] as readonly Message[]
    expect(sent.map((m) => m.role)).toEqual(['system', 'user', 'assistant', 'user'])
    const system = messageText(sent[0] as Message)
    expect(system.startsWith('You are terse.')).toBe(true)
    expect(system).toContain('persistent workspace')
    expect(sent.slice(1).map(messageText)).toEqual(['first', 'one', 'second'])
    expect((await session.runs()).map((r) => messageText(r.messages[0] as Message))).toEqual([
      'first',
      'second',
    ])
  })

  it('reads the runs from the workspace, without an agent', async () => {
    expect(await readRuns(ws)).toEqual([])
    const session = agent([says('one'), says('two')]).session(ws)
    await session.say('first')
    await session.say('second')
    const reopened = await store.open('s')
    const runs = await readRuns(reopened)
    expect(runs.map((r) => messageText(r.messages[0] as Message))).toEqual(['first', 'second'])
    expect(runs).toEqual(await session.runs())
  })

  it('a new session continues the stored conversation', async () => {
    await agent([says('noted')])
      .session(ws)
      .say('remember 42')
    const provider = new ScriptedProvider([says('42')])
    await new Agent({ model: provider }).session(ws).say('what was it?')
    expect((provider.seen[0] as readonly Message[]).slice(1).map(messageText)).toEqual([
      'remember 42',
      'noted',
      'what was it?',
    ])
  })

  it('streams events as they happen, and leaves the outcome', async () => {
    const session = agent([says('streamed', 42)]).session(ws)
    const events: TurnEvent[] = []
    for await (const event of session.stream('go')) events.push(event)
    expect(events[0]?.kind).toBe('RunStarted')
    expect(events.at(-1)?.kind).toBe('RunEnded')
    expect(events.some((e) => e.kind === 'Usage' && e.inputTokens === 42)).toBe(true)
    expect(session.last?.text).toBe('streamed')
  })

  it("delivers a note queued mid-turn with the next tool result, in a message of its own after the round's results", async () => {
    const session = agent([writes('/workspace/a.txt', 'A'), says('ok')]).session(ws)
    const note = await session.inbox.put('also mention the date')
    const outcome = await session.say('write a')
    expect(kinds(outcome.events)).toEqual([
      'RunStarted',
      'ToolStarted',
      'Delivered',
      'ToolEnded',
      'TextDelta',
      'RunEnded',
    ])
    const delivered = outcome.events.find((e) => e.kind === 'Delivered')
    expect(delivered?.kind === 'Delivered' && delivered.notes.map((n) => n.id)).toEqual([note.id])
    expect(ended(outcome.events)[0]?.result).not.toContain('also mention the date')
    const messages = (await session.runs())[0]?.messages ?? []
    const result = messages[2]?.parts[0]
    expect(result?.kind === 'tool_result' && result.content).not.toContain('also mention the date')
    expect(messages[3]?.role).toBe('user')
    expect(messageText(messages[3] as Message)).toBe(
      session.inbox.render([note], { marked: false }),
    )
    expect([await session.inbox.pending(), await session.inbox.delivered()]).toEqual([[], []])
  })

  it('reads a failed tool call back to the model', async () => {
    const session = agent([
      calls('no_such_tool'),
      calls('file_write', { path: '/workspace/a.txt' }),
      says('I see'),
    ]).session(ws)
    const outcome = await session.say('go')
    expect(outcome.status).toBe('completed')
    const results = ended(outcome.events)
    expect(results.map((e) => e.isError)).toEqual([true, true])
    expect(results[0]?.result).toContain("no tool named 'no_such_tool'")
  })

  it('refuses a conversation another harness wrote', async () => {
    const turn = await ws.turn('r1', { harness: 'other' })
    await turn.end('completed', { body: { said: 'hi' } })
    await expect(
      agent([says('x')])
        .session(ws)
        .say('go'),
    ).rejects.toThrow(/'other' wrote/)
  })
})

describe('limits', () => {
  it('stops a run that never stops calling tools, with a closing note', async () => {
    const session = agent(Array(5).fill(calls('terminal', { command: 'true' })), {
      maxSteps: 3,
    }).session(ws)
    const outcome = await session.say('go')
    expect(outcome.status).toBe('failed')
    expect(outcome.message).toContain('3 calls')
    const [run] = await session.runs()
    expect(messageText(run?.messages.at(-1) as Message).startsWith(CLOSING_NOTE)).toBe(true)
    expect(run?.messages.at(-2)?.role).toBe('tool')
  })

  it('a resumed run counts the model calls it made before it stopped', async () => {
    const command = calls('terminal', { command: 'true' })
    const session = agent([command, command, fails('provider'), command, command, command], {
      maxSteps: 3,
    }).session(ws)
    expect((await session.say('go')).status).toBe('interrupted')
    // two replies made: one call is left of the run's three
    const outcome = await session.resume()
    expect(outcome.status).toBe('failed')
    expect(outcome.message).toContain('3 calls')
    expect(ended(outcome.events)).toHaveLength(1)
  })

  const REFUSED = `not run: ${limitReached(3)}`
  const command = (n: number) => ({ name: 'terminal', args: { command: `echo ${n}` } })
  const told = async (session: Session) =>
    ((await session.runs()).at(-1)?.messages ?? [])
      .map((m, i) => [m, i] as const)
      .filter(([m]) => m.role === 'user' && messageText(m).startsWith('[this turn has made'))
      .map(([, i]) => i)

  it('runs no tool call past the cap, however many a reply makes', async () => {
    const session = agent(
      [
        step({ tool_calls: [command(1), command(2)] }),
        step({ tool_calls: [command(3), command(4)] }),
        says('ran three'),
      ],
      { maxToolCalls: 3 },
    ).session(ws)
    const outcome = await session.say('go')
    expect([outcome.status, outcome.text]).toEqual(['completed', 'ran three'])
    expect(ended(outcome.events).map((e) => e.result === REFUSED)).toEqual([
      false,
      false,
      false,
      true,
    ])
    expect(await told(session)).toEqual([5])
  })

  it('fails a run whose model calls tools after it was told to stop', async () => {
    const session = agent(
      [calls('terminal', { command: 'echo 1' }), calls('terminal', { command: 'echo 2' })],
      { maxToolCalls: 1 },
    ).session(ws)
    const outcome = await session.say('go')
    expect(outcome.status).toBe('failed')
    expect(outcome.message).toBe('the model kept calling tools past its 1 tool calls')
    expect(ended(outcome.events)[1]?.result).toBe(`not run: ${limitReached(1)}`)
  })

  it('a cap of zero tells the model before it ends the run', async () => {
    const session = agent([calls('terminal', { command: 'echo 1' }), says('no tools, then')], {
      maxToolCalls: 0,
    }).session(ws)
    const outcome = await session.say('go')
    expect([outcome.status, outcome.text]).toEqual(['completed', 'no tools, then'])
    expect(await told(session)).toEqual([3])
  })

  it('a resumed run counts the calls it made before it stopped', async () => {
    const session = agent(
      [
        step({ tool_calls: [command(1), command(2)] }),
        fails('provider'),
        step({ tool_calls: [command(3), command(4)] }),
        says('ran three'),
      ],
      { maxToolCalls: 3 },
    ).session(ws)
    expect((await session.say('go')).status).toBe('interrupted')
    const outcome = await session.resume()
    expect(outcome.status).toBe('completed')
    expect(ended(outcome.events).map((e) => e.result === REFUSED)).toEqual([false, true])
  })
})

describe('watching a turn', () => {
  it('leaving the stream early stops watching, and the turn goes on', async () => {
    const session = agent([writes('/workspace/a.txt', 'A'), says('done')]).session(ws)
    const stream = session.stream('write a')
    for await (const event of stream) {
      expect(event.kind).toBe('RunStarted')
      break
    }
    const outcome = await stream.wait()
    expect([outcome.status, outcome.text]).toEqual(['completed', 'done'])
    expect(await ws.files.readText('/workspace/a.txt')).toBe('A')
    expect(session.running).toBe(false)
    expect(ws.currentTurn).toBeNull()
  })

  it('runs one turn at a time', async () => {
    const session = agent([says('a'), says('b')]).session(ws)
    const first = session.stream('one')
    const outcome = first.wait()
    await expect(session.say('two')).rejects.toThrow(/already running/)
    expect((await outcome).text).toBe('a')
    expect((await session.say('three')).text).toBe('b')
  })
})

describe('endings', () => {
  it('counts a file write in the warning after a failed wake', async () => {
    const session = agent([writes('/workspace/a.txt', 'A'), fails('error')]).session(ws)
    await session.inbox.putSchedule('work', { origin: 'build', fire: '1', final: true })
    expect((await session.wake()).status).toBe('failed')
    expect(await ws.files.readText('/workspace/a.txt')).toBe('A')
    expect(session.inbox.render(await session.inbox.pending())).toContain(
      'failed after 1 tool call.',
    )
  })

  it('an error ends the turn failed and keeps its work', async () => {
    const session = agent([writes('/workspace/a.txt', 'A'), fails('error')]).session(ws)
    const outcome = await session.say('go')
    expect(outcome.status).toBe('failed')
    expect(outcome.message).toBe('Error: the scripted model failed')
    expect(await ws.files.readText('/workspace/a.txt')).toBe('A')
    const [run] = await session.runs()
    expect(run?.status).toBe('failed')
    expect(messageText(run?.messages.at(-1) as Message).startsWith(CLOSING_NOTE)).toBe(true)
  })

  it('a provider error interrupts, and resume continues in place', async () => {
    const session = agent([
      writes('/workspace/a.txt', 'A'),
      fails('provider'),
      says('done'),
    ]).session(ws)
    const first = await session.say('go')
    expect([first.status, first.message]).toEqual([
      'interrupted',
      'ScriptOverloaded: the script is overloaded',
    ])
    const second = await session.resume()
    expect([second.status, second.text, second.runId]).toEqual(['completed', 'done', first.runId])
    const runs = await session.runs()
    expect(runs.map((r) => r.status)).toEqual(['completed'])
    expect(runs[0]?.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'assistant'])
  })

  it('only an interrupted last turn resumes or is abandoned', async () => {
    const session = agent([says('fine')]).session(ws)
    await expect(session.resume()).rejects.toThrow(/never ran/)
    await session.say('go')
    await expect(session.resume()).rejects.toThrow(/ended completed/)
    await expect(session.abandon('giving up')).rejects.toThrow(/ended completed/)
  })

  it('an abandoned interruption ends with its note', async () => {
    const session = agent([fails('provider')]).session(ws)
    expect((await session.say('go')).status).toBe('interrupted')
    const run = await session.abandon('retries spent', { status: 'cancelled' })
    expect(run.status).toBe('cancelled')
    const [stored] = await session.runs()
    expect(stored?.status).toBe('cancelled')
    expect(messageText(stored?.messages.at(-1) as Message)).toBe(
      `${CLOSING_NOTE} retries spent. The work above this point is real and done.]`,
    )
    expect((await ws.log({ limit: 1 }))[0]?.info).toMatchObject({
      runs: { [run.runId]: 'cancelled' },
      message: 'retries spent',
    })
  })
})

describe('cancel', () => {
  it('stops a model call in flight, and the turn lands', async () => {
    const slow = new Slow()
    const session = new Agent({ model: slow }).session(ws)
    const stream = session.stream('take your time')
    const waiting = stream.wait()
    await slow.whenStarted
    expect(session.cancel()).toBe(true)
    const outcome = await waiting
    expect([outcome.status, outcome.message]).toEqual(['cancelled', STOPPED])
    expect(kinds(outcome.events)).toEqual(['RunStarted', 'RunEnded'])
    const [run] = await session.runs()
    expect(run?.status).toBe('cancelled')
    expect(messageText(run?.messages.at(-1) as Message).startsWith(CLOSING_NOTE)).toBe(true)
    expect(session.running).toBe(false)
    expect(session.cancel()).toBe(false)
  })

  it('says why in the closing note, the first reason standing', async () => {
    const slow = new Slow()
    const session = new Agent({ model: slow }).session(ws)
    const waiting = session.say('take your time')
    await slow.whenStarted
    session.cancel('stopped by the user')
    session.cancel()
    session.cancel('shutting down')
    const outcome = await waiting
    expect(outcome.message).toBe('stopped by the user')
    const [run] = await session.runs()
    expect(
      messageText(run?.messages.at(-1) as Message).startsWith(
        `${CLOSING_NOTE} stopped by the user.`,
      ),
    ).toBe(true)
  })

  it('made as the turn starts, stops it at its first check', async () => {
    const session = agent([says('never reached')]).session(ws)
    const waiting = session.say('go')
    expect(session.cancel()).toBe(true)
    const outcome = await waiting
    expect(outcome.status).toBe('cancelled')
    expect(kinds(outcome.events)).toEqual(['RunStarted', 'RunEnded'])
    const [run] = await session.runs()
    expect(run?.messages.map((m) => m.role)).toEqual(['user', 'assistant'])
  })

  it('between tool calls, answers the rest as never run', async () => {
    const two = step({
      tool_calls: [
        { name: 'file_write', args: { path: '/workspace/a.txt', content: 'A' } },
        { name: 'file_write', args: { path: '/workspace/b.txt', content: 'B' } },
      ],
    })
    let session: Session | null = null
    session = agent([two, says('after'), says('next')]).session(ws)
    const outcome = await session.say('write both', {
      onEvent: (e) => {
        if (e.kind === 'ToolEnded') session?.cancel()
      },
    })
    expect(outcome.status).toBe('cancelled')
    expect(await ws.files.readText('/workspace/a.txt')).toBe('A')
    expect(await ws.files.exists('/workspace/b.txt')).toBe(false)
    const [run] = await session.runs()
    const tool = run?.messages.find((m) => m.role === 'tool')
    expect(
      tool?.parts.map((r) =>
        r.kind === 'tool_result' ? [r.content === unanswered(STOPPED), r.isError] : null,
      ),
    ).toEqual([
      [false, false],
      [true, true],
    ])
    // the history is valid: the next turn runs on it
    expect((await session.say('next')).status).toBe('completed')
  })
})

describe('cancel, with code running', () => {
  const coder = async () => {
    if (!existsSync(fileURLToPath(WORKER))) throw new Error('build @agex-ts/world first')
    return store.open('coder', { profile: { code: { worker: { target: 'node', url: WORKER } } } })
  }
  const loop = calls('run_ts', { code: 'while (true) {}' })

  it('interrupts the call in flight, whose result says why the turn ended', async () => {
    const session = agent([loop, says('never said')]).session(await coder())
    const began = Date.now()
    const outcome = await session.say('loop', {
      onEvent: (e) => {
        if (e.kind === 'ToolStarted') setTimeout(() => session.cancel('stopped by the user'), 200)
      },
    })
    expect(outcome.status).toBe('cancelled')
    expect(Date.now() - began).toBeLessThan(10_000)
    const [toolEnded] = ended(outcome.events)
    expect(toolEnded?.result).toBe(cutOff('stopped by the user'))
    expect(kinds(outcome.events).at(-1)).toBe('RunEnded')
    const [run] = await session.runs()
    const tool = run?.messages.find((m) => m.role === 'tool')?.parts[0]
    expect(tool?.kind === 'tool_result' && tool.content).toBe(cutOff('stopped by the user'))
  })

  it('stops a call run on a fork, whose change is dropped', async () => {
    const forked = await coder()
    const session = agent([
      calls('run_ts', { code: "await fs.write('half.txt', 'x')\nwhile (true) {}" }),
      says('never said'),
    ]).session(forked, { toolOptions: { calls: 'fork' } })
    const began = Date.now()
    const outcome = await session.say('loop', {
      onEvent: (e) => {
        if (e.kind === 'ToolStarted') setTimeout(() => session.cancel('stopped by the user'), 300)
      },
    })
    expect(outcome.status).toBe('cancelled')
    expect(Date.now() - began).toBeLessThan(10_000)
    expect(ended(outcome.events)[0]?.result).toBe(cutOff('stopped by the user'))
    expect(await forked.files.exists('half.txt')).toBe(false)
    const rows = (await forked.calls?.calls()) ?? []
    expect(rows.map((r) => [r.tool, r.state])).toEqual([['run_ts', 'killed']])
    expect((await store.sessions()).filter((name) => name.includes('.call-'))).toEqual([])
  })

  it('stops a call that detached on a fork earlier in the turn, whose change is dropped', async () => {
    const forked = await coder()
    let session: Session | null = null
    const nudge: Tool = {
      name: 'nudge',
      description: 'quick',
      parameters: { type: 'object', properties: {} },
      // the person speaks while this round runs: run_ts detaches for it
      call: async () => {
        await session?.inbox.put('also check the footer')
        return { text: 'nudged', images: [], isError: false }
      },
    }
    const hold: Tool = {
      name: 'hold',
      description: 'waits until stopped',
      parameters: { type: 'object', properties: {} },
      call: (_args, opts) =>
        new Promise((resolve) => {
          const stop = () => resolve({ text: 'stopped', images: [], isError: true })
          if (opts?.signal?.aborted === true) stop()
          opts?.signal?.addEventListener('abort', stop, { once: true })
        }),
    }
    session = agent([
      step({
        tool_calls: [
          { name: 'nudge', args: {} },
          { name: 'run_ts', args: { code: "await fs.write('half.txt', 'x')\nwhile (true) {}" } },
        ],
      }),
      calls('hold'),
      says('never said'),
    ]).session(forked, { tools: [nudge, hold], toolOptions: { calls: 'fork', detach: 50 } })
    const outcome = await session.say('go', {
      onEvent: (e) => {
        if (e.kind === 'ToolStarted' && e.name === 'hold') {
          setTimeout(() => session?.cancel('stopped by the user'), 100)
        }
      },
    })
    expect(outcome.status).toBe('cancelled')
    const standIn = ended(outcome.events).find((e) => e.name === 'run_ts')
    expect(standIn?.result).toMatch(/^\[call t1 \(run_ts: .*\) is still running after /)
    // ended by the time the turn's outcome is in
    const call = await (forked.calls as CallTable).get('t1')
    expect([call.tool, call.state, call.detached]).toEqual(['run_ts', 'killed', true])
    expect(await forked.files.exists('half.txt')).toBe(false)
    await session.close()
    expect((await store.sessions()).filter((name) => name.includes('.call-'))).toEqual([])
  })

  it.each([
    ['while it runs a call', true],
    ['between calls', false],
  ])(
    'stopped %s, waits for a detached call already landing, which lands before the turn ends',
    async (_when, cutOffInCall) => {
      const forked = await coder()
      const records = new HeldLanding('t1')
      const table = new CallTable({
        records,
        inbox: forked.inbox(),
        store,
        liveness: null,
      })
      forked.attachCalls(table)
      let session: Session | null = null
      const nudge: Tool = {
        name: 'nudge',
        description: 'quick',
        parameters: { type: 'object', properties: {} },
        // the person speaks while this round runs: run_ts detaches for it
        call: async () => {
          await session?.inbox.put('also check the footer')
          return { text: 'nudged', images: [], isError: false }
        },
      }
      const hold: Tool = {
        name: 'hold',
        description: 'waits until the detached call claims its landing',
        parameters: { type: 'object', properties: {} },
        call: async (_args, opts) => {
          await records.claimed
          if (cutOffInCall) {
            session?.cancel('stopped by the user')
            // the turn is cut off here, and waits for this call to end
            await new Promise((resolve) => {
              if (opts?.signal?.aborted === true) resolve(null)
              opts?.signal?.addEventListener('abort', resolve, { once: true })
            })
          }
          return { text: 'held', images: [], isError: false }
        },
      }
      session = agent([
        step({
          tool_calls: [
            { name: 'nudge', args: {} },
            {
              name: 'run_ts',
              args: {
                code: "await fs.write('landed.txt', 'x')\nconst t = Date.now()\nwhile (Date.now() - t < 500) {}",
              },
            },
          ],
        }),
        calls('hold'),
        says('never said'),
      ]).session(forked, { tools: [nudge, hold], toolOptions: { calls: 'fork', detach: 50 } })
      const outcome = await session.say('go', {
        onEvent: (e) => {
          if (e.kind === 'ToolEnded' && e.name === 'hold' && !cutOffInCall) {
            session?.cancel('stopped by the user')
          }
          // the landing is held well past the stop: a turn that didn't
          // wait for it would end first
          if (e.kind === 'ToolEnded' && e.name === 'hold') setTimeout(records.release, 300)
        },
      })
      expect(outcome.status).toBe('cancelled')
      const standIn = ended(outcome.events).find((e) => e.name === 'run_ts')
      expect(standIn?.result).toMatch(/^\[call t1 \(run_ts: .*\) is still running after /)
      // ended, and landed, by the time the turn's outcome is in
      const call = await table.get('t1')
      expect([call.state, call.detached, call.commit !== null]).toEqual(['done', true, true])
      expect(await forked.files.exists('landed.txt')).toBe(true)
      await session.close()
      // the landing came before the turn's end commit, not after it
      expect(forked.head).toBe(outcome.head)
      forked.attachCalls(null)
      table.close()
    },
  )

  it('stops a call that had not reached its kernel when the stop came', async () => {
    const session = agent([loop]).session(await coder())
    const began = Date.now()
    const outcome = await session.say('loop', {
      onEvent: (e) => {
        if (e.kind === 'ToolStarted') session.cancel()
      },
    })
    expect(outcome.status).toBe('cancelled')
    expect(Date.now() - began).toBeLessThan(10_000)
    expect(ended(outcome.events)[0]?.result).toBe(cutOff(STOPPED))
  })
})

describe('inbox', () => {
  it("is the embedder's, passed to each turn's session", async () => {
    const inbox = new Inbox()
    const first = agent([says('one')]).session(ws, { inbox })
    await first.say('go')
    await inbox.put('for the next agent')
    const second = agent([writes('/workspace/a.txt', 'A'), says('two')]).session(ws, { inbox })
    const outcome = await second.say('go')
    expect(outcome.events.some((e) => e.kind === 'Delivered')).toBe(true)
  })

  it("is the session's shared inbox unless one is given", async () => {
    const session = agent([writes('/workspace/a.txt', 'A'), says('ok')]).session(ws)
    expect(session.inbox).toBe(ws.inbox())
    // another tab on the store puts a note
    await store.inbox(ws.session).put('from the other tab')
    const outcome = await session.say('write a')
    const delivered = outcome.events.find((e) => e.kind === 'Delivered')
    expect(delivered?.kind === 'Delivered' && delivered.notes.map((n) => n.text)).toEqual([
      'from the other tab',
    ])
    expect(await store.inbox(ws.session).pending()).toEqual([])
  })

  it('names the images a note carries, or says they were left out', async () => {
    const png = new Uint8Array([137, 80, 78, 71])
    const blind = agent([writes('/workspace/a.txt', 'A'), says('ok')]).session(ws)
    await blind.inbox.put('see this', { images: [{ png, label: 'chart' }] })
    await blind.say('go')
    const told = (await blind.runs())[0]?.messages ?? []
    expect(messageText(told[3] as Message)).toContain(
      '[1 image (chart) came with this note, left out because this model takes no images]',
    )
  })
})

describe('what the model is told of the tools', () => {
  it('follows the world as it changes: a key granted mid-turn is named in the next request', async () => {
    let secrets: Record<string, { value: string; origins: string[] }> = {}
    const live = await store.open('live', { profile: { secrets: () => secrets } })
    const told: string[] = []
    let n = 0
    const provider = new ScriptedProvider(() => {
      n += 1
      if (n === 1) {
        // the person grants a key while the turn runs
        secrets = { LIVE: { value: 'live-secret-6666', origins: ['https://api.good.test'] } }
        return calls('terminal', { command: 'true' })
      }
      return says('done')
    })
    const stream = provider.stream.bind(provider)
    provider.stream = (messages, tools: readonly ToolSpec[], settings, opts) => {
      told.push(tools.find((t) => t.name === 'terminal')?.description ?? '')
      return stream(messages, tools, settings, opts)
    }
    await new Agent({ model: provider }).session(live).say('go')
    expect(told).toHaveLength(2)
    expect(told[0]).toContain('run-ts FILE')
    expect(told[0]).not.toContain('$LIVE')
    expect(told[1]).toContain('$LIVE')
  })
})

describe('TypeScript in the terminal', () => {
  it('runs workspace scripts on a fork and lands the output', async () => {
    const live = await store.open('scripts', {
      profile: { code: { worker: { target: 'node', url: WORKER } } },
    })
    await live.files.write('filter.ts', 'console.log(stdin.trim().toUpperCase())')
    const session = agent([
      calls('terminal', { command: 'echo hi | run-ts filter.ts > out' }),
      says('done'),
    ]).session(live, { toolOptions: { calls: 'fork' } })
    await session.say('go')
    expect(await live.files.readText('out')).toBe('HI\n')
    await session.close()
  })

  const replacement: Tool = {
    name: 'run_ts',
    description: 'custom runner',
    parameters: { type: 'object', properties: {} },
    call: async () => ({ text: 'custom', images: [], isError: false }),
  }
  it.each([{ toolOptions: { runTs: false } }, { tools: [replacement] }])(
    'respects opt-out and replacement (%#)',
    async (opts) => {
      const session = agent([
        calls('terminal', { command: 'run-ts --help || echo unavailable' }),
        says('done'),
      ]).session(ws, opts)
      expect(ended((await session.say('go')).events)[0]?.result).toContain('unavailable')
      await session.close()
    },
  )
})

describe("a session's calls", () => {
  it('are rows of a call table it attaches, under the turn’s run, taken off as it closes', async () => {
    const session = agent([calls('terminal', { command: 'echo hi' }), says('done')]).session(ws)
    const table = ws.calls
    expect(table).not.toBeNull()
    await session.say('go')
    const [run] = await session.runs()
    const rows = await (table as CallTable).calls()
    expect(rows.map((r) => [r.tool, r.summary, r.state, r.run])).toEqual([
      ['terminal', 'echo hi', 'done', run?.runId],
    ])
    await session.close()
    expect(ws.calls).toBeNull()
  })

  it('share that table with the helper it delegates through', async () => {
    const session = agent([says('done')]).session(ws, { sessions: true })
    await session.say('go')
    expect(session.sessions?.calls).toBe(ws.calls)
    await session.close()
    expect(ws.calls).toBeNull()
  })

  it('go in a table already attached, which stays as the session closes', async () => {
    const table = new CallTable({ inbox: new Inbox() })
    ws.attachCalls(table)
    const session = agent([calls('terminal', { command: 'echo hi' }), says('done')]).session(ws)
    await session.say('go')
    expect((await table.calls()).map((r) => r.tool)).toEqual(['terminal'])
    await session.close()
    expect(ws.calls).toBe(table)
  })

  it('of an embedder tool that gives a summary are rows too', async () => {
    const probe: Tool = {
      name: 'probe',
      description: 'checks a page',
      parameters: { type: 'object', properties: { target: { type: 'string' } } },
      summary: (args) => `probe ${String(args.target)}`,
      call: async () => ({ text: 'looked', images: [], isError: false }),
    }
    const session = agent([calls('probe', { target: '#go' }), says('done')]).session(ws, {
      tools: [probe],
    })
    await session.say('go')
    const rows = await (ws.calls as CallTable).calls()
    expect(rows.map((r) => [r.tool, r.summary, r.state])).toEqual([['probe', 'probe #go', 'done']])
    await session.close()
  })

  it('detach for a note of the person’s delivered earlier in the round, and tell of their end', async () => {
    let release = () => {}
    const released = new Promise<void>((resolve) => {
      release = resolve
    })
    let session: Session | null = null
    const nudge: Tool = {
      name: 'nudge',
      description: 'quick',
      parameters: { type: 'object', properties: {} },
      // the person speaks while this call runs: the note is delivered
      // with its result, before the probe starts
      call: async () => {
        await session?.inbox.put('also check the footer')
        return { text: 'nudged', images: [], isError: false }
      },
    }
    const probe: Tool = {
      name: 'probe',
      description: 'checks a page',
      parameters: { type: 'object', properties: { target: { type: 'string' } } },
      summary: (args) => `probe ${String(args.target)}`,
      detachable: true,
      call: async () => {
        await released
        return { text: 'the footer is fine', images: [], isError: false }
      },
    }
    const provider = new ScriptedProvider([
      step({
        tool_calls: [
          { name: 'nudge', args: {} },
          { name: 'probe', args: { target: '#footer' } },
        ],
      }),
      says('answered the person'),
    ])
    session = new Agent({ model: provider }).session(ws, {
      tools: [nudge, probe],
      toolOptions: { detach: 50 },
    })
    const out = await session.say('go')
    expect(out.status).toBe('completed')
    const [, second] = provider.seen
    const texts = (second ?? [])
      .flatMap((m) => m.parts.map((p) => (p.kind === 'tool_result' ? p.content : messageText(m))))
      .join('\n')
    expect(texts).toMatch(/\[call t1 \(probe: probe #footer\) is still running after /)
    expect(texts).toContain('also check the footer')
    const table = ws.calls as CallTable
    expect((await table.get('t1')).state).toBe('running')

    release()
    // the row finishes once the note telling of its end has gone in
    while ((await table.get('t1')).state === 'running') await new Promise((r) => setTimeout(r, 5))
    const call = await table.get('t1')
    expect([call.state, call.detached, call.noted]).toEqual(['done', true, true])
    const notes = await session.inbox.pending()
    expect(notes.map((n) => n.text)).toEqual([
      expect.stringMatching(
        /^Call t1 \(probe: probe #footer\) finished after .*\nthe footer is fine$/,
      ),
    ])
    await session.close()
  })
})
