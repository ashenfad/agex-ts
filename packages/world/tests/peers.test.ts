/**
 * Finding other sessions and leaving notes for them, against the output
 * nontainer recorded (`sessions-corpus/peers.json`), and what each stack
 * tests for itself: who is granted what, and when a note is read.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  NeutralTraces,
  type PeerWake,
  type Profile,
  Sessions,
  Store,
  type Tool,
  type ToolOptions,
  Toolset,
  type Turn,
  Wake,
  type Workspace,
  commandFactory,
  runFire,
  scheduleCommands,
  untilSettled,
  wsGit,
} from '../src/index'
import { newKV } from './backends'
import corpus from './sessions-corpus/peers.json'

interface Step {
  readonly kind: string
  readonly command?: string
  readonly stdout?: string
  readonly stderr?: string
  readonly exit_code?: number
  readonly session?: string
  readonly run?: string
  readonly path?: string
  readonly text?: string | null
  readonly notes?: unknown
  readonly wakes?: boolean
}

/** Cases that can't happen here → why. */
const SKIPPED: Readonly<Record<string, string>> = {
  'a-hidden-session': "a session's name can't start with a dot here",
}

let store: Store
beforeEach(async () => {
  store = await Store.open(await newKV(), { traces: { neutral: new NeutralTraces() } })
})
const opened: Workspace[] = []
afterEach(async () => {
  for (const ws of opened.splice(0)) await ws.close()
})
async function open(name: string, profile: Profile = {}): Promise<Workspace> {
  const ws = await store.open(name, { profile })
  opened.push(ws)
  return ws
}

/** A terminal call through a toolset. */
function sh(tools: Toolset, command: string) {
  const terminal = tools.tools.find((t) => t.name === 'terminal') as Tool
  return terminal.call({ command })
}

/** Ids named by first appearance, as the recorder names them. */
class Names {
  readonly #commits: string[] = []
  readonly #tokens: string[] = []
  hide(text: string): string {
    const name = (list: string[], id: string) => {
      if (!list.includes(id)) list.push(id)
      return list.indexOf(id) + 1
    }
    return text
      .replace(/(?<![0-9a-f])[0-9a-f]{40}(?![0-9a-f])/g, (id) => `<c${name(this.#commits, id)}*>`)
      .replace(/(?<![0-9a-f])[0-9a-f]{32}(?![0-9a-f])/g, (id) => `<a${name(this.#tokens, id)}>`)
  }
}

describe("the peer commands against nontainer's recorded output", () => {
  for (const script of corpus.scripts) {
    it.skipIf(script.name in SKIPPED)(script.name, async () => {
      const sessions = new Map<string, Workspace>()
      for (const name of script.sessions) {
        const ws = await open(name)
        await ws.files.write('name.txt', name)
        await ws.commit()
        sessions.set(name, ws)
      }
      const at = (name = '') => sessions.get(name) as Workspace
      const home = at(script.sessions[0])
      const { peers, send_to } = script
      const wake = script.wake as PeerWake | null
      const tools = new Toolset(home, {
        ...(peers && { sessionDirectory: () => peers }),
        ...(send_to && { sendTo: send_to }),
        ...(wake && { wakePeer: () => wake }),
      })
      // The grant lasts only while the tool runs its terminal, so the
      // result is read from the workspace call the tool makes.
      const terminal = home.terminal.bind(home)
      let shown: Awaited<ReturnType<typeof terminal>> | undefined
      home.terminal = async (...args) => {
        shown = await terminal(...args)
        return shown
      }
      const names = new Names()
      const turns = new Map<string, Turn>()
      for (const [i, step] of (script.steps as Step[]).entries()) {
        const where = `${script.name}#${i} ${step.command ?? step.kind}`
        if (step.kind === 'run') {
          await sh(tools, step.command as string)
          expect(
            {
              stdout: names.hide(shown?.stdout ?? ''),
              stderr: names.hide(shown?.stderr ?? '').trimEnd(),
              exit_code: shown?.exitCode,
            },
            where,
          ).toEqual({
            stdout: step.stdout,
            stderr: step.stderr?.trimEnd(),
            exit_code: step.exit_code,
          })
        } else if (step.kind === 'converse') {
          const turn = await at(step.session).turn(step.run as string, { harness: 'neutral' })
          await turn.end('completed', { body: { id: step.run, status: 'completed' } })
        } else if (step.kind === 'write') {
          await at(step.session).files.write(step.path as string, step.text as string)
          await at(step.session).commit()
        } else if (step.kind === 'inbox') {
          const inbox = store.inbox(step.session as string)
          const notes = (await inbox.pending()).map(({ kind, label, text, passive }) => ({
            kind,
            label,
            text,
            passive,
          }))
          expect(notes, where).toEqual(step.notes)
          expect((await new Wake().next(inbox)).kind !== 'idle', where).toBe(step.wakes)
        } else if (step.kind === 'begin') {
          const ws = at(step.session)
          const turn = await ws.turn(`begun-${i}`, { harness: 'neutral', inbox: ws.inbox() })
          turns.set(step.session as string, turn)
          expect((await turn.opening({ woken: false }))?.text ?? null, where).toBe(step.text)
        } else if (step.kind === 'tool_result') {
          const { text } = await (turns.get(step.session as string) as Turn).deliver()
          expect(text || null, where).toBe(step.text)
        } else if (step.kind === 'end') {
          const turn = turns.get(step.session as string) as Turn
          await turn.end('completed', { body: { id: turn.runId, status: 'completed' } })
        } else {
          expect(step.kind).toBe('prompted')
          const ws = at(step.session)
          const turn = await ws.turn(`prompted-${i}`, { harness: 'neutral', inbox: ws.inbox() })
          expect((await turn.opening({ woken: false }))?.text ?? null, where).toBe(step.text)
          await turn.end('completed', { body: { id: `prompted-${i}`, status: 'completed' } })
        }
      }
    })
  }
})

