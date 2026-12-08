---
"@agex-ts/world": minor
---

**`inbox.claim(ids)` claims just those notes,** for a host that delivers one note a turn: the ones still pending come back in a fresh attempt, and every other note stays pending where it stands. A requeued or recovered note now goes back where it stood, behind any note still pending from before it, where it jumped to the front of the queue.
