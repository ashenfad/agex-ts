/**
 * Services: the routes of a session's app that other sessions may call,
 * as `ws-service` in the terminal and `services` in code.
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
 * Code calls a service by a name its session linked to one (`links.ts`).
 * A handler can call services too, by its own session's links. What one
 * call leads to shares its deadline and its budget, and can't come back
 * to a session already waiting in it.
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
import {
  LINKS_FILE,
  type Link,
  OFFER_NAME,
  ROUTE,
  formatLinks,
  parseLinks,
  readRoutes,
  sourceOf,
} from './links'
import { joinPath, resolve } from './path'
import type { SendTo } from './peers'
import {
  type CommandFactory,
  type HostCall,
  type StubbedHost,
  commandFactory,
  withCall,
  withStub,
} from './profile'
import { ViewFS, parseView } from './views'
import type { Workspace } from './workspace'
import type { TestRun } from './wsenv'

/** One call of a service, as the host is told of it. */
export interface ServiceCall {
  /** The session whose agent or code started it. */
  readonly origin: string
  /** The session that asked: the origin, or one whose handler called
   *  another service to answer. */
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
   *  each call with the session that asks: the agent's own, or one whose
   *  handler calls another service. An agent can call its own session's
   *  in a test run alone. */
  readonly sessions: SendTo | ((caller: string) => ReturnType<Extract<SendTo, () => unknown>>)
  /**
   * Open `ref` (`session@commit`) to answer a call, usually with
   * `store.resolve(ref, { profile })`. The profile is the answering
   * session's: its host objects are what its handlers can reach. The
   * workspace is closed after the call. Not used in a test run, whose
   * profiles come from `ToolOptions.environment`.
   */
  readonly open: (ref: string) => Workspace | Promise<Workspace>
  /** The longest a call may take, in seconds (default 10), from opening
   *  the session to its answer, with every call its handler makes. */
  readonly timeout?: number
  /** Told of every call that reached a session. */
  readonly onCall?: (call: ServiceCall) => void
}

const MAX_DECLARATION = 64 * 1024
const MAX_HANDLER = 256 * 1024
const MAX_QUERY = 8192
const MAX_BODY = 1 << 20
const DEFAULT_SERVICE_TIMEOUT = 10
const MAX_SAID = 2000
/** How many sessions may wait on each other in one call. */
const MAX_DEPTH = 4
/** How many calls one call may lead to, itself included. */
const MAX_CALLS = 32
/** How many calls one run of code has under way at once. The rest wait. */
const AT_ONCE = 4

const CALL = 'ws-service call SESSION:shared/NAME METHOD /api/PATH[?QUERY] [--json JSON|@file]'

