/**
 * The host-side delegation helper, after nontainer's sessions tests.
 *
 * The runners here are scripted rather than a model: they open the
 * child by name, as an embedder's loop would, write files, sometimes
 * commit, and answer. What this pins is the helper's half: the name it
 * mints, the fork point it takes, the commit it makes for a delegate's
 * remainder, the paths it reports, where it forks from, that each run
 * is a row of the call table whose answer comes back as one note, and
 * that no job is lost however its run ends.
 */

import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  type AnswerStatus,
  BranchExpiredError,
  CallTable,
  Inbox,
  type Job,
  JobRunningError,
  NOT_A_RUN,
  type RunOptions,
  SEPARATOR,
  ScopeClosedError,
  type SessionRunner,
  Sessions,
  SessionsError,
  type SessionsOptions,
  Store,
  type Tool,
  Toolset,
  WAKE_HINT,
  type Workspace,
  childRuns,
  coercePaths,
  jobs,
  latestRun,
  noteId,
  petName,
  renderAnswer,
  renderJobs,
  runAction,
  sessionsTool,
  untilSettled,
  withCall,
  worldTools,
} from '../src/index'
import { answerOutput, listing } from '../src/ws-sessions'
import { newKV } from './backends'
import vectors from './sessions-corpus/output.json'

const WORKER = new URL('../dist/worker.node.js', import.meta.url)

let store: Store
let parent: Workspace

beforeEach(async () => {
  store = await Store.open(await newKV())
  parent = await store.open('analyst')
  await parent.files.write('/workspace/report.md', '# Rates\n\nnorth 4, south 7\n')
  await parent.files.write('/workspace/main.py', "print('rates')\n")
  await parent.index.commit('seed')
})

afterEach(() => {
  vi.restoreAllMocks()
})

/** A helper for `ws`'s session (the parent's by default), its answers
 *  coming back to the session's own inbox. */
function helper(
  runner: SessionRunner,
  opts: Omit<SessionsOptions, 'inbox'> = {},
  ws: Workspace = parent,
): Sessions {
  return new Sessions(ws, runner, { inbox: ws.inbox(), ...opts })
}

/** A runner that commits part of its work and leaves the rest: the
 *  delegate whose remainder is committed for it. */
const halfDone: SessionRunner = {
  async run(session) {
    const child = await store.open(session)
    await child.files.write('/workspace/report.md', 'polished\n')
    await child.index.commit('the part I finished')
    await child.files.write('/workspace/notes.md', 'wip\n')
    await child.close()
    return 'half done'
  },
}

const remainders = async (session: string) => {
  const child = await store.open(session)
  const log = await child.index.log()
  await child.close()
  return log.filter((c) => c.info?.committedFor !== undefined).length
}

/** A runner that opens the child, writes to it, and answers. */
class Scripted implements SessionRunner {
  readonly seen: { session: string; task: string; budget: unknown; forkedAt: string | null }[] = []
  constructor(
    readonly writes: Record<string, string>,
    readonly text = 'done',
    readonly opts: { commits?: boolean; status?: AnswerStatus } = {},
  ) {}

  async run(session: string, task: string, { budget, forkedAt }: RunOptions) {
    this.seen.push({ session, task, budget, forkedAt })
    const child = await store.open(session)
    try {
      for (const [path, content] of Object.entries(this.writes)) {
        await child.files.write(path, content)
      }
      if (this.opts.commits === true) await child.index.commit("the delegate's own commit")
    } finally {
      await child.close()
    }
    return this.opts.status === undefined
      ? this.text
      : { text: this.text, status: this.opts.status }
  }
}

/** A runner held until the test lets it go; it stops on its signal. A
 *  release that comes before a run starts lets the next one through. */
class Held implements SessionRunner {
  readonly started: string[] = []
  readonly #release: (() => void)[] = []
  #early = 0
  running = 0
  most = 0

  async run(session: string, task: string, { signal }: RunOptions) {
    this.started.push(session)
    this.running += 1
    this.most = Math.max(this.most, this.running)
    try {
      await new Promise<void>((resolve, reject) => {
        if (this.#early > 0) {
          this.#early -= 1
          resolve()
          return
        }
        this.#release.push(resolve)
        signal.addEventListener('abort', () => reject(new Error('stopped')), { once: true })
      })
      return `did ${task}`
    } finally {
      this.running -= 1
    }
  }

  /** Let the oldest held run go, or the next to start. */
  release(): void {
    const go = this.#release.shift()
    if (go !== undefined) go()
    else this.#early += 1
  }
}

// Synced from nontainer/conformance/sessions/output.json. The CLI uses
// Unix seconds even though the SDK stores milliseconds.
describe('ws-sessions', () => {
  it.each(vectors.cases)('shared output contract: $status $text', (test) => {
    const stopped = test.status === 'lost' || test.status === 'killed'
    const { started, finished } = vectors.answer.provenance
    const expected = {
      ...vectors.answer,
      status: test.status,
      text: test.text,
      provenance: stopped ? { [test.status]: true, started } : vectors.answer.provenance,
    }
    const answer = {
      ...expected,
      status: (stopped ? 'failed' : test.status) as AnswerStatus,
      artifacts: expected.artifacts as [string, string][],
      provenance: {
        ...expected.provenance,
        started: started * 1000,
        ...(!stopped && { finished: finished * 1000 }),
      },
    }
    for (const waited of [true, false]) {
      const raw = answerOutput(answer, 'raw', waited)
      expect(raw.exitCode).toBe(test.exit)
      expect(raw.stdout).toBe(test.raw)
      expect(!!raw.stderr).toBe(!!test.exit)
      const json = answerOutput(answer, 'json', waited)
      expect(json.exitCode).toBe(test.exit)
      expect(JSON.parse(json.stdout)).toEqual(expected)
      expect(json.stderr).toBe('')
      expect(answerOutput(answer, 'human', waited).exitCode).toBe(test.exit)
    }
  })

  it('uses the shared job schema and units', () => {
    const j = vectors.job
    const job = {
      ...j,
      started: j.started * 1000,
      touched: j.touched * 1000,
      asks: j.asks.map((a) => ({ ...a, asked: a.asked * 1000 })),
    } as Job
    expect(listing([job])).toEqual([j])
  })
  it('rejects malformed output flags before launching work', async () => {
    const sessions = helper({ run: () => 'never' })
    const run = shell(sessions)
    for (const args of vectors.invalid)
      expect((await run(`ws-sessions ${args}`)).isError, args).toBe(true)
    expect(await sessions.list()).toEqual([])
    await sessions.close()
  })

  it('pipes exact raw replies, collects JSON once, and keeps failure text out of raw pipes', async () => {
    const sessions = helper({
      run: (_, task) => {
        if (task.startsWith('quiet')) return 'NOTHING\nNo changes.'
        if (task === 'fail') throw new Error('No connection')
        return `  ${task}\nsecond  `
      },
    })
    const run = shell(sessions)
    expect(
      (await run('ws-sessions ask --raw --wait --name scout -- --json | cat > reply')).isError,
    ).toBe(false)
    expect(await parent.files.readText('reply')).toBe('  --json\nsecond  ')
    const result = JSON.parse((await run('ws-sessions result --json scout')).text)
    expect(result).toMatchObject({
      status: 'answered',
      branch: 'analyst.scout',
      text: '  --json\nsecond  ',
    })
    expect(result.provenance.started).toBeLessThan(1e11)
    expect(JSON.parse((await run('ws-sessions ls --json')).text)[0].name).toBe(result.branch)
    const quiet = await run('ws-sessions ask --wait --allow-nothing --name check --json quiet')
    expect(JSON.parse(quiet.text)).toMatchObject({ status: 'nothing', text: 'No changes.' })
    expect((await run('ws-sessions result check --raw | wc -c')).text.trim()).toBe('0')
    expect((await run('ws-sessions ask --wait --json --name broken fail > failure')).isError).toBe(
      true,
    )
    expect(JSON.parse(await parent.files.readText('failure')).status).toBe('failed')
    const failure = await run('ws-sessions result --raw broken > empty')
    expect(failure.isError).toBe(true)
    expect(failure.text).toContain('No connection')
    expect(await parent.files.readText('empty')).toBe('')
    expect(await sessions.inbox.pending()).toEqual([])
    await sessions.close()
  })

  it('keeps an interrupted receipt out of JSON stdout', async () => {
    const held = new Held()
    const sessions = helper(held)
    const run = shell(sessions, 5)
    try {
      const out = await run('ws-sessions ask --name slow --wait --json work > receipt')
      expect(out.isError).toBe(true)
      expect(out.text).toContain('stopped waiting')
      expect(await parent.files.readText('receipt')).toBe('')
    } finally {
      held.release()
      await sessions.close()
    }
    expect(await sessions.inbox.pending()).toHaveLength(1)
  })

  function shell(sessions: Sessions, waitLimit = 2000) {
    const set = new Toolset(parent, {
      sessions,
      sessionsInterface: 'terminal',
      calls: 'fork',
      waitLimit,
      wakes: true,
    })
    expect(set.tools.map((t) => t.name)).not.toContain('sessions')
    const terminal = set.tools.find((t) => t.name === 'terminal')
    if (!terminal) throw new Error('missing terminal')
    expect(terminal.description).toContain('ws-sessions')
    return (command: string, signal?: AbortSignal) =>
      terminal.call({ command }, signal ? { signal } : {})
  }

  it('delegates through stdin on the home session, narrows the fork, collects once and resumes', async () => {
    const tasks: string[] = []
    const sessions = helper({
      async run(name, task) {
        tasks.push(task)
        const child = await store.open(name)
        try {
          return [
            await child.files.readText('/workspace/report.md'),
            await child.files.exists('/workspace/main.py'),
          ].join(':')
        } finally {
          await child.close()
        }
      },
    })
    const run = shell(sessions)
    const out = await run(
      "echo pending > report.md; printf 'first\\nsecond' | ws-sessions ask --wait --name reader --path report.md -",
    )
    expect(out.isError).toBe(false)
    expect(out.text).toContain('north 4, south 7\n:false')
    expect(out.text).toContain('excluding pending edits')
    expect(tasks).toEqual(['first\nsecond'])
    expect(await parent.files.readText('/workspace/report.md')).toBe('pending\n')
    expect((await run('ws-sessions ask --wait --resume reader again')).isError).toBe(false)
    expect(tasks[1]).toBe('again')
    expect((await run('ws-sessions result reader | head -n 1')).text).toBe('# Rates')
    expect((await run('ws-sessions pin reader && ws-sessions ls')).text).toContain('[pinned]')
    expect(await sessions.inbox.pending()).toEqual([])
    await sessions.close()
  })

  it('retains quiet reports without sending notes or writing into the pipeline', async () => {
    const sessions = helper({
      run: (_name, task) => {
        if (task.startsWith('fail')) throw new Error('NOTHING')
        return 'NOTHING\r\nNo changes.'
      },
    })
    const run = shell(sessions)
    parent.plane('studio').set('turn', { id: 'metadata' })
    const out = await run('ws-sessions ask --allow-nothing --name check --wait review | wc -c')
    expect(out.text.trim()).toBe('0')
    expect((await sessions.result('check')).status).toBe('nothing')
    expect((await run('ws-sessions result check')).text).toContain('No changes.')
    await run('ws-sessions ask --allow-nothing --name later review')
    await idle(sessions)
    await sessions.calls.reconcile()
    expect(await sessions.inbox.pending()).toEqual([])
    expect((await sessions.list()).map((j) => j.status)).toEqual(['nothing', 'nothing'])
    await run('ws-sessions ask --resume later review')
    await idle(sessions)
    expect((await sessions.result('later')).status).toBe('answered')
    await run('ws-sessions ask --name broken --allow-nothing fail')
    await idle(sessions)
    expect((await sessions.result('broken')).status).toBe('failed')
    expect(await sessions.inbox.pending()).toHaveLength(2)
    await sessions.close()
  })

  it('notifies exactly once if a quiet delegate reads a follow-up before its sender records it', async () => {
    const runner = new Steered()
    const sessions = helper({
      async run(name, task, opts) {
        await runner.run(name, task, opts)
        return 'NOTHING\nNo changes.'
      },
    })
    await sessions.ask('check', { name: 'check', allowNothing: true })
    await until(() => runner.runs.length === 1)
    const put = Inbox.prototype.put
    vi.spyOn(Inbox.prototype, 'put').mockImplementation(async function (
      this: Inbox,
      ...args: Parameters<typeof put>
    ) {
      const note = await put.apply(this, args)
      if (this.name === 'analyst.check') {
        runner.answer(true)
        await idle(sessions)
      }
      return note
    })
    const job = await sessions.ask('also check totals', { resume: 'check' })
    expect(job.asks[0]?.state).toBe('read')
    expect((await sessions.result('check')).status).toBe('answered')
    await sessions.calls.reconcile()
    expect(await answerNotes(sessions)).toHaveLength(1)
    expect((await shell(sessions)('ws-sessions result check')).text).toContain('No changes.')
    expect(await sessions.inbox.pending()).toEqual([])
    await sessions.close()
  })

  it('rejects malformed asks, skips empty pipelines and never grants the command to other terminals', async () => {
    const sessions = helper(halfDone)
    const run = shell(sessions)
    expect((await run('ws-sessions --help')).text).toContain('--fork-from')
    expect((await run('echo | ws-sessions ask -')).isError).toBe(false)
    for (const invalid of [
      '--wait --wait x',
      '--name a --resume b x',
      '--path a --paths "[]" x',
      '--paths true x',
      '--inherit half x',
      '--bogus x',
      'two words',
    ]) {
      expect((await run(`ws-sessions ask ${invalid}`)).isError).toBe(true)
    }
    expect((await parent.terminal('ws-sessions list')).exitCode).not.toBe(0)
    expect((await parent.terminal('ws-sessions list', { scheduled: true })).exitCode).not.toBe(0)
    expect(await sessions.list()).toEqual([])
    await sessions.close()
  })

  it('the wait can end early, the later answer comes as a note, and kill stops the next run', async () => {
    const held = new Held()
    const sessions = helper(held)
    const run = shell(sessions, 5)
    const out = await run('ws-sessions ask --name slow --wait work')
    expect(out.text).toContain('stopped waiting')
    held.release()
    await vi.waitFor(async () => expect(await sessions.inbox.pending()).toHaveLength(1))
    expect((await run('ws-sessions result slow')).text).toContain('did work')
    expect(await sessions.inbox.pending()).toEqual([])
    expect((await run('ws-sessions ask --resume slow again')).text).toContain(
      'ws-sessions result analyst.slow',
    )
    expect((await run('ws-sessions kill slow')).text).toContain('cancelled')
    await sessions.close()
  })
})

