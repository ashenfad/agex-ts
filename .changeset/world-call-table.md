---
"@agex-ts/world": minor
---

**The call table:** `store.calls(session)` (or `new CallTable()` in memory) keeps a row per call a loop records with `start`, shared by every tab on the store. Another tab can list, wait for and kill a call, and a call whose tab closed is found lost by its lease (beats, or Web Locks at once) and told of once in the session's inbox. Notes gain a `call` field, and a call's note is framed as the workspace reporting on its own tool calls.
