import { type CommandFactory, commandFactory } from './profile'
import { type ActionOptions, type Sessions, type SessionsArgs, act } from './sessions'

const HELP = `usage: ws-sessions ask [--wait] [--allow-nothing] [--name NAME | --resume NAME]
                       [--path PATH ... | --paths JSON] [--inherit fresh|full]
                       [--fork-from REF] TASK
       ws-sessions list | ls
       ws-sessions result | cancel | kill | pin NAME
Quote one task or use - to read stdin. Empty input skips the ask.
A new delegate starts at your last commit. Finish edits in a separate call first,
or pipe new content with cat FILE | ws-sessions ask -.
Repeat --path to narrow its view, or use --paths '[]' for none.
Use --wait if you need the answer now. Otherwise it comes as a note.
With --allow-nothing a delegate can report nothing. No note is sent and
--wait prints nothing. Read its reason later with ws-sessions result NAME.
Treat answers as evidence. Inspect work with ws-git diff NAME.
`

function parse(argv: readonly string[], input: () => string): SessionsArgs | null {
  const [verb, ...args] = argv
  const action = verb === 'ls' ? 'list' : verb === 'kill' ? 'cancel' : verb
  if (action === 'list' && args.length === 0) return { action }
  if (action === 'result' || action === 'cancel' || action === 'pin') {
    if (args.length !== 1 || !args[0]?.trim()) throw new Error(HELP)
    return { action, name: args[0] }
  }
  if (action !== 'ask') throw new Error(HELP)
  const words: string[] = []
  const options: {
    name?: string
    resume?: string
    fork_from?: string
    inherit?: string
    paths?: string[]
    wait?: boolean
    allow_nothing?: boolean
  } = {}
  const seen = new Set<string>()
  while (args.length > 0) {
    const flag = args.shift() as string
    if (flag === '--') {
      words.push(...args)
      break
    }
    if (flag === '-' || !flag.startsWith('-')) {
      words.push(flag)
      continue
    }
    if (flag !== '--path' && seen.has(flag)) throw new Error(`duplicate option ${flag}`)
    seen.add(flag)
    if (flag === '--allow-nothing') {
      options.allow_nothing = true
      continue
    }
    if (flag === '--wait') {
      options.wait = true
      continue
    }
    if (!['--name', '--resume', '--path', '--paths', '--inherit', '--fork-from'].includes(flag)) {
      throw new Error(`unknown option ${flag}, see ws-sessions --help`)
    }
    const value = args.shift()
    if (!value?.trim() || value.startsWith('--')) throw new Error(`${flag} needs a value`)
    if (seen.has('--path') && seen.has('--paths')) throw new Error('choose --path or --paths')
    switch (flag) {
      case '--name':
        options.name = value
        break
      case '--resume':
        options.resume = value
        break
      case '--fork-from':
        options.fork_from = value
        break
      case '--inherit':
        if (value !== 'full' && value !== 'fresh') throw new Error('--inherit takes fresh or full')
        options.inherit = value
        break
      case '--path':
        options.paths ??= []
        options.paths.push(value)
        break
      case '--paths': {
        const paths: unknown = JSON.parse(value)
        if (!Array.isArray(paths) || !paths.every((p) => typeof p === 'string'))
          throw new Error('--paths needs a JSON list of paths')
        options.paths = paths
        break
      }
    }
  }
  if (options.name && options.resume) throw new Error('choose --name or --resume')
  if (words.length !== 1) throw new Error('ask needs one quoted task or - for stdin')
  const task = words[0] === '-' ? input() : (words[0] as string)
  if (!task.trim()) {
    if (words[0] === '-') return null
    throw new Error('ask needs a task')
  }
  return { action, task, ...options }
}

export function sessionsCommand(helper: Sessions, opts: ActionOptions): CommandFactory {
  return commandFactory(
    ({ ws }) =>
      async ({ args, stdin, stdout, signal }) => {
        if (
          (args.length === 1 && (args[0] === '--help' || args[0] === '-h')) ||
          (args.length === 2 && args[0] === 'ask' && args[1] === '--help')
        ) {
          stdout.write(HELP)
          return { exitCode: 0, stderr: '' }
        }
        let parsed: SessionsArgs | null
        try {
          parsed = parse(args, () => stdin.text())
        } catch (error) {
          return { exitCode: 2, stderr: error instanceof Error ? error.message : String(error) }
        }
        if (parsed === null) return { exitCode: 0, stderr: '' }
        if (signal.aborted || opts.signal?.aborted) return { exitCode: 130, stderr: 'cancelled' }
        const warning =
          parsed.action === 'ask' && !parsed.resume && !parsed.fork_from && ws._pendingFiles()
        const result = await act(
          helper,
          parsed,
          {
            ...opts,
            signal: opts.signal ? AbortSignal.any([opts.signal, signal]) : signal,
          },
          { ws },
        )
        if (result.isError) return { exitCode: 1, stderr: result.text }
        if (result.text) stdout.write(`${result.text}\n`)
        return {
          exitCode: 0,
          stderr: warning ? 'delegate sees the last commit, excluding pending edits\n' : '',
        }
      },
    {
      description:
        "Delegate with ws-sessions ask [--wait] [--name NAME | --resume NAME] 'task' or pipe a task into ws-sessions ask -. A delegate sees your last commit. Its answer arrives as a note unless you wait for it. See ws-sessions --help.",
    },
  )
}
