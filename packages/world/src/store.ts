import {
  type CommitInfo,
  type KVStore,
  Repo,
  TagExistsError,
  type TagInfo,
  UnknownBranchError,
  UnknownTagError,
} from '@agex-ts/kvgit'
import { CallTable, type CallTableOptions, KvCallStore, dropCalls } from './calltable'
import { unexpired } from './commits'
import { SessionExistsError, UnknownRefError, UnknownSessionError, WorldError } from './errors'
import { othersHistory, pointedAt } from './expiry'
import { RESTORES } from './history'
import { Patterns } from './ignore'
import { Inbox, type InboxOptions, KvInboxStore, dropInboxes } from './inbox'
import { WORLD_MERGE_FNS, WORLD_MERGE_PREFIXES, isFileRecord, metaKey } from './layout'
import { MediaStore } from './media'
import {
  STORE_TAG_SCOPE,
  checkSessionName,
  checkStoreTagName,
  isSessionName,
  normalizeRoot,
} from './names'
import { checkProfile } from './profile'
import { repr } from './repr'
import { type ScheduleSnapshot, readSchedules } from './schedules/read'
import type { TraceSource } from './traces'
import {
  type ForkOptions,
  Workspace,
  type WorkspaceOptions,
  type WorkspaceSettings,
} from './workspace'

export interface StoreOptions {
  /** The clock commits and tags are stamped with, in seconds. Default:
   *  wall time. */
  readonly now?: () => number
  /** How to read a stored conversation as a trace, by the harness name
   *  its index carries (`{ neutral: new NeutralTraces() }`): what
   *  `attach(..., { trace: true })` and `ws-git worktree add --trace`
   *  read. None by default, so no conversation has a trace. */
  readonly traces?: Readonly<Record<string, TraceSource>>
}

/** How long, in seconds, cleaning leaves unreachable commits alone:
 *  work another writer may still be landing. */
export const DEFAULT_MIN_AGE = 3600

/**
 * Every session of a world, in one kvgit repository on one `KVStore`
 * (memory, IndexedDB, SQLite): each session is a branch, named by its
 * id. A session exists exactly when its branch does.
 *
 * Open one with {@link Store.open}, then a session with `store.open(id)`.
 */
export class Store {
  readonly repo: Repo<unknown>
  /** Tags of the store as a whole, kept as `@store/<name>`. */
  readonly tags: StoreTags
  /** The trace sources, by harness name. Every session's conversation
   *  is readable store-wide through them. */
  readonly traces: ReadonlyMap<string, TraceSource>
  /** Bytes kept once for every session, outside their histories: the
   *  full images a run record refers to (see `media.ts`). */
  readonly media: MediaStore
  readonly #kv: KVStore
  readonly #now: () => number

  private constructor(
    kv: KVStore,
    repo: Repo<unknown>,
    traces: ReadonlyMap<string, TraceSource>,
    media: MediaStore,
    now: () => number,
  ) {
    this.#kv = kv
    this.#now = now
    this.repo = repo
    this.tags = new StoreTags(this)
    this.traces = traces
    this.media = media
  }

  static async open(kv: KVStore, opts: StoreOptions = {}): Promise<Store> {
    const now = opts.now ?? (() => Date.now() / 1000)
    const repo = await Repo.open<unknown>(kv, {
      codec: 'cbor',
      mergeFns: WORLD_MERGE_FNS,
      mergePrefixes: WORLD_MERGE_PREFIXES,
      now,
    })
    const media = new MediaStore(kv, now)
    return new Store(kv, repo, new Map(Object.entries(opts.traces ?? {})), media, now)
  }

  /**
   * Open a session, creating it if it doesn't exist. A new session
   * starts with its root directory, committed as `{tool: 'init'}`.
   */
  async open(session: string, opts: WorkspaceOptions = {}): Promise<Workspace> {
    checkSessionName(session)
    const settings = this.#liveSettings(opts)
    const wt = await this.repo.worktree(session, { create: true })
    return Workspace._live(this, session, settings, wt)
  }

