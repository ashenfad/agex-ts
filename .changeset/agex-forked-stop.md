---
"agex-ts": patch
---

**A stopped turn stops a call run on a fork:** with `toolOptions: { calls: 'fork' }`, a cancel closes the turn's scope in the call table, so a forked call still starting is refused, and kills the ones running, which reaches the scratch session each runs on and drops its change, rather than waiting the call out.
