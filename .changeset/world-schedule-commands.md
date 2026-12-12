---
"@agex-ts/world": patch
---

Added opt-in `scheduleCommands()` for `ws-at` and `ws-cron`, including disposable command tests. Hosts can pass `inboxAlerts(ws.inbox())` to `runFire` and `recoverFires` for durable, held wake notes. Delegated sessions retain their scheduling restriction across reopens.
