/**
 * The harness corpus's format: nontainer's scenarios, exported as JSON
 * (`nontainer/conformance/harness/json/`), field for field. See
 * `scenario.schema.json` beside this file.
 */

import type { RunStatus } from '../turns'

export interface ToolCall {
  readonly name: string
  readonly args: Readonly<Record<string, unknown>>
}

/** One model reply: text, reasoning, tool calls; or a failure
 *  (`provider`: one a harness may resume from; `error`: any other). */
export interface ModelStep {
  readonly kind: 'model'
  readonly text: string
  readonly thinking: string
  readonly tool_calls: readonly ToolCall[]
  readonly fail: '' | 'provider' | 'error'
  /** Tokens the request reported; 0 for none. */
  readonly input_tokens: number
}

/** Something that happens between model calls, or, as an act of its
 *  own, between turns (where `cancel` has no run to stop). `call_ends`
 *  opens the gate named `text` and waits until the call running it has
 *  ended on the session's call table; `stop_call` kills that call there,
 *  as `ws-ps kill` does, and waits the same way. `schedule_wake` and
 *  `schedule_failure` queue held notes from a fire of the scenario's
 *  `check` schedule: what it said, or that it failed. */
export interface EventStep {
  readonly kind: 'event'
  readonly what:
    | 'cancel'
    | 'queue_note'
    | 'delegate_answers'
    | 'call_ends'
    | 'stop_call'
    | 'schedule_wake'
    | 'schedule_failure'
  readonly text: string
}

export type Step = ModelStep | EventStep

/** A turn: a prompt and the model's script. With `resume` it continues
 *  the last turn's interrupted run in place; with `woken` it is a woken
 *  turn, which opens with what is waiting to be delivered. */
export interface TurnAct {
  readonly kind: 'turn'
  readonly prompt: string
  readonly resume: boolean
  readonly woken: boolean
  readonly steps: readonly Step[]
}

export interface CheckoutAct {
  readonly kind: 'checkout'
  /** The turn to check out the end of, counting from 1. */
  readonly after_turn: number
}

export interface ForkAct {
  readonly kind: 'fork'
  readonly name: string
  readonly inherit: 'full' | 'fresh'
}

export type Act = TurnAct | CheckoutAct | ForkAct | EventStep

/** A delegate's script: its model's replies across the task's turn and
 *  every woken turn after it, and how many woken turns it may take
 *  before it answers with what it has. A delegate starts held, and runs
 *  once a `delegate_answers` event releases it (or the scenario ends). */
export interface Delegate {
  readonly steps: readonly Step[]
  readonly wakes: number
}

export interface TurnExp {
  readonly status: RunStatus
  readonly events: readonly string[] | null
  readonly folded: boolean | null
  /** Notes the turn's last request must carry in a message of their
   *  own (a user or system message), and in no tool result. */
  readonly notes_apart: readonly string[]
}

export interface RunExp {
  readonly closing_note: boolean
  readonly tool_results: number | null
}

export interface CommitExp {
  readonly tool: string
  readonly runs: readonly RunStatus[]
}

/** One delegate, by the name it was asked under: how its answer came
 *  back (its status, and words its text must hold), the woken turns it
 *  took (null: unchecked), and the delegates of its own it answered
 *  without hearing from. `killed` is a delegate a stop reached (a kill
 *  of its row, or the stop of the turn that asked); its asker was told,
 *  in a note, that it stopped before it answered. `unsaid` is one asked
 *  in a turn a checkout cut: no answer came back, and its helper no
 *  longer lists it. */
export interface DelegateExp {
  readonly status: 'answered' | 'declined' | 'capped' | 'failed' | 'killed' | 'unsaid'
  readonly mentions: readonly string[]
  readonly wakes: number | null
  readonly unread: readonly string[]
}

/** One gated call, by its gate's name: what became of its row on the
 *  session's call table, whether it came back to the agent as a stand-in
 *  while it ran, and whether the agent was told how it ended in a note.
 *  A told note must open as every harness writes it ({@link END_NOTE}),
 *  and a held call's must say where its change is kept
 *  ({@link HELD_LINE}). */
export interface CallExp {
  readonly state: 'done' | 'held' | 'killed' | 'failed'
  readonly detached: boolean
  readonly told: boolean
}

/** One fold recorded in `__compaction__/`: how many turns it covers,
 *  and whether it's over a range in the middle (`first` set). */
export interface FoldExp {
  readonly runs: number
  readonly ranged: boolean
}

export interface Expect {
  readonly turns: readonly TurnExp[]
  readonly files: Readonly<Record<string, string>>
  readonly absent: readonly string[]
  readonly runs: readonly RunExp[] | null
  readonly commits: readonly CommitExp[] | null
  readonly inbox: { readonly pending: number; readonly delivered: number } | null
  readonly folds: readonly FoldExp[] | null
  readonly delegates: Readonly<Record<string, DelegateExp>> | null
  /** The gated calls the session ran, by their gates' names. */
  readonly calls: Readonly<Record<string, CallExp>> | null
}

export interface Scenario {
  readonly name: string
  readonly summary: string
  readonly tiers: readonly number[]
  /** Capabilities a harness needs for the scenario to apply. */
  readonly needs: readonly string[]
  readonly world: { readonly files: Readonly<Record<string, string>> }
  readonly budget: number | null
  readonly delegates: Readonly<Record<string, Delegate>>
  readonly acts: readonly Act[]
  readonly expect: Expect
}

/** What a harness can declare, after nontainer's `CAPABILITIES`. */
export const CAPABILITIES: Readonly<Record<string, string>> = {
  resume: 'continues an interrupted run in place, keeping what it holds',
  'keeps-aborted-runs':
    'stores a cancelled or failed run with the messages it had, so it can be kept with a closing note',
  compaction:
    'past a token budget, folds earlier turns into a summary in what the model is sent, recording each fold in __compaction__/',
  delegation:
    "exposes the sessions tool over a helper the runner builds, delivers a delegate's answer on the next tool result, and runs a woken turn that opens with what is waiting",
  detach:
    'runs a terminal call on a fork that comes back as a stand-in once a note from the person has waited while it runs, delivers that note with the stand-in, tells how the call ended in a note in the inbox, and runs a woken turn that opens with what is waiting',
}

/** How every harness opens the note telling a detached call's end: the
 *  call's id, its tool, its command (cut short as a row's summary is),
 *  how it ended, and how long it took. A host parses it to show the
 *  end. */
export const END_NOTE =
  /^Call (\S+) \(([^:]+): (.*)\) (finished|ended with an error|was stopped|failed) after (\d+(?:\.\d+)? s)(?:\. Its result:\n| and returned no result: )/

/** The line a held call's note carries: where its change is kept. */
export const HELD_LINE =
  /^\[this call's changes were NOT applied to the workspace: .* They are held on session (\S+)\.\]$/m
