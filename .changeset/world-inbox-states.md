---
"@agex-ts/world": minor
---

**Inbox note states:** `put(text, { id })` returns the note already held under that id; `state(id)` reads where a note is, `retire(ids)` ends notes in any state, and a pending note taken back ends `withdrawn`. Settled and withdrawn ids are remembered for `doneTtl` (a day).
