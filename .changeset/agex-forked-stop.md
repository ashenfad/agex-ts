---
"agex-ts": patch
---

**A stopped turn stops a call run on a fork:** with `toolOptions: { calls: 'fork' }`, a cancel kills the turn's forked calls in the call table, which reaches the scratch session each runs on and drops its change, rather than waiting the call out.
