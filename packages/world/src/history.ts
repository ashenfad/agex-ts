/**
 * How the world reads history: where two sessions last met, with a
 * checkout read as going back.
 */

import type { Repo, RestoreRule } from '@agex-ts/kvgit'
import { CHECKOUT_TOOL } from './agentgit'
import { CommitExpiredError } from './errors'

/** Which commits put an earlier one back whole: a ws-git checkout
 *  (`merge --abort` and `stash` included) and the host's. Taking some
 *  paths is a `checkout` too, and restores nothing. */
export const RESTORES: readonly RestoreRule[] = [
  { to: 'restoreOf', has: { tool: CHECKOUT_TOOL } },
  { to: 'target', has: { tool: 'checkout' }, lacks: ['takenFrom'] },
]

/**
 * The commit a merge of these two starts from, or null when they share
 * none: what `ws-git diff <session>` measures from too.
 *
 * A checkout is a new commit on the branch, on top of everything it went
 * back past. Here it counts as made on the commit it restored and
 * nothing else, as git's history reads after a reset. So work merged and
 * then stepped off comes with the next merge.
 */
export function mergeBase(repo: Repo<unknown>, a: string, b: string): Promise<string | null> {
  return repo.mergeBase(a, b, { restores: RESTORES })
}

/** Refuse a merge or a diff of `source` whose starting point has
 *  expired. @throws CommitExpiredError */
export async function requireBase(
  repo: Repo<unknown>,
  verb: string,
  source: string,
  base: string,
): Promise<void> {
  if (!(await repo.getCommit(base)).expired) return
  throw new CommitExpiredError(
    base,
    undefined,
    `can't ${verb} ${source}: where the two last met (${base.slice(0, 7)}) has expired.\nws-git checkout ${source} -- <paths> takes its files.`,
  )
}