const help = (testable: boolean) => `usage: ${CALL}
       ws-service use SESSION:shared/NAME [--as LOCAL]
       ws-service ls [--json] | refresh LOCAL | remove LOCAL
       ws-service check NAME
call asks another session's app and prints its JSON answer. The app's own code answers
with its live data. No agent wakes. Find services with ws-sessions directory, and read
SESSION:shared/NAME/ABOUT.md with ws-git show before a call that writes.
GET takes a query string. The other methods also take --json.
A failure prints the HTTP status and exits nonzero.

To call one from code, a script or your app's handlers, link it with use, then:
  import { services } from 'host'
  const { events } = await services.get('calendar', '/api/events', { params: { day } })
  await services.post('calendar', '/api/events', { title, day })
A refusal throws services.ServiceError with its HTTP status. Links are kept in
${LINKS_FILE}, with the routes offered when you linked. ls shows what changed since,
and refresh takes on the routes offered now.
${testable ? `Try either on test data, your own service's routes included:\n  ws-env run --copy-live ${CALL}\n  ws-env run --copy-live run-ts check.ts\n` : ''}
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
Then run check, which looks them over and runs nothing, and commit with ws-git, or other
sessions can't read ABOUT.md.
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
  const listed = readRoutes((service as { routes?: unknown }).routes)
  return { routes: listed.routes, errors: [...errors, ...listed.errors] }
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
    } else if (!(await exportedNames(new TextDecoder().decode(handler.source))).has(method)) {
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

/** A call this refuses or that failed, in words for the agent. */
class ServiceError extends Error {
  constructor(
    message: string,
    /** The handler's status, when that is why. */
    readonly status: number | null = null,
  ) {
    super(message)
  }
}

/** One call and those it leads to. */
interface Chain {
  readonly stop: AbortSignal
  readonly deadline: AbortSignal
  /** Calls it may still make. */
  left: number
}

/** Who asks, and how they came to. */
interface Asker {
  /** The sessions waiting, from the agent's own to the one asking. */
  readonly path: readonly string[]
  /** The workspace that asks. */
  readonly ws: Workspace
  readonly signal: AbortSignal
  readonly chain?: Chain
}

export interface CallerOptions {
  /** The agent has `ws-env run`, for texts that name it. */
  readonly testable?: boolean
  /** In a test run, every call uses the run's resources. */
  readonly run?: TestRun
}

/** Calls services for `home`'s agent, and for the handlers that answer. */
class Caller {
  readonly testable: boolean
  readonly #run: TestRun | undefined
  readonly #seconds: number

  constructor(
    readonly home: Workspace,
    readonly options: ServiceOptions,
    { run, testable = run !== undefined }: CallerOptions,
  ) {
    this.testable = testable
    this.#run = run
    this.#seconds = options.timeout ?? DEFAULT_SERVICE_TIMEOUT
    if (!Number.isFinite(this.#seconds) || this.#seconds <= 0) {
      throw new TypeError('services.timeout is a positive number of seconds')
    }
    if (typeof options.sessions === 'string') {
      throw new TypeError('services.sessions needs a list of session ids')
    }
  }

  /** The sessions `caller` may ask. */
  async allowed(caller: string): Promise<Set<string>> {
    const { sessions } = this.options
    return new Set(typeof sessions === 'function' ? await sessions(caller) : sessions)
  }

  /** What another session offers as `source` now, checked. */
  async offer(source: string, caller: string) {
    const found = sourceOf(source)
    if (found === null) {
      throw new ServiceError(
        `Unknown service ${source}. Name one as SESSION:shared/NAME, from ws-sessions directory.`,
      )
    }
    const { session, name } = found
    if (!(await this.allowed(caller)).has(session) || !(await this.home.store.exists(session))) {
      throw new ServiceError('service unavailable')
    }
    const commit = await this.home.store.repo.branches.get(session)
    return { session, commit, ...(await this.#read(commit, name)) }
  }

  async #read(commit: string, name: string) {
    const { store, root } = this.home
    const files = await committedFiles((await store.repo.snapshot({ commit })) as KeyReader, root)
    const { routes, errors } = await readService(files, root, name)
    if (errors.length > 0) throw new ServiceError(`Invalid service. ${errors.join('\n')}`)
    return { files, routes }
  }

  /** Whether `source` is the agent's own app. */
  own(source: string): boolean {
    return source.startsWith(`${this.home.session}:shared/`)
  }

  /** The commit that answers for `source` now, once `route` is found in
   *  what it offers there. In a test run the agent's own is the run's
   *  copy, as it is now. */
  async #find(source: string, route: string, { path, ws }: Asker) {
    const own = this.own(source) && path.length === 1
    if (own && !this.#run) {
      throw new ServiceError(
        `That is this session's own app. ${this.testable ? `Try it on a copy of its data: ${tryIt(source, route)}` : 'Import its handler in code instead.'}`,
      )
    }
    if (!own && path.includes(source.split(':')[0] as string)) {
      throw new ServiceError(`${source} is waiting for this answer, so it can't be asked for one`)
    }
    let found: Awaited<ReturnType<Caller['offer']>>
    if (own) {
      const commit = await ws.commit({ tool: 'ws-env run' })
      const { session, name } = sourceOf(source) as { session: string; name: string }
      found = { session, commit, ...(await this.#read(commit, name)) }
    } else found = await this.offer(source, path.at(-1) as string)
    const { session, commit, files, routes } = found
    if (!routes.includes(route)) {
      throw new ServiceError(`unknown route. ${source} offers ${routes.join(', ')}`)
    }
    const handler = await handlerOf(files, this.home.root, route)
    return {
      own,
      session,
      commit,
      ref: `${own ? ws.session : session}@${commit}`,
      module: (handler as { path: string }).path,
    }
  }

  /** Open `ref` to answer: as the host does, or on a test run's
   *  resources, never the live ones `options.open` gives. */
  async #open(ref: string, target: string, revision: string, route: string, caller: string) {
    if (!this.#run) return this.options.open(ref)
    const { runner, scope } = this.#run
    const profile = await runner.profile({ scope, target, caller, revision, route })
    if (profile === null) throw new ServiceError('service unavailable in a test run')
    return this.home.store.resolve(ref, { root: this.home.root, profile })
  }

  /** Ask `source`, and give the JSON its handler answered with. */
  async ask(asker: Asker, source: string, method: string, url: string, body: string | null) {
    const [pathname = '', ...rest] = url.split('?')
    if (url.includes('#') || rest.join('?').length > MAX_QUERY) {
      throw new ServiceError('unknown route')
    }
    if (body !== null && new TextEncoder().encode(body).length > MAX_BODY) {
      throw new ServiceError('The body exceeds 1 MiB')
    }
    const { path } = asker
    if (path.length > MAX_DEPTH || (asker.chain && asker.chain.left-- <= 0)) {
      throw new ServiceError('service call limit exceeded')
    }
    const route = `${method} ${pathname}`
    const { own, session, commit, ref, module } = await this.#find(source, route, asker)
    const started = performance.now()
    const chain = asker.chain ?? {
      stop: asker.signal,
      deadline: AbortSignal.timeout(this.#seconds * 1000),
      left: MAX_CALLS - 1,
    }
    const { stop, deadline } = chain
    const signal = AbortSignal.any([asker.signal, stop, deadline])
    const told = { status: null as number | null, error: null as string | null }
    const caller = path.at(-1) as string
    let outcome: ServiceCall['outcome'] = 'failed'
    try {
      const opening = this.#open(ref, session, commit, route, caller)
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
        const headers: Record<string, string> =
          body === null ? {} : { 'content-type': 'application/json' }
        const answer = await app._respond(
          module,
          { method, url: `http://app${url}`, headers, body },
          signal,
          { services: this.client({ path: [...path, session], chain }) },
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
      if (deadline.aborted) outcome = 'timeout'
      else if (signal.aborted) outcome = 'cancelled'
      if (e instanceof ServiceError) throw e
      // Never what another session's handler said: only that it failed.
      if (outcome === 'cancelled') throw new ServiceError('service cancelled, outcome unknown')
      if (outcome === 'timeout') {
        throw new ServiceError('service deadline exceeded, outcome unknown')
      }
      const failed = told.status !== null && (told.status < 200 || told.status > 299)
      const empty =
        this.#run && !this.#run.scope.copyLive
          ? '\nThis run began with empty test data. ws-env run --copy-live copies the live data.'
          : ''
      const why = own
        ? `: ${told.error}`
        : `${failed ? ` (HTTP ${told.status})` : ''}. Read its guide: ws-git show ${source}/ABOUT.md`
      throw new ServiceError(
        `service request failed${why}${empty}`,
        failed ? (told.status as number) : null,
      )
    } finally {
      const elapsed = (performance.now() - started) / 1000
      const origin = path[0] as string
      try {
        this.options.onCall?.({
          ...{ origin, caller, source, route, commit, outcome, ...told, elapsed },
          test: this.#run !== undefined,
        })
      } catch (e) {
        warn('services.onCall failed', e)
      }
    }
  }

  /** `services`, for the code of one call, or of a handler in `chain`. */
  client({ path, chain }: Pick<Asker, 'path' | 'chain'>): StubbedHost {
    const turn = atOnce(AT_ONCE)
    return withStub(
      {
        request: withCall(
          async (
            call: HostCall | undefined,
            method: unknown,
            local: unknown,
            url: unknown,
            body: unknown,
          ) => {
            const { ws, signal } = call as HostCall
            try {
              if (typeof local !== 'string' || typeof url !== 'string') {
                throw new ServiceError(
                  "Name a service and a path: services.get('NAME', '/api/PATH')",
                )
              }
              const { source, routes } = await this.#linked(ws, local, path)
              const route = `${method} ${url.split('?')[0]}`
              if (!routes.includes(route)) {
                throw new ServiceError(
                  `'${local}' is linked for ${routes.join(', ')}, not ${route}. If it is offered now, run ws-service refresh ${local}`,
                )
              }
              const value = await turn(() =>
                this.ask(
                  { path, ws, signal, ...(chain && { chain }) },
                  source,
                  String(method),
                  url,
                  body as string | null,
                ),
              )
              return { value }
            } catch (e) {
              if (!(e instanceof ServiceError)) throw e
              return { error: e.message, status: e.status }
            }
          },
        ),
      },
      STUB,
    )
  }

  /** What `local` is linked to in the files of the code that asks. */
  async #linked(ws: Workspace, local: string, path: readonly string[]): Promise<Link> {
    const link = (await linksIn(ws.files.fs, this.home.root)).get(local)
    if (link !== undefined) return link
    if (path.length === 1) {
      const own = await this.#ownOffer(ws, local)
      if (own !== null) return own
    }
    const offers = path.length === 1 ? await this.#offering(local) : []
    const uses = offers.map((source) => `\n  ws-service use ${source}`).join('')
    throw new ServiceError(
      offers.length > 0
        ? `No service is linked as '${local}'. To link ${offers.length > 1 ? 'one' : 'it'}, run${uses}`
        : `No service is linked as '${local}'. Find it with ws-sessions directory, then run ws-service use SESSION:shared/NAME${OFFER_NAME.test(local) ? ` --as ${local}` : ''}`,
    )
  }

  /** What the agent's own app offers as `local`, so that a test run can
   *  try it from code as another session would call it. Outside one the
   *  call says so, and is refused. */
  async #ownOffer(ws: Workspace, local: string): Promise<Link | null> {
    const { root, session } = this.home
    if (!OFFER_NAME.test(local)) return null
    if (!(await ws.files.exists(joinPath(root, `shared/${local}/service.toml`)))) return null
    const { routes, errors } = await readService(ws.files.fs, root, local)
    if (errors.length > 0) throw new ServiceError(`Invalid service. ${errors.join('\n')}`)
    return { source: `${session}:shared/${local}`, routes }
  }

  /** The services offered as `name`, for a caller that hasn't linked one. */
  async #offering(name: string): Promise<string[]> {
    if (!OFFER_NAME.test(name)) return []
    const { home } = this
    const found: string[] = []
    for (const session of [...(await this.allowed(home.session))].slice(0, MAX_SOUGHT)) {
      if (session === home.session || !(await home.store.exists(session))) continue
      const source = `${session}:shared/${name}`
      try {
        await this.offer(source, home.session)
        found.push(source)
      } catch (e) {
        if (!(e instanceof ServiceError)) throw e
      }
    }
    return found
  }
}

/** How many sessions an unlinked name is looked for in. */
const MAX_SOUGHT = 100

/** Run at most `limit` of what it is given at once, the rest in turn. */
function atOnce(limit: number): <T>(work: () => Promise<T>) => Promise<T> {
  let running = 0
  const waiting: (() => void)[] = []
  return async (work) => {
    if (running >= limit) await new Promise<void>((resolve) => waiting.push(resolve))
    else running++
    try {
      return await work()
    } finally {
      // hands its place on, or gives it up
      const next = waiting.shift()
      if (next) next()
      else running--
    }
  }
}

/** Code's half of `services`, run in its worker: nontainer's names. */
const STUB = `(remote) => {
  class ServiceError extends Error {
    constructor(message, status) {
      super(message)
      this.name = 'ServiceError'
      this.status = status
    }
  }
  const pathWith = (path, params) => {
    if (params === undefined || params === null) return path
    if (String(path).includes('?')) throw new TypeError('Choose either a query string or params')
    const given = params instanceof URLSearchParams
      ? params
      : new URLSearchParams(
          Object.entries(params)
            .filter(([, value]) => value !== undefined && value !== null)
            .map(([name, value]) => [name, String(value)]),
        )
    const query = given.toString()
    return query ? path + '?' + query : path
  }
  const ask = async (method, name, path, body, options) => {
    const extra = Object.keys(options ?? {}).filter((key) => key !== 'params')
    if (extra.length > 0) {
      throw new TypeError('services.' + method.toLowerCase() + ' takes { params }, not ' + extra.join(', '))
    }
    const sent = body === undefined ? null : JSON.stringify(body)
    const answer = await remote.request(method, name, pathWith(path, options?.params), sent ?? null)
    if ('value' in answer) return answer.value
    if (answer.status === null) throw new Error(answer.error)
    throw new ServiceError(answer.error, answer.status)
  }
  // Like any call to the host, one that code doesn't wait for may fail
  // without ending the worker.
  const call = (...given) => {
    const answer = ask(...given)
    answer.catch(() => undefined)
    return answer
  }
  const services = { ServiceError, get: (name, path, options) => call('GET', name, path, undefined, options) }
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
    services[method.toLowerCase()] = (name, path, body, options) => call(method, name, path, body, options)
  }
  return Object.freeze(services)
}`

/** What a session's code is told `services` does. */
export const SERVICES_NOTE = `- services: other sessions' apps, by the names you link with ws-service use SESSION:shared/NAME in the terminal: \`await services.get('NAME', '/api/PATH', { params: { day: 'mon' } })\`, \`await services.post('NAME', '/api/PATH', body)\`, and put, patch and delete. They answer with parsed JSON from live data. A refusal throws services.ServiceError with its HTTP \`status\`. In a module: \`import { services } from 'host'\``

/** `services`, for one call of `home`'s agent that runs code. */
export function servicesHost(
  home: Workspace,
  options: ServiceOptions,
  opts: CallerOptions = {},
): StubbedHost {
  return new Caller(home, options, opts).client({ path: [home.session] })
}

export interface ServiceCommandOptions extends CallerOptions {
  readonly signal?: AbortSignal
}

/** `ws-service` for `home`'s agent. */
export function serviceCommand(
  home: Workspace,
  options: ServiceOptions,
  { signal: outer, ...opts }: ServiceCommandOptions = {},
): CommandFactory {
  const caller = new Caller(home, options, opts)
  const { testable } = caller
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
          if (LINK_VERBS.has(verb)) {
            stdout.write(await editLinks(caller, fs, verb, rest))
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
          const asker = { path: [home.session], ws, signal: stop }
          const value = await caller.ask(asker, name, method, path, body)
          stdout.write(`${JSON.stringify(value)}\n`)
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
        "Ask another session's app with ws-service call SESSION:shared/NAME GET /api/PATH, for services ws-sessions directory lists. To call one from code, link it with ws-service use. To let other sessions call your app, see ws-service --help.",
    },
  )
}

const LINK_VERBS = new Set(['use', 'ls', 'refresh', 'remove'])

/** The links in `fs`, as its files are now. */
async function linksIn(fs: FileSystem, root: string): Promise<Map<string, Link>> {
  const raw = await readIf(fs, joinPath(root, LINKS_FILE))
  if (raw === null) return new Map()
  try {
    return parseLinks(raw)
  } catch (e) {
    throw new ServiceError((e as Error).message)
  }
}

/** `ws-service use`, `ls`, `refresh` and `remove`. */
async function editLinks(
  caller: Caller,
  fs: FileSystem,
  verb: string,
  args: readonly string[],
): Promise<string> {
  const { root, session } = caller.home
  const links = await linksIn(fs, root)
  const save = async () => {
    const path = joinPath(root, LINKS_FILE)
    if (links.size === 0) await fs.remove(path)
    else await fs.write(path, new TextEncoder().encode(formatLinks(links)))
  }
  const [first = '', flag, named] = args

  if (verb === 'ls' && (args.length === 0 || (args.length === 1 && first === '--json'))) {
    const rows = []
    for (const [local, { source, routes }] of [...links].sort(([a], [b]) => (a < b ? -1 : 1))) {
      let offered: readonly string[] = []
      try {
        offered = (await caller.offer(source, session)).routes
      } catch (e) {
        if (!(e instanceof ServiceError)) throw e
      }
      const effective = routes.filter((route) => offered.includes(route))
      const additions = offered.filter((route) => !routes.includes(route))
      const all = effective.length === routes.length
      const status = effective.length === 0 ? 'unavailable' : all ? 'ok' : 'restricted'
      rows.push({ local, source, routes, effective, additions, status })
    }
    if (first === '--json') return `${JSON.stringify(rows)}\n`
    if (rows.length === 0) return 'No services linked.\n'
    return rows
      .map(({ local, source, status, effective, additions }) => {
        const more =
          additions.length > 0
            ? ` | available: ${additions.join(', ')} (ws-service refresh ${local})`
            : ''
        return `${local} ${source} ${status} ${effective.join(', ') || '-'}${more}\n`
      })
      .join('')
  }

  if (verb === 'remove' && args.length === 1) {
    if (!links.delete(first)) throw new ServiceError(`No service is linked as '${first}'`)
    await save()
    return `Removed ${first}\n`
  }

  if (verb === 'refresh' && args.length === 1) {
    const old = links.get(first)
    if (old === undefined) throw new ServiceError(`No service is linked as '${first}'`)
    const { routes } = await caller.offer(old.source, session)
    const changes = [
      ...routes.filter((route) => !old.routes.includes(route)).map((route) => `+ ${route}\n`),
      ...old.routes.filter((route) => !routes.includes(route)).map((route) => `- ${route}\n`),
    ]
    if (changes.length === 0) return `${first} is up to date\n`
    links.set(first, { source: old.source, routes })
    await save()
    return `Refreshed ${first} from ${old.source}\n${changes.join('')}`
  }

  if (verb === 'use' && (args.length === 1 || (args.length === 3 && flag === '--as'))) {
    if (caller.own(first)) {
      throw new ServiceError(
        `That is this session's own app. ${caller.testable ? `It needs no link: code in a test run (ws-env run --copy-live) reaches it as services.get('${sourceOf(first)?.name ?? 'NAME'}', '/api/PATH')` : 'Import its modules instead.'}`,
      )
    }
    const { routes } = await caller.offer(first, session)
    const local = named ?? (sourceOf(first) as { name: string }).name
    if (!OFFER_NAME.test(local)) {
      throw new ServiceError('A name is letters, digits, _, - and dots')
    }
    const old = links.get(local)
    if (old !== undefined && old.source !== first) {
      throw new ServiceError(
        `'${local}' is linked to ${old.source}. Pick another with --as NAME, or run ws-service remove ${local} first`,
      )
    }
    if (old !== undefined && `${old.routes}` !== `${routes}`) {
      throw new ServiceError(
        `'${local}' is linked, and its routes have changed. See ws-service ls, then run ws-service refresh ${local}`,
      )
    }
    if (old === undefined) {
      links.set(local, { source: first, routes })
      await save()
    }
    return `Linked ${local} to ${first}: ${routes.join(', ')}\nIn code: import { services } from 'host', then await services.get('${local}', '/api/PATH'). Read its guide first: ws-git show ${first}/ABOUT.md\n`
  }
  throw new ServiceError(help(caller.testable))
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
