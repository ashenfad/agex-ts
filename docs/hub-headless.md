# M4 · Headless Hub

Run a turn on a machine with no display. Close every client. Reconnect
and see one answer and the files the turn wrote. Kill the process during
another turn and recover the last safe state without silently repeating
a model call, a browser action or an external write.

Use `feat/hub-headless` in both repositories. Review each change against
the feature branch and check the combined result before integration.
Keep the browser as the default for Local Studio. Defer resident schedules
to M5 and device discovery, pairing and desktop packaging to M6.

## Library work

1. **World.** Accept a worker factory in the code profile. Preserve
   native browser and Node defaults. Let Studio provide the Chromium
   transport without a Playwright dependency here. Exercise boot, RPC,
   cancellation and failure through the same kernel.
2. **kvsql.** Add a Node-only filesystem directory for the existing
   SQLite WASM VFS. Test exclusive access, journaling, reopen, changesets
   and recovery. Keep Node imports out of browser entry points.
3. **Agent.** Opt into a durable checkpoint sink before model work and
   at completed tool rounds. Record uncertainty before tool dispatch.
   Persist enough to reconstruct an interrupted conversation, including
   the run ID and any calls lacking results. The caller owns storage
   and the exclusive right to recover a session.

## Recovery rules

Reconcile against committed history first. A terminal record wins over
a stale checkpoint. Preserve landed file edits. Never synthesize success
for an unknown effect. Recovery invokes no tools or models. Continue
only after explicit user action, using the existing resume or abandon
semantics. If the record cannot be reconciled, stop and preserve it for
inspection. Keep transient checkpoints outside ordinary workspace history.

Verify default behavior without checkpoints, checkpoint write failure,
interruption before the first answer, a crash after a tool round, a
missing tool result and a crash after the final commit. Include the
package release notes required by this repository. Test the built
packages with [Studio's Hub](https://github.com/ashenfad/agex-studio/blob/feat/hub-headless/roadmap/hub-headless.md)
before promoting the branches. Publishing packages is a separate step.
