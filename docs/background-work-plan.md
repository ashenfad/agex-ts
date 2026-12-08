# Plan: background work, from nontainer 0.18–0.21

nontainer reworked how a session's background work is kept and told
between 0.18 and 0.21: a durable shared inbox, a call table that records
every call and every delegate run, turn scopes so a stop or an edit
reaches what a turn started, one retention sweep, and notes sent apart
from tool results. `@agex-ts/world` 0.4.1 and `agex-ts` 0.9.0 have none
of it beyond 0.19's ask-a-running-delegate. This plan ports it, in
phases, and takes agex-studio along. When the port is done its decisions
move into `design.md` and this file goes, as `plan.md` did.

The phasing is decided: the world foundation and the loop's delegation
first, since 0.21 keeps delegates in the call table; calls on forks,
detach and `ws-ps` after. The decisions below were settled in review.

## Where things stand

Phases 1 to 3 have shipped. Phase 1, with the loop's part of Phase 3,
went out as `@agex-ts/world` 0.5.0 and `agex-ts` 0.10.0 (repo tag
v0.7.0). Phase 2 went out as world 0.6.0 and agex-ts 0.11.0 (tag
v0.8.0). agex-studio adopted both: S1, then S2a and S2b
(ashenfad/agex-studio#288, ashenfad/agex-studio#289), the retention
sweep on a timer (ashenfad/agex-studio#291), and S3, two tabs on one
store (ashenfad/agex-studio#292).

- **There:**
  - the durable shared inbox, and the call table with a row for every
    delegate run and every long call;
  - turn scopes, so a stop or an edit reaches what a turn started;
  - one sweep, the wake policy, and notes sent apart from tool results;
  - `ws-ps`, detach, calls on forks and `ws.land`;
  - a `sessions` wait that ends when the person speaks;
  - the harness corpus at nontainer 0.21.1.
- **Left, in agex-studio:** giving back an answer that a `sessions`
  call collected as the person stopped its turn. The stop cut the
  call's result off, so no turn read the answer
  (ashenfad/agex-studio#293). With it the port is done, and its
  decisions move into `design.md`.

## Decisions

- **Phased, as one stack (decided).** Phase 1 with the loop's A1 and
  A2 is one linear stack of PRs with no release in between; the
  studio's S1 follows it. Phase 2 with A3 and S2 later, the same way.
- **Device-local state (decided).** Call tables and shared inboxes live
  in the store's raw KV, as media does, and sync leaves them alone: a
  checkout unsays rows rather than rewinding them, and beats and leases
  cost no history. agex-studio's sync already skips delegate and task
  branches, so a session's delegates and their rows stay on one device
  together. A note still pending on one device doesn't reach another;
  what was delivered is in the synced transcript. If delegate branches
  ever sync, the sweep must count a branch's latest commit as activity,
  or one device sweeps what another is using.
- **Liveness by Web Locks, with beats behind them (decided).** Each
  helper, so each tab or worker, writes under an owner token and holds
  a Web Lock named by it for as long as it lives. The browser lets go
  of the lock when the page closes or reloads or the worker ends, so
  reconcile marks an owner lost as soon as `navigator.locks.query()`
  no longer shows its lock; a reload settles at once rather than after
  `orphanAfter`. A throttled or frozen tab keeps its lock, so it is
  never marked lost while it can come back. Beats stay, at nontainer's
  30 s and 300 s: they decide where Web Locks are missing, and they
  give `ws-ps` how long a call has gone without one. Web Locks are per
  origin, as the device-local tables are.
- **Notes apart first (decided).** A1 is the bottom of the stack: it
  needs nothing from the rest (today's in-memory inbox is enough, text
  only until W1 brings images), it is the change a person notices, and
  every later slice is then written against the loop as it ends up.
- **Detach before forks (decided, after Phase 1).** nontainer detaches
  only calls on forks, since a call in place holds the workspace until
  it ends. A call that holds no workspace has no such need: the
  studio's `test_app` reads the app's files as it starts, then runs in
  a hidden frame whose writes are discarded, and a `sessions` wait holds
  nothing. So Phase 2 gives every long call a row and `ws-ps` first,
  then detaches the calls that hold no workspace, and only then runs
  `terminal` and `run_ts` on forks so they detach too. The studio adopts
  detach for `test_app` after the second slice rather than the last.
- **Semantics, not bytes,** as for the rest of the world: rows and
  notes need not be byte-compatible with nontainer's, but the corpus
  scenarios must pass as written.

## Phase 1: the world foundation

Each slice is a PR in the stack, with a changeset, ported from the
nontainer modules named, with nontainer's tests as the checklist. The
world and agex-ts share the repo, so each PR keeps agex-ts building and
passing: W4 moves agex-ts's delegation onto the new `Sessions` as far as
it must, and A2 finishes it. All of it is breaking for the world's API,
which is fine: agex-studio is the only embedder.

**W1. A durable inbox** (`nontainer/inbox.py`; docs/api/inbox.md;
CHANGELOG 0.18, 0.19, 0.21). Size M.
- The `InboxStore` seam: memory, and the store's KV (one CAS document
  per inbox, images under keys of their own).
- `store.inbox(session)` and `ws.inbox()`, shared by every helper and
  tab on the session; random note ids; `put(id)` idempotent and
  `put({ifAbsent})` keeping whichever came first.
- Attempts, and leases on deliveries, so a delivery a dead tab held is
  pending again.
- `wait(timeout)` and `awaitPending`, and `event` notes.

**W2. The call table** (`calltable.py`). Size L.
- `Call` rows in one CAS document (`CallRows`), memory and store-KV
  backends (`store.calls(session)`).
- Owner tokens, beats and `orphanAfter`; `reconcile()` marks a lost row
  and puts the note about it. Reads change nothing.
- A liveness seam the store passes in: Web Locks where
  `navigator.locks` exists, beats alone where it doesn't, and a fake
  for tests. Node 25 has `navigator.locks`; whether CI's Node 24 and
  the world's Node 22 floor do is to check.
- `start`/`adopt` give a `LiveCall` (bind, kill, finish, forget, wait).
  An `AbortController` stands in for the thread nontainer interrupts.
- One note per row, `call-<id>.<owner>`, put before the row ends.
- `trim` and the kept-rows cap.
- Async throughout: a change is a read, a pure function and a
  `casMany`, retried on conflict, with a per-table queue so two changes
  in one tab don't race each other.

**W3. Turn scopes** (`turns.py`, `calltable.py`). Size M.
- `Turn.scope` minted per attempt; `Call.scope` and `Call.run`.
- `CallTable.cancel({scopes, runs, quiet})`: refuse what a closed scope
  starts later (`ScopeClosed`); `quiet` unsays a cut turn's rows,
  withdraws their pending notes and marks their delegates `unsaid`.
- A turn that ends cancelled or interrupted closes its own scope.

**W4. Delegates as rows** (`sessions.py`, `answers.py`;
docs/sessions.md, docs/api/delegation.md). Size L; may split into the
rows and the stops, as nontainer's d2 and d3 did.
- A delegate run is a `sessions` row: child, child run, task, asks,
  answer as the row's output, ref, changed, uncommitted. A `Child`
  record per delegate in `CallRows.children`: base, origin, pinned,
  touched, expired, run, scope, unsaid.
- An answer reaches the parent only as a note, so `Sessions` needs an
  inbox; each run answers in its own note. `result()` and `list()`
  read; `collect()` reads and takes the pending note back, for the
  `sessions result` verb and an embedder that hands the answer on.
- `pin(name, {pinned})`; a stop (`kill`, a turn's scope, `cancel`)
  reaches the run, which is told in a note once it ends; reconcile
  settles a lost run's follow-ups.
- `Sessions({calls})`; the runner drives a child with the child's own
  `ws.inbox()`.
- Gone: `take`, `wait`, `outstanding`, `answers`, `onAnswer`,
  `answerNotes`, `keep`, `answerKept`, `Sessions.sweep`. `cancelled`
  becomes `killed`, and `keep` becomes `pin`, in the tool text too.

**W5. One sweep** (`CallTable.sweep`). Size S.
- `sweep({idle, spare, minAge})` takes the forks of calls that ended
  held or lost, and the branches of children that are unpinned, not in
  flight, not being read, and idle since their last ask, pin or run
  end. Reading an answer doesn't count.

**W6. The wake policy** (`wake.py`). Size S–M.
- `Wake`, `Wake.take(inbox, decision)`, and `untilSettled` on it, so
  the world decides when reports wake a session and the studio stops
  carrying its own rule.

**W7. Conformance.** Size M.
- Resync the harness corpus from nontainer (24 scenarios) and the
  runner: `clock.next` gets `(role, text)`, `TurnExp.notesApart`,
  `DelegateExp` `killed` and `unsaid`, a checkout unsays the cut
  turns' delegates by their run ids.
- The reference harness attaches the helper's table to the workspace,
  or a cancelled turn stops none of its delegates.
- The two 0.21 scenarios (a cancel stops the turn's own delegates; a
  checkout unsays the cut turns' delegates) pass.

## Phase 2: calls, detach first

One linear stack, in this order: D1 → D2 → F1 → F2. The loop's part of
each slice ships with it (what Phase 3 listed as A3).

**D1. A row for every long call, and `ws-ps`** (`wsps.py`). Size M.
- Each `terminal` and `run_ts` call, and each call of an embedder's tool
  that asks to be recorded, is a row in the workspace's call table under
  its turn's scope. A kill interrupts a call in place (`ws.interrupt()`)
  or aborts an embedder tool's signal; a killed call's result says it
  was stopped, and a call whose turn was stopped first runs nothing.
- An agex-ts session attaches a table when none is attached, so its
  calls have rows without a delegation helper.
- `ws-ps` (list, `out`, `kill`) as a command a profile includes, over
  the attached table; quiet rows hidden, and how long another tab's call
  has gone without a beat.

**D2. Detach for calls that hold no workspace.** Size M.
- An embedder's tool says its calls hold no workspace. With `detach`,
  once a note from the person has waited the grace window (1.5 s) such
  a call comes back as a stand-in saying it still runs, goes on, and
  puts a note in the inbox when it ends, with its result and images.
  The tool's description says a call can come back still running, and
  how `ws-ps` reads and stops one.
- A `sessions` ask with `wait=true` ends early on a person's note, a
  stop, or a time limit, and says why; the delegate goes on.
- In the loop: the `detach` and `wakes` options (with `wakes`, a
  stand-in and a wait that ended early tell the agent to end its turn,
  not sleep or poll), and a note delivered with one call's result counts
  as waiting until the model is sent it, so the round's other calls
  detach for it too (`unread`, `read`).

**F1. Calls on forks** (`calls.py`, `ws.land`). Size L.
- Port `ws.land`: a fork's change lands as one commit under the call's
  tool, and a change that no longer applies stays on the fork, held.
- `terminal` and `run_ts` on a scratch session at the session's head,
  landed at the call's end (`calls: 'fork'`); a terminal command that
  names `ws-git` runs in place. `ws.interrupt()` stops calls in place
  and leaves forks to their rows.

**F2. Detach forked calls.** Size S.
- `terminal` and `run_ts` calls on forks detach as D2's calls do, and a
  stop kills the turn's forked calls.

## Phase 3: the loop

**A1. Notes apart** (agex 0.15; `turn.deliver_apart`). Size M.
- `turn.deliverApart()` returns the notes due as a tool result lands,
  and the loop sends them in a user message after the round's tool
  results, with their images; the frame says they aren't tool output.
- `ScriptedProvider` takes `(role, text)`; resync agex's shape corpus.

**A2. Delegation on the new Sessions** (agex 0.17). Size M.
- The runner hands the child its own inbox; code tasks read answers
  with `collect`; `Session.cancel` stops the turn's calls and delegates
  through its scope; reports from calls and delegates wake the session
  through the wake policy.

**A3. Calls, detach and wakes in the loop** (agex 0.15.1–0.16). Now
part of Phase 2: D2 brings `detach` and `wakes`, F1 `calls: 'fork'`,
and F2 a stop that kills the turn's forked calls.

## Phase 4: agex-studio

**S1. Delegation on the call table** (nontainer-studio #124 is the
model). Size L.
- Raise the floors; drop `onAnswer`, `outstanding` and the
  `delegates/` plane, which the durable inbox and the rows replace.
- The rail and the strip read rows; a pin toggle; the sweep on a timer.
  The sweep came after S1, in ashenfad/agex-studio#291.
- A stop cancels the turn's scope; undo and edit unsay quietly
  (`cancel({runs, quiet: true})`) and hand back the answers the cut
  turns had read, as nontainer-studio's `Session.redeliver`,
  `requeue_returned` and `shows` do.
- One watcher wakes the session, for answers and reports alike.

**S2a. Detach for `test_app`, and `ws-ps`.** Size M, after D2.
- `test_app` says it holds no workspace and stops on its signal; the
  session turns on `detach` and `wakes`; `ws-ps` in the profile's
  commands.
- Still-running call chips while a detached call runs, and a card for
  the note that tells of its end.

**S2b. Detached terminal and code calls.** Size S, after F2.
- `calls: 'fork'`, so `terminal` and `run_ts` detach too, and a held
  change shows where it is kept.

**S3. Two tabs.** Size M, mostly tests.
- A second tab on the same store sees the first tab's calls and
  delegates through the table, and leaves what the other's owner holds
  alone.

## Order and releases

One linear stack of PRs in agex-ts, built with `gh stack`:

A1 → W1 → W2 → W3 → W4 → W5 → W6 → W7 → A2

No release in between. CI runs on every pull request whatever its base,
and the changesets gather on the stack until the one release takes them
in. agex-studio's S1 is written against the stack's tip, with the world
and agex-ts linked from a local build. Once S1 passes there (its tests
and a real-model smoke), the stack is released as one world and one
agex-ts release, and S1 raises its floors to them.

Phase 2 is a second stack, D1 → D2 → F1 → F2, released the same way:
once. S2a is written against D2 with a local build and S2b against F2;
before the release, the studio runs against the stack's tip with both,
and passes its tests and a real-model smoke.

Nothing is released before agex-studio has run against it. nontainer
0.21.0 shipped without that check, and the studio port then found a
missing public `collect` and a cancel reply that said the wrong thing;
both needed 0.21.1.

## Expect these

From the nontainer-studio port to 0.21:

- **The loop must open a turn per run,** or the calls and delegates a
  run starts carry no scope, and a stop or an edit misses them.
- **An edit owes the replacement turn the answers the cut turns had
  read:** the inbox remembers them as read, and the conversation that
  read them is gone.
- **An answer a tool collected but the model never saw** (the run ended
  before the call's result was recorded) goes back in the queue.
- **A note lands a moment before its run lets go:** a test that sweeps
  as soon as the answer is waiting must wait for the run
  (`CallTable.wait`), or the sweep finds it in flight.
