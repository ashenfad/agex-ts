import {
  BranchMovedError,
  type Commit,
  type CommitInfo,
  MergeConflict,
  ROOT_COMMIT,
  type Snapshot,
  TagExistsError,
  type TagInfo,
  UnknownTagError,
  type Worktree,
  cborCodec,
} from '@agex-ts/kvgit'
import {
  type CommandHandler,
  type FileSystem,
  FsError,
  ParseError,
  TerminalError,
  describeFsError,
  execute,
} from '@agex-ts/termish'
import {
  BLOB_KEY,
  HASH_RE,
  MERGE_TOOL,
  type MergeOutcome,
  PICK_TOOL,
  REVERT_TOOL,
  WorkspaceIndex,
  changeBase,
  forkBlob,
  isAgentCommit,
  isBookkeepingCommit,
  parseBlob,
  tagsAt,
  virtualParents,
} from './agentgit'
import { AttachFS, CallFS, type Stance, SubtreeFS } from './attach'
import { WorkspaceCache } from './cache'
import { scratchName } from './calls'
import type { CallTable } from './calltable'
import { diffCommits, openCommit, unexpired } from './commits'
import { WorkspaceCompaction } from './compaction'
import {
  WorkspaceConversation,
  readIndex,
  readRuns,
  rebindConversation,
  reclaimConversation,
  wipeConversation,
} from './conversation'
import { EditError, type EditMode, applyEdit } from './editing'
import {
  CommitConflictError,
  CommitExpiredError,
  HeadMovedError,
  ReadOnlyError,
  SessionExistsError,
  UnknownRefError,
  UnknownSessionError,
  WorldError,
} from './errors'
import { type KeyReader, type KeyWriter, WorldFS, setAll, writeWithParents } from './fs'
import { mergeBase, requireBase } from './history'
import { Patterns, whyIgnored } from './ignore'
import type { Inbox } from './inbox'
import { DEFAULT_MAX_OBSERVATION, Kernel, type ScriptInput } from './kernel/kernel'
import type { HandlerRequest, HandlerResponse, Image, SerializedError } from './kernel/messages'
import { GONE, type LandPlan, pathOf, planLand, shownKey } from './land'
import {
  CACHE_PREFIX,
  COMPACTION_PREFIX,
  CONVERSATION_PREFIX,
  FILE_PREFIX,
  META_PREFIX,
  fileKey,
  isFileRecord,
  metaKey,
} from './layout'
import { staleRecords, threeWay, threeWayRules } from './merging'
import { checkSessionName, checkTagName } from './names'
import { dirname, normalize, resolve, within } from './path'
import { WorkspacePlane } from './planes'
import {
  type Configuration,
  type HostCall,
  type HostEntry,
  type Profile,
  checkProfile,
  configurationOf,
  makeCommands,
  makeHostObjects,
  secretSpecs,
  shellEnv,
} from './profile'
import { Queue } from './queue'
import { repr } from './repr'
import { runTs } from './run-ts'
import { ScratchFiles, ScratchView, WHY_SCRATCH, isScratch } from './scratch'
import { Secrets } from './secrets'
import { skillFS, skillName, skillsRoot } from './skills'
import type { Store } from './store'
import {
  type LoadedTrace,
  Trace,
  type TraceCommit,
  TraceFS,
  type TraceRun,
  runRanges,
} from './traces'
import { Turn, TurnInProgressError, type TurnOptions, statusOf } from './turns'
import { type Artifact, writeUi } from './ui'
import { VIEW_KEY, ViewFS, encodeView, normalizeView, parseView } from './views'

/** How a workspace is opened. */
export interface WorkspaceOptions {
  /** The directory the session's files live under, and where a new
   *  session starts. Default `/workspace`. */
  readonly root?: string
  /** Commit after every mutating call (default true). False leaves
   *  changes pending until `commit()`. */
  readonly autocommit?: boolean
  /** Whether `ws.cache` is available (default true). */
  readonly cache?: boolean
  /** What the host grants the session: host objects, variables,
   *  secrets, and how code runs. */
  readonly profile?: Profile
  /** Paths that are never the session's work (`.gitignore` patterns,
   *  relative to the root): ws-git, diffs and merges leave them out.
   *  Anything outside the root is never work either. Forks inherit it. */
  readonly ignore?: string | readonly string[]
  /** Paths whose files are kept in memory while the session is open and
   *  never saved (`.gitignore` patterns, relative to `/`: `tmp/` is any
   *  folder of that name). No commit holds them, so no fork, merge or
   *  checkout does. Forks inherit the setting, not the files. */
  readonly scratch?: string | readonly string[]
}

/** A workspace's settings, filled in; a fork's child gets its parent's. */
export interface WorkspaceSettings {
  readonly root: string
  readonly autocommit: boolean
  readonly cache: boolean
  readonly profile: Profile
  readonly ignore: readonly string[]
  readonly scratch: readonly string[]
}

/** What a fork's child starts with: everything (`'full'`), or the
 *  files without the conversation and compaction's record
 *  (`'fresh'`). */
export type Inherit = 'full' | 'fresh'

export interface ForkOptions {
  /** Fork from this commit (a hash, a unique prefix of one, or a tag
   *  of this session; or a whole commit id from anywhere in the store)
   *  instead of the current one. */
  readonly at?: string
  readonly inherit?: Inherit
  /** Narrow the child's view to these paths (directories or files,
   *  absolute or relative to the root): its branch holds everything,
   *  its files show only these, and what it creates. `[]` is an empty
   *  view, forked from the last commit without committing what's
   *  pending. Left out, the child sees the whole tree. */
  readonly paths?: readonly string[]
}

/** How {@link Workspace.land} records and guards its commit. */
export interface LandOptions {
  /** Recorded on the commit, readable through `log`: `tool` is
   *  `'land'` unless it names its own. `landed` is land's own. */
  readonly info?: CommitInfo
  /** Land only if this session's head is this commit (a hash, or a
   *  unique prefix of one): anything else throws `HeadMovedError` with
   *  nothing written, decided by the commit's own compare-and-swap. */
  readonly expectHead?: string
}

/** How many times a land without `expectHead` starts again on a head
 *  another writer moved before it gives up. */
const LAND_ATTEMPTS = 5

/** The files two commits differ in, as absolute paths, sorted. A file
 *  whose content is unchanged is not modified, whatever its times
 *  say; directories don't count. */
export interface WorkspaceDiff {
  readonly added: readonly string[]
  readonly removed: readonly string[]
  readonly modified: readonly string[]
  /** What the session the diff ends at was given, when it's a narrowed
   *  fork; empty otherwise. */
  readonly seed: readonly string[]
  /** The changed paths inside the seed (all of them, with no seed). */
  readonly inSeed: readonly string[]
  /** The changed paths outside it: what a narrowed delegate touched
   *  beyond what it was given. */
  readonly elsewhere: readonly string[]
}

export interface WriteOutcome {
  readonly path: string
  readonly size: number
  /** The file didn't exist before. */
  readonly created: boolean
  /** The commit the write made; null with autocommit off. */
  readonly commit: string | null
}

/** What `runCode` gave. */
/** A tool call's row in the call table, for a run that a toolset
 *  records ({@link Workspace.terminal}, {@link Workspace.runCode},
 *  {@link Workspace.interrupt}). */
export interface CallMark {
  /** The row's id: `ws-ps` run by the call knows it for its own, and
   *  `interrupt({ call })` stops this call and no other. */
  readonly call?: string
  /** The row's kill. Aborted by the time the call's turn on the
   *  workspace comes (one queued behind another call, say), the call
   *  runs nothing and throws the signal's reason. */
  readonly signal?: AbortSignal
}

/** Where a {@link Workspace.terminal} or {@link Workspace.runCode} call
 *  starts, and its row in the call table. */
export interface ExecOptions extends CallMark {
  /** The directory the call starts in, absolute or relative to the
   *  root (default: the root). Nothing keeps a working directory
   *  between calls: a `cd` lasts for the call that made it. */
  readonly cwd?: string
  /** Extra host objects for the code of this call only. Never added to
   *  the profile; one named like the profile's replaces it. */
  readonly hostObjects?: NonNullable<Profile['hostObjects']>
}

export interface TerminalOptions extends ExecOptions {
  /** Extra commands for this invocation only. Never added to the profile. */
  readonly commands?: NonNullable<Profile['commands']>
  /** Enable run-ts with the same capabilities as runCode for this call. */
  readonly runTs?: boolean
  /** Enable both run-ts and pipefail for a schedule. */
  readonly scheduled?: boolean
  /** @internal Give the output whole, for a shell that passes it on. */
  readonly _whole?: boolean
}

export interface CodeResult {
  /** What `console.log` and `console.info` printed, a line per call. */
  readonly stdout: string
  /** What `console.warn` and `console.error` printed. */
  readonly stderr: string
  /** Images the code showed (`console.log` of image bytes, a data URL
   *  or `{format, data}`). */
  readonly images: readonly Image[]
  /** A top-level `return`'s value, shown as text; null for none. */
  readonly value: string | null
  /** Why the code failed: what it threw, a syntax error, a missing
   *  module, `TimeoutError`, or `CancelledError` when interrupted. */
  readonly error: SerializedError | null
  /** stdout or stderr was cut to the profile's `maxObservation`. */
  readonly truncated: boolean
  /** Seconds the run took. */
  readonly duration: number
  /** The commit holding what the code changed; null when it changed
   *  nothing, with autocommit off, or on a frozen workspace. */
  readonly commit: string | null
  /** The `ui` artifacts the run wrote (with `profile.code.ui` on). */
  readonly artifacts: readonly Artifact[]
  /** Why a `ui` value gave no artifact, or not the one meant. */
  readonly uiNotes: readonly string[]
  /** Where the run ended (code can `fs.chdir`); null when it never
   *  started, its `cwd` not a directory. The next call starts at the
   *  root again. */
  readonly cwd: string | null
}

/** What `terminal` gave. */
export interface TerminalResult {
  /** What the commands printed, with the diagnostics of failures the
   *  script went on past. */
  readonly stdout: string
  /** 0 on success; the failing command's code (127 for a command not
   *  found, 2 for a script that doesn't parse, 130 when interrupted). */
  readonly exitCode: number
  /** What the failing final command wrote to stderr, named once (`ls:
   *  cannot access ...`), or `parse error: ...`; empty on success, and
   *  when the command failed silently (`grep` with no match) or its
   *  stderr was redirected (`2>&1`, `2>/dev/null`, `2>file`). */
  readonly stderr: string
  /** stdout or stderr was cut to the profile's `maxObservation`. */
  readonly truncated: boolean
  /** The commit holding what the commands changed; null when they
   *  changed nothing, with autocommit off, or on a frozen workspace. */
  readonly commit: string | null
  /** Where the script ended; null when it never started, its `cwd` not
   *  a directory. The next call starts at the root again. */
  readonly cwd: string | null
}

/** What `files.edit` did. */
export interface EditOutcome {
  readonly path: string
  /** Replacements made; 0 when the replacement was already there. */
  readonly count: number
  /** How the quote matched. */
  readonly mode: EditMode
  /** The commit the edit made; null when nothing changed or autocommit
   *  is off. */
  readonly commit: string | null
}

export interface RemoveOutcome {
  readonly path: string
  readonly size: number
  /** The commit the removal made; null with autocommit off. */
  readonly commit: string | null
}

/** What the facades reach inside their workspace. */
interface Inner {
  readonly session: string
  readonly store: Store
  /** Queue `fn` as one call that changes the session. */
  run<T>(op: string, fn: (wt: Worktree<unknown>) => Promise<T>): Promise<T>
  /** Commit pending changes, if any, whatever autocommit says. */
  commitPending(info: CommitInfo): Promise<string | null>
  expand(ref: string): Promise<string>
  frozenView(commit: string): Promise<Workspace>
  attach(ref: string, at: string, opts: AttachOptions): Promise<string>
  detach(at: string): Promise<void>
  attachments(): Record<string, string>
  held(at: string): Attachment | undefined
}

/** One state attached in a session's tree, as `ws-git worktree`
 *  reports it. */
export interface Attachment {
  /** What was attached, as `attach` returned it. */
  readonly ref: string
  /** The conversation mounted at `.trace`, or null when none was asked
   *  for: how many runs it holds, how many are new since the `since`
   *  ref (null without one), and whether it hides a `.trace` the tree
   *  holds of its own. */
  readonly trace: {
    readonly runs: number
    readonly new: number | null
    readonly shadowed: boolean
  } | null
}

