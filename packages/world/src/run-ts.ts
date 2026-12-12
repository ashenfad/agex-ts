import type { CommandHandler } from '@agex-ts/termish'
import type { KernelOutput, ScriptInput } from './kernel/kernel'
import { dirname, resolve } from './path'

/** Source travels separately
 * from both the arguments and the input the program reads. */
export function runTs(
  evaluate: (code: string, cwd: string, script: ScriptInput) => Promise<KernelOutput>,
): CommandHandler {
  return async ({ args, stdin, stdout, fs, signal }) => {
    const [source, ...rest] = args
    if (source === '--help') {
      stdout.write(`run-ts FILE [args...] | run-ts -e CODE [args...] | run-ts - [args...]
With - or no arguments, read TypeScript source from stdin.
Read input as stdin (a string) and arguments as argv. Use console.log for
stdout and console.error for stderr. Return an exit code (0-255, default 0).
`)
      return { exitCode: 0, stderr: '' }
    }
    const cwd = fs.getcwd()
    let base = cwd
    let code: string
    let input = stdin.text()
    if (source === undefined || source === '-') {
      code = input
      input = ''
    } else if (source === '-e') {
      const inline = rest.shift()
      if (inline === undefined) return { exitCode: 2, stderr: 'expected code after -e' }
      code = inline
    } else {
      const path = resolve(source, cwd)
      base = dirname(path)
      code = new TextDecoder().decode(await fs.read(path))
    }
    const out = await evaluate(code, cwd, { base, stdin: input, argv: rest, signal })
    stdout.write(out.stdout)
    if (signal.aborted) return { exitCode: 130, stderr: 'cancelled' }
    if (out.error !== null) {
      return { exitCode: 1, stderr: out.stderr + (out.error.message || out.error.name) }
    }
    // A script's worker validates the return before rendering it.
    return { exitCode: Number(out.value), stderr: out.stderr }
  }
}
