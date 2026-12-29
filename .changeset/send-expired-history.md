---
"@agex-ts/kvsql": minor
"@agex-ts/world": minor
"agex-ts": minor
---

**On `@agex-ts/kvgit` 0.7:** a session with expired history can be sent to a store that has none of it. Its expired commits arrive as their log entries, and a store that has them whole keeps what they held, so each device can call `store.expire` on its own schedule. Update every device before one of them does: kvgit before 0.7 refuses such a transfer. An app that imports kvgit itself moves to 0.7 with these packages, so one copy is installed.
