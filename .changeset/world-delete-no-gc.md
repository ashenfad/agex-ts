---
"@agex-ts/world": minor
---

**Breaking: deletes no longer collect.** `store.delete`, `store.tags.delete` and `ws.tags.delete` drop names only; `store.clean()` collects what they leave. `store.delete` and `CallTable.sweep` lose `minAge`.