/** A runner held until the test answers for it, reading the child's own
 *  inbox as a delegate's loop does: answering `read` delivers the queued
 *  notes first, as a tool result would, and the reply names them. */
class Steered implements SessionRunner {
  readonly runs: { session: string; task: string }[] = []
  readonly #go: ((read: boolean) => void)[] = []

  async run(session: string, task: string, { signal }: RunOptions) {
    this.runs.push({ session, task })
    const read = await new Promise<boolean>((resolve, reject) => {
      this.#go.push(resolve)
      signal.addEventListener('abort', () => reject(new Error('stopped')), { once: true })
    })
    let said = `did ${task}`
    if (read) {
      const inbox = store.inbox(session)
      try {
        for (const note of await inbox.drain()) said += ` + ${note.text}`
        await inbox.settle()
      } finally {
        inbox.close()
      }
    }
    return said
  }

  /** Let the oldest held run answer. */
  answer(read = false): void {
    this.#go.shift()?.(read)
  }
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

async function until(check: () => boolean | Promise<boolean>, ms = 2000): Promise<void> {
  const deadline = Date.now() + ms
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error('timed out')
    await new Promise((resolve) => setTimeout(resolve, 2))
  }
}

/** Until every delegate's run has ended and the session has been told
 *  of it: what a caller waits for before it reads the answers. */
async function idle(sessions: Sessions): Promise<void> {
  try {
    await until(async () =>
      (await sessions.calls.calls()).every(
        (c) => c.child === null || (c.state !== 'running' && (c.noted || c.quiet)),
      ),
    )
  } catch (e) {
    console.log('IDLE', JSON.stringify(await sessions.calls.calls()))
    throw e
  }
}

async function read(session: string, path: string): Promise<string> {
  const ws = await store.open(session)
  try {
    return await ws.files.readText(path)
  } finally {
    await ws.close()
  }
}

/** The notes pending in child `name`'s inbox, read through a handle of
 *  the test's own. */
async function childNotes(name: string) {
  const inbox = store.inbox(name)
  try {
    return await inbox.pending()
  } finally {
    inbox.close()
  }
}

/** The answer notes the session has, in its inbox's order, with each
 *  one's state. */
async function answerNotes(sessions: Sessions) {
  const states = new Map(
    (await sessions.inbox.store.rows()).map((row) => [row.id, row.state] as const),
  )
  const notes = [...(await sessions.inbox.pending())]
  return notes
    .filter((n) => n.answer !== null)
    .map((n) => ({ label: n.label, text: n.text, state: states.get(n.id), call: n.call }))
}

describe('names', () => {
  it('a pet name is two words', () => {
    for (let i = 0; i < 20; i++) expect(petName()).toMatch(/^[a-z]+-[a-z]+$/)
  })

  it('a child is scoped under its parent', async () => {
    const sessions = helper(new Scripted({}))
    const job = await sessions.ask('go')
    expect(job.name.startsWith(`analyst${SEPARATOR}`)).toBe(true)
    expect(await store.exists(job.name)).toBe(true)
    await sessions.close()
  })

  it('a minted name is suffixed past a collision', async () => {
    const sessions = helper(new Scripted({}))
    await sessions.ask('one', { name: 'otter' })
    // a minted name colliding: forced by asking for the same pet twice
    const real = Math.random
    Math.random = () => 0
    try {
      const a = await sessions.ask('two')
      const b = await sessions.ask('three')
      expect(a.name).toBe('analyst.amber-badger')
      expect(b.name).toBe('analyst.amber-badger.2')
    } finally {
      Math.random = real
    }
    await sessions.close()
  })

  it('a name asked for that is taken is refused, pointing at resume', async () => {
    const sessions = helper(new Scripted({}))
    await sessions.ask('one', { name: 'editor', wait: true })
    await expect(sessions.ask('two', { name: 'editor' })).rejects.toThrow(
      /'analyst\.editor' already exists.*resume='editor'/,
    )
    await sessions.close()
  })

  it("a name that can't be a session id is refused", async () => {
    const sessions = helper(new Scripted({}))
    await expect(sessions.ask('go', { name: 'a/b' })).rejects.toThrow(SessionsError)
    await sessions.close()
  })
})

describe('the helper', () => {
  it('needs the session’s own inbox', async () => {
    const runner = new Scripted({})
    expect(() => new Sessions(parent, runner, {} as SessionsOptions)).toThrow(
      /sessions needs an inbox/,
    )
    const other = await store.open('other')
    expect(() => new Sessions(parent, runner, { inbox: other.inbox() })).toThrow(
      /that inbox is session 'other'/,
    )
    await other.close()
  })

  it('takes a call table that tells its inbox', async () => {
    const runner = new Scripted({})
    const inbox = parent.inbox()
    expect(() => new Sessions(parent, runner, { inbox, calls: new CallTable() })).toThrow(
      /that call table has no inbox/,
    )
    expect(
      () => new Sessions(parent, runner, { inbox, calls: new CallTable({ inbox: new Inbox() }) }),
    ).toThrow(/tells another inbox/)
    const calls = new CallTable({ inbox })
    const sessions = new Sessions(parent, runner, { inbox, calls })
    expect(sessions.calls).toBe(calls)
    const answer = await sessions.ask('go', { wait: true })
    expect((await calls.calls())[0]).toMatchObject({ tool: 'sessions', child: answer.branch })
    await sessions.close()
    // a table passed in is its owner's to close
    expect((await calls.calls()).length).toBe(1)
  })

  it('attaches a table of its own to the workspace while it is open', async () => {
    const runner = new Scripted({})
    const sessions = helper(runner)
    expect(parent.calls).toBe(sessions.calls)
    // a second helper leaves the first one's table attached
    const second = helper(runner)
    expect(parent.calls).toBe(sessions.calls)
    await second.close()
    expect(parent.calls).toBe(sessions.calls)
    await sessions.close()
    expect(parent.calls).toBeNull()
    // a table passed in is left for whoever passed it to attach
    const inbox = parent.inbox()
    const given = new Sessions(parent, runner, { inbox, calls: new CallTable({ inbox }) })
    expect(parent.calls).toBeNull()
    await given.close()
  })
})

describe('asking', () => {
  it('ask, then list, then result', async () => {
    const runner = new Held()
    const sessions = helper(runner)
    const job = await sessions.ask('find the rates', { name: 'scout' })
    expect(job).toMatchObject({ name: 'analyst.scout', status: 'running', ref: null, call: 't1' })
    expect((await sessions.list()).map((j) => j.status)).toEqual(['running'])
    await expect(sessions.result('scout')).rejects.toThrow(JobRunningError)
    runner.release()
    await idle(sessions)
    const answer = await sessions.result('scout')
    expect(answer.text).toBe('did find the rates')
    expect(answer.branch).toBe('analyst.scout')
    expect((await sessions.list())[0]?.status).toBe('answered')
    await sessions.close()
  })

  it('wait returns the answer', async () => {
    const sessions = helper(new Scripted({}, 'found it'))
    const answer = await sessions.ask('go', { wait: true })
    expect(answer.text).toBe('found it')
    expect(answer.status).toBe('answered')
    await sessions.close()
  })

  it('the runner is given the child, the task, the budget and the fork point', async () => {
    const runner = new Scripted({})
    const sessions = helper(runner, { budget: 10 })
    const head = parent.head
    const job = await sessions.ask('go', { wait: true })
    await sessions.ask('again', { budget: 3, wait: true })
    expect(runner.seen[0]).toEqual({ session: job.branch, task: 'go', budget: 10, forkedAt: head })
    expect(runner.seen[1]?.budget).toBe(3)
    expect(await sessions.base(job.branch as string)).toBe(head)
    await sessions.close()
  })

  it('an unknown name is refused, listing the jobs there are', async () => {
    const sessions = helper(new Scripted({}))
    await sessions.ask('go', { name: 'scout', wait: true })
    await expect(sessions.result('nobody')).rejects.toThrow(/no job named 'nobody'.*analyst\.scout/)
    await expect(sessions.cancel('nobody')).rejects.toThrow(SessionsError)
    await expect(sessions.pin('nobody')).rejects.toThrow(SessionsError)
    await sessions.close()
  })

  it('declined and capped pass through; a raising runner answers failed', async () => {
    for (const status of ['declined', 'capped'] as const) {
      const sessions = helper(new Scripted({}, 'no', { status }))
      expect((await sessions.ask('go', { wait: true })).status).toBe(status)
      await sessions.close()
    }
    const sessions = helper({
      run() {
        throw new TypeError('the model went away')
      },
    })
    const answer = await sessions.ask('go', { wait: true })
    expect(answer).toMatchObject({ status: 'failed', text: 'TypeError: the model went away' })
    expect((await sessions.list())[0]?.status).toBe('failed')
    await sessions.close()
  })

  it('the fork point is a commit even when the parent has pending writes', async () => {
    await parent.files.fs.write('/workspace/draft.md', new TextEncoder().encode('draft\n'))
    expect(parent.uncommitted).toBe(true)
    const sessions = helper(new Scripted({}))
    const answer = await sessions.ask('go', { wait: true })
    const name = answer.branch as string
    expect(parent.uncommitted).toBe(false)
    expect(await sessions.base(name)).toBe(parent.head)
    expect(await read(name, '/workspace/draft.md')).toBe('draft\n')
    await sessions.close()
  })

  it('an empty view forks from the last commit, landing nothing', async () => {
    await parent.files.fs.write('/workspace/draft.md', new TextEncoder().encode('draft\n'))
    const head = parent.head
    const sessions = helper(new Scripted({ '/workspace/new.md': 'n\n' }))
    const answer = await sessions.ask('go', { paths: [], wait: true })
    expect(parent.uncommitted).toBe(true)
    expect(await sessions.base(answer.branch as string)).toBe(head)
    expect(answer.changed).toEqual({ seed: [], elsewhere: ['/workspace/new.md'] })
    await sessions.close()
  })

  it('several delegates run at once, up to maxWorkers', async () => {
    const runner = new Held()
    const sessions = helper(runner, { maxWorkers: 2 })
    for (const n of ['a', 'b', 'c']) await sessions.ask(n, { name: n })
    await until(() => runner.started.length === 2)
    await settle()
    expect(runner.started).toHaveLength(2)
    runner.release()
    await until(() => runner.started.length === 3)
    runner.release()
    runner.release()
    await sessions.close()
    expect(runner.most).toBe(2)
    expect((await sessions.list()).every((j) => j.status === 'answered')).toBe(true)
  })
})

