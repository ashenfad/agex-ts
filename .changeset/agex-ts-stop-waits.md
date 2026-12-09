---
"agex-ts": patch
---

**A stopped turn waits for the calls it killed:** once the call it was cut off in ends, the turn waits for its calls still running on forks to end before storing its run, so a change already landing when the stop came lands ahead of the turn's end commit.
