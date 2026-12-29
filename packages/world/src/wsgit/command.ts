/**
 * The `ws-git` terminal command: the agent's git, as verbs. A port of
 * nontainer's `wsgit.py`, word for word where it prints: what it prints
 * is text a model reads, and nontainer's recorded output
 * (tests/wsgit-corpus) is what it is checked against. The model is
 * `ws.index` (see `agentgit.ts`); this is the parser and the formatter.
 *
 * Where ws-git deviates from git, and why, is nontainer's own record:
 * the module docstring of `nontainer/wsgit.py`.
 */

import { type Commit, KvgitError } from '@agex-ts/kvgit'
import {
  type CommandContext,
  type CommandHandler,
  type CommandResult,
  FsError,
} from '@agex-ts/termish'
import {
  HASH_RE,
  MERGE_TOOL,
  type MergeOutcome,
  PICK_TOOL,
  type WorkspaceIndex,
  changeBase,
  parseBlob,
  taggedElsewhere,
  tagsAt,
  virtualParents,
} from '../agentgit'
import { diffCommits } from '../commits'
import {
  CommitExpiredError,
  SessionExistsError,
  UnknownRefError,
  UnknownSessionError,
  WorldError,
} from '../errors'
import { Patterns, whyIgnored } from '../ignore'
import { FILE_PREFIX, GIT_KEY, VIEW_KEY } from '../layout'
import { STORE_TAG_SCOPE } from '../names'
import { normalize, resolve } from '../path'
import { type CommandFactory, commandFactory } from '../profile'
import { repr } from '../repr'
import { isScratch } from '../scratch'
import type { TraceFS } from '../traces'
import { parseView } from '../views'
import type { Attachment, Workspace } from '../workspace'
import { splitLinesKeepEnds, unifiedDiff } from './difflib'
import { EDGE, FORMS, HELP, USAGE, VERBS, WORKTREE_FORMS } from './texts'

/** A refusal in ws-git's own words: exit 1, the message on stderr. */
class Refusal extends Error {}

const enc = new TextEncoder()
const dec = new TextDecoder()

type Out = CommandResult | undefined

const fail = (exitCode: number, stderr = ''): CommandResult => ({ exitCode, stderr })
/** A verb given arguments it doesn't take: what was wrong and the
 *  verb's synopsis, on one line. `ws-git help` has the rest. */
const usage = (verb: string, detail: string): CommandResult =>
  fail(2, `${detail} usage: ws-git ${FORMS[verb]}; see 'ws-git help'`)

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`

/** One verb call's view of its session. */
class Verb {
  readonly ws: Workspace
  readonly git: WorkspaceIndex
  readonly ctx: CommandContext

  constructor(ws: Workspace, ctx: CommandContext) {
    this.ws = ws
    this.git = ws.index
    this.ctx = ctx
  }

  get repo() {
    return this.ws.store.repo
  }

  write(text: string): void {
    this.ctx.stdout.write(text)
  }

  /** Shell spelling → absolute path, from the shell's cwd. */
  abspath(arg: string): string {
    return normalize(resolve(arg, this.ctx.fs.getcwd()))
  }

  /** A path as the agent can type it back: relative to the root under
   *  it, absolute elsewhere. */
  show(path: string): string {
    const root = this.ws.root.replace(/\/+$/, '')
    return root !== '' && path.startsWith(`${root}/`) ? path.slice(root.length + 1) : path
  }

  #patterns: Patterns | null = null
  #scratch: Patterns | null = null

  /** Whether a path is never work (outside the root, ignored, or in a
   *  scratch folder). */
  ignores(path: string): boolean {
    this.#patterns ??= new Patterns(this.ws.ignore)
    this.#scratch ??= new Patterns(this.ws.scratch)
    return whyIgnored(path, this.ws.root, this.#patterns) !== null || isScratch(path, this.#scratch)
  }

  dropIgnored(paths: Iterable<string>): string[] {
    return [...paths].filter((p) => !this.ignores(p))
  }

  async sessions(): Promise<string[]> {
    return this.ws.store.sessions()
  }

  async isSession(name: string): Promise<boolean> {
    return name !== this.ws.session && (await this.sessions()).includes(name)
  }

  /** The commit a store tag of this name names, or null. */
  async storeTag(name: string): Promise<string | null> {
    if (name === '' || name.includes('@') || name.startsWith('@')) return null
    const stored = `@store/${name}`
    return (await this.repo.tags.has(stored)) ? this.repo.tags.get(stored) : null
  }

  /** A word's reading as a store tag: never one with an `@`, and a
   *  session's name is the session's. */
  async storeTagRef(word: string): Promise<string | null> {
    if (word.includes('@') || (await this.isSession(word))) return null
    return this.storeTag(word)
  }

  async noSuchRef(name: string): Promise<string> {
    const hint = await this.taggedElsewhere(name)
    return `unknown session or store tag ${repr(name)}: this store holds no session and no store tag of that name (ws-git branch lists the sessions, ws-git tag --store the store tags)${hint === '' ? '' : `.${hint}`}`
  }

  /** The sentence that says whose tag a bare name is, or `''`. */
  taggedElsewhere(name: string): Promise<string> {
    return taggedElsewhere(this.ws.store, this.ws.session, name)
  }

  async requireSession(name: string): Promise<void> {
    if (name === this.ws.session) return
    if ((await this.sessions()).includes(name)) return
    throw new Refusal(`unknown session ${repr(name)} (ws-git branch lists them)`)
  }

  notARef(session: string, word: string): string {
    const where =
      session === this.ws.session
        ? 'ws-git log, ws-git tag'
        : `ws-git log ${session}, where its commits and its tags both show`
    if (word === 'HEAD') {
      return `HEAD is not a ref in this position: it takes one exact commit on session ${repr(session)}, spelled as a commit id, a short id or a tag of that session (${where})`
    }
    return `${word} is not a commit, a short id or a tag on session ${repr(session)} (${where})`
  }

  /** The commit half of `session@x`: that session's own tag, or a
   *  commit id expanded against its history. */
  async refCommit(session: string, word: string): Promise<string> {
    await this.requireSession(session)
    const own = session === this.ws.session
    // This session's own are read live: one made earlier on the same
    // command line isn't committed yet.
    const tags = own ? await this.git.tags.list() : await tagsAt(this.ws.store, session)
    if (Object.hasOwn(tags, word)) return tags[word] as string
    const head = own ? this.ws.head : await this.repo.branches.get(session)
    const whole = await this.expandIn(head, word, `on session ${repr(session)}`)
    if (!HASH_RE.test(whole)) throw new Refusal(this.notARef(session, word))
    return whole
  }

  /** A short id → the whole one it names among the commits `head`
   *  reaches; anything else as it came. */
  async expandIn(head: string, word: string, where: string): Promise<string> {
    if (!/^[0-9a-f]{7,40}$/.test(word)) return word
    const found = new Set<string>()
    for await (const c of this.repo.log({ commit: head })) {
      if (c.hash.startsWith(word)) found.add(c.hash)
    }
    const matches = [...found].sort()
    if (matches.length === 1) return matches[0] as string
    if (matches.length === 0) return word
    throw new Refusal(
      `ambiguous commit ${repr(word)} ${where}: it names ${matches.length} commits (${matches.map((c) => c.slice(0, 12)).join(', ')}) — type more of the id.`,
    )
  }

  /** Another session, or the state a store tag names, opened frozen
   *  for one verb. The caller closes it. */
  async other(name: string): Promise<Workspace> {
    const tagged = await this.storeTagRef(name)
    const settings = { ...this.ws.settings, root: this.ws.root }
    if (tagged !== null) return this.ws.store._frozenView(`@store/tag/${name}`, tagged, settings)
    if (!name.includes('@') && !(await this.isSession(name))) {
      throw new Refusal(await this.noSuchRef(name))
    }
    await this.requireSession(name)
    return this.ws.store.resolve(name, settings)
  }

  async seedPaths(): Promise<string[]> {
    const view = parseView(await this.git.viewRecord())
    const out: string[] = []
    for (const path of view?.seed ?? []) {
      out.push(this.show(path) + ((await this.isDir(path)) ? '/' : ''))
    }
    return out
  }

  async isDir(path: string): Promise<boolean> {
    try {
      return await this.ws.files.fs.isDir(path)
    } catch {
      return false
    }
  }

  /** Commit what this call has written so far, before a verb that lands
   *  a commit of its own (its writes would otherwise refuse it). */
  async settle(): Promise<void> {
    if (this.ws.uncommitted && !this.ws.frozen) await this.ws.commit({ tool: 'terminal' })
  }

  /** The files that differ between two commits, by path. */
  async diffPaths(a: string, b: string): Promise<string[]> {
    const d = await diffCommits(this.repo, a, b)
    return [...d.added, ...d.removed, ...d.modified]
      .filter((k) => k.startsWith(FILE_PREFIX))
      .map((k) => k.slice(FILE_PREFIX.length))
  }

  async filesAt(commit: string | null): Promise<Map<string, unknown>> {
    return this.git.filesAt(commit)
  }
}

// ---------- the command ----------

/** The `ws-git` command, for a profile's `commands` (`{'ws-git':
 *  wsGit}`): the agent's git over its session and its neighbours. */
export const wsGit: CommandFactory = commandFactory(({ ws }) => makeWsGit(ws), {
  description:
    "the agent's git over this session and its neighbours: ws-git (stage|add|unstage|commit|reset|status|diff|log|show|ls|ls-tree|checkout|tag|stash|branch|merge|revert|cherry-pick|worktree|sparse-checkout) [...]; ws-git help for the whole surface. List a session's files recursively with `ws-git ls -r SESSION`. Read a file with `ws-git show SESSION:PATH`.",
})

function makeWsGit(ws: Workspace): CommandHandler {
  return async (ctx) => {
    const args = [...ctx.args]
    if (args.length === 0 || ['-h', '--help', 'help'].includes(args[0] as string)) {
      if (args.length === 0) return fail(2, USAGE)
      ctx.stdout.write(`${HELP}\n`)
      return
    }
    const verb = args[0] as string
    const rest = args.slice(1)
    const edge = EDGE[verb]
    if (edge !== undefined) return fail(1, edge)
    if (!VERBS.includes(verb)) {
      return fail(2, `${repr(verb)} is not a ws-git command. ${USAGE}; see 'ws-git help'`)
    }
    const v = new Verb(ws, ctx)
    try {
      return await dispatch(v, verb, rest)
    } catch (e) {
      if (
        e instanceof Refusal ||
        e instanceof WorldError ||
        e instanceof FsError ||
        e instanceof KvgitError
      ) {
        return fail(1, e.message)
      }
      throw e
    }
  }
}

function dispatch(v: Verb, verb: string, rest: string[]): Promise<Out> {
  switch (verb) {
    case 'status':
      return status(v, rest)
    case 'stage':
    case 'add':
      return stage(v, verb, rest)
    case 'unstage':
      return unstage(v, rest)
    case 'commit':
      return commit(v, rest)
    case 'reset':
      return reset(v, rest)
    case 'diff':
      return diff(v, rest)
    case 'log':
      return log(v, rest)
    case 'show':
      return showVerb(v, rest)
    case 'ls':
    case 'ls-tree':
      return ls(v, verb, rest)
    case 'checkout':
      return checkout(v, rest)
    case 'tag':
      return tag(v, rest)
    case 'stash':
      return stash(v, rest)
    case 'branch':
      return branch(v, rest)
    case 'merge':
      return merge(v, rest)
    case 'revert':
      return revert(v, rest)
    case 'cherry-pick':
      return cherryPick(v, rest)
    case 'worktree':
      return worktree(v, rest)
    default:
      return sparseCheckout(v, rest)
  }
}

// ---------- status and the index ----------

async function mergeHash(v: Verb, source: string): Promise<string | null> {
  for (const entry of await v.git.history()) {
    if (entry.info?.tool === MERGE_TOOL && entry.info.source === source) {
      return entry.hash.slice(0, 7)
    }
  }
  return null
}

async function status(v: Verb, rest: string[]): Promise<Out> {
  for (const flag of rest) {
    if (!['--porcelain', '-s', '--short'].includes(flag)) {
      return usage('status', `status takes no ${repr(flag)} (porcelain is the default).`)
    }
  }
  const st = await v.git.status()
  const lines: string[] = []
  const seed = await v.seedPaths()
  if (seed.length > 0) lines.push(`view: ${seed.join(', ')}`)
  if (st.mergeSource !== null) {
    const short = await mergeHash(v, st.mergeSource)
    const at = short !== null ? `@${short}` : ''
    lines.push(`## merging ${st.mergeSource}${at} (${st.mergeUnresolved.length} unresolved)`)
  }
  const staged = new Set(st.staged)
  const unstaged = new Set(st.unstaged)
  const unresolved = new Set(st.mergeUnresolved)
  const added = new Set(st.added)
  const removed = new Set(st.removed)
  for (const path of [...new Set([...staged, ...unstaged, ...unresolved])].sort()) {
    if (unresolved.has(path)) {
      lines.push(`UU ${v.show(path)}`)
      continue
    }
    const kind = added.has(path) ? 'A' : removed.has(path) ? 'D' : 'M'
    lines.push(`${staged.has(path) ? kind : ' '}${unstaged.has(path) ? kind : ' '} ${v.show(path)}`)
  }
  const worktrees = await worktreeLines(v)
  if (worktrees.length > 0) lines.push('worktrees:', ...worktrees)
  if (lines.length > 0) v.write(`${lines.join('\n')}\n`)
  return
}