export interface AttachOptions {
  /** The source's root, for a session from elsewhere (default this
   *  session's). */
  readonly root?: string
  /** An attachment is read-only; `false` is refused. */
  readonly readonly?: boolean
  /**
   * Mount the conversation stored at that commit beside the files, at
   * `<at>/.trace`, rendered as a {@link Trace} and read-only; it hides
   * any `.trace` the tree holds of its own. The store reads it with the
   * trace source for the harness that wrote it (`Store.open(kv, {
   * traces })`). Refused for a state with no conversation, or one
   * written by a harness the store has no source for.
   */
  readonly trace?: boolean
  /** With `trace`: mark the runs new since this state with `+` in
   *  `index.md`. Any ref `attach` takes, or a bare commit of the session
   *  traced. A run that landed before it and again after is new. */
  readonly since?: string
}

/** How many kernels a workspace keeps for its scratch sessions' calls. */
const SPARE_KERNELS = 2

/** What `ws-git` says inside a call run on a scratch session. */
export const WS_GIT_REFUSAL =
  "ws-git: can't run inside this call, which runs on a fork of the session; the agent's git lives in the session itself. Run ws-git as a terminal command of its own."

const refuseWsGit: CommandHandler = async () => ({ exitCode: 1, stderr: `${WS_GIT_REFUSAL}\n` })

/** A ref as a message names it: a store tag's name, or the session and
 *  seven characters of the commit. */
function shownRef(label: string): string {
  const at = label.lastIndexOf('@')
  if (at < 0) return label.slice(0, 7)
  const who = label.slice(0, at)
  if (who.startsWith('@store/tag/')) return who.slice('@store/tag/'.length)
  return `${who}@${label.slice(at + 1, at + 8)}`
}

/** The store tag a label names, or null. */
function tagOf(label: string): string | null {
  const at = label.lastIndexOf('@')
  const who = at < 0 ? '' : label.slice(0, at)
  return who.startsWith('@store/tag/') ? who.slice('@store/tag/'.length) : null
}

const enc = new TextEncoder()
const dec = new TextDecoder()

/**
 * One session: a branch of the store's repository, with its files and
 * its cache, and the history of both.
 *
 * Calls that change the session run one at a time, in the order they
 * were made, and each commits what it changed when it ends (with
 * autocommit on): `files.write` and `files.remove`, `commit`,
 * `checkout`, `fork`, the tag calls, `refresh`, `discard` and `close`.
 * Code that needs several changes to land as one call runs them
 * through {@link exclusive}. Reads, `files.fs` and `cache` don't
 * queue: what they write is pending until the next commit.
 *
 * Several workspaces may hold one session (two tabs, say). Each
 * commits on its own; one that loses a race merges onto the other's
 * commit, and throws `CommitConflictError` only when the two changed
 * something in ways no rule settles.
 *
 * A workspace opened on a commit rather than a session's tip
 * (`store.resolve`, `tags.at`) is frozen: it reads that commit, and
 * every change throws `ReadOnlyError` (`EROFS` from its filesystem).
 *
 * Open one with `store.open(session)`.
 */
