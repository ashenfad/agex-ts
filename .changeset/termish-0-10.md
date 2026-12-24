---
"@agex-ts/world": minor
---

**Upgrade to `@agex-ts/termish` 0.10.0.** Scripts in workspace terminals can assign variables (`NAME=value`), capture a command's output as a whole argument or value (`f=$(ls *.txt | head -1)`), nest `for` loops and use `date -d`. The terminal's description teaches them.

**Breaking: `diff` exits 1 when files differ and 2 on an error,** as GNU's does. It exited 0 for a difference. A terminal call or schedule that ends with a `diff` that finds a difference now fails with exit code 1, with the diff in its output.

`xargs` and `find -exec` keep the output of a command that fails.