/**
 * `stage`, and `add`, git's name for it and the one agents type: one
 * verb under two names. A directory (`.` included) stages what is
 * modified under it, deletions too; `-A` (`--all`) with no path stages
 * everything modified, and with paths it is those paths, as in git.
 * The index takes file paths only, so both expand to the modified
 * paths they cover, and a directory with nothing modified under it
 * stages nothing, silently, as git does.
 */
async function stage(v: Verb, verb: string, rest: string[]): Promise<Out> {
  let every = false
  const named: string[] = []
  for (const arg of rest) {
    if (arg === '-A' || arg === '--all') every = true
    else if (arg.startsWith('-')) return usage(verb, `${verb} takes no ${repr(arg)}.`)
    else named.push(v.abspath(arg))
  }
  if (!every && named.length === 0) return usage(verb, `${verb} needs at least one path, or -A.`)
  const st = await v.git.status()
  const modified = [...new Set([...st.unstaged, ...st.staged])].sort()
  let wanted: string[]
  if (named.length === 0) wanted = modified
  else {
    const root = v.ws.root.replace(/\/+$/, '')
    wanted = []
    for (const path of named) {
      if (root !== '' && path !== root && !path.startsWith(`${root}/`)) {
        // Outside the root, `/` included: never expanded, so the index
        // refuses it in its own words.
        wanted.push(path)
        continue
      }
      const prefix = path === '/' ? '/' : `${path.replace(/\/+$/, '')}/`
      const under = modified.filter((m) => m.startsWith(prefix))
      if (under.length > 0 || (await v.ws.files.fs.isDir(path))) {
        wanted.push(...under)
        // A file now where the head has a directory, or the other way
        // round: the path itself changed too, and git stages it with
        // what was under it.
        if (modified.includes(path)) wanted.push(path)
      } else wanted.push(path)
    }
  }
  // Even with nothing to stage: a frozen view still refuses.
  await v.git.stage(wanted)
  return
}

async function unstage(v: Verb, rest: string[]): Promise<Out> {
  if (rest.length === 0 || rest.some((a) => a.startsWith('-'))) {
    return usage('unstage', 'unstage needs at least one path.')
  }
  await v.git.unstage(rest.map((a) => v.abspath(a)))
  return
}

async function commit(v: Verb, rest: string[]): Promise<Out> {
  let message: string | null = null
  const args = [...rest]
  while (args.length > 0) {
    const flag = args.shift() as string
    if ((flag === '-m' || flag === '--message') && args.length > 0) message = args.shift() as string
    else if (flag === '-a')
      return usage('commit', 'commit stages nothing itself (no -a) — stage first, then commit.')
    else return usage('commit', 'commit takes the staged set only (no pathspec; try: -m MSG).')
  }
  const { commit: id, files } = await v.git.commitFiles(message)
  v.write(
    `[${v.ws.session} ${id.slice(0, 7)}] ${message ?? 'ws-git'} (${plural(files.length, 'file')})\n`,
  )
  return
}

async function reset(v: Verb, rest: string[]): Promise<Out> {
  if (rest.length > 0) {
    return usage(
      'reset',
      'reset is mixed-only (no --soft/--hard) — going back to a commit is: ws-git checkout <ref>.',
    )
  }
  await v.git.discard()
  return
}

// ---------- checkout ----------

async function checkout(v: Verb, rest: string[]): Promise<Out> {
  const cut = rest.indexOf('--')
  if (cut >= 0) {
    const head = rest.slice(0, cut)
    const paths = rest.slice(cut + 1)
    if (head.length > 1 || head.some((a) => a.startsWith('-'))) {
      return usage('checkout', 'checkout takes one ref before --.')
    }
    if (paths.length === 0) return usage('checkout', 'checkout -- needs at least one path.')
    const want = head[0] ?? 'HEAD'
    const base = await v.git.base()
    const ref =
      want === 'HEAD' && (await v.git.head()) === null && base !== null
        ? base
        : await takeRef(v, want)
    await v.git.requireUnmerged('checkout -- <paths>')
    await v.ws.checkout(await exactRef(v, ref), { paths: paths.map((a) => v.abspath(a)) })
    v.write(`Updated ${paths.length} path${paths.length === 1 ? '' : 's'} from ${ref}\n`)
    return
  }
  if (rest.length !== 1 || (rest[0] as string).startsWith('-')) {
    return usage('checkout', 'checkout takes one ref (a commit from ws-git log).')
  }
  const id = await v.git.resolve(rest[0] as string)
  await v.git.requireUnmerged('checkout')
  await v.git.checkout(id)
  v.write(`[${v.ws.session}] restored to ${id.slice(0, 7)}\n`)
  return
}

/** This session's own spellings (HEAD, a hash, a bookmark) go through
 *  its own resolution; anything else (a session, `session@commit`, a
 *  store tag) is for the take to read. */
async function takeRef(v: Verb, ref: string): Promise<string> {
  if (ref === 'HEAD' || HASH_RE.test(ref) || ref in (await v.git.tags.list())) {
    return v.git.resolve(ref)
  }
  return ref
}

/** What a checkout of paths reads: `session@x` with `x` (a tag of that
 *  session's, or a short id) spelled as the commit it names, and any
 *  other ref as it came, once it is known to name something. */
async function exactRef(v: Verb, ref: string): Promise<string> {
  const at = ref.lastIndexOf('@')
  if (at > 0 && !ref.startsWith('@')) {
    const session = ref.slice(0, at)
    return `${session}@${await v.refCommit(session, ref.slice(at + 1))}`
  }
  try {
    await v.ws.resolveRef(ref)
  } catch (e) {
    if (!(e instanceof UnknownRefError)) throw e
    throw new Refusal(
      `nothing to take from ${repr(ref)}: this store holds no session, no store tag and no commit of this session under that name.${await v.taggedElsewhere(ref)}`,
    )
  }
  return ref
}

// ---------- tags ----------

/** One `name -> commit` line per store tag, newest first, with the
 *  `title` in the tag's info, if any.
 *
 *  A title is the host's or another agent's words, so it is quoted as
 *  JSON: one line, and plainly not part of the name. A tag nobody dated
 *  sorts last, and tags made at the same moment sort by name, the later
 *  name first. */
