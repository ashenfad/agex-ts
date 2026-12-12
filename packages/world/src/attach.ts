/**
 * Attachments: another session's tree, frozen at a commit, mounted
 * read-only inside this one (`ws.files.attach`). For reading someone
 * else's work in place (a delegate's branch, before deciding whether to
 * merge it) without copying it in. Not versioned, not carried by a
 * fork, gone when the session closes.
 *
 * {@link AttachFS} is always the filesystem the agent and the host see,
 * transparent while nothing is attached, so an attachment made later
 * reaches the shell and the kernel through the object they already
 * hold. It keeps the working directory: standing inside an attachment
 * doesn't move the session's own (stored) one.
 *
 * Each `terminal` and `runCode` call sees it through a {@link CallFS} of
 * its own, which keeps that call's working directory apart from every
 * other's: a call run inside another (a host method's `call.ws`), or
 * beside one, moves only its own.
 */

import { type FileInfo, type FileMetadata, type FileSystem, FsError } from '@agex-ts/termish'
import { readManyOf } from './fs'
import { basename, normalize, resolve } from './path'

const EPOCH = new Date(0).toISOString()

/**
 * One directory of a filesystem shown as the root: what an attachment
 * mounts, the source's workspace root, so a file it calls `auth.py`
 * reads as `<at>/auth.py`. Reads only.
 */
export class SubtreeFS implements FileSystem {
  readonly #fs: FileSystem
  readonly #prefix: string

  constructor(fs: FileSystem, prefix: string) {
    this.#fs = fs
    this.#prefix = normalize(prefix)
  }

