/**
 * What `ws.land` applies: the change between two exact states, read as
 * the session's state alone, resolved against the session's head.
 *
 * A land moves a session's STATE: its files (content and metadata,
 * directories among them) and its cache. Everything else a change
 * holds is the other session's bookkeeping (the agent's git, a
 * narrowed view, the conversation, compaction's record, planes) and
 * stays out, whatever it holds. The keys are an allowlist, so a kind of
 * record added later stays put until it is named here.
 *
 * The resolve is a three-way with no text merge: a file or cache key
 * both the change and the head changed, to different values, is a
 * conflict, and the whole land is refused. File and directory records
 * merge field by field, so two writers into one directory don't collide
 * on its record. A land that would leave a path without its directory
 * (a file landed into a directory the session removed, a directory
 * removed that the session has since put something in) is refused the
 * same way, naming the directory.
 */

import type { Repo } from '@agex-ts/kvgit'
import { diffCommits } from './commits'
import { LandConflictError } from './errors'
import {
  CACHE_PREFIX,
  FILE_PREFIX,
  type FileRecord,
  META_PREFIX,
  fileKey,
  isFileRecord,
  mergeFileRecords,
  metaKey,
} from './layout'
import { dirname } from './path'

/** A key a land removes. */
export const GONE: unique symbol = Symbol('gone')

/** What a land writes: each key's new value, or {@link GONE}. */
export type LandPlan = Map<string, unknown>

/** Whether a land moves `key`: a file's content or metadata, or a
 *  cache entry. */
export function landsKey(key: string): boolean {
  return key.startsWith(FILE_PREFIX) || key.startsWith(META_PREFIX) || key.startsWith(CACHE_PREFIX)
}

/** A key as a conflict names it: a file or directory by its path, a
 *  cache entry as `cache:<key>`. */
export function shownKey(key: string): string {
  if (key.startsWith(CACHE_PREFIX)) return `cache:${key.slice(CACHE_PREFIX.length)}`
  if (key.startsWith(FILE_PREFIX)) return key.slice(FILE_PREFIX.length)
  if (key.startsWith(META_PREFIX)) return key.slice(META_PREFIX.length)
  return key
}

/** What a land reads the head through: a worktree, with nothing pending. */
interface HeadReader {
  getMany(keys: Iterable<string>): Promise<Map<string, unknown>>
  keys(): Promise<string[]>
}

/**
 * The writes that bring the change from `base` to `theirs` onto the
 * state `ours` reads; empty when the head already holds all of it. A
 * change `left` names, by its path and the value there after it
 * (undefined: removed), is left out.
 *
 * @throws LandConflictError naming what both sides changed differently.
 */
export async function planLand(
  repo: Repo<unknown>,
  base: string,
  theirs: string,
  ours: HeadReader,
  session: string,
  left: (path: string, value: unknown) => boolean = () => false,
): Promise<LandPlan> {
  const diff = await diffCommits(repo, base, theirs)
  const keys = [...diff.added, ...diff.removed, ...diff.modified].filter(landsKey).sort()
  const plan: LandPlan = new Map()
  if (keys.length === 0) return plan
  const [atBase, atTheirs, atOurs] = await Promise.all([
    repo.snapshot({ commit: base }).then((s) => s.getMany(keys)),
    repo.snapshot({ commit: theirs }).then((s) => s.getMany(keys)),
    ours.getMany(keys),
  ])
  const conflicts = new Set<string>()
  for (const key of keys) {
    const b = atBase.get(key)
    const t = atTheirs.get(key)
    const o = atOurs.get(key)
    if (same(o, t)) continue
    const path = pathOf(key)
    if (path !== null && left(path, t)) continue
    if (same(o, b)) {
      plan.set(key, t === undefined ? GONE : t)
      continue
    }
    if (key.startsWith(META_PREFIX)) {
      // two writers into one directory, or of one file alike: merge
      // field by field; a removal on either side is a conflict
      try {
        const merged = mergeFileRecords(b, o, t)
        if (!same(merged, o)) plan.set(key, merged)
        continue
      } catch {
        // falls through to the conflict
      }
    }
    conflicts.add(shownKey(key))
  }
  await sizeToContent(plan, ours)
  for (const dir of await treeBreaks(plan, ours)) conflicts.add(dir)
  if (conflicts.size > 0) {
    const shown = [...conflicts].sort()
    throw new LandConflictError(
      session,
      shown,
      `can't land ${theirs.slice(0, 7)} on session '${session}': this session changed the same things differently since ${base.slice(0, 7)} (${shown.join(', ')}). Nothing was written.`,
    )
  }
  return plan
}

/**
 * Make each file the plan touches record the size of the content it
 * leaves. Metadata both sides changed merges apart from the content: a
 * side that only touched a file can win the record while the other
 * side's content stands.
 */
async function sizeToContent(plan: LandPlan, ours: HeadReader): Promise<void> {
  const paths = new Set<string>()
  for (const key of plan.keys()) {
    const path = pathOf(key)
    if (path !== null) paths.add(path)
  }
  const unplanned = [...paths]
    .flatMap((path) => [metaKey(path), fileKey(path)])
    .filter((key) => !plan.has(key))
  const held = await ours.getMany(unplanned)
  const after = (key: string): unknown => (plan.has(key) ? plan.get(key) : held.get(key))
  for (const path of paths) {
    const record = after(metaKey(path))
    const content = after(fileKey(path))
    if (!isFileRecord(record) || record.isDir || !ArrayBuffer.isView(content)) continue
    if (record.size === content.byteLength) continue
    const sized: FileRecord = { ...record, size: content.byteLength }
    plan.set(metaKey(path), sized)
  }
}