async function storeTagLines(v: Verb): Promise<string[]> {
  // Read by stored name: a tag written before a naming rule still lists.
  const names = [...(await v.ws.store.tags.list()).keys()]
  const found = await Promise.all(
    names.map(async (name) => ({ ...(await v.repo.tags.info(`${STORE_TAG_SCOPE}${name}`)), name })),
  )
  const age = (time: number | null | undefined) => time ?? Number.NEGATIVE_INFINITY
  found.sort((a, b) =>
    age(b.time) === age(a.time) ? (a.name < b.name ? 1 : -1) : age(b.time) - age(a.time),
  )
  return found.map(({ name, commit, info }) => {
    const title = info?.title
    const quoted = typeof title === 'string' && title !== '' ? ` ${JSON.stringify(title)}` : ''
    return `${name} -> ${commit.slice(0, 7)}${quoted}`
  })
}

async function tag(v: Verb, rest: string[]): Promise<Out> {
  if (rest.length === 0) {
    const tags = await v.git.tags.list()
    const lines = Object.entries(tags)
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([name, id]) => `${name} -> ${id.slice(0, 7)}`)
    v.write(`${(lines.length > 0 ? lines : ['(none)']).join('\n')}\n`)
    return
  }
  if (rest.length === 1 && rest[0] === '--store') {
    const lines = await storeTagLines(v)
    v.write(`${(lines.length > 0 ? lines : ['(none)']).join('\n')}\n`)
    return
  }
  if (rest[0] === '-d') {
    if (rest.length !== 2 || (rest[1] as string).startsWith('-'))
      return usage('tag', 'tag -d takes one name.')
    const id = await v.git.tags.delete(rest[1] as string)
    v.write(`Deleted tag ${repr(rest[1] as string)} (was ${id.slice(0, 7)})\n`)
    return
  }
  const force = rest[0] === '-f'
  const args = force ? rest.slice(1) : rest
  if (args.length < 1 || args.length > 2 || args.some((a) => a.startsWith('-'))) {
    return usage(
      'tag',
      'tag takes a name and optionally a commit (try: -f to move a name that is taken, -d to drop one).',
    )
  }
  const name = args[0] as string
  if (name === v.ws.session || (await v.isSession(name))) {
    // A tag of yours is read before a session, so one named after a
    // session would answer for it in every verb that takes a ref. It is
    // also what an agent types to list that session's tags.
    throw new Refusal(
      `${repr(name)} is a session, so a tag can't take its name: ws-git log ${name} lists that session's commits and tags.`,
    )
  }
  const commit = await v.git.tags.add(name, {
    ...(args[1] !== undefined && { at: args[1] }),
    force,
  })
  // git says nothing here. A tag is one session's own, so the spelling
  // that works from another session is worth a line: it is the one to
  // put in a note.
  v.write(`${name} -> ${commit.slice(0, 7)} (from another session: ${v.ws.session}@${name})\n`)
  return
}

// ---------- stash ----------

const STASH_REF_RE = /^stash@\{(\d+)\}$/
const STASH_BRANCH_RE = /\.stash-(\d+)$/

async function stashNames(v: Verb): Promise<[number, string][]> {
  const prefix = `${v.ws.session}.`
  const out: [number, string][] = []
  for (const name of await v.sessions()) {
    if (!name.startsWith(prefix)) continue
    const found = STASH_BRANCH_RE.exec(name.slice(prefix.length - 1))
    if (found !== null && name.slice(0, name.length - found[0].length) === v.ws.session) {
      out.push([Number(found[1]), name])
    }
  }
  return out.sort((a, b) => b[0] - a[0])
}

async function stashes(v: Verb): Promise<[string, string][]> {
  const out: [string, string][] = []
  for (const [, name] of await stashNames(v)) {
    try {
      const head = await v.repo.branches.get(name)
      const record = parseBlob(await (await v.repo.snapshot({ commit: head })).get(GIT_KEY)).stash
      if (record !== null && record.of === v.ws.session) out.push([name, record.message])
    } catch {
      // unreadable is not a stash
    }
  }
  return out
}

async function stashPick(v: Verb, word: string | null): Promise<[number, string, string]> {
  let index = 0
  if (word !== null) {
    const found = STASH_REF_RE.exec(word)
    if (found === null) {
      throw new Refusal(
        `${repr(word)} is not a stash: one is spelled stash@{N} (ws-git stash list lists them).`,
      )
    }
    index = Number(found[1])
  }
  const all = await stashes(v)
  const picked = all[index]
  if (picked !== undefined) return [index, picked[0], picked[1]]
  if (all.length === 0) throw new Refusal(`no stash@{${index}}: this session has no stashes`)
  throw new Refusal(
    `no stash@{${index}}: this session has ${all.length} (ws-git stash list lists them)`,
  )
}

async function stash(v: Verb, rest: string[]): Promise<Out> {
  let sub: string
  let args: string[]
  if (rest.length === 0 || (rest[0] as string).startsWith('-')) {
    sub = 'push'
    args = [...rest]
  } else {
    sub = rest[0] as string
    args = rest.slice(1)
  }
  if (!['push', 'list', 'pop', 'drop', 'show'].includes(sub)) {
    return usage('stash', `stash takes no ${repr(sub)} (push, list, pop, drop, show).`)
  }
  if (sub === 'push') return stashPush(v, args)
  if (args.length > 1 || args.some((a) => a.startsWith('-'))) {
    return usage('stash', `stash ${sub} takes one stash at most.`)
  }
  if (sub === 'list') {
    if (args.length > 0) return usage('stash', 'stash list takes no arguments.')
    const lines = (await stashes(v)).map(([, message], i) => `stash@{${i}}: ${message}`)
    v.write(`${(lines.length > 0 ? lines : ['(none)']).join('\n')}\n`)
    return
  }
  const word = args[0] ?? null
  if (sub === 'pop') return stashPop(v, word)
  if (sub === 'drop') return stashDrop(v, word)
  return stashShow(v, word)
}

async function stashPush(v: Verb, rest: string[]): Promise<Out> {
  const args = [...rest]
  let message: string | null = null
  while (args.length > 0) {
    const flag = args.shift() as string
    if ((flag === '-m' || flag === '--message') && args.length > 0) message = args.shift() as string
    else return usage('stash', 'stash push takes a message only (-m MSG).')
  }
  await v.git.requireUnmerged('stash')
  const head = await v.git.head()
  if (head === null) return fail(1, 'You do not have the initial commit yet')
  const st = await v.git.status()
  const modified = [...new Set([...st.staged, ...st.unstaged])].sort()
  if (modified.length === 0) return fail(1, 'No local changes to save')
  if (message === null) {
    const entry = await v.git.entry(head)
    const said = entry?.info?.message
    message = typeof said === 'string' && said !== '' ? said : head.slice(0, 7)
  }
  const names = await stashNames(v)
  const taken = names.length > 0 ? Math.max(...names.map(([n]) => n)) + 1 : 0
  const branchName = `${v.ws.session}.stash-${taken}`
  const live = await v.git.workingFiles()
  const files = new Map(modified.map((p) => [p, live.get(p)] as const))
  const child = await v.ws.fork(branchName, { at: head, inherit: 'fresh' })
  try {
    await child.index.writeStash(v.ws.session, message, files)
  } finally {
    await child.close()
  }
  await v.git.checkout(head)
  v.write(`Saved working directory and index state stash@{0}: ${message}\n`)
  return
}

async function stashPop(v: Verb, word: string | null): Promise<Out> {
  await v.git.requireUnmerged('stash pop')
  const [index, name] = await stashPick(v, word)
  const kept = `The stash is kept as stash@{${index}}: drop it (ws-git stash drop) once you are done with it.`
  const { result, landed } = await landMerge(v, name, ` ${kept}`)
  if (result !== undefined) return result
  // Popped before, so this pop brought nothing: dropping the stash now
  // could drop the only copy of what an abort took back out.
  if (!landed) return fail(1, kept)
  await v.ws.store.delete(name)
  v.write(`Dropped stash@{${index}} (${name})\n`)
  return
}

async function stashDrop(v: Verb, word: string | null): Promise<Out> {
  const [index, name] = await stashPick(v, word)
  await v.ws.store.delete(name)
  v.write(`Dropped stash@{${index}} (${name})\n`)
  return
}

async function stashShow(v: Verb, word: string | null): Promise<Out> {
  const [, name] = await stashPick(v, word)
  const stashed = await v.repo.branches.get(name)
  const after = await v.filesAt(stashed)
  const before = await v.git.headFiles()
  const head = await v.git.head()
  const changed = (head !== null ? await v.diffPaths(head, stashed) : [...after.keys()]).sort()
  const body = renderDiff(v, changed, before, after)
  if (body.length > 0) v.write(`${body.join('\n')}\n`)
  return
}

// ---------- branches and merges ----------

async function branch(v: Verb, rest: string[]): Promise<Out> {
  if (rest.length === 0) {
    const mine = v.ws.session
    const lines = (await v.sessions()).sort().map((n) => `${n === mine ? '*' : ' '} ${n}`)
    if (lines.length > 0) v.write(`${lines.join('\n')}\n`)
    return
  }
  const name = rest[0] as string
  if (name.startsWith('-')) return usage('branch', 'branch takes a name first.')
  let at: string | undefined
  let fresh = false
  let paths: string[] | undefined
  const args = rest.slice(1)
  while (args.length > 0) {
    const flag = args.shift() as string
    if (flag === '--at' && args.length > 0) at = args.shift() as string
    else if (flag === '--fresh') fresh = true
    else if (flag === '--paths') {
      paths = []
      while (args.length > 0 && !(args[0] as string).startsWith('-'))
        paths.push(args.shift() as string)
      if (paths.length === 0) return usage('branch', '--paths needs at least one path.')
    } else {
      return usage(
        'branch',
        `branch takes no ${repr(flag)} (try: --at <ref>, --fresh, --paths <paths>).`,
      )
    }
  }
  try {
    const child = await v.ws.fork(name, {
      ...(at !== undefined && { at }),
      inherit: fresh ? 'fresh' : 'full',
      ...(paths !== undefined && { paths: paths.map((a) => v.abspath(a)) }),
    })
    await child.close()
  } catch (e) {
    if (e instanceof SessionExistsError) throw new Refusal(`Branch already exists: ${repr(name)}`)
    throw e
  }
  return
}

