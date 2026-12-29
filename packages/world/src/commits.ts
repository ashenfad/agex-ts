/**
 * Reading a commit's contents where they may have expired
 * (`store.expire`), which the world says in its own words.
 */

import { type DiffResult, ExpiredCommitError, type Repo, type Snapshot } from '@agex-ts/kvgit'
import { CommitExpiredError } from './errors'

/** What `read` gives, a commit found expired refused by its name. */
export async function unexpired<T>(read: Promise<T>): Promise<T> {
  try {
    return await read
  } catch (e) {
    if (e instanceof ExpiredCommitError) throw new CommitExpiredError(e.commit)
    throw e
  }
}

/** `repo.snapshot` of one commit. @throws CommitExpiredError */
export function openCommit(repo: Repo<unknown>, commit: string): Promise<Snapshot<unknown>> {
  return unexpired(repo.snapshot({ commit }))
}

/** `repo.diff` of two commits. @throws CommitExpiredError */
export function diffCommits(repo: Repo<unknown>, a: string, b: string): Promise<DiffResult> {
  return unexpired(repo.diff(a, b))
}
