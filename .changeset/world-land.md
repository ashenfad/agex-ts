---
"@agex-ts/world": minor
---

**`ws.land(base, theirs, {info, expectHead})` applies work run apart:** the change between two exact states lands on the session as one commit, moving files and cache and leaving its bookkeeping (the agent's git, a view's seed, the conversation, compaction's record, planes) as it is. A file or cache key the session changed differently refuses the whole change (`LandConflictError`), `expectHead` refuses a moved head by the commit's own compare-and-swap (`HeadMovedError`), and a narrowed view's rule holds. **`store.scratch(ref, name)`** opens a writable session whose head is exactly that commit, for the work to run in.
