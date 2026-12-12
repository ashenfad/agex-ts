import { describe, expect, it } from 'vitest'
import { MemoryFS } from '../src/fs/memory'
import { type CommandHandler, execute } from '../src/index'

const fail: CommandHandler = async ({ args, stdout }) => {
  stdout.write(args[1] ?? '')
  return { exitCode: Number(args[0]), stderr: args[2] ?? '' }
}

describe('pipefail', () => {
  const run = (script: string, pipefail = true) =>
    execute(script, new MemoryFS(), { pipefail, commands: { fail } })

  it('passes output along and remembers the rightmost failure for this pipeline only', async () => {
    await expect(run("fail 7 'two words' | cat")).rejects.toMatchObject({
      exitCode: 7,
      partialOutput: 'two words',
      displayStderr: '',
    })
    expect(await run('fail 7 | fail 9 | cat && echo bad || echo $?; true | cat; echo $?')).toBe(
      '9\n0\n',
    )
    await expect(run('fail 7 | fail 2')).rejects.toMatchObject({ exitCode: 2 })
  })

  it('routes stderr once, keeping it out of the pipe unless merged', async () => {
    const cmd = 'fail 7 data warning'
    expect(await run(`${cmd} | tr a-z A-Z || echo $?`)).toBe('warning\nDATA7\n')
    expect(await run(`${cmd} 2>err | tr a-z A-Z || cat err`)).toBe('DATAwarning\n')
    await expect(run(`${cmd} 2>&1 | tr a-z A-Z`)).rejects.toMatchObject({
      exitCode: 7,
      partialOutput: 'DATAWARNING\n',
      displayStderr: '',
    })
    await expect(run('missing 2>&1 | cat')).rejects.toMatchObject({
      exitCode: 127,
      partialOutput: 'missing: command not found\n',
    })
  })

  it('leaves the default silent, merged and hard failure paths alone', async () => {
    expect(await run('false | cat', false)).toBe('')
    expect(await run('fail 7 data warning 2>&1 | cat', false)).toBe('datawarning\n')
    await expect(run('fail 7 data warning | tr a-z A-Z', false)).rejects.toMatchObject({
      exitCode: 7,
      partialOutput: 'data',
      displayStderr: 'fail: warning',
    })
  })
})
