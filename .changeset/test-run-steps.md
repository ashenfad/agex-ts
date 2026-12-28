---
"@agex-ts/world": minor
---

**A test run takes several commands.** `ws-env run --copy-live sh -c 'COMMAND && COMMAND'` runs them on the same test data, so an agent can write a row and then look for it. `sh FILE` and a script on stdin work too, and `bash` is the same. In a test run, code reaches the session's own service as `services.get('NAME', …)` with no link. Where `/tmp` is a scratch folder it is always there: writing to it failed until something made it.
