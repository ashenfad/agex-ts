/**
 * Tool calls run on a scratch session at the session's head, and landed
 * when they end.
 *
 * A call that runs in place holds the workspace's queue for as long as
 * it runs, so nothing else changes the session meanwhile: a turn's end
 * storing the conversation, a delegate's change landing, a host's write.
 * A forked call holds the queue only to start and to land.
 *
 * {@link runForked} runs one call in a scratch session at the session's
 * head (`store.scratch`: the commit's state as it is, files, cache, the
 * agent's git and a narrowed view alike). When the call ends, its change
 * lands on the session as one commit under the call's own tool
 * (`ws.land`), so the log, the agent's `ws-git status` and the call's
 * result read as they would had it run in place. The scratch session is
 * then closed and deleted, its kernel kept for the next call.
 *
 * A change that no longer applies, because the session changed the same
 * file or cache key since the call started, does not land: the scratch
 * session keeps it, and the {@link Landing} says so. Nothing on the
 * session changes.
 *
 * **What runs in place instead** ({@link unforkable} says why):
 *
 * - a frozen workspace, which lands nothing;
 * - a workspace whose calls don't commit (autocommit off): a call's
 *   change is a commit to land, and a session holding pending work
 *   refuses one;
 * - a workspace with trees attached (`ws.files.attach`): an attachment
 *   belongs to the open workspace, not to its commit, so a scratch
 *   session would not see it;
 * - a terminal command that names `ws-git` ({@link namesWsGit}). The
 *   agent's git keeps its index and history in the session's own
 *   bookkeeping, which a land leaves where it is, so a ws-git verb runs
 *   on the session itself. A `ws-git` reached some other way inside a
 *   forked call refuses, and says to run it as a command of its own.
 */

import type { LiveCall, Verdict } from './calltable'
import { CallLostError, LandConflictError, WorldError } from './errors'
import type { LandOptions, Workspace } from './workspace'

/**
 * Where a forked call's change went.
 *
 * `commit` is the commit it landed as on the session; null when the call
 * changed nothing, or its change did not land. `held` names the scratch
 * session keeping a change that did not land, and `reason` says why:
 * `conflicts`, the paths and cache keys the session changed differently
 * since the call started, or what refused the land. `killed`: the call
 * was stopped, and its change dropped with its scratch session.
 */
export interface Landing {
  readonly commit: string | null
  readonly held: string | null
  readonly reason: string | null
  readonly conflicts: readonly string[]
  readonly killed: boolean
}

const NOTHING: Landing = { commit: null, held: null, reason: null, conflicts: [], killed: false }

/** Whether the change is on the session, or there was none. */
export function landed(landing: Landing): boolean {
  return landing.held === null && !landing.killed
}

const WS_GIT = /(?<![\w-])ws-git(?![\w-])/

/** Whether a terminal command names the `ws-git` verb. */
export function namesWsGit(command: string): boolean {
  return WS_GIT.test(command)
}

/** Why calls on `ws` can't run on a scratch session, or null when they
 *  can. */
export function unforkable(ws: Workspace): string | null {
  if (ws.frozen) return 'the workspace is a frozen view of a commit'
  if (ws.closed) return 'the workspace is closed'
  if (!ws.autocommit) return "the workspace's calls don't commit (autocommit is off)"
  if (Object.keys(ws.files.attachments()).length > 0) {
    return 'the workspace has attached trees, which a scratch session lacks'
  }
  return null
}

/** A name for a scratch session running a call for `ws`. */
export function scratchName(ws: Workspace): string {
  const bytes = crypto.getRandomValues(new Uint8Array(3))
  return `${ws.session}.call-${[...bytes].map((b) => b.toString(16).padStart(2, '0')).join('')}`
}

/**
 * Run `call` on a scratch session at `ws`'s head, land its change on
 * `ws` under `{tool}`, and return what `call` returned with where the
 * change went.
 *
 * `call` gets the scratch session's workspace and does its work there;
 * interrupting `ws` doesn't reach it. `ws.close()` waits for the call to
 * land. If `call` throws, or deciding what becomes of its change does,
 * nothing lands, the scratch session is deleted, and the error is thrown
 * on.
 *
 * `live` is the call's row (`CallTable.start`, with `fork` its scratch
 * session's name): the scratch session takes that name when it is free
 * (the row is told of another), a kill interrupts the scratch session,
 * and the change lands only if the table says so (a killed call's is
 * dropped, a call found lost keeps its scratch session). The caller
 * still records how the call ended.
 *
 * @throws WorldError for a workspace {@link unforkable} names a reason
 *   for.
 */