export class Workspace {
  readonly store: Store
  readonly session: string
  readonly root: string
  /** Commit after every mutating call. */
  autocommit: boolean
  readonly files: WorkspaceFiles
  readonly tags: WorkspaceTags
  /** The conversation stored in the session (see `Turn`). */
  readonly conversation: WorkspaceConversation
  /** Compaction's record: the folds a loop made of the conversation. */
  readonly compaction: WorkspaceCompaction
  /** Plane `name`: a harness's own records in the session, which code
   *  and tools never see (see `planes.ts`). */
  plane(name: string): WorkspacePlane {
    return new WorkspacePlane(name, this.#reader, () => !this.#closed)
  }
  /** The agent's own git over the session (see `WorkspaceIndex`). */
  readonly index: WorkspaceIndex

  readonly #settings: WorkspaceSettings
  readonly #wt: Worktree<unknown> | null
  readonly #frozenAt: string | null
  /** The session's own files, unnarrowed: the workspace's verbs. */
  readonly #fs: WorldFS
  /** A narrowed session's view over them (live sessions). */
  readonly #view: ViewFS | null
  /** What the agent and the host see: the view, and attachments. */
  readonly #top: AttachFS
  readonly #attached = new Map<string, Attachment & { ws: Workspace }>()
  readonly #patterns: Patterns
  readonly #scratchPatterns: Patterns
  /** Not saved, and shared with the calls run on scratch sessions. */
  #scratchFiles: ScratchFiles
  /** The worktree's files with the scratch ones; null for a frozen view. */
  readonly #tree: KeyWriter | null = null
  readonly #cache: WorkspaceCache | null
  readonly #queue = new Queue()
  readonly #hostObjects: Map<string, HostEntry>
  readonly #reader: KeyReader
  readonly #commands: Map<string, CommandHandler>
  /** Stop the shell scripts running: more than one while a command
   *  runs another script inside its own (its `ws`). */
  readonly #shells = new Set<AbortController>()
  /** The call shell scripts run in, while any does: the commands'
   *  workspace is part of it. */
  #shellCall: symbol | null = null
  #scheduleHome: string | null = null
  #scheduled = false

  /** The call-table row of the tool call running here now, if its
   *  toolset recorded one. */
  #callId: string | null = null
  /** The turn open on this workspace, if any. */
  #turn: Turn | null = null
  /** The last turn, while none is open, if it was stopped. */
  #stopped: Turn | null = null
  #inbox: Inbox | null = null
  #calls: CallTable | null = null
  readonly #secrets: Secrets
  /** The profile with its fixed secrets as they were at open. */
  readonly #profile: Profile
  #kernel: Kernel | null = null
  /** The call a host method made through its `HostCall` is part of,
   *  set while that method's workspace call starts. */
  #reentry: symbol | null = null
  /** The `terminal` and `runCode` calls running here: more than one
   *  while a host method runs one inside another's (`call.ws`). */
  #running = 0
  #closed = false
  /** Work that lands here after the code that started it returned (a
   *  call run on a scratch session), which a close waits for. */
  #holds = 0
  #unheld: (() => void)[] = []
  /** Kernels scratch sessions ran calls in, kept for the next one. */
  readonly #spare: Kernel[] = []

  private constructor(
    store: Store,
    session: string,
    settings: WorkspaceSettings,
    source: { wt: Worktree<unknown> } | { snapshot: Snapshot<unknown> },
  ) {
    this.store = store
    this.session = session
    this.root = settings.root
    this.autocommit = settings.autocommit
    this.#settings = settings
    const reader: KeyReader = 'wt' in source ? source.wt : source.snapshot
    this.#wt = 'wt' in source ? source.wt : null
    this.#frozenAt = 'snapshot' in source ? source.snapshot.commit : null
    const open = () => !this.#closed
    this.#scratchPatterns = new Patterns(settings.scratch)
    this.#scratchFiles = new ScratchFiles()
    if ('wt' in source) {
      this.#tree = this.#scratchPatterns.empty
        ? source.wt
        : new ScratchView(source.wt, this.#scratchPatterns, () => this.#scratchFiles)
    }
    this.#fs = new WorldFS(this.#tree ?? reader, { writable: open })
    const wt = this.#wt
    this.#view =
      wt === null
        ? null
        : new ViewFS(
            this.#fs,
            settings.root,
            (record) => wt.set(VIEW_KEY, encodeView(record.paths, record.seed)),
            {
              is: (path) => isScratch(path, this.#scratchPatterns),
              paths: () => this.#scratchFiles.paths(),
            },
          )
    const own = this.#fs
    this.#top = new AttachFS(this.#view ?? own, settings.root, (abs) => own.resetCwd(abs))
    this.#patterns = new Patterns(settings.ignore)
    this.#cache = settings.cache ? new WorkspaceCache(reader, open) : null

    const inner: Inner = {
      session,
      store,
      run: (op, fn) => this.#run(op, fn),
      commitPending: (info) => this.#commitPending(info),
      expand: (ref) => this.#expand(ref),
      frozenView: (commit) => Workspace._frozen(store, session, settings, commit),
      attach: (ref, at, opts) => this.#attach(ref, at, opts),
      detach: (at) => this.#detach(at),
      attachments: () => Object.fromEntries([...this.#attached].map(([at, { ref }]) => [at, ref])),
      held: (at) => {
        const found = this.#attached.get(normalize(resolve(at, this.root)))
        return found === undefined ? undefined : { ref: found.ref, trace: found.trace }
      },
    }
    this.files = new WorkspaceFiles(inner, this.#top, (info) => this.autoCommit(info))
    this.tags = new WorkspaceTags(inner)
    this.conversation = new WorkspaceConversation(reader)
    this.compaction = new WorkspaceCompaction(reader, open)
    this.#reader = reader
    this.index = new WorkspaceIndex({
      session,
      store,
      root: settings.root,
      fs: this.#fs,
      view: () => {
        const status = this.#wt?.status()
        return {
          reader,
          head: this.head,
          pending: new Set(status === undefined ? [] : [...status.updated, ...status.removed]),
        }
      },
      run: (op, fn) => this.#run(op, fn),
      moved: async () => {
        await this.#loadState()
      },
      sees: (path) => this.#view?.sees(path) ?? true,
      whyIgnored: (path) => this.#whyIgnored(path),
    })
    const { secrets, variables } = settings.profile
    // fixed secrets stay as they were at open; read live while either is
    // a function, so a variable given later is checked against them
    const given = typeof secrets === 'function' ? secrets : structuredClone(secrets ?? {})
    this.#profile = { ...settings.profile, secrets: given }
    this.#secrets = new Secrets(
      typeof secrets === 'function' || typeof variables === 'function'
        ? () => secretSpecs(this.#profile)
        : given,
    )
    this.#hostObjects = makeHostObjects(settings.profile, this, { secrets: this.#secrets })
    this.#commands = makeCommands(settings.profile, {
      ws: this.#asPartOf(() => this.#shellCall),
      secrets: this.#secrets,
    })
  }

  /** @internal Opens a session's tip; used by `Store.open`. */
  static async _live(
    store: Store,
    session: string,
    settings: WorkspaceSettings,
    wt: Worktree<unknown>,
  ): Promise<Workspace> {
    const ws = new Workspace(store, session, settings, { wt })
    await ws.#mountSkills()
    await ws.#init()
    return ws
  }

  /** @internal A frozen view of one commit. */
  static async _frozen(
    store: Store,
    session: string,
    settings: WorkspaceSettings,
    commit: string,
  ): Promise<Workspace> {
    const snapshot = await openCommit(store.repo, commit)
    const ws = new Workspace(store, session, settings, { snapshot })
    await ws.#mountSkills()
    await ws.#loadState()
    return ws
  }

  // ---------- state ----------

  /** The commit this workspace is at: the one its reads see, under any
   *  pending changes. */
  get head(): string {
    return this.#wt?.head ?? (this.#frozenAt as string)
  }

  /** `session@commit`, which `store.resolve` opens again (frozen). */
  get ref(): string {
    return `${this.session}@${this.head}`
  }

  /** A view of one commit, which can't change. */
  get frozen(): boolean {
    return this.#frozenAt !== null
  }

  get closed(): boolean {
    return this.#closed
  }

  /** Changes are pending: written, not yet committed. */
  get uncommitted(): boolean {
    return this.#wt !== null && !this.#wt.status().clean
  }

  /** @internal Only file edits matter to a delegate's view. In particular,
   * a turn's own conversation and an embedder's metadata may be pending. */
  _pendingFiles(): boolean {
    const status = this.#wt?.status()
    return (
      status !== undefined &&
      [...status.updated, ...status.removed].some((key) => key.startsWith(FILE_PREFIX))
    )
  }

  /** The session's settings as they are now, which a fork's child
   *  inherits. */
  get settings(): WorkspaceSettings {
    return { ...this.#settings, autocommit: this.autocommit }
  }

  /** The session's ignore patterns. */
  get ignore(): readonly string[] {
    return this.#patterns.source
  }

  /** The session's scratch patterns. */
  get scratch(): readonly string[] {
    return this.#scratchPatterns.source
  }

  /** A narrowed session's view (what it sees now), or null for the
   *  whole tree. */
  get view(): readonly string[] | null {
    return this.#view?.view ?? null
  }

  /**
   * The session's cache.
   *
   * @throws WorldError if the workspace was opened with `cache: false`.
   */
  get cache(): WorkspaceCache {
    if (this.#cache === null) throw new WorldError(`session '${this.session}' has no cache`)
    return this.#cache
  }

  // ---------- one call at a time ----------

  /**
   * Run `fn` as one call: after every call queued before it, before
   * every call queued after. For a host operation made of several
   * steps whose changes must not interleave with another call's (a tool
   * call that writes, then commits with {@link autoCommit}).
   *
   * Not re-entrant: inside `fn`, use `files.fs` and `cache`, not the
   * workspace's own queued calls, which would wait for `fn` to end. A
   * host method code calls gets a workspace that is part of the call
   * by declaring itself `withCall`.
   */
  exclusive<T>(fn: () => Promise<T>): Promise<T> {
    return this.#queue.run(async () => {
      this.#checkOpen()
      return fn()
    }, this.#reentry)
  }

  /**
   * Commit the pending changes stamped with `info`, if autocommit is on
   * and there are any; how each call ends. Returns the new commit, or
   * null if nothing was committed. Meant for a call already inside
   * {@link exclusive}.
   */
  async autoCommit(info: CommitInfo): Promise<string | null> {
    if (!this.autocommit) return null
    return this.#commitPending(info)
  }

  // ---------- code ----------

  /**
   * The profile's variables and secrets as they are now, read once and
   * checked together (its fixed secrets as they were at open): what a
   * run's `env`, the shell's environment and the tools' descriptions
   * are built from. A copy: changing it changes nothing here.
   */
  configuration(): Configuration {
    return structuredClone(configurationOf(this.#profile))
  }

  /**
   * Run TypeScript in the session's kernel, as one call, committed as
   * `{tool: 'run_ts'}` when it changed anything. A run that fails,
   * times out or is interrupted still commits what it wrote before it
   * stopped.
   *
   * The code runs in a worker, as the body of an async function: it can
   * `await` at the top level and `return` a value to show. It has `fs`
   * (the session's files, async), `cache`, `env` (the profile's
   * variables), `console`, and the profile's host objects, by name and
   * as `host`. It can import the world's own modules by path, `'host'`,
   * URLs, and bare names the profile's `resolve` maps to URLs. Nothing
   * else carries over between runs: what should outlast one belongs in
   * the files or the cache.
   *
   * With `profile.code.ui` on, it also has `ui`: the values it leaves
   * there that render are written under `<root>/ui` before the commit,
   * and named in `artifacts` (see `ui.ts`).
   *
   * On a frozen workspace the code runs, and a write fails with
   * `EROFS`.
   *
   * The run starts at the root, or in `cwd`; code that moves
   * (`fs.chdir`) moves for that run only, and `cwd` in the result says
   * where it ended. A `cwd` that isn't a directory fails the run before
   * it starts.
   *
   * `call` is the run's row in the call table, for a toolset that
   * records it: `interrupt({call})` then stops this run and no other,
   * and {@link callId} names it while it runs.
   */
  async runCode(code: string, opts: ExecOptions = {}): Promise<CodeResult> {
    return this.#queue.run(
      async () => this.#marked(opts, () => this.#runCode(code, opts)),
      this.#reentry,
    )
  }

  async #runCode(code: string, { cwd, hostObjects }: ExecOptions): Promise<CodeResult> {
    this.#checkOpen()
    const entered = await this.#enterCwd(cwd)
    if (typeof entered === 'string') {
      return {
        stdout: '',
        stderr: '',
        images: [],
        value: null,
        error: { name: 'Error', message: entered },
        truncated: false,
        duration: 0,
        commit: null,
        artifacts: [],
        uiNotes: [],
        cwd: null,
      }
    }
    let ended: string
    let out: Awaited<ReturnType<Kernel['run']>>
    try {
      out = await this.#evaluate(code, entered, undefined, hostObjects)
    } finally {
      ended = await this.#leaveCwd(entered)
    }
    const { ui, ...rest } = out
    const { artifacts, notes } =
      ui === null ? { artifacts: [], notes: [] } : await writeUi(this.#top, this.root, ui)
    const commit = this.#wt === null ? null : await this.autoCommit({ tool: 'run_ts' })
    return { ...rest, commit, artifacts, uiNotes: notes, cwd: ended }
  }

  /**
   * @internal Run `fn` as one call of an embedder's tool, which commits
   * as `{tool}` when it changed anything, whether or not it throws. It
   * gets this workspace as part of the call, and a signal that a kill of
   * its row or `interrupt()` aborts.
   */
  async _toolCall<T>(
    tool: string,
    fn: (ws: Workspace, signal: AbortSignal) => Promise<T>,
    opts: CallMark = {},
  ): Promise<T> {
    return this.#queue.run(
      async () =>
        this.#marked(opts, async () => {
          this.#checkOpen()
          const token = this.#queue.active
          const controller = new AbortController()
          this.#shells.add(controller)
          try {
            const signals = opts.signal ? [controller.signal, opts.signal] : [controller.signal]
            return await fn(
              this.#asPartOf(() => token),
              AbortSignal.any(signals),
            )
          } finally {
            this.#shells.delete(controller)
            if (this.#wt !== null) await this.autoCommit({ tool })
          }
        }),
      this.#reentry,
    )
  }

  /** @internal Have the handler module at `path` answer a request, in a
   *  worker of its own that `signal` stops. */
  async _respond(
    path: string,
    request: HandlerRequest,
    signal: AbortSignal,
    hostObjects?: Profile['hostObjects'],
  ): Promise<HandlerResponse | SerializedError> {
    return this.#queue.run(async () => {
      this.#checkOpen()
      const entered = await this.#enterCwd(undefined)
      if (typeof entered === 'string') return { name: 'Error', message: entered }
      try {
        const code = `import * as handler from ${JSON.stringify(path)}\nreturn handler`
        const out = await this.#evaluate(code, entered, { signal, request }, hostObjects)
        return (
          out.response ?? out.error ?? { name: 'Error', message: 'the handler gave no response' }
        )
      } finally {
        await this.#leaveCwd(entered)
      }
    }, this.#reentry)
  }

  // A shell stage shares runCode's capabilities but owns a fresh
  // worker. The surrounding terminal owns the call and its commit.
  // So does a handler, and whoever asked it owns the call.
  async #evaluate(
    code: string,
    entered: CallFS,
    own?: ScriptInput | { readonly signal: AbortSignal; readonly request: HandlerRequest },
    extra?: Profile['hostObjects'],
  ) {
    const settings = this.#settings.profile.code ?? {}
    const kernel = own ? new Kernel(settings) : this.#kernelFor()
    const stop = () => kernel.close()
    if (own?.signal.aborted) stop()
    own?.signal.addEventListener('abort', stop, { once: true })
    const ended = new AbortController()
    try {
      const active = this.#queue.active
      const ws = this.#asPartOf(() => active)
      const call: HostCall = { ws, signal: ended.signal }
      let hostObjects = this.#hostObjects
      if (extra !== undefined) {
        const profile = checkProfile({ hostObjects: extra })
        const values = this.#settings.profile.values ?? {}
        for (const name of Object.keys(extra)) {
          if (hostObjects.has(name) || Object.hasOwn(values, name)) {
            throw new TypeError(
              `the profile's own \`${name}\` would be hidden by the one given for this call: rename it`,
            )
          }
        }
        hostObjects = new Map([
          ...hostObjects,
          ...makeHostObjects(profile, ws, { secrets: this.#secrets }),
        ])
      }
      // one read: the run's env and its secrets' names checked together
      const config = this.configuration()
      return await kernel.run(code, {
        fs: entered,
        ...(own && ('request' in own ? { request: own.request } : { script: own })),
        cache: this.#cache,
        env: { ...config.variables },
        secrets: Object.keys(config.secrets).sort(),
        hostObjects,
        values: this.#settings.profile.values ?? {},
        call,
        settings: own ? { ...settings, ui: false } : settings,
      })
    } finally {
      ended.abort()
      if (own) {
        own.signal.removeEventListener('abort', stop)
        kernel.close()
      }
    }
  }

  /**
   * Where a call starts, as a filesystem of its own (a {@link CallFS}):
   * at `cwd`, absolute or relative to the root, or at the root itself
   * (`/` when there is none). Its working directory is the call's alone,
   * so a call run inside it or beside it doesn't move it. Why it can't
   * start there, or the filesystem.
   */
  async #enterCwd(cwd: string | undefined): Promise<CallFS | string> {
    let stance: Stance
    try {
      if (cwd === undefined) {
        const home = (await this.#top.isDir(this.root)) ? this.root : '/'
        stance = await this.#top.stanceAt(home)
      } else {
        const target = normalize(resolve(cwd, this.root))
        if (!(await this.#top.isDir(target))) return `cwd: no such directory: ${cwd}`
        stance = await this.#top.stanceAt(target, cwd)
      }
    } catch (e) {
      if (e instanceof FsError) return `cwd: ${describeFsError(e)}`
      throw e
    }
    this.#running += 1
    return new CallFS(this.#top, stance)
  }

  /** After a call: where it ended. Once no call runs, the session's
   *  filesystem stands where the host's next look expects it: the root. */
  async #leaveCwd(fs: CallFS): Promise<string> {
    this.#running -= 1
    if (this.#running === 0) await this.#homeCwd()
    return fs.getcwd()
  }

  /** Stand at the root, or at `/` when there is none to stand in. */
  async #homeCwd(): Promise<void> {
    this.#top.home()
    this.#fs.resetCwd((await this.#fs.isDir(this.root)) ? this.root : '/')
  }

  /** `fn` with {@link callId} set to `opts.call`, when given. */
  async #marked<T>(opts: CallMark, fn: () => Promise<T>): Promise<T> {
    // a kill that came while the call waited its turn: its interrupt
    // found another call running, and this one must not start
    opts.signal?.throwIfAborted()
    if (opts.call === undefined) return fn()
    const previous = this.#callId
    this.#callId = opts.call
    try {
      return await fn()
    } finally {
      this.#callId = previous
    }
  }

  /** The call-table row of the tool call running on this workspace now
   *  (`terminal` or `runCode` given `call`), if any: what `ws-ps` reads
   *  to know the call it runs in. */
  get callId(): string | null {
    return this.#callId
  }

  /**
   * Stop the code running in the kernel, if any: its worker is
   * terminated, and `runCode` returns with a `CancelledError`, having
   * committed what the code wrote. Returns false if no code was
   * running. A call running on a scratch session for this one (a
   * toolset's `calls: 'fork'`) is not reached: its row's kill stops it.
   *
   * With `call`, only the run of that call-table row is stopped: a
   * kill that arrives as its call ends leaves the next call alone.
   */
  interrupt(opts: CallMark = {}): boolean {
    if (opts.call !== undefined && opts.call !== this.#callId) return false
    const calls = this.#shells.size > 0
    for (const shell of this.#shells) shell.abort()
    // A command or a host's tool can be running code there as part of its call.
    const code = this.#kernel?.interrupt() ?? false
    return calls || code
  }

  // ---------- turns ----------

  /**
   * This session's shared inbox (`store.inbox(session)`): one object
   * per workspace, opened on first use, so every caller here delivers
   * under the same attempt. Its `frame` and `onDelivered` are fields to
   * set on it. Closing the workspace closes it: what it delivered and
   * nobody settled lapses for another tab to recover.
   *
   * @throws ReadOnlyError on a frozen workspace, which is no live
   *   session (one at a store tag reads a commit under a name not its
   *   own), or a closed one.
   */
  inbox(): Inbox {
    this.#checkOpen()
    if (this.#inbox === null) {
      if (this.#frozenAt !== null) {
        throw new ReadOnlyError(
          `this workspace is a frozen view of commit ${this.#frozenAt}, not a live session, so it has no inbox: open the session itself, or name it with store.inbox(session)`,
        )
      }
      this.#inbox = this.store.inbox(this.session, { root: this.root })
    }
    return this.#inbox
  }

  /** The turn open on this workspace, if any. */
  get currentTurn(): Turn | null {
    return this.#turn
  }

  /** The turn a call starting now belongs to, whose scope and run its
   *  row records: the open turn; with none open, the last turn if it
   *  was stopped (ended cancelled or interrupted), so a tool call still
   *  on its way from it finds that scope closed rather than running
   *  outside any turn; else null. */
  turnForCall(): Turn | null {
    return this.#turn ?? this.#stopped
  }

  /** The call table attached with {@link attachCalls}, if any. */
  get calls(): CallTable | null {
    return this.#calls
  }

  /** Make `table` the one this workspace's turns record their calls
   *  in: a turn names its run on its calls there, and a turn that ends
   *  cancelled or interrupted stops its calls there. Null detaches. The
   *  table stays its creator's to close. */
  attachCalls(table: CallTable | null): void {
    this.#calls = table
  }

  /**
   * Open a turn for one run (see `Turn`). The run's id may come later
   * (`turn.bind`); resuming one names it.
   *
   * @throws TurnInProgressError while another turn is open here.
   * @throws WorldError resuming a run the conversation doesn't hold.
   * @throws ReadOnlyError on a frozen or closed workspace.
   */
  async turn(runId: string | null = null, opts: TurnOptions = {}): Promise<Turn> {
    const wt = this.#live('turn')
    if (opts.resume === true) {
      if (runId === null) throw new WorldError('resuming a run names it: runId')
      if (!(await readIndex(wt))?.runs.includes(runId)) {
        throw new WorldError(`session '${this.session}' holds no run '${runId}' to resume`)
      }
    }
    if (this.#turn !== null) {
      throw new TurnInProgressError(
        `turn ${runId ?? '(unnamed)'} is still open on session '${this.session}'; end it before beginning another`,
      )
    }
    const turn = new Turn(
      {
        session: this.session,
        run: (op, fn) => this.#run(op, fn),
        commitPending: (info) => this.#commitPending(info),
        release: (t) => {
          if (this.#turn !== t) return
          this.#turn = null
          this.#stopped = t.status === 'cancelled' || t.status === 'interrupted' ? t : null
        },
        calls: () => this.#calls,
        scheduleOrigins: () => this.store._scheduleOrigins(this.session, this.root),
      },
      runId,
      opts,
    )
    this.#turn = turn
    this.#stopped = null
    return turn
  }

  /**
   * Run `fn` in a turn, and end it however `fn` does, unless `fn` ended
   * it itself: completed when it returns, cancelled when it throws an
   * abort (`AbortError`, `CancelledError`), failed for any other error,
   * with the error as the message. The error is thrown on.
   */
  async runTurn<T>(
    fn: (turn: Turn) => Promise<T>,
    opts: TurnOptions & { runId?: string } = {},
  ): Promise<T> {
    const turn = await this.turn(opts.runId ?? null, opts)
    let result: T
    try {
      result = await fn(turn)
    } catch (e) {
      if (turn.open) {
        const status = statusOf(e)
        const message =
          status === 'cancelled'
            ? 'cancelled'
            : e instanceof Error
              ? `${e.name}: ${e.message}`
              : String(e)
        // The run's error is the one to throw, whatever ending did.
        await turn.end(status, { message }).catch(() => undefined)
      }
      throw e
    }
    if (turn.open) await turn.end('completed')
    return result
  }

  // ---------- the shell ----------

  /**
   * Run a shell script (termish) over the session's files, as one call,
   * committed as `{tool: 'terminal'}` when it changed anything. `$NAME`
   * expands the profile's variables; a secret expands to a reference to
   * itself, which only a command made with `commandFactory` can fill.
   * The profile's commands sit beside termish's own.
   *
   * A failure is a result, not a throw: a non-zero `exitCode` with
   * `stderr` saying why. `interrupt()` stops a script between commands
   * (and tells a running command through its signal), exit code 130.
   *
   * The script starts at the root, or in `cwd`; a `cd` lasts for the
   * call only, and `cwd` in the result says where it ended. A `cwd`
   * that isn't a directory fails the call (exit code 1) without running
   * it.
   *
   * `runTs` adds run-ts for this call alone. `scheduled` enables both
   * run-ts and pipefail. A profile command of that name takes precedence.
   * `call` is the script's row in the call table, as for `runCode`.
   */
  async terminal(command: string, opts: TerminalOptions = {}): Promise<TerminalResult> {
    return this.#queue.run(
      async () => this.#marked(opts, () => this.#terminal(command, opts)),
      this.#reentry,
    )
  }

  async #terminal(
    command: string,
    {
      cwd,
      scheduled = false,
      runTs: scripts = false,
      signal,
      commands: extra,
      hostObjects,
      _whole: whole = false,
    }: TerminalOptions,
  ): Promise<TerminalResult> {
    this.#checkOpen()
    let commands = this.#commands
    if (extra !== undefined) {
      const token = this.#queue.active
      const local = makeCommands(
        { commands: extra },
        {
          ws: this.#asPartOf(() => token),
          secrets: this.#secrets,
        },
      )
      commands = new Map([...commands, ...local])
    }
    const entered = await this.#enterCwd(cwd)
    if (typeof entered === 'string') {
      return { stdout: '', exitCode: 1, stderr: entered, truncated: false, commit: null, cwd: null }
    }
    const controller = new AbortController()
    const previous = this.#scheduled
    this.#scheduled ||= scheduled
    this.#shells.add(controller)
    this.#shellCall = this.#queue.active
    let stdout = ''
    let stderr = ''
    let exitCode = 0
    if ((scheduled || scripts) && !commands.has('run-ts')) {
      commands = new Map(commands)
      commands.set(
        'run-ts',
        runTs(async (code, cwd, script) => {
          const fs = await this.#enterCwd(cwd)
          if (typeof fs === 'string') throw new TerminalError(fs)
          try {
            return await this.#evaluate(code, fs, script, hostObjects)
          } finally {
            await this.#leaveCwd(fs)
          }
        }),
      )
    }
    try {
      stdout = await execute(command, entered, {
        commands,
        pipefail: scheduled,
        env: shellEnv(this.configuration(), this.root),
        signal:
          (scheduled || scripts || extra !== undefined) && signal
            ? AbortSignal.any([controller.signal, signal])
            : controller.signal,
      })
    } catch (e) {
      if (e instanceof ParseError) {
        exitCode = 2
        stderr = `parse error: ${e.message}`
      } else if (e instanceof TerminalError) {
        // Only what reached the screen: the failing command's own
        // diagnostic, named once, or '' when it failed silently or its
        // stderr was redirected (2>&1 put it in stdout already).
        // Earlier failures the script ran past are in stdout.
        stdout = e.partialOutput
        exitCode = e.exitCode
        stderr = e.displayStderr
      } else {
        throw e
      }
    } finally {
      this.#scheduled = previous
      this.#shells.delete(controller)
      if (this.#shells.size === 0) this.#shellCall = null
    }
    const ended = await this.#leaveCwd(entered)
    // Cut for whoever reads it here, once the script is done with it.
    const limit = whole
      ? Number.POSITIVE_INFINITY
      : (this.#settings.profile.code?.maxObservation ?? DEFAULT_MAX_OBSERVATION)
    const cut = stdout.length > limit || stderr.length > limit
    const commit = this.#wt === null ? null : await this.autoCommit({ tool: 'terminal' })
    return {
      stdout: stdout.slice(0, limit),
      exitCode,
      stderr: stderr.slice(0, limit),
      truncated: cut,
      commit,
      cwd: ended,
    }
  }

  // ---------- versioning ----------

  /**
   * Commit the pending changes, with `info` recorded on the commit.
   * Returns the new commit, or the current one when nothing was
   * pending.
   *
   * The `tool` names `ws-git` and `ws-git.*` are reserved: they're what
   * marks the agent's own commits and its git's bookkeeping.
   *
   * @throws CommitConflictError if a concurrent commit conflicts.
   */
  async commit(info: CommitInfo = { tool: 'commit' }): Promise<string> {
    const tool = info.tool
    if (typeof tool === 'string' && (tool === 'ws-git' || tool.startsWith('ws-git.'))) {
      throw new WorldError(
        `the tool '${tool}' is reserved: ws-git's commits are made by ws.index (and ws.merge, ws.revert, ws.cherryPick)`,
      )
    }
    return this.#run('commit', async (wt) => (await this.#commitPending(info)) ?? wt.head)
  }

  /** Drop the pending changes. */
  async discard(): Promise<void> {
    await this.#run('discard', async (wt) => {
      wt.discard()
      await this.#loadState()
    })
  }

  /** Drop the pending changes and move to the session's latest commit,
   *  which another workspace on the session may have made. */
  async refresh(): Promise<void> {
    await this.#run('refresh', async (wt) => {
      await wt.refresh()
      await this.#loadState()
    })
  }

  /**
   * The session's commits, newest first, along the line made on the
   * session itself (first parents), back to its first. `kind` says
   * whose: `'work'` (the default) is everything but the agent's git's
   * own bookkeeping, which nobody performed; `'agent'` the agent's own
   * commits; `'all'` the history as kept. `limit` counts what comes
   * back.
   */
  async log(opts: { limit?: number; kind?: 'work' | 'agent' | 'all' } = {}): Promise<Commit[]> {
    const kind = opts.kind ?? 'work'
    if (!['work', 'agent', 'all'].includes(kind)) {
      throw new TypeError(
        `unknown log kind '${String(kind)}': 'work' (the default: everything but ws-git bookkeeping), 'agent' (the agent's own commits) or 'all' (the history as kept)`,
      )
    }
    const out: Commit[] = []
    if (opts.limit !== undefined && opts.limit <= 0) return out
    const start = this.#wt === null ? { commit: this.head } : { branch: this.session }
    for await (const c of this.store.repo.log(start, { firstParent: true })) {
      if (c.hash === ROOT_COMMIT) break
      if (kind === 'work' && isBookkeepingCommit(c.info)) continue
      if (kind === 'agent' && !isAgentCommit(c.info)) continue
      out.push(c)
      if (out.length === opts.limit) break
    }
    return out
  }

  /** The files that differ from `a` to `b` (refs as `checkout` takes
   *  them; `b` defaults to the current commit). */
  async diff(a: string, b?: string): Promise<WorkspaceDiff> {
    const [from, to] = await Promise.all([
      this.#resolveAny(a),
      b === undefined ? { commit: this.head } : this.#resolveAny(b),
    ])
    const repo = this.store.repo
    const d = await diffCommits(repo, from.commit, to.commit)
    // Paths that are never work don't count as changes.
    const paths = (keys: ReadonlySet<string>) =>
      [...keys]
        .filter((k) => k.startsWith(FILE_PREFIX))
        .map((k) => k.slice(FILE_PREFIX.length))
        .filter((p) => this.#whyIgnored(p) === null)
        .sort()
    const added = paths(d.added)
    const removed = paths(d.removed)
    const modified = paths(d.modified)
    const view = parseView(await (await openCommit(repo, to.commit)).get(VIEW_KEY))
    const seed = view?.seed ?? []
    const all = [...added, ...removed, ...modified].sort()
    // No view: everything is the session's. An empty one was given
    // nothing, so all it changed is elsewhere.
    const inSeed = view === null ? all : all.filter((p) => seed.some((entry) => within(p, entry)))
    return {
      added,
      removed,
      modified,
      seed: [...seed],
      inSeed,
      elsewhere: all.filter((p) => !inSeed.includes(p)),
    }
  }

  /**
   * A ref from anywhere in the store, as a commit and the name to record
   * it by: this session's own (a hash, a prefix, a tag), `session@commit`,
   * a store tag, another session by name (its agent's last commit, or
   * its latest if it never used ws-git, as a merge reads it), or a whole
   * commit id.
   */
  async #resolveAny(
    ref: string,
    opts: { readonly exact?: boolean } = {},
  ): Promise<{ commit: string; label: string }> {
    const repo = this.store.repo
    const at = ref.lastIndexOf('@')
    if (at > 0) {
      const session = ref.slice(0, at)
      const rest = ref.slice(at + 1)
      if (!(await this.store.exists(session))) throw new UnknownSessionError(session)
      const commit =
        session === this.session ? await this.#expand(rest) : await this.#expandIn(session, rest)
      return { commit, label: `${session}@${commit}` }
    }
    try {
      const commit = await this.#expand(ref)
      return { commit, label: `${this.session}@${commit}` }
    } catch (e) {
      if (!(e instanceof UnknownRefError)) throw e
    }
    if (!ref.startsWith('@') && (await repo.tags.has(`@store/${ref}`))) {
      const commit = await repo.tags.get(`@store/${ref}`)
      return { commit, label: `@store/tag/${ref}@${commit}` }
    }
    if (ref !== this.session && (await this.store.exists(ref))) {
      if (opts.exact === true) {
        throw new UnknownRefError(
          ref,
          '',
          `'${ref}' names a session, which moves, not a state: spell one exactly (${ref}@<commit>)`,
        )
      }
      const head = await repo.branches.get(ref)
      const commit = (await this.index.sourceState(ref, head)).commit
      return { commit, label: `${ref}@${commit}` }
    }
    if (/^[0-9a-f]{40}$/.test(ref)) {
      try {
        await repo.getCommit(ref)
        return { commit: ref, label: ref }
      } catch {
        // falls through to the refusal
      }
    }
    throw new UnknownRefError(ref)
  }

  /**
   * A ref from anywhere in the store, as the commit it names and the
   * name to record it by (`session@commit`, or a store tag's): what
   * `diff` and `checkout(ref, {paths})` take. See {@link expandRef}
   * for this session's own refs alone.
   *
   * @throws UnknownRefError if it names no commit the store holds.
   * @throws UnknownSessionError for `session@commit` with no such
   *   session.
   */
  async resolveRef(ref: string): Promise<{ commit: string; label: string }> {
    return this.#resolveAny(ref)
  }

  /** A fork's starting commit: this session's ref, or a whole commit id
   *  the store holds on another session's line. */
  async #forkPoint(ref: string): Promise<string> {
    try {
      return await this.#expand(ref)
    } catch (e) {
      if (!(e instanceof UnknownRefError) || !/^[0-9a-f]{40}$/.test(ref)) throw e
      try {
        await this.store.repo.getCommit(ref)
      } catch {
        throw e
      }
      return ref
    }
  }

  /**
   * The commit a ref names: a commit hash, a unique prefix of one (7
   * characters or more) in this session's history, or one of the
   * session's tags.
   *
   * @throws UnknownRefError if it names none, or several.
   */
  async expandRef(ref: string): Promise<string> {
    return this.#expand(ref)
  }

  /**
   * Make the session as it was at `ref`, as a new commit
   * (`{tool: 'checkout', target}`): files, cache and everything else
   * the session holds. History is kept: the commits
   * after `ref` stay in the log, and checking out one of them comes
   * back. Pending changes are dropped. Returns the commit that holds
   * the restored state; when nothing differs, the current one.
   *
   * With `paths`, only those are taken, on top of the pending changes,
   * and committed (`{tool: 'checkout', target, takenFrom, paths,
   * removed}`), as git's `restore --source`: `ref` may then be any
   * ref the store holds (another session's commit, a session by name at
   * its agent's last commit, a store tag). A path naming a file takes
   * that file; one naming a directory mirrors it, so a file this side
   * holds there and `ref` doesn't is removed. Ignored files are left
   * alone in a directory, but taken when named. A narrowed session's
   * view applies: a take that would change a path it can't see is
   * refused whole, before anything changes.
   */
  async checkout(ref: string, opts: { paths?: readonly string[] } = {}): Promise<string> {
    return this.#run('checkout', async (wt) => {
      if (opts.paths !== undefined) {
        const paths = opts.paths.map((p) => normalize(resolve(p, this.root)))
        return this.#take(wt, await this.#resolveAny(ref), paths)
      }
      return this.#restore(wt, await this.#expand(ref))
    })
  }

  /**
   * A new session that starts where this one is, as a branch: O(1),
   * sharing everything stored. Pending changes are committed here
   * first (`{tool: 'fork', child, inherit}`), unless `at` names the
   * commit to fork from. Returns the child, open with this
   * workspace's settings.
   *
   * @throws SessionExistsError if a session by that name exists.
   */
  async fork(name: string, opts: ForkOptions = {}): Promise<Workspace> {
    return this.#run('fork', async (wt) => {
      checkSessionName(name)
      const inherit = opts.inherit ?? 'full'
      const paths = opts.paths === undefined ? null : normalizeView(opts.paths, this.root)
      if (await this.store.exists(name)) throw new SessionExistsError(name)
      let at: string
      if (opts.at !== undefined) {
        // The agent's own bookmarks name its commits too.
        at = (await this.index.tags.get(opts.at)) ?? (await this.#forkPoint(opts.at))
      } else if (paths !== null && paths.length === 0) {
        // An empty view needs none of what's pending here.
        at = wt.head
      } else {
        await this.#commitPending({ tool: 'fork', child: name, inherit })
        at = wt.head
      }
      try {
        await unexpired(this.store.repo.branches.create(name, at))
      } catch (e) {
        if (await this.store.exists(name)) throw new SessionExistsError(name)
        throw e
      }
      const child = await this.store.open(name, this.settings)
      await child.#seedFork(this.session, inherit, paths)
      return child
    })
  }

