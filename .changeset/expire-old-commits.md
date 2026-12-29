---
"@agex-ts/world": minor
---

**`store.expire({ olderThan })` removes what old commits held and keeps the commits,** so a long-lived session stops growing without losing its log. Every state from the last `olderThan` seconds stays, and so does what sessions, tags, `ws-git`, stashes and delegates point at. `keep` adds commits of your own. What isn't a session's, such as `@agex-ts/kvsql` databases, keeps its whole history. Nothing calls it for you, and it can't be undone.

An expired commit reads `(expired)` in `ws-git log`. `ws-git show` gives its message and paths, and opening, restoring or forking it throws `CommitExpiredError`.

**This needs kvgit 0.6.** The first commit to expire marks the store, and kvgit before 0.6 then refuses to open it: upgrade everything that uses the store first.
