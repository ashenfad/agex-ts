---
"@agex-ts/world": minor
---

**A session can have scratch folders, whose files are never saved.** `store.open(id, { scratch: ['tmp/'] })` keeps what is written in any folder named `tmp` in memory while the workspace is open, 256 MB at most, and out of every commit. A bundle rebuilt thirty times no longer leaves thirty copies in the session's history. A call run in the background shares its session's scratch files; a fork inherits the setting and starts without them. `WorkspaceSettings` gains `scratch`, and a `KeyWriter`'s `set` may return a promise.