describe('what an answer names', () => {
  it('a delegate that never used ws-git answers at its head, and merges', async () => {
    const sessions = helper(
      new Scripted({ '/workspace/report.md': '# Rates\n\nNorth 4, South 7.\n' }, 'capitalized'),
    )
    const answer = await sessions.ask('polish the report', { wait: true })
    const child = await store.open(answer.branch as string)
    expect(await child.index.head()).toBeNull()
    expect(answer.ref).toBe(`${answer.branch}@${child.head}`)
    await child.close()
    expect(answer.uncommitted).toBe(false)
    const out = await parent.merge(answer.branch as string)
    expect(out.merged).toBe(true)
    expect(await parent.files.readText('/workspace/report.md')).toMatch(/South 7\.\n$/)
    await sessions.close()
  })

  it('a delegate that committed is named at its own commit', async () => {
    const sessions = helper(
      new Scripted({ '/workspace/report.md': 'own\n' }, 'done', { commits: true }),
    )
    const answer = await sessions.ask('polish', { wait: true })
    const child = await store.open(answer.branch as string)
    expect((await child.index.log()).map((c) => c.info?.message)).toEqual([
      "the delegate's own commit",
    ])
    expect(answer.ref).toBe(`${answer.branch}@${await child.index.head()}`)
    await child.close()
    expect((await parent.merge(answer.branch as string)).merged).toBe(true)
    await sessions.close()
  })

  it('what a delegate left uncommitted is committed for it', async () => {
    const sessions = helper({
      async run(session) {
        const child = await store.open(session)
        await child.files.write('/workspace/report.md', 'polished\n')
        await child.index.commit('the part I finished')
        await child.terminal('echo wip > /workspace/notes.md')
        await child.close()
        return 'polished the report; the notes are rough'
      },
    })
    const answer = await sessions.ask('polish the report', { wait: true })
    expect(answer.uncommitted).toBe(false)
    const child = await store.open(answer.branch as string)
    expect(answer.ref).toBe(`${answer.branch}@${await child.index.head()}`)
    const log = await child.index.log()
    expect(String(log[0]?.info?.message)).toMatch(/^Work the delegate had not committed/)
    expect(log[0]?.info?.committedFor).toBe(answer.branch)
    expect(log.map((c) => c.info?.message)).toContain('the part I finished')
    expect((await child.index.status()).unstaged).toEqual([])
    await child.close()
    expect(answer.changed.seed).toEqual(['/workspace/notes.md', '/workspace/report.md'])
    expect(renderAnswer(answer)).not.toContain('left work uncommitted')
    expect((await parent.merge(answer.branch as string)).merged).toBe(true)
    expect(await parent.files.readText('/workspace/notes.md')).toBe('wip\n')
    await sessions.close()
  })

  it('a delegate answering mid-merge is not committed for, and its merge refuses', async () => {
    const sessions = helper({
      async run(session) {
        const child = await store.open(session)
        await child.files.write('/workspace/report.md', '# Rates\n\nnorth 5\n')
        await child.index.commit('north is 5')
        const side = await child.fork(`${session}-side`)
        await side.files.write('/workspace/report.md', '# Rates\n\nnorth 6\n')
        await side.index.commit('north is 6')
        await side.close()
        await child.files.write('/workspace/report.md', '# Rates\n\nnorth 7\n')
        await child.index.commit('north is 7')
        expect((await child.merge(`${session}-side`)).conflicts.length).toBeGreaterThan(0)
        await child.files.write('/workspace/notes.md', 'still deciding\n')
        await child.close()
        return 'two figures for north'
      },
    })
    const answer = await sessions.ask('settle north', { wait: true })
    expect(answer.uncommitted).toBe(true)
    const child = await store.open(answer.branch as string)
    const log = (await child.index.log()).map((c) => String(c.info?.message ?? ''))
    expect(log.some((m) => m.startsWith('Work the delegate'))).toBe(false)
    await child.close()
    expect(renderAnswer(answer)).toContain('left work uncommitted')
    expect((await sessions.list())[0]?.uncommitted).toBe(true)
    await expect(parent.merge(answer.branch as string)).rejects.toThrow(
      /uncommitted ws-git work on/,
    )
    await sessions.close()
  })

  it('changed groups seed and elsewhere', async () => {
    const sessions = helper(
      new Scripted({ '/workspace/report.md': 'polished\n', '/workspace/notes.md': 'why\n' }),
    )
    const answer = await sessions.ask('polish', { paths: ['report.md'], wait: true })
    expect(answer.changed).toEqual({
      seed: ['/workspace/report.md'],
      elsewhere: ['/workspace/notes.md'],
    })
    expect((await sessions.list())[0]?.changed).toEqual(answer.changed)
    await sessions.close()
  })

  it('a child with the whole tree reports everything as seed', async () => {
    const sessions = helper(new Scripted({ '/workspace/main.py': "print('x')\n" }))
    const answer = await sessions.ask('edit main', { wait: true })
    expect(answer.changed).toEqual({ seed: ['/workspace/main.py'], elsewhere: [] })
    await sessions.close()
  })

  it('a resumed answer lists only what is new since the merge', async () => {
    const byTask: SessionRunner = {
      async run(session, task) {
        const child = await store.open(session)
        await child.files.write(`/workspace/${task}`, `${task}\n`)
        await child.close()
        return 'done'
      },
    }
    const sessions = helper(byTask)
    const first = await sessions.ask('api.py', { wait: true })
    expect(first.changed.seed).toEqual(['/workspace/api.py'])
    expect((await parent.merge(first.branch as string)).merged).toBe(true)
    const second = await sessions.ask('export.py', { resume: first.branch as string, wait: true })
    expect(second.changed).toEqual({ seed: ['/workspace/export.py'], elsewhere: [] })
    await sessions.close()
  })

  it('a resumed answer lists what the parent went back past', async () => {
    const byTask: SessionRunner = {
      async run(session, task) {
        const child = await store.open(session)
        await child.files.write(`/workspace/${task}`, `${task}\n`)
        await child.close()
        return 'done'
      },
    }
    const sessions = helper(byTask)
    const before = parent.head
    const first = await sessions.ask('api.py', { wait: true })
    await parent.merge(first.branch as string)
    await parent.checkout(before)
    const second = await sessions.ask('export.py', { resume: first.branch as string, wait: true })
    const both = ['/workspace/api.py', '/workspace/export.py']
    expect(second.changed.seed).toEqual(both)
    expect((await parent.merge(first.branch as string)).autoMerged).toEqual(both)
    await sessions.close()
  })

  it('an unmerged resume still lists everything since the fork', async () => {
    const byTask: SessionRunner = {
      async run(session, task) {
        const child = await store.open(session)
        await child.files.write(`/workspace/${task}`, `${task}\n`)
        await child.close()
        return 'done'
      },
    }
    const sessions = helper(byTask)
    const first = await sessions.ask('api.py', { wait: true })
    const second = await sessions.ask('export.py', { resume: first.branch as string, wait: true })
    expect(second.changed.seed).toEqual(['/workspace/api.py', '/workspace/export.py'])
    await sessions.close()
  })

  it("a delegate is judged by the parent's ignore patterns", async () => {
    const other = await store.open('ignorer', { ignore: ['scratch/**'] })
    await other.files.write('/workspace/report.md', '# Rates\n')
    const sessions = helper(
      new Scripted({ '/workspace/notes.md': 'n', '/workspace/scratch/log': 'noise' }),
      {},
      other,
    )
    const answer = await sessions.ask('go', { wait: true })
    expect(answer.changed).toEqual({ seed: ['/workspace/notes.md'], elsewhere: [] })
    await sessions.close()
    await other.close()
  })

  it('provenance names the chain, not the last hop', async () => {
    const sessions = helper(new Scripted({ '/workspace/notes.md': 'n\n' }), {
      chain: ['boss@aaaaaa'],
    })
    const answer = await sessions.ask('go', { wait: true })
    const chain = answer.provenance.chain as string[]
    expect(chain[0]).toBe('boss@aaaaaa')
    expect(chain[1]).toBe(`analyst@${await sessions.base(answer.branch as string)}`)
    expect(chain[2]).toBe(answer.ref)
    expect(answer.provenance.session).toBe(answer.branch)
    expect(answer.provenance.finished as number).toBeGreaterThanOrEqual(
      answer.provenance.started as number,
    )
    expect(JSON.parse(JSON.stringify(answer))).toEqual(answer)
    await sessions.close()
  })

  it("a runner's own provenance and artifacts are kept", async () => {
    const sessions = helper({
      run: () => ({
        text: 'drew it',
        artifacts: [['chart', '/workspace/chart.png']],
        provenance: { model: 'scripted' },
      }),
    })
    const answer = await sessions.ask('draw', { wait: true })
    expect(answer.artifacts).toEqual([['chart', '/workspace/chart.png']])
    expect(answer.provenance.model).toBe('scripted')
    await sessions.close()
  })

  it('a landing that fails answers failed, with the reply kept', async () => {
    const sessions = helper({
      async run(session) {
        await store.delete(session)
        return 'all done'
      },
    })
    const answer = await sessions.ask('go', { wait: true })
    expect(answer.status).toBe('failed')
    expect(answer.text).toMatch(
      /^all done\n\n\[the delegate answered, and its work could not be landed: SessionsError: the branch 'analyst\.[a-z-]+' is gone\]$/,
    )
    await sessions.close()
  })
})

describe('answers come back as notes', () => {
  it('an answer lands as one mechanism note, the answer with it', async () => {
    const sessions = helper(new Scripted({}, 'north is 4'))
    const job = await sessions.ask('find north', { name: 'scout' })
    await idle(sessions)
    const [note, ...rest] = await sessions.inbox.pending()
    expect(rest).toEqual([])
    const answer = await sessions.result('scout')
    expect(note).toMatchObject({
      id: noteId(job.call as string, (await sessions.calls.get(job.call as string)).owner),
      kind: 'mechanism',
      label: 'delegate analyst.scout',
      call: job.call,
      text: renderAnswer(answer),
      answer,
    })
    await sessions.close()
  })

  it('a failure comes back as a note too', async () => {
    const sessions = helper({
      run() {
        throw new TypeError('the model went away')
      },
    })
    await sessions.ask('go', { name: 'scout' })
    await idle(sessions)
    expect((await answerNotes(sessions)).map((n) => n.text.split('\n')[0])).toEqual([
      'TypeError: the model went away',
    ])
    await sessions.close()
  })

  it('result reads, and leaves the note; collect takes a pending note back', async () => {
    const sessions = helper(new Scripted({}, 'north is 4'))
    await sessions.ask('find north', { name: 'scout' })
    await idle(sessions)
    expect((await sessions.result('scout')).text).toBe('north is 4')
    expect(await answerNotes(sessions)).toHaveLength(1)
    expect((await sessions.collect('scout')).text).toBe('north is 4')
    expect(await answerNotes(sessions)).toEqual([])
    // still there to read
    expect((await sessions.result('scout')).text).toBe('north is 4')
    await sessions.close()
  })

  it('collect leaves a note already delivered, which is the turn’s', async () => {
    const sessions = helper(new Scripted({}, 'north is 4'))
    const job = await sessions.ask('find north', { name: 'scout' })
    await idle(sessions)
    const [note] = await sessions.inbox.drain()
    await sessions.collect('scout')
    expect(await sessions.inbox._state(note?.id as string)).toBe('delivered')
    expect(note?.call).toBe(job.call)
    await sessions.inbox.settle()
    await sessions.close()
  })

  it('the result verb takes the note back, so the model reads it once', async () => {
    const sessions = helper(new Scripted({}, 'north is 4'))
    await sessions.ask('find north', { name: 'scout' })
    await idle(sessions)
    expect(await runAction(sessions, { action: 'result', name: 'scout' })).toMatch(/^north is 4\n/)
    expect(await sessions.inbox.pending()).toEqual([])
    await sessions.close()
  })

  it('collect before the run’s own note is put keeps it from being put', async () => {
    const runner = new Held()
    const sessions = helper(runner)
    const job = await sessions.ask('go', { name: 'scout' })
    await until(() => runner.started.length === 1)
    await sessions.cancel('scout')
    // stopped, its runner not yet returned: the stop is collected now
    const stopped = await sessions.collect('scout')
    expect(stopped.provenance.killed).toBe(true)
    await idle(sessions)
    expect(await sessions.inbox.pending()).toEqual([])
    const row = await sessions.calls.get(job.call as string)
    expect(await sessions.inbox._state(noteId(row.id, row.owner))).toBe('withdrawn')
    await sessions.close()
  })

  it('each run answers in its own note, in landing order', async () => {
    const runner = new Scripted({})
    const sessions = helper(runner)
    await sessions.ask('one', { name: 'a', wait: true })
    await sessions.ask('two', { name: 'b', wait: true })
    // a waited ask collects its answer, as the result verb does
    expect(await answerNotes(sessions)).toEqual([])
    await sessions.ask('three', { resume: 'a' })
    await sessions.ask('four', { resume: 'b' })
    await idle(sessions)
    expect((await answerNotes(sessions)).map((n) => n.label)).toEqual([
      'delegate analyst.a',
      'delegate analyst.b',
    ])
    await sessions.close()
  })

  it('a resume leaves the unheard answer to its own note', async () => {
    const runner = new Scripted({}, 'done')
    const sessions = helper(runner)
    await sessions.ask('one', { name: 'editor' })
    await idle(sessions)
    const second = await sessions.ask('two', { resume: 'editor', wait: true })
    expect(second.text).toBe('done')
    expect(runner.seen.map((s) => s.task)).toEqual(['one', 'two'])
    const notes = await answerNotes(sessions)
    expect(notes.map((n) => n.call)).toEqual(['t1'])
    const [job] = await sessions.list()
    expect([job?.task, job?.call, job?.asks]).toEqual(['two', 't2', []])
    await sessions.close()
  })
})

