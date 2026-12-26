---
"@agex-ts/world": minor
---

**A note from another session reaches one at work.** A turn already running reads a `ws-sessions send` note with its next tool result, where it used to wait for the next turn.

**`ws-sessions send --wake` asks for a turn in the recipient.** A host allows it with `ToolOptions.wakePeer`, which starts the turn and says whether one is running, starting or has to wait. The turn counts against the recipient's own limit on automatic turns.

**A `passive` note is no longer held.** `inbox.put` with `passive: true` can reach a running turn at a tool result. Add `hold: true` to keep it for the next turn. `turn.opening({ woken: false })` takes every pending event as well as held notes.