describe('who is granted what', () => {
  const run = async (ws: Workspace, opts: ToolOptions, command: string) =>
    (await sh(new Toolset(ws, opts), command)).text

  it('offers nothing that was not granted', async () => {
    const home = await open('home')
    await open('peer')
    const none = new Toolset(home)
    expect(none.tools.find((t) => t.name === 'terminal')?.description).not.toContain('ws-sessions')
    expect((await sh(none, 'ws-sessions directory')).isError).toBe(true)

    const lists = new Toolset(home, { sessionDirectory: () => [{ session: 'peer' }] })
    const description = lists.tools.find((t) => t.name === 'terminal')?.description
    expect(description).toContain('ws-sessions directory')
    expect(description).not.toContain('ws-sessions send')
    expect(description).not.toContain('ws-sessions ask')
  })

  it('reads both grants again at every command', async () => {
    const home = await open('home')
    await open('peer')
    let peers = [{ session: 'peer', title: 'Peer' }]
    let sendTo = ['peer']
    const opts: ToolOptions = { sessionDirectory: async () => peers, sendTo: async () => sendTo }
    expect(await run(home, opts, 'ws-sessions directory')).toContain('"Peer"')
    expect(await run(home, opts, 'ws-sessions send peer hi')).toContain('Queued')
    peers = []
    sendTo = []
    expect(await run(home, opts, 'ws-sessions directory')).toBe('(no output)')
    expect(await run(home, opts, 'ws-sessions send peer hi')).toContain('Recipient unavailable')
    expect(await store.inbox('peer').pending()).toHaveLength(1)
  })

  it('keeps both beside delegation, and in a call that runs on a scratch session', async () => {
    const home = await open('home')
    await open('peer')
    const grants = { sessionDirectory: () => [{ session: 'home' }], sendTo: ['peer'] }
    const helper = new Sessions(home, { run: async () => 'done' }, { inbox: home.inbox() })
    const delegates = new Toolset(home, {
      ...grants,
      sessions: helper,
      sessionsInterface: 'terminal',
    })
    const help = (await sh(delegates, 'ws-sessions --help')).text
    for (const verb of ['ask', 'directory', 'send']) expect(help).toContain(`ws-sessions ${verb}`)
    expect((await sh(delegates, 'ws-sessions list')).isError).toBe(false)
    // what went wrong names every command there is
    expect((await sh(delegates, 'ws-sessions bogus')).text).toContain('ws-sessions directory')
    await helper.close()

    const forked = new Toolset(home, { ...grants, calls: 'fork' })
    const listed = await sh(
      forked,
      'ws-sessions directory && ws-sessions send peer "from a fork" && ws-sessions send home x',
    )
    expect(listed.text).toMatch(/^home@[0-9a-f]{40} \[this session\]/)
    expect(listed.text).toContain('Recipient unavailable')
    const [note] = await store.inbox('peer').pending()
    expect(note?.label).toBe('session home')
  })

  it('lists only offers that are committed, readable and in view', async () => {
    const home = await open('home')
    const kit = await store.open('kit', { autocommit: false })
    opened.push(kit)
    const offers = async (session: string) => {
      const opts: ToolOptions = { sessionDirectory: () => [{ session }] }
      return JSON.parse(await run(home, opts, 'ws-sessions directory --json'))[0].offers
    }
    expect(await offers('kit')).toEqual([])
    await kit.files.write('shared/poses/ABOUT.md', 'Twelve poses')
    expect(await offers('kit')).toEqual([])
    await kit.files.write('shared/bad/ABOUT.md', new Uint8Array([0xff, 0xfe]))
    await kit.files.write('shared/folder/ABOUT.md/x.md', 'ABOUT.md is a folder')
    await kit.files.write('shared/later/notes.md', 'x')
    await kit.commit()
    const poses = { source: 'kit:shared/poses', summary: 'Twelve poses' }
    expect(await offers('kit')).toEqual([poses])

    const narrowed = await kit.fork('narrowed', { paths: ['shared/later'] })
    opened.push(narrowed)
    expect(await offers('narrowed')).toEqual([])

    await kit.files.remove('shared/poses/ABOUT.md')
    await kit.commit()
    expect(await offers('kit')).toEqual([])
    await kit.terminal('rm -r shared')
    await kit.files.write('shared', 'a file, not a folder')
    await kit.commit()
    expect(await offers('kit')).toEqual([])
  })

  it('names an offer as ws-git reads it', async () => {
    const home = await open('home', { commands: { 'ws-git': wsGit } })
    const kit = await open('kit')
    await kit.files.write('shared/poses/ABOUT.md', '# Poses\n\nTwelve poses')
    await kit.commit()
    const opts: ToolOptions = { sessionDirectory: () => [{ session: 'kit' }] }
    expect(await run(home, opts, 'ws-sessions directory')).toContain('  kit:shared/poses "Twelve')
    expect(await run(home, opts, 'ws-git show kit:shared/poses/ABOUT.md')).toContain('# Poses')
  })

  it('lets a scheduled command list but never send', async () => {
    const home = await open('home', { commands: scheduleCommands({ timezone: 'UTC' }) })
    await open('peer')
    await home.files.write(
      'cron/look.cron',
      '# home=home since=2020-01-01T00:00Z\n@hourly ws-sessions directory && ws-sessions send peer hi\n',
    )
    const due = Date.UTC(2026, 0, 2) / 1000
    const denied = await runFire(home, 'look', { now: due })
    expect(denied.exit).toBe(127)
    const fired = await runFire(home, 'look', {
      now: due + 3600,
      scheduledDirectory: () => () => [{ session: 'peer', title: 'Peer' }],
    })
    expect(fired.outputTail).toMatch(/peer@[0-9a-f]{40} "Peer"/)
    expect(fired.outputTail).toContain('usage: ws-sessions directory')
    expect(fired.outputTail).not.toContain('Queued')
    expect(fired.exit).toBe(1)
    expect(await store.inbox('peer').pending()).toEqual([])
  })

  it("keeps the embedder's own terminal commands beside them", async () => {
    const home = await open('home')
    const hello = commandFactory(() => async ({ stdout }) => {
      stdout.write('hello')
      return { exitCode: 0, stderr: '' }
    })
    const opts = { terminalCommands: { hello }, sessionDirectory: () => [{ session: 'home' }] }
    expect(await run(home, opts, 'hello && ws-sessions directory')).toMatch(/^hellohome@/)
  })

  it('lists a store tag whose name could not be given now', async () => {
    const home = await open('home', { commands: { 'ws-git': wsGit } })
    await store.repo.tags.create('@store/deadbeef', home.head)
    await store.tags.add(home, 'release')
    const out = await home.terminal('ws-git tag --store')
    expect(out.stdout).toContain('deadbeef -> ')
    expect(out.stdout).toContain('release -> ')
  })

  it('refuses a directory that repeats a session or names what is not one', async () => {
    const home = await open('home')
    const twice = { sessionDirectory: () => [{ session: 'home' }, { session: 'home' }] }
    expect(await run(home, twice, 'ws-sessions directory')).toContain('one peer per session')
    const bad = { sessionDirectory: () => [{ session: '@store/x' }] }
    expect(await run(home, bad, 'ws-sessions directory')).toContain('[exit code 1]')
    expect(() => new Toolset(home, { sendTo: 'peer' })).toThrow('list of session ids')
  })
})