  /**
   * Create session `name` at the exact commit `ref` names, and open it
   * writable: the counterpart of {@link resolve} for running one piece
   * of work from an exact state. The new session's head IS that commit,
   * so opening it writes nothing, and the first commit made in it has
   * that commit as its only parent. The source isn't touched: its owner
   * takes the work back with `ws.land(ref, name@<its head>)` when it
   * chooses to, and the scratch session is deleted like any other.
   *
   * It is the commit's state as it is: files, cache, and everything
   * else, the conversation and the agent's git among them, which a land
   * leaves where they are. A delegate with its own conversation is
   * `ws.fork`, which seeds the child's bookkeeping.
   *
   * `ref` is what {@link resolve} takes. `opts` are {@link open}'s:
   * a commit holds files under the root of the session that made them,
   * so a session at another's passes its root. One opened at a root the
   * commit holds no directory for would commit one of its own, so that
   * is refused.
   *
   * @throws SessionExistsError if a session by that name exists; of two
   *   callers asking for one name, one creates it.
   * @throws UnknownSessionError, UnknownRefError as `resolve` does.
   * @throws WorldError for a root the commit holds no directory for.
   */
  async scratch(ref: string, name: string, opts: WorkspaceOptions = {}): Promise<Workspace> {
    checkSessionName(name)
    const settings = this.#liveSettings(opts)
    const view = await this.resolve(ref, opts)
    const commit = view.head
    await view.close()
    const snapshot = await this.repo.snapshot({ commit })
    const rootRecord = await snapshot.get(metaKey(settings.root))
    if (settings.root !== '/' && !(isFileRecord(rootRecord) && rootRecord.isDir)) {
      throw new WorldError(
        `'${ref}' holds no directory at the root '${settings.root}': a session opened there would commit one of its own, and its head would no longer be the commit. Pass the root the commit's session uses.`,
      )
    }
    try {
      await this.repo.branches.create(name, commit)
    } catch (e) {
      if (await this.exists(name)) throw new SessionExistsError(name)
      throw e
    }
    try {
      return await Workspace._live(this, name, settings, await this.repo.worktree(name))
    } catch (e) {
      // gone again, unless another caller has committed to it meanwhile
      if ((await this.repo.branches.get(name).catch(() => null)) === commit) {
        await this.repo.branches.delete(name)
      }
      throw e
    }
  }

