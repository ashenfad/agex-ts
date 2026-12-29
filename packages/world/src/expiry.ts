/**
 * Which old commits an expiry has to leave whole.
 *
 * `store.expire` removes what old commits held. kvgit spares what its
 * own branches and tags stand on: every head, every tag, and the commit
 * any two of them would merge from. It takes each commit it is asked to
 * keep for one more head, so it also spares where two of those would
 * merge: two sessions' ws-git heads can meet at an older commit than
 * their branches do, once one checks out an earlier merge.
 *
 * The world also points at commits from places kvgit doesn't read: a
 * session's ws-git state and the records of its delegates. nontainer
 * follows the same list, and its ws-git corpus holds both to it.
 *
 * The rest of the repository is another layer's. `@agex-ts/kvsql` keeps
 * a database's log there, and rebuilds the database from every commit
 * of it. What isn't a session's keeps its whole history.
 */

import {
  type Commit,
  type KVStore,
  MissingContentError,
  type Repo,
  UnknownBranchError,
  UnknownCommitError,
} from '@agex-ts/kvgit'
import { BLOB_KEY, type GitState, changeBase, parseBlob } from './agentgit'
import { KvCallStore, latestRun } from './calltable'
import { STORE_TAG_SCOPE, isSessionName } from './names'

/** How many commits are read before other work gets a turn: a store
 *  that answers at once would otherwise hold up its process. */
const BATCH = 32

const breathe = () => new Promise<void>((done) => setTimeout(done, 0))

/** Every commit in the histories of `starts`, each read once however
 *  many of them share it. One collected since is passed over. */
async function histories(
  repo: Repo<unknown>,
  starts: Iterable<string>,
): Promise<Map<string, Commit>> {
  const out = new Map<string, Commit>()
  const seen = new Set(starts)
  const next = [...seen]
  for (let hash = next.pop(); hash !== undefined; hash = next.pop()) {
    let commit: Commit
    try {
      commit = await repo.getCommit(hash)
    } catch (e) {
      if (e instanceof UnknownCommitError) continue
      throw e
    }
    out.set(hash, commit)
    for (const parent of commit.parents) {
      if (seen.has(parent)) continue
      seen.add(parent)
      next.push(parent)
    }
    if (out.size % BATCH === 0) await breathe()
  }
  return out
}

/**
 * Every commit the world's own records name. Some may be gone or
 * expired already; kvgit passes those over.
 *
 * `cutoff` is when the oldest state to stay was replaced, in seconds,
 * and `kept` the states the host asked to keep.
 */
export async function pointedAt(
  repo: Repo<unknown>,
  kv: KVStore,
  sessions: Iterable<string>,
  cutoff: number,
  kept: Iterable<string>,
): Promise<Set<string>> {
  const held = new Set<string>()
  const heads: string[] = []
  for (const session of sessions) {
    try {
      heads.push(await repo.branches.get(session))
    } catch (e) {
      if (!(e instanceof UnknownBranchError)) throw e // deleted since it was listed
    }
    for (const commit of await delegateCommits(kv, session)) held.add(commit)
  }
  for (const commit of await lastChanges(repo, heads)) held.add(commit)
  // A checkout of a recent, tagged or kept state brings its ws-git
  // state back too, and that can name a much older commit. What only
  // survives as a commit named here isn't followed in turn: each ws-git
  // commit names the one before it, so nothing would ever expire.
  const states = await statesSince(repo, heads, cutoff)
  for (const commit of [...kept, ...(await repo.tags.entries()).values()]) states.add(commit)
  const list = [...states]
  for (let i = 0; i < list.length; i += BATCH) {
    const read = await Promise.all(list.slice(i, i + BATCH).map((commit) => stateAt(repo, commit)))
    for (const state of read) for (const commit of named(state)) held.add(commit)
    await breathe()
  }
  return held
}

/** The states these branches were in at `cutoff` or since: every commit
 *  replaced no earlier, and the heads. */