  // ---------- bringing work across ----------

  /**
   * Merge another session's committed work into this one; returns what
   * came of it.
   *
   * A merge takes only what has been committed, on both sides: this
   * session must have nothing pending and no ws-git work its agent
   * hasn't committed, and `source` is merged at its agent's last
   * commit (or its latest, if it never used ws-git), refused while its
   * agent has work past that commit or a merge of its own outstanding.
   * Nothing is merged here while a merge of this session's own is
   * outstanding.
   *
   * It brings files, and nothing else: the cache, the conversation and
   * the agent's git stay this session's. Lines both sides changed land
   * with conflict markers in the merge commit, reported in
   * `conflicts`, and stay outstanding until the markers are gone (or
   * `ws.index.abortMerge()`). Something no rule settles (a file one
   * side made a directory) isn't merged at all: `merged` is false.
   */
  async merge(source: string): Promise<MergeOutcome> {
    return this.#run('merge', async (wt) => {
      if (source === this.session) throw new WorldError('cannot merge a session into itself')
      if (!(await this.store.exists(source))) throw new UnknownSessionError(source)
      this.#requireNothingPending(wt, 'merge')
      await this.index.requireClean('merge')
      await this.index.requireUnmerged('merge')
      const repo = this.store.repo
      const agentHead = await this.index.head()
      const from = await this.index.sourceState(source, await repo.branches.get(source))
      if (from.uncommitted.length > 0) {
        throw new WorldError(
          `uncommitted ws-git work on '${source}': ${from.uncommitted.length} path(s) differ from that session's last ws-git commit, and a merge takes only what has been committed. Land it there (ws-git commit -m ... in that session) or drop it (ws-git checkout <its last commit>), then merge.`,
        )
      }
      if (from.marked.length > 0) {
        const shown = from.marked.slice(0, 3).join(', ') + (from.marked.length > 3 ? ', ...' : '')
        throw new WorldError(
          `'${source}' has an unresolved merge from ${from.mergeSource}: ${from.marked.length} path(s) still carry conflict markers (${shown}). A merge of it would bring the markers here as file content. Resolve them there (edit, then ws-git commit in that session) or abort it (ws-git merge --abort in that session), then merge.`,
        )
      }
      const before = wt.head
      const base = await mergeBase(repo, before, from.commit)
      // Held already: a merge from a named base always lands, so kvgit
      // is left to find that itself, and lands nothing.
      const held = base === null || base === from.commit
      if (!held) await requireBase(repo, 'merge', source, base)
      const rules = await threeWayRules(repo, { base, ours: before, theirs: from.commit }, (p) =>
        this.#ignored(p),
      )
      const outcome = await threeWay(
        repo,
        { base, before, theirs: from.commit },
        () =>
          wt.merge(
            { commit: from.commit },
            {
              ...rules,
              ...(!held && { base }),
              fastForward: false,
              info: {
                tool: MERGE_TOOL,
                source,
                virtualParents: agentHead === null ? [] : [agentHead],
              },
            },
          ),
        { held: true },
      )
      if (outcome.merged && outcome.commit !== before) {
        const commit = outcome.commit as string
        const fixes = await staleRecords(repo, commit, outcome.autoMerged.concat(outcome.conflicts))
        await this.index.recordMerge(wt, source, commit, outcome.conflicts, fixes)
      }
      await this.#loadState()
      return outcome
    })
  }

  /**
   * Apply the change from `base` to `theirs` onto this session as one
   * commit; returns it, or null when the change holds nothing this
   * session lacks.
   *
   * The host's verb for work run apart: open a session at the commit
   * the work starts from (`store.scratch`), let the work commit its
   * result there, then land that change here. What moves is the
   * session's STATE: files (writes, removals, directories, their
   * records) and cache entries. Its own bookkeeping stays as it is,
   * whatever `theirs` holds: the agent's git, a narrowed view's seed,
   * the conversation, compaction's record, planes. The commit is not
   * the agent's, so its `ws-git status` shows the landed files as
   * working-tree changes, as if the work had run here.
   *
   * `base` and `theirs` are exact states: `session@commit` on any
   * session, a store tag, a commit (or a prefix, or a tag) of this
   * session, or a whole commit id. `info` is recorded as given, with
   * `landed`, the two states spelled whole, which the caller may not
   * set.
   *
   * Without `expectHead` the change lands on the head as it is now,
   * moved to the branch's tip first if another writer moved it; a
   * file or cache key this session changed differently since `base`
   * refuses the whole change (`LandConflictError`, nothing written).
   * File and directory records merge field by field. No conflict
   * markers, no merge state. Pending changes are refused, so they
   * can't ride into the commit. A narrowed session's view holds: a path
   * it hides is refused, and one the change creates joins it.
   *
   * @throws LandConflictError, HeadMovedError, as above.
   * @throws WorldError with changes pending, or a hidden path.
   * @throws UnknownRefError, UnknownSessionError for a ref that names
   *   no state.
   */
  async land(base: string, theirs: string, opts: LandOptions = {}): Promise<string | null> {
    return this.#run('land', (wt) => this.#land(wt, base, theirs, opts))
  }

  async #land(
    wt: Worktree<unknown>,
    base: string,
    theirs: string,
    opts: LandOptions,
    claim: (() => Promise<boolean>) | null = null,
  ): Promise<string | null> {
    const given = { ...(opts.info ?? {}) }
    if (Object.hasOwn(given, 'landed')) {
      throw new WorldError(
        "info key 'landed' is land's own: it records the two states the change was read between. Name yours something else.",
      )
    }
    this.#requireNothingPending(wt, 'land')
    const from = await this.#resolveAny(base, { exact: true })
    const to = await this.#resolveAny(theirs, { exact: true })
    const expected = opts.expectHead === undefined ? null : await this.#expand(opts.expectHead)
    const info: CommitInfo = { tool: 'land', ...given, landed: [from.label, to.label] }
    const repo = this.store.repo
    let unclaimed = claim
    for (let attempt = 1; ; attempt++) {
      // Judged against the branch, not this handle's last look at it: a
      // handle another writer moved past may already hold the change.
      // Nothing is pending, so moving to the tip loses nothing.
      if ((await repo.branches.get(this.session)) !== wt.head) {
        await wt.refresh()
        await this.#loadState()
      }
      const head = wt.head
      if (expected !== null && head !== expected) {
        throw new HeadMovedError(this.session, expected, head)
      }
      if (unclaimed !== null) {
        // every check that writes nothing has passed, the head against
        // the branch's tip: the call's table decides now, once
        const lands = await unclaimed()
        unclaimed = null
        if (!lands) return null
      }
      const plan = await planLand(
        repo,
        from.commit,
        to.commit,
        wt,
        this.session,
        // A scratch file it removes is a saved one, which the call that
        // rewrote it took out. A folder that holds some isn't removed or
        // made a file, but one a call made for its own is new here.
        (path, value) =>
          (value !== undefined && isScratch(path, this.#scratchPatterns)) ||
          (!(isFileRecord(value) && value.isDir) && this.#scratchFiles.under(path)),
      )
      if (plan.size === 0) return null
      try {
        await this.#admit(plan)
        for (const [key, value] of plan) {
          if (value === GONE) await wt.delete(key)
          else wt.set(key, value)
        }
        await wt.commit({ info, onMoved: 'raise' })
      } catch (e) {
        // the buffer holds only what this land put there
        wt.discard()
        await this.#loadState()
        if (!(e instanceof BranchMovedError)) throw e
        if (expected !== null) throw new HeadMovedError(this.session, expected, e.head)
        if (attempt >= LAND_ATTEMPTS) {
          throw new WorldError(
            `land on session '${this.session}' could not settle in ${LAND_ATTEMPTS} attempts: another writer keeps moving its head. Nothing was written; landing again once that writer is done lands the change.`,
          )
        }
        continue
      }
      await this.#loadState()
      return wt.head
    }
  }

  /** A narrowed session's rule over what a land writes: a path the view
   *  hides is refused, before anything is written; one it doesn't hold
   *  yet joins it. */
  async #admit(plan: LandPlan): Promise<void> {
    const view = this.#view
    if (view === null || view.view === null) return
    const paths = new Map<string, 'write' | 'remove'>()
    for (const [key, value] of plan) {
      if (key.startsWith(CACHE_PREFIX)) continue
      const path = shownKey(key)
      if (paths.get(path) !== 'write') paths.set(path, value === GONE ? 'remove' : 'write')
    }
    for (const [path, change] of paths) {
      const refused = await view.refused(path, change)
      if (refused !== null) throw new WorldError(`can't land: ${refused.message}`)
    }
    for (const [path, change] of paths) if (change === 'write') view.include(path)
  }

  /**
   * Undo one commit's change as a new commit; the commit stays where it
   * is. What's undone is the change it made, so work since, in other
   * files or elsewhere in the same one, stands. An agent commit's
   * change is measured from its parent in the agent's graph (or, for
   * its first, from where its session was forked, or from nothing); a
   * merge goes back to ours. Overlapping work lands as conflict
   * markers, as a merge's does. `merged` false with no conflicts:
   * there was nothing to undo.
   */
  async revert(commit: string): Promise<MergeOutcome> {
    return this.#run('revert', async (wt) => {
      const target = await this.store.repo.getCommit(await this.#expand(commit))
      const subject = target.info?.message
      return this.#applyChange(wt, {
        base: target.hash,
        theirs: await this.#changeFrom(target),
        source: `${this.session}@${target.hash.slice(0, 7)}`,
        verb: 'revert',
        info: {
          tool: REVERT_TOOL,
          message:
            typeof subject === 'string' && subject !== ''
              ? `Revert "${subject}"`
              : `Revert ${target.hash.slice(0, 7)}`,
          reverted: target.hash,
        },
      })
    })
  }

  /**
   * Apply one commit's change from another session, as a new commit
   * here: `ref` is `session@commit` (a short id will do). The change is
   * what that commit made over the one before it in its own graph, so
   * a delegate's commit brings its own work and nothing it inherited.
   * Where it came from is recorded, but its history doesn't become
   * this session's. To bring everything a session committed, merge it.
   */
  async cherryPick(ref: string): Promise<MergeOutcome> {
    return this.#run('cherry-pick', async (wt) => {
      const at = ref.lastIndexOf('@')
      if (at <= 0) {
        throw new WorldError(
          `'${ref}' names no commit: a cherry-pick takes one, spelled 'session@commit' (ws-git log <session> lists them). To bring everything '${ref}' has committed, merge it.`,
        )
      }
      const session = ref.slice(0, at)
      if (!(await this.store.exists(session))) throw new UnknownSessionError(session)
      const target = await this.store.repo.getCommit(
        await this.#expandIn(session, ref.slice(at + 1)),
      )
      const message = target.info?.message
      return this.#applyChange(wt, {
        base: await this.#changeFrom(target),
        theirs: target.hash,
        source: `${session}@${target.hash.slice(0, 7)}`,
        verb: 'cherry-pick',
        info: {
          tool: PICK_TOOL,
          message:
            typeof message === 'string' && message !== ''
              ? message
              : `Pick ${target.hash.slice(0, 7)}`,
          pickedFrom: `${session}@${target.hash}`,
        },
      })
    })
  }

  /** The commit one commit's change is measured from: its parent in
   *  the agent's graph for an agent commit (or where its session was
   *  forked, for its first; or nothing), else its first parent. Refused
   *  where either has expired. */
  async #changeFrom(entry: Commit): Promise<string | null> {
    if (entry.expired) throw new CommitExpiredError(entry.hash)
    const repo = this.store.repo
    const base = await changeBase(repo, entry)
    if (base !== null && (await repo.getCommit(base)).expired) {
      throw new CommitExpiredError(entry.hash, base)
    }
    return base
  }

  /** A commit `session`'s history holds: by its own `ws-git` tag, by id
   *  or by a prefix of one. No tag can be spelled like an id. */
  async #expandIn(session: string, prefix: string): Promise<string> {
    const tags = await tagsAt(this.store, session)
    if (Object.hasOwn(tags, prefix)) return tags[prefix] as string
    if (/^[0-9a-f]{7,}$/.test(prefix)) {
      const found = new Set<string>()
      for await (const c of this.store.repo.log({ branch: session })) {
        if (c.hash.startsWith(prefix)) found.add(c.hash)
      }
      if (found.size === 1) return [...found][0] as string
      if (found.size > 1) throw new UnknownRefError(`${session}@${prefix}`, 'names several commits')
    }
    throw new UnknownRefError(
      `${session}@${prefix}`,
      `names no commit of session '${session}' (ws-git log ${session} lists them)`,
    )
  }

  async #applyChange(
    wt: Worktree<unknown>,
    change: {
      base: string | null
      theirs: string | null
      source: string
      verb: string
      info: CommitInfo
    },
  ): Promise<MergeOutcome> {
    this.#requireNothingPending(wt, change.verb)
    await this.index.requireClean(change.verb)
    await this.index.requireUnmerged(change.verb)
    const agentHead = await this.index.head()
    const repo = this.store.repo
    const before = wt.head
    const base = change.base ?? ROOT_COMMIT
    const theirs = change.theirs ?? ROOT_COMMIT
    const rules = await threeWayRules(repo, { base: change.base, ours: before, theirs }, (p) =>
      this.#ignored(p),
    )
    const outcome = await threeWay(repo, { base: change.base, before, theirs }, () =>
      wt.apply(base, theirs, {
        ...rules,
        info: {
          appliedFrom: change.theirs,
          appliedBase: change.base,
          ...change.info,
          virtualParents: agentHead === null ? [] : [agentHead],
        },
      }),
    )
    if (outcome.merged) {
      const commit = outcome.commit as string
      const fixes = await staleRecords(repo, commit, outcome.autoMerged.concat(outcome.conflicts))
      await this.index.recordMerge(wt, change.source, commit, outcome.conflicts, fixes)
      await this.#loadState()
    }
    return outcome
  }

  /** Why `path` is never work: outside the root, ignored, or in a
   *  scratch folder. Null when it is. */
  #whyIgnored(path: string): string | null {
    const why = whyIgnored(path, this.root, this.#patterns)
    return why ?? (isScratch(path, this.#scratchPatterns) ? WHY_SCRATCH : null)
  }

  /** Whether `path` is never work. A directory's own record follows the
   *  files: only the root's way down counts as work. One that holds
   *  scratch files stays as it is here. */
  #ignored(path: string): boolean {
    if (within(this.root, path)) return false
    return this.#whyIgnored(path) !== null || this.#scratchFiles.under(path)
  }

  #requireNothingPending(wt: Worktree<unknown>, verb: string): void {
    if (wt.status().clean) return
    throw new WorldError(
      `uncommitted changes on this session; a ${verb} needs a clean tree to land against: ws.commit() them, or ws.discard() them, then ${verb}`,
    )
  }

  /** Stop: queued calls finish first; later ones throw, and the
   *  filesystem and cache turn read-only. Pending changes are dropped. */
  async close(): Promise<void> {
    // calls running on scratch sessions land here first
    while (this.#holds > 0) await new Promise<void>((resolve) => this.#unheld.push(resolve))
    await this.#queue.run(async () => {
      this.#kernel?.close()
      for (const kernel of this.#spare.splice(0)) kernel.close()
      this.#wt?.discard()
      this.#inbox?.close()
      this.#closed = true
    })
    // Attachments go with the session.
    this.#top.clear()
    for (const { ws } of this.#attached.values()) await ws.close()
    this.#attached.clear()
  }

  // ---------- calls on scratch sessions ----------

  /** @internal Hold {@link close} off until the release this returns is
   *  called: for work that lands here after the code that started it
   *  has returned. Holds nest. */
  _holdClose(): () => void {
    this.#holds += 1
    let released = false
    return () => {
      if (released) return
      released = true
      this.#holds -= 1
      if (this.#holds === 0) for (const resolve of this.#unheld.splice(0)) resolve()
    }
  }

  /** @internal Where a call on a scratch session starts: this session's
   *  head, with what is pending here committed first so the call sees
   *  it (`{tool: 'fork', call: tool}`). */
  async _forkPoint(tool: string): Promise<string> {
    return this.#run('fork', async (wt) => {
      await this.#commitPending({ tool: 'fork', call: tool })
      return wt.head
    })
  }

  /**
   * @internal A scratch session at `at`, named `name` when that is free
   * (else a name of its own), with this workspace's settings, commands
   * and call table, a spare kernel of this one's when there is one, and
   * its `ws-git` refusing: the agent's git lives in this session.
   */
  async _openScratch(name: string, at: string, fresh: () => string): Promise<Workspace> {
    let scratch: Workspace | null = null
    let tried = name
    for (let tries = 0; scratch === null; tries++) {
      try {
        scratch = await this.store.scratch(`${this.session}@${at}`, tried, this.settings)
      } catch (e) {
        if (!(e instanceof SessionExistsError) || tries >= 4) throw e
        tried = fresh()
      }
    }
    scratch.#scheduleHome = this._scheduleHome
    scratch.#scheduled = this._scheduled
    // as processes share a machine's /tmp
    scratch.#scratchFiles = this.#scratchFiles
    scratch.#kernel = this.#spare.pop() ?? null
    if (scratch.#commands.has('ws-git')) scratch.#commands.set('ws-git', refuseWsGit)
    scratch.attachCalls(this.#calls)
    return scratch
  }

  /** @internal File verbs see this tree, runtime history belongs to the caller. */
  get _scheduleHome(): string {
    return this.#scheduleHome ?? this.session
  }

  /** @internal Includes nested shells inside a scheduled terminal. */
  get _scheduled(): boolean {
    return this.#scheduled
  }

  /** @internal Copy this shell's staged keys onto a new disposable
   * branch without committing the shell's work to its own session. */
  async _stageTest(scratch: Workspace, tool = 'ws-cron run'): Promise<void> {
    const from = this.#live(tool)
    const to = scratch.#live(tool)
    const { updated, removed } = from.status()
    for (const [key, value] of await from.getMany(updated)) to.set(key, value)
    for (const key of removed) await to.delete(key)
    await scratch.#commitPending({ tool })
    await scratch.#loadState()
  }

  /** @internal A throwaway session with this one's state as it is, this
   *  call's pending edits included, on the profile `given` for its
   *  commit; null when that is refused. Its caller drops it
   *  ({@link _dropTrial}). */
  async _openTrial(
    given: (revision: string) => Promise<Profile | null>,
  ): Promise<Workspace | null> {
    const tool = 'ws-env run'
    this.#live(tool)
    // staged with nothing of the host's, since the profile is chosen for
    // the commit this makes
    const staged = await this.store.scratch(this.ref, scratchName(this), {
      ...this.settings,
      profile: {},
    })
    let revision: string
    try {
      await this._stageTest(staged, tool)
      revision = staged.head
    } catch (e) {
      await this._dropTrial(staged)
      throw e
    }
    await staged.close()
    try {
      const profile = await given(revision)
      if (profile === null) {
        await this.store._dropScratch(staged.session)
        return null
      }
      const trial = await this.store.open(staged.session, {
        ...this.settings,
        autocommit: false,
        profile,
      })
      // a copy: what it writes there is dropped too
      trial.#scratchFiles = this.#scratchFiles.copy()
      return trial
    } catch (e) {
      await this.store._dropScratch(staged.session)
      throw e
    }
  }

  /** @internal Close a trial and delete its session. */
  async _dropTrial(trial: Workspace): Promise<void> {
    try {
      await trial.close()
    } finally {
      await this.store._dropScratch(trial.session)
    }
  }

  /** @internal A fire gets private temporary storage even on a frozen view. */
  _fireTemp(at: string, home: string): void {
    this.#scheduleHome = home
    const values = new Map<string, unknown>()
    const writer: KeyWriter = {
      get: async (key) => values.get(key),
      getMany: async (keys) =>
        new Map([...keys].filter((key) => values.has(key)).map((key) => [key, values.get(key)])),
      keys: async () => [...values.keys()],
      set: (key, value) => {
        values.set(key, value)
      },
      delete: async (key) => values.delete(key),
    }
    this.#top.temporary(at, new WorldFS(writer, { writable: () => !this.closed }))
  }

  /** @internal Close a scratch session a call ran on, keeping its kernel
   *  for the next, and delete it unless it holds a change that didn't
   *  land (`keep`). */
  async _settleScratch(scratch: Workspace, opts: { readonly keep: boolean }): Promise<void> {
    const kernel = scratch.#kernel
    scratch.#kernel = null
    try {
      await scratch.close()
    } finally {
      if (kernel !== null) {
        if (this.#closed || kernel.running || this.#spare.length >= SPARE_KERNELS) kernel.close()
        else this.#spare.push(kernel)
      }
    }
    if (!opts.keep) await this.store._dropScratch(scratch.session)
  }

  /** @internal Land a call's change from a scratch session, as one queued
   *  call: what is pending here committed first (`{tool: 'land', call:
   *  tool}`), then the change under the call's own tool. */
  async _landCall(base: string, theirs: string, tool: string): Promise<string | null> {
    return this.#run('land', async (wt) => {
      await this.#commitPending({ tool: 'land', call: tool })
      return this.#land(wt, base, theirs, { info: { tool } })
    })
  }

  /** @internal `land` for a call (`landCall`), as one queued call:
   *  `claim` is asked once, after every check that writes nothing has
   *  passed and before anything is written, and resolves false to land
   *  nothing. */
  async _landClaimed(
    base: string,
    theirs: string,
    opts: LandOptions,
    claim: () => Promise<boolean>,
  ): Promise<string | null> {
    return this.#run('land', (wt) => this.#land(wt, base, theirs, opts, claim))
  }

  // ---------- internals ----------

  #checkOpen(): void {
    if (this.#closed) throw new ReadOnlyError(`workspace '${this.session}' is closed`)
  }

  #live(op: string): Worktree<unknown> {
    this.#checkOpen()
    if (this.#wt === null) {
      throw new ReadOnlyError(
        `${op}: this workspace is a frozen view of commit ${this.#frozenAt as string}`,
      )
    }
    return this.#wt
  }

  #run<T>(op: string, fn: (wt: Worktree<unknown>) => Promise<T>): Promise<T> {
    return this.#queue.run(() => fn(this.#live(op)), this.#reentry)
  }

  #kernelFor(): Kernel {
    this.#kernel ??= new Kernel(this.#settings.profile.code ?? {})
    return this.#kernel
  }

  /**
   * This workspace, with every call it starts made part of the call
   * `token()` names when it starts: run at once, not queued behind it.
   * Its `files` and `tags` too. When `token()` is null, calls queue as
   * usual.
   */
  #asPartOf(token: () => symbol | null): Workspace {
    const within = <T>(fn: () => T): T => {
      const previous = this.#reentry
      this.#reentry = token()
      try {
        return fn()
      } finally {
        this.#reentry = previous
      }
    }
    const wrap = <O extends object>(target: O): O =>
      new Proxy(target, {
        get(t, prop) {
          const value = Reflect.get(t, prop, t)
          if (typeof value !== 'function') return value
          return (...args: unknown[]) => within(() => value.apply(t, args))
        },
      })
    const files = wrap(this.files)
    const tags = wrap(this.tags)
    const indexTags = wrap(this.index.tags)
    const index = new Proxy(wrap(this.index), {
      get(t, prop) {
        return prop === 'tags' ? indexTags : Reflect.get(t, prop)
      },
    })
    const ws = this
    return new Proxy(this, {
      get(t, prop) {
        if (prop === 'files') return files
        if (prop === 'tags') return tags
        if (prop === 'index') return index
        const value = Reflect.get(t, prop, t)
        if (typeof value !== 'function') return value
        return (...args: unknown[]) => within(() => value.apply(ws, args))
      },
    })
  }

  async #commitPending(info: CommitInfo): Promise<string | null> {
    const wt = this.#live('commit')
    if (wt.status().clean) return null
    try {
      return (await wt.commit({ info })).commit
    } catch (e) {
      if (e instanceof MergeConflict)
        throw new CommitConflictError(this.session, e.keys, { cause: e })
      throw e
    }
  }

  /** The profile's skills, each mounted read-only at
   *  `<root>/skills/<name>`. */
  async #mountSkills(): Promise<void> {
    for (const skill of this.#settings.profile.skills ?? []) {
      this.#top.attach(`${skillsRoot(this)}/${skillName(skill)}`, await skillFS(skill))
    }
  }

  /** The names of the skills the profile mounts. */
  get mountedSkills(): string[] {
    return (this.#settings.profile.skills ?? []).map(skillName).sort()
  }

  async #init(): Promise<void> {
    const wt = this.#wt as Worktree<unknown>
    if (!(await this.#fs.isDir(this.root))) await this.#fs.mkdir(this.root, { parents: true })
    await this.#loadState()
    if (!wt.status().clean) await this.#commitPending({ tool: 'init' })
  }

  /** Take what the session holds about where it stands, its view (a
   *  narrowed fork's), and stand at the root. After anything that moves
   *  the tree. */
  async #loadState(): Promise<void> {
    if (this.#wt !== null) this.#view?.setView(parseView(await this.#wt.get(VIEW_KEY)))
    await this.#homeCwd()
  }

  async #expand(ref: string): Promise<string> {
    const repo = this.store.repo
    if (ref !== '' && !ref.startsWith('@') && !ref.includes('%')) {
      const tag = `${this.session}/${ref}`
      if (await repo.tags.has(tag)) return repo.tags.get(tag)
    }
    if (/^[0-9a-f]{7,}$/.test(ref)) {
      const start = this.#wt === null ? { commit: this.head } : { branch: this.session }
      const matches: string[] = []
      for await (const c of repo.log(start)) {
        if (c.hash === ref) return ref
        if (c.hash.startsWith(ref)) matches.push(c.hash)
      }
      if (matches.length === 1) return matches[0] as string
      if (matches.length > 1) throw new UnknownRefError(ref, 'names several commits')
    }
    throw new UnknownRefError(ref)
  }

  async #restore(wt: Worktree<unknown>, target: string): Promise<string> {
    const repo = this.store.repo
    const info = { tool: 'checkout', target }
    // A commit from before a fork holds the conversation as another
    // session's: restored here it becomes this one's again, keeping the
    // lineage this session's own conversation names.
    const current = await readIndex(wt)
    const lineage = current?.session === this.session ? current.forkedFrom : null
    // Another workspace's commit can land between the diff and ours,
    // and merge into the restore; diff again until nothing differs.
    for (let attempt = 0; attempt < 5; attempt++) {
      await wt.refresh()
      const d = await diffCommits(repo, wt.head, target)
      // Scratch files are no part of a state, though an old one saved
      // some, and the folders of those there are stay.
      const differing = [...d.added, ...d.removed, ...d.modified].filter((key) => {
        const path = pathOf(key)
        if (path === null) return true
        if (isScratch(path, this.#scratchPatterns)) return false
        return !(d.removed.has(key) && this.#scratchFiles.under(path))
      })
      if (differing.length === 0) {
        await this.#loadState()
        return wt.head
      }
      const values = await (await repo.snapshot({ commit: target })).getMany(differing)
      for (const key of differing) {
        const value = values.get(key)
        if (value === undefined) await wt.delete(key)
        else wt.set(key, value)
        // a file where a folder of them was
        if (key.startsWith(FILE_PREFIX)) this.#scratchFiles.dropUnder(pathOf(key) as string)
      }
      await reclaimConversation(wt, this.session, lineage)
      try {
        const result = await wt.commit({ info })
        if (result.strategy !== 'three_way') {
          await this.#loadState()
          return result.commit as string
        }
      } catch (e) {
        if (!(e instanceof MergeConflict)) throw e
      }
    }
    await wt.refresh()
    await this.#loadState()
    throw new WorldError(`checkout of ${target}: other commits kept landing; try again`)
  }

  async #take(
    wt: Worktree<unknown>,
    from: { commit: string; label: string },
    named: readonly string[],
  ): Promise<string> {
    const snapshot = await openCommit(this.store.repo, from.commit)
    const filesOf = async (keys: Promise<string[]>) =>
      new Set(
        (await keys)
          .filter((k) => k.startsWith(FILE_PREFIX))
          .map((k) => k.slice(FILE_PREFIX.length)),
      )
    const [ours, theirs] = await Promise.all([filesOf(wt.keys()), filesOf(snapshot.keys())])
    const work = (p: string) => this.#whyIgnored(p) === null
    const take = new Set<string>()
    const drop = new Set<string>()
    for (const path of named) {
      if (theirs.has(path)) {
        take.add(path)
        continue
      }
      const under = (p: string) => within(p, path) && p !== path
      const inside = [...theirs].filter(under)
      if (inside.length === 0 && !isFileRecord(await snapshot.get(metaKey(path)))) {
        throw new UnknownRefError(
          from.label,
          '',
          `nothing at ${repr(path)} in ${from.label} — a take makes a path match the ref, and that ref holds no such file or directory.`,
        )
      }
      for (const p of inside) if (work(p)) take.add(p)
      for (const p of ours) if (under(p) && !theirs.has(p) && work(p)) drop.add(p)
    }
    // The view is asked first: a take is one change, done whole or not.
    if (this.#view !== null) {
      for (const p of take) {
        const refused = await this.#view.refused(p, 'write')
        if (refused !== null) throw refused
      }
      for (const p of drop) {
        const refused = await this.#view.refused(p, 'remove')
        if (refused !== null) throw refused
      }
    }
    const keys = [...take].flatMap((p) => [fileKey(p), metaKey(p)])
    for (const p of [...take, ...named]) {
      for (let dir = dirname(p); dir !== '/'; dir = dirname(dir)) keys.push(metaKey(dir))
    }
    // A named directory's own records come along, and those under it.
    for (const path of named) {
      for (const k of await snapshot.keys()) {
        if (k.startsWith(META_PREFIX) && within(k.slice(META_PREFIX.length), path)) keys.push(k)
      }
    }
    // A scratch file, taken by name, is one here too.
    const tree: KeyWriter = this.#tree ?? wt
    const [mine, wanted] = await Promise.all([tree.getMany(keys), snapshot.getMany(keys)])
    const written: [string, unknown][] = []
    for (const key of new Set(keys)) {
      const want = wanted.get(key)
      const have = mine.get(key)
      if (want === undefined) continue
      const isFile = key.startsWith(FILE_PREFIX) || take.has(key.slice(META_PREFIX.length))
      // Besides the files taken, only directories come along.
      if (!isFile && !(isFileRecord(want) && want.isDir)) continue
      if (have === undefined || (isFile && !sameValue(have, want))) written.push([key, want])
    }
    tree.fits?.([], written)
    await setAll(tree, written)
    for (const p of drop) {
      await wt.delete(fileKey(p))
      await wt.delete(metaKey(p))
    }
    for (const p of take) this.#view?.include(p)
    const info: CommitInfo = {
      tool: 'checkout',
      target: from.commit,
      takenFrom: from.label,
      paths: [...take].sort(),
      ...(drop.size > 0 && { removed: [...drop].sort() }),
    }
    const commit = await this.#commitPending(info)
    await this.#loadState()
    return commit ?? wt.head
  }

  // ---------- attachments ----------

  async #attach(ref: string, at: string, opts: AttachOptions): Promise<string> {
    if (opts.since !== undefined && opts.trace !== true) {
      throw new WorldError("since marks a trace's runs that are new: pass trace: true with it")
    }
    if (opts.readonly === false) {
      throw new WorldError(
        'an attachment is a frozen state, and accepts no writes: readonly: false is refused',
      )
    }
    this.#checkOpen()
    const point = normalize(resolve(at, this.root))
    if (this.#attached.has(point)) {
      throw new WorldError(`'${point}' is already taken by an attachment; detach it first`)
    }
    // A new or empty directory: the mount covers it, and nothing in it.
    if (
      (await this.#fs.exists(point)) &&
      (!(await this.#fs.isDir(point)) || (await this.#fs.list(point)).length > 0)
    ) {
      throw new WorldError(
        `'${point}' is a path of this session: attach somewhere new, or at an empty directory`,
      )
    }
    const from = await this.#resolveAny(ref)
    const root = normalize(opts.root ?? this.root)
    let traced: Awaited<ReturnType<Workspace['_traceOf']>> = null
    if (opts.trace === true) {
      const since = opts.since === undefined ? null : await this.#sinceRef(opts.since, from)
      traced = await this._traceOf(from, root, since)
      if (traced === null) {
        throw new WorldError(
          `${shownRef(from.label)} holds no conversation to trace: no agent's runs are stored at that commit`,
        )
      }
    }
    const frozen = await this.store._frozenView(from.label, from.commit, { root })
    let trace: Attachment['trace'] = null
    if (traced !== null) {
      const shadowed = await frozen.files.fs.exists(`${root}/.trace`).catch(() => false)
      trace = { runs: traced.runs, new: traced.new, shadowed }
    }
    this.#top.attach(point, new SubtreeFS(frozen.files.fs, root))
    // One attachment: the tree and its conversation, pinned together and
    // taken down together.
    if (traced !== null) this.#top.attach(`${point}/.trace`, traced.fs)
    this.#attached.set(point, { ref: from.label, ws: frozen, trace })
    return from.label
  }

  async #detach(at: string): Promise<void> {
    const point = normalize(resolve(at, this.root))
    const found = this.#attached.get(point)
    if (found === undefined) throw new WorldError(`nothing attached at '${point}'`)
    this.#attached.delete(point)
    if (found.trace !== null) await this.#top.detach(`${point}/.trace`)
    await this.#top.detach(point)
    await found.ws.close()
  }

  /** The state `since` names, for a trace of `from`: any ref `attach`
   *  takes, or a bare commit of the session being traced. */
  async #sinceRef(
    since: string,
    from: { label: string },
  ): Promise<{ commit: string; label: string }> {
    const text = since.trim()
    const at = from.label.lastIndexOf('@')
    if (at > 0 && tagOf(from.label) === null && HASH_RE.test(text)) {
      return this.#resolveAny(`${from.label.slice(0, at)}@${text}`)
    }
    return this.#resolveAny(since)
  }

  /**
   * @internal The conversation stored at a state, as a filesystem: its
   * runs rendered by the store's trace source for the harness that
   * wrote them, how many runs it holds and, with `since`, how many are
   * new since that state. Null for a state with no conversation.
   *
   * Nothing is read but the index until the trace is, unless `since`
   * asks which runs are new: that walks both histories now. The trace
   * reads every run at that commit, which the source parses (a body it
   * can't read is left out), and the branch's history, for what each
   * run changed. With `namesOnly`, for a listing, the history isn't read,
   * and `changed.md` wouldn't say what a run changed.
   *
   * @throws WorldError for a conversation written by a harness the
   *   store has no trace source for.
   */
  async _traceOf(
    from: { commit: string; label: string },
    root: string,
    since: { commit: string; label: string } | null = null,
    namesOnly = false,
  ): Promise<{ fs: TraceFS; runs: number; new: number | null } | null> {
    const repo = this.store.repo
    const snapshot = await openCommit(repo, from.commit)
    const index = await readIndex(snapshot)
    if (index === null) return null
    const source = this.store.traces.get(index.harness)
    if (source === undefined) {
      throw new WorldError(
        `${shownRef(from.label)} holds a conversation written by ${repr(index.harness)}, which this store cannot read, so it has no trace`,
      )
    }
    const tag = tagOf(from.label)
    const session =
      tag !== null ? index.session || tag : from.label.slice(0, from.label.lastIndexOf('@'))
    const walked = since === null ? null : await this.#oldestFirst(from.commit)
    const fresh =
      walked === null || since === null
        ? new Set<string>()
        : await this.#newSince(index.runs, walked, since)
    const load = async (): Promise<LoadedTrace> => {
      const commits = namesOnly ? [] : (walked ?? (await this.#oldestFirst(from.commit)))
      const bodies = await readRuns(snapshot, index.runs)
      const runs: TraceRun[] = []
      for (const id of index.runs) {
        if (!bodies.has(id)) continue // named by the index, never stored
        try {
          runs.push(source.read(bodies.get(id)))
        } catch {
          // a body its source can't read
        }
      }
      const changes = new Map<string, TraceCommit[]>()
      for (const [id, span] of runRanges(
        index.runs,
        commits.map((c) => c.info),
      )) {
        changes.set(id, await this.#changes(commits, span, root))
      }
      const trace = await Trace.create(runs, {
        session: session ?? '',
        commit: from.commit.slice(0, 7),
        harness: index.harness,
        changes,
        since: since === null ? null : shownRef(since.label),
        new: fresh,
      })
      return { trace, time: commits.at(-1)?.time ?? null }
    }
    return {
      fs: new TraceFS(load),
      runs: index.runs.length,
      new: since === null ? null : fresh.size,
    }
  }

  /** A commit's line of history (first parents), oldest first. */
  async #oldestFirst(commit: string): Promise<Commit[]> {
    const out: Commit[] = []
    for await (const c of this.store.repo.log({ commit }, { firstParent: true })) out.push(c)
    return out.reverse()
  }

  /** The runs new since `since`: those whose last landing isn't in its
   *  history (a run that landed before it and again after is new), or,
   *  for a run with no landing in `walked`, that its conversation
   *  doesn't name. */
  async #newSince(
    runs: readonly string[],
    walked: readonly Commit[],
    since: { commit: string },
  ): Promise<Set<string>> {
    const seen = new Set((await this.#oldestFirst(since.commit)).map((c) => c.hash))
    const known = await readIndex(await openCommit(this.store.repo, since.commit))
    const named = new Set(known?.runs ?? [])
    const ranges = runRanges(
      runs,
      walked.map((c) => c.info),
    )
    const out = new Set<string>()
    for (const id of runs) {
      const span = ranges.get(id)
      if (span !== undefined) {
        if (!seen.has((walked[span[1] - 1] as Commit).hash)) out.add(id)
      } else if (!named.has(id)) out.add(id)
    }
    return out
  }

  /** The commits at `span` in `commits` that changed a file, each
   *  against the commit before it, with paths relative to `root`. One
   *  that can't be compared, because either has expired, is marked so. */
  async #changes(
    commits: readonly Commit[],
    [start, end]: readonly [number, number],
    root: string,
  ): Promise<TraceCommit[]> {
    const repo = this.store.repo
    const base = root.replace(/\/+$/, '')
    const rel = (key: string) => {
      const path = key.slice(FILE_PREFIX.length)
      return path.startsWith(`${base}/`) ? path.slice(base.length + 1) : path
    }
    const files = (keys: Iterable<string>) =>
      [...keys].filter((k) => k.startsWith(FILE_PREFIX)).map(rel)
    const out: TraceCommit[] = []
    for (let i = start; i < end; i++) {
      const commit = commits[i] as Commit
      const before = i > 0 ? (commits[i - 1] as Commit).hash : (commit.parents[0] ?? null)
      let added: string[]
      let modified: string[] = []
      let removed: string[] = []
      const id = commit.hash.slice(0, 7)
      const tool = typeof commit.info?.tool === 'string' ? commit.info.tool : null
      try {
        if (before === null) {
          // a root commit: everything in it is added
          added = files(await (await openCommit(repo, commit.hash)).keys())
        } else {
          const d = await diffCommits(repo, before, commit.hash)
          added = files(d.added)
          modified = files(d.modified)
          removed = files(d.removed)
        }
      } catch (e) {
        if (!(e instanceof CommitExpiredError)) throw e
        out.push({ id, tool, expired: true })
        continue
      }
      if (added.length + modified.length + removed.length === 0) continue
      out.push({
        id,
        tool,
        added,
        modified,
        removed,
      })
    }
    return out
  }

  async #seedFork(
    parent: string,
    inherit: Inherit,
    paths: readonly string[] | null,
  ): Promise<void> {
    await this.#run('fork', async (wt) => {
      if (inherit === 'fresh') await wipeConversation(wt)
      else await rebindConversation(wt, this.session, parent)
      // A view is the child's own: one given the whole tree doesn't
      // inherit its parent's.
      if (paths !== null) wt.set(VIEW_KEY, encodeView(paths))
      else if ((await wt.get(VIEW_KEY)) !== undefined) await wt.delete(VIEW_KEY)
      this.#view?.setView(paths === null ? null : { paths, seed: paths })
      // A fresh ws-git state, recording where the fork starts: what its
      // work is measured against until its first commit.
      wt.set(BLOB_KEY, forkBlob(wt.head))
      await this.#commitPending({ tool: 'fork', parent, inherit })
    })
  }
}

