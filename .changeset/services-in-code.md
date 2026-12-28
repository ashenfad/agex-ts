---
"@agex-ts/world": minor
---

**Code can call another session's app.** `ws-service use SESSION:shared/NAME` links a service under a local name, kept in `ws-services.toml` as nontainer keeps it, and `services.get('NAME', '/api/PATH', { params })`, `post`, `put`, `patch` and `delete` from `'host'` call it in `run_ts`, `run-ts` scripts and handlers. A status outside 200 to 299 throws `services.ServiceError` with its `status`. `ws-service ls`, `refresh` and `remove` manage the links. In `ws-env run` the same code uses test data. A handler's calls use its own session's links and share the first call's deadline and budget, and a `services.sessions` function is given the session that asks. `ToolOptions.services` grants it with the command, so a profile can no longer have a `services` of its own beside it. Also new: `hostObjects` for one `runCode` or `terminal` call, and `HostCall.signal`, which aborts when the run that made a call ends.
