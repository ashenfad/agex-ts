---
"@agex-ts/world": patch
---

**`ws-git ls [-r] <ref> [<dir>]` lists the files at a state:** another session, one of its commits, a tag, or its conversation under `.trace`. `ls-tree` is an alias. A listing reads names, not files. The terminal's description shows `ws-git ls -r SESSION` beside `ws-git show SESSION:PATH`.

A merge refused over uncommitted work now says that `ws-git checkout` also discards uncommitted files that schedules wrote.
