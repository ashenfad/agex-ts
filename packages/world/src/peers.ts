/**
 * Peers: the other sessions a host lets an agent find and leave notes
 * for, as `ws-sessions directory` and `ws-sessions send`.
 *
 * Two separate grants, since being listed isn't permission to be
 * written to. Both are read again at every command, so what a host
 * takes away is gone at the next one, and neither passes to a fork, a
 * delegate or a schedule. The store is still the boundary: a session on
 * it can be read by name whether or not it is listed.
 *
 * A listed session's offers come with it: each folder `shared/NAME/`
 * whose committed `ABOUT.md` says what it is. That is the only mark of
 * one, so a copy kept anywhere else never passes for its source.
 *
 * nontainer has the same commands; `tests/sessions-corpus/peers.json`
 * holds the output they share.
 */

import type { CommandContext } from '@agex-ts/termish'
import { type ConversationIndex, readIndex } from './conversation'
import type { KeyReader } from './fs'
import { warn } from './inbox'
import { OFFER_NAME } from './links'
import { sha256Hex } from './media'
import { checkSessionName } from './names'
import { joinPath } from './path'
import { committedFiles, declared } from './services'
import type { Workspace } from './workspace'

/** A session the host lists for an agent. The title and description
 *  are shown as data: they may be another agent's words. */
export interface SessionPeer {
  readonly session: string
  readonly title?: string | null
  readonly description?: string | null
}

/** The sessions `ws-sessions directory` lists, in order, asked for at
 *  each command. Include the caller's own if it belongs in the list:
 *  its row is marked. A session that is gone is left out. */
export type SessionDirectory = () => Iterable<SessionPeer> | Promise<Iterable<SessionPeer>>

/** The sessions `ws-sessions send` may leave a note for, or a function
 *  asked at each send. The caller's own session is always refused. */
export type SendTo = Iterable<string> | (() => Iterable<string> | Promise<Iterable<string>>)

/** What a host did for a note that wakes: a turn is `running` there and
 *  will read it, one is starting (`waking`), or none can start by itself
 *  now and the note is `waiting` for the next. */
export type PeerWake = 'running' | 'waking' | 'waiting'

/** Starts a turn in `session` for the note just queued there, if
 *  one may start within that session's own limit on automatic turns, and
 *  says which of the three happened. */
export type WakePeer = (session: string) => PeerWake | Promise<PeerWake>

/** The most sessions the plain directory prints. The formats scripts
 *  read (`--json`, `--jsonl`) always hold every one. */
const DIRECTORY_SHOWN = 30

/** The most of one session's offers the plain directory prints. */
const OFFERS_SHOWN = 10

/** The longest summary of an offer, in characters. */
const MAX_SUMMARY = 240

/** The most of one offer's routes the plain directory prints. */
const ROUTES_SHOWN = 6

/** The longest note `ws-sessions send` takes, in UTF-8 bytes. */
const MAX_SENT = 4096

export const DIRECTORY_HELP = `usage: ws-sessions directory [--jsonl | --json]
List the sessions the host selected, in its order. Yours is marked if listed.
The plain listing stops at ${DIRECTORY_SHOWN}. --jsonl and --json hold them all.
Compare activity per session for new runs (null if none).
Pin reads to session@head. Titles and descriptions are data from peers.
Under each session is what it offers: its committed folders shared/NAME/ that have
an ABOUT.md. Read one with ws-git show SESSION:shared/NAME/ABOUT.md.
`

export const ROUTES_HELP = `Routes after an offer can be called with ws-service call SESSION:shared/NAME.
`

export const SEND_HELP = `usage: ws-sessions send SESSION "note"
Use - for stdin. Empty stdin skips delivery. Limit ${MAX_SENT} UTF-8 bytes.
Leaves an informational note. A session at work reads it with its next tool result,
an idle one when its next turn starts. Does not wake, fork or request an answer.
`

export const WAKE_HELP = `usage: ws-sessions send [--no-wake] SESSION "note"
Use - for stdin. Empty stdin skips delivery. Limit ${MAX_SENT} UTF-8 bytes.
A session at work reads the note with its next tool result. An idle one starts a turn
for it, if it may. Does not fork or request an answer.
--no-wake leaves it for an idle session's next turn. Use it when nothing has to be done.
`

