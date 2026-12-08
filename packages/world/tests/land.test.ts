/**
 * `ws.land` and `store.scratch`: work run in a scratch session at an
 * exact state, its change applied back as one commit.
 */

import { describe, expect, it } from 'vitest'
import {
  CONVERSATION_PREFIX,
  GIT_KEY,
  HeadMovedError,
  LandConflictError,
  ReadOnlyError,
  SessionExistsError,
  Store,
  UnknownRefError,
  UnknownSessionError,
  VIEW_KEY,
  type Workspace,
  WorldError,
} from '../src/index'
import { same } from '../src/land'
import { CWD_KEY } from '../src/layout'
import { newKV } from './backends'

const fresh = async () => Store.open(await newKV())

async function seeded(store: Store, files: Record<string, string> = {}): Promise<Workspace> {
  const ws = await store.open('s')
  for (const [name, text] of Object.entries(files)) await ws.files.write(name, text)
  return ws
}

/** A scratch session at `ws`'s head. */
const scratchOf = (ws: Workspace, name = 's.call-1') =>
  ws.store.scratch(`${ws.session}@${ws.head}`, name)

/** The change `scratch` made since it started at `base`. */
const change = (scratch: Workspace, base: string) =>
  [`${scratch.session}@${base}`, `${scratch.session}@${scratch.head}`] as const

describe('store.scratch', () => {
  it('opens a session whose head is the commit, writing nothing', async () => {
    const store = await fresh()
    const ws = await seeded(store, { 'a.txt': 'a' })
    const scratch = await scratchOf(ws)
    expect(scratch.head).toBe(ws.head)
    expect(scratch.uncommitted).toBe(false)
    expect(await scratch.files.readText('a.txt')).toBe('a')
    expect((await store.repo.getCommit(ws.head)).hash).toBe(
      await store.repo.branches.get('s.call-1'),
    )
    await scratch.files.write('b.txt', 'b')
    expect((await store.repo.getCommit(scratch.head)).parents).toEqual([ws.head])
  })

  it('refuses a taken name, an unknown source, and a root the commit lacks', async () => {
    const store = await fresh()
    const ws = await seeded(store, { 'a.txt': 'a' })
    await scratchOf(ws)
    await expect(scratchOf(ws)).rejects.toThrow(SessionExistsError)
    await expect(store.scratch('nobody@abc1234', 'x')).rejects.toThrow(UnknownSessionError)
    await expect(store.scratch(`s@${ws.head}`, 'y', { root: '/elsewhere' })).rejects.toThrow(
      /holds no directory at the root '\/elsewhere'/,
    )
    expect(await store.exists('y')).toBe(false)
  })
})