describe('waking a peer', () => {
  const wakePeer = (said: (string | Error | undefined)[]) => async (session: string) => {
    // what a host reads to decide: the note is already there
    const inbox = store.inbox(session)
    const [note, ...more] = await inbox.pending()
    expect(more).toEqual([])
    expect(note).toMatchObject({ passive: false, hold: false })
    await inbox.withdraw(note?.id as string)
    const outcome = said.shift()
    if (outcome instanceof Error) throw outcome
    return outcome as PeerWake
  }

  it('asks the host once the note is queued, and says what it did', async () => {
    const home = await open('home')
    await open('peer')
    const said = ['waking', new Error('host trouble'), undefined]
    const tools = new Toolset(home, { sendTo: ['peer'], wakePeer: wakePeer(said) })
    for (const words of ['A turn is starting', "can't start one", "can't start one"]) {
      const result = await sh(tools, "ws-sessions send peer 'the app is down'")
      expect(result.isError).toBe(false)
      expect(result.text).toContain(words)
    }
    // refused or empty, and the host is not asked
    expect((await sh(tools, 'ws-sessions send home hi')).isError).toBe(true)
    expect((await sh(tools, 'echo | ws-sessions send peer -')).isError).toBe(false)
    expect(await store.inbox('peer').pending()).toEqual([])
    // nor for a note that asks for no turn
    const quiet = await sh(tools, "ws-sessions send peer --no-wake 'no rush'")
    expect(quiet.text).toContain('current or next turn')
    expect(await store.inbox('peer').pending()).toMatchObject([{ passive: true }])
    expect(() => new Toolset(home, { wakePeer: () => 'waking' })).toThrow('wakePeer needs sendTo')
  })

  it("spends the recipient's budget", async () => {
    const home = await open('home')
    await open('peer')
    const tools = new Toolset(home, { sendTo: ['peer'], wakePeer: () => 'waking' })
    const inbox = store.inbox('peer')
    const policy = new Wake(1)
    await sh(tools, 'ws-sessions send peer one')
    const decision = await policy.next(inbox)
    expect(decision.kind).toBe('woken')
    await policy.take(inbox, decision)
    await policy.ended('completed')
    await sh(tools, 'ws-sessions send peer two')
    expect((await policy.next(inbox)).kind).toBe('spent')
  })
})

