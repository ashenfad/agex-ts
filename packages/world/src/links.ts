/**
 * The services a session's code calls, by names of its own: the file
 * `ws-services.toml`, as nontainer keeps it.
 *
 * Code says `services.get('calendar', '/api/events')`, and the file says
 * whose app `calendar` is and which of its routes the session took on.
 * It travels with the session's files, so a handler's own links answer
 * for it. A link records a dependency and grants nothing: each call is
 * checked again against what the host allows and the service offers.
 */

import { parse } from 'smol-toml'
import { SESSION_ID_RE } from './names'

export const LINKS_FILE = 'ws-services.toml'

/** What names an offer, as nontainer's Commons takes it. */
export const OFFER_NAME = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/
export const ROUTE = /^(GET|POST|PUT|DELETE|PATCH) \/api\/([A-Za-z0-9][A-Za-z0-9_-]*)$/

const MAX_ROUTES = 128
const MAX_LINKS = 1 << 20

export interface Link {
  /** `SESSION:shared/NAME`. */
  readonly source: string
  readonly routes: readonly string[]
}

export type Links = ReadonlyMap<string, Link>

/** A listed service, by session and name; null for anything else. */
export function sourceOf(source: string): { session: string; name: string } | null {
  const at = source.indexOf(':shared/')
  const session = source.slice(0, Math.max(at, 0))
  const name = source.slice(at + ':shared/'.length)
  return at > 0 && SESSION_ID_RE.test(session) && OFFER_NAME.test(name) ? { session, name } : null
}

/** A list of routes, sorted, and what is wrong with it. */
export function readRoutes(listed: unknown): { routes: string[]; errors: string[] } {
  if (!Array.isArray(listed) || listed.length < 1 || listed.length > MAX_ROUTES) {
    return { routes: [], errors: [`Expected 1 to ${MAX_ROUTES} routes`] }
  }
  const errors: string[] = []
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

const keys = (value: object) => Object.keys(value).sort().join()

const isTable = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** Read the file, checked whole: a merge or an edit may have left
 *  anything in it. */
export function parseLinks(raw: Uint8Array): Map<string, Link> {
  const bad = (why: string) => new Error(`${why} in ${LINKS_FILE}. Fix or remove the file.`)
  if (raw.length > MAX_LINKS) throw bad('More than 1 MiB')
  let doc: Record<string, unknown>
  try {
    doc = parse(new TextDecoder('utf-8', { fatal: true }).decode(raw))
  } catch {
    throw bad('Invalid TOML')
  }
  if (keys(doc) !== 'format,services' || doc.format !== 1 || !isTable(doc.services)) {
    throw bad('Invalid format')
  }
  const links = new Map<string, Link>()
  for (const [local, entry] of Object.entries(doc.services)) {
    if (!OFFER_NAME.test(local) || !isTable(entry) || keys(entry) !== 'routes,source') {
      throw bad('Invalid service')
    }
    if (typeof entry.source !== 'string' || sourceOf(entry.source) === null) {
      throw bad('Invalid source')
    }
    const { routes, errors } = readRoutes(entry.routes)
    if (errors.length > 0) throw bad(errors[0] as string)
    links.set(local, { source: entry.source, routes })
  }
  return links
}

/** The file for `links`, byte for byte as nontainer writes it. */
export function formatLinks(links: Links): string {
  // Names, sources and routes are plain ASCII, quoted alike in JSON and TOML.
  const quoted = JSON.stringify
  let out = 'format = 1\n'
  if (links.size === 0) out += '[services]\n'
  for (const [local, { source, routes }] of [...links].sort(([a], [b]) => (a < b ? -1 : 1))) {
    out += `\n[services.${quoted(local)}]\nsource = ${quoted(source)}\n`
    out += `routes = [${routes.map((route) => quoted(route)).join(', ')}]\n`
  }
  return out
}