function sameValue(a: unknown, b: unknown): boolean {
  const x = cborCodec.encode(a)
  const y = cborCodec.encode(b)
  return x.byteLength === y.byteLength && x.every((byte, i) => byte === y[i])
}

/**
 * A workspace's files. Reads go straight to the session; `write` and
 * `remove` are calls of their own, each committed (`file_write`,
 * `file_remove`) with autocommit on. {@link fs} is the whole
 * filesystem, for the shell and the kernel: its writes stay pending
 * until something commits.
 */
export class WorkspaceFiles {
  readonly #inner: Inner
  readonly #fs: FileSystem
  readonly #autoCommit: (info: CommitInfo) => Promise<string | null>

  /** @internal Made by the workspace. */
  constructor(
    inner: Inner,
    fs: FileSystem,
    autoCommit: (info: CommitInfo) => Promise<string | null>,
  ) {
    this.#inner = inner
    this.#fs = fs
    this.#autoCommit = autoCommit
  }

  /** The session's filesystem: narrowed to a fork's view, with
   *  whatever is attached mounted in it. Its working directory is the
   *  root between calls. */
  get fs(): FileSystem {
    return this.#fs
  }

  /**
   * Mount another session's tree, frozen at a commit, read-only at
   * `at` (absolute, or relative to the root): a session by name (at its
   * agent's last commit), `session@commit`, or a store tag. Its
   * workspace root lands at `at`, so its `auth.py` reads as
   * `<at>/auth.py`; `root` names another root, for a session from
   * elsewhere. Not versioned, not carried by a fork, gone when the
   * session closes. Returns the ref it attached, as `session@commit`.
   */
  attach(ref: string, at: string, opts: AttachOptions = {}): Promise<string> {
    return this.#inner.attach(ref, at, opts)
  }

