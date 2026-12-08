---
"@agex-ts/world": minor
---

**One sweep:** `CallTable.sweep({ idle, spare, minAge })` deletes the scratch sessions held and lost calls left and the branches of idle, unpinned delegates, marking their children `expired`. A child stays while a run is in flight or a turn is reading its answer, and `inbox.withdrawAll(ids)` takes its answers back together, or none while one is delivered.
