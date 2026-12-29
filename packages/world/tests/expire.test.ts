/**
 * `store.expire`: old commits keep their log entry and lose what they
 * held, but for those something still points at. What `ws-git` prints
 * for one is nontainer's, held by its corpus.
 */

import { type KVStore, MemoryRemote, ROOT_COMMIT, pullBranch, pushBranch } from '@agex-ts/kvgit'
import { beforeEach, describe, expect, it } from 'vitest'
import {
  CommitExpiredError,
  LandConflictError,
  NeutralTraces,
  Sessions,
  Store,
  UnknownRefError,
  type Workspace,
  wsGit,
} from '../src/index'
import { newKV } from './backends'

const DAY = 24 * 3600

let kv: KVStore
let store: Store
let now: number

/** The time, a moment later at each look. */
const tick = () => {
  now += 0.001
  return now
}

beforeEach(async () => {
  kv = await newKV()
  now = 1_700_000_000
  store = await Store.open(kv, {
    now: tick,
    traces: { neutral: new NeutralTraces() },
  })
})

/** One commit per text, oldest first. */
async function write(ws: Workspace, texts: string, path = 'a.txt'): Promise<string[]> {
  const out: string[] = []
  for (const text of texts) {
    await ws.files.write(path, text)
    out.push(ws.head)
  }
  return out
}

/** A session's expired commits, by id. */
async function expired(session: string): Promise<Set<string>> {
  const out = new Set<string>()
  for await (const c of store.repo.log({ branch: session })) if (c.expired) out.add(c.hash)
  return out
}

const all = { olderThan: 0, minAge: 0 }

