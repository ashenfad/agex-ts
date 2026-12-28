import { describe, expect, it } from 'vitest'
import { runForked } from '../src/calls'
import { WorldFS } from '../src/fs'
import { Patterns, Store } from '../src/index'
import { ScratchFiles, ScratchView } from '../src/scratch'
import { newKV } from './backends'

const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes)
const bytes = (s: string) => new TextEncoder().encode(s)
const opts = { scratch: ['tmp/'] }

async function opened() {
  const store = await Store.open(await newKV())
  return { store, ws: await store.open('s', opts) }
}

/** Every key any commit of `session` ever held. */
async function everSaved(store: Store, session: string): Promise<string[]> {
  const keys = new Set<string>()
  for await (const { hash } of store.repo.log({ branch: session })) {
    for (const key of await (await store.repo.snapshot({ commit: hash })).keys()) keys.add(key)
  }
  return [...keys]
}

describe('scratch folders', () => {
  it('keeps their files readable, and out of every commit', async () => {
    const { store, ws } = await opened()
    const before = ws.head
    await ws.files.fs.mkdir('/workspace/app/tmp', { parents: true })
    await ws.commit()
    const head = ws.head
    expect(head).not.toBe(before)
    for (let i = 0; i < 3; i++) await ws.files.write('/workspace/app/tmp/out.js', `v${i}`)
    await ws.terminal('mkdir -p /tmp/deep && echo hi > /tmp/deep/a.txt')
    expect(text(await ws.files.fs.read('/workspace/app/tmp/out.js'))).toBe('v2')
    expect((await ws.terminal('cat /tmp/deep/a.txt; ls app/tmp')).stdout).toBe('hi\nout.js\n')
    expect(ws.uncommitted).toBe(false)
    const saved = await everSaved(store, 's')
    expect(saved.filter((k) => /tmp\/./.test(k))).toEqual([])
    await ws.close()
  })

  it('makes no commit for a call that only wrote there', async () => {
    const { ws } = await opened()
    await ws.files.fs.mkdir('/workspace/tmp')
    await ws.commit()
    const head = ws.head
    await ws.terminal('echo 1 > tmp/a; echo 2 >> tmp/a; mv tmp/a tmp/b; cp tmp/b tmp/c; rm tmp/b')
    expect(ws.head).toBe(head)
    expect((await ws.terminal('cat tmp/c')).stdout).toBe('1\n2\n')
    await ws.close()
  })

  it('has /tmp from the start, in no commit', async () => {
    const { store, ws } = await opened()
    const { head } = ws
    const out = await ws.terminal(
      'ls -d /tmp && cat > /tmp/a <<E\nhi\nE\ncat /tmp/a && mkdir -p /tmp && cd /tmp && ls && ls /',
    )
    expect([out.exitCode, out.stdout]).toEqual([0, '/tmp\nhi\na\ntmp\nworkspace\n'])
    expect((await ws.terminal('rm -r /tmp; echo again > /tmp/b && ls /tmp')).stdout).toBe('b\n')
    expect(ws.head).toBe(head)
    expect(ws.uncommitted).toBe(false)
    expect((await everSaved(store, 's')).filter((key) => key.includes('tmp'))).toEqual([])
    await ws.close()

    // only where it is scratch itself: elsewhere it would be saved
    const there = async (...scratch: string[]) => {
      const other = await store.open('other', { scratch })
      const found = await other.files.exists('/tmp')
      await other.close()
      return found
    }
    for (const pattern of ['tmp/', 'tmp', '/tmp/', 't*/']) {
      expect(await there(pattern), pattern).toBe(true)
    }
    for (const pattern of ['build/', '/workspace/tmp/', 'x', '/tmp/x', '/tmp/*']) {
      expect(await there(pattern), pattern).toBe(false)
    }
    expect(await there()).toBe(false)
  })

  it('saves what is moved or copied out', async () => {
    const { store, ws } = await opened()
    await ws.terminal('mkdir -p tmp/d && echo done > tmp/d/x && mv tmp/d kept && cp kept/x tmp/x')
    const snap = await store.repo.snapshot({ commit: ws.head })
    expect(await snap.get('__file__/workspace/kept/x')).toEqual(bytes('done\n'))
    expect(await ws.files.fs.exists('/workspace/tmp/d')).toBe(false)
    await ws.close()
  })

  it('is empty when the session opens again, its folder still there', async () => {
    const { store, ws } = await opened()
    await ws.terminal('mkdir -p tmp && echo 1 > tmp/a')
    await ws.close()
    const again = await store.open('s', opts)
    expect(await again.files.fs.list('/workspace/tmp')).toEqual([])
    await again.close()
  })

  it('takes a file saved before out of the session when it is written, so its old content never returns', async () => {
    const store = await Store.open(await newKV())
    const plain = await store.open('s')
    await plain.terminal('mkdir -p tmp && echo old > tmp/a && echo old > tmp/b')
    await plain.close()
    const ws = await store.open('s', opts)
    expect((await ws.terminal('cat tmp/a')).stdout).toBe('old\n')
    await ws.terminal('echo new > tmp/a')
    expect((await ws.terminal('cat tmp/a tmp/b')).stdout).toBe('new\nold\n')
    await ws.close()
    const again = await store.open('s', opts)
    expect(await again.files.fs.list('/workspace/tmp')).toEqual(['b'])
    await again.close()
  })

  it('leaves them out of a fork, a checkout and ws-git', async () => {
    const { ws } = await opened()
    await ws.terminal('mkdir -p tmp && echo 1 > a.txt && echo 1 > tmp/a')
    const at = ws.head
    await ws.terminal('echo 2 > a.txt; echo 2 > tmp/a')
    const child = await ws.fork('child')
    expect(child.scratch).toEqual(['tmp/'])
    expect(await child.files.fs.list('/workspace/tmp')).toEqual([])
    await child.close()
    await ws.checkout(at)
    expect((await ws.terminal('cat a.txt tmp/a')).stdout).toBe('1\n2\n')
    expect((await ws.index.status()).added).not.toContain('/workspace/tmp/a')
    await expect(ws.index.stage(['/workspace/tmp/a'])).rejects.toThrow(/scratch folder/)
    await ws.close()
  })

  it('keeps one taken by name from another session a scratch file', async () => {
    const { store, ws } = await opened()
    const other = await store.open('other')
    await other.terminal('mkdir -p tmp && echo theirs > tmp/a && echo x > kept')
    await ws.terminal('mkdir -p tmp && echo mine > tmp/a')
    await ws.checkout('other', { paths: ['tmp/a', 'kept'] })
    expect((await ws.terminal('cat tmp/a kept')).stdout).toBe('theirs\nx\n')
    const saved = await everSaved(store, 's')
    expect(saved).toContain('__file__/workspace/kept')
    expect(saved).not.toContain('__file__/workspace/tmp/a')
    await other.close()
    await ws.close()
  })

  it('brings none in with a merge, a landed change or a restored state', async () => {
    const store = await Store.open(await newKV())
    const plain = await store.open('s')
    await plain.terminal('mkdir -p tmp && echo saved > tmp/old')
    const early = plain.head
    await plain.terminal('rm tmp/old')
    await plain.close()
    const ws = await store.open('s', opts)
    const base = ws.head
    // Another session on this one's history, without the setting.
    await store.repo.branches.create('loose', base)
    const loose = await store.open('loose')
    await loose.terminal('echo in > tmp/a && echo in > landed')
    const change = loose.head
    await loose.index.commit('work')

    await ws.land(base, change)
    expect(await ws.files.fs.list('/workspace')).toContain('landed')
    expect(await ws.files.fs.list('/workspace/tmp')).toEqual([])
    await loose.terminal('echo more > merged && echo more > tmp/b')
    await loose.index.commit('more')
    await ws.index.commit('landed')
    await ws.merge('loose')
    expect(await ws.files.fs.list('/workspace')).toContain('merged')
    expect(await ws.files.fs.list('/workspace/tmp')).toEqual([])
    await ws.terminal('echo mine > tmp/mine')
    await ws.checkout(early)
    expect(await ws.files.fs.list('/workspace')).not.toContain('landed')
    expect(await ws.files.fs.list('/workspace/tmp')).toEqual(['mine'])
    await loose.close()
    await ws.close()
  })

  it('keeps a folder that holds some through a checkout, a merge and a landed change', async () => {
    const { store, ws } = await opened()
    await ws.terminal('echo 1 > a.txt')
    const early = ws.head
    const usable = async () => {
      await ws.terminal('echo 2 > app/tmp/b && rm app/tmp/b')
      expect(await ws.files.fs.list('/workspace/app/tmp')).toEqual(['a'])
      expect(ws.uncommitted).toBe(false)
    }
    await ws.terminal('mkdir -p app/tmp && echo 1 > app/tmp/a && echo 1 > app/kept')
    await ws.checkout(early)
    expect(await ws.files.fs.list('/workspace/app')).toEqual(['tmp'])
    await usable()

    await ws.terminal('echo 1 > app/kept')
    await ws.index.commit('kept')
    const base = ws.head
    await (await ws.fork('other')).close()
    const other = await store.open('other')
    await other.terminal('rm -r app && echo 1 > one')
    await ws.land(base, other.head)
    expect(await ws.files.fs.list('/workspace')).toContain('one')
    await usable()
    await other.terminal('echo 2 > two')
    await other.index.commit('without app')
    await ws.index.commit('landed')
    await ws.merge('other')
    expect(await ws.files.fs.list('/workspace')).toContain('two')
    await usable()

    // Its own removal is one, and a file in its place lets them go.
    await ws.terminal('rm -r app')
    expect(await ws.files.fs.exists('/workspace/app')).toBe(false)
    await ws.terminal('echo file > tmp')
    const file = ws.head
    await ws.terminal('rm tmp && mkdir tmp && echo 1 > tmp/a')
    await ws.checkout(file)
    expect((await ws.terminal('cat tmp')).stdout).toBe('file\n')
    await ws.terminal('rm tmp && mkdir tmp')
    expect(await ws.files.fs.list('/workspace/tmp')).toEqual([])
    await other.close()
    await ws.close()
  })

  it('brings back the folder a call on a session of its own makes for them', async () => {
    const { store, ws } = await opened()
    ws.attachCalls(store.calls('s'))
    await runForked(ws, 'terminal', (f) =>
      f.terminal('mkdir -p tmp app/tmp && echo out > tmp/result && echo out > app/tmp/result'),
    )
    for (const dir of ['tmp', 'app/tmp']) {
      expect(await ws.files.fs.list(`/workspace/${dir}`)).toEqual(['result'])
      expect((await ws.terminal(`echo 2 > ${dir}/more && cat ${dir}/result`)).stdout).toBe('out\n')
    }
    // The folders are saved, and nothing in them.
    const saved = await everSaved(store, 's')
    expect(saved).toContain('__meta__/workspace/app/tmp')
    expect(saved.filter((key) => key.includes('/tmp/'))).toEqual([])
    await ws.close()
  })

  it('takes a saved file out when a call on a session of its own rewrites it', async () => {
    const store = await Store.open(await newKV())
    const plain = await store.open('s')
    await plain.terminal('mkdir -p tmp && echo old > tmp/a')
    await plain.close()
    const ws = await store.open('s', opts)
    ws.attachCalls(store.calls('s'))
    await runForked(ws, 'terminal', (f) => f.terminal('echo new > tmp/a'))
    await ws.terminal('true')
    expect((await ws.terminal('cat tmp/a')).stdout).toBe('new\n')
    const snap = await store.repo.snapshot({ commit: ws.head })
    expect(await snap.keys()).not.toContain('__file__/workspace/tmp/a')
    await ws.close()
  })

  it('shows a narrowed session its own, and those of its calls, without widening it', async () => {
    const { ws } = await opened()
    await ws.terminal('mkdir -p tmp && echo a > a.txt && echo b > b.txt && echo parent > tmp/p')
    const child = await ws.fork('child', { paths: ['a.txt'] })
    child.attachCalls(child.store.calls('child'))
    const head = child.head
    await child.terminal('echo mine > tmp/mine')
    await runForked(child, 'terminal', (f) => f.terminal('mkdir tmp/d && echo out > tmp/d/out'))
    expect((await child.terminal('cat tmp/mine tmp/d/out')).stdout).toBe('mine\nout\n')
    expect((await child.terminal('echo again > tmp/d/out; cat tmp/d/out; ls . tmp')).stdout).toBe(
      'again\n.:\na.txt\ntmp\n\ntmp:\nd\nmine\n',
    )
    expect(child.head).toBe(head)
    expect(child.view).toEqual(['/workspace/a.txt'])
    await child.close()
    await ws.close()
  })

  it('shares them with a call run on a session of its own', async () => {
    const { ws } = await opened()
    ws.attachCalls(ws.store.calls('s'))
    await ws.terminal('mkdir -p tmp && echo 1 > tmp/in')
    const head = ws.head
    const [result] = await runForked(ws, 'terminal', (f) =>
      f.terminal('cat tmp/in && echo 2 > tmp/out'),
    )
    expect(result.stdout).toBe('1\n')
    expect((await ws.terminal('cat tmp/out')).stdout).toBe('2\n')
    expect(ws.head).toBe(head)
    await ws.close()
  })

  it('leaves a file named tmp, and a session with no scratch folders, alone', async () => {
    const { store, ws } = await opened()
    await ws.files.write('/workspace/tmp', 'a file')
    expect(await everSaved(store, 's')).toContain('__file__/workspace/tmp')
    await ws.close()
    const plain = await store.open('p')
    await plain.terminal('mkdir -p tmp && echo 1 > tmp/a')
    expect(await everSaved(store, 'p')).toContain('__file__/workspace/tmp/a')
    await plain.close()
  })

  it('refuses what does not fit, keeping what was there', async () => {
    const saved = new Map<string, unknown>()
    const base = {
      get: async (k: string) => saved.get(k),
      getMany: async (ks: Iterable<string>) =>
        new Map([...ks].filter((k) => saved.has(k)).map((k) => [k, saved.get(k)])),
      keys: async () => [...saved.keys()],
      set: (k: string, v: unknown) => void saved.set(k, v),
      delete: async (k: string) => saved.delete(k),
    }
    const files = new ScratchFiles(10)
    const fs = new WorldFS(new ScratchView(base, new Patterns(['tmp/']), () => files))
    await fs.mkdir('/tmp', { existOk: true })
    await fs.write('/tmp/a', bytes('12345678'))
    await expect(fs.write('/tmp/b', bytes('123'))).rejects.toThrow(/doesn't fit/)
    expect(await fs.exists('/tmp/b')).toBe(false)
    // What is moved in stays where it was, a folder whole.
    await fs.mkdir('/d')
    await fs.write('/d/1', bytes('1'))
    await fs.write('/d/2', bytes('22'))
    await expect(fs.rename('/d/2', '/tmp/2').then(() => fs.rename('/d', '/tmp/d'))).rejects.toThrow(
      /doesn't fit/,
    )
    expect(await fs.list('/d')).toEqual(['1'])
    expect(await fs.list('/tmp')).toEqual(['2', 'a'])
    await fs.write('/big', bytes('123'))
    await expect(fs.rename('/big', '/tmp/a2')).rejects.toThrow(/doesn't fit/)
    expect(await fs.read('/big')).toEqual(bytes('123'))
    // Two at once, each of which fits alone, are counted together.
    await fs.write('/x', bytes('66'))
    await fs.write('/y', bytes('77'))
    await fs.remove('/tmp/2')
    const [x, y] = await Promise.allSettled([fs.rename('/x', '/tmp/x'), fs.rename('/y', '/tmp/y')])
    expect([x.status, y.status]).toEqual(['fulfilled', 'rejected'])
    expect(await fs.exists('/y')).toBe(true)
    await fs.rename('/tmp/x', '/tmp/2')
    // Within the folder it takes no more than before.
    await fs.rename('/tmp/a', '/tmp/b')
    await fs.rename('/tmp/b', '/tmp/a')
    await fs.remove('/tmp/2')
    await fs.write('/tmp/a', bytes('1'))
    await fs.write('/tmp/b', bytes('123'))
    expect(await fs.list('/tmp')).toEqual(['a', 'b'])
  })
})
