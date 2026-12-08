---
"@agex-ts/world": minor
---

**`calls: 'fork'` runs `terminal` and `run_ts` calls on a scratch session:** each call's change lands on the workspace as one commit under its own tool when it ends, so the workspace's queue is free while it runs. A change that no longer applies is held on the scratch session (the result says so, the row reads `held`), a kill drops it, and `ws.interrupt()` doesn't reach it; `ws-git` commands, frozen workspaces, autocommit off and attached trees run in place. `runForked`, `unforkable` and `namesWsGit` serve an embedder's own calls, and `calls.cancel({ scopes, stop: 'forked' })` closes a turn's scopes while stopping only its forked calls.
