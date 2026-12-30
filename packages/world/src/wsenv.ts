/**
 * Test runs, as `ws-env run`: one terminal command run on a throwaway
 * copy of the session, with resources of its own.
 *
 * The copy has the session's files as they are, the command's own
 * pending edits included. Code in it, and every service it calls, gets
 * host objects the host makes for this run alone. They start empty, or
 * as a copy of the live data when the agent asks for one. The files and
 * the resources are dropped when the command ends.
 *
 * The host's `profile` says what a run may reach, so a run is only as
 * separate as the objects that gives. The world can't tell a live one.
 *
 * nontainer has the same command, and the same names for what a host
 * gives it.
 */

import { warn } from './inbox'
import { type CommandFactory, type HostCommand, type Profile, commandFactory } from './profile'
import type { Workspace } from './workspace'

/** The resources of one test run, shared by its code and by the services
 *  it calls. */
export class EnvironmentScope {
  readonly #made = new Map<string, unknown>()
  readonly #cleanup: (() => unknown)[] = []
  #closed = false

  constructor(
    /** The agent asked for copies of the live data, not empty ones. */
    readonly copyLive: boolean,
  ) {}

  /**
   * The resource named `key`, made on first use. Key it by what it
   * stands in for (a session's database), so that everything in the run
   * that reaches for it finds the same one. `close` is called when the
   * run ends. `make` may return a promise, which every caller shares.
   */
  resource<T>(key: string, make: () => T, close?: (value: Awaited<T>) => unknown): T {
    if (this.#closed) throw new Error('the test run has ended')
    if (!this.#made.has(key)) {
      const value = make()
      this.#made.set(key, value)
      this.#cleanup.push(async () => {
        let made: Awaited<T>
        try {
          made = await value
        } catch {
          return // whoever asked for it was told
        }
        await close?.(made)
      })
    }
    return this.#made.get(key) as T
  }

  /** @internal The last made goes first. One that can't be closed
   *  doesn't keep the others, or change what the run gave. */
  async _close(): Promise<void> {
    this.#closed = true
    for (const close of this.#cleanup.splice(0).reverse()) {
      try {
        await close()
      } catch (e) {
        warn("a test run's resource could not be closed", e)
      }
    }
    this.#made.clear()
  }
}

/** What a host is asked to give resources for. */
export interface EnvironmentContext {
  /** The run's resources. */
  readonly scope: EnvironmentScope
  /** The session whose code will run: the caller's own, or one whose
   *  service the run calls. */
  readonly target: string
  /** The session that asked: the one whose agent started the run, or
   *  one whose handler calls another service to answer. */
  readonly caller: string
  /** The commit whose code will run. */
  readonly revision: string
  /** `METHOD /api/NAME` for a service's handler, or null for the run's
   *  own command. */
  readonly route: string | null
}

export interface EnvironmentRunner {
  /**
   * The profile for one piece of a test run: its command, or a service
   * it calls. Give it no live host object, and only commands safe to
   * try: nothing else keeps a run from live data. Null refuses.
   */
  readonly profile: (ctx: EnvironmentContext) => Profile | null | Promise<Profile | null>
}

/** A test run under way, for the commands offered inside it. */
export interface TestRun {
  readonly runner: EnvironmentRunner
  readonly scope: EnvironmentScope
}

const USAGE = 'ws-env run [--copy-live] [--] COMMAND [ARG ...]'

const help = (services: boolean) => `usage: ${USAGE}
Run one command on test data, at the project root. It sees your files as they are now.
Its changes to files and data are discarded when it ends.
Test data starts empty. --copy-live starts with a copy of the live data.
${
  services
    ? `Services called in the run use test data too, and you can call your own.
  ws-env run --copy-live ws-service call SESSION:shared/NAME GET /api/PATH
`
    : ''
}  ws-env run --copy-live run-ts check.ts
Pipes, && and redirections belong to the shell outside, on live data. To do several
things on the same test data, quote them for sh, or do them in one script:
  ws-env run --copy-live sh -c 'COMMAND && COMMAND'
`

/** `arg` as one word of a shell script, whatever is in it. */
const quote = (arg: string) => `'${arg.replaceAll("'", "'\\''")}'`

const STDIN = '/tmp/ws-env-stdin'

