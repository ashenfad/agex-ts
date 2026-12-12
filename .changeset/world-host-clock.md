---
"@agex-ts/world": patch
---

Added a host-driven `Scheduler` for open workspaces. Ticks reconcile committed schedules, catch up from a shared heartbeat, cap concurrent commands and signal new or recovered inbox notes. Hosts can share a `hold` policy with `scheduleCommands` and `runFire`.