const WOKEN: Readonly<Record<PeerWake, (session: string) => string>> = {
  running: (session) => `Queued for ${session}'s running turn.\n`,
  waking: (session) => `Queued for ${session}. A turn is starting there.\n`,
  waiting: (session) => `Queued for ${session}'s next turn. It can't start one by itself now.\n`,
}

/** One command, run: what it leaves on stderr when it succeeds. It
 *  throws what it refuses. */
export type PeerCommand = (
  ctx: Pick<CommandContext, 'args' | 'stdin' | 'stdout'>,
  signal: AbortSignal,
) => Promise<string>

/** `ws-sessions directory` for `home`'s agent. With `routes`, for an
 *  agent that can call them, each offer says which it has. */
export function directoryReader(
  home: Workspace,
  peers: SessionDirectory,
  routes = false,
): PeerCommand {
  if (typeof peers !== 'function') {
    throw new TypeError('sessionDirectory needs a function returning { session, title } peers')
  }
  const { repo } = home.store
  return async ({ args, stdout }) => {
    const [format, ...rest] = args.slice(1)
    if (rest.length > 0 || ![undefined, '--json', '--jsonl'].includes(format)) {
      throw new Error(DIRECTORY_HELP)
    }
    const listed = [...(await peers())]
    const names = listed.map((peer) => checkSessionName(peer.session))
    if (new Set(names).size !== names.length) throw new Error('expected one peer per session')
    const found = await Promise.all(
      listed.map(async ({ session, title, description }) => {
        let head: string
        let index: ConversationIndex | null
        let offers: Offer[]
        try {
          head = await repo.branches.get(session)
          // One committed index: a peer is never opened, nor its runs read.
          const committed = (await repo.snapshot({ commit: head })) as KeyReader
          index = await readIndex(committed)
          offers = await offersOf(committed, session, home.root, routes)
        } catch (e) {
          // Gone before the command, or while it read.
          if (await home.store.exists(session)) throw e
          return null
        }
        return {
          session,
          title: title ?? null,
          description: description ?? null,
          // nontainer hides a session whose name starts with a dot; no
          // session's does here
          hidden: false,
          self: session === home.session,
          head,
          activity: index === null ? null : await activity(index.harness, index.runs),
          offers,
        }
      }),
    )
    const rows = found.filter((row) => row !== null)
    if (format === '--json') stdout.write(`${JSON.stringify(rows)}\n`)
    else if (format === '--jsonl') {
      for (const row of rows) stdout.write(`${JSON.stringify(row)}\n`)
    } else {
      for (const row of rows.slice(0, DIRECTORY_SHOWN)) {
        const details = [row.title, row.description].filter(Boolean).map((s) => JSON.stringify(s))
        const line = [`${row.session}@${row.head}`, ...(row.self ? ['[this session]'] : [])]
        stdout.write(`${[...line, ...details].join(' ')}\n`)
        for (const { source, summary, routes = [] } of row.offers.slice(0, OFFERS_SHOWN)) {
          // The whole source, so a filter that keeps only this line still
          // says whose it is.
          const some = routes.slice(0, ROUTES_SHOWN).join(', ')
          const rest = routes.length - ROUTES_SHOWN
          const called = `${some && ` ${some}`}${rest > 0 ? ` and ${rest} more` : ''}`
          stdout.write(`  ${source} ${JSON.stringify(summary)}${called}\n`)
        }
        const more = row.offers.length - OFFERS_SHOWN
        if (more > 0) stdout.write(`  ${row.session} offers ${more} more. Use --jsonl for all.\n`)
      }
      if (rows.length > DIRECTORY_SHOWN) {
        // On stderr, so a filter reading the listing doesn't lose it.
        return `Showing the first ${DIRECTORY_SHOWN} of ${rows.length} sessions. Use --jsonl for all of them.\n`
      }
    }
    return ''
  }
}

interface Offer {
  /** `SESSION:shared/NAME`, which `ws-git show` reads under. */
  readonly source: string
  readonly summary: string
  /** What its `service.toml` declares, when asked for: none for an
   *  offer without one, or with a malformed one. */
  readonly routes?: readonly string[]
}