describe('cancel, pin and close', () => {
  it('cancel stops the run, tells it in a note, and leaves the branch', async () => {
    const runner = new Held()
    const sessions = helper(runner)
    const job = await sessions.ask('go', { name: 'scout' })
    await until(() => runner.started.length === 1)
    const cancelled = await sessions.cancel('scout')
    expect(cancelled.status).toBe('killed')
    await sessions.close()
    const answer = await sessions.result('scout')
    expect(answer).toMatchObject({ status: 'failed', provenance: { killed: true } })
    expect(answer.text).toMatch(/^analyst\.scout was stopped before it answered/)
    expect(renderAnswer(answer)).toContain(
      '-- analyst.scout stopped\nnext: ws-git diff analyst.scout',
    )
    const notes = await answerNotes(sessions)
    expect(notes.map((n) => n.text)).toEqual([renderAnswer(answer)])
    expect((await sessions.calls.get(job.call as string)).state).toBe('killed')
    expect(await store.exists(job.name)).toBe(true)
  })

  it('cancelling a finished job changes nothing', async () => {
    const sessions = helper(new Scripted({}))
    const answer = await sessions.ask('go', { wait: true })
    expect((await sessions.cancel(answer.branch as string)).status).toBe('answered')
    await sessions.close()
  })

  it('a job cancelled before it ran frees its child', async () => {
    const runner = new Held()
    const sessions = helper(runner, { maxWorkers: 1 })
    await sessions.ask('first', { name: 'a' })
    await sessions.ask('second', { name: 'b' })
    await sessions.cancel('b')
    runner.release()
    await idle(sessions)
    expect(runner.started).toEqual(['analyst.a'])
    // b's branch is free for its next task
    await sessions.ask('again', { resume: 'b' })
    await until(() => runner.started.length === 2)
    runner.release()
    await sessions.close()
    expect((await sessions.result('b')).text).toBe('did again')
  })

  it('pin records a flag and touches the job', async () => {
    let now = 1_000
    const sessions = helper(new Scripted({}), { now: () => now })
    const answer = await sessions.ask('go', { wait: true })
    now = 5_000
    expect(await sessions.pin(answer.branch as string)).toMatchObject({
      pinned: true,
      touched: 5_000,
    })
    now = 6_000
    expect(await sessions.pin(answer.branch as string, { pinned: false })).toMatchObject({
      pinned: false,
      touched: 6_000,
    })
    await sessions.close()
  })

  it('a cancel as the run returns commits nothing for the delegate', async () => {
    let sessions: Sessions | null = null
    const stopping: SessionRunner = {
      async run(session, task, opts) {
        const said = await halfDone.run(session, task, opts)
        // asked to stop as it answers: its signal comes too late to matter
        await sessions?.cancel(session)
        return said
      },
    }
    sessions = helper(stopping)
    const job = await sessions.ask('polish', { name: 'half' })
    await sessions.close()
    expect((await sessions.list())[0]?.status).toBe('killed')
    expect((await sessions.result(job.name)).provenance.killed).toBe(true)
    expect(await remainders(job.name)).toBe(0)
  })

  it('a cancel while the remainder is being committed discards the answer', async () => {
    const sessions = helper(halfDone)
    const open = store.open.bind(store)
    let seen: string | null = null
    vi.spyOn(store, 'open').mockImplementation(async (name, opts) => {
      const ws = await open(name, opts)
      if (name !== 'analyst.half' || opts === undefined) return ws
      // the helper's own landing handle: cancel as its commit starts
      const commit = ws.index.commit.bind(ws.index)
      ws.index.commit = async (...args: Parameters<typeof commit>) => {
        seen = (await sessions.cancel(name)).status
        return commit(...args)
      }
      return ws
    })
    const job = await sessions.ask('polish', { name: 'half' })
    await sessions.close()
    expect(seen).toBe('killed')
    expect((await sessions.result(job.name)).provenance.killed).toBe(true)
    // the branch keeps what was committed for it; nothing else changed
    expect(await remainders(job.name)).toBe(1)
  })

  it('close waits for the runs, and keeps the branches', async () => {
    const runner = new Held()
    const sessions = helper(runner)
    const job = await sessions.ask('go')
    expect(Sessions.of(parent)).toBe(sessions)
    let closed = false
    const closing = sessions.close().then(() => {
      closed = true
    })
    // a second close waits too
    let again = false
    const closingAgain = sessions.close().then(() => {
      again = true
    })
    await settle()
    expect([closed, again]).toEqual([false, false])
    expect(sessions.closed).toBe(true)
    expect(Sessions.of(parent)).toBeNull()
    await expect(sessions.ask('more')).rejects.toThrow(/is closed/)
    runner.release()
    await Promise.all([closing, closingAgain])
    expect(again).toBe(true)
    expect(await store.exists(job.name)).toBe(true)
    expect((await sessions.result(job.name)).status).toBe('answered')
  })
})

describe('forking from elsewhere', () => {
  async function forkPoint(): Promise<{ sage: Workspace; commit: string }> {
    const sage = await store.open('sage')
    await sage.files.write('/workspace/rates.md', 'north 4\n')
    const commit = await store.tags.add(sage, 'rates-2026')
    await sage.files.write('/workspace/rates.md', 'north 5\n')
    return { sage, commit }
  }

  it('a store tag forks that state', async () => {
    const { sage, commit } = await forkPoint()
    const runner = new Scripted({ '/workspace/summary.md': 'north is 4\n' })
    const sessions = helper(runner)
    const answer = await sessions.ask('read it', { forkFrom: 'rates-2026', wait: true })
    expect(answer.changed).toEqual({ seed: ['/workspace/summary.md'], elsewhere: [] })
    expect(await read(answer.branch as string, '/workspace/rates.md')).toBe('north 4\n')
    expect(runner.seen[0]?.forkedAt).toBe(commit)
    const [job] = await sessions.list()
    expect(job?.origin).toEqual(['rates-2026', commit])
    expect(answer.provenance.from).toBe('rates-2026')
    expect(answer.provenance.outside).toBe(true)
    expect((answer.provenance.chain as string[])[0]).toBe(commit)
    expect(renderAnswer(answer)).toContain('which your history does not hold')
    await sessions.close()
    await sage.close()
  })

  it('a session ref, a short id, and a bare session name', async () => {
    const { sage, commit } = await forkPoint()
    const sessions = helper(new Scripted({}))
    const full = await sessions.ask('a', { forkFrom: `sage@${commit}`, wait: true })
    const short = await sessions.ask('b', { forkFrom: `sage@${commit.slice(0, 7)}`, wait: true })
    const now = await sessions.ask('c', { forkFrom: 'sage', wait: true })
    expect(await read(full.branch as string, '/workspace/rates.md')).toBe('north 4\n')
    expect(await read(short.branch as string, '/workspace/rates.md')).toBe('north 4\n')
    expect(await read(now.branch as string, '/workspace/rates.md')).toBe('north 5\n')
    expect((short.provenance.chain as string[])[0]).toBe(`sage@${commit}`)
    expect((now.provenance.chain as string[])[0]).toBe(`sage@${sage.head}`)
    await sessions.close()
    await sage.close()
  })

  it('a store tag wins over a session of the same name', async () => {
    const { sage, commit } = await forkPoint()
    await store.tags.add(sage, 'sage-tag')
    const twin = await store.open('rates-2026')
    await twin.files.write('/workspace/rates.md', 'twin\n')
    const sessions = helper(new Scripted({}))
    const answer = await sessions.ask('a', { forkFrom: 'rates-2026', wait: true })
    expect(await sessions.base(answer.branch as string)).toBe(commit)
    await sessions.close()
    await twin.close()
    await sage.close()
  })

  it('a fork point nothing names is refused, listing what there is', async () => {
    const { sage } = await forkPoint()
    const sessions = helper(new Scripted({}))
    await expect(sessions.ask('a', { forkFrom: 'nowhere' })).rejects.toThrow(
      /nothing named 'nowhere' on this store \(sessions: analyst, sage; store tags: rates-2026\)/,
    )
    await sessions.close()
    await sage.close()
  })

  it('carries the conversation by default, and starts fresh when asked', async () => {
    const { sage } = await forkPoint()
    const turn = await sage.turn('r1', { harness: 'h' })
    await turn.end('completed', { body: { said: 'north is 4' } })
    const sessions = helper(new Scripted({}))
    const full = await sessions.ask('a', { forkFrom: 'sage', wait: true })
    const fresh = await sessions.ask('b', { forkFrom: 'sage', inherit: 'fresh', wait: true })
    const mine = await sessions.ask('c', { wait: true })
    const index = async (name: string) => {
      const ws = await store.open(name)
      const out = await ws.conversation.index()
      await ws.close()
      return out
    }
    expect(await index(full.branch as string)).toMatchObject({
      session: full.branch,
      forkedFrom: 'sage',
    })
    expect((await index(fresh.branch as string))?.runs ?? []).toEqual([])
    expect((await index(mine.branch as string))?.runs ?? []).toEqual([])
    await sessions.close()
    await sage.close()
  })

  it('a fork point in the asker’s history is not outside', async () => {
    const commit = await store.tags.add(parent, 'seeded')
    await parent.files.write('/workspace/later.md', 'later\n')
    const sessions = helper(new Scripted({ '/workspace/x.md': 'x\n' }))
    const answer = await sessions.ask('go', { forkFrom: 'seeded', inherit: 'fresh', wait: true })
    expect(await sessions.base(answer.branch as string)).toBe(commit)
    expect(answer.provenance.outside).toBeUndefined()
    expect(renderAnswer(answer)).toContain(`ws-git merge ${answer.branch} (take all of it)`)
    await sessions.close()
  })

  it('a fork point the asker went back past is outside', async () => {
    const before = parent.head
    await parent.files.write('/workspace/tried.md', 'tried\n')
    await store.tags.add(parent, 'tried')
    await parent.checkout(before)
    const sessions = helper(new Scripted({ '/workspace/x.md': 'x\n' }))
    const answer = await sessions.ask('go', { forkFrom: 'tried', wait: true })
    expect(answer.provenance.outside).toBe(true)
    const out = await parent.merge(answer.branch as string)
    expect(out.autoMerged).toEqual(['/workspace/tried.md', '/workspace/x.md'])
    await sessions.close()
  })

  it('the source branch is untouched by an ask from it', async () => {
    const { sage } = await forkPoint()
    const before = sage.head
    const sessions = helper(new Scripted({ '/workspace/rates.md': 'changed\n' }))
    await sessions.ask('a', { forkFrom: 'sage', wait: true })
    expect(await store.repo.branches.get('sage')).toBe(before)
    await sessions.close()
    await sage.close()
  })
})

describe('resume', () => {
  it('continues the child: one branch, the conversation kept, a new run', async () => {
    const runner = new Scripted({})
    const sessions = helper(runner)
    const first = await sessions.ask('one', { name: 'editor', wait: true })
    const second = await sessions.ask('two', { resume: 'editor', wait: true })
    expect(second.branch).toBe(first.branch)
    expect(runner.seen.map((s) => [s.session, s.task])).toEqual([
      ['analyst.editor', 'one'],
      ['analyst.editor', 'two'],
    ])
    const jobs = await sessions.list()
    expect(jobs).toHaveLength(1)
    expect(jobs[0]?.task).toBe('two')
    // a row per run, both the child's
    expect((await sessions.calls.calls()).map((c) => [c.child, c.task])).toEqual([
      ['analyst.editor', 'one'],
      ['analyst.editor', 'two'],
    ])
    await sessions.close()
  })

  it('refuses what it would replace: a full inherit, another fork point, no such job', async () => {
    const sessions = helper(new Scripted({}))
    await sessions.ask('one', { name: 'editor', wait: true })
    await expect(sessions.ask('x', { resume: 'editor', inherit: 'full' })).rejects.toThrow(
      /inherit must be 'fresh' when resuming/,
    )
    await expect(sessions.ask('x', { resume: 'editor', forkFrom: 'sage' })).rejects.toThrow(
      /was forked from this session, not from 'sage'/,
    )
    await expect(sessions.ask('x', { resume: 'nobody' })).rejects.toThrow(/no job named/)
    await sessions.close()
  })

  it('is refused while a cancelled run it continues is still stopping', async () => {
    let runs = 0
    const runner: SessionRunner & { go?: () => void } = {
      run() {
        runs += 1
        if (runs > 1) return 'done'
        return new Promise((resolve) => {
          runner.go = () => resolve('done')
        })
      },
    }
    const sessions = helper(runner)
    await sessions.ask('one', { name: 'editor' })
    await until(() => runner.go !== undefined)
    await sessions.cancel('editor')
    // the runner ignores its signal: the branch is held until it returns
    await expect(sessions.ask('two', { resume: 'editor' })).rejects.toThrow(/still stopping/)
    runner.go?.()
    await idle(sessions)
    await settle()
    const next = await sessions.ask('two', { resume: 'editor', wait: true })
    expect(next.text).toBe('done')
    await sessions.close()
  })

  it('a resumed job keeps what belongs to the child', async () => {
    const sessions = helper(new Scripted({}))
    const first = await sessions.ask('one', { name: 'editor', wait: true })
    const base = await sessions.base(first.branch as string)
    await sessions.pin('editor')
    await parent.files.write('/workspace/later.md', 'later\n')
    await sessions.ask('two', { resume: 'editor', wait: true })
    expect((await sessions.list())[0]?.pinned).toBe(true)
    expect(await sessions.base(first.branch as string)).toBe(base)
    await sessions.close()
  })
})