async function merge(v: Verb, rest: string[]): Promise<Out> {
  if (rest.length === 1 && rest[0] === '--abort') {
    const { source, commit: id } = await v.git.abortMerge()
    v.write(`[${v.ws.session}] aborted merge of ${source}, restored to ${id.slice(0, 7)}\n`)
    return
  }
  if (rest.length !== 1 || (rest[0] as string).startsWith('-')) {
    return usage('merge', 'merge takes one session name (ws-git branch lists them), or --abort.')
  }
  const source = rest[0] as string
  try {
    return (await landMerge(v, source)).result
  } catch (e) {
    if (e instanceof UnknownSessionError) throw new Refusal(`unknown branch ${repr(source)}`)
    throw e
  }
}

/** Merge `source` and write what that did: the result (undefined when
 *  nothing conflicted), and whether a merge landed at all. */
async function landMerge(
  v: Verb,
  source: string,
  note = '',
): Promise<{ result: Out; landed: boolean }> {
  await v.settle()
  // Read before the merge moves them: what it left out is judged from
  // where it started.
  const ours = await v.git.head()
  const tip = v.ws.head
  const out = await v.ws.merge(source)
  const landed = out.merged && out.commit !== tip
  let result: Out = undefined
  if (out.merged && !landed) v.write('Already up to date.\n')
  else result = merged(v, out, source, note)
  if (out.merged) {
    const left = await undone(v, source, ours, tip)
    if (left.length > 0) v.write(`${undoneNote(v, source, left)}\n`)
  }
  return { result, landed }
}

/**
 * Files of `source`'s work that a merge of it leaves out, because this
 * session merged them before and then went back past that merge (a
 * checkout, `merge --abort`).
 *
 * Going back is a new commit on the branch, so the store still holds
 * the merge stepped off and a merge measures from there. The agent's
 * own graph doesn't hold it, and that difference is the answer: the
 * work up to where the store says the two last met, where no merge the
 * agent's head reaches brought it, and where the file here isn't
 * `source`'s. `ours` and `tip` are the agent's head and the store's.
 */
async function undone(
  v: Verb,
  source: string,
  ours: string | null,
  tip: string,
): Promise<string[]> {
  const repo = v.repo
  const holds = async (commit: string, met: string) => (await repo.mergeBase(commit, met)) === met
  const { commit: theirs, began } = await v.git.sourceState(source, await repo.branches.get(source))
  const met = await repo.mergeBase(tip, theirs)
  if (met === null) return []
  // The two have only a beginning in common: nothing was merged.
  for (const start of [began, await v.git.base()]) {
    if (start !== null && (await holds(start, met))) return []
  }
  let at = ours
  while (at !== null) {
    const entry = await repo.getCommit(at)
    for (const parent of entry.parents.slice(1)) if (await holds(parent, met)) return []
    at = virtualParents(entry.info)[0] ?? null
  }
  const before = began !== null ? await v.diffPaths(began, met) : (await v.filesAt(met)).keys()
  const missing = new Set(await v.diffPaths(ours ?? tip, theirs))
  const coming = new Set(await v.diffPaths(met, theirs))
  return v
    .dropIgnored(before)
    .filter((p) => missing.has(p) && !coming.has(p))
    .sort()
}

/** The files a merge of `source` leaves out, and how to get them. */
function undoneNote(v: Verb, source: string, paths: readonly string[]): string {
  return `# merged before, then undone here: ${paths.map((p) => v.show(p)).join(', ')} (\`ws-git checkout ${source} -- <paths>\` takes its copies)`
}

/** What a merge did, in one shape for every merge; undefined: clean. */
function merged(v: Verb, out: MergeOutcome, source: string, note: string): Out {
  if (!out.merged) {
    const lines = out.conflicts.map((p) => `CONFLICT: ${v.show(p)}`)
    lines.push(`Merge of ${source} refused: contested state no rule resolves. Nothing changed.`)
    return fail(1, lines.join('\n'))
  }
  for (const p of out.autoMerged) v.write(`Auto-merging ${v.show(p)}\n`)
  for (const p of out.conflicts) v.write(`CONFLICT (content): Merge conflict in ${v.show(p)}\n`)
  const n = out.autoMerged.length + out.conflicts.length
  v.write(
    `[${v.ws.session} ${(out.commit as string).slice(0, 7)}] merge ${source} (${plural(n, 'file')})\n`,
  )
  if (out.conflicts.length > 0) {
    return fail(
      1,
      `Merge landed with conflict markers in ${out.conflicts.length} file(s): fix them and commit (ws-git status shows them as UU).${note}`,
    )
  }
  return
}

async function revert(v: Verb, rest: string[]): Promise<Out> {
  if (rest.length !== 1 || (rest[0] as string).startsWith('-')) {
    return usage('revert', 'revert takes one commit (a commit from ws-git log).')
  }
  const id = await v.git.resolve(rest[0] as string)
  await v.settle()
  return applied(v, await v.ws.revert(id), 'revert', id.slice(0, 7), 'Revert')
}

async function cherryPick(v: Verb, rest: string[]): Promise<Out> {
  if (
    rest.length !== 1 ||
    (rest[0] as string).startsWith('-') ||
    !(rest[0] as string).includes('@')
  ) {
    const named = rest[0] !== undefined && !rest[0].startsWith('-') ? rest[0] : '<session>'
    return usage(
      'cherry-pick',
      `cherry-pick takes one commit of another session, spelled <session>@<commit> (ws-git log ${named} lists them).`,
    )
  }
  const word = rest[0] as string
  const at = word.lastIndexOf('@')
  const session = word.slice(0, at)
  const id = await v.refCommit(session, word.slice(at + 1))
  await v.settle()
  return applied(
    v,
    await v.ws.cherryPick(`${session}@${id}`),
    'cherry-pick',
    `${session}@${id.slice(0, 7)}`,
    'Cherry-pick',
  )
}

/** What applying one commit's change did, in merge's shapes. */
function applied(v: Verb, out: MergeOutcome, verb: string, what: string, noun: string): Out {
  if (!out.merged && out.conflicts.length === 0) {
    return fail(
      1,
      `nothing to ${verb}: ${what} changes nothing this tree does not already hold. Nothing changed.`,
    )
  }
  if (!out.merged) {
    const lines = out.conflicts.map((p) => `CONFLICT: ${v.show(p)}`)
    lines.push(`${noun} of ${what} refused: contested state no rule resolves. Nothing changed.`)
    return fail(1, lines.join('\n'))
  }
  for (const p of out.autoMerged) v.write(`Auto-merging ${v.show(p)}\n`)
  for (const p of out.conflicts) v.write(`CONFLICT (content): Merge conflict in ${v.show(p)}\n`)
  const n = out.autoMerged.length + out.conflicts.length
  v.write(
    `[${v.ws.session} ${(out.commit as string).slice(0, 7)}] ${verb} ${what} (${plural(n, 'file')})\n`,
  )
  if (out.conflicts.length > 0) {
    return fail(
      1,
      `${noun} landed with conflict markers in ${out.conflicts.length} file(s): fix them and commit (ws-git status shows them as UU).`,
    )
  }
  return
}

// ---------- worktrees and views ----------

async function worktree(v: Verb, rest: string[]): Promise<Out> {
  if (rest.length === 0) {
    v.write(`${WORKTREE_FORMS}\n`)
    return
  }
  const sub = rest[0] as string
  const args = rest.slice(1)
  if (sub === 'add') return worktreeAdd(v, args)
  if (sub === 'list') {
    if (args.length > 0) return usage('worktree', 'worktree list takes no arguments.')
    const lines = await worktreeLines(v)
    v.write(`${(lines.length > 0 ? lines : ['(none)']).join('\n')}\n`)
    return
  }
  if (sub === 'remove') return worktreeRemove(v, args)
  return usage('worktree', `worktree takes no ${repr(sub)} (add, list, remove).`)
}

/** `session@commit` → the session and seven characters of the commit;
 *  a store tag's ref keeps its tag. */
function shortRef(ref: string): string {
  const at = ref.lastIndexOf('@')
  return at <= 0 ? ref : `${ref.slice(0, at)}@${ref.slice(at + 1, at + 8)}`
}

/** What a worktree line says it holds besides the files: the trace,
 *  when one was added, and how many of its runs are new. */
function holds(trace: Attachment['trace'] | undefined): string {
  if (trace == null) return 'read-only'
  const held = `read-only; trace: ${plural(trace.runs, 'run')}`
  return trace.new === null ? held : `${held}, ${trace.new} new`
}

async function worktreeLines(v: Verb): Promise<string[]> {
  return Object.entries(v.ws.files.attachments())
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(
      ([at, ref]) =>
        `worktree ${v.show(at)}: ${shortRef(ref)} (${holds(v.ws.files._held(at)?.trace)})`,
    )
}

/** The one state a ref names for a frozen read: `session@commit`, a
 *  session at its branch's head, or a store tag. */
async function snapshotRef(v: Verb, ref: string): Promise<string> {
  const at = ref.lastIndexOf('@')
  if (at > 0) return `${ref.slice(0, at)}@${await v.refCommit(ref.slice(0, at), ref.slice(at + 1))}`
  if (await v.isSession(ref)) return `${ref}@${await v.repo.branches.get(ref)}`
  if ((await v.storeTag(ref)) === null) throw new Refusal(await v.noSuchRef(ref))
  return ref
}

