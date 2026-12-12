/**
 * A delegate's answer as its parent reads it: the records delegation
 * passes around, and pure functions over them. The text an answer is
 * rendered as, the answer a lost or stopped run reads as in place of
 * one, and the follow-ups a run that ended without answering leaves.
 * The call table tells of a delegate's run with them, and `sessions.ts`
 * builds on them.
 */

import type { Call } from './calltable'

/** What a delegate's answer can be: fewer words than a job's, since an
 *  answer exists only once the run is over, and a stopped or lost run's
 *  answer is `failed` (its provenance says which). */
export type AnswerStatus = 'answered' | 'nothing' | 'declined' | 'capped' | 'failed'

/** What a delegated job can be: `running` until its run ends;
 *  `answered`, `declined` and `capped` are the runner's own verdicts;
 *  `killed`, that its run was stopped (a cancel, `ws-ps kill`, a stop of
 *  the turn that asked) before it answered; `failed`, that the runner
 *  threw or the answer couldn't be landed; `lost`, that the tab running
 *  it went away first (a shared table only); `expired`, that the
 *  retention sweep took its branch. */
export type JobStatus =
  | 'running'
  | 'answered'
  | 'nothing'
  | 'declined'
  | 'capped'
  | 'killed'
  | 'failed'
  | 'lost'
  | 'expired'

/** The paths a delegate changed, grouped as `WorkspaceDiff` groups
 *  them: under what it was seeded with, and everywhere else. A delegate
 *  asked without `paths` was seeded with the whole tree, so `seed`
 *  holds every path it touched. */
export interface Changed {
  readonly seed: readonly string[]
  readonly elsewhere: readonly string[]
}

/** What became of a follow-up asked of a job: `sent` waits for the run
 *  it was sent to; `read` was delivered to that run, whose answer covers
 *  it; `carried` started the next run, whose answer covers it;
 *  `unanswered` was left so because the run that was to answer it was
 *  stopped or lost, or never started. */
export type AskState = 'sent' | 'read' | 'carried' | 'unanswered'

/** A follow-up asked of a run after its task, and what became of it.
 *  Pure data. */
export interface Ask {
  /** Unique within the job; also the id of the note that carried it to
   *  a running delegate, when one did. */
  readonly id: string
  /** What was asked, verbatim. */
  readonly task: string
  readonly state: AskState
  /** When it was asked, in milliseconds since the epoch. */
  readonly asked: number
  /** The run that is to answer it: the one it was sent to, or, once
   *  carried, the run that carries it. */
  readonly run: string
}

/** One delegation, as the caller sees it: a child and its latest run.
 *  Pure data: `name` names the child's branch and is what every later
 *  verb takes. Times are milliseconds since the epoch. */
export interface Job {
  readonly name: string
  /** The task its latest run was given, verbatim. What was asked of
   *  that run since is in {@link asks}. */
  readonly task: string
  readonly status: JobStatus
  /** `session@commit` the latest answer came from; null until there is
   *  one. */
  readonly ref: string | null
  /** When the latest run started: the moment the fork was taken, or
   *  the moment the task was given to a child forked earlier. A job
   *  whose runs the call table no longer holds reads {@link touched}
   *  instead. */
  readonly started: number
  /** When the latest run ended, or was found lost; null while it runs.
   *  An expired job keeps it. */
  readonly finished: number | null
  /** When the job was last dealt with: the later of the caller's last
   *  ask, pin or un-pin (`Child.touched`) and the end of its
   *  latest run. Retention for a delegate's branch is an idle TTL, and
   *  this is what the sweep measures it from: a delegate dealt with
   *  every turn is in use, however long ago its first run finished. */
  readonly touched: number
  /** What the child changed, once it has answered. */
  readonly changed: Changed
  /** Out of the retention sweep until un-pinned. */
  readonly pinned: boolean
  /** The delegate left work its own ws-git head doesn't hold. */
  readonly uncommitted: boolean
  /** Where the child was forked from when that wasn't the asking
   *  session: the fork point as spelled, and its commit. */
  readonly origin: readonly [string, string] | null
  /** The follow-ups sent to the latest run, and those carried into it,
   *  in the order they were recorded, each with what became of it. */
  readonly asks: readonly Ask[]
  /** The latest run's row in the call table: the id `ws-ps` lists and
   *  `kill` takes. Null for a child whose runs the table no longer
   *  holds. */
  readonly call: string | null
}

/** What a delegate says back, and where to find what it did. Pure
 *  data, and evidence rather than instruction. */
export interface Answer {
  /** The reply, as markdown. */
  readonly text: string
  readonly status: AnswerStatus
  /** `session@commit`: the child at the commit this answer describes. */
  readonly ref: string | null
  /** The child session: the handle for `ws-git merge` / `diff`. */
  readonly branch: string | null
  readonly changed: Changed
  /** `[name, workspace path]` pairs for what the delegate rendered. */
  readonly artifacts: readonly (readonly [string, string])[]
  /** Where the answer came from: the child session and commit, when the
   *  work started and finished, and `chain`, every hop behind it, so an
   *  answer can't launder its sources. A runner's own entries (model,
   *  tokens) are kept. `lost` or `killed` marks a run that ended
   *  without answering. JSON values. */
  readonly provenance: Readonly<Record<string, unknown>>
  /** The delegate left work its last ws-git commit doesn't hold (its
   *  remainder couldn't be committed for it), so a merge of it is
   *  refused. */
  readonly uncommitted: boolean
}