describe('store.expire', () => {
  it('keeps an old commit in the log and removes what it held', async () => {
    const ws = await store.open('main')
    const [first, , third] = (await write(ws, 'abcd')) as [string, string, string]
    expect(await store.expire(all)).toBeGreaterThan(0)

    const log = await ws.log()
    expect(log.map((c) => c.hash)).toContain(first)
    expect(log.find((c) => c.hash === first)).toMatchObject({ expired: true })
    expect(log.find((c) => c.hash === third)).toMatchObject({ expired: false })
    expect(await ws.files.readText('a.txt')).toBe('d')

    const gone = `commit ${first.slice(0, 7)} has expired: only its log entry is left`
    const refused = [
      () => store.resolve(`main@${first}`),
      () => ws.diff(first),
      () => ws.checkout(first),
      () => ws.checkout(first, { paths: ['a.txt'] }),
      () => ws.tags.add('v1', { at: first }),
      () => ws.fork('copy', { at: first }),
      () => ws.revert(first),
      () => ws.cherryPick(`main@${first}`),
      () => ws.land(`main@${first}`, `main@${third}`),
      () => store.scratch(`main@${first}`, 'main.scratch'),
    ]
    for (const ask of refused) {
      const error = await ask().then(
        () => null,
        (e: unknown) => e,
      )
      expect([String(ask), error]).toEqual([String(ask), expect.any(CommitExpiredError)])
      expect(error).toBeInstanceOf(UnknownRefError)
      expect(error).not.toBeInstanceOf(LandConflictError)
      expect((error as Error).message).toBe(gone)
    }
    expect(await store.sessions()).toEqual(['main'])
  })

  it('leaves every state the session was in within the time', async () => {
    const ws = await store.open('main')
    const [a, b] = (await write(ws, 'ab')) as [string, string]
    now += 5 * DAY
    const [c] = (await write(ws, 'c')) as [string]
    now += 5 * DAY
    const [d] = (await write(ws, 'd')) as [string]
    now += DAY
    await store.expire({ olderThan: 7 * DAY })
    const gone = await expired('main')
    expect(gone.has(a)).toBe(true)
    // The session was at b until c, six days ago.
    for (const hash of [b, c, d]) expect(gone.has(hash)).toBe(false)
  })

  it('takes every spelling of a commit to keep, for one call', async () => {
    const ws = await store.open('main')
    const [a, b, c, d] = (await write(ws, 'abcdefg')) as [string, string, string, string]
    await store.expire({ ...all, keep: [`main@${a}`, `main@${b.slice(0, 9)}`, c] })
    const gone = await expired('main')
    for (const hash of [a, b, c]) expect(gone.has(hash)).toBe(false)
    expect(gone.has(d)).toBe(true)
    await store.expire(all)
    expect((await expired('main')).has(a)).toBe(true)
  })

  it('passes over a kept commit that is gone, and refuses a word that names none', async () => {
    const ws = await store.open('main')
    const [first] = (await write(ws, 'abcd')) as [string]
    await store.expire(all)
    const gone = [`main@${first}`, `deleted@${first.slice(0, 7)}`, 'main@0123456', '0'.repeat(40)]
    await store.expire({ ...all, keep: gone })
    for (const word of ['main', 'main@v1', first.slice(0, 7), '']) {
      await expect(store.expire({ ...all, keep: [word] })).rejects.toThrow(TypeError)
    }
    await expect(store.expire({ ...all, keep: `main@${first}` })).rejects.toThrow(/takes a list/)
    for (const olderThan of [-1, Number.NaN, '7d', null, undefined]) {
      await expect(store.expire({ olderThan: olderThan as number })).rejects.toThrow(TypeError)
    }
  })

  it('leaves tags of a session and of the store whole', async () => {
    const ws = await store.open('main')
    await write(ws, '1')
    await ws.tags.add('mine')
    await write(ws, '2')
    await store.tags.add(ws, 'ours')
    await write(ws, '345')
    await store.expire(all)
    const mine = await store.resolve('main@mine')
    expect(await mine.files.readText('a.txt')).toBe('1')
    const ours = await store.tags.at('ours')
    expect(await ours.files.readText('a.txt')).toBe('2')
  })

  it("leaves a delegate's fork point and answer whole", async () => {
    const seen: string[] = []
    const run = async (session: string, task: string) => {
      const child = await store.open(session)
      seen.push(await child.files.readText('a.txt'))
      await child.files.write('answer.txt', task)
      await child.index.commit(task)
      await child.close()
      return task
    }
    const other = await store.open('other')
    const [point] = (await write(other, 'slm')) as [string]
    const ws = await store.open('home')
    const helper = new Sessions(ws, { run }, { inbox: ws.inbox(), calls: store.calls('home') })
    const job = await helper.ask('look', { name: 'fix', forkFrom: `other@${point}`, wait: true })
    const branch = (await store.sessions()).find((name) => name.endsWith('.fix')) as string
    const child = await store.open(branch)
    const answered = (job.ref as string).slice(-40)
    for (const text of 'pqr') {
      await write(child, text, 'after.txt')
      await child.index.commit(text)
    }
    await write(ws, 'xyz')
    await write(other, 'xyz')
    for (let i = 0; i < 2; i++) await store.expire(all)

    expect((await expired('other')).has(point)).toBe(false)
    expect((await expired(branch)).has(answered)).toBe(false)
    expect((await child.diff(point, answered)).added).toContain('/workspace/answer.txt')
    const again = await helper.ask('again', { resume: 'fix', wait: true })
    expect(again.status).toBe('answered')
    expect(seen).toEqual(['s', 's'])
    const from = [...(await expired('home'))][0] as string
    await expect(helper.ask('late', { forkFrom: `home@${from}`, wait: true })).rejects.toThrow(
      /has expired/,
    )
  })

  it("leaves the whole history of what isn't a session's", async () => {
    // As kvsql keeps a database: rebuilt from every commit of its log.
    const { repo } = store
    const log = async (branch: string, entries: string) => {
      await repo.branches.create(branch, ROOT_COMMIT)
      const wt = await repo.worktree(branch)
      for (const entry of entries) {
        wt.set('entry', entry)
        await wt.commit()
      }
      return wt.head
    }
    const head = await log('db/app/1', 'abcdef')
    const old = await log('db/app/0', 'uvwxyz')
    await repo.tags.create('kvsql/checkpoint/app/3', old)
    await repo.branches.delete('db/app/0')
    const ws = await store.open('main')
    const [first] = (await write(ws, 'abcd')) as [string]
    for (let i = 0; i < 2; i++) await store.expire(all)

    expect((await expired('main')).has(first)).toBe(true)
    for (const [tip, entries] of [
      [head, 'fedcba'],
      [old, 'zyxwvu'],
    ] as const) {
      let read = ''
      for await (const c of repo.log({ commit: tip })) {
        read += (await (await repo.snapshot({ commit: c.hash })).get('entry')) ?? ''
      }
      expect(read).toBe(entries)
    }
  })

  it('leaves a tag another layer named with no session in the way', async () => {
    const ws = await store.open('main')
    await write(ws, 'ab')
    // `gone/x` looks like a session's tag, but no session is `gone`.
    await store.repo.tags.create('gone/x', ws.head)
    const at = ws.head
    await write(ws, 'cdef')
    await store.expire(all)
    const gone = await expired('main')
    for await (const c of store.repo.log({ commit: at })) expect(gone.has(c.hash)).toBe(false)
  })

  it("tells another layer's tag from a session's of the same name", async () => {
    // kvsql names its checkpoints `kvsql/checkpoint/...`.
    const { repo } = store
    const ws = await store.open('kvsql')
    const [first] = (await write(ws, 'ab')) as [string]
    await ws.tags.add('checkpoint/mine')
    await write(ws, 'cdef')
    await repo.branches.create('db/app/0', ROOT_COMMIT)
    const wt = await repo.worktree('db/app/0')
    for (const entry of 'uvwxyz') {
      wt.set('entry', entry)
      await wt.commit()
    }
    await repo.tags.create('kvsql/checkpoint/app/3', wt.head)
    await repo.branches.delete('db/app/0')
    await store.expire(all)
    for await (const c of repo.log({ commit: wt.head })) expect(c.expired).toBe(false)
    expect((await expired('kvsql')).has(first)).toBe(true)
  })

  describe('leaves ws-git working in a restored state', () => {
    const git = { profile: { commands: { 'ws-git': wsGit } } }

    /** Restore `ref`, then see that the agent's git still works there. */
    async function works(ws: Workspace, ref: string) {
      await ws.checkout(ref)
      for (const command of ['ws-git status', 'echo z > z.txt; ws-git commit -m z']) {
        const out = await ws.terminal(command)
        expect([command, out.stderr, out.exitCode]).toEqual([command, '', 0])
      }
    }

    it('at a tag, or a commit it was asked to keep', async () => {
      const ws = await store.open('main', git)
      let kept = ''
      for (const text of 'abcdefgh') {
        await write(ws, text)
        await ws.index.commit(text)
        if (text === 'b') await ws.tags.add('saved')
        if (text === 'd') kept = ws.head
      }
      await store.expire({ ...all, keep: [kept] })
      await works(ws, 'saved')
      await works(ws, kept)
    })

    it('at a recent state whose last ws-git commit is old', async () => {
      const ws = await store.open('main', git)
      await write(ws, '1')
      await ws.index.commit('one')
      now += 5 * DAY
      await write(ws, 'm', 'n.txt')
      const recent = ws.head
      now += 5 * DAY
      for (const text of 'xyz') {
        await write(ws, text)
        await ws.index.commit(text)
      }
      now += DAY
      await write(ws, 'n', 'n.txt')
      expect(await store.expire({ olderThan: 7 * DAY })).toBeGreaterThan(0)
      await works(ws, recent)
    })
  })

  it('sweeps what nothing reaches, past the minimum age', async () => {
    const ws = await store.open('gone')
    const head = (await write(ws, 'abc')).at(-1) as string
    await store.delete('gone')
    await store.expire({ olderThan: 7 * DAY })
    await store.repo.getCommit(head)
    await store.expire({ olderThan: 7 * DAY, minAge: 0 })
    await expect(store.repo.getCommit(head)).rejects.toThrow()
  })

  it('shows what is left of a run whose commits expired', async () => {
    const ws = await store.open('main')
    for (const id of ['r1', 'r2']) {
      const turn = await ws.turn(id, { harness: 'neutral' })
      await write(ws, 'abc')
      await turn.end('completed', { body: { id, status: 'completed', events: [] } })
    }
    await store.expire(all)
    const reader = await store.open('reader', { profile: { commands: { 'ws-git': wsGit } } })
    const index = await reader.terminal('ws-git show main:.trace/index.md')
    expect([index.exitCode, index.stderr]).toEqual([0, ''])
    expect(index.stdout).toMatch(/r1.*files:-/)
    const changed = await reader.terminal('ws-git show main:.trace/runs/001-r1/changed.md')
    expect(changed.stdout).toMatch(
      /Not all known: \d+ commits of the run can't be compared any more, since old files have expired\./,
    )
  })

  it("says why a tagged commit's change can't be shown", async () => {
    const git = { profile: { commands: { 'ws-git': wsGit } } }
    const ws = await store.open('main', git)
    const ids: string[] = []
    for (const text of 'abcd') {
      await write(ws, text)
      ids.push(await ws.index.commit(text))
      if (text === 'b') await store.tags.add(ws, 'v1')
    }
    await store.expire(all)
    const reader = await store.open('reader', git)
    const [first, second] = ids.map((id) => id.slice(0, 7)) as [string, string]
    const shown = await reader.terminal('ws-git show v1')
    expect(shown.stdout).toContain(
      `# what ${second} changed can't be read any more: the commit before it, ${first}, has expired\n# changed: /workspace/a.txt\n`,
    )
    expect((await reader.terminal('ws-git show v1:a.txt')).stdout).toBe('b')
  })

  describe('where a session that went back would merge from', () => {
    /** `main` merged `worker`, went back past it and moved on. */
    async function wentBack() {
      const main = await store.open('main', { profile: { commands: { 'ws-git': wsGit } } })
      await write(main, 'a')
      const base = main.head
      const worker = await main.fork('worker')
      await write(worker, 'w', 'w.txt')
      await main.merge('worker')
      await main.checkout(base)
      await write(main, 'xyz', 'mine.txt')
      await worker.close()
      return { main, base }
    }

    it('stays whole', async () => {
      const { main, base } = await wentBack()
      for (let i = 0; i < 2; i++) await store.expire(all)
      expect(await expired('main')).not.toContain(base)
      expect((await main.merge('worker')).autoMerged).toEqual(['/workspace/w.txt'])
    })

    it('refuses the merge and the diff if it has expired anyway', async () => {
      const { main, base } = await wentBack()
      await store.repo.expire(all) // not told of the checkout
      expect(await expired('main')).toContain(base)
      const head = main.head
      const said = (verb: string) =>
        `can't ${verb} worker: where the two last met (${base.slice(0, 7)}) has expired.\nws-git checkout worker -- <paths> takes its files.`
      await expect(main.merge('worker')).rejects.toThrow(CommitExpiredError)
      for (const verb of ['merge', 'diff']) {
        const out = await main.terminal(`ws-git ${verb} worker`)
        expect([out.exitCode, out.stdout]).toEqual([1, ''])
        expect(out.stderr).toBe(`ws-git: ${said(verb)}`)
      }
      expect(main.head).toBe(head)
      expect((await main.terminal('ws-git checkout worker -- w.txt')).exitCode).toBe(0)
    })
  })
})