async function worktreeAdd(v: Verb, args: string[]): Promise<Out> {
  let trace = false
  let since: string | null = null
  const rest: string[] = []
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] as string
    if (arg === '--trace') trace = true
    else if (arg === '--since') {
      const next = args[++i]
      if (next === undefined || next.startsWith('-')) {
        return usage('worktree', '--since takes a ref: the state whose runs you have read.')
      }
      since = next
    } else rest.push(arg)
  }
  if (since !== null && !trace) {
    return usage('worktree', '--since marks the new runs of a trace: add --trace with it.')
  }
  if (rest.length !== 2 || rest.some((a) => a.startsWith('-'))) {
    return usage(
      'worktree',
      'worktree add takes a directory and a session (ws-git branch lists them) or a store tag, and --trace for the conversation.',
    )
  }
  const [where, ref] = rest as [string, string]
  const point = v.abspath(where)
  const at = ref.lastIndexOf('@')
  const session = at > 0 ? ref.slice(0, at) : ref
  if (session === v.ws.session) {
    return fail(
      1,
      `cannot add a worktree of ${repr(session)}: a worktree reads another session, and this one is already your own tree.`,
    )
  }
  // What is being read first: a name nothing holds is the answer.
  const wanted = await snapshotRef(v, ref)
  const held = v.ws.files.attachments()
  if (point in held) {
    return fail(
      1,
      `there is already a worktree at ${repr(where)}: it is pinned at a commit, so seeing newer work means taking it down and putting it up again (ws-git worktree remove ${where}).`,
    )
  }
  for (const h of Object.keys(held).sort()) {
    if (point.startsWith(`${h}/`)) {
      return fail(
        1,
        `cannot add a worktree at ${repr(where)}: that is inside the worktree ${v.show(h)}.`,
      )
    }
  }
  const fs = v.ws.files.fs
  if (await fs.exists(point)) {
    let reason: string | null = null
    if (!(await fs.isDir(point))) reason = 'a file is already there'
    else if ((await fs.list(point)).length > 0) {
      reason = 'that directory is not empty (a worktree needs a new or empty one)'
    }
    if (reason !== null) return fail(1, `cannot add a worktree at ${repr(where)}: ${reason}.`)
  }
  let before: string | undefined
  if (since !== null) {
    // a bare commit is one of the session traced
    const traced = wanted.lastIndexOf('@')
    before =
      traced > 0 && HASH_RE.test(since)
        ? await snapshotRef(v, `${wanted.slice(0, traced)}@${since}`)
        : await snapshotRef(v, since)
  }
  const landed = await v.ws.files.attach(wanted, point, {
    ...(trace && { trace }),
    ...(before !== undefined && { since: before }),
  })
  const mounted = v.ws.files._held(point)?.trace
  v.write(`worktree ${v.show(point)}: ${shortRef(landed)} (${holds(mounted)})\n`)
  if (mounted?.shadowed === true) {
    v.write("note: the tree's own .trace is hidden; the conversation is there instead\n")
  }
  return
}

async function worktreeRemove(v: Verb, rest: string[]): Promise<Out> {
  if (rest.length !== 1 || (rest[0] as string).startsWith('-')) {
    return usage('worktree', 'worktree remove takes one directory.')
  }
  const where = rest[0] as string
  const point = v.abspath(where)
  const held = Object.keys(v.ws.files.attachments()).sort()
  if (!held.includes(point)) {
    const known = held.map((p) => v.show(p)).join(', ')
    return usage(
      'worktree',
      `no worktree at ${repr(where)} (${held.length > 0 ? `worktrees here: ${known}` : 'no worktrees here'}).`,
    )
  }
  await v.ws.files.detach(point)
  return
}

async function sparseCheckout(v: Verb, rest: string[]): Promise<Out> {
  if (rest.length > 0 && rest[0] !== 'list') {
    return usage(
      'sparse-checkout',
      `sparse-checkout takes no ${repr(rest[0] as string)} (list is all there is): a view is given when the session is forked (ws-git branch <name> --paths <paths>) and cannot be changed here.`,
    )
  }
  if (rest.length > 1) return usage('sparse-checkout', 'sparse-checkout list takes no arguments.')
  const seed = await v.seedPaths()
  v.write(`${(seed.length > 0 ? seed : ['(full)']).join('\n')}\n`)
  return
}

// ---------- show ----------

async function showVerb(v: Verb, rest: string[]): Promise<Out> {
  if (rest.length !== 1 || (rest[0] as string).startsWith('-')) {
    return usage(
      'show',
      'show takes one ref (a commit from ws-git log), or <ref>:<path> for one file at that state.',
    )
  }
  const word = rest[0] as string
  const colon = word.indexOf(':')
  if (colon >= 0) return showPath(v, word.slice(0, colon), word.slice(colon + 1))
  if (word.includes('@')) return showElsewhere(v, word)
  if (word !== 'HEAD' && !HASH_RE.test(word) && !(word in (await v.git.tags.list()))) {
    if (word === v.ws.session) {
      throw new Refusal(
        `${repr(word)} is this session, not a commit: ws-git show HEAD shows your last commit, and ws-git log lists the others.`,
      )
    }
    if (await v.isSession(word)) {
      throw new Refusal(
        `${repr(word)} is a session, not a commit: ws-git log ${word} lists its commits, and ws-git show ${word}@<commit> shows one.`,
      )
    }
    const tagged = await v.storeTagRef(word)
    if (tagged !== null) return showTagged(v, word, tagged)
  }
  return showCommit(v, v.git, await v.git.resolve(word), word)
}

async function showElsewhere(v: Verb, word: string): Promise<Out> {
  const at = word.lastIndexOf('@')
  const session = word.slice(0, at)
  const part = word.slice(at + 1)
  if (session.startsWith('@store/tag/')) {
    return showTagged(v, session.slice('@store/tag/'.length), await tagCommit(v, session, part))
  }
  if (session === v.ws.session) return showCommit(v, v.git, await v.git.resolve(part), word)
  const whole = await v.refCommit(session, part)
  const other = await v.other(session)
  try {
    let id: string
    try {
      id = await other.index.resolve(whole)
    } catch (e) {
      if (!(e instanceof WorldError) || e instanceof UnknownRefError) throw e
      throw new Refusal(
        `${part} is a commit on ${repr(session)} that its agent did not make (ws-git log ${session} lists the ones it did); ws-git show ${word}:<path> reads a file at it.`,
      )
    }
    return showCommit(v, other.index, id, word, ` (session: ${session})`)
  } finally {
    await other.close()
  }
}

async function tagCommit(v: Verb, session: string, part: string): Promise<string> {
  const name = session.slice('@store/tag/'.length)
  const tagged = await v.storeTag(name)
  if (tagged === null || !tagged.startsWith(part)) {
    throw new Refusal(
      `no store tag ${repr(name)} at ${part}: ws-git log ${name} shows the commit it names`,
    )
  }
  return tagged
}

/** `ls [-r] <ref> [<dir>]`: the names under one directory at one state,
 *  read as `show <ref>:<dir>` reads it, trace included. */
async function ls(v: Verb, verb: string, rest: string[]): Promise<Out> {
  const args = rest.filter((arg) => arg !== '--name-only' && arg !== '-r')
  const [word = '', dir] = args
  if (args.length < 1 || args.length > 2 || args.some((arg) => arg.startsWith('-'))) {
    return usage(verb, `${verb} takes a ref and an optional directory.`)
  }
  const colon = word.indexOf(':')
  const ref = colon < 0 ? word : word.slice(0, colon)
  if (ref === '' || (colon >= 0 && dir !== undefined)) {
    return usage(verb, 'Use <ref> [<dir>] or <ref>:<dir>.')
  }
  const path = dir ?? (colon < 0 ? '' : word.slice(colon + 1))
  return listPath(v, ref, path, rest.includes('-r'))
}

async function listPath(v: Verb, ref: string, path: string, recursive: boolean): Promise<Out> {
  const read = await refForRead(v, ref)
  const target = refPath(v, path)
  const inside = inTrace(v, target)
  if (inside !== null && read.session !== v.ws.session) {
    const fs = await traceOf(v, read, inside, ref, path, true)
    if (fs !== null) {
      writeNames(v, await traceNames(fs, inside, recursive))
      return
    }
  }
  const paths = await v.git.pathsAt(read.commit)
  if (paths.has(target)) throw new Refusal(`${ref}:${path} is a file. Read it with ws-git show.`)
  const names = namesUnder(paths, target, recursive)
  if (names.length === 0 && target !== normalize(v.ws.root)) {
    throw await noSuchPath(v, read, inside, ref, path)
  }
  writeNames(v, names)
  return
}

function writeNames(v: Verb, names: readonly string[]): void {
  if (names.length > 0) v.write(`${names.join('\n')}\n`)
}

/** The names under a directory, sorted: its own entries, a directory's
 *  ending in `/`, or with `recursive` every file below it. */
function namesUnder(paths: Iterable<string>, dir: string, recursive = false): string[] {
  const prefix = `${dir.replace(/\/+$/, '')}/`
  const names = new Set<string>()
  for (const held of paths) {
    if (!held.startsWith(prefix)) continue
    const rest = held.slice(prefix.length)
    const slash = rest.indexOf('/')
    names.add(recursive || slash < 0 ? rest : rest.slice(0, slash + 1))
  }
  return [...names].sort()
}

async function showPath(v: Verb, ref: string, path: string): Promise<Out> {
  if (ref === '') {
    return usage(
      'show',
      'show :<path> needs a ref before the colon (HEAD:<path> for your last commit).',
    )
  }
  const read = await refForRead(v, ref)
  const target = refPath(v, path)
  const inside = inTrace(v, target)
  if (inside !== null && read.session !== v.ws.session) {
    if (await showTrace(v, read, inside, ref, path)) return
  }
  const files = await v.filesAt(read.commit)
  const spelled = `${ref}:${path}`
  if (files.has(target)) {
    const data = files.get(target)
    let text: string | null = null
    if (data instanceof Uint8Array && !data.includes(0)) {
      try {
        text = new TextDecoder('utf-8', { fatal: true }).decode(data)
      } catch {
        text = null
      }
    }
    if (text === null) {
      const size = data instanceof Uint8Array ? `${data.length} bytes` : 'not bytes'
      v.write(`binary file ${spelled} (${size})\n`)
      return
    }
    v.write(text)
    return
  }
  const names = namesUnder(files.keys(), target)
  if (names.length === 0) throw await noSuchPath(v, read, inside, ref, path)
  v.write(`tree ${spelled}\n\n${names.join('\n')}\n`)
  return
}

