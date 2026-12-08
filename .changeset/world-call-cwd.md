---
"@agex-ts/world": minor
---

**Breaking: nothing keeps a working directory between calls.** Every `terminal` and `runCode` call starts at the root or in its `cwd` (`ws.terminal(script, {cwd})`, `ws.runCode(code, {cwd})`, and a `cwd` argument on the agent's `terminal` and `run_ts`); a `cd` lasts for that call, `result.cwd` says where it ended, and the tool result says so when a call ends elsewhere. A reopen, a fork and a checkout start at the root, and commits no longer hold a cwd: the `__cwd__` key older commits hold is ignored, and `WorldFS` loses `persistCwd`.