describe('asking a delegate still working', () => {
  it('goes into its run as a note from the parent, and the answer covers it', async () => {
    const runner = new Steered()
    const sessions = helper(runner)
    const tool = sessionsTool(sessions)
    await sessions.ask('one', { name: 'editor' })
    await until(() => runner.runs.length === 1)
    const sent = await tool.call({ action: 'resume', name: 'editor', task: 'two' })
    expect(sent.text).toMatch(
      /^sent to analyst\.editor \(call t1\): two\na delegate still working reads it/,
    )
    const job = (await sessions.list())[0] as Job
    expect(job.asks.map((a) => [a.task, a.state])).toEqual([['two', 'sent']])
    expect(job.task).toBe('one')
    const [note] = await childNotes('analyst.editor')
    expect(note?.text).toBe('two')
    expect(note?.kind).toBe('principal')
    expect(note?.label).toBe('session analyst, which delegated this task to you')
    expect((await tool.call({ action: 'list' })).text).toContain('one [+1 follow-up(s)]')
    runner.answer(true)
    await idle(sessions)
    const answer = await sessions.result('editor')
    expect(answer.text).toBe('did one + two')
    expect(answer.provenance.asks).toEqual([{ task: 'two', state: 'read' }])
    expect((await sessions.list())[0]?.asks[0]?.state).toBe('read')
    expect(runner.runs).toHaveLength(1)
    await sessions.close()
  })

  it('asks the run never read start the next run together, and wait sees it through', async () => {
    const runner = new Steered()
    const sessions = helper(runner)
    await sessions.ask('one', { name: 'editor' })
    await until(() => runner.runs.length === 1)
    await sessions.ask('two', { resume: 'editor' })
    const waiting = sessions.ask('three', { resume: 'editor', wait: true })
    await until(async () => ((await sessions.list())[0]?.asks.length ?? 0) === 2)
    runner.answer(false)
    await until(() => runner.runs.length === 2)
    expect(runner.runs[1]?.task).toBe(
      '[2 requests from session analyst, which delegated this task to you; they arrived after your last answer]\n\n1. two\n\n2. three',
    )
    const [job] = await sessions.list()
    expect(job?.status).toBe('running')
    expect(job?.asks.map((a) => [a.task, a.state])).toEqual([
      ['two', 'carried'],
      ['three', 'carried'],
    ])
    expect(await childNotes('analyst.editor')).toEqual([])
    // the first run's answer is in its own note
    expect((await answerNotes(sessions)).map((n) => n.text.split('\n')[0])).toEqual(['did one'])
    runner.answer(false)
    const answer = await waiting
    expect(answer.text).toBe(`did ${runner.runs[1]?.task}`)
    expect(answer.provenance.asks).toEqual([
      { task: 'two', state: 'carried' },
      { task: 'three', state: 'carried' },
    ])
    expect((await sessions.list())[0]?.status).toBe('answered')
    await sessions.close()
  })

  it('a cancel leaves its asks unanswered and takes their notes back', async () => {
    const runner = new Steered()
    const sessions = helper(runner)
    const tool = sessionsTool(sessions)
    await sessions.ask('one', { name: 'editor' })
    await until(() => runner.runs.length === 1)
    await sessions.ask('two', { resume: 'editor' })
    const id = (await sessions.list())[0]?.asks[0]?.id as string
    const out = await tool.call({ action: 'cancel', name: 'editor' })
    expect(out.text).toMatch(
      /^analyst\.editor cancelled: its run is stopped, and its answer will be discarded/,
    )
    expect(out.text).toContain('were left unanswered; ask again if they still matter:\n1. two')
    const job = (await sessions.list())[0] as Job
    expect(job.asks[0]?.state).toBe('unanswered')
    const inbox = store.inbox('analyst.editor')
    expect(await inbox._state(id)).toBe('withdrawn')
    inbox.close()
    expect((await tool.call({ action: 'list' })).text).toContain('(answer discarded)')
    await idle(sessions)
    const [note] = await answerNotes(sessions)
    expect(note?.text).toContain('These follow-ups you sent it were left unanswered')
    await sessions.close()
  })

  it('a cancel leaves an earlier answer to its own note', async () => {
    const runner = new Steered()
    const sessions = helper(runner)
    await sessions.ask('one', { name: 'editor' })
    await until(() => runner.runs.length === 1)
    await sessions.ask('two', { resume: 'editor' })
    runner.answer(false)
    await until(() => runner.runs.length === 2)
    await sessions.cancel('editor')
    await idle(sessions)
    const notes = await answerNotes(sessions)
    expect(notes.map((n) => n.call)).toEqual(['t1', 't2'])
    expect(notes[0]?.text).toMatch(/^did one\n/)
    expect(notes[1]?.text).toMatch(/^analyst\.editor was stopped before it answered/)
    expect(notes[1]?.text).toContain('left unanswered; ask again if they still matter:\n1. two')
    await sessions.close()
  })

  it('refuses what would shape a new run, since the ask goes into the current one', async () => {
    const runner = new Steered()
    const sessions = helper(runner)
    await sessions.ask('one', { name: 'editor' })
    await expect(sessions.ask('two', { resume: 'editor', budget: 3 })).rejects.toThrow(
      /still working, so this ask goes into its current run, and budget would shape a new run/,
    )
    expect((await sessions.list())[0]?.asks).toEqual([])
    // 'fresh' is every resume, and a runner is only for a run the ask starts
    const sent = (await sessions.ask('two', {
      resume: 'editor',
      inherit: 'fresh',
      runner: new Held(),
    })) as Job
    expect(sent.asks.map((a) => a.task)).toEqual(['two'])
    await until(() => runner.runs.length === 1)
    runner.answer(true)
    await sessions.close()
  })

  it('a helper closing leaves the asks a carried run is answering as they are', async () => {
    const runner = new Steered()
    const sessions = helper(runner)
    await sessions.ask('one', { name: 'editor' })
    await until(() => runner.runs.length === 1)
    await sessions.ask('two', { resume: 'editor' })
    runner.answer(false)
    await until(() => runner.runs.length === 2)
    const closing = sessions.close()
    runner.answer(false)
    await closing
    const answer = await sessions.result('editor')
    expect(answer.text).not.toContain('left unanswered')
    expect(answer.provenance.asks).toEqual([{ task: 'two', state: 'carried' }])
  })

  it('a helper closing starts no next run, and names the asks left unanswered', async () => {
    const runner = new Steered()
    const sessions = helper(runner)
    await sessions.ask('one', { name: 'editor' })
    await until(() => runner.runs.length === 1)
    await sessions.ask('two', { resume: 'editor' })
    const closing = sessions.close()
    runner.answer(false)
    await closing
    expect(runner.runs).toHaveLength(1)
    const notes = await answerNotes(sessions)
    expect(notes.map((n) => n.text.split('\n')[0])).toEqual([
      'did one',
      'the follow-ups sent after its last answer could not be started: SessionsError: the sessions helper closed first',
    ])
    expect(notes[1]?.text).toContain(
      'These follow-ups you sent it were left unanswered; ask again if they still matter:\n1. two',
    )
  })

  it('a run starting retires asks meant for another run', async () => {
    const runner = new Steered()
    const sessions = helper(runner)
    const inbox = store.inbox('analyst.editor')
    await inbox.put('stale', {
      id: 'ask:analyst-old.1:deadbeef',
      kind: 'principal',
      label: 'session analyst, which delegated this task to you',
    })
    await inbox.put('a note of its own')
    await sessions.ask('one', { name: 'editor', paths: [] })
    await until(() => runner.runs.length === 1)
    expect((await inbox.pending()).map((n) => n.text)).toEqual(['a note of its own'])
    inbox.close()
    runner.answer(false)
    await sessions.close()
  })
})

describe('stops', () => {
  /** A helper on a table the parent workspace has attached, as a
   *  harness sets one up, so a turn's stop reaches its delegates. */
  function attached(runner: SessionRunner): Sessions {
    const inbox = parent.inbox()
    const calls = new CallTable({ inbox, store })
    parent.attachCalls(calls)
    return new Sessions(parent, runner, { inbox, calls })
  }

  it('a delegate’s row records the turn that asked', async () => {
    const sessions = attached(new Scripted({}))
    const turn = await parent.turn('r1')
    const answer = await sessions.ask('go', { name: 'scout', wait: true })
    await turn.end('completed')
    const [row] = await sessions.calls.calls()
    expect([row?.child, row?.scope, row?.run]).toEqual([answer.branch, turn.scope, 'r1'])
    expect((await sessions.calls.children()).get('analyst.scout')?.run).toBe('r1')
    await sessions.close()
  })

  it('a stop of the turn stops its delegates, and not earlier ones', async () => {
    const runner = new Held()
    const sessions = attached(runner)
    const first = await parent.turn('r1')
    await sessions.ask('earlier', { name: 'a' })
    await first.end('completed')
    const second = await parent.turn('r2')
    await sessions.ask('mine', { name: 'b' })
    await until(() => runner.started.length === 2)
    await second.end('cancelled')
    await until(async () => (await sessions.list()).some((j) => j.status === 'killed'))
    expect((await sessions.list()).map((j) => [j.name, j.status])).toEqual([
      ['analyst.a', 'running'],
      ['analyst.b', 'killed'],
    ])
    runner.release()
    await sessions.close()
    expect((await sessions.result('a')).text).toBe('did earlier')
    expect((await sessions.result('b')).provenance.killed).toBe(true)
  })

  it('a waited ask ends with the stop of its turn', async () => {
    const runner = new Held()
    const sessions = attached(runner)
    const turn = await parent.turn('r1')
    const waiting = sessions.ask('slow', { name: 'slow', wait: true })
    await until(() => runner.started.length === 1)
    await turn.end('cancelled')
    const answer = await waiting
    expect(answer.provenance.killed).toBe(true)
    await sessions.close()
  })

  it('an ask in a stopped turn runs nothing, and leaves no branch', async () => {
    const runner = new Held()
    const sessions = attached(runner)
    const turn = await parent.turn('r1')
    await turn.end('cancelled')
    await expect(sessions.ask('late', { name: 'late' })).rejects.toThrow(ScopeClosedError)
    expect(
      await runAction(sessions, { action: 'ask', task: 'late', name: 'late' }).catch(String),
    ).toMatch(/^sessions ask was not run: turn attempt/)
    expect(await store.exists('analyst.late')).toBe(false)
    expect(await sessions.list()).toEqual([])
    expect(runner.started).toEqual([])
    await sessions.close()
  })

  it('a resume in a stopped turn leaves the delegate as it was', async () => {
    const sessions = attached(new Scripted({}))
    await sessions.ask('one', { name: 'editor', wait: true })
    const turn = await parent.turn('r1')
    await turn.end('cancelled')
    await expect(sessions.ask('two', { resume: 'editor' })).rejects.toThrow(ScopeClosedError)
    expect((await sessions.list())[0]?.task).toBe('one')
    await sessions.close()
  })

  it('refuses a follow-up whose turn is stopped as its note goes in, and takes the note back', async () => {
    const runner = new Steered()
    const sessions = attached(runner)
    const first = await parent.turn('r1')
    await sessions.ask('one', { name: 'editor' })
    await first.end('completed')
    await until(() => runner.runs.length === 1)
    const second = await parent.turn('r2')
    const put = Inbox.prototype.put
    vi.spyOn(Inbox.prototype, 'put').mockImplementation(async function (
      this: Inbox,
      ...args: Parameters<typeof put>
    ) {
      const note = await put.apply(this, args)
      // the follow-up is in the delegate's inbox: the turn asking stops
      if (this.name === 'analyst.editor') await second.end('cancelled')
      return note
    })
    await expect(sessions.ask('two', { resume: 'editor' })).rejects.toThrow(ScopeClosedError)
    vi.restoreAllMocks()
    expect((await sessions.list())[0]?.asks).toEqual([])
    expect(await childNotes('analyst.editor')).toEqual([])
    runner.answer(true)
    await idle(sessions)
    expect((await sessions.result('editor')).text).toBe('did one')
    await sessions.close()
  })

  it('unsay takes back a running delegate, and tells nothing', async () => {
    const runner = new Held()
    const sessions = attached(runner)
    const turn = await parent.turn('r1')
    await sessions.ask('go', { name: 'scout' })
    await until(() => runner.started.length === 1)
    await turn.end('completed')
    await sessions.calls.unsay(['r1'])
    await idle(sessions)
    expect(await sessions.list()).toEqual([])
    expect((await sessions.calls.children()).get('analyst.scout')?.unsaid).toBe(true)
    expect(await sessions.inbox.pending()).toEqual([])
    await sessions.close()
  })

  it('unsay takes back a finished delegate’s note', async () => {
    const sessions = attached(new Scripted({}))
    const turn = await parent.turn('r1')
    await sessions.ask('go', { name: 'scout' })
    await turn.end('completed')
    await idle(sessions)
    expect(await answerNotes(sessions)).toHaveLength(1)
    await sessions.calls.unsay(['r1'])
    expect(await answerNotes(sessions)).toEqual([])
    expect(await sessions.list()).toEqual([])
    await sessions.close()
  })

  it('a resume says an unsaid delegate again, by the turn that asked', async () => {
    const sessions = attached(new Scripted({}))
    const one = await parent.turn('r1')
    await sessions.ask('one', { name: 'scout', wait: true })
    await one.end('completed')
    await sessions.calls.unsay(['r1'])
    const two = await parent.turn('r2')
    await sessions.ask('two', { resume: 'scout', wait: true })
    await two.end('completed')
    expect((await sessions.list()).map((j) => j.task)).toEqual(['two'])
    expect((await sessions.calls.children()).get('analyst.scout')).toMatchObject({
      unsaid: false,
      run: 'r2',
    })
    await sessions.close()
  })

  it('a kill through the table (ws-ps kill) stops the run and tells it in a note', async () => {
    const runner = new Held()
    const sessions = attached(runner)
    const job = await sessions.ask('go', { name: 'scout' })
    await until(() => runner.started.length === 1)
    expect(await sessions.calls.kill(job.call as string)).toBe(true)
    await idle(sessions)
    expect((await sessions.list())[0]?.status).toBe('killed')
    const [note] = await answerNotes(sessions)
    expect(note?.text).toMatch(/^analyst\.scout was stopped before it answered/)
    await sessions.close()
  })
})