function parse(args: readonly string[]): { copyLive: boolean; argv: readonly string[] } | null {
  let copyLive = false
  let i = 0
  for (; args[i]?.startsWith('-'); i++) {
    if (args[i] === '--') {
      i++
      break
    }
    if (args[i] !== '--copy-live' || copyLive) return null
    copyLive = true
  }
  const argv = args.slice(i)
  return argv[0] ? { copyLive, argv } : null
}

const SH = "sh takes -c 'COMMANDS', a FILE of commands, or commands on stdin"

/**
 * The shell script a run is given with `sh` (or `bash`), which the
 * terminal hasn't got as a command: the run's own shell runs it. Null
 * for any other command.
 */
async function shellScript(
  trial: Workspace,
  [name, ...args]: readonly string[],
  stdin: string,
): Promise<string | null> {
  if (name !== 'sh' && name !== 'bash') return null
  if (trial.settings.profile.commands?.[name] !== undefined) return null
  const [first, script] = args
  if (args.length === 0 && stdin !== '') return stdin
  if (stdin === '' && first === '-c' && script !== undefined && args.length === 2) return script
  if (stdin === '' && first !== undefined && !first.startsWith('-') && args.length === 1) {
    try {
      return await trial.files.readText(first)
    } catch (e) {
      throw new Error(`${name}: ${first}: ${(e as Error).message}`)
    }
  }
  throw new Error(SH)
}

export interface EnvironmentCommandOptions {
  readonly runTs: boolean
  /** Whether `commands` offers `ws-service`, for the help. */
  readonly services: boolean
  /** The commands offered inside a run, beside its profile's. */
  readonly commands: (run: TestRun, signal: AbortSignal) => Readonly<Record<string, HostCommand>>
  /** What code run inside one gets, beside its profile's host objects. */
  readonly hostObjects: (run: TestRun) => NonNullable<Profile['hostObjects']>
  readonly signal?: AbortSignal
}

/** `ws-env` for `home`'s agent, whichever workspace its call runs on. */
export function environmentCommand(
  home: Workspace,
  runner: EnvironmentRunner,
  opts: EnvironmentCommandOptions,
): CommandFactory {
  return commandFactory(
    ({ ws }) =>
      async ({ args, stdin, stdout, signal }) => {
        const [verb, ...rest] = args
        if (verb === undefined || ['help', '--help', '-h'].includes(verb) || rest[0] === '--help') {
          stdout.write(help(opts.services))
          return { exitCode: 0, stderr: '' }
        }
        const given = verb === 'run' ? parse(rest) : null
        if (given === null) return { exitCode: 2, stderr: `usage: ${USAGE}` }
        const stop = opts.signal ? AbortSignal.any([opts.signal, signal]) : signal
        const scope = new EnvironmentScope(given.copyLive)
        try {
          const trial = await ws._openTrial(async (revision) => {
            const { session } = home
            return runner.profile({
              scope,
              target: session,
              caller: session,
              revision,
              route: null,
            })
          })
          if (trial === null) return { exitCode: 1, stderr: 'test runs are unavailable here' }
          try {
            const input = stdin.text()
            const shell = await shellScript(trial, given.argv, input)
            let script = shell ?? given.argv.map(quote).join(' ')
            if (input !== '' && shell === null) {
              await trial.files.write(STDIN, input)
              script += ` < ${STDIN}`
            }
            stop.throwIfAborted()
            const out = await trial.terminal(script, {
              commands: opts.commands({ runner, scope }, stop),
              hostObjects: opts.hostObjects({ runner, scope }),
              runTs: opts.runTs,
              signal: stop,
              _whole: true, // the outer shell pipes it on, or cuts it
            })
            stdout.write(out.stdout)
            return { exitCode: out.exitCode, stderr: out.stderr }
          } finally {
            await ws._dropTrial(trial)
          }
        } catch (e) {
          if (stop.aborted) return { exitCode: 130, stderr: 'cancelled' }
          return { exitCode: 1, stderr: e instanceof Error ? e.message : String(e) }
        } finally {
          await scope._close()
        }
      },
    {
      description:
        'Commands and code use live data. To try one on a copy, use ws-env run --copy-live COMMAND, which discards its changes to files and data.',
    },
  )
}
