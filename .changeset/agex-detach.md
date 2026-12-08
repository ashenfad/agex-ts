---
"agex-ts": minor
---

**Detached calls in the loop:** `toolOptions: { detach, wakes, waitLimit }` reach the session's tools, which listen to its inbox; a note delivered with one call's result detaches the round's later calls until the next request goes out, and `close()` waits for detached calls to end.
