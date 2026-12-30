import type { CommandHandler } from '@agex-ts/termish'
import type { KernelOutput, ScriptInput } from './kernel/kernel'
import { MAX_SCRIPT_OUTPUT } from './kernel/messages'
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
Write the entry script as an async function body. Use top-level await
and return an integer exit code (0-255, default 0). Put exports in imported
modules. Read stdin as a string. argv[0] is the first argument you pass.
Use console.log for stdout and console.error for stderr.
With - or no arguments, stdin supplies the source and the script reads "".

echo hello | run-ts -e 'console.log(argv[0], stdin.trim())' greeting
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
    // Never a quiet cut: what reads this next can't tell part of a table
    // from all of it.
    const cut = out.truncated
      ? `printed more than ${MAX_SCRIPT_OUTPUT.toLocaleString('en')} characters, so its output is incomplete. Write large results with fs.write`
      : null
    if (out.error !== null) {
      const failed = out.error.message || out.error.name
      return { exitCode: 1, stderr: out.stderr + failed + (cut === null ? '' : `\n${cut}`) }
    }
    if (cut !== null) return { exitCode: 1, stderr: out.stderr + cut }
    // A script's worker validates the return before rendering it.
    return { exitCode: Number(out.value), stderr: out.stderr }
  }
}