async function statesSince(
  repo: Repo<unknown>,
  heads: readonly string[],
  cutoff: number,
): Promise<Set<string>> {
  const tips = new Set(heads)
  const commits = await histories(repo, tips)
  const replaced = new Map<string, number>()
  for (const { parents, time } of commits.values()) {
    for (const parent of parents) {
      const at = time ?? Number.POSITIVE_INFINITY
      replaced.set(parent, Math.max(replaced.get(parent) ?? 0, at))
    }
  }
  const out = new Set<string>()
  for (const [hash, { expired }] of commits) {
    if (!expired && (tips.has(hash) || (replaced.get(hash) ?? cutoff) >= cutoff)) out.add(hash)
  }
  return out
}

/** Every commit in the history of what isn't a session's: other layers'
 *  branches, and tags that are neither the store's nor a session's. */
export async function othersHistory(
  repo: Repo<unknown>,
  sessions: ReadonlySet<string>,
): Promise<Set<string>> {
  const starts: string[] = []
  for (const branch of await repo.branches.list()) {
    if (isSessionName(branch)) continue
    try {
      starts.push(await repo.branches.get(branch))
    } catch (e) {
      if (!(e instanceof UnknownBranchError)) throw e // deleted since it was listed
    }
  }
  for (const [name, commit] of await repo.tags.entries()) {
    if (name.startsWith(STORE_TAG_SCOPE)) continue
    if (!(await isSessionTag(repo, sessions, name, commit))) starts.push(commit)
  }
  return new Set((await histories(repo, starts)).keys())
}

/** Whether a tag is a session's: named for one, and on its history. The
 *  name alone doesn't say, since a session can be called `kvsql` too. */
async function isSessionTag(
  repo: Repo<unknown>,
  sessions: ReadonlySet<string>,
  name: string,
  commit: string,
): Promise<boolean> {
  const session = name.slice(0, Math.max(0, name.indexOf('/')))
  if (!sessions.has(session)) return false
  try {
    return (await repo.mergeBase(commit, await repo.branches.get(session))) === commit
  } catch (e) {
    if (e instanceof UnknownBranchError || e instanceof UnknownCommitError) return false
    throw e
  }
}

async function stateAt(repo: Repo<unknown>, commit: string): Promise<GitState> {
  try {
    return parseBlob(await (await repo.snapshot({ commit })).get(BLOB_KEY))
  } catch (e) {
    if (e instanceof UnknownCommitError || e instanceof MissingContentError) return parseBlob(null)
    throw e
  }
}

/**
 * What a ws-git state points at:
 * - its head, which `status`, `diff` and `commit` compare with;
 * - its base, where a fork's own work begins (a stash is a fork too);
 * - the commit `merge --abort` goes back to;
 * - its tags.
 */
function named(state: GitState): string[] {
  const all = [state.head, state.base, state.preMerge, ...Object.values(state.tags)]
  return all.filter((commit): commit is string => commit !== null)
}

/** What each session's last ws-git commit was composed on, so what it
 *  did last can be shown, reverted or cherry-picked at any age. */
async function lastChanges(repo: Repo<unknown>, heads: readonly string[]): Promise<string[]> {
  const out: string[] = []
  for (const at of heads) {
    const { head } = await stateAt(repo, at)
    if (head === null) continue
    let entry: Commit
    try {
      entry = await repo.getCommit(head)
    } catch (e) {
      if (e instanceof UnknownCommitError) continue
      throw e
    }
    const base = await changeBase(repo, entry)
    if (base !== null) out.push(base)
  }
  return out
}

/** Where a session's delegates were forked, and the state each one's
 *  latest answer came from, for those whose branch is still kept. */
async function delegateCommits(kv: KVStore, session: string): Promise<string[]> {
  const rows = await new KvCallStore(kv, session).rows()
  const out: string[] = []
  for (const child of rows.children.values()) {
    if (child.expired) continue
    if (child.base !== null) out.push(child.base)
    if (child.origin !== null) out.push(child.origin[1])
    const ref = latestRun(rows, child.name)?.ref ?? null
    if (ref !== null) out.push(ref.slice(ref.lastIndexOf('@') + 1))
  }
  return out
}
