---
"@agex-ts/world": minor
"agex-ts": patch
---

**Breaking changes for wake hosts.** `new Wake()` is unbounded and `WAKE_BUDGET`, `budget` and `left` use `null` for that state. Use `new Wake(10)` to retain the previous cap. Delegate loops still default to ten wakes. Await `wake.ended(status, { toolCalls })` after each turn. A woken `take` holds its own attempt until then. Handle the new `notYet` decision using its epoch-millisecond `at` and check `spent.reason` for budget exhaustion or repeated failures.

Schedule notes wait for turn opening. The inbox groups recent fire texts and images by origin and records each fire atomically. The default retention window after settlement or withdrawal increases to seven days. Custom inbox stores must support replacement of note bodies and receipt rows without bodies. The agent also includes held notes before a new prompt and retries failed wake openings with a warning about prior tool calls.
