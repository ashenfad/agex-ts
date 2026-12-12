import { describe, expect, it } from 'vitest'
import {
  InvalidNameError,
  Store,
  UnknownRefError,
  UnknownSessionError,
  adoptSchedule,
  parseSchedule,
  sha256Hex,
} from '../src/index'
import { enc, newKV } from './backends'
import { cases, session } from './schedules-corpus/definitions.json'

describe('nontainer schedule definitions', () => {
  it.each(cases)('$name', async ({ name, raw, spec, error }) => {
    const result = parseSchedule(name, raw, session)
    if (error) {
      const reason = name === 'bad-home' ? 'session' : error.split(';')[0]
      await expect(result).rejects.toThrow(reason)
    } else {
      expect(await result).toMatchObject({ name, ...spec })
    }
  })
})

const saved = "# home=main since=2026-01-01T00:00Z\n# Keep me\n@daily echo  'saved #1'\n"
const path = 'cron/check.cron'

it('adopts a hand-written file with a trailing option and keeps blank lines', async () => {
  const raw = '# Daily reminder\n@daily echo  hi\n\n# notify=none\n'
  const adopted = adoptSchedule(raw, 'main', 0)
  expect(adopted).toMatch(/# Daily reminder\n@daily echo {2}hi\n\n$/)
  const spec = await parseSchedule('hand', adopted, 'main')
  expect(spec).toMatchObject({ state: 'active', since: 0, notify: 'none' })
  expect(spec.nextAfter(0)).toBe(86400)
  expect(() => adoptSchedule(raw, 'main', Number.NaN)).toThrow(RangeError)
  expect(() => adoptSchedule(raw, '../bad', 0)).toThrow(InvalidNameError)
})

describe('Store.schedules', () => {
  it('leaves missing sessions absent and validates the request', async () => {
    const store = await Store.open(await newKV())
    expect(await store.schedules('none')).toEqual({
      commit: null,
      specs: new Map(),
      errors: new Map(),
    })
    await expect(store.schedules('none', { commit: 'abcdef0' })).rejects.toThrow(
      UnknownSessionError,
    )
    await expect(store.schedules('../main')).rejects.toThrow(InvalidNameError)
    await expect(store.schedules('none', { root: 'data' })).rejects.toThrow(InvalidNameError)
    expect(await store.sessions()).not.toContain('none')
  })

  it('reads one committed root, leaving staging and history intact', async () => {
    const kv = await newKV()
    const store = await Store.open(kv)
    const root = '/data'
    const ws = await store.open('main', { root })
    await ws.files.write(path, saved)
    const commit = ws.head
    const reader = await Store.open(kv)
    expect(await reader.schedules('main')).toEqual({ commit, specs: new Map(), errors: new Map() })
    await ws.files.fs.write('/data/cron/check.cron', enc.encode(saved.replace('Keep me', 'Edited')))
    const before = await reader.schedules('main', { root })
    expect(before.commit).toBe(commit)
    const spec = before.specs.get('check')
    expect(spec).toMatchObject({ state: 'active', revision: await sha256Hex(enc.encode(saved)) })
    const latest = await ws.commit()
    const after = await reader.schedules('main', { root: '/data/' })
    expect(after.commit).toBe(latest)
    expect(after.specs.get('check')?.command).toBe(spec?.command)
    expect(after.specs.get('check')?.revision).not.toBe(spec?.revision)
    for (const ref of [commit, commit.slice(0, 7)]) {
      const old = await reader.schedules('main', { root, commit: ref })
      expect(old.commit).toBe(commit)
      expect(old.specs.get('check')?.revision).toBe(spec?.revision)
    }
    expect(await reader.repo.branches.get('main')).toBe(latest)
    await ws.close()
  })

  it('isolates invalid files and ignores nested files and directories', async () => {
    const store = await Store.open(await newKV())
    const ws = await store.open('main', { root: '/' })
    await ws.files.write('cron/bad.cron', new Uint8Array([255]))
    await ws.files.write('cron/bad-home.cron', '# home=../bad\n@daily echo')
    await ws.files.write('cron/.hidden.cron', saved)
    await ws.files.write('cron/ignored.txt', saved)
    await ws.files.write('cron/sub.cron/nested.cron', saved)
    await ws.files.write('cron/__proto__.cron', '@daily echo')
    await ws.files.write(path, saved)
    const { specs, errors } = await store.schedules('main', { root: '/' })
    expect([...specs.keys()]).toEqual(['__proto__', 'check'])
    expect(specs.get('__proto__')?.state).toBe('not enabled here')
    expect([...errors.keys()]).toEqual(['.hidden', 'bad-home', 'bad'])
    expect(errors.get('bad')).toEqual({
      name: 'bad',
      path: 'cron/bad.cron',
      message: expect.stringContaining('UTF-8'),
      revision: await sha256Hex(new Uint8Array([255])),
    })
    await ws.close()
  })

  it('reports a file blocking the directory', async () => {
    const store = await Store.open(await newKV())
    const ws = await store.open('main')
    await ws.files.write('cron', saved)
    const { specs, errors } = await store.schedules('main')
    expect(specs.size).toBe(0)
    expect(errors.get('cron/')).toEqual({
      name: 'cron/',
      path: 'cron',
      message: 'expected cron/ to be a directory',
      revision: await sha256Hex(enc.encode(saved)),
    })
    await ws.close()
  })

  it('requires a fork to commit adoption, preserving comments and command text', async () => {
    const store = await Store.open(await newKV())
    const ws = await store.open('main')
    const paused = saved.replace('home=main', 'home=main paused=true')
    await ws.files.write(path, paused)
    const child = await ws.fork('copy')
    const read = async () => (await store.schedules('copy')).specs.get('check')
    expect((await read())?.state).toBe('not enabled here')
    const since = Date.UTC(2026, 1, 1) / 1000
    const adopted = adoptSchedule(paused, 'copy', since)
    expect(adopted).toContain("# Keep me\n@daily echo  'saved #1'\n")
    await child.files.fs.write('/workspace/cron/check.cron', enc.encode(adopted))
    expect((await read())?.state).toBe('not enabled here')
    await child.commit()
    expect(await read()).toMatchObject({ state: 'active', home: 'copy', since, paused: false })
    expect((await store.schedules('main')).specs.get('check')?.state).toBe('paused')
    for (const commit of [child.head, child.head.slice(0, 7), 'bad']) {
      await expect(store.schedules('main', { commit })).rejects.toThrow(UnknownRefError)
    }
    await child.close()
    await ws.close()
  })
})
