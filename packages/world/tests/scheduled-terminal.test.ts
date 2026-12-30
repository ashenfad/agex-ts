import { afterEach, describe, expect, it } from 'vitest'
import { type Profile, Store, type Workspace, worldTools } from '../src/index'
import { newKV } from './backends'

const worker = { target: 'node', url: new URL('../dist/worker.node.js', import.meta.url) } as const
const scheduled = { scheduled: true }
const opened: Workspace[] = []
async function open(profile: Profile = {}) {
  const store = await Store.open(await newKV())
  const ws = await store.open('s', { profile: { ...profile, code: { worker, ...profile.code } } })
  opened.push(ws)
  return { ws, store }
}

afterEach(async () => {
  for (const ws of opened.splice(0)) await ws.close()
})

describe('scheduled terminal', () => {
  it('scopes pipefail and run-ts to this invocation', async () => {
    const { ws } = await open()
    expect((await ws.terminal('false | cat')).exitCode).toBe(0)
    expect((await ws.terminal('false | cat', scheduled)).exitCode).toBe(1)
    expect((await ws.terminal('false | cat || echo handled', scheduled)).stdout).toBe('handled\n')
    expect((await ws.terminal('false | cat')).exitCode).toBe(0)
    expect((await ws.terminal('run-ts -e "return 0"')).exitCode).toBe(127)
  })

  it('teaches the script conventions only when enabled and runs the help example', async () => {
    const { ws } = await open()
    const description = (runTs: boolean) =>
      worldTools(ws, { runTs }).find((tool) => tool.name === 'terminal')?.description
    expect(description(false)).not.toContain('run-ts FILE')
    expect(description(true)).toContain('async function body')
    expect(description(true)).toContain('stdin (a string)')
    expect(description(true)).toContain('argv[0]')
    const opts = { runTs: true }
    const help = await ws.terminal('run-ts --help', opts)
    const example = help.stdout.trim().split('\n').at(-1) ?? ''
    expect(await ws.terminal(example, opts)).toMatchObject({
      exitCode: 0,
      stdout: 'greeting hello\n',
      stderr: '',
    })
  })

  it('can enable run-ts alone without changing ordinary pipeline status', async () => {
    const { ws } = await open()
    const opts = { runTs: true }
    expect((await ws.terminal('run-ts --help', opts)).stdout).toContain('run-ts FILE')
    const command = `echo hello | run-ts -e 'console.log(stdin.trim(), argv[0]); return 7' world | cat`
    expect(await ws.terminal(command, opts)).toMatchObject({ exitCode: 0, stdout: 'hello world\n' })
    expect((await ws.terminal('run-ts --help')).exitCode).toBe(127)
  })

  it('respects a profile override and pipes into host commands', async () => {
    const { ws } = await open({
      commands: {
        'run-ts': async ({ stdout }) => {
          stdout.write('override')
          return { exitCode: 7, stderr: '' }
        },
        wrap: async ({ stdin, stdout }) => stdout.write(`[${stdin.text()}]`),
      },
    })
    expect(
      worldTools(ws, { runTs: true }).find((tool) => tool.name === 'terminal')?.description,
    ).not.toContain('run-ts FILE')
    expect(await ws.terminal('run-ts | wrap', scheduled)).toMatchObject({
      exitCode: 7,
      stdout: '[override]',
    })
    expect(await ws.terminal('run-ts', { runTs: true })).toMatchObject({
      exitCode: 7,
      stdout: 'override',
    })
    expect(await ws.terminal('run-ts | wrap')).toMatchObject({ exitCode: 0, stdout: '[override]' })
  })

  it('loads a script and sibling module, passing data intact and committing only the terminal', async () => {
    const { ws } = await open()
    await ws.files.write('jobs/lib/label.ts', "export const label = 'seen'")
    await ws.files.write(
      'jobs/lib/check.ts',
      `
      import { label } from './label.ts'
      const text: string = stdin
      await fs.write('data', JSON.stringify([text, argv]))
      await fs.chdir('lib')
      console.log(label)
      return 7
    `,
    )
    const before = (await ws.log()).length
    const out = await ws.terminal(
      `cd jobs && printf 'a\\nb\\n\\n' | run-ts lib/check.ts 'two words' '$HOME' '"; throw 9' | tr a-z A-Z`,
      scheduled,
    )
    expect(out).toMatchObject({ exitCode: 7, stdout: 'SEEN\n', stderr: '', cwd: '/workspace/jobs' })
    expect(JSON.parse(await ws.files.readText('jobs/data'))).toEqual([
      'a\nb\n\n',
      ['two words', '$HOME', '"; throw 9'],
    ])
    expect(await ws.log()).toHaveLength(before + 1)
    expect((await ws.log())[0]?.info?.tool).toBe('terminal')
  })

  it('reads inline and piped code, keeps stdout separate from stderr and supports merging', async () => {
    const { ws } = await open()
    const out = await ws.terminal(
      `echo hi | run-ts -e 'console.log(stdin.trim(), argv[0]); console.warn("warn")' there 2>err | cat`,
      scheduled,
    )
    expect(out).toMatchObject({ exitCode: 0, stdout: 'hi there\n', stderr: '' })
    expect(await ws.files.readText('err')).toBe('warn\n')
    expect(
      await ws.terminal(
        `echo 'console.log(JSON.stringify(stdin), argv[0])' | run-ts - arg`,
        scheduled,
      ),
    ).toMatchObject({ exitCode: 0, stdout: '"" arg\n' })
    expect(
      await ws.terminal(
        `echo 'console.log("before"); throw new Error("boom")' | run-ts 2>&1 | cat`,
        scheduled,
      ),
    ).toMatchObject({ exitCode: 1, stdout: 'before\nboom\n', stderr: '' })
    expect(
      await ws.terminal(`run-ts -e 'console.error("oops"); throw new Error("boom")'`, scheduled),
    ).toMatchObject({ exitCode: 1, stdout: '', stderr: 'run-ts: oops\nboom' })
  })

  it('rejects bad sources, invalid statuses and unconfigured imports', async () => {
    const { ws } = await open()
    expect((await ws.terminal('run-ts -e', scheduled)).exitCode).toBe(2)
    for (const cmd of [
      'run-ts absent.ts',
      'run-ts -e "return 256"',
      'run-ts -e \'return "7"\'',
      "run-ts -e 'throw null'",
      'run-ts -e \'await import("node:fs")\'',
    ]) {
      expect(await ws.terminal(cmd, scheduled), cmd).toMatchObject({
        exitCode: 1,
        stderr: expect.stringMatching(/\S/),
      })
    }
  })

  it('runs with fresh globals and copies of profile values', async () => {
    const state = { i: 1 }
    const { ws } = await open({ values: { state } })
    await ws.runCode('globalThis.marker = 42')
    const result = await ws.terminal(
      `run-ts -e 'console.log(typeof marker, typeof process, typeof require, state.i++); globalThis.marker = 1'; run-ts -e 'console.log(typeof marker, state.i)'`,
      scheduled,
    )
    expect(result.stdout).toBe('undefined undefined undefined 1\nundefined 1\n')
    expect(state.i).toBe(1)
    expect((await ws.runCode('return marker')).value).toBe('42')
  })

  it('honors a frozen filesystem', async () => {
    const { ws, store } = await open()
    await ws.files.write('test.ts', 'await fs.write("forbidden", "x")')
    const tag = await ws.tags.add('v1')
    const view = await store.resolve(`s@${tag}`, { profile: { code: { worker } } })
    opened.push(view)
    const out = await view.terminal('run-ts test.ts', scheduled)
    expect(out).toMatchObject({ exitCode: 1, commit: null })
    expect(out.stderr).toMatch(/read.only|EROFS/i)
    expect(await view.files.exists('forbidden')).toBe(false)
  })

  it('enforces the kernel timeout, and cuts output only where it is read', async () => {
    const { ws } = await open({ code: { timeout: 0.5, maxObservation: 32 } })
    expect(await ws.terminal("run-ts -e 'while(true) {}'", scheduled)).toMatchObject({
      exitCode: 1,
      stderr: expect.stringContaining('longer'),
    })
    expect(
      await ws.terminal(`run-ts -e 'console.log("a".repeat(100))' | head -c 2`, scheduled),
    ).toMatchObject({ exitCode: 0, stdout: 'aa', truncated: false })
    expect(await ws.terminal(`run-ts -e 'console.log("a".repeat(100))'`, scheduled)).toMatchObject({
      exitCode: 0,
      stdout: 'a'.repeat(32),
      truncated: true,
    })
  })

  describe('gives a pipe or a file the whole output', () => {
    const LINES = 50_000
    const print = `run-ts -e 'for (let i = 1; i <= ${LINES}; i++) console.log(i)'`
    const warn = `run-ts -e 'for (let i = 1; i <= ${LINES}; i++) console.error(i)'`
    it.each([
      ['a pipe', `${print} | wc -l`],
      ['a file', `${print} > out.txt; cat out.txt | wc -l`],
      ['an appended file', `${print} >> out.txt; cat out.txt | wc -l`],
      ['another script', `${print} | run-ts -e 'console.log(stdin.trim().split("\\n").length)'`],
      ['a substitution', `echo "$(${print})" | wc -l`],
      ['stderr to a file', `${warn} 2> err.txt; cat err.txt | wc -l`],
      ['stderr to a pipe', `${warn} 2>&1 | wc -l`],
    ])('%s', async (_, command) => {
      const { ws } = await open()
      const out = await ws.terminal(command, scheduled)
      expect(out).toMatchObject({ exitCode: 0, stderr: '', truncated: false })
      expect(out.stdout.trim()).toBe(String(LINES))
    })
  })

  it('fails a script that prints more than a pipe may hold', async () => {
    const { ws } = await open()
    const big = (n: number) =>
      `run-ts -e 'const mb = "a".repeat(999_999); for (let i = 0; i < ${n}; i++) console.log(mb)'`
    expect(await ws.terminal(`${big(31)} | wc -c`, { runTs: true })).toMatchObject({
      exitCode: 0,
      stdout: expect.stringContaining('31000000'),
    })
    for (const command of [`${big(33)} | wc -c`, `${big(33)} > out.txt && echo fine`]) {
      const out = await ws.terminal(command, { runTs: true })
      expect(out.exitCode).toBe(1)
      expect(out.stderr).toMatch(/^run-ts: printed more than 32,000,000 characters/)
      expect(out.stdout).not.toContain('fine')
    }
  })

  it('prints one long value whole', async () => {
    const { ws } = await open()
    const rows = '[...Array(20_000).keys()].map((n) => ({ n, name: "row " + n }))'
    const read = 'const rows = JSON.parse(stdin); console.log(rows.length, rows.at(-1).name)'
    for (const value of [rows, `JSON.stringify(${rows})`]) {
      const out = await ws.terminal(`run-ts -e 'console.log(${value})' | run-ts -e '${read}'`, {
        runTs: true,
      })
      expect(out).toMatchObject({ exitCode: 0, stdout: '20000 row 19999\n' })
    }
    const over = await ws.terminal(`run-ts -e 'console.log("a".repeat(33e6))' | wc -c`, {
      runTs: true,
    })
    expect(over).toMatchObject({ exitCode: 1, stderr: expect.stringContaining('32,000,000') })
  })

  it('counts no image a script showed as cut output', async () => {
    const { ws } = await open()
    const png = 'data:image/png;base64,iVBORw0KGgo='
    const command = `run-ts -e 'for (let i = 0; i < 20; i++) console.log("${png}"); console.log("done")'`
    const out = await ws.terminal(command, { runTs: true })
    expect(out).toMatchObject({ exitCode: 0, truncated: false })
    expect(out.stdout).toContain('done')
  })

  it.each(['interrupt', 'signal'])(
    'stops a running worker via %s and preserves prior writes',
    async (method) => {
      const { ws } = await open()
      const controller = new AbortController()
      const running = ws.terminal(
        `run-ts -e 'await fs.write("ready", "yes"); while(true) {}' || echo bad`,
        { scheduled: true, call: 'mine', signal: controller.signal },
      )
      await expect.poll(() => ws.files.exists('ready'), { timeout: 3000 }).toBe(true)
      expect(ws.interrupt({ call: 'another' })).toBe(false)
      if (method === 'interrupt') expect(ws.interrupt({ call: 'mine' })).toBe(true)
      else controller.abort()
      expect(await running).toMatchObject({ exitCode: 130, stdout: '', commit: expect.any(String) })
      expect((await ws.terminal('cat ready')).stdout).toBe('yes')
    },
  )
})
