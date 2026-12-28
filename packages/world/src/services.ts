/**
 * Services: the routes of a session's app that other sessions may call,
 * as `ws-service`.
 *
 * A handler is a module `app/api/NAME.js` (or `.ts`) that exports a
 * function per method, taking the web's `Request` and returning a
 * `Response`. A session offers some of its routes by listing them in
 * `shared/NAME/service.toml`; nothing else of its app can be called.
 *
 * A call is answered by the app's own committed code, with the host
 * objects its session has, in a worker of its own. No agent wakes. The
 * caller gets the JSON a handler answered with, or the status it failed
 * with, and nothing else of what the handler said or threw.
 *
 * The host says whose services may be called, and opens each one. Like
 * the peer commands, the grant is read at every call and isn't passed
 * to a fork, a delegate or a schedule.
 *
 * nontainer has the same files and rules for handlers in Python.
 */

import { type FileSystem, FsError } from '@agex-ts/termish'
import { parse } from 'smol-toml'
import { type KeyReader, WorldFS } from './fs'
import { warn } from './inbox'
import type { HandlerResponse, SerializedError } from './kernel/messages'
import { exportedNames } from './kernel/modules'
import { VIEW_KEY } from './layout'
import { SESSION_ID_RE } from './names'
import { joinPath, resolve } from './path'
import type { SendTo } from './peers'
import { type CommandFactory, commandFactory } from './profile'
import { ViewFS, parseView } from './views'
import type { Workspace } from './workspace'
import type { TestRun } from './wsenv'

/** One call of a service, as the host is told of it. */
export interface ServiceCall {
  readonly caller: string
  /** `SESSION:shared/NAME`. */
  readonly source: string
  /** `METHOD /api/NAME`, without the query. */
  readonly route: string
  /** The commit whose code answered. */
  readonly commit: string
  readonly outcome: 'ok' | 'failed' | 'timeout' | 'cancelled'
  /** The handler's status, or null if it didn't answer. */
  readonly status: number | null
  /** Why it failed, which the caller isn't told. */
  readonly error: string | null
  /** Seconds it took. */
  readonly elapsed: number
  /** Made in a test run (`ws-env run`), so on test data. */
  readonly test: boolean
}

export interface ServiceOptions {
  /** The sessions whose services may be called, or a function asked at
   *  each call. The caller can call its own in a test run alone. */
  readonly sessions: SendTo
  /**
   * Open `ref` (`session@commit`) to answer a call, usually with
   * `store.resolve(ref, { profile })`. The profile is the answering
   * session's: its host objects are what its handlers can reach. The
   * workspace is closed after the call. Not used in a test run, whose
   * profiles come from `ToolOptions.environment`.
   */
  readonly open: (ref: string) => Workspace | Promise<Workspace>
  /** The longest a call may take, in seconds (default 10), from opening
   *  the session to its answer. */
  readonly timeout?: number
  /** Told of every call that reached a session. */
  readonly onCall?: (call: ServiceCall) => void
}

/** What names an offer, as nontainer's Commons takes it. */
export const OFFER_NAME = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/

const ROUTE = /^(GET|POST|PUT|DELETE|PATCH) \/api\/([A-Za-z0-9][A-Za-z0-9_-]*)$/
const MAX_ROUTES = 128
const MAX_DECLARATION = 64 * 1024
const MAX_HANDLER = 256 * 1024
const MAX_QUERY = 8192
const MAX_BODY = 1 << 20
const DEFAULT_SERVICE_TIMEOUT = 10
const MAX_SAID = 2000

const CALL = 'ws-service call SESSION:shared/NAME METHOD /api/PATH[?QUERY] [--json JSON|@file]'

