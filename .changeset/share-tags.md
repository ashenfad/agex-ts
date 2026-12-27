---
"@agex-ts/world": minor
---

**Another session's `ws-git` tag works in `checkout`.** `ws-git checkout SESSION@TAG -- PATHS` was refused, though `ws-git show SESSION@TAG:PATH` worked. `ws.checkout`, `ws.cherryPick` and `ws.resolveRef` take the spelling too. A tag can also be read later on the command line that made it.

**`ws-git diff` takes one state of another session,** as `SESSION@COMMIT` or `SESSION@TAG`. It shows what a checkout of that state would change.

**A refused name that is another session's tag says so,** with the spelling that works. `ws-git tag NAME` now prints that spelling, where it used to print nothing, and refuses the name of a session: such a tag hid the session from `show`, `checkout` and other commands.
