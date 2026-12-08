---
"@agex-ts/world": minor
---

**A durable, shared inbox:** `store.inbox(session)` and `ws.inbox()` keep a session's notes in the store's KV, outside every branch, so every tab and worker on the store shares them and they outlive a reload; deliveries are leased (beats, and Web Locks where there are any), so a note a closed tab held is delivered again. Notes gain random ids, `put({ifAbsent})`, `event` notes, images and `inbox.wait()`, and an `InboxStore` seam takes a backend of your own. Breaking: the inbox is async throughout (`await inbox.put(...)`), as are a turn's `collect` and its sources, and `answerNotes`.