async function noSuchPath(
  v: Verb,
  read: { session: string | null },
  inside: string | null,
  ref: string,
  path: string,
): Promise<Refusal> {
  let hint = ''
  if (!ref.includes('@') && (ref === v.ws.session || (await v.isSession(ref)))) {
    hint = ` (a session reads at its last ws-git commit; ws-git log ${ref} --all lists every commit it holds)`
  }
  if (inside !== null && read.session === v.ws.session) {
    hint =
      " (.trace/ reads another session's conversation, or a store tag's; this session's own is not shown as a trace)"
  }
  return new Refusal(`path ${repr(path)} does not exist in ${repr(ref)}${hint}`)
}

async function commitForRead(v: Verb, ref: string): Promise<string> {
  return (await refForRead(v, ref)).commit
}

/** The state one ref names, for a verb that only reads: its commit, the
 *  session it is read on (null for a store tag), and the label that
 *  names it (`session@commit`, or a store tag's). */
async function refForRead(
  v: Verb,
  ref: string,
): Promise<{ commit: string; session: string | null; label: string }> {
  const on = (session: string, commit: string) => ({
    commit,
    session,
    label: `${session}@${commit}`,
  })
  const tagged = (name: string, commit: string) => ({
    commit,
    session: null,
    label: `@store/tag/${name}@${commit}`,
  })
  if (ref === 'HEAD') return on(v.ws.session, await v.git.resolve('HEAD'))
  if (ref.includes('@')) {
    const at = ref.lastIndexOf('@')
    const session = ref.slice(0, at)
    if (session.startsWith('@store/tag/')) {
      return tagged(
        session.slice('@store/tag/'.length),
        await tagCommit(v, session, ref.slice(at + 1)),
      )
    }
    return on(session, await v.refCommit(session, ref.slice(at + 1)))
  }
  if (HASH_RE.test(ref) || ref in (await v.git.tags.list())) {
    return on(v.ws.session, await v.refCommit(v.ws.session, ref))
  }
  if (ref === v.ws.session || (await v.isSession(ref))) {
    const head = ref === v.ws.session ? v.ws.head : await v.repo.branches.get(ref)
    return on(ref, (await v.git.sourceState(ref, head)).commit)
  }
  const commit = await v.storeTagRef(ref)
  if (commit !== null) return tagged(ref, commit)
  throw new Refusal(await v.noSuchRef(ref))
}

/** A workspace path's place under the root's `.trace`: `''` for
 *  `.trace` itself, the rest of the path below it, or null for a path
 *  outside it. */
function inTrace(v: Verb, target: string): string | null {
  const trace = normalize(`${v.ws.root}/.trace`)
  if (target === trace) return ''
  return target.startsWith(`${trace}/`) ? target.slice(trace.length + 1) : null
}

/** The trace of another session, for a path in it, rendered as
 *  `worktree add --trace` mounts it, with nothing mounted. Null where
 *  the state holds no conversation, so the path reads as the tree's
 *  own; a harness the store can't read is refused as `worktree add
 *  --trace` refuses it. */
async function traceOf(
  v: Verb,
  read: { commit: string; label: string },
  inside: string,
  ref: string,
  path: string,
  listing = false,
): Promise<TraceFS | null> {
  const traced = await v.ws._traceOf(read, v.ws.root, null, listing)
  if (traced === null) return null
  const { fs } = traced
  if (await fs.isFile(inside)) {
    if (listing) throw new Refusal(`${ref}:${path} is a file. Read it with ws-git show.`)
  } else if (!(await fs.isDir(inside))) {
    throw new Refusal(
      `path ${repr(path)} does not exist in the trace of ${repr(ref)} (${ref}:.trace/index.md lists its runs)`,
    )
  }
  return fs
}

/** The names under a trace's directory, as {@link namesUnder} gives a
 *  tree's. */
async function traceNames(fs: TraceFS, inside: string, recursive = false): Promise<string[]> {
  const names: string[] = []
  for (const name of await fs.list(inside === '' ? '/' : inside, { recursive })) {
    const dir = await fs.isDir(inside === '' ? name : `${inside}/${name}`)
    if (!dir) names.push(name)
    else if (!recursive) names.push(`${name}/`)
  }
  return names.sort()
}

/** `show <ref>:.trace/<path>`: one file of a trace, or what one of its
 *  directories holds. False where there is no trace to read. */
async function showTrace(
  v: Verb,
  read: { commit: string; label: string },
  inside: string,
  ref: string,
  path: string,
): Promise<boolean> {
  const fs = await traceOf(v, read, inside, ref, path)
  if (fs === null) return false
  if (await fs.isFile(inside)) v.write(dec.decode(await fs.read(inside)))
  else v.write(`tree ${ref}:${path}\n\n${(await traceNames(fs, inside)).join('\n')}\n`)
  return true
}

/** The path half of `<ref>:<path>`, from the root (as git reads
 *  `rev:path`); `./` and `../` from the cwd. */
function refPath(v: Verb, path: string): string {
  if (path === '.' || path === '..' || path.startsWith('./') || path.startsWith('../')) {
    return v.abspath(path)
  }
  const root = v.ws.root.replace(/\/+$/, '')
  if (root !== '' && (path === root || path.startsWith(`${root}/`))) return normalize(path)
  const rel = path.replace(/^\/+|\/+$/g, '')
  if (rel === '') return root === '' ? '/' : root
  return normalize(`${root}/${rel}`)
}

async function showCommit(
  v: Verb,
  git: WorkspaceIndex,
  id: string,
  spelled: string,
  decoration = '',
): Promise<Out> {
  const entry = await git.entry(id)
  if (entry === null) return fail(1, `no commit ${repr(spelled)} here`)
  // Measured from the state it was composed on, as revert and
  // cherry-pick measure it: a fork's first commit has no parent in the
  // agent's graph, and its change is from the fork's base.
  const parent = await changeBase(v.repo, entry)
  const lines = [`commit ${entry.hash}${decoration}`]
  const message = entry.info?.message
  if (typeof message === 'string' && message !== '') lines.push('', `    ${message}`)
  lines.push('')
  v.write(`${lines.join('\n')}\n`)
  let after: Map<string, unknown>
  let before: Map<string, unknown>
  try {
    after = await git.filesAt(id)
    before = await git.filesAt(parent)
  } catch (e) {
    if (!(e instanceof CommitExpiredError)) throw e
    showExpired(v, entry, parent)
    return
  }
  const want = filesOf(entry) ?? [...new Set([...after.keys(), ...before.keys()])]
  const body = renderDiff(v, want.sort(), before, after)
  if (body.length > 0) v.write(`${body.join('\n')}\n`)
  return
}

/** The paths an agent commit's record says it took, or null. */
function filesOf(entry: Commit): string[] | null {
  const files = entry.info?.files
  if (!Array.isArray(files)) return null
  return [...new Set(files.filter((f): f is string => typeof f === 'string'))]
}

/** The rest of `show` where the change can't be read any more: why, and
 *  the paths the commit's record says it took. */
function showExpired(v: Verb, entry: Commit, before: string | null): void {
  const gone = new CommitExpiredError(entry.hash, entry.expired ? undefined : (before ?? undefined))
  v.write(`# ${gone.message}\n`)
  for (const path of (filesOf(entry) ?? []).sort()) v.write(`# changed: ${path}\n`)
}

async function showTagged(v: Verb, name: string, id: string): Promise<Out> {
  const blob = parseBlob(await (await v.repo.snapshot({ commit: id })).get(GIT_KEY))
  const head = blob.head ?? id
  const entry = await v.repo.getCommit(head)
  const base = await changeBase(v.repo, entry)
  const after = await v.filesAt(entry.hash)
  const lines = [`commit ${entry.hash} (tag: ${name})`]
  const message = entry.info?.message
  if (typeof message === 'string' && message !== '') lines.push('', `    ${message}`)
  lines.push('')
  v.write(`${lines.join('\n')}\n`)
  try {
    const before = await v.filesAt(base)
    const changed = base !== null ? await v.diffPaths(base, entry.hash) : [...after.keys()]
    const body = renderDiff(v, changed.sort(), before, after)
    if (body.length > 0) v.write(`${body.join('\n')}\n`)
  } catch (e) {
    if (!(e instanceof CommitExpiredError)) throw e
    showExpired(v, entry, base)
  }
  const tail = (await v.diffPaths(entry.hash, id)).sort()
  if (tail.length > 0) {
    const rest = renderDiff(v, tail, after, await v.filesAt(id))
    if (rest.length > 0) {
      v.write('changes at the tag after its last ws-git commit:\n')
      v.write(`${rest.join('\n')}\n`)
    }
  }
  return
}

// ---------- diff ----------

function bytesOf(value: unknown): Uint8Array | null {
  if (value instanceof Uint8Array) return value
  if (typeof value === 'string') return enc.encode(value)
  return null
}

/** Unified diff lines for these paths between two trees; ignored paths
 *  aren't shown. */
function renderDiff(
  v: Verb,
  paths: readonly string[],
  before: ReadonlyMap<string, unknown>,
  after: ReadonlyMap<string, unknown>,
): string[] {
  const out: string[] = []
  for (const path of paths) {
    if (v.ignores(path)) continue
    const shown = v.show(path)
    const a = before.has(path) ? bytesOf(before.get(path)) : new Uint8Array()
    const b = after.has(path) ? bytesOf(after.get(path)) : new Uint8Array()
    if (a === null || b === null || a.includes(0) || b.includes(0)) {
      out.push(`Binary files a/${shown} and b/${shown} differ`)
      continue
    }
    if (a.length === b.length && a.every((x, i) => x === b[i])) continue
    out.push(`diff --git a/${shown} b/${shown}`)
    out.push(...unifiedWithNewlineMarkers(dec.decode(a), dec.decode(b), shown))
  }
  return out
}