  #under(path: string): string {
    const rel = normalize(resolve(path, '/')).replace(/^\/+/, '')
    return rel === '' ? this.#prefix : normalize(`${this.#prefix}/${rel}`)
  }

  #out(path: string): string {
    if (path === this.#prefix) return '/'
    return path.startsWith(`${this.#prefix}/`) ? path.slice(this.#prefix.length) : path
  }

  getcwd(): string {
    return '/'
  }
  async chdir(path: string): Promise<void> {
    if (!(await this.isDir(path))) throw new FsError('ENOENT', path)
  }
  read(path: string): Promise<Uint8Array> {
    return this.#fs.read(this.#under(path))
  }
  async readMany(paths: readonly string[]): Promise<Map<string, Uint8Array>> {
    const under = paths.map((p) => this.#under(p))
    const found = await readManyOf(this.#fs, under)
    const out = new Map<string, Uint8Array>()
    paths.forEach((path, i) => {
      const bytes = found.get(under[i] as string)
      if (bytes !== undefined) out.set(path, bytes)
    })
    return out
  }
  exists(path: string): Promise<boolean> {
    return this.#fs.exists(this.#under(path))
  }
  isFile(path: string): Promise<boolean> {
    return this.#fs.isFile(this.#under(path))
  }
  isDir(path: string): Promise<boolean> {
    return this.#fs.isDir(this.#under(path))
  }
  stat(path: string): Promise<FileMetadata> {
    return this.#fs.stat(this.#under(path))
  }
  list(path = '/', opts?: { recursive?: boolean }): Promise<string[]> {
    return this.#fs.list(this.#under(path), opts)
  }
  async listDetailed(path = '/', opts?: { recursive?: boolean }): Promise<FileInfo[]> {
    const infos = await this.#fs.listDetailed(this.#under(path), opts)
    return infos.map((info) => ({ ...info, path: this.#out(info.path) }))
  }
  async write(path: string): Promise<void> {
    throw new FsError('EROFS', path)
  }
  async mkdir(path: string): Promise<void> {
    throw new FsError('EROFS', path)
  }
  async remove(path: string): Promise<void> {
    throw new FsError('EROFS', path)
  }
  async rmdir(path: string): Promise<void> {
    throw new FsError('EROFS', path)
  }
  async rename(src: string): Promise<void> {
    throw new FsError('EROFS', src)
  }
}

/** Where a {@link CallFS} stands: its working directory, absolute, and
 *  whether {@link AttachFS} keeps it itself (in or through a mount)
 *  rather than the session's own filesystem. */
export interface Stance {
  readonly cwd: string
  readonly held: boolean
}

/** The session's filesystem, with whatever is attached mounted in it. */
export class AttachFS implements FileSystem {
  readonly #base: FileSystem
  readonly #home: string
  readonly #standBase: (abs: string) => void
  /** Mount point → its filesystem, longest first. */
  #mounts: [string, FileSystem][] = []
  /** A scheduled call's private temporary directory. Only this mount accepts writes. */
  #temporary: FileSystem | null = null

  temporary(at: string, fs: FileSystem): void {
    this.#temporary = fs
    this.attach(at, fs)
  }
  /** The working directory while it is inside an attachment. */
  #cwd: string | null = null

  /** `home` is where the cwd lands when the attachment it was in goes.
   *  `standBase` moves `base`'s working directory at once, unchecked. */
  constructor(base: FileSystem, home: string, standBase: (abs: string) => void) {
    this.#base = base
    this.#home = home
    this.#standBase = standBase
  }

  /**
   * Where `chdir(abs)` would leave the working directory, `abs` being
   * absolute, without moving it: for a {@link CallFS}. `spelled` is the
   * path as its caller gave it, which an error names.
   *
   * @throws FsError (`ENOENT`, `ENOTDIR`) when `abs` is no directory.
   */
  async stanceAt(abs: string, spelled: string = abs): Promise<Stance> {
    const r = this.#route(abs)
    if (r.at === null) {
      const own = await this.#base.isDir(abs)
      if (!own && this.#holds(abs)) return { cwd: abs, held: true }
      if (!own) {
        throw new FsError((await this.#base.exists(abs)) ? 'ENOTDIR' : 'ENOENT', spelled)
      }
      return { cwd: abs, held: false }
    }
    if (!(await r.fs.isDir(r.path)) && !this.#holds(abs)) throw new FsError('ENOENT', spelled)
    return { cwd: abs, held: true }
  }

  /** Stand where `stance` says, at once and unchecked: a {@link CallFS}
   *  puts its own working directory back before each operation. */
  standAt(stance: Stance): void {
    if (stance.held) {
      this.#cwd = stance.cwd
      return
    }
    this.#cwd = null
    this.#standBase(stance.cwd)
  }

  /** The mount points. */
  get points(): string[] {
    return this.#mounts.map(([at]) => at)
  }

  attach(at: string, fs: FileSystem): void {
    this.#mounts = [...this.#mounts, [at, fs] as [string, FileSystem]].sort(
      (a, b) => b[0].length - a[0].length,
    )
  }

  /** Drop every mount, moving nothing: for a session that is closing. */
  clear(): void {
    this.#mounts = []
    this.#temporary = null
    this.#cwd = null
  }

  async detach(at: string): Promise<void> {
    this.#mounts = this.#mounts.filter(([p]) => p !== at)
    // Standing inside it, or in a directory only it made (one inside
    // another mount, too), there's nowhere to go back to: home.
    if (this.#cwd !== null && !(await this.#stands(this.#cwd))) {
      this.#cwd = null
      await this.#base.chdir(this.#home)
    }
  }

  /** Whether `abs`, a cwd kept here, is still a directory: in a mount,
   *  or one that leads to a mount. */
  async #stands(abs: string): Promise<boolean> {
    if (this.#holds(abs)) return true
    const r = this.#route(abs)
    return r.at !== null && (await r.fs.isDir(r.path))
  }

  #abs(path: string): string {
    return normalize(resolve(path, this.getcwd()))
  }

  /** Where an absolute path goes: a mount and the path inside it, or the
   *  session's own filesystem. */
  #route(abs: string): { at: string | null; fs: FileSystem; path: string } {
    for (const [at, fs] of this.#mounts) {
      if (abs === at) return { at, fs, path: '/' }
      if (abs.startsWith(`${at}/`)) return { at, fs, path: abs.slice(at.length) }
    }
    return { at: null, fs: this.#base, path: abs }
  }

  /** Where `path` goes. To the session's own filesystem it goes as the
   *  caller spelled it while the cwd is the session's, so errors name
   *  it the same way. */
  #to(path: string) {
    const r = this.#route(this.#abs(path))
    return r.at === null && this.#cwd === null ? { ...r, path } : r
  }

  /** The names directly inside directory `abs` that lead to a mount
   *  point: the point itself, or a directory it is under. */
  #pointsIn(abs: string): string[] {
    const prefix = abs === '/' ? '/' : `${abs}/`
    const names = this.#mounts
      .map(([at]) => at)
      .filter((at) => at.startsWith(prefix))
      .map((at) => at.slice(prefix.length).split('/')[0] as string)
    return [...new Set(names)]
  }

  /** Whether a mount point is under `abs`, which is then a directory
   *  even where nothing else makes it one: `/workspace/skills` when a
   *  skill is mounted at `/workspace/skills/<name>`, or a directory a
   *  mount lacks when another is mounted inside it. It reads as an
   *  empty directory holding the way to its mounts. */
  #holds(abs: string): boolean {
    const prefix = abs === '/' ? '/' : `${abs}/`
    return this.#mounts.some(([at]) => at.startsWith(prefix))
  }

  /** The mount points under `abs`, relative to it: what its own
   *  listing hides, since a mount covers what is there. */
  #covered(abs: string): string[] {
    const prefix = abs === '/' ? '/' : `${abs}/`
    return this.#mounts
      .map(([at]) => at)
      .filter((at) => at.startsWith(prefix))
      .map((at) => at.slice(prefix.length))
  }

  /** Whether `rel`, relative to the directory listed, is a mount point
   *  in `covered` or under one. */
  #hidden(rel: string, covered: readonly string[]): boolean {
    return covered.some((c) => rel === c || rel.startsWith(`${c}/`))
  }

  #readOnly(path: string, at: string): FsError {
    return new FsError('EROFS', path, `'${path}' is in a read-only attachment (${at})`)
  }

  getcwd(): string {
    return this.#cwd ?? this.#base.getcwd()
  }

  /** Leave any attachment the cwd is in, for the session's own
   *  filesystem's cwd, wherever that stands. */
  home(): void {
    this.#cwd = null
  }

  async chdir(path: string): Promise<void> {
    const abs = this.#abs(path)
    const r = this.#route(abs)
    if (r.at === null) {
      if (this.#holds(abs) && !(await this.#base.isDir(abs))) {
        // only a way to its mounts: the cwd is kept here, as inside one
        this.#cwd = abs
        return
      }
      await this.#base.chdir(this.#cwd === null ? path : abs)
      this.#cwd = null
      return
    }
    if (!(await r.fs.isDir(r.path)) && !this.#holds(abs)) throw new FsError('ENOENT', path)
    this.#cwd = abs
  }

  async read(path: string): Promise<Uint8Array> {
    const r = this.#to(path)
    return r.fs.read(r.path)
  }

  /** Each path from the filesystem it routes to: one batch per mount. */
  async readMany(paths: readonly string[]): Promise<Map<string, Uint8Array>> {
    const groups = new Map<FileSystem, { given: string[]; routed: string[] }>()
    for (const path of paths) {
      const r = this.#to(path)
      const group = groups.get(r.fs) ?? { given: [], routed: [] }
      groups.set(r.fs, group)
      group.given.push(path)
      group.routed.push(r.path)
    }
    const out = new Map<string, Uint8Array>()
    for (const [fs, { given, routed }] of groups) {
      const found = await readManyOf(fs, routed)
      given.forEach((path, i) => {
        const bytes = found.get(routed[i] as string)
        if (bytes !== undefined) out.set(path, bytes)
      })
    }
    return out
  }

  async exists(path: string): Promise<boolean> {
    const abs = this.#abs(path)
    const r = this.#to(path)
    return (await r.fs.exists(r.path)) || this.#holds(abs)
  }

  async isFile(path: string): Promise<boolean> {
    const r = this.#to(path)
    return r.fs.isFile(r.path)
  }

  async isDir(path: string): Promise<boolean> {
    const abs = this.#abs(path)
    const r = this.#to(path)
    return (await r.fs.isDir(r.path)) || this.#holds(abs)
  }

  async stat(path: string): Promise<FileMetadata> {
    const abs = this.#abs(path)
    const r = this.#to(path)
    try {
      return await r.fs.stat(r.path)
    } catch (e) {
      if (!this.#holds(abs)) throw e
      return { size: 0, createdAt: EPOCH, modifiedAt: EPOCH, isDir: true }
    }
  }

  /** What the filesystem `abs` routes to lists there: nothing, for a
   *  directory that only leads to mounts. */
  async #own<T>(abs: string, list: () => Promise<T[]>): Promise<T[]> {
    try {
      return await list()
    } catch (e) {
      const r = this.#route(abs)
      if (this.#holds(abs) && !(await r.fs.exists(r.path))) return []
      throw e
    }
  }

  /** A directory's entries, from the filesystem it routes to (the
   *  session's own, or a mount's) with the mounts inside it: those
   *  added, and what they cover left out. */
  async list(path = '.', opts: { recursive?: boolean } = {}): Promise<string[]> {
    const abs = this.#abs(path)
    const r = this.#route(abs)
    const own = await this.#own(abs, () => r.fs.list(r.path, opts))
    const points = this.#pointsIn(abs)
    if (points.length === 0) return own
    const covered = this.#covered(abs)
    const extra = new Set(own.filter((e) => !this.#hidden(e, covered)))
    for (const name of points) extra.add(name)
    if (opts.recursive === true) {
      for (const name of points) {
        const below = abs === '/' ? `/${name}` : `${abs}/${name}`
        for (const e of await this.list(below, opts)) extra.add(`${name}/${e}`)
      }
    }
    return [...extra].sort()
  }

  async listDetailed(path = '.', opts: { recursive?: boolean } = {}): Promise<FileInfo[]> {
    const abs = this.#abs(path)
    const r = this.#route(abs)
    const prefix = path === '/' ? '' : path.replace(/\/$/, '')
    let infos = await this.#own(abs, () =>
      r.at !== null ? this.#mounted(prefix, r.fs, r.path, opts) : r.fs.listDetailed(path, opts),
    )
    const points = this.#pointsIn(abs)
    if (points.length === 0) return infos
    const covered = this.#covered(abs)
    infos = infos.filter((i) => !this.#hidden(i.path.slice(prefix.length + 1), covered))
    const seen = new Set(infos.map((i) => i.path))
    for (const name of points) {
      if (!seen.has(`${prefix}/${name}`)) {
        infos.push({
          name,
          path: `${prefix}/${name}`,
          size: 0,
          createdAt: EPOCH,
          modifiedAt: EPOCH,
          isDir: true,
        })
        seen.add(`${prefix}/${name}`)
      }
      if (opts.recursive === true) {
        for (const info of await this.listDetailed(`${prefix}/${name}`, opts)) {
          if (!seen.has(info.path)) {
            seen.add(info.path)
            infos.push(info)
          }
        }
      }
    }
    return infos.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  }

  /** A mount's entries under `inside` (a path in the mount), named from
   *  `spelled`, the caller's spelling of that directory. */
  async #mounted(
    spelled: string,
    fs: FileSystem,
    inside: string,
    opts: { recursive?: boolean },
  ): Promise<FileInfo[]> {
    const cut = inside === '/' ? 0 : inside.length
    const infos = await fs.listDetailed(inside, opts)
    return infos.map((info) => ({ ...info, path: `${spelled}${info.path.slice(cut)}` }))
  }

  async write(path: string, content: Uint8Array, mode?: 'w' | 'a'): Promise<void> {
    const r = this.#to(path)
    if (r.at !== null && r.fs !== this.#temporary) throw this.#readOnly(path, r.at)
    return r.fs.write(r.path, content, mode)
  }

  async mkdir(path: string, opts?: { parents?: boolean; existOk?: boolean }): Promise<void> {
    const r = this.#to(path)
    if (r.at !== null && r.fs !== this.#temporary) throw this.#readOnly(path, r.at)
    return r.fs.mkdir(r.path, opts)
  }

  async remove(path: string): Promise<void> {
    const r = this.#to(path)
    if (r.at !== null && r.fs !== this.#temporary) throw this.#readOnly(path, r.at)
    return r.fs.remove(r.path)
  }

  async rmdir(path: string): Promise<void> {
    const r = this.#to(path)
    if (r.at !== null && r.fs !== this.#temporary) throw this.#readOnly(path, r.at)
    return r.fs.rmdir(r.path)
  }

  async rename(src: string, dst: string): Promise<void> {
    const a = this.#to(src)
    const b = this.#to(dst)
    if (a.fs === this.#temporary && a.fs === b.fs) return a.fs.rename(a.path, b.path)
    if (a.at !== null) throw this.#readOnly(src, a.at)
    if (b.at !== null) throw this.#readOnly(dst, b.at)
    return this.#base.rename(a.path, b.path)
  }
}

/**
 * One call's view of the session's filesystem ({@link AttachFS}), with a
 * working directory of its own: what a `terminal` or `runCode` call runs
 * on, so a call run inside another, or beside it, can't move where the
 * other stands. Before each operation it puts the shared working
 * directory back where it stands, in the same step as the operation
 * reads it: every method below resolves its path before it first waits.
 */
export class CallFS implements FileSystem {
  readonly #top: AttachFS
  #stance: Stance

  constructor(top: AttachFS, stance: Stance) {
    this.#top = top
    this.#stance = stance
  }

  /** The shared filesystem, standing where this call does. */
  #here(): AttachFS {
    this.#top.standAt(this.#stance)
    return this.#top
  }

  getcwd(): string {
    return this.#stance.cwd
  }

  async chdir(path: string): Promise<void> {
    const abs = normalize(resolve(path, this.#stance.cwd))
    this.#stance = await this.#top.stanceAt(abs, path)
  }

  read(path: string): Promise<Uint8Array> {
    return this.#here().read(path)
  }

  /** Each path by its absolute form, since a batch reads its mounts one
   *  after another; keyed as given. */
  async readMany(paths: readonly string[]): Promise<Map<string, Uint8Array>> {
    const abs = paths.map((p) => normalize(resolve(p, this.#stance.cwd)))
    const found = await this.#top.readMany(abs)
    const out = new Map<string, Uint8Array>()
    paths.forEach((path, i) => {
      const bytes = found.get(abs[i] as string)
      if (bytes !== undefined) out.set(path, bytes)
    })
    return out
  }

  write(path: string, content: Uint8Array, mode?: 'w' | 'a'): Promise<void> {
    return this.#here().write(path, content, mode)
  }

  exists(path: string): Promise<boolean> {
    return this.#here().exists(path)
  }

  isFile(path: string): Promise<boolean> {
    return this.#here().isFile(path)
  }

  isDir(path: string): Promise<boolean> {
    return this.#here().isDir(path)
  }

  stat(path: string): Promise<FileMetadata> {
    return this.#here().stat(path)
  }

  mkdir(path: string, opts?: { parents?: boolean; existOk?: boolean }): Promise<void> {
    return this.#here().mkdir(path, opts)
  }

  remove(path: string): Promise<void> {
    return this.#here().remove(path)
  }

  rmdir(path: string): Promise<void> {
    return this.#here().rmdir(path)
  }

  rename(src: string, dst: string): Promise<void> {
    return this.#here().rename(src, dst)
  }

  list(path?: string, opts?: { recursive?: boolean }): Promise<string[]> {
    return this.#here().list(path, opts)
  }

  listDetailed(path?: string, opts?: { recursive?: boolean }): Promise<FileInfo[]> {
    return this.#here().listDetailed(path, opts)
  }
}
