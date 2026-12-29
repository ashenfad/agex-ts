---
"@agex-ts/world": patch
---

**`ws-git diff SESSION` lists what `ws-git merge SESSION` brings.** After a checkout past an earlier merge, the diff also listed that merge's files, which the next merge leaves out. Both now name those files and the checkout that takes them, and so does a merge made again after `merge --abort`. `ws-git stash pop` keeps the stash when the pop brings nothing: popping again after an abort dropped it without bringing its work back. A merge with nothing new to bring prints `Already up to date.`