/** Nothing changed: an answer before it is landed, or a run that never
 *  answered. */
export const NOTHING_CHANGED: Changed = { seed: [], elsewhere: [] }

/**
 * The delegate's reply, then what it changed, then the terminal verb
 * that brings the work back: the order the decision is made in. A run
 * that was stopped or lost answered nothing, so its branch is as the
 * run left it, and resuming continues it.
 */
export function renderAnswer(answer: Answer): string {
  const name = answer.branch ?? 'the delegate'
  const ended =
    answer.provenance.lost === true ? 'lost' : answer.provenance.killed === true ? 'stopped' : null
  if (ended !== null) {
    return `${answer.text.trimEnd()}\n\n-- ${name} ${ended}\nnext: ws-git diff ${name} --stat (what it got done), then sessions ask with resume="${name}" to have it carry on, or ask afresh`
  }
  const { seed, elsewhere } = answer.changed
  const at = answer.ref === null ? '' : ` at ${answer.ref}`
  const lines = [answer.text.trimEnd(), '', `-- ${name} ${answer.status}${at}`]
  if (seed.length === 0 && elsewhere.length === 0) {
    lines.push('it changed no files; its answer is the whole result.')
    return lines.join('\n')
  }
  if (seed.length > 0) lines.push(`changed, in what you sent it to do: ${seed.join(', ')}`)
  if (elsewhere.length > 0) lines.push(`changed, elsewhere: ${elsewhere.join(', ')}`)
  if (answer.uncommitted) {
    lines.push(
      `${name} left work uncommitted, so what it committed is not everything it did; ws-git merge will refuse it — take paths with ws-git checkout ${name} -- <paths>, or ask again.`,
    )
  } else if (answer.provenance.outside === true) {
    const source = String(answer.provenance.from ?? 'another session')
    lines.push(
      `next, in the terminal: ws-git diff ${name} --stat (what it touched), then ws-git diff ${name} -- <paths> (read it) | ws-git checkout ${name} -- <paths> (take it). It began at ${source}, which your history does not hold: ws-git merge ${name} would bring ${source}'s files too`,
    )
  } else {
    lines.push(
      `next, in the terminal: ws-git diff ${name} --stat (what it touched), then ws-git diff ${name} -- <paths> (read it) | ws-git merge ${name} (take all of it) | ws-git checkout ${name} -- <paths> (take some)`,
    )
  }
  return lines.join('\n')
}

/** An answer with nothing but its text and status, as a runner or a
 *  stop gives it, before it is landed. */
export function bareAnswer(text: string, status: AnswerStatus, branch: string | null): Answer {
  return {
    text,
    status,
    ref: null,
    branch,
    changed: NOTHING_CHANGED,
    artifacts: [],
    provenance: {},
    uncommitted: false,
  }
}

/** What the parent reads for a delegate's run `call` that was lost: the
 *  tab running it went away, or stopped renewing its lease. */
export function lostAnswer(call: Call): Answer {
  const name = call.child ?? ''
  const [asks] = leaveUnanswered(call.asks, call.childRun ?? '')
  const unanswered = asks.filter((a) => a.state === 'unanswered')
  return {
    ...bareAnswer(
      `${name} stopped without answering: the tab running it closed, or stopped renewing its hold on the job, before it finished. Its branch holds whatever it did by then.${unansweredText(unanswered)}`,
      'failed',
      name,
    ),
    provenance: { lost: true, started: call.started },
  }
}

/** What the parent reads for a delegate's run `call` that was stopped
 *  (a cancel, `ws-ps kill`, a stop of the turn that asked for it) before
 *  it answered: whatever it would have answered is discarded. */
export function killedAnswer(call: Call): Answer {
  const name = call.child ?? ''
  const [asks] = leaveUnanswered(call.asks, call.childRun ?? '')
  const unanswered = asks.filter((a) => a.state === 'unanswered')
  return {
    ...bareAnswer(
      `${name} was stopped before it answered, so its answer is discarded. Its branch holds whatever it did by then.${unansweredText(unanswered)}`,
      'failed',
      name,
    ),
    provenance: { killed: true, started: call.started },
  }
}

/** Every ask run `run` was to answer, left unanswered: the run was
 *  stopped, or lost. Returns the asks and the ones newly left. */
export function leaveUnanswered(asks: readonly Ask[], run: string): [Ask[], Ask[]] {
  const left: Ask[] = []
  const marked = asks.map((ask) => {
    if (!(ask.state === 'sent' || (ask.state === 'carried' && ask.run === run))) return ask
    const now: Ask = { ...ask, state: 'unanswered' }
    left.push(now)
    return now
  })
  return [marked, left]
}

/** The asks left unanswered, as a parent reads them. */
export function unansweredText(asks: readonly Ask[]): string {
  if (asks.length === 0) return ''
  const listed = asks.map((a, n) => `${n + 1}. ${a.task}`).join('\n')
  return `\n\nThese follow-ups you sent it were left unanswered; ask again if they still matter:\n${listed}`
}
