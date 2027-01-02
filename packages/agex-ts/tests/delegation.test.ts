/**
 * Delegation: a session asks through its `sessions` tool, and each
 * delegate is an agex session of the asking agent on a fork of its
 * world (`Runner`). After agex's test_delegation.py: the harness corpus
 * checks the contract (tier 5); these check what agex decides.
 */

import { Memory } from '@agex-ts/kvgit/backends/memory'
import { type Sessions, Store, type Workspace } from '@agex-ts/world'
import type { ModelStep } from '@agex-ts/world/conformance'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Agent, Runner, ScriptedProvider, type Session, messageText } from '../src/index'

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
const calls = (name: string, args: Record<string, unknown>) =>
  step({ tool_calls: [{ name, args }] })
const ask = (name: string, task: string, more: Record<string, unknown> = {}) =>
  calls('sessions', { action: 'ask', name, task, ...more })
const writes = (path: string, content: string) => calls('file_write', { path, content })
const shell = (command: string) => calls('terminal', { command })

type Scripted = ModelStep | (() => Promise<ModelStep>)

/** One scripted model for every session: a request goes to the script
 *  whose key opens the session's first message, so a parent and its
 *  delegates each follow their own. A step may be a function, for one
 *  the test holds. */
function routed(scripts: Record<string, Scripted[]>) {
  const queues = Object.fromEntries(Object.entries(scripts).map(([k, v]) => [k, [...v]]))
  const asked: string[] = []
  const provider = new ScriptedProvider((sent) => {
    for (const [, text] of sent) {
      const key = Object.keys(queues).find((k) => text.startsWith(k))
      if (key === undefined) continue
      asked.push(key)
      const next = queues[key]?.shift()
      if (next === undefined) throw new Error(`${key}'s script ran out`)
      return typeof next === 'function' ? next() : next
    }
    throw new Error(`no script for a session opening ${JSON.stringify(sent[1]?.[1].slice(0, 60))}`)
  })
  return { agent: new Agent({ model: provider }), asked }
}

/** A step held until `release`. */
function held(then: ModelStep) {
  let release: () => void = () => {}
  let reached: () => void = () => {}
  const started = new Promise<void>((resolve) => {
    reached = resolve
  })
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const step = async () => {
    reached()
    await gate
    return then
  }
  return { step, started, release: () => release() }
}

let store: Store
let ws: Workspace
const open: Session[] = []

beforeEach(async () => {
  store = await Store.open(new Memory())
  ws = await store.open('lead')
})

afterEach(async () => {
  for (const session of open.splice(0)) await session.close()
  await ws.close()
})

function delegating(agent: Agent, on: Workspace = ws): Session {
  const session = agent.session(on, { sessions: true })
  open.push(session)
  return session
}

/** The session's helper, which a session made with `sessions: true`
 *  always has. */
function helperOf(session: Session): Sessions {
  const helper = session.sessions
  if (helper === null) throw new Error('the session has no helper')
  return helper
}

/** Until every delegate `session` asked has ended, and the session has
 *  been told of it in its inbox. */
