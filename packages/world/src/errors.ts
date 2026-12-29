/** The base of every error the world raises itself. Storage errors
 *  (kvgit's `KvgitError`s) and filesystem errors (termish's `FsError`)
 *  pass through as they are. */
export class WorldError extends Error {
  override readonly name: string = 'WorldError'
}

/** A session, tag or ref name the world doesn't accept. */
export class InvalidNameError extends WorldError {
  override readonly name: string = 'InvalidNameError'
}

/** No session by that name. */
export class UnknownSessionError extends WorldError {
  override readonly name: string = 'UnknownSessionError'
  constructor(readonly session: string) {
    super(`no session named '${session}'`)
  }
}

/** A session by that name already exists. */
export class SessionExistsError extends WorldError {
  override readonly name: string = 'SessionExistsError'
  constructor(readonly session: string) {
    super(`a session named '${session}' already exists`)
  }
}

/** A ref that names no commit of this session, or names several. */
export class UnknownRefError extends WorldError {
  override readonly name: string = 'UnknownRefError'
  constructor(
    readonly ref: string,
    reason = 'names no commit of this session',
    /** The whole message, where `reason` doesn't say it. */
    message?: string,
  ) {
    super(message ?? `'${ref}' ${reason}`)
  }
}

/** A ref to a commit whose contents have expired (`store.expire`): the
 *  history still lists it, and what it held is gone. */
export class CommitExpiredError extends UnknownRefError {
  override readonly name: string = 'CommitExpiredError'
  /** With `before`, for what `commit` changed when that one, which it
   *  followed, has expired. `message` is the whole message. */
  constructor(
    readonly commit: string,
    before?: string,
    message?: string,
  ) {
    super(
      commit,
      '',
      message ??
        (before === undefined
          ? `commit ${commit.slice(0, 7)} has expired: only its log entry is left`
          : `what ${commit.slice(0, 7)} changed can't be read any more: the commit before it, ${before.slice(0, 7)}, has expired`),
    )
  }
}

/** A change asked of a workspace that can't take one: a frozen view of
 *  a commit, or a closed workspace. */
export class ReadOnlyError extends WorldError {
  override readonly name: string = 'ReadOnlyError'
}

/** A commit lost a race to another writer of the same session, and the
 *  two changed something in ways no merge rule settles. The changes
 *  are still pending; `discard()` drops them, or `refresh()` drops
 *  them and moves to the session's latest commit. */
export class CommitConflictError extends WorldError {
  override readonly name: string = 'CommitConflictError'
  constructor(
    readonly session: string,
    readonly keys: ReadonlySet<string>,
    options?: ErrorOptions,
  ) {
    super(
      `commit failed: a concurrent commit to session '${session}' conflicts on ${[...keys].sort().join(', ')}`,
      options,
    )
  }
}

/** A land refused because the session's head is not the commit it was
 *  told to expect (`expectHead`): another writer moved it. Nothing was
 *  written. */
export class HeadMovedError extends WorldError {
  override readonly name: string = 'HeadMovedError'
  constructor(
    readonly session: string,
    /** The commit the land expected the head to be. */
    readonly expected: string,
    /** The head it found. */
    readonly head: string,
  ) {
    super(
      `session '${session}' moved to ${head.slice(0, 7)} from ${expected.slice(0, 7)}, where the land expected it: nothing was written`,
    )
  }
}

/** A land refused because the session changed some of the same files
 *  or cache keys differently since the change's base: no conflict
 *  markers, no merge state, nothing written. `conflicts` names them,
 *  files by path and cache keys as `cache:<key>`. */
export class LandConflictError extends WorldError {
  override readonly name: string = 'LandConflictError'
  constructor(
    readonly session: string,
    readonly conflicts: readonly string[],
    message: string,
  ) {
    super(message)
  }
}

/** A call table holds no call by that id: never started, or forgotten
 *  as newer ones finished. */
export class UnknownCallError extends WorldError {
  override readonly name: string = 'UnknownCallError'
}

/** A call was started in a turn attempt that was stopped.
 *  `CallTable.cancel({ scopes })` closes a turn's scope, and a turn that
 *  ends cancelled or interrupted closes its own: a call starting in it
 *  afterwards (a tool call already on its way when the stop came) is
 *  refused, and runs nothing. */
export class ScopeClosedError extends WorldError {
  override readonly name: string = 'ScopeClosedError'
}

/** A call's row was found lost before the call claimed its landing:
 *  its table's lease on it lapsed (`orphanAfter`), and the session's
 *  agent was told it was lost. `landCall` lands nothing for it. */
export class CallLostError extends WorldError {
  override readonly name: string = 'CallLostError'
}

/** A delegation refused: no such job, or an ask the helper won't take. */
export class SessionsError extends WorldError {
  override readonly name: string = 'SessionsError'
}

/** The job has no answer yet: delivery is pull, so this gives the turn
 *  back rather than waiting. */
export class JobRunningError extends SessionsError {
  override readonly name: string = 'JobRunningError'
}

/** The retention sweep took the job's branch. */
export class BranchExpiredError extends SessionsError {
  override readonly name: string = 'BranchExpiredError'
}