  /** Unmount what `attach` mounted at `at`. */
  detach(at: string): Promise<void> {
    return this.#inner.detach(at)
  }

  /** What's attached: mount point → ref. */
  attachments(): Record<string, string> {
    return this.#inner.attachments()
  }

  /** @internal The attachment at `at`, with its trace's counts. */
  _held(at: string): Attachment | undefined {
    return this.#inner.held(at)
  }

  /** A file's bytes, or `size` bytes of it from `offset`. */
  async read(path: string, opts: { offset?: number; size?: number } = {}): Promise<Uint8Array> {
    const bytes = await this.#fs.read(path)
    const start = opts.offset ?? 0
    return opts.size === undefined ? bytes.slice(start) : bytes.slice(start, start + opts.size)
  }

  /** A file as UTF-8 text. */
  async readText(path: string): Promise<string> {
    return dec.decode(await this.#fs.read(path))
  }

  async exists(path: string): Promise<boolean> {
    return this.#fs.exists(path)
  }

  /** A directory's entries (names, or with `recursive` paths relative
   *  to it), sorted. */
  async list(path = '.', opts: { recursive?: boolean } = {}): Promise<string[]> {
    return this.#fs.list(path, opts)
  }

  /** Write a file, creating its directories and replacing what was
   *  there. Committed as `{tool: 'file_write'}`. */
  async write(path: string, content: string | Uint8Array): Promise<WriteOutcome> {
    const data = typeof content === 'string' ? enc.encode(content) : content
    return this.#inner.run('file_write', async () => {
      const created = !(await this.#fs.exists(path))
      await writeWithParents(this.#fs, path, data)
      return {
        path,
        size: data.byteLength,
        created,
        commit: await this.#autoCommit({ tool: 'file_write' }),
      }
    })
  }

  /**
   * Replace `oldString` with `newString` in a text file, committed as
   * `{tool: 'file_edit'}`. The quote must match once (or, with
   * `replaceAll`, everywhere); it may differ from the file by trailing
   * whitespace, or by indent (the replacement is then re-indented), and
   * an edit whose replacement is already there is a no-op. See
   * `applyEdit`.
   *
   * @throws EditError, with a message written for the agent, when
   *   nothing matches (naming the closest lines), several places do,
   *   or the file can't be read as UTF-8.
   */
  async edit(
    path: string,
    oldString: string,
    newString: string,
    opts: { replaceAll?: boolean } = {},
  ): Promise<EditOutcome> {
    return this.#inner.run('file_edit', async () => {
      let text: string
      try {
        text = new TextDecoder('utf-8', { fatal: true }).decode(await this.#fs.read(path))
      } catch (e) {
        throw new EditError(`cannot read ${path}: ${describeFsError(e)}`)
      }
      const result = applyEdit(text, oldString, newString, { ...opts, path })
      if (result.count === 0) return { path, count: 0, mode: result.mode, commit: null }
      await this.#fs.write(path, enc.encode(result.content))
      return {
        path,
        count: result.count,
        mode: result.mode,
        commit: await this.#autoCommit({ tool: 'file_edit' }),
      }
    })
  }

