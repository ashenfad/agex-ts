---
"@agex-ts/world": patch
---

**The harness corpus covers schedule notes:** the runner queues them with the `schedule_wake` and `schedule_failure` events, so a harness must open its next turn with them. The `ws-wake` frame now quotes the schedule and command in single quotes, as nontainer does.