describe('untilSettled', () => {
  it('keeps a finite default for a delegate hearing repeatedly from its parent', async () => {
    const inbox = new Inbox()
    const result = await untilSettled(
      async () => {
        await inbox.drain()
        await inbox.put('again')
        return 'done'
      },
      null,
      inbox,
      { prompt: 'go' },
    )
    expect(result).toMatchObject({ wakes: 10, notes: 1 })
  })

  it('settles at once with nothing outstanding', async () => {
    const out = await untilSettled(async () => 'done', null, null, { prompt: 'go' })
    expect(out).toEqual({ reply: 'done', wakes: 0, unread: [], notes: 0, text: 'done' })
  })

  it('wakes for a note left after the last tool call', async () => {
    const inbox = new Inbox()
    const prompts: (string | null)[] = []
    const out = await untilSettled(
      async (prompt) => {
        prompts.push(prompt)
        if (prompt !== null) {
          await inbox.put('also date it')
          return 'drafted'
        }
        await inbox.drain()
        return 'drafted, and dated'
      },
      null,
      inbox,
      { prompt: 'go' },
    )
    expect(prompts).toEqual(['go', null])
    expect(out).toMatchObject({ reply: 'drafted, and dated', wakes: 1 })
  })

  it('waits for its own delegate, then wakes to read its note', async () => {
    const runner = new Held()
    const sessions = helper(runner)
    const out = await untilSettled(
      async (prompt) => {
        if (prompt !== null) {
          await sessions.ask('check north', { name: 'helper' })
          setTimeout(() => runner.release(), 5)
          return 'waiting on the helper'
        }
        const notes = await sessions.inbox.drain()
        await sessions.inbox.settle()
        return `read: ${notes.map((n) => n.answer?.text)}`
      },
      sessions,
      null,
      { prompt: 'go', poll: 5 },
    )
    expect(out).toMatchObject({ reply: 'read: did check north', wakes: 1, unread: [] })
    await sessions.close()
  })

  it('out of wakes, answers with what it has, naming who it did not hear from', async () => {
    const runner = new Held()
    const sessions = helper(runner)
    const out = await untilSettled(
      async () => {
        await sessions.ask('check north', { name: 'helper' })
        return 'waiting'
      },
      sessions,
      null,
      { prompt: 'go', maxWakes: 0 },
    )
    expect(out.unread).toEqual(['analyst.helper'])
    expect(out.text).toBe(
      'waiting\n\n[answered before hearing back from analyst.helper, whose work is on their own branches]',
    )
    runner.release()
    await sessions.close()
  })

  it('a closed helper ends the wait', async () => {
    const runner = new Held()
    const sessions = helper(runner)
    const out = await untilSettled(
      async () => {
        await sessions.ask('check north', { name: 'helper' })
        void sessions.close()
        return 'waiting'
      },
      sessions,
      null,
      { prompt: 'go', poll: 5 },
    )
    expect(out.unread).toEqual(['analyst.helper'])
    runner.release()
    await sessions.close()
  })

  it("reads only the helper's own inbox", async () => {
    const sessions = helper(new Scripted({}))
    await expect(
      untilSettled(async () => 'done', sessions, new Inbox(), { prompt: 'go' }),
    ).rejects.toThrow(/untilSettled reads one inbox/)
    await sessions.close()
  })
})

describe('the sessions tool', () => {
  it('is offered only with a helper', async () => {
    expect(worldTools(parent).map((t) => t.name)).not.toContain('sessions')
    const sessions = helper(new Scripted({}))
    const tool = worldTools(parent, { sessions }).find((t) => t.name === 'sessions')
    expect(tool?.description).toMatch(/^Delegate work to a fork of this session/)
    expect(tool?.description).toContain('action="pin"')
    expect(tool?.description).toContain('A wait can end early')
    expect(tool?.description).toContain('normally commits')
    expect(tool?.description).toContain('full branch name')
    expect(tool?.parameters).toMatchObject({ required: ['action'] })
    await sessions.close()
  })

  it('asks, lists, collects, pins and cancels', async () => {
    const runner = new Held()
    const sessions = helper(runner)
    const tool = sessionsTool(sessions)
    const asked = await tool.call({
      action: 'ask',
      task: '# Find the rates\nall of them',
      name: 'scout',
    })
    expect(asked).toEqual({
      text: 'delegated to analyst.scout (call t1): Find the rates\nthe answer arrives on a later turn; `sessions list` shows progress and `sessions result analyst.scout` collects it.',
      images: [],
      isError: false,
    })
    expect((await tool.call({ action: 'list' })).text).toBe(
      '1 job(s):\n  analyst.scout  running  Find the rates  (no answer yet)',
    )
    expect((await tool.call({ action: 'result', name: 'scout' })).text).toMatch(
      /^job 'analyst\.scout' is still running/,
    )
    runner.release()
    await idle(sessions)
    const ref = (await sessions.result('scout')).ref
    const result = await tool.call({ action: 'result', name: 'scout' })
    expect(result.text).toBe(
      `did # Find the rates\nall of them\n\n-- analyst.scout answered at ${ref}\nit changed no files; its answer is the whole result.`,
    )
    expect((await tool.call({ action: 'pin', name: 'scout' })).text).toBe(
      'analyst.scout pinned: the retention sweep will leave its branch alone from now on.',
    )
    expect((await tool.call({ action: 'cancel', name: 'scout' })).text).toBe(
      'analyst.scout had already finished (answered); nothing to stop.',
    )
    expect((await tool.call({ action: 'list' })).text).toBe(
      '1 job(s):\n  analyst.scout  answered  Find the rates  (0 path(s); sessions result analyst.scout) [pinned]',
    )
    await sessions.close()
  })

  it('resume is the ask that continues a delegate', async () => {
    const sessions = helper(new Scripted({}))
    const tool = sessionsTool(sessions)
    await tool.call({ action: 'ask', task: 'one', name: 'editor', wait: true })
    const again = await tool.call({ action: 'resume', name: 'editor', task: 'two', wait: true })
    expect(again.text).toMatch(/^done\n\n-- analyst\.editor answered/)
    expect((await sessions.list())[0]?.task).toBe('two')
    await sessions.close()
  })

  it('runs an ask on the runner the call brings', async () => {
    const own = new Scripted({}, 'the helper’s')
    const brought = new Scripted({}, 'the call’s')
    const sessions = helper(own)
    const tool = worldTools(parent, { sessions, runner: brought }).find(
      (t) => t.name === 'sessions',
    )
    const asked = await tool?.call({ action: 'ask', task: 'one', name: 'a', wait: true })
    expect(asked?.text).toMatch(/^the call’s\n/)
    await runAction(sessions, { action: 'resume', name: 'a', task: 'two', wait: true })
    expect(await runAction(sessions, { action: 'result', name: 'a' })).toMatch(/^the helper’s\n/)
    expect([own.seen.length, brought.seen.length]).toEqual([1, 1])
    await sessions.close()
  })

  it('stops waiting when the call’s turn ends, and the delegate runs on', async () => {
    const runner = new Held()
    const sessions = helper(runner)
    const tool = sessionsTool(sessions)
    const turn = new AbortController()
    const waiting = tool.call(
      { action: 'ask', task: 'slow', name: 'slow', wait: true },
      { signal: turn.signal },
    )
    await until(() => runner.started.length === 1)
    turn.abort(new Error('the turn ended'))
    await expect(waiting).rejects.toThrow('the turn ended')
    expect((await sessions.list())[0]?.status).toBe('running')
    runner.release()
    await idle(sessions)
    // its answer comes back as an ask's without wait does: as a note
    expect((await answerNotes(sessions)).map((n) => n.text.split('\n')[0])).toEqual(['did slow'])
    await sessions.close()
  })

  it('says what an ask cannot do, as an error result', async () => {
    const sessions = helper(new Scripted({}))
    const tool = sessionsTool(sessions)
    expect(await tool.call({ action: 'ask' })).toMatchObject({
      text: 'sessions ask needs a task: what should the delegate do?',
      isError: true,
    })
    expect(await tool.call({ action: 'result' })).toMatchObject({ isError: true })
    expect(await tool.call({ action: 'keep', name: 'x' })).toMatchObject({
      text: expect.stringMatching(
        /^unknown action 'keep' — sessions takes ask, list, result, cancel or pin/,
      ),
      isError: true,
    })
    expect(await tool.call({ action: 'ask', task: 'x', fork_from: 'nowhere' })).toMatchObject({
      text: expect.stringMatching(/^sessions ask failed: nothing named 'nowhere'/),
      isError: true,
    })
    expect(await tool.call({ action: 'ask', task: 'x', paths: 7 })).toMatchObject({
      text: expect.stringMatching(/^sessions ask failed: paths must be a list/),
      isError: true,
    })
    await sessions.close()
  })

  it('takes paths as a list, a JSON string, or one path', () => {
    expect(coercePaths(['a', '', 'b'])).toEqual(['a', 'b'])
    expect(coercePaths('["a", "b"]')).toEqual(['a', 'b'])
    expect(coercePaths(' report.md ')).toEqual(['report.md'])
    expect(coercePaths('')).toBeNull()
    expect(() => coercePaths('[oops')).toThrow(/JSON list/)
  })
})

describe('asking from code', () => {
  it('a host method declared withCall asks and waits inside the code call', async () => {
    if (!existsSync(fileURLToPath(WORKER))) throw new Error('build @agex-ts/world first')
    const ws = await store.open('coder', {
      profile: {
        code: { worker: { target: 'node', url: WORKER } },
        hostObjects: {
          team: {
            ask: withCall(async (call, task: string) => {
              if (call === undefined) throw new Error('only from code')
              const sessions = Sessions.of(call.ws)
              if (sessions === null) throw new Error('no helper')
              return (await sessions.ask(task, { call, wait: true })).text
            }),
          },
        },
      },
    })
    const sessions = helper(new Scripted({ '/workspace/found.md': 'f\n' }, 'north is 4'), {}, ws)
    const out = await ws.runCode(`
      await fs.write('/workspace/before.md', 'b')
      return await team.ask('find north')
    `)
    expect(out.error).toBeNull()
    expect(out.value).toBe('north is 4')
    const [job] = await sessions.list()
    expect(await read(job?.name as string, '/workspace/before.md')).toBe('b')
    await sessions.close()
    await ws.close()
  })
})