/**
 * The directories a plan would break, by path: the parent of a path it
 * writes that wouldn't be a directory once it lands (the session
 * removed it, or made it a file), and a directory it removes or makes a
 * file that the session still keeps something under.
 */
async function treeBreaks(plan: LandPlan, ours: HeadReader): Promise<Set<string>> {
  const broken = new Set<string>()
  const parents = new Set<string>()
  for (const [key, value] of plan) {
    const path = pathOf(key)
    if (path === null || value === GONE) continue
    const parent = dirname(path)
    if (parent !== '/') parents.add(parent)
  }
  const metas = [...plan.keys()].filter((key) => key.startsWith(META_PREFIX))
  const held = await ours.getMany(new Set([...[...parents].map(metaKey), ...metas]))
  const after = (key: string): unknown => (plan.has(key) ? plan.get(key) : held.get(key))
  const isDir = (value: unknown): boolean => isFileRecord(value) && value.isDir
  for (const parent of parents) if (!isDir(after(metaKey(parent)))) broken.add(parent)
  const undone = metas.filter((key) => isDir(held.get(key)) && !isDir(plan.get(key)))
  if (undone.length > 0) {
    const keys = await ours.keys()
    for (const key of undone) {
      const dir = key.slice(META_PREFIX.length)
      const under = [`${FILE_PREFIX}${dir}/`, `${META_PREFIX}${dir}/`]
      const kept = keys.some(
        (k) => under.some((prefix) => k.startsWith(prefix)) && plan.get(k) !== GONE,
      )
      if (kept) broken.add(dir)
    }
  }
  return broken
}

/** The path a file's content or metadata key is for; null for any
 *  other key. */
export function pathOf(key: string): string | null {
  if (key.startsWith(FILE_PREFIX)) return key.slice(FILE_PREFIX.length)
  if (key.startsWith(META_PREFIX)) return key.slice(META_PREFIX.length)
  return null
}

/**
 * Whether two stored values are equal, by content: every kind a stored
 * value can hold (data, bytes and typed arrays, `Map`, `Set`, `Date`,
 * `RegExp`, bigints), each only equal to its own kind.
 */
export function same(a: unknown, b: unknown): boolean {
  if (a === b || Object.is(a, b)) return true
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false
  if (ArrayBuffer.isView(a) || ArrayBuffer.isView(b)) {
    if (!ArrayBuffer.isView(a) || !ArrayBuffer.isView(b)) return false
    if (a.constructor !== b.constructor || a.byteLength !== b.byteLength) return false
    const x = new Uint8Array(a.buffer, a.byteOffset, a.byteLength)
    const y = new Uint8Array(b.buffer, b.byteOffset, b.byteLength)
    return x.every((byte, i) => byte === y[i])
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    return (
      Array.isArray(a) &&
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((x, i) => same(x, b[i]))
    )
  }
  if (a instanceof Map || b instanceof Map) {
    if (!(a instanceof Map && b instanceof Map) || a.size !== b.size) return false
    const left: unknown[] = []
    for (const [k, v] of a) {
      if (!b.has(k)) left.push(k)
      else if (!same(v, b.get(k))) return false
    }
    // a key that is itself a value (an object, a date) matches by content
    const right = [...b.keys()].filter((k) => !a.has(k))
    return pairUp(left, right, (x, y) => same(x, y) && same(a.get(x), b.get(y)))
  }
  if (a instanceof Set || b instanceof Set) {
    if (!(a instanceof Set && b instanceof Set) || a.size !== b.size) return false
    const left = [...a].filter((x) => !b.has(x))
    const right = [...b].filter((y) => !a.has(y))
    return pairUp(left, right, same)
  }
  if (a instanceof Date || b instanceof Date) {
    return a instanceof Date && b instanceof Date && Object.is(a.getTime(), b.getTime())
  }
  if (a instanceof RegExp || b instanceof RegExp) {
    return (
      a instanceof RegExp && b instanceof RegExp && a.source === b.source && a.flags === b.flags
    )
  }
  const ka = Object.keys(a)
  const kb = Object.keys(b)
  if (ka.length !== kb.length) return false
  const rb = b as Record<string, unknown>
  const ra = a as Record<string, unknown>
  return ka.every((k) => Object.hasOwn(rb, k) && same(ra[k], rb[k]))
}

/** Whether each of `left` pairs with its own one of `right`, by `match`
 *  (an equivalence, so taking the first free match never strands one). */
function pairUp(
  left: readonly unknown[],
  right: readonly unknown[],
  match: (x: unknown, y: unknown) => boolean,
): boolean {
  if (left.length !== right.length) return false
  const taken = right.map(() => false)
  for (const x of left) {
    const i = right.findIndex((y, j) => !taken[j] && match(x, y))
    if (i < 0) return false
    taken[i] = true
  }
  return true
}
