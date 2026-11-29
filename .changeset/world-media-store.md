---
"@agex-ts/world": minor
---

**A media store:** `store.media` keeps bytes once per store by their SHA-256 (`put`, `get`, `has`, `delete`, `list`), outside every session's history, and `sweep(keep, { minAge })` removes what `keep` lacks past a minimum age (an hour by default); for the full images a run record will refer to instead of holding them.
