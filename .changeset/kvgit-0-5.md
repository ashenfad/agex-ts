---
"@agex-ts/world": minor
"@agex-ts/kvsql": minor
"agex-ts": minor
---

**On `@agex-ts/kvgit` 0.5:** kvgit now comes from [its own repository](https://github.com/ashenfad/kvgit), on one Rust core shared with Python's kvgit, and these packages depend on `^0.5.0`; an app that imports kvgit itself moves to 0.5 with them, so one copy is installed. Breaking for GitHub sync: kvgit 0.5 writes its pack format 2, and a device on an earlier version leaves a branch written that way alone.