describe('an expired job', () => {
  it('reads as expired, and refuses result and pin', async () => {
    const sessions = helper(new Scripted({}))
    const answer = await sessions.ask('go', { name: 'scout', wait: true })
    await sessions.calls.records.change((rows) => {
      const child = rows.children.get(answer.branch as string)
      if (child !== undefined) rows.children.set(child.name, { ...child, expired: true })
      return { result: undefined }
    })
    expect((await sessions.list())[0]?.status).toBe('expired')
    await expect(sessions.result('scout')).rejects.toThrow(BranchExpiredError)
    await expect(sessions.pin('scout')).rejects.toThrow(/expired/)
    await expect(sessions.ask('again', { resume: 'scout' })).rejects.toThrow(BranchExpiredError)
    await sessions.close()
  })
})

describe('jobs read from a call table', () => {
  /** A helper on the session's table in the store, the one every tab
   *  shares. */
  function shared(runner: SessionRunner, ws: Workspace = parent): Sessions {
    return new Sessions(ws, runner, {
      inbox: ws.inbox(),
      calls: store.calls(ws.session, { liveness: null }),
    })
  }

  it('reads a session’s delegates from the store alone, as list() does', async () => {
    const first = shared(new Scripted({}, 'found it'))
    const answer = await first.ask('look', { wait: true })
    await first.close()
    first.calls.close()
    await parent.close()

    const table = store.calls('analyst', { liveness: null })
    const seen = await jobs(table)
    table.close()
    expect(seen.map((job) => [job.name, job.status])).toEqual([[answer.branch, 'answered']])
    const ws = await store.open('analyst')
    const second = shared(new Scripted({}), ws)
    expect(await second.list()).toEqual(seen)
    await second.close()
    second.calls.close()
    await ws.close()
  })

  it('keeps a full reply across reopen while bounding previews and releasing the body at sweep', async () => {
    const text = `${'α🙂"quoted"\n'.repeat(40000)}END\n\n`
    const first = shared(new Scripted({}, text))
    const job = await first.ask('write', { name: 'large' })
    await idle(first)
    const [note] = await first.inbox.pending()
    expect(note?.text).toContain('Preview shortened')
    expect(note?.answer?.text).not.toContain('END')
    const id = (await first.list())[0]?.call
    if (!id) throw Error('no output row')
    expect((await first.calls.output(id))?.length).toBeLessThanOrEqual(256 * 1024)
    await first.close()
    first.calls.close()

    const second = shared(new Scripted({}))
    try {
      expect((await second.result(job.name)).text).toBe(text)
      const tool = new Toolset(parent, {
        sessions: second,
        sessionsInterface: 'terminal',
      }).tools.find((t) => t.name === 'terminal')
      expect(
        (await tool?.call({ command: 'ws-sessions result --raw large | cat > copy' }))?.isError,
      ).toBe(false)
      expect(await parent.files.readText('copy')).toBe(text)
      expect(await second.inbox.pending()).toEqual([])
      await age(second, job.name, LONG_AGO)
      expect(await second.calls.sweep(IDLE)).toEqual([job.name])
      expect((await second.calls.records.outputs([id])).size).toBe(0)
    } finally {
      await second.close()
      second.calls.close()
    }
  })

  it('counts a job’s idle time from its run’s end', async () => {
    let now = 1_000
    const runner: SessionRunner = {
      async run() {
        now = 5_000
        return 'done'
      },
    }
    const sessions = helper(runner, { now: () => now })
    const answer = await sessions.ask('go', { wait: true })
    const child = (await sessions.calls.children()).get(answer.branch as string)
    const [job] = await jobs(sessions.calls)
    expect(child?.touched).toBe(1_000)
    expect(job).toMatchObject({ started: 1_000, finished: 5_000, touched: 5_000 })
    expect(await sessions.list()).toEqual([job])
    await sessions.close()
  })

  it('reads a job with no run left as started when it was last dealt with', async () => {
    const table = new CallTable()
    await table.records.change((rows) => {
      rows.children.set('s.kid', {
        name: 's.kid',
        base: null,
        source: null,
        origin: null,
        pinned: false,
        touched: 42,
        expired: true,
        run: null,
        scope: null,
        unsaid: false,
      })
      return { result: undefined }
    })
    const [job] = await jobs(table)
    expect(job).toMatchObject({ status: 'expired', started: 42, touched: 42, call: null })
  })

  it('leaves out a child an edit unsaid unless asked to keep it', async () => {
    const sessions = helper(new Scripted({}))
    const one = await parent.turn('r1')
    const answer = await sessions.ask('go', { name: 'scout', wait: true })
    await one.end('completed')
    await sessions.ask('more', { name: 'later', wait: true })
    await sessions.calls.unsay(['r1'])

    expect((await jobs(sessions.calls)).map((job) => job.name)).toEqual(['analyst.later'])
    expect(await sessions.list()).toEqual(await jobs(sessions.calls))
    const kept = await jobs(sessions.calls, { unsaid: true })
    expect(kept.map((job) => [job.name, job.task, job.status])).toEqual([
      [answer.branch, 'go', 'answered'],
      ['analyst.later', 'more', 'answered'],
    ])
    await sessions.close()
  })
})

/** Rewind when job `name` was last in use: its child's record and the
 *  end of its latest run, both `ms` ago. A sweep measures idleness from
 *  the later of the two. */
async function age(sessions: Sessions, name: string, ms: number): Promise<void> {
  const then = Date.now() - ms
  await sessions.calls.records.change((rows) => {
    const child = rows.children.get(name)
    if (child !== undefined) rows.children.set(name, { ...child, touched: then })
    const row = latestRun(rows, name)
    if (row !== null && row.finished !== null) rows.calls.set(row.id, { ...row, finished: then })
    return { result: undefined }
  })
}

const IDLE = { idle: 60_000 }
const LONG_AGO = 120_000