/** difflib's unified diff with git's end-of-file newline markers. */
function unifiedWithNewlineMarkers(before: string, after: string, shown: string): string[] {
  const lines: string[] = []
  const chunks = unifiedDiff(
    splitLinesKeepEnds(before),
    splitLinesKeepEnds(after),
    `a/${shown}`,
    `b/${shown}`,
  )
  for (const chunk of chunks) {
    const ended = chunk.endsWith('\n')
    const body = ended ? chunk.slice(0, -1) : chunk
    lines.push(body)
    if (
      !ended &&
      ['-', '+', ' '].includes(body.slice(0, 1)) &&
      !['---', '+++'].includes(body.slice(0, 3))
    ) {
      lines.push('\\ No newline at end of file')
    }
  }
  return lines
}

const underAny = (path: string, pathspec: readonly string[]) =>
  pathspec.some((p) => path === p || path.startsWith(`${p}/`))

async function namesAPath(v: Verb, path: string): Promise<boolean> {
  const live = await v.git.workingFiles()
  if (live.has(path)) return true
  if ((await v.git.headFiles()).has(path)) return true
  try {
    return await v.ws.files.fs.isDir(path)
  } catch {
    return false
  }
}

/** Whether a word that names nothing in the tree is a ref to try. One
 *  with an `@` is only when its session half is there to read: a file
 *  name may hold an `@` (`icon@2x.png`), and a mistyped one is a path
 *  that isn't here, not a session that isn't. */
async function readsAsRef(v: Verb, word: string): Promise<boolean> {
  const at = word.lastIndexOf('@')
  if (at < 0) return true
  const session = word.slice(0, at)
  return (
    at < word.length - 1 &&
    (session === v.ws.session || session.startsWith('@store/tag/') || (await v.isSession(session)))
  )
}

/** The commit a word names for `diff`, or null for a word that is a
 *  session or nothing: a store tag's, or `session@x`, with `x` a commit
 *  of that session's or its own tag. */
async function fixedPoint(v: Verb, word: string): Promise<string | null> {
  if (!word.includes('@')) return v.storeTagRef(word)
  if (word.includes(':')) {
    throw new Refusal(`diff takes its paths after the ref: ${repr(word)} holds one.`)
  }
  return commitForRead(v, word)
}

async function diff(v: Verb, rest: string[]): Promise<Out> {
  let cached = false
  let check = false
  let stat = false
  let words: string[] = []
  let after: string[] | null = null
  for (const flag of rest) {
    if (after !== null) after.push(flag)
    else if (flag === '--') after = []
    else if (flag === '--cached') cached = true
    else if (flag === '--check') check = true
    else if (flag === '--stat') stat = true
    else if (flag.startsWith('-')) return usage('diff', `diff takes no ${repr(flag)}.`)
    else words.push(flag)
  }
  if (after !== null) {
    if (words.length > 1) return usage('diff', 'diff takes one ref before --.')
    const ref = words[0] ?? null
    words = after
    if (ref !== null) {
      const tagged = await fixedPoint(v, ref)
      if (tagged === null && !(await v.isSession(ref))) {
        return usage(
          'diff',
          `diff ${ref} -- <paths>: ${repr(ref)} is not a session or a store tag.${await v.taggedElsewhere(ref)}`,
        )
      }
      if (cached || check) {
        return usage(
          'diff',
          'diff <session> takes no --cached or --check: those read your own composition.',
        )
      }
      return diffBranch(
        v,
        ref,
        tagged,
        words.map((w) => v.abspath(w)),
        stat,
      )
    }
  }
  const paths = words.map((w) => v.abspath(w))
  if (words.length > 0 && !(await namesAPath(v, paths[0] as string))) {
    const word = words[0] as string
    const tagged = (await readsAsRef(v, word)) ? await fixedPoint(v, word) : null
    if (tagged !== null || (await v.isSession(words[0] as string))) {
      if (cached || check) {
        return usage(
          'diff',
          'diff <session> takes no --cached or --check: those read your own composition.',
        )
      }
      return diffBranch(v, words[0] as string, tagged, paths.slice(1), stat)
    }
  }
  for (const [i, path] of paths.entries()) {
    if (!(await namesAPath(v, path))) {
      return fail(
        1,
        `ambiguous argument ${repr(words[i] as string)}: unknown session, store tag or path. ws-git branch lists the sessions; a pathspec has to name something in your tree.${await v.taggedElsewhere(words[i] as string)}`,
      )
    }
  }
  const st = await v.git.status()
  if (check) return diffCheck(v, st, paths, cached)
  let want = new Set(cached ? st.staged : st.unstaged)
  if (paths.length > 0) want = new Set([...want].filter((p) => underAny(p, paths)))
  if (want.size === 0) return
  const render = stat ? renderStat : renderDiff
  const out = render(v, [...want].sort(), await v.git.headFiles(), await v.git.workingFiles())
  if (out.length > 0) v.write(`${out.join('\n')}\n`)
  return
}

const MARKERS = ['<<<<<<< ', '=======', '>>>>>>> ']

async function diffCheck(
  v: Verb,
  st: Awaited<ReturnType<WorkspaceIndex['status']>>,
  paths: string[],
  cached: boolean,
): Promise<Out> {
  const live = await v.git.workingFiles()
  const base = new Set(cached ? st.staged : st.unstaged)
  let want = [...new Set([...base, ...st.mergeUnresolved])].filter((p) => live.has(p))
  if (paths.length > 0) want = want.filter((p) => underAny(p, paths))
  const hits: string[] = []
  for (const path of want.sort()) {
    const value = bytesOf(live.get(path))
    if (value === null) continue
    const text = dec.decode(value)
    text.split('\n').forEach((line, i) => {
      if (MARKERS.some((m) => line.startsWith(m))) {
        hits.push(`${v.show(path)}:${i + 1}: leftover conflict marker`)
      }
    })
  }
  if (hits.length > 0) {
    v.write(`${hits.join('\n')}\n`)
    return fail(2)
  }
  return
}

async function diffBranch(
  v: Verb,
  name: string,
  tagged: string | null,
  paths: string[],
  stat: boolean,
): Promise<Out> {
  const repo = v.repo
  const theirHead = tagged === null ? await repo.branches.get(name) : null
  const theirs = tagged ?? (await v.git.sourceState(name, theirHead as string)).commit
  const ours = (await v.git.head()) ?? v.ws.head
  let base: string | null = null
  let unrelated = false
  let began: string | null = null
  let left: string[] = []
  if (tagged === null) {
    // Where the STORE says the two last met, as the merge reads it: a
    // checkout moves the agent's head back and stays a commit on the
    // branch, so work merged and then stepped off isn't brought again.
    base = await repo.mergeBase(v.ws.head, theirs)
    left = await undone(v, name, await v.git.head(), v.ws.head)
    // Named by a commit of the agent's own where that holds the same
    // files: the store's may be one its log never shows.
    const own = await repo.mergeBase(ours, theirs)
    if (base !== null && own !== null && v.dropIgnored(await v.diffPaths(own, base)).length === 0) {
      base = own
    }
    unrelated = base === null
    began = await beganElsewhere(v, name, theirHead as string, base)
  }
  let changed: string[]
  let startFiles: Map<string, unknown>
  let seed: readonly string[]
  let here: Set<string>
  let header: string
  let bothLabel: string
  let bothNote: string
  const seedOf = async (commit: string) =>
    parseView(await (await repo.snapshot({ commit })).get(VIEW_KEY))?.seed ?? []
  if (began !== null) {
    changed = v.dropIgnored(await v.diffPaths(began, theirs)).sort()
    startFiles = await v.filesAt(began)
    seed = await seedOf(theirs)
    here = new Set(
      v.dropIgnored(base !== null ? await v.diffPaths(base, ours) : (await v.filesAt(ours)).keys()),
    )
    const brought = new Set(
      v.dropIgnored(
        base !== null ? await v.diffPaths(base, began) : (await v.filesAt(began)).keys(),
      ),
    )
    for (const p of changed) brought.delete(p)
    const besides =
      brought.size > 0
        ? `would also bring ${brought.size} other path(s) from that state`
        : 'brings these and nothing else'
    header = `# what ${name} changed since it began at ${began.slice(0, 7)}, a state this session's history does not hold: \`ws-git merge ${name}\` ${besides}, and \`ws-git checkout ${name} -- <paths>\` takes only these`
    bothLabel = base !== null ? '# also changed here' : '# also here'
    bothNote = '(a checkout of it replaces yours; a merge combines both sides, or marks a conflict)'
  } else if (unrelated) {
    changed = v.dropIgnored((await v.filesAt(theirs)).keys()).sort()
    startFiles = new Map()
    seed = await seedOf(theirs)
    here = new Set(v.dropIgnored((await v.filesAt(ours)).keys()))
    header = `# ${name} shares no history with this session: all it holds is what \`ws-git merge ${name}\` brings`
    bothLabel = '# also here'
    bothNote = '(the merge combines both sides, or marks a conflict)'
  } else {
    const start = base ?? ours
    changed = v.dropIgnored(await v.diffPaths(start, theirs)).sort()
    startFiles = await v.filesAt(start)
    seed = await seedOf(theirs)
    here = new Set(base !== null ? v.dropIgnored(await v.diffPaths(base, ours)) : [])
    header =
      base !== null
        ? `# what ${name} changed since ${base.slice(0, 7)}, where the two last met: what \`ws-git merge ${name}\` brings`
        : ''
    bothLabel = '# also changed here since then'
    bothNote = '(the merge combines both sides, or marks a conflict)'
  }
  const lines: string[] = []
  if (paths.length > 0) {
    changed = changed.filter((p) => underAny(p, paths))
    left = left.filter((p) => underAny(p, paths))
  }
  if (left.length > 0) lines.push(undoneNote(v, name, left))
  if (changed.length === 0) {
    if (lines.length > 0) v.write(`${lines.join('\n')}\n`)
    return
  }
  if (header !== '') {
    lines.push(header)
    const both = changed.filter((p) => here.has(p))
    if (both.length > 0)
      lines.push(`${bothLabel}: ${both.map((p) => v.show(p)).join(', ')} ${bothNote}`)
  }
  const after = await v.filesAt(theirs)
  const render = stat ? renderStat : renderDiff
  if (seed.length === 0) lines.push(...render(v, changed, startFiles, after))
  else {
    const seeded = (p: string) => seed.some((e) => p === e || p.startsWith(`${e}/`))
    for (const [label, group] of [
      [`in ${name}'s seed`, changed.filter(seeded)],
      ['elsewhere', changed.filter((p) => !seeded(p))],
    ] as const) {
      if (group.length === 0) continue
      lines.push(`# ${group.length} path(s) ${label}`)
      lines.push(...render(v, group, startFiles, after))
    }
  }
  if (lines.length > 0) v.write(`${lines.join('\n')}\n`)
  return
}

