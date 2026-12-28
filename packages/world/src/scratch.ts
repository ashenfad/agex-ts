/**
 * Scratch paths: files a session keeps while it is open, and never
 * saves.
 *
 * What a tool writes on the way to something else (a bundle it rebuilds
 * to look at, a download it unpacks) is worth nothing later, but each
 * version of it would stay in the session's history. A host names such
 * folders with `scratch` on the workspace (`['tmp/']`), and what is
 * written in them is held in memory: in no commit, so in no fork, merge
 * or checkout either, and gone when the workspace closes.
 *
 * The patterns are `ignore`'s, matched against the whole path rather
 * than the one below the workspace's root, so `tmp/` is `/tmp` too. The
 * folder itself is a directory like any other, and is saved; what is in
 * it isn't. Nothing brought in from another state takes it away while it
 * holds some. `/tmp` alone needs no making: where it is scratch it is
 * always there, as on any machine, and in no commit for that.
 *
 * It works below the filesystem, on keys, so everything above it (the
 * shell, code, the file tools) sees one tree.
 */

import { FsError } from '@agex-ts/termish'
import type { KeyReader, KeyWriter } from './fs'
import type { Patterns } from './ignore'
import { FILE_PREFIX, type FileRecord, META_PREFIX, metaKey } from './layout'

/** The bytes a session's scratch files may take together. */
export const SCRATCH_LIMIT = 256 * 1024 * 1024

/** Whether `path`, absolute, is a scratch file or folder. */
export function isScratch(path: string, patterns: Patterns): boolean {
  return !patterns.empty && patterns.match(path.replace(/^\/+/, ''))
}

const TMP = metaKey('/tmp')
const EPOCH = new Date(0).toISOString()
const TMP_DIR: FileRecord = { size: 0, createdAt: EPOCH, modifiedAt: EPOCH, isDir: true }

/** Why a scratch path is never work, as `whyIgnored` says it. */
export const WHY_SCRATCH = 'it is in a scratch folder, whose files are not saved'

const sizeOf = (value: unknown): number => (value instanceof Uint8Array ? value.byteLength : 0)

/** The scratch files of a session, and of the calls it runs on sessions
 *  of their own. */
export class ScratchFiles {
  readonly values = new Map<string, unknown>()
  #bytes = 0

  constructor(readonly limit = SCRATCH_LIMIT) {}

  /** The same files, apart from these. */
  copy(): ScratchFiles {
    const out = new ScratchFiles(this.limit)
    for (const [key, value] of this.values) out.set(key, value)
    return out
  }

  /** What they would take with `keys` out. */
  without(keys: Iterable<string>): number {
    let bytes = this.#bytes
    for (const key of new Set(keys)) bytes -= sizeOf(this.values.get(key))
    return bytes
  }

  set(key: string, value: unknown): void {
    this.#bytes += sizeOf(value) - sizeOf(this.values.get(key))
    this.values.set(key, value)
  }

  /** The files and folders held. */
  *paths(): Iterable<string> {
    for (const key of this.values.keys()) {
      if (key.startsWith(META_PREFIX)) yield key.slice(META_PREFIX.length)
    }
  }

  /** Whether there are any under directory `path`. */
  under(path: string): boolean {
    for (const held of this.paths()) if (held.startsWith(`${path}/`)) return true
    return false
  }

  /** Let go of those under `path`, which is a directory no more. */
  dropUnder(path: string): void {
    for (const prefix of [`${FILE_PREFIX}${path}/`, `${META_PREFIX}${path}/`]) {
      for (const key of [...this.values.keys()]) if (key.startsWith(prefix)) this.delete(key)
    }
  }

  delete(key: string): boolean {
    this.#bytes -= sizeOf(this.values.get(key))
    return this.values.delete(key)
  }
}

/**
 * A worktree's keys, with the scratch files' kept apart. A scratch file
 * the worktree has already (saved before its folder was scratch) reads
 * from there until it is next written, which takes it out: were it left,
 * its old content would be back when the session next opens.
 */
export class ScratchView implements KeyWriter {
  readonly #base: KeyWriter
  readonly #patterns: Patterns
  readonly #files: () => ScratchFiles
  /** Whether `/tmp` is a scratch folder, so there without being made. */
  readonly #tmp: boolean

  constructor(base: KeyWriter, patterns: Patterns, files: () => ScratchFiles) {
    this.#base = base
    this.#patterns = patterns
    this.#files = files
    this.#tmp = isScratch('/tmp/x', patterns)
  }

  /** The path of a scratch file's key, or null for any other key. */
  #scratch(key: string): string | null {
    const prefix = [FILE_PREFIX, META_PREFIX].find((p) => key.startsWith(p))
    if (prefix === undefined) return null
    const path = key.slice(prefix.length)
    return isScratch(path, this.#patterns) ? path : null
  }

  async get(key: string): Promise<unknown> {
    const { values } = this.#files()
    const value = values.has(key) ? values.get(key) : await this.#base.get(key)
    return value === undefined && this.#tmp && key === TMP ? TMP_DIR : value
  }

  async getMany(keys: Iterable<string>): Promise<Map<string, unknown>> {
    const { values } = this.#files()
    const own = new Map<string, unknown>()
    const rest: string[] = []
    for (const key of keys) {
      if (values.has(key)) own.set(key, values.get(key))
      else rest.push(key)
    }
    const found = new Map([...(await (this.#base as KeyReader).getMany(rest)), ...own])
    if (this.#tmp && rest.includes(TMP) && !found.has(TMP)) found.set(TMP, TMP_DIR)
    return found
  }

  async keys(): Promise<string[]> {
    const tmp = this.#tmp ? [TMP] : []
    return [...new Set([...(await this.#base.keys()), ...this.#files().values.keys(), ...tmp])]
  }

  /** Asked before a change rather than found out in the middle of one:
   *  a move that was refused once its source was gone would lose it. */
  fits(removed: readonly string[], written: readonly (readonly [string, unknown])[]): void {
    const files = this.#files()
    let bytes = files.without([...removed, ...written.map(([key]) => key)])
    for (const [key, value] of written) {
      const path = this.#scratch(key)
      if (path === null || sizeOf(value) === 0) continue
      bytes += sizeOf(value)
      if (bytes <= files.limit) continue
      throw new FsError(
        'EINVAL',
        path,
        `'${path}' doesn't fit: scratch files take ${Math.floor(files.limit / 1024 / 1024)} MB at most together, so remove some first`,
      )
    }
  }

  set(key: string, value: unknown): void | Promise<void> {
    if (this.#scratch(key) === null) return this.#base.set(key, value)
    this.#files().set(key, value)
    return this.#base.delete(key).then(() => {})
  }

  async delete(key: string): Promise<boolean> {
    const own = this.#files().delete(key)
    return (await this.#base.delete(key)) || own
  }
}
