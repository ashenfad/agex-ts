---
"@agex-ts/world": minor
---

**Breaking: `CallTable.unsay(runs)` replaces `cancel({ runs, quiet: true })`:** `cancel` keeps `scopes` and `stop` for stopping a turn's calls, and an edit that cuts turns unsays their runs.