describe('ws.land', () => {
  it('carries files, directories and cache from a scratch session', async () => {
    const store = await fresh()
    const ws = await seeded(store, { 'keep.txt': 'k', 'gone.txt': 'g' })
    ws.cache.set('old', 1)
    ws.cache.set('drop', 2)
    await ws.commit()
    const base = ws.head
    const scratch = await scratchOf(ws)
    await scratch.terminal('echo new > made.txt && mkdir -p empty/dir && rm gone.txt')
    scratch.cache.set('old', 10)
    await scratch.cache.delete('drop')
    scratch.cache.set('added', { n: [1, 2] })
    await scratch.commit({ tool: 'run_ts' })

    const landed = await ws.land(...change(scratch, base))
    expect(landed).toBe(ws.head)
    expect(await ws.files.readText('made.txt')).toBe('new\n')
    expect(await ws.files.exists('gone.txt')).toBe(false)
    expect(await ws.files.fs.isDir('/workspace/empty/dir')).toBe(true)
    expect(await ws.cache.get('old')).toBe(10)
    expect(await ws.cache.get('drop')).toBeUndefined()
    expect(await ws.cache.get('added')).toEqual({ n: [1, 2] })
    const commit = await store.repo.getCommit(landed as string)
    expect(commit.parents).toEqual([base])
    expect(commit.info).toEqual({
      tool: 'land',
      landed: [`s.call-1@${base}`, `s.call-1@${scratch.head}`],
    })
  })

  it("leaves this session's bookkeeping alone, whatever the change holds", async () => {
    const store = await fresh()
    const ws = await seeded(store, { 'a.txt': 'a' })
    await ws.index.commit('mine')
    const git = await (await store.repo.snapshot({ commit: ws.head })).get(GIT_KEY)
    const base = ws.head
    const scratch = await scratchOf(ws)
    await scratch.files.write('b.txt', 'b')
    const wt = await store.repo.worktree('s.call-1')
    wt.set(`${CONVERSATION_PREFIX}index`, { runs: ['theirs'] })
    wt.set(GIT_KEY, { theirs: true })
    wt.set(VIEW_KEY, { paths: ['/workspace/b.txt'], seed: [] })
    wt.set(CWD_KEY, '/workspace/elsewhere')
    wt.set('__plane__/notes/x', 'theirs')
    const theirs = (await wt.commit({ info: { tool: 'turn' } })).commit

    await ws.land(`s.call-1@${base}`, `s.call-1@${theirs}`)
    const after = await store.repo.snapshot({ commit: ws.head })
    expect(await ws.files.readText('b.txt')).toBe('b')
    expect(await after.get(GIT_KEY)).toEqual(git)
    expect(await after.get(`${CONVERSATION_PREFIX}index`)).toBeUndefined()
    expect(await after.get(VIEW_KEY)).toBeUndefined()
    expect(await after.get(CWD_KEY)).toBeUndefined()
    expect(await after.get('__plane__/notes/x')).toBeUndefined()
    expect(ws.view).toBeNull()
    // the agent's git sees the landed file as a working-tree change
    expect(await ws.index.status()).toMatchObject({
      unstaged: ['/workspace/b.txt'],
      added: ['/workspace/b.txt'],
    })
  })

  it('records info as given, its tool by default land, and keeps landed its own', async () => {
    const store = await fresh()
    const ws = await seeded(store)
    const base = ws.head
    const scratch = await scratchOf(ws)
    await scratch.files.write('a.txt', 'a')
    const landed = await ws.land(...change(scratch, base), {
      info: { tool: 'terminal', call: 'c1' },
    })
    expect((await store.repo.getCommit(landed as string)).info).toMatchObject({
      tool: 'terminal',
      call: 'c1',
    })
    await expect(ws.land(...change(scratch, base), { info: { landed: 'mine' } })).rejects.toThrow(
      /info key 'landed' is land's own/,
    )
  })

  it('commits nothing for a change holding nothing this session lacks', async () => {
    const store = await fresh()
    const ws = await seeded(store, { 'a.txt': 'a' })
    const base = ws.head
    const scratch = await scratchOf(ws)
    expect(await ws.land(`s.call-1@${base}`, `s.call-1@${scratch.head}`)).toBeNull()
    await scratch.files.write('b.txt', 'b')
    const landed = await ws.land(...change(scratch, base))
    expect(landed).not.toBeNull()
    // landed once, the change is all here
    expect(await ws.land(...change(scratch, base))).toBeNull()
    expect(ws.head).toBe(landed)
  })

  it('with expectHead, refuses a moved session and writes nothing', async () => {
    const store = await fresh()
    const ws = await seeded(store, { 'a.txt': 'a' })
    const base = ws.head
    const scratch = await scratchOf(ws)
    await scratch.files.write('b.txt', 'b')
    await ws.files.write('c.txt', 'c')
    const head = ws.head
    const refused = ws.land(...change(scratch, base), { expectHead: base })
    await expect(refused).rejects.toThrow(HeadMovedError)
    await expect(refused).rejects.toMatchObject({ expected: base, head })
    expect(ws.head).toBe(head)
    expect(await ws.files.exists('b.txt')).toBe(false)
    expect(await ws.land(...change(scratch, base), { expectHead: head.slice(0, 8) })).toBe(ws.head)
  })

  it("with expectHead, judges the branch, not a stale handle's view of it", async () => {
    const store = await fresh()
    const ws = await seeded(store, { 'a.txt': 'a' })
    const base = ws.head
    const other = await store.open('s')
    const scratch = await scratchOf(ws)
    await scratch.files.write('b.txt', 'b')
    await other.files.write('c.txt', 'c')
    expect(ws.head).toBe(base)
    await expect(ws.land(...change(scratch, base), { expectHead: base })).rejects.toThrow(
      HeadMovedError,
    )
    expect(await store.repo.branches.get('s')).toBe(other.head)
  })

  it('without expectHead, lands a disjoint change on a moved head', async () => {
    const store = await fresh()
    const ws = await seeded(store, { 'a.txt': 'a' })
    const base = ws.head
    const other = await store.open('s')
    const scratch = await scratchOf(ws)
    await scratch.files.write('b.txt', 'b')
    await other.files.write('c.txt', 'c')
    const landed = await ws.land(...change(scratch, base))
    expect((await store.repo.getCommit(landed as string)).parents).toEqual([other.head])
    expect(await ws.files.readText('b.txt')).toBe('b')
    expect(await ws.files.readText('c.txt')).toBe('c')
  })

  it('refuses a change this session made differently, whole, naming what clashed', async () => {
    const store = await fresh()
    const ws = await seeded(store, { 'a.txt': 'a' })
    const base = ws.head
    const scratch = await scratchOf(ws)
    await scratch.files.write('a.txt', 'theirs')
    await scratch.files.write('fine.txt', 'fine')
    scratch.cache.set('k', 'theirs')
    await scratch.commit()
    await ws.files.write('a.txt', 'ours')
    ws.cache.set('k', 'ours')
    await ws.commit()
    const head = ws.head
    const refused = ws.land(...change(scratch, base))
    await expect(refused).rejects.toThrow(LandConflictError)
    await expect(refused).rejects.toMatchObject({ conflicts: ['/workspace/a.txt', 'cache:k'] })
    expect(ws.head).toBe(head)
    expect(await ws.files.exists('fine.txt')).toBe(false)
  })

  it('merges the records of a directory both sides wrote into', async () => {
    const store = await fresh()
    const ws = await seeded(store)
    const base = ws.head
    const scratch = await scratchOf(ws)
    await scratch.files.write('dir/theirs.txt', 't')
    await ws.files.write('dir/ours.txt', 'o')
    await ws.land(...change(scratch, base))
    expect(await ws.files.list('dir')).toEqual(['ours.txt', 'theirs.txt'])
  })

  it("records the size of the content that lands, whichever side's record wins", async () => {
    const store = await fresh()
    const ws = await seeded(store, { 'a.txt': 'a', 'b.txt': 'b' })
    await ws.commit()
    const base = ws.head
    const scratch = await scratchOf(ws)
    await scratch.files.write('a.txt', 'their text')
    await ws.files.write('b.txt', 'our text')
    await new Promise((r) => setTimeout(r, 5))
    // a write of the same bytes changes only the record, later than the other side's
    await ws.files.write('a.txt', 'a')
    await scratch.files.write('b.txt', 'b')
    await scratch.commit()
    await ws.commit()
    await ws.land(...change(scratch, base))
    expect(await ws.files.readText('a.txt')).toBe('their text')
    expect((await ws.files.fs.stat('a.txt')).size).toBe(10)
    expect(await ws.files.readText('b.txt')).toBe('our text')
    expect((await ws.files.fs.stat('b.txt')).size).toBe(8)
  })

  it('refuses removing a directory this session has put something in since', async () => {
    const store = await fresh()
    const ws = await seeded(store)
    await ws.terminal('mkdir d')
    const base = ws.head
    const scratch = await scratchOf(ws)
    await scratch.terminal('rm -r d')
    await ws.files.write('d/f.txt', 'mine')
    const head = ws.head
    const refused = ws.land(...change(scratch, base))
    await expect(refused).rejects.toMatchObject({ conflicts: ['/workspace/d'] })
    expect(ws.head).toBe(head)
    expect(await ws.files.list('d')).toEqual(['f.txt'])
  })

  it('refuses a file landed into a directory this session removed', async () => {
    const store = await fresh()
    const ws = await seeded(store, { 'd/x.txt': 'x' })
    const base = ws.head
    const scratch = await scratchOf(ws)
    await scratch.files.write('d/new.txt', 'theirs')
    await scratch.files.write('elsewhere.txt', 'fine')
    await ws.terminal('rm -r d')
    const refused = ws.land(...change(scratch, base))
    await expect(refused).rejects.toThrow(LandConflictError)
    await expect(refused).rejects.toMatchObject({ conflicts: ['/workspace/d'] })
    expect(await ws.files.exists('d')).toBe(false)
    expect(await ws.files.exists('elsewhere.txt')).toBe(false)
  })

  it('lands a directory removed with all it held', async () => {
    const store = await fresh()
    const ws = await seeded(store, { 'd/x.txt': 'x', 'd/e/y.txt': 'y' })
    const base = ws.head
    const scratch = await scratchOf(ws)
    await scratch.terminal('rm -r d')
    await ws.files.write('other.txt', 'o')
    expect(await ws.land(...change(scratch, base))).toBe(ws.head)
    expect(await ws.files.exists('d')).toBe(false)
    expect(await ws.files.list('.')).toEqual(['other.txt'])
  })

  it('tells cache values apart by content, whatever their kind', async () => {
    const store = await fresh()
    const ws = await seeded(store)
    ws.cache.set('set', new Set([1]))
    ws.cache.set('re', /a/)
    ws.cache.set('floats', new Float64Array([1, 2]))
    await ws.commit()
    const base = ws.head
    const scratch = await scratchOf(ws)
    scratch.cache.set('set', new Set([2]))
    scratch.cache.set('re', /a/g)
    scratch.cache.set('floats', new Float64Array([1, 3]))
    await scratch.commit()
    expect(await ws.land(...change(scratch, base))).toBe(ws.head)
    expect(await ws.cache.get('set')).toEqual(new Set([2]))
    expect(await ws.cache.get('re')).toEqual(/a/g)
    expect(await ws.cache.get('floats')).toEqual(new Float64Array([1, 3]))
  })

  it('refuses changes pending here, a session named for a state, and a frozen view', async () => {
    const store = await fresh()
    const ws = await seeded(store, { 'a.txt': 'a' })
    const base = ws.head
    const scratch = await scratchOf(ws)
    await scratch.files.write('b.txt', 'b')
    await ws.files.fs.write('/workspace/raw.txt', new Uint8Array([1]))
    await expect(ws.land(...change(scratch, base))).rejects.toThrow(/uncommitted changes/)
    await ws.commit()
    await expect(ws.land(`s.call-1@${base}`, 's.call-1')).rejects.toThrow(UnknownRefError)
    await expect(ws.land(`s.call-1@${base}`, 's.call-1')).rejects.toThrow(/names a session/)
    const frozen = await store.resolve(`s@${base}`)
    await expect(frozen.land(...change(scratch, base))).rejects.toThrow(ReadOnlyError)
    // a prefix of this session's commit names a state
    expect(await ws.land(base.slice(0, 8), `s.call-1@${scratch.head}`)).toBe(ws.head)
  })

  it("holds a narrowed session's view: a hidden path is refused, a new one joins it", async () => {
    const store = await fresh()
    const ws = await seeded(store, { 'auth.py': 'auth', 'billing.py': 'billing' })
    const child = await ws.fork('child', { paths: ['auth.py'] })
    const base = child.head
    const scratch = await store.scratch(`child@${base}`, 'child.call-1')
    expect(scratch.view).toEqual(['/workspace/auth.py'])
    await scratch.files.write('notes.md', 'new')
    await child.land(...change(scratch, base))
    expect(child.view).toEqual(['/workspace/auth.py', '/workspace/notes.md'])
    expect(await child.files.readText('notes.md')).toBe('new')

    const second = child.head
    const wt = await store.repo.worktree('child.call-1')
    wt.set('__file__/workspace/billing.py', new TextEncoder().encode('theirs'))
    const hidden = (await wt.commit({ info: { tool: 'terminal' } })).commit
    const refused = child.land(`child.call-1@${scratch.head}`, `child.call-1@${hidden}`)
    await expect(refused).rejects.toThrow(WorldError)
    await expect(refused).rejects.toThrow(/outside this session's view/)
    expect(child.head).toBe(second)
  })
})

describe('same', () => {
  it('compares each kind of stored value by content', () => {
    const pairs: [unknown, unknown, boolean][] = [
      [new Set([1]), new Set([2]), false],
      [new Set([{ x: 1 }]), new Set([{ x: 1 }]), true],
      [/a/, /b/, false],
      [/a/g, /a/, false],
      [/a/g, /a/g, true],
      [new Float64Array([1]), new Float32Array([1]), false],
      [new Float64Array([1, 2]), new Float64Array([1, 2]), true],
      [new Uint8Array([1]), new Uint8Array([2]), false],
      [new Map([[{ k: 1 }, 2]]), new Map([[{ k: 1 }, 2]]), true],
      [new Map([[1, { v: 1 }]]), new Map([[1, { v: 2 }]]), false],
      [new Date(0), new Date(0), true],
      [new Date(0), new Date(1), false],
      [10n, 10n, true],
      [Number.NaN, Number.NaN, true],
      [[1, [2]], [1, [2]], true],
      [{ a: 1 }, { a: 1, b: undefined }, false],
      [[1], new Set([1]), false],
      // structural matches pair one to one
      [new Set([[1], [1]]), new Set([[1], [2]]), false],
      [new Set([[1], [1]]), new Set([[1], [1]]), true],
      [
        new Map([
          [{ k: 1 }, 1],
          [{ k: 1 }, 1],
        ]),
        new Map([
          [{ k: 1 }, 1],
          [{ k: 2 }, 1],
        ]),
        false,
      ],
      [
        new Map([
          [{ k: 1 }, 1],
          [{ k: 1 }, 2],
        ]),
        new Map([
          [{ k: 1 }, 2],
          [{ k: 1 }, 1],
        ]),
        true,
      ],
    ]
    for (const [a, b, equal] of pairs) {
      expect([a, b, same(a, b)]).toEqual([a, b, equal])
      expect(same(b, a)).toBe(equal)
    }
  })
})