describe('sending a session whose old commits have expired', () => {
  /** Another device's store, which takes `main` from `remote`. */
  async function device(remote: MemoryRemote): Promise<{ kv: KVStore; store: Store }> {
    const there = await newKV()
    await pullBranch(there, remote, 'main')
    return { kv: there, store: await Store.open(there, { now: tick }) }
  }

  it('gives a new store the session as it is here', async () => {
    const ws = await store.open('main')
    await ws.files.write('a.txt', 'start')
    await ws.index.commit('begin')
    const [first] = (await write(ws, 'abcd')) as [string]
    await store.expire(all)
    const gone = await expired('main')
    expect(gone.has(first)).toBe(true)

    const remote = new MemoryRemote(await newKV(), { id: 'hub' })
    expect((await pushBranch(kv, remote, 'main')).status).toBe('created')
    const there = await device(remote)
    expect(await there.store.sessions()).toEqual(['main'])
    const theirs = await there.store.open('main')
    expect(await theirs.log()).toEqual(await ws.log())
    expect(await theirs.files.readText('a.txt')).toBe('d')
    await expect(theirs.checkout(first)).rejects.toThrow(CommitExpiredError)

    // Work goes on there, and comes back.
    await theirs.files.write('b.txt', 'from there')
    await theirs.index.commit('more')
    await there.store.expire(all)
    expect((await pushBranch(there.kv, remote, 'main')).status).toBe('pushed')
    expect((await pullBranch(kv, remote, 'main')).status).toBe('fast-forwarded')
    const back = await (await Store.open(kv, { now: tick })).open('main')
    expect(await back.files.readText('b.txt')).toBe('from there')
  })

  it('leaves what a device that keeps everything has', async () => {
    const ws = await store.open('main')
    const [first] = (await write(ws, 'abcd')) as [string]
    const remote = new MemoryRemote(await newKV(), { id: 'hub' })
    await pushBranch(kv, remote, 'main')
    const there = await device(remote)
    const theirs = await there.store.open('main')
    await theirs.files.write('a.txt', 'e')
    await there.store.expire(all)
    await expect(theirs.checkout(first)).rejects.toThrow(CommitExpiredError)
    await pushBranch(there.kv, remote, 'main')
    await pullBranch(kv, remote, 'main')

    expect(await expired('main')).toEqual(new Set())
    const here = await (await Store.open(kv, { now: tick })).open('main')
    expect(await here.files.readText('a.txt')).toBe('e')
    await here.checkout(first)
    expect(await here.files.readText('a.txt')).toBe('a')
  })
})
