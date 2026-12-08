---
"agex-ts": minor
---

**A session records its calls:** over a workspace with no call table, it attaches its own (shared with its `sessions` helper, detached on `close()`), and every `terminal` and `run_ts` call, and every call of one of your tools that has a `summary`, is a row in it.
