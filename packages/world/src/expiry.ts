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

/** Every commit the world's own records name. Some may be gone or
 *  expired already; kvgit passes those over. */
export async function pointedAt(
  repo: Repo<unknown>,
  kv: KVStore,
  sessions: Iterable<string>,
): Promise<Set<string>> {
  const held = new Set<string>()
  for (const session of sessions) {
    for (const commit of await gitCommits(repo, session)) held.add(commit)
    for (const commit of await delegateCommits(kv, session)) held.add(commit)
  }
  for (const [name, commit] of await repo.tags.entries()) {
    if (!name.startsWith(STORE_TAG_SCOPE)) continue
    // Showing a tag starts at the ws-git commit it was made on.
    const { head } = await stateAt(repo, commit)
    if (head !== null) held.add(head)
  }
  return held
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
    const slash = name.indexOf('/')
    if (slash < 0 || !sessions.has(name.slice(0, slash))) starts.push(commit)
  }
  const held = new Set<string>()
  for (const start of starts) {
    if (held.has(start)) continue
    try {
      for await (const { hash } of repo.log({ commit: start })) held.add(hash)
    } catch (e) {
      if (!(e instanceof UnknownCommitError)) throw e // collected since
    }
  }
  return held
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
 * What a session's ws-git state points at:
 * - its head, which `status`, `diff` and `commit` compare with, and the
 *   state that commit was composed on, so what a session did last can
 *   be shown, reverted or cherry-picked at any age;
 * - its base, where a fork's own work begins (a stash is a fork too);
 * - the commit `merge --abort` goes back to;
 * - its tags.
 */
async function gitCommits(repo: Repo<unknown>, session: string): Promise<string[]> {
  let state: GitState
  try {
    state = await stateAt(repo, await repo.branches.get(session))
  } catch (e) {
    if (e instanceof UnknownBranchError) return []
    throw e
  }
  const out = [state.head, state.base, state.preMerge, ...Object.values(state.tags)]
  if (state.head !== null) {
    let entry: Commit | null = null
    try {
      entry = await repo.getCommit(state.head)
    } catch (e) {
      if (!(e instanceof UnknownCommitError)) throw e
    }
    if (entry !== null) out.push(await changeBase(repo, entry))
  }
  return out.filter((commit): commit is string => commit !== null)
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