  /**
   * Remove one file. Committed as `{tool: 'file_remove'}`.
   *
   * @throws FsError `EISDIR` for a directory (`rm -r` in the terminal,
   *   or `checkout(ref, {paths})`, empties one), `ENOENT` for nothing.
   */
  async remove(path: string): Promise<RemoveOutcome> {
    return this.#inner.run('file_remove', async () => {
      const stat = await this.#fs.stat(path)
      if (stat.isDir) throw new FsError('EISDIR', path)
      await this.#fs.remove(path)
      return { path, size: stat.size, commit: await this.#autoCommit({ tool: 'file_remove' }) }
    })
  }
}

/**
 * A session's tags: names for its commits, kept as the repository tag
 * `<session>/<name>`. Tags never move, and keep what they name from
 * garbage collection.
 */
export class WorkspaceTags {
  readonly #inner: Inner

  /** @internal Made by the workspace. */
  constructor(inner: Inner) {
    this.#inner = inner
  }

  /**
   * Tag a commit (default: the current one, committing pending changes
   * first as `{tool: 'tag', name}`). Returns the commit tagged.
   *
   * @throws TagExistsError if the session has a tag by that name.
   */
  async add(name: string, opts: { at?: string; info?: CommitInfo } = {}): Promise<string> {
    checkTagName(name)
    return this.#inner.run('tag', async (wt) => {
      const stored = this.#stored(name)
      const repo = this.#inner.store.repo
      if (await repo.tags.has(stored)) throw new TagExistsError(name)
      let target: string
      if (opts.at !== undefined) {
        target = await this.#inner.expand(opts.at)
      } else {
        await this.#inner.commitPending({ tool: 'tag', name })
        target = wt.head
      }
      await unexpired(
        repo.tags.create(stored, target, opts.info === undefined ? {} : { info: opts.info }),
      )
      return target
    })
  }

  /** Every tag of the session: name → commit. */
  async list(): Promise<Map<string, string>> {
    const prefix = this.#stored('')
    const out = new Map<string, string>()
    for (const [name, commit] of await this.#inner.store.repo.tags.entries()) {
      if (name.startsWith(prefix)) out.set(name.slice(prefix.length), commit)
    }
    return out
  }

  /** A tag's commit, time and info; undefined if there's no such tag. */
  async info(name: string): Promise<TagInfo | undefined> {
    try {
      const found = await this.#inner.store.repo.tags.info(this.#stored(checkTagName(name)))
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
    checkTagName(name)
    await this.#inner.run('tag', async () => {
      await this.#inner.store.repo.tags.delete(this.#stored(name))
    })
  }

  /**
   * A frozen workspace at a tag's commit.
   *
   * @throws UnknownTagError if there's no such tag.
   */
  async at(name: string): Promise<Workspace> {
    const commit = await this.#inner.store.repo.tags.get(this.#stored(checkTagName(name)))
    return this.#inner.frozenView(commit)
  }

  #stored(name: string): string {
    return `${this.#inner.session}/${name}`
  }
}
