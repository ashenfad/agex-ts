---
"@agex-ts/world": patch
---

**`ws-git merge SESSION` brings everything git would after going back.** After a checkout past an earlier merge, by the agent or by `ws.checkout`, it left out the work merged before, which `ws-git diff SESSION` still listed. Merging again after `merge --abort` now gives the same conflict again, and popping a stash again brings its change: it used to bring nothing and drop the stash. Merging a session that went back past a merge of your work keeps your work, where it used to delete it. A merge with nothing new to bring prints `Already up to date.` Needs `@agex-ts/kvgit` 0.6.1.