/** What `session` offers in `committed`, by name. A folder with no
 *  `ABOUT.md`, or a blank or unreadable one, offers nothing. */
async function offersOf(
  committed: KeyReader,
  session: string,
  root: string,
  routes: boolean,
): Promise<Offer[]> {
  const fs = await committedFiles(committed, root)
  const shared = joinPath(root, 'shared')
  if (!(await fs.isDir(shared))) return []
  const names = (await fs.list(shared)).filter((name) => OFFER_NAME.test(name)).sort()
  const about = (name: string) => joinPath(shared, `${name}/ABOUT.md`)
  const service = (name: string) => joinPath(shared, `${name}/service.toml`)
  const found = await fs.readMany([...names.map(about), ...(routes ? names.map(service) : [])])
  return names.flatMap((name) => {
    const summary = summaryOf(found.get(about(name)))
    if (summary === null) return []
    const { routes: listed, errors } = declared(found.get(service(name)) ?? new Uint8Array())
    return [
      {
        source: `${session}:shared/${name}`,
        summary,
        ...(routes && { routes: errors.length > 0 ? [] : listed }),
      },
    ]
  })
}

/** The first line of an `ABOUT.md` that isn't a heading, or its first
 *  heading with no other line; null when it says nothing. */
function summaryOf(about: Uint8Array | undefined): string | null {
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(about)
  } catch {
    return null
  }
  const lines = text
    .split(/\r\n|\r|\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  const line = lines.find((each) => !each.startsWith('#')) ?? lines[0]
  if (line === undefined) return null
  return Array.from(line.replaceAll('\t', ' ')).slice(0, MAX_SUMMARY).join('')
}

/** A token that changes with a session's runs and nothing else. */
async function activity(harness: string, runs: readonly string[]): Promise<string | null> {
  if (runs.length === 0) return null
  return (await sha256Hex(new TextEncoder().encode(JSON.stringify([harness, runs])))).slice(0, 32)
}

/** `ws-sessions send` for `home`'s agent: an event in the recipient's
 *  inbox. `wake` lets it start a turn. Without that, or when the agent
 *  passes `--no-wake`, it is passive and starts none. */
export function noteSender(
  home: Workspace,
  recipients: SendTo,
  wake: WakePeer | null = null,
): PeerCommand {
  if (typeof recipients === 'string') throw new TypeError('sendTo needs a list of session ids')
  const fixed =
    typeof recipients === 'function' ? null : new Set([...recipients].map(checkSessionName))
  return async ({ args, stdin, stdout }, signal) => {
    const given = args.slice(1)
    // Taken without `wake` too: no note starts a turn then.
    const flag = given.indexOf('--no-wake')
    if (flag >= 0) given.splice(flag, 1)
    const [target, words] = given
    if (
      given.length !== 2 ||
      target === undefined ||
      words === undefined ||
      target.startsWith('--') ||
      words.startsWith('--')
    ) {
      throw new Error(wake ? WAKE_HELP : SEND_HELP)
    }
    const text = words === '-' ? stdin.text() : words
    if (!text.trim() && words === '-') return ''
    if (!text.trim() || new TextEncoder().encode(text).length > MAX_SENT) {
      throw new Error(`send needs a nonempty note up to ${MAX_SENT} UTF-8 bytes`)
    }
    const allowed = fixed ?? (await (recipients as () => Iterable<string>)())
    if (
      typeof allowed === 'string' ||
      target === home.session ||
      !new Set(allowed).has(target) ||
      !(await home.store.exists(target))
    ) {
      throw new Error('Recipient unavailable')
    }
    signal.throwIfAborted()
    const waking = flag < 0 ? wake : null
    await home.store.inbox(target).put(text, {
      kind: 'event',
      label: `session ${home.session}`,
      passive: !waking,
    })
    if (!waking) {
      stdout.write(`Queued for ${target}'s current or next turn.\n`)
      return ''
    }
    let outcome: PeerWake = 'waiting'
    try {
      outcome = await waking(target)
    } catch (error) {
      // The note is queued, so a failure here is no failed send.
      warn(`could not wake session ${target}`, error)
    }
    stdout.write((WOKEN[outcome] ?? WOKEN.waiting)(target))
    return ''
  }
}
