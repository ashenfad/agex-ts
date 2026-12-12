---
"@agex-ts/world": patch
---

Added `runFire()`, `fireId()` and `recoverFires()` for host-triggered scheduled calls. Occurrences share durable claims, guard scratch changes at landing and retry buffered alerts by id after a restart.
