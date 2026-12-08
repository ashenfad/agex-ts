---
"@agex-ts/world": minor
---

**Notes apart from tool results:** `turn.deliverApart()` hands back the notes waiting as a tool result lands, rendered for a user message after the round's results (`render(notes, frame, { marked: false })`), the slot a model reads as someone speaking; `turn.deliver` still appends them for a loop that can't add a message. A person's note is now framed as "NOT part of any tool's output", which fits both places. Breaking for harnesses: the conformance `Clock.next` takes each part sent as `[role, text]` (`Sent`), and a turn can expect `notes_apart`, resynced from nontainer 0.20's corpus.