const help = (testable: boolean) => `usage: ${CALL}
       ws-service check NAME
call asks another session's app and prints its JSON answer. The app's own code answers
with its live data. No agent wakes. Find services with ws-sessions directory, and read
SESSION:shared/NAME/ABOUT.md with ws-git show before a call that writes.
GET takes a query string. The other methods also take --json.
A failure prints the HTTP status and exits nonzero.
check looks over your own shared/NAME/service.toml against app/api/, running nothing.

To offer routes of your app, write each as a module that exports its methods:
  // app/api/events.js answers /api/events. A name starting with _ is private.
  export async function GET(request) {
    const day = new URL(request.url).searchParams.get('day')
    return Response.json({ events: await eventsOn(day) })
  }
Import what it needs of the host from 'host'. Keep logic in modules your page can share.
List the routes others may call in shared/NAME/service.toml, and say what they take and
return in shared/NAME/ABOUT.md:
  [service]
  routes = ["GET /api/events", "POST /api/events"]
Then run check and commit with ws-git, or other sessions can't read ABOUT.md.
${testable ? `Try a call on test data, your own service's included, with ws-env run --copy-live ${CALL}\n` : ''}\
Every session that can call your services can use every route listed, writes included.
`

interface Service {
  readonly routes: readonly string[]
  readonly errors: readonly string[]
}

/** The command that calls a route on a copy of the live data. */
const tryIt = (source: string, route: string) =>
  `ws-env run --copy-live ws-service call ${source} ${route}`

const invalid = (...errors: string[]): Service => ({ routes: [], errors })

/** The files `session` holds in `committed`, as its agent sees them. */
export async function committedFiles(committed: KeyReader, root: string): Promise<ViewFS> {
  const fs = new ViewFS(new WorldFS(committed, { cwd: root }), root)
  fs.setView(parseView(await committed.get(VIEW_KEY)))
  return fs
}

/** What a `service.toml` declares, before its handlers are looked at. */
export function declared(raw: Uint8Array): Service {
  if (raw.length > MAX_DECLARATION) return invalid('service.toml exceeds 64 KiB')
  let doc: Record<string, unknown>
  try {
    doc = parse(new TextDecoder('utf-8', { fatal: true }).decode(raw))
  } catch {
    return invalid('Invalid TOML in service.toml')
  }
  const service = doc.service
  if (typeof service !== 'object' || service === null || Array.isArray(service)) {
    return invalid('Expected [service] with routes in service.toml')
  }
  const errors: string[] = []
  if (`${Object.keys(doc)}` !== 'service' || `${Object.keys(service)}` !== 'routes') {
    errors.push('Only [service] with routes is supported in service.toml')
  }
  const listed = (service as { routes?: unknown }).routes
  if (!Array.isArray(listed) || listed.length < 1 || listed.length > MAX_ROUTES) {
    return invalid(...errors, `Expected 1 to ${MAX_ROUTES} routes`)
  }
  const routes = new Set<string>()
  for (const [i, route] of listed.entries()) {
    if (typeof route !== 'string' || !ROUTE.test(route)) {
      const shown = typeof route === 'string' ? ` ${JSON.stringify(route.slice(0, 120))}` : ''
      errors.push(
        `routes[${i}]${shown}: expected METHOD /api/NAME (GET, POST, PUT, DELETE or PATCH)`,
      )
    } else if (routes.has(route)) errors.push(`Duplicate route ${route}`)
    else routes.add(route)
  }
  return { routes: [...routes].sort(), errors }
}

async function readIf(fs: FileSystem, path: string): Promise<Uint8Array | null> {
  try {
    return await fs.read(path)
  } catch (e) {
    if (e instanceof FsError) return null
    throw e
  }
}

/** The module that answers a route, and its source; null for none. */
async function handlerOf(fs: FileSystem, root: string, route: string) {
  const name = (ROUTE.exec(route) as RegExpExecArray)[2] as string
  for (const extension of ['js', 'ts']) {
    const path = joinPath(root, `app/api/${name}.${extension}`)
    const source = await readIf(fs, path)
    if (source !== null) return { path, source }
  }
  return null
}

/** Check a declaration and every handler it names, running none of them.
 *  Anything wrong withdraws the whole service. */
async function readService(fs: FileSystem, root: string, name: string): Promise<Service> {
  const raw = await readIf(fs, joinPath(root, `shared/${name}/service.toml`))
  if (raw === null) return invalid('Missing service.toml')
  const { routes, errors } = declared(raw)
  const problems = [...errors]
  for (const route of routes) {
    const handler = await handlerOf(fs, root, route)
    const method = route.split(' ')[0] as string
    if (handler === null) problems.push(`${route}: missing handler module`)
    else if (handler.source.length > MAX_HANDLER) {
      problems.push(`${route}: handler exceeds 256 KiB`)
    } else if (!exportedNames(new TextDecoder().decode(handler.source)).has(method)) {
      problems.push(`${route}: missing export ${method}`)
    }
  }
  return { routes, errors: problems }
}

/** What `ws-service check` says of the caller's own files. */
async function check(fs: FileSystem, home: Workspace, name: string, testable: boolean) {
  const { root } = home
  const { routes, errors } = await readService(fs, root, name)
  const about = await readIf(fs, joinPath(root, `shared/${name}/ABOUT.md`))
  const problems = [...errors]
  if (about === null || !new TextDecoder().decode(about).trim()) problems.push('Missing ABOUT.md')
  if (problems.length > 0) throw new Error([`shared/${name}:`, ...problems].join('\n'))
  const attempt = testable
    ? `To try a route on a copy of your data: ${tryIt(`${home.session}:shared/${name}`, routes[0] as string)}`
    : 'To try a handler, import it in code and pass it a Request. It uses your live data.'
  return `shared/${name}:\n${routes.join('\n')}\nThis checked names, not behavior. ${attempt}\nCommit with ws-git so other sessions can read ABOUT.md.\n`
}

const isError = (answer: HandlerResponse | SerializedError): answer is SerializedError =>
  'message' in answer

/** `promise`, or a rejection as soon as `signal` aborts. */
function orAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const stop = () => reject(signal.reason)
    if (signal.aborted) stop()
    signal.addEventListener('abort', stop, { once: true })
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop))
  })
}

export interface ServiceCommandOptions {
  readonly signal?: AbortSignal
  readonly testable?: boolean
  readonly run?: TestRun
}

/** A call this command refuses or that failed, in words for the agent. */
class ServiceError extends Error {}

/** `ws-service` for `home`'s agent. `testable` says it has `ws-env run`
 *  too. In a test run, `run`, every call uses the run's resources. */
export function serviceCommand(
  home: Workspace,
  options: ServiceOptions,
  { signal: outer, run, testable = run !== undefined }: ServiceCommandOptions = {},
): CommandFactory {
  const seconds = options.timeout ?? DEFAULT_SERVICE_TIMEOUT
  if (!Number.isFinite(seconds) || seconds <= 0) {
    throw new TypeError('services.timeout is a positive number of seconds')
  }
  if (typeof options.sessions === 'string') {
    throw new TypeError('services.sessions needs a list of session ids')
  }

  /** The commit that answers for `source` now, once `route` is found in
   *  what it offers there. In a test run the caller's own is the run's
   *  copy, `trial`, as it is now. */
  async function find(source: string, route: string, trial: Workspace) {
    const [session = '', name = ''] = source.split(':shared/')
    if (!SESSION_ID_RE.test(session) || !OFFER_NAME.test(name)) {
      throw new ServiceError(
        `Unknown service ${source}. Name one as SESSION:shared/NAME, from ws-sessions directory.`,
      )
    }
    const own = session === home.session
    if (own && !run) {
      throw new ServiceError(
        `That is this session's own app. ${testable ? `Try it on a copy of its data: ${tryIt(source, route)}` : 'Import its handler in code instead.'}`,
      )
    }
    if (!own) {
      const { sessions } = options
      const allowed = new Set(typeof sessions === 'function' ? await sessions() : sessions)
      if (!allowed.has(session) || !(await home.store.exists(session))) {
        throw new ServiceError('service unavailable')
      }
    }
    const { repo } = home.store
    const commit = own
      ? await trial.commit({ tool: 'ws-env run' })
      : await repo.branches.get(session)
    const files = await committedFiles((await repo.snapshot({ commit })) as KeyReader, home.root)
    const { routes, errors } = await readService(files, home.root, name)
    if (errors.length > 0) throw new ServiceError(`Invalid service. ${errors.join('\n')}`)
    if (!routes.includes(route)) {
      throw new ServiceError(`unknown route. ${source} offers ${routes.join(', ')}`)
    }
    const handler = await handlerOf(files, home.root, route)
    return {
      own,
      session,
      commit,
      ref: `${own ? trial.session : session}@${commit}`,
      path: (handler as { path: string }).path,
    }
  }

  /** Open `ref` to answer: as the host does, or on a test run's
   *  resources, never the live ones `options.open` gives. */
  async function open(ref: string, target: string, revision: string, route: string) {
    if (!run) return options.open(ref)
    const { runner, scope } = run
    const caller = home.session
    const profile = await runner.profile({ scope, target, caller, revision, route })
    if (profile === null) throw new ServiceError('service unavailable in a test run')
    return home.store.resolve(ref, { root: home.root, profile })
  }

  async function call(
    source: string,
    method: string,
    path: string,
    body: string | null,
    trial: Workspace,
    stop: AbortSignal,
  ) {
    const [pathname = '', ...rest] = path.split('?')
    const query = rest.join('?')
    if (path.includes('#') || query.length > MAX_QUERY) throw new ServiceError('unknown route')
    const route = `${method} ${pathname}`
    const { own, session, commit, ref, path: module } = await find(source, route, trial)
    const started = performance.now()
    const deadline = AbortSignal.timeout(seconds * 1000)
    const signal = AbortSignal.any([stop, deadline])
    const told = { status: null as number | null, error: null as string | null }
    let outcome: ServiceCall['outcome'] = 'failed'
    try {
      const opening = open(ref, session, commit, route)
      let app: Workspace
      try {
        app = await orAborted(opening, signal)
      } catch (e) {
        // One that opens after the deadline has nothing left to do.
        opening.then((late) => late.close()).catch(() => undefined)
        throw e
      }
      try {
        if (!app.frozen || app.ref !== ref) throw new Error(`services.open must open ${ref}`)
        const answer = await app._respond(
          module,
          {
            method,
            url: `http://app${path}`,
            headers: body === null ? {} : { 'content-type': 'application/json' },
            body,
          },
          signal,
        )
        signal.throwIfAborted()
        if (isError(answer)) {
          told.status = 500
          throw new Error(`${answer.name}: ${answer.message}`)
        }
        told.status = answer.status
        if (answer.status < 200 || answer.status > 299) {
          // What it said is for its own session alone.
          const said = own ? `: ${new TextDecoder().decode(answer.body).slice(0, MAX_SAID)}` : ''
          throw new Error(`the handler answered ${answer.status}${said}`)
        }
        const value = read(answer)
        outcome = 'ok'
        return value
      } finally {
        await app.close()
      }
    } catch (e) {
      told.error = e instanceof Error ? e.message : String(e)
      if (stop.aborted) outcome = 'cancelled'
      else if (deadline.aborted) outcome = 'timeout'
      if (e instanceof ServiceError) throw e
      // Never what another session's handler said: only that it failed.
      if (outcome === 'cancelled') throw new ServiceError('service cancelled, outcome unknown')
      if (outcome === 'timeout') {
        throw new ServiceError('service deadline exceeded, outcome unknown')
      }
      const failed = told.status !== null && (told.status < 200 || told.status > 299)
      const empty =
        run && !run.scope.copyLive
          ? '\nThis run began with empty test data. ws-env run --copy-live copies the live data.'
          : ''
      const why = own
        ? `: ${told.error}`
        : `${failed ? ` (HTTP ${told.status})` : ''}. Read its guide: ws-git show ${source}/ABOUT.md`
      throw new ServiceError(`service request failed${why}${empty}`)
    } finally {
      const elapsed = (performance.now() - started) / 1000
      try {
        options.onCall?.({
          ...{ caller: home.session, source, route, commit, outcome, ...told, elapsed },
          test: run !== undefined,
        })
      } catch (e) {
        warn('services.onCall failed', e)
      }
    }
  }

  return commandFactory(
    ({ ws }) =>
      async ({ args, fs, stdout, signal }) => {
        const [verb, ...rest] = args
        if (verb === undefined || rest.at(-1) === '--help' || ['help', '--help'].includes(verb)) {
          stdout.write(help(testable))
          return { exitCode: 0, stderr: '' }
        }
        const stop = outer ? AbortSignal.any([outer, signal]) : signal
        try {
          const [name = '', given = '', path = '', flag, json] = rest
          if (verb === 'check' && rest.length === 1 && OFFER_NAME.test(name)) {
            stdout.write(await check(fs, home, name, testable))
            return { exitCode: 0, stderr: '' }
          }
          const plain = rest.length === 3
          if (verb !== 'call' || !(plain || (rest.length === 5 && flag === '--json'))) {
            throw new ServiceError(help(testable))
          }
          const method = given.toUpperCase()
          if (method === 'GET' && !plain) {
            throw new ServiceError('GET takes a query string, not --json')
          }
          const body = plain ? null : await jsonBody(fs, json as string)
          stop.throwIfAborted()
          stdout.write(`${JSON.stringify(await call(name, method, path, body, ws, stop))}\n`)
          return { exitCode: 0, stderr: '' }
        } catch (e) {
          return {
            exitCode: stop.aborted ? 130 : 1,
            stderr: e instanceof Error ? e.message : String(e),
          }
        }
      },
    {
      description:
        "Ask another session's app with ws-service call SESSION:shared/NAME GET /api/PATH, for services ws-sessions directory lists. To let other sessions call your app, see ws-service --help.",
    },
  )
}

/** A `--json` value, checked and as it will be sent. */
async function jsonBody(fs: FileSystem, value: string): Promise<string> {
  let raw = new TextEncoder().encode(value)
  if (value.startsWith('@')) {
    const file = await readIf(fs, resolve(value.slice(1), fs.getcwd()))
    if (file === null) throw new ServiceError('Cannot read --json file')
    raw = new Uint8Array(file)
  }
  if (raw.length > MAX_BODY) throw new ServiceError('--json exceeds 1 MiB')
  const text = new TextDecoder().decode(raw)
  try {
    JSON.parse(text)
  } catch {
    throw new ServiceError('Invalid --json body')
  }
  return text
}

/** The JSON a handler answered with. One that only says it is done, as
 *  a 204 does, answers null. */
function read({ type, body }: HandlerResponse): unknown {
  if (body.length === 0) return null
  if ((type.split(';')[0] as string).trim().toLowerCase() !== 'application/json') {
    throw new Error(`the handler answered with ${type || 'no content type'}, not JSON`)
  }
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body))
}
