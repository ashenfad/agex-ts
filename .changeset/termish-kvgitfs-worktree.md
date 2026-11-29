---
"@agex-ts/termish": minor
---

**Breaking: `KvgitFS` takes a kvgit `Worktree`:** a worktree whose repository's codec is `fileRecordCodec`, or `polymorphicCodec` to keep other values beside the files; `.worktree` replaces `.staged`, since `Staged` left `@agex-ts/kvgit` with 0.5.
