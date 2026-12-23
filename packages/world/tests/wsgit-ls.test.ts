/**
 * `ws-git ls` past what the corpus pins: every kind of ref, the
 * refusals, another session's trace, and that a listing reads names
 * and no file.
 */

import { Snapshot } from '@agex-ts/kvgit'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  NeutralTraces,
  Store,
  type Workspace,
  neutralBody,
  traceRun,
  worldTools,
  wsGit,
} from '../src/index'
import { newKV } from './backends'

const profile = { commands: { 'ws-git': wsGit } }
let store: Store
let ws: Workspace
let author: Workspace
let first: string

const run = async (command: string) => {
  const { stdout, stderr, exitCode } = await ws.terminal(command)
  return { stdout, stderr, exitCode }
}
const listed = async (command: string) => {
  const out = await run(command)
  expect(out.exitCode, out.stderr).toBe(0)
  return out.stdout
}

beforeEach(async () => {
  store = await Store.open(await newKV(), { traces: { neutral: new NeutralTraces() } })
  author = await store.open('author', { profile })
  await author.files.write('note.md', 'one')
  await author.files.write('helpers/x.py', 'x = 1')
  await author.files.write('blob.bin', new Uint8Array([0, 1]))
  await author.terminal('ws-git commit -m first')
  first = ((await author.index.head()) as string).slice(0, 7)
  await author.terminal('ws-git tag shipped')
  await store.tags.add(author, 'myapp/v1')
  ws = await store.open('main', { profile })
})
afterEach(async () => {
  vi.restoreAllMocks()
  await ws.close()
  await author.close()
})

describe.each(['ls', 'ls-tree'])('ws-git %s', (verb) => {
  it('lists one directory, or every file under it, at each kind of ref', async () => {
    for (const ref of ['author', `author@${first}`, 'author@shipped', 'myapp/v1']) {
      for (const args of [ref, `--name-only ${ref}:`, `${ref} --name-only`, `${ref}:/`]) {
        expect(await listed(`ws-git ${verb} ${args}`)).toBe('blob.bin\nhelpers/\nnote.md\n')
      }
      expect(await listed(`ws-git ${verb} -r --name-only ${ref}`)).toBe(
        'blob.bin\nhelpers/x.py\nnote.md\n',
      )
      for (const args of [`${ref} helpers`, `${ref}:helpers/`]) {
        expect(await listed(`ws-git ${verb} ${args}`)).toBe('x.py\n')
      }
    }
  })

  it('refuses a file, a missing path and a form it does not take', async () => {
    const file = await run(`ws-git ${verb} author:note.md`)
    expect(file).toMatchObject({ exitCode: 1, stdout: '' })
    expect(file.stderr).toContain('author:note.md is a file. Read it with ws-git show.')
    const missing = await run(`ws-git ${verb} author missing`)
    expect(missing).toMatchObject({ exitCode: 1, stdout: '' })
    expect(missing.stderr).toContain("path 'missing' does not exist in 'author'")
    for (const args of ['', '--no-such-option author', ':helpers', 'author:helpers x', 'a b c']) {
      const out = await run(`ws-git ${verb} ${args}`)
      expect(out.exitCode, args).toBe(2)
      expect(out.stderr).toContain(`usage: ws-git ${verb} [-r] [--name-only] <ref> [<dir>]`)
    }
  })
})

it('lists an empty tree as nothing, and paths from the cwd', async () => {
  expect((await run('ws-git ls HEAD')).exitCode).toBe(1)
  await listed('mkdir pkg && echo x > pkg/n.txt && ws-git commit -m seed')
  expect(await listed('cd pkg && ws-git ls HEAD:./')).toBe('n.txt\n')
  await listed('rm -r pkg && ws-git commit -m empty')
  for (const args of ['HEAD', '-r HEAD:', 'HEAD /workspace']) {
    expect(await listed(`ws-git ls ${args}`)).toBe('')
  }
  expect((await run('ws-git ls HEAD missing')).exitCode).toBe(1)
})

it('reads names, and no file', async () => {
  const values = vi.spyOn(Snapshot.prototype, 'getMany')
  await listed('ws-git ls -r author')
  const read = () =>
    values.mock.calls.flatMap(([asked]) => [...asked]).filter((key) => key.startsWith('__file__'))
  expect(read()).toEqual([])
  await listed('ws-git show author:note.md')
  expect(read()).not.toEqual([])
})

it("lists another session's trace without its history", async () => {
  const turn = await author.turn('r-one', { harness: 'neutral' })
  const body = neutralBody(
    traceRun({
      id: 'r-one',
      status: 'completed',
      started: 1792065600,
      events: [{ kind: 'user', text: 'Go.' }],
    }),
  )
  await turn.end('completed', { body })
  const ref = `author@${author.head.slice(0, 7)}`
  const diffs = vi.spyOn(Object.getPrototypeOf(store.repo), 'diff')
  expect(await listed(`ws-git ls ${ref} .trace`)).toBe('README.md\nindex.md\nruns/\n')
  expect(await listed(`ws-git ls ${ref} .trace/runs`)).toBe('001-r-one/\n')
  expect(await listed(`ws-git ls -r ${ref}:.trace/runs`)).toBe(
    '001-r-one/changed.md\n001-r-one/events/001-user.md\n001-r-one/run.md\n',
  )
  expect(diffs).not.toHaveBeenCalled()
  const missing = await run(`ws-git ls ${ref}:.trace/runs/009`)
  expect(missing.stderr).toContain('does not exist in the trace of')
  const file = await run(`ws-git ls ${ref} .trace/index.md`)
  expect(file.stderr).toContain('is a file. Read it with ws-git show.')
  expect(await listed(`ws-git show ${ref}:.trace/index.md`)).toContain('001-r-one')
  expect(diffs).toHaveBeenCalled()
})

it('is taught where ws-git is', () => {
  const describe = (on: Workspace) => worldTools(on).find((t) => t.name === 'terminal')?.description
  expect(describe(ws)).toContain('`ws-git ls -r SESSION`')
  expect(describe(ws)).toContain('`ws-git show SESSION:PATH`')
})