describe('a passive note', () => {
  const passive = { kind: 'event', label: 'session home', passive: true } as const
  const answer = { kind: 'mechanism', label: 'delegate a.otter' } as const

  it('is an unscheduled event, and stays one when read back', async () => {
    const inbox = store.inbox('home')
    await expect(inbox.put('x', { passive: true })).rejects.toThrow('only unscheduled event')
    await expect(inbox.put('x', { ...passive, origin: 'look' })).rejects.toThrow(
      'only unscheduled event',
    )
    await inbox.put('fyi', { ...passive, id: 'one' })
    expect(await store.inbox('home').pending()).toMatchObject([{ passive: true, hold: false }])
    await expect(inbox.put('fyi', { ...passive, id: 'one', passive: false })).rejects.toThrow(
      'different passive',
    )
  })

  it('starts no turn and ends no wait', async () => {
    const inbox = store.inbox('home')
    const note = await inbox.put('fyi', passive)
    const wake = new Wake(2)
    expect(await wake.next(inbox)).toEqual({ kind: 'idle' })
    expect(wake.left).toBe(2)
    expect(await inbox.wait(20, { poll: 5 })).toEqual([])
    const settled = await untilSettled(async () => 'done', null, inbox, { prompt: 'go' })
    expect(settled).toMatchObject({ wakes: 0, notes: 0 })
    await inbox.put('found it', answer)
    const spent = await untilSettled(async () => 'done', null, inbox, { prompt: 'go', maxWakes: 0 })
    expect(spent.notes).toBe(1)
    expect((await inbox.pending())[0]).toEqual(note)
  })

  it('rides on a tool result unless it is held', async () => {
    const inbox = store.inbox('home')
    const now = await inbox.put('now', passive)
    const later = await inbox.put('later', { ...passive, hold: true })
    expect((await inbox.drain()).map((note) => note.id)).toEqual([now.id])
    expect(await inbox.pending()).toEqual([later])
  })

  it('comes along with a turn something else starts', async () => {
    const inbox = store.inbox('home')
    const note = await inbox.put('fyi', passive)
    const reply = await inbox.put('found it', answer)
    const wake = new Wake()
    const decision = await wake.next(inbox)
    expect(decision.kind).toBe('woken')
    expect((await wake.take(inbox, decision))[1].map((n) => n.id)).toEqual([note.id, reply.id])
    await wake.ended('completed')
    expect(await inbox.pending()).toEqual([])
  })

  it('is put back when what was to start the turn has gone', async () => {
    const home = await open('home')
    const inbox = home.inbox()
    const note = await inbox.put('fyi', passive)
    const reply = await inbox.put('found it', answer)
    const wake = new Wake()
    const decision = await wake.next(inbox)
    await inbox.withdraw(reply.id)
    expect(await wake.take(inbox, decision)).toEqual(['', []])
    const turn = await home.turn('woken', { harness: 'neutral', inbox })
    expect(await turn.opening()).toBeNull()
    await turn.end('completed', { body: { id: 'woken', status: 'completed' } })
    expect(await inbox.pending()).toEqual([note])
    const next = await home.turn('asked', { harness: 'neutral', inbox })
    expect((await next.opening({ woken: false }))?.text).toContain('fyi')
    await next.end('completed', { body: { id: 'asked', status: 'completed' } })
    expect(await inbox.pending()).toEqual([])
  })
})
