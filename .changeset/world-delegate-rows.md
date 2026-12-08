---
"@agex-ts/world": minor
---

**Delegates as rows:** every delegate's run is a row of the call table, so `ws-ps` lists it, a kill or a stop of the turn that asked stops it, and an ask in a stopped turn starts nothing. Each run's answer comes back as one note in the session's inbox, carrying the answer; `collect` reads it and takes the note back, `result` only reads, and `pin` exempts a child from the sweep. Breaking: `Sessions` needs `{inbox}` and its verbs are async; `take`, `wait`, `outstanding`, `answers`, `onAnswer`, `answerNotes`, `keep` and `Sessions.sweep` are gone, `cancelled` is now `killed`, runners read the child's own `ws.inbox()`, and the tool's `keep` is `pin`.
