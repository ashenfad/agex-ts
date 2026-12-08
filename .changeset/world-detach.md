---
"@agex-ts/world": minor
---

**Detach for calls that hold no workspace:** with `detach` and an `inbox`, a call of a `detachable` tool comes back as a stand-in once a note from the person has waited the grace window, runs on (its row marked `detached` from then), and puts a note in the inbox when it ends, with its result and images. A `sessions` wait gives the turn back early on such a note, a stop or `waitLimit`; `wakes` tells the agent to end its turn rather than wait, and `unread`/`read` count a note delivered with one result as waiting until the model is sent it.
