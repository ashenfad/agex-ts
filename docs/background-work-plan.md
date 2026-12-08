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

- **Inbox:** in memory (`state`, `retire`, `withdraw`, `listen`). No
  store behind it, no sharing between helpers or tabs, no leases, no
  images, no `ifAbsent`, no `event` notes.
- **Sessions:** jobs in an in-memory map, lost on reload; agex-studio
  keeps its own `delegates/<name>` plane to say a delegate was
  interrupted. Answers through `take`, `wait`, `outstanding`, `onAnswer`
  and `answerNotes`; retention through `keep` and `Sessions.sweep`.
- **No call table:** no record of calls, no forked calls, no detach, no
  `ws-ps`, no turn scopes, no quiet unsay, no `ws.land`, no wake policy.
- **The loop** appends notes to a tool result's text
  (`turn.deliver(called.text)`), where Claude has been seen dismissing a
  person's words as a prompt injection (nontainer's 0.20 smoke).
- **Conformance:** 22 of nontainer's 24 harness scenarios, on the
  schema before 0.20 (`clock.next` without the role, no `notesApart`,
  no `killed` or `unsaid` delegate states).
- **Already there to build on:** the store's raw KV with `casMany`,
  which `MediaStore` keeps its state in outside every branch.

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

## Phase 2: calls (later)

**C1. Calls on forks** (`calls.py`, `ws.land`). Size L.
- Port `ws.land`: a fork's change lands as one commit under the call's
  tool, and a change that no longer applies stays on the fork, held.
- `terminal` and `run_ts` on a scratch fork, landed at the call's end;
  `ws.interrupt()` stops calls in place and leaves forks to their own
  stop.

**C2. Detach.** Size M.
- The grace window after a person's note, the "still running" stand-in
  result, the report note when the call ends, and the wakes hint that
  tells the agent to end its turn rather than sleep or poll.

**C3. `ws-ps`** (`wsps.py`). Size M.
- A termish command that lists, reads back and kills a session's calls;
  quiet rows hidden; how long another tab's call has gone without a
  beat.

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

**A3. Calls, detach and wakes in the loop** (agex 0.15.1–0.16). Size
M, after Phase 2.
- `calls: 'fork'`, `detach` and `wakes` options; a stop kills the
  turn's forked calls and cancels the task helpers on their forks.

## Phase 4: agex-studio

**S1. Delegation on the call table** (nontainer-studio #124 is the
model). Size L.
- Raise the floors; drop `onAnswer`, `outstanding` and the
  `delegates/` plane, which the durable inbox and the rows replace.
- The rail and the strip read rows; a pin toggle; the sweep on a timer.
  The studio sweeps no delegates today, so their branches stay until
  deleted.
- A stop cancels the turn's scope; undo and edit unsay quietly
  (`cancel({runs, quiet: true})`) and hand back the answers the cut
  turns had read, as nontainer-studio's `Session.redeliver`,
  `requeue_returned` and `shows` do.
- One watcher wakes the session, for answers and reports alike.

**S2. Detach and `ws-ps`.** Size M, after Phase 2.
- Still-running call chips, report cards, and `ws-ps` in the profile's
  commands.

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
agex-ts release, and S1 raises its floors to them. Phase 2 (C1 → C2 → C3
→ A3) is a second stack after that, with S2 following it the same way.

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