/** Where session `name` began, when that is a state this session's
 *  history doesn't hold; else null. */
async function beganElsewhere(
  v: Verb,
  name: string,
  theirHead: string,
  met: string | null,
): Promise<string | null> {
  const began = (await v.git.sourceState(name, theirHead)).began
  if (began === null) return null
  if (met === null) return began
  if (began === met || (await v.repo.mergeBase(met, began)) !== met) return null
  if (v.dropIgnored(await v.diffPaths(met, began)).length === 0) return null
  return began
}

/** Python's `round`: halves to even. */
function pyRound(x: number): number {
  const r = Math.round(x)
  return Math.abs(x % 1) === 0.5 && r % 2 !== 0 ? r - 1 : r
}

/** git's `--stat`. */
function renderStat(
  v: Verb,
  paths: readonly string[],
  before: ReadonlyMap<string, unknown>,
  after: ReadonlyMap<string, unknown>,
): string[] {
  const rows: [string, number, number, boolean][] = []
  for (const path of paths) {
    if (v.ignores(path)) continue
    const a = before.get(path)
    const b = after.get(path)
    let ta: string
    let tb: string
    try {
      const strict = new TextDecoder('utf-8', { fatal: true })
      ta = a === undefined ? '' : strict.decode(bytesOf(a) ?? undefined)
      tb = b === undefined ? '' : strict.decode(bytesOf(b) ?? undefined)
      if ((a !== undefined && bytesOf(a) === null) || (b !== undefined && bytesOf(b) === null)) {
        throw new Error('not bytes')
      }
    } catch {
      rows.push([v.show(path), 0, 0, true])
      continue
    }
    let plus = 0
    let minus = 0
    for (const line of unifiedDiff(splitLinesKeepEnds(ta), splitLinesKeepEnds(tb), '', '')) {
      if (line.startsWith('+') && !line.startsWith('+++')) plus += 1
      else if (line.startsWith('-') && !line.startsWith('---')) minus += 1
    }
    rows.push([v.show(path), plus, minus, false])
  }
  if (rows.length === 0) return []
  const width = Math.max(...rows.map((r) => r[0].length))
  const most = Math.max(0, ...rows.map((r) => r[1] + r[2]))
  const scale = most > 0 ? Math.min(1, 40 / most) : 1
  const out: string[] = []
  for (const [shown, plus, minus, binary] of rows) {
    if (binary) {
      out.push(` ${shown.padEnd(width)} | Bin`)
      continue
    }
    const bar = '+'.repeat(pyRound(plus * scale)) + '-'.repeat(pyRound(minus * scale))
    out.push(` ${shown.padEnd(width)} | ${plus + minus} ${bar}`.trimEnd())
  }
  const ins = rows.reduce((n, r) => n + r[1], 0)
  const dels = rows.reduce((n, r) => n + r[2], 0)
  out.push(
    ` ${rows.length} file${rows.length !== 1 ? 's' : ''} changed, ${ins} insertion${ins !== 1 ? 's' : ''}(+), ${dels} deletion${dels !== 1 ? 's' : ''}(-)`,
  )
  return out
}

// ---------- log ----------

async function log(v: Verb, rest: string[]): Promise<Out> {
  let limit: number | null = null
  let session: string | null = null
  let needle: string | null = null
  let every = false
  const args = [...rest]
  while (args.length > 0) {
    const flag = args.shift() as string
    if (
      (flag === '-n' || flag === '--max-count') &&
      args.length > 0 &&
      /^\d+$/.test(args[0] as string)
    ) {
      limit = Number(args.shift())
    } else if (flag.startsWith('-') && /^\d+$/.test(flag.slice(1))) limit = Number(flag.slice(1))
    else if (flag === '--oneline') {
      // git's name for the format this already prints
    } else if (flag === '-S' && args.length > 0) needle = args.shift() as string
    else if (flag === '--all') every = true
    else if (!flag.startsWith('-') && session === null) session = flag
    else {
      return usage(
        'log',
        `log takes no ${repr(flag)} (try: -n N, -N, --oneline, --all, -S <string>).`,
      )
    }
  }
  if (session !== null && session !== v.ws.session) {
    const other = await v.other(session)
    try {
      return await logOut(v, other.index, limit, every, needle, session)
    } finally {
      await other.close()
    }
  }
  return logOut(v, v.git, limit, every, needle, null)
}

/** `(commit, its parent)` newest first: the agent's graph (a fork's
 *  first commit measured from its base, as show measures it), or with
 *  `every` the session's own line. */
async function walk(
  v: Verb,
  git: WorkspaceIndex,
  every: boolean,
): Promise<[Commit, string | null][]> {
  if (every) return (await git.history()).map((c) => [c, c.parents[0] ?? null])
  const out: [Commit, string | null][] = []
  for (const c of await git.log()) out.push([c, await changeBase(v.repo, c)])
  return out
}

async function logOut(
  v: Verb,
  git: WorkspaceIndex,
  limit: number | null,
  every: boolean,
  needle: string | null,
  named: string | null,
): Promise<Out> {
  const steps = await walk(v, git, every)
  const tags = byCommit(await git.tags.list())
  const capped = <T>(list: T[]): T[] =>
    limit !== null && limit <= 0 ? [] : limit === null ? list : list.slice(0, limit)
  if (needle === null) {
    const entries = capped(steps).map(([c]) => c)
    if (entries.length === 0 && !every && (limit === null || limit > 0)) {
      if ((await walk(v, git, true)).length > 0) {
        const where = named !== null ? `in ${named}` : 'in this session'
        const spelled = named !== null ? `ws-git log ${named} --all` : 'ws-git log --all'
        v.write(
          `# no ws-git commits ${where}: \`${spelled}\` lists every commit it holds, turn commits included\n`,
        )
        return
      }
    }
    logLines(v, entries, tags, null)
    return
  }
  const found: [Commit, string][] = []
  let unread = 0
  if (!(limit !== null && limit <= 0)) {
    for (const [entry, parent] of steps) {
      try {
        const sign = await pickaxe(v, entry, parent, needle)
        if (sign !== null) found.push([entry, sign])
      } catch (e) {
        if (!(e instanceof CommitExpiredError)) throw e
        unread++
      }
      if (limit !== null && found.length >= limit) break
    }
  }
  logLines(
    v,
    found.map(([c]) => c),
    tags,
    new Map(found.map(([c, s]) => [c.hash, s])),
  )
  if (unread > 0) {
    v.write(`# not searched, expired: ${unread} older commit${unread === 1 ? '' : 's'}\n`)
  }
  return
}

function byCommit(tags: Record<string, string>): Map<string, string[]> {
  const out = new Map<string, string[]>()
  for (const [name, id] of Object.entries(tags).sort(([a], [b]) => (a < b ? -1 : 1))) {
    out.set(id, [...(out.get(id) ?? []), name])
  }
  return out
}

/** git's pickaxe: "+" or "-" where the count of `needle` in the tree
 *  changed; null where it didn't. */
async function pickaxe(
  v: Verb,
  entry: Commit,
  parent: string | null,
  needle: string,
): Promise<string | null> {
  const after = await v.filesAt(entry.hash)
  const before = await v.filesAt(parent)
  const changed = parent === null ? [...after.keys()] : await v.diffPaths(parent, entry.hash)
  const count = (value: unknown) => {
    const raw = bytesOf(value)
    if (raw === null) return 0
    try {
      const text = new TextDecoder('utf-8', { fatal: true }).decode(raw)
      return text.split(needle).length - 1
    } catch {
      return 0
    }
  }
  let delta = 0
  for (const p of changed) delta += count(after.get(p)) - count(before.get(p))
  return delta === 0 ? null : delta > 0 ? '+' : '-'
}

function logLines(
  v: Verb,
  entries: readonly Commit[],
  tags: Map<string, string[]>,
  signs: Map<string, string> | null,
): void {
  const lines: string[] = []
  for (const entry of entries) {
    const info = entry.info ?? {}
    const tool = typeof info.tool === 'string' ? info.tool : '?'
    const subject = typeof info.message === 'string' && info.message !== '' ? info.message : tool
    const mark = signs !== null ? `${signs.get(entry.hash)} ` : ''
    const named = tags.get(entry.hash)
    const deco =
      (named !== undefined ? ` (tag: ${named.join(', ')})` : '') +
      (entry.expired ? ' (expired)' : '')
    let line = `${entry.hash.slice(0, 7)}${deco} ${mark}${subject}`
    if (tool === MERGE_TOOL && typeof info.source === 'string' && info.source !== '') {
      line += ` from ${info.source}`
      if (info.sizes) line += ' (sizes)'
    } else if (tool === PICK_TOOL && typeof info.pickedFrom === 'string') {
      line += ` from ${shortRef(info.pickedFrom)}`
    }
    lines.push(line)
  }
  if (lines.length > 0) v.write(`${lines.join('\n')}\n`)
}