export async function runForked<T>(
  ws: Workspace,
  tool: string,
  call: (scratch: Workspace) => Promise<T>,
  opts: { readonly live?: LiveCall | null } = {},
): Promise<[T, Landing]> {
  const why = unforkable(ws)
  if (why !== null) throw new WorldError(`can't run a call on a fork: ${why}`)
  const live = opts.live ?? null
  const release = ws._holdClose()
  try {
    const base = await ws._forkPoint(tool)
    const scratch = await ws._openScratch(live?.fork ?? scratchName(ws), base, () =>
      scratchName(ws),
    )
    let result: T
    let landing: Landing
    try {
      if (live !== null) {
        if (scratch.session !== live.fork) await live._moved(scratch.session)
        live._bind(() => scratch.interrupt())
      }
      result = await call(scratch)
      landing = await conclude(ws, scratch, base, tool, live)
    } catch (e) {
      await ws._settleScratch(scratch, { keep: false })
      throw e
    }
    await ws._settleScratch(scratch, { keep: landing.held !== null })
    return [result, landing]
  } finally {
    release()
  }
}

/** What {@link landCall} lands, and for which call. */
export interface LandCallOptions {
  /** The call's row (`CallTable.start`): its table decides whether the
   *  change lands. */
  readonly live: LiveCall
  /** Recorded on the commit with `tool`, readable through `ws.log`:
   *  what a retry after a crash finds the result by. */
  readonly info?: NonNullable<LandOptions['info']>
  /** Land only onto this commit, even when the change would apply to
   *  the head as it is. */
  readonly expectHead?: string
}

/**
 * Publish a change made elsewhere as call `live`'s result: land the
 * change from `base` to `theirs` on `ws` under `{tool, ...info}`, once
 * the call's table says it may.
 *
 * For work that already sits at a ref, such as a worker's validated
 * result, which {@link runForked} would copy through a scratch session.
 * The claim is the one `runForked` makes: a kill before it wins, and
 * nothing is written (`landing.killed`); a kill after it is too late.
 * Then `ws.land` writes the change as one commit with `info` on it, so
 * a retry after a crash finds the result in `ws.log` by what `info`
 * names it.
 *
 * What can be checked without writing is checked before the claim, so
 * a claim isn't spent on a land bound to fail: `info` names neither
 * `tool` nor `landed`, nothing is pending, both states resolve, and the
 * branch's head is `expectHead`. Another writer can still move the head
 * between that check and the commit, which then throws `HeadMovedError`
 * (or, without `expectHead`, may find a `LandConflictError`) after the
 * claim, with nothing written: the caller finishes the call `failed`.
 *
 * @throws CallLostError for a call whose row was found lost before the
 *   claim (its lease lapsed), with nothing written.
 * @throws HeadMovedError, LandConflictError, WorldError, as `ws.land`.
 */
export async function landCall(
  ws: Workspace,
  tool: string,
  base: string,
  theirs: string,
  opts: LandCallOptions,
): Promise<Landing> {
  const given = { ...(opts.info ?? {}) }
  for (const key of ['tool', 'landed']) {
    if (Object.hasOwn(given, key)) {
      throw new WorldError(`info key '${key}' is landCall's own: name yours something else`)
    }
  }
  const { live } = opts
  const seen: { verdict: Verdict | null } = { verdict: null }
  const release = ws._holdClose()
  try {
    const commit = await ws._landClaimed(
      base,
      theirs,
      {
        info: { tool, ...given },
        ...(opts.expectHead !== undefined && { expectHead: opts.expectHead }),
      },
      async () => {
        seen.verdict = await live._decide()
        if (seen.verdict === 'hold') {
          throw new CallLostError(
            `call ${live.id} was found lost before it claimed its landing (its lease lapsed): nothing was landed`,
          )
        }
        return seen.verdict === 'land'
      },
    )
    if (seen.verdict === 'drop') return { ...NOTHING, killed: true }
    return { ...NOTHING, commit }
  } finally {
    release()
  }
}

/** What becomes of a finished call's change: landed on `ws` when its
 *  row says it lands. */
async function conclude(
  ws: Workspace,
  scratch: Workspace,
  base: string,
  tool: string,
  live: LiveCall | null,
): Promise<Landing> {
  const verdict = live === null ? 'land' : await live._decide()
  if (verdict === 'drop') return { ...NOTHING, killed: true }
  // writes the call left pending are part of its change
  if (scratch.uncommitted) await scratch.commit({ tool })
  const head = scratch.head
  if (head === base) return NOTHING
  const name = scratch.session
  if (verdict === 'hold') {
    return {
      ...NOTHING,
      held: name,
      reason:
        'the call outlived its hold on the session: its call table marked it lost before it ended',
    }
  }
  try {
    const commit = await ws._landCall(`${name}@${base}`, `${name}@${head}`, tool)
    return { ...NOTHING, commit }
  } catch (e) {
    if (e instanceof LandConflictError) {
      return { ...NOTHING, held: name, reason: e.message, conflicts: e.conflicts }
    }
    if (e instanceof WorldError) return { ...NOTHING, held: name, reason: e.message }
    throw e
  }
}