async function landed(session: Session): Promise<void> {
  const helper = helperOf(session)
  const deadline = Date.now() + 10_000
  const done = async () =>
    (await helper.calls.calls()).every(
      (c) => c.child === null || (c.state !== 'running' && c.noted),
    )
  while (!(await done())) {
    if (Date.now() > deadline) throw new Error('timed out')
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

/** Until `check` holds, or ten seconds pass. */
async function until(check: () => Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 10_000
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error('timed out')
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

describe('delegation', () => {
  it('a delegate has no access to the parent’s direct run_ts hosts', async () => {
    const lead = await store.open('owner', {
      profile: {
        code: {
          worker: {
            target: 'node',
            url: new URL('../../world/dist/worker.node.js', import.meta.url),
          },
        },
      },
    })
    const probe = calls('run_ts', {
      code: "return typeof sensor === 'undefined' ? 'unavailable' : await sensor.read()",
    })
    const { agent } = routed({
      LEAD: [probe, ask('scout', 'SCOUT check', { wait: true }), says('done')],
      SCOUT: [probe, says('checked')],
    })
    const chat = agent.session(lead, {
      sessions: true,
      toolOptions: { calls: 'fork', runTsHosts: { sensor: { read: () => 'available to owner' } } },
    })
    try {
      const outcome = await chat.say('LEAD')
      expect(outcome.status).toBe('completed')
      expect(outcome.events.find((e) => e.kind === 'ToolEnded')).toMatchObject({
        result: expect.stringContaining('available to owner'),
      })
      const child = await store.open('owner.scout')
      try {
        const [run] = await agent.session(child).runs()
        expect(run?.messages.find((m) => m.role === 'tool')?.parts[0]).toMatchObject({
          content: expect.stringContaining('unavailable'),
          isError: false,
        })
      } finally {
        await child.close()
      }
    } finally {
      await chat.close()
      await lead.close()
    }
  })

  it('offers ws-sessions recursively with sessions: true', async () => {
    const { agent } = routed({
      LEAD: [shell('ws-sessions ask --wait --name scout SCOUT'), says('done')],
      SCOUT: [shell('ws-sessions ask --wait --name check CHECK'), says('checked')],
      CHECK: [says('found it')],
    })
    const chat = agent.session(ws, {
      sessions: true,
      toolOptions: { sessionsInterface: 'terminal' },
    })
    open.push(chat)
    expect((await chat.say('LEAD')).status).toBe('completed')
    expect((await helperOf(chat).result('scout')).text).toBe('checked')
    expect(await store.sessions()).toContain('lead.scout.check')
  })

  it("a delegate isn't granted its parent's peers", async () => {
    const { agent } = routed({
      LEAD: [
        shell('ws-sessions directory && ws-sessions send peer "from the lead"'),
        shell('ws-sessions ask --wait --name scout SCOUT'),
        says('done'),
      ],
      SCOUT: [
        shell('ws-sessions directory'),
        shell('ws-sessions send peer "from the scout"'),
        says('tried'),
      ],
    })
    await (await store.open('peer')).close()
    const chat = agent.session(ws, {
      sessions: true,
      toolOptions: {
        sessionsInterface: 'terminal',
        sessionDirectory: () => [{ session: 'peer' }],
        sendTo: ['peer'],
      },
    })
    open.push(chat)
    expect((await chat.say('LEAD')).status).toBe('completed')
    expect((await helperOf(chat).result('scout')).text).toBe('tried')
    const notes = await store.inbox('peer').pending()
    expect(notes.map((note) => note.text)).toEqual(['from the lead'])
  })

  it('a delegate does the work, and its answer comes back', async () => {
    const { agent } = routed({
      LEAD: [ask('scout', 'SCOUT write s.txt', { wait: true }), says('the scout wrote it')],
      SCOUT: [writes('/workspace/s.txt', 'S'), says('wrote s.txt')],
    })
    const chat = delegating(agent)
    const outcome = await chat.say('LEAD get it written')
    expect([outcome.status, outcome.text]).toEqual(['completed', 'the scout wrote it'])
    const [job] = await helperOf(chat).list()
    expect([job?.name, job?.status]).toEqual(['lead.scout', 'answered'])
    const answer = await helperOf(chat).result('lead.scout')
    expect(answer?.text).toBe('wrote s.txt')
    expect(answer?.changed.seed).toEqual(['/workspace/s.txt'])
    // the caller's world is its own: the work is on the delegate's branch
    expect(await ws.files.exists('/workspace/s.txt')).toBe(false)
    const scout = await store.open('lead.scout')
    expect(await scout.files.readText('/workspace/s.txt')).toBe('S')
    await scout.close()
    // the answer was the result the lead's model read
    const [run] = await chat.runs()
    const result = run?.messages[2]?.parts[0]
    expect(result?.kind === 'tool_result' && result.content).toMatch(/^wrote s\.txt\n/)
  })

  it('a delegate hears from its own delegate before it answers', async () => {
    // the scout asks a sub-delegate and ends its turn to wait; the sub's
    // answer wakes it, and the reply it gives then is its answer
    const { agent } = routed({
      LEAD: [ask('scout', 'SCOUT find it', { wait: true }), says('done')],
      SCOUT: [ask('sub', 'SUB look in the attic'), says('waiting on sub'), says('sub found it')],
      SUB: [says('it is in the attic')],
    })
    const chat = delegating(agent)
    await chat.say('LEAD find it')
    expect((await helperOf(chat).result('lead.scout')).text).toBe('sub found it')
    expect(await store.exists('lead.scout.sub')).toBe(true)
  })

  it('a delegate whose turn fails answers failed, saying how', async () => {
    const { agent } = routed({
      LEAD: [ask('scout', 'SCOUT try', { wait: true }), says('it failed')],
      SCOUT: [step({ fail: 'error' })],
    })
    const chat = delegating(agent)
    await chat.say('LEAD try it')
    const answer = await helperOf(chat).result('lead.scout')
    expect(answer?.status).toBe('failed')
    expect(answer?.text).toMatch(/ended failed/)
  })

  it('an answer that lands between turns opens a woken turn', async () => {
    const { agent } = routed({
      LEAD: [ask('scout', 'SCOUT note it'), says('asked'), says('the scout noted it')],
      SCOUT: [says('noted')],
    })
    const chat = delegating(agent)
    await chat.say('LEAD have it noted')
    await landed(chat)
    const outcome = await chat.wake()
    expect(outcome.text).toBe('the scout noted it')
    const opening = messageText((await chat.runs()).at(-1)?.messages[0] as never)
    expect(opening).toMatch(/noted/)
    expect(opening).toMatch(/scout/)
    // delivered once: nothing is left waiting
    expect(await chat.inbox.pending()).toEqual([])
  })

  it('a delegate holds its parent’s profile', async () => {
    const own = await store.open('host', { profile: { variables: { WHO: 'the lead' } } })
    const { agent } = routed({
      LEAD: [ask('scout', 'SCOUT who', { wait: true }), says('done')],
      SCOUT: [shell('echo $WHO'), says('said who')],
    })
    expect(new Runner(agent, own).settings.profile.variables).toEqual({ WHO: 'the lead' })
    const chat = delegating(agent, own)
    await chat.say('LEAD ask who')
    const scout = await store.open('host.scout')
    const [run] = await agent.session(scout).runs()
    const result = run?.messages[2]?.parts[0]
    expect(result?.kind === 'tool_result' && result.content).toMatch(/the lead/)
    await scout.close()
    await chat.close()
    await own.close()
  })

  it('cancelling a delegate stops its turn', async () => {
    const hold = held(says('unreachable'))
    const { agent } = routed({
      LEAD: [ask('scout', 'SCOUT take your time'), says('asked')],
      SCOUT: [hold.step],
    })
    const chat = delegating(agent)
    await chat.say('LEAD start it')
    await hold.started
    expect((await helperOf(chat).cancel('lead.scout')).status).toBe('killed')
    await chat.close() // waits for the scout's run to wind down
    const scout = await store.open('lead.scout')
    const [run] = await agent.session(scout).runs()
    expect(run?.status).toBe('cancelled')
    await scout.close()
  })
})

describe('asking a delegate still working', () => {
  it('reaches it with its next tool result, and its answer covers it', async () => {
    const work = held(writes('/workspace/s.txt', 'S'))
    const { agent } = routed({
      LEAD: [ask('scout', 'SCOUT write s.txt'), says('asked')],
      SCOUT: [work.step, says('wrote s.txt, with the footnote')],
    })
    const chat = delegating(agent)
    await chat.say('LEAD get it written')
    await work.started
    await helperOf(chat).ask('add a footnote', { resume: 'scout' })
    work.release()
    await landed(chat)
    const answer = await helperOf(chat).result('lead.scout')
    expect(answer?.text).toBe('wrote s.txt, with the footnote')
    expect(answer?.provenance.asks).toEqual([{ task: 'add a footnote', state: 'read' }])
    // the scout read it after the result of its file write, in a
    // message of its own
    const scout = await store.open('lead.scout')
    const runs = await agent.session(scout).runs()
    const after = runs[0]?.messages[3]
    expect(after?.role).toBe('user')
    expect(after?.parts[0]?.kind === 'text' && after.parts[0].text).toContain('add a footnote')
    await scout.close()
  })

  it('a resume through the sessions tool goes into the running delegate', async () => {
    const work = held(writes('/workspace/s.txt', 'S'))
    const { agent } = routed({
      LEAD: [
        ask('scout', 'SCOUT write s.txt'),
        says('asked'),
        calls('sessions', { action: 'resume', name: 'scout', task: 'add a footnote' }),
        says('sent'),
      ],
      SCOUT: [work.step, says('wrote s.txt, with the footnote')],
    })
    const chat = delegating(agent)
    await chat.say('LEAD get it written')
    await work.started
    await chat.say('LEAD and a footnote')
    const [run] = (await chat.runs()).slice(-1)
    const result = run?.messages[2]?.parts[0]
    expect(result?.kind === 'tool_result' && result.content).toMatch(/^sent to lead\.scout/)
    work.release()
    await landed(chat)
    expect((await helperOf(chat).result('lead.scout')).provenance.asks).toEqual([
      { task: 'add a footnote', state: 'read' },
    ])
  })
})

describe('a cancel', () => {
  it('stops the delegate the turn asked, and tells the parent in a note', async () => {
    const hold = held(says('found it'))
    const { agent } = routed({
      LEAD: [ask('scout', 'SCOUT take your time', { wait: true }), says('unreachable')],
      SCOUT: [hold.step],
    })
    const chat = delegating(agent)
    const running = chat.say('LEAD start it')
    await hold.started
    chat.cancel('stopped by the person')
    const outcome = await running
    expect([outcome.status, outcome.message]).toEqual(['cancelled', 'stopped by the person'])
    // the scout's model call is held: once it returns, its run sees the stop
    hold.release()
    await landed(chat)
    expect((await helperOf(chat).list())[0]?.status).toBe('killed')
    const [note, ...rest] = await chat.inbox.pending()
    expect(rest).toEqual([])
    expect(note?.text).toContain('stopped before it answered')
  })

  it('leaves running a delegate an earlier turn asked', async () => {
    const hold = held(says('found it'))
    const { agent } = routed({
      LEAD: [
        ask('scout', 'SCOUT take your time'),
        says('asked'),
        ask('other', 'OTHER take your time', { wait: true }),
        says('unreachable'),
      ],
      SCOUT: [hold.step],
      OTHER: [async () => new Promise<never>(() => {})],
    })
    const chat = delegating(agent)
    await chat.say('LEAD start the scout')
    await hold.started
    const running = chat.say('LEAD and the other')
    await until(async () => (await helperOf(chat).list()).length === 2)
    chat.cancel()
    expect((await running).status).toBe('cancelled')
    const jobs = new Map((await helperOf(chat).list()).map((j) => [j.name, j.status]))
    expect(jobs.get('lead.scout')).toBe('running')
    hold.release()
    await until(async () => (await helperOf(chat).list()).some((j) => j.status === 'answered'))
    expect(
      new Map((await helperOf(chat).list()).map((j) => [j.name, j.status])).get('lead.scout'),
    ).toBe('answered')
  })
})

describe('across agents', () => {
  it('new delegates run on the agent asking, and those in flight on theirs', async () => {
    const hold = held(says('one done'))
    const a = routed({
      LEAD: [ask('one', 'ONE take your time'), says('asked one')],
      ONE: [hold.step],
    })
    const lead = delegating(a.agent)
    await lead.say('LEAD start one')
    await hold.started
    // a new agent for the next turn: the workspace's helper, its job too
    const b = routed({
      LEAD: [ask('two', 'TWO quickly'), says('asked two')],
      TWO: [says('two done')],
    })
    const next = delegating(b.agent)
    expect(next.sessions).toBe(lead.sessions)
    const helper = helperOf(next)
    expect((await helper.list()).map((j) => [j.name, j.status])).toEqual([['lead.one', 'running']])
    await next.say('LEAD start two')
    hold.release()
    await landed(next)
    expect((await helper.result('lead.one')).text).toBe('one done')
    expect((await helper.result('lead.two')).text).toBe('two done')
    // each delegate's model is its asker's (the order is the runs')
    expect([a.asked.sort(), b.asked.sort()]).toEqual([
      ['LEAD', 'LEAD', 'ONE'],
      ['LEAD', 'LEAD', 'TWO'],
    ])
  })

  it('a turn after the helper closed opens another', async () => {
    const { agent } = routed({ LEAD: [says('one'), says('two')] })
    const chat = delegating(agent)
    await chat.say('LEAD one')
    const before = chat.sessions
    await chat.close()
    await chat.say('LEAD two')
    expect(chat.sessions).not.toBe(before)
    expect(chat.sessions?.closed).toBe(false)
  })
})