describe('the retention sweep', () => {
  it('takes a finished, unpinned job past idle; the job stays and says why', async () => {
    const sessions = helper(new Scripted({ '/workspace/notes.md': 'notes\n' }))
    const name = (await sessions.ask('write notes', { wait: true })).branch as string
    expect(await store.sessions()).toContain(name)
    await age(sessions, name, LONG_AGO)

    expect(await sessions.calls.sweep(IDLE)).toEqual([name])
    expect(await store.sessions()).not.toContain(name)
    const [job] = await sessions.list()
    expect(job?.status).toBe('expired')
    expect(job?.finished).not.toBeNull() // when the run ended, not when it went
    await expect(sessions.result(name)).rejects.toThrow(/sessions ask/)
    await sessions.close()
  })

  it('spares a pinned job', async () => {
    const sessions = helper(new Scripted({}))
    const name = (await sessions.ask('write notes', { wait: true })).branch as string
    await sessions.pin(name)
    await age(sessions, name, LONG_AGO)

    expect(await sessions.calls.sweep(IDLE)).toEqual([])
    expect(await store.sessions()).toContain(name)
    expect((await sessions.result(name)).text).toBe('done')
    await sessions.close()
  })

  it('leaves a running job, whatever the clock says', async () => {
    const runner = new Held()
    const sessions = helper(runner)
    const job = await sessions.ask('go')
    await until(() => runner.started.length === 1)
    await age(sessions, job.name, LONG_AGO)

    expect(await sessions.calls.sweep(IDLE)).toEqual([])
    expect(await store.sessions()).toContain(job.name)
    runner.release()
    await sessions.close()
  })

  it('leaves the idle clock alone on a read', async () => {
    const sessions = helper(new Scripted({}))
    const name = (await sessions.ask('write notes', { wait: true })).branch as string
    await age(sessions, name, LONG_AGO)
    await sessions.result(name)

    expect(await sessions.calls.sweep(IDLE)).toEqual([name])
    await sessions.close()
  })

  it('refuses a pin afterwards, and an un-pin changes nothing', async () => {
    const sessions = helper(new Scripted({}))
    const name = (await sessions.ask('write notes', { wait: true })).branch as string
    await age(sessions, name, LONG_AGO)
    await sessions.calls.sweep(IDLE)

    await expect(sessions.pin(name)).rejects.toThrow(/already swept/)
    expect((await sessions.list())[0]?.pinned).toBe(false)
    const job = await sessions.pin(name, { pinned: false })
    expect(job.status).toBe('expired')
    expect(job.pinned).toBe(false)
    await sessions.close()
  })

  it('takes a job again once it is un-pinned and idle from then', async () => {
    const sessions = helper(new Scripted({}))
    const name = (await sessions.ask('write notes', { wait: true })).branch as string
    await sessions.pin(name)
    await age(sessions, name, LONG_AGO)
    expect(await sessions.calls.sweep(IDLE)).toEqual([])

    const job = await sessions.pin(name, { pinned: false })
    expect(job.pinned).toBe(false)
    expect(await sessions.calls.sweep(IDLE)).toEqual([]) // touched just now

    await age(sessions, name, LONG_AGO)
    expect(await sessions.calls.sweep(IDLE)).toEqual([name])
    await sessions.close()
  })

  it('leaves a spared job to the next sweep, unflagged', async () => {
    const sessions = helper(new Scripted({}))
    const first = (await sessions.ask('one', { name: 'beta', wait: true })).branch as string
    const second = (await sessions.ask('two', { name: 'alpha', wait: true })).branch as string
    for (const name of [first, second]) await age(sessions, name, LONG_AGO)

    expect(await sessions.calls.sweep({ ...IDLE, spare: [first] })).toEqual([second])
    expect(await store.sessions()).toContain(first)
    const jobs = new Map((await sessions.list()).map((job) => [job.name, job]))
    expect(jobs.get(first)?.status).not.toBe('expired')
    expect(jobs.get(first)?.pinned).toBe(false)

    expect(await sessions.calls.sweep(IDLE)).toEqual([first])
    await sessions.close()
  })

  it('takes spared names in full: one name or a list, unknown ones ignored', async () => {
    const sessions = helper(new Scripted({}))
    const name = (await sessions.ask('write notes', { name: 'backend', wait: true }))
      .branch as string
    expect(name).toBe('analyst.backend')
    await age(sessions, name, LONG_AGO)

    expect(await sessions.calls.sweep({ ...IDLE, spare: [name, 'nobody'] })).toEqual([])
    expect(await sessions.calls.sweep({ ...IDLE, spare: name })).toEqual([])
    expect(await sessions.calls.sweep(IDLE)).toEqual([name])
    await sessions.close()
  })

  it('refuses a resume of what it took, and the fork point still answers', async () => {
    const sessions = helper(new Scripted({}))
    const name = (await sessions.ask('write notes', { wait: true })).branch as string
    const base = await sessions.base(name)
    await age(sessions, name, LONG_AGO)
    await sessions.calls.sweep(IDLE)

    await expect(sessions.ask('more notes', { resume: name })).rejects.toThrow(/nothing to resume/)
    expect(await sessions.base(name)).toBe(base)
    await sessions.close()
  })

  it('returns every name it took, sorted', async () => {
    const sessions = helper(new Scripted({}))
    const first = (await sessions.ask('one', { name: 'beta', wait: true })).branch as string
    const second = (await sessions.ask('two', { name: 'alpha', wait: true })).branch as string
    const third = (await sessions.ask('three', { name: 'gamma', wait: true })).branch as string
    for (const name of [first, second]) await age(sessions, name, LONG_AGO)

    expect(await sessions.calls.sweep(IDLE)).toEqual([second, first])
    expect(await store.sessions()).toContain(third)
    await sessions.close()
  })

  it('takes only what the table records, not what a name looks like', async () => {
    const sessions = helper(new Scripted({}))
    const name = (await sessions.ask('write notes', { wait: true })).branch as string
    await (await store.fork(name, `${name}.finch`)).close()
    const beside = await store.open(`${name}-notes`)
    await beside.files.write('/workspace/mine.md', "a human's\n")
    await beside.index.commit('mine')
    await beside.close()

    await age(sessions, name, LONG_AGO)
    expect(await sessions.calls.sweep(IDLE)).toEqual([name])
    const left = await store.sessions()
    expect(left).not.toContain(name)
    expect(left).toContain(`${name}.finch`)
    expect(left).toContain(`${name}-notes`)
    await sessions.close()
  })

  it('leaves an expired job alone the next time', async () => {
    const sessions = helper(new Scripted({}))
    const name = (await sessions.ask('write notes', { wait: true })).branch as string
    await age(sessions, name, LONG_AGO)
    expect(await sessions.calls.sweep(IDLE)).toEqual([name])
    await age(sessions, name, LONG_AGO)
    expect(await sessions.calls.sweep(IDLE)).toEqual([])
    await sessions.close()
  })

  it('reads as expired through the tool, in prose', async () => {
    const sessions = helper(new Scripted({}))
    const name = (await sessions.ask('write notes', { wait: true })).branch as string
    await age(sessions, name, LONG_AGO)
    await sessions.calls.sweep(IDLE)

    expect(renderJobs(await sessions.list())).toContain('expired')
    const text = await runAction(sessions, { action: 'result', name })
    expect(text).toContain('expired')
    expect(text).toContain('sessions ask')
    await sessions.close()
  })

  it('takes a held call’s scratch session and an idle delegate in one go', async () => {
    const sessions = helper(new Scripted({}))
    const name = (await sessions.ask('write notes', { wait: true })).branch as string
    await age(sessions, name, LONG_AGO)
    await (await store.fork('analyst', 'analyst.call-t9')).close()
    const then = Date.now() - LONG_AGO
    await sessions.calls.records.change((rows) => {
      rows.calls.set('t9', {
        ...NOT_A_RUN,
        id: 't9',
        tool: 'run_ts',
        summary: 'print(1)',
        state: 'held',
        started: then,
        finished: then,
        error: false,
        commit: null,
        fork: 'analyst.call-t9',
        owner: sessions.calls.owner,
        locked: false,
        beat: then,
        killRequested: false,
        landing: false,
        detached: false,
        noted: false,
        heard: false,
        scope: null,
        run: null,
        quiet: false,
      })
      return { result: undefined }
    })

    expect(await sessions.calls.sweep(IDLE)).toEqual([name, 'analyst.call-t9'].sort())
    expect(await store.sessions()).not.toContain('analyst.call-t9')
    expect((await sessions.calls.get('t9')).fork).toBeNull()
    expect(await store.sessions()).not.toContain(name)
    await sessions.close()
  })

  it('leaves a delegate its runner still holds', async () => {
    const sessions = helper(new Scripted({}))
    const name = (await sessions.ask('write notes', { wait: true })).branch as string
    await age(sessions, name, LONG_AGO)
    const job = (await sessions.list())[0] as Job
    const live = sessions.calls.adopt(job.call as string, () => {})
    try {
      expect(await sessions.calls.sweep(IDLE)).toEqual([])
    } finally {
      live.forget()
    }
    expect(await sessions.calls.sweep(IDLE)).toEqual([name])
    await sessions.close()
  })

  it('puts the record back when the delete fails, and throws', async () => {
    const sessions = helper(new Scripted({}))
    const name = (await sessions.ask('write notes', { wait: true })).branch as string
    await age(sessions, name, LONG_AGO)
    vi.spyOn(store, 'delete').mockRejectedValueOnce(new Error('disk full'))

    await expect(sessions.calls.sweep(IDLE)).rejects.toThrow('disk full')
    expect((await sessions.list())[0]?.status).not.toBe('expired')
    expect(await store.sessions()).toContain(name)
    expect(await sessions.calls.sweep(IDLE)).toEqual([name])
    await sessions.close()
  })

  it('leaves a job whose answer a turn began reading as the sweep went', async () => {
    const sessions = helper(new Scripted({}))
    const job = await sessions.ask('polish', { name: 'scout' })
    await idle(sessions)
    await age(sessions, job.name, LONG_AGO)
    const inbox = sessions.inbox
    const withdrawAll = inbox._withdrawAll.bind(inbox)
    vi.spyOn(inbox, '_withdrawAll').mockImplementationOnce(async (ids) => {
      await inbox.drain() // a turn starts reading after the sweep looked
      return withdrawAll(ids)
    })

    expect(await sessions.calls.sweep(IDLE)).toEqual([])
    expect(await store.sessions()).toContain(job.name)
    expect((await sessions.list())[0]?.status).toBe('answered')
    expect(await inbox.delivered()).toHaveLength(1)
    await inbox.settle()
    expect(await sessions.calls.sweep(IDLE)).toEqual([job.name])
    await sessions.close()
  })

  it('counts a branch already gone as swept, and sweeps the rest', async () => {
    const sessions = helper(new Scripted({}))
    const first = (await sessions.ask('one', { name: 'alpha', wait: true })).branch as string
    const second = (await sessions.ask('two', { name: 'beta', wait: true })).branch as string
    for (const name of [first, second]) await age(sessions, name, LONG_AGO)
    await store.delete(first)

    expect(await sessions.calls.sweep(IDLE)).toEqual([first, second])
    expect((await sessions.list()).map((job) => job.status)).toEqual(['expired', 'expired'])
    expect(await sessions.calls.sweep(IDLE)).toEqual([])
    await sessions.close()
  })

  it('keeps a child expired when the delete failed after its branch went', async () => {
    const sessions = helper(new Scripted({}))
    const name = (await sessions.ask('write notes', { wait: true })).branch as string
    await age(sessions, name, LONG_AGO)
    const remove = store.delete.bind(store)
    vi.spyOn(store, 'delete').mockImplementationOnce(async (names) => {
      await remove(names)
      throw new Error('dropping its calls failed')
    })

    await expect(sessions.calls.sweep(IDLE)).rejects.toThrow('dropping its calls failed')
    expect(await store.sessions()).not.toContain(name)
    expect((await sessions.list())[0]?.status).toBe('expired')
    expect(await sessions.calls.sweep(IDLE)).toEqual([])
    await sessions.close()
  })

  it('waits until the agent is told of a run', async () => {
    const sessions = helper(new Scripted({}))
    const name = (await sessions.ask('write notes', { wait: true })).branch as string
    await idle(sessions)
    await sessions.calls.records.change((rows) => {
      const run = latestRun(rows, name)
      if (run !== null) rows.calls.set(run.id, { ...run, noted: false })
      return { result: undefined }
    })
    vi.spyOn(sessions.calls, 'reconcile').mockResolvedValue(false)
    await age(sessions, name, LONG_AGO)

    expect(await sessions.calls.sweep(IDLE)).toEqual([])
    expect(await store.sessions()).toContain(name)
    await sessions.close()
  })

  it('withdraws the answer it expires', async () => {
    const sessions = helper(new Scripted({}))
    const job = await sessions.ask('polish', { name: 'scout' })
    await idle(sessions)
    await age(sessions, job.name, LONG_AGO)

    expect(await sessions.calls.sweep(IDLE)).toEqual([job.name])
    expect(await sessions.inbox.pending()).toEqual([])
    await sessions.close()
  })

  it('withdraws every run’s answer, and drops their outputs', async () => {
    const sessions = helper(new Scripted({}))
    const job = await sessions.ask('polish', { name: 'scout' })
    await idle(sessions)
    await sessions.ask('and the docs', { resume: job.name })
    await idle(sessions)
    expect(await answerNotes(sessions)).toHaveLength(2)
    const runs = childRuns(await sessions.calls.records.rows(), job.name)
    await age(sessions, job.name, LONG_AGO)

    expect(await sessions.calls.sweep(IDLE)).toEqual([job.name])
    expect(await sessions.inbox.pending()).toEqual([])
    expect((await sessions.calls.records.outputs(runs.map((r) => r.id))).size).toBe(0)
    await sessions.close()
  })

  it('leaves a job whose earlier answer a turn is reading', async () => {
    const sessions = helper(new Scripted({}))
    const job = await sessions.ask('polish', { name: 'scout' })
    await idle(sessions)
    await sessions.inbox.drain() // a turn is reading the first answer
    await sessions.ask('and the docs', { resume: job.name })
    await idle(sessions)
    await age(sessions, job.name, LONG_AGO)

    expect(await sessions.calls.sweep(IDLE)).toEqual([])
    expect(await answerNotes(sessions)).toHaveLength(1) // the later answer stays too
    await sessions.inbox.settle()
    await sessions.close()
  })

  it('leaves a job while its answer is being read, and takes it once the turn ends', async () => {
    const sessions = helper(new Scripted({}))
    const job = await sessions.ask('polish', { name: 'scout' })
    await idle(sessions)
    await age(sessions, job.name, LONG_AGO)
    await sessions.inbox.drain() // a turn is reading it now

    expect(await sessions.calls.sweep(IDLE)).toEqual([])
    await sessions.inbox.settle() // the turn ends
    expect(await sessions.calls.sweep(IDLE)).toEqual([job.name])
    await sessions.close()
  })
})

describe('a wait that ends early', () => {
  /** The `sessions` tool of a toolset over the parent, whose inbox is
   *  the helper's: the one the person's notes come to. */
  function waiting(sessions: Sessions, opts: { waitLimit?: number; wakes?: boolean } = {}) {
    const set = new Toolset(parent, { inbox: sessions.inbox, sessions, detach: 50, ...opts })
    const tool = set.tools.find((t) => t.name === 'sessions')
    if (tool === undefined) throw new Error('no sessions tool')
    return tool
  }

  it('gives the turn back once a note from the person has waited, and the delegate runs on', async () => {
    const runner = new Held()
    const sessions = helper(runner)
    const out = waiting(sessions).call({ action: 'ask', task: 'slow', name: 'slow', wait: true })
    await until(() => runner.started.length === 1)
    await sessions.inbox.put('a question for you')
    const [name] = runner.started
    expect((await out).text).toMatch(
      new RegExp(
        `^delegated to ${name} \\(call t1\\): slow\n\\[stopped waiting for it after \\d+\\.\\d s, as a note for you came in\\. ${name} goes on working \\(ws-ps kill t1 stops it\\), and its answer arrives as a note when it lands: don't assume what it says\\.\\]$`,
      ),
    )
    expect((await sessions.list())[0]?.status).toBe('running')
    runner.release()
    await idle(sessions)
    expect((await answerNotes(sessions)).map((n) => n.text.split('\n')[0])).toEqual(['did slow'])
    await sessions.close()
  })

  it('gives the turn back at the wait limit, or once its turn is stopped', async () => {
    const runner = new Held()
    const sessions = helper(runner)
    const limited = waiting(sessions, { waitLimit: 100 })
    expect((await limited.call({ action: 'ask', task: 'one', wait: true })).text).toMatch(
      /\[stopped waiting for it after \d+\.\d s, the longest a wait lasts here\. /,
    )
    const turn = new AbortController()
    const stopped = waiting(sessions).call(
      { action: 'ask', task: 'two', wait: true },
      { signal: turn.signal },
    )
    await until(() => runner.started.length === 2)
    turn.abort(new Error('the turn ended'))
    expect((await stopped).text).toMatch(
      /\[stopped waiting for it after \d+\.\d s: the run was cancelled\. /,
    )
    runner.release()
    runner.release()
    await idle(sessions)
    await sessions.close()
  })

  it('ends early too for an embedder’s tool that wraps the sessions tool', async () => {
    const runner = new Held()
    const sessions = helper(runner)
    const base = sessionsTool(sessions)
    const own: Tool = {
      ...base,
      description: 'my sessions',
      call: (args, call) => base.call(args, call),
    }
    const set = new Toolset(parent, {
      inbox: sessions.inbox,
      detach: 50,
      wakes: true,
      extra: [own],
    })
    const tool = set.tools.find((t) => t.name === 'sessions')
    expect(tool?.description).toBe('my sessions')
    const out = tool?.call({ action: 'ask', task: 'slow', wait: true })
    await until(() => runner.started.length === 1)
    await sessions.inbox.put('a question for you')
    const text = (await out)?.text ?? ''
    expect(text).toMatch(/\[stopped waiting for it after \d+\.\d s, as a note for you came in\. /)
    expect(text.endsWith(`${WAKE_HINT}]`)).toBe(true)
    runner.release()
    await idle(sessions)
    await sessions.close()
  })

  it('returns the answer that comes first', async () => {
    const sessions = helper(new Scripted({ '/workspace/a.md': 'a\n' }, 'all done'))
    const out = await waiting(sessions).call({ action: 'ask', task: 'quick', wait: true })
    expect(out.text).toMatch(/^all done\n/)
    await sessions.close()
  })

  it('a resumed delegate reads as sent, and wakes tells the agent to end its turn', async () => {
    const runner = new Held()
    const sessions = helper(runner)
    const tool = waiting(sessions, { waitLimit: 100, wakes: true })
    const sent = await tool.call({ action: 'ask', task: 'first', name: 'a' })
    expect(sent.text.endsWith(` collects it. ${WAKE_HINT}`)).toBe(true)
    runner.release()
    await idle(sessions)
    const out = await tool.call({ action: 'resume', name: 'a', task: 'second', wait: true })
    expect(out.text).toMatch(/^sent to \S+ \(call t2\): second\n\[stopped waiting for it after /)
    expect(out.text.endsWith(`don't assume what it says. ${WAKE_HINT}]`)).toBe(true)
    runner.release()
    await idle(sessions)
    await sessions.close()
  })
})