  #liveSettings(opts: WorkspaceOptions): WorkspaceSettings {
    return {
      root: normalizeRoot(opts.root ?? '/workspace'),
      autocommit: opts.autocommit ?? true,
      cache: opts.cache ?? true,
      profile: checkProfile(opts.profile ?? {}),
      ignore: new Patterns(opts.ignore ?? []).source,
      scratch: new Patterns(opts.scratch ?? []).source,
    }
  }

  /**
   * Session `session`'s inbox: notes for its agent that every tab and
   * worker on this store sees, and that outlive them. Kept in the
   * store's KV beside the sessions and outside every one, so restoring
   * the session to an earlier commit unsends nothing; deleting the
   * session deletes its inbox, and a fork starts with an empty one.
   * Each call returns a new object on the same notes, with an attempt
   * and leases of its own; `ws.inbox()` keeps one per workspace. `opts`
   * belong to the object returned, not to the notes.
   */
  inbox(
    session: string,
    opts: Omit<InboxOptions, 'store'> & { readonly root?: string } = {},
  ): Inbox {
    checkSessionName(session)
    return new Inbox({
      ...opts,
      store: new KvInboxStore(this.#kv, session),
      scheduleOrigins: opts.scheduleOrigins ?? (() => this._scheduleOrigins(session, opts.root)),
    })
  }

  /** @internal A malformed file still exists at head. */
  async _scheduleOrigins(session: string, root = '/workspace'): Promise<Set<string>> {
    const { specs, errors } = await this.schedules(session, { root })
    return new Set([...specs.keys(), ...errors.keys()])
  }

  /**
   * Session `session`'s call table: the calls its tools run, as every
   * tab and worker on this store sees them, outliving them all. Kept
   * beside the sessions and outside every one, as its {@link inbox} is,
   * where the table tells the agent of a call that was lost; deleting
   * the session deletes its calls. Each call returns a new table on the
   * same calls, with an owner of its own.
   */
  calls(
    session: string,
    opts: Omit<CallTableOptions, 'records' | 'inbox' | 'store'> = {},
  ): CallTable {
    checkSessionName(session)
    const inbox = this.inbox(session, {
      ...(opts.now !== undefined && { now: opts.now }),
      ...(opts.liveness !== undefined && { liveness: opts.liveness }),
    })
    return new CallTable({
      ...opts,
      records: new KvCallStore(this.#kv, session),
      inbox,
      store: this,
    })
  }

  /**
   * Read immediate cron/*.cron files at one commit without opening a
   * workspace. Pass the session's root when it differs from /workspace.
   * The default is the branch head, or null with empty maps if absent.
   * An explicit commit must identify a commit on the session's own
   * first-parent line, by full hash or unique prefix of at least 7 digits.
   */
  async schedules(
    session: string,
    opts: { root?: string; commit?: string } = {},
  ): Promise<ScheduleSnapshot> {
    checkSessionName(session)
    const root = normalizeRoot(opts.root ?? '/workspace')
    let head: string
    try {
      head = await this.repo.branches.get(session)
    } catch (error) {
      if (!(error instanceof UnknownBranchError)) throw error
      if (opts.commit !== undefined) throw new UnknownSessionError(session)
      return { commit: null, specs: new Map(), errors: new Map() }
    }
    return readSchedules(this.repo, session, root, head, opts.commit)
  }

  /** Every session's id, sorted. */
  async sessions(): Promise<string[]> {
    return (await this.repo.branches.list()).filter(isSessionName).sort()
  }

  async exists(session: string): Promise<boolean> {
    return isSessionName(session) && this.repo.branches.has(session)
  }

  /**
   * Delete sessions with their tags, inboxes and calls. Only their names
   * go: the commits nothing else keeps stay until {@link clean} collects
   * them, so a delete is quick however much the sessions hold. A
   * workspace still open on a deleted session fails its next commit.
   * A delete that fails partway still drops the inbox and calls of each
   * session whose branch went.
   *
   * @throws UnknownSessionError if one doesn't exist; nothing is
   *   deleted then.
   */
  async delete(sessions: string | Iterable<string>): Promise<void> {
    const names = typeof sessions === 'string' ? [sessions] : [...sessions]
    for (const name of names) {
      if (!(await this.exists(name))) throw new UnknownSessionError(name)
    }
    const gone: string[] = []
    try {
      const tags = await this.repo.tags.list()
      for (const name of names) {
        for (const tag of tags) if (tag.startsWith(`${name}/`)) await this.repo.tags.delete(tag)
        await this.repo.branches.delete(name)
        gone.push(name)
      }
    } finally {
      if (gone.length > 0) {
        await dropInboxes(this.#kv, gone)
        await dropCalls(this.#kv, gone)
      }
    }
  }

  /** @internal Delete a scratch session a call ran on: its branch, tags,
   *  inbox and calls, whether or not its branch is still there. */
  async _dropScratch(name: string): Promise<void> {
    for (const tag of await this.repo.tags.list()) {
      if (tag.startsWith(`${name}/`)) await this.repo.tags.delete(tag)
    }
    if (await this.repo.branches.has(name)) await this.repo.branches.delete(name)
    await dropInboxes(this.#kv, [name])
    await dropCalls(this.#kv, [name])
  }

  /**
   * Collect what no session or tag keeps, which deletes leave behind;
   * returns how many commits went. A collection reads the whole history
   * and holds the repository's collection lease while it does, so every
   * commit waits for it: the embedder chooses when, such as while no
   * turn is running.
   *
   * @param opts.minAge Commits younger than this many seconds stay
   *   (default an hour).
   */
  async clean(opts: { minAge?: number } = {}): Promise<number> {
    return this.repo.gc({ minAge: opts.minAge ?? DEFAULT_MIN_AGE })
  }

  /**
   * Remove what old commits held and keep the commits; returns how many
   * expired. Sweeps what {@link clean} does as well.
   *
   * A session keeps every state it was ever in, so one that lives long
   * keeps every version of everything it wrote. This lets the old ones
   * go. A commit's contents stay until `olderThan` seconds after the
   * session moved on from it, so anything a session was in that time can
   * still be opened, restored or forked. After that the log still lists
   * the commit, with `expired` true, and opening it throws
   * `CommitExpiredError`.
   *
   * **Nothing calls this for you, and it can't be undone.** Run it on a
   * schedule of your own, one process at a time.
   *
   * These stay whole at any age:
   * - every session as it is now, every tag, and the commit any two of
   *   them would merge from;
   * - what `ws-git` points at in each session: its tags, its last commit
   *   and the one before it, where a fork began (stashes included), and
   *   where `merge --abort` goes back to. The same for every state that
   *   `olderThan`, a tag or `keep` holds, so restoring one leaves
   *   `ws-git` working;
   * - where a delegate was forked and what it last answered from, until
   *   its branch is swept;
   * - the whole history of every branch that isn't a session's, such as
   *   the logs `@agex-ts/kvsql` keeps, and of the tags on them;
   * - the commits in `keep`.
   *
   * `keep` is for commits you have written down somewhere this store
   * can't see: `session@commit`, short or whole, or a whole commit id.
   * It holds for this call only, so pass it every time. One that is gone
   * already is passed over; a word that names no commit throws.
   *
   * What to spare is read as the call starts. An agent that points at an
   * old commit while it runs can find it expired afterwards, so a quiet
   * moment is a good one.
   *
   * The first commit to expire marks the store, and kvgit before 0.6
   * then refuses to open it: upgrade everything that uses the store
   * first. In SQLite the freed space is reused, not returned: the file
   * stops growing, and shrinks only when `VACUUM` is run on it.
   *
   * @param opts.olderThan Seconds, 0 or more.
   * @param opts.minAge {@link clean}'s.
   */
  async expire(opts: {
    olderThan: number
    keep?: Iterable<string>
    minAge?: number
  }): Promise<number> {
    const { olderThan, keep = [], minAge = DEFAULT_MIN_AGE } = opts
    if (typeof olderThan !== 'number' || !(olderThan >= 0)) {
      throw new TypeError('olderThan must be a number of seconds, 0 or more')
    }
    if (typeof keep === 'string') {
      throw new TypeError('keep takes a list of refs or commit ids, not one')
    }
    const held = new Set<string>()
    for (const commit of await Promise.all([...keep].map((ref) => this.#kept(ref)))) {
      if (commit !== null) held.add(commit)
    }
    const sessions = await this.sessions()
    const cutoff = this.#now() - olderThan
    const pointed = await pointedAt(this.repo, this.#kv, sessions, cutoff, held)
    for (const commit of pointed) held.add(commit)
    for (const commit of await othersHistory(this.repo, new Set(sessions))) held.add(commit)
    return this.repo.expire({ olderThan, keep: held, restores: RESTORES, minAge })
  }

  /** The whole commit an entry of `keep` names, or null for one gone. */
  async #kept(ref: string): Promise<string | null> {
    const at = ref.lastIndexOf('@')
    const commit = ref.slice(at + 1)
    if (/^[0-9a-f]{40}$/.test(commit)) return commit
    if (at <= 0 || !/^[0-9a-f]{7,39}$/.test(commit)) {
      throw new TypeError(
        `keep names commits (session@commit, or a whole commit id), and ${repr(ref)} is not one`,
      )
    }
    const session = ref.slice(0, at)
    if (!(await this.exists(session))) return null
    const found = new Set<string>()
    for await (const { hash } of this.repo.log({ branch: session })) {
      if (hash.startsWith(commit)) found.add(hash)
    }
    if (found.size > 1) throw new UnknownRefError(ref, 'names several commits')
    return [...found][0] ?? null
  }

  /** Fork session `src` as `dst` and return `dst`, open with `opts`. */
  async fork(
    src: string,
    dst: string,
    opts: ForkOptions & WorkspaceOptions = {},
  ): Promise<Workspace> {
    if (!(await this.exists(src))) throw new UnknownSessionError(src)
    const { at, inherit, paths, ...settings } = opts
    const parent = await this.open(src, settings)
    try {
      return await parent.fork(dst, {
        ...(at !== undefined && { at }),
        ...(inherit !== undefined && { inherit }),
        ...(paths !== undefined && { paths }),
      })
    } finally {
      await parent.close()
    }
  }

  /**
   * A frozen workspace at `session@ref` (a commit, a unique prefix of
   * one, or a tag of the session), or at a session's latest commit
   * given just its id.
   *
   * @throws UnknownSessionError if there's no such session.
   * @throws UnknownRefError if `ref` names no commit of it.
   */
  async resolve(ref: string, opts: WorkspaceOptions = {}): Promise<Workspace> {
    const at = ref.lastIndexOf('@')
    const session = at > 0 ? ref.slice(0, at) : ref
    const rest = at > 0 ? ref.slice(at + 1) : null
    checkSessionName(session)
    const settings = this.#frozenSettings(opts)
    if (!(await this.exists(session))) {
      // A deleted session's commit can live on, kept by a tag: its
      // full hash still opens it.
      if (rest !== null && (await this.#hasCommit(rest))) {
        return Workspace._frozen(this, session, settings, rest)
      }
      throw new UnknownSessionError(session)
    }
    const tip = await Workspace._frozen(
      this,
      session,
      settings,
      await this.repo.branches.get(session),
    )
    if (rest === null) return tip
    return Workspace._frozen(this, session, settings, await tip.expandRef(rest))
  }

  /** @internal */
  _frozenView(label: string, commit: string, opts: WorkspaceOptions = {}): Promise<Workspace> {
    return Workspace._frozen(this, label, this.#frozenSettings(opts), commit)
  }

  #frozenSettings(opts: WorkspaceOptions): WorkspaceSettings {
    return {
      root: normalizeRoot(opts.root ?? '/workspace'),
      autocommit: false,
      cache: opts.cache ?? true,
      profile: checkProfile(opts.profile ?? {}),
      ignore: new Patterns(opts.ignore ?? []).source,
      scratch: new Patterns(opts.scratch ?? []).source,
    }
  }

  async #hasCommit(commit: string): Promise<boolean> {
    if (!/^[0-9a-f]+$/.test(commit)) return false
    try {
      await this.repo.getCommit(commit)
      return true
    } catch {
      return false
    }
  }
}

/**
 * Tags of the store as a whole: names for commits of any session,
 * outliving the session (a release, a publication). Kept as the
 * repository tag `@store/<name>`; they never move.
 */
export class StoreTags {
  readonly #store: Store

  /** @internal Made by the store. */
  constructor(store: Store) {
    this.#store = store
  }

  /**
   * Tag a workspace's current commit, or the commit a ref names
   * (`session@ref`, or a session id for its latest commit). Returns
   * the commit tagged.
   *
   * @throws TagExistsError if the store has a tag by that name.
   */
  async add(
    source: Workspace | string,
    name: string,
    opts: { info?: CommitInfo } = {},
  ): Promise<string> {
    checkStoreTagName(name)
    const repo = this.#store.repo
    if (await repo.tags.has(STORE_TAG_SCOPE + name)) throw new TagExistsError(name)
    let commit: string
    if (typeof source === 'string') {
      const view = await this.#store.resolve(source)
      commit = view.head
      await view.close()
    } else {
      commit = source.head
    }
    await unexpired(
      repo.tags.create(STORE_TAG_SCOPE + name, commit, opts.info === undefined ? {} : opts),
    )
    return commit
  }

  /** Every store tag: name → commit. */
  async list(): Promise<Map<string, string>> {
    const out = new Map<string, string>()
    for (const [name, commit] of await this.#store.repo.tags.entries()) {
      if (name.startsWith(STORE_TAG_SCOPE)) out.set(name.slice(STORE_TAG_SCOPE.length), commit)
    }
    return out
  }

  /** A tag's commit, time and info; undefined if there's no such tag. */
  async info(name: string): Promise<TagInfo | undefined> {
    try {
      const found = await this.#store.repo.tags.info(STORE_TAG_SCOPE + checkStoreTagName(name))
      return { ...found, name }
    } catch (e) {
      if (e instanceof UnknownTagError) return undefined
      throw e
    }
  }

  /**
   * Delete a tag. What only it kept stays until `store.clean()`.
   *
   * @throws UnknownTagError if there's no such tag.
   */
  async delete(name: string): Promise<void> {
    await this.#store.repo.tags.delete(STORE_TAG_SCOPE + checkStoreTagName(name))
  }

  /**
   * A frozen workspace at a tag's commit; its `session` is the tag's
   * stored name.
   *
   * @throws UnknownTagError if there's no such tag.
   */
  async at(name: string, opts: WorkspaceOptions = {}): Promise<Workspace> {
    const stored = STORE_TAG_SCOPE + checkStoreTagName(name)
    const commit = await this.#store.repo.tags.get(stored)
    return this.#store._frozenView(stored, commit, opts)
  }
}
