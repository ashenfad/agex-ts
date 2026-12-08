---
"@agex-ts/world": minor
---

**A row for every long call:** `new Toolset(ws, opts)` records each `terminal` and `run_ts` call, and each call of an `extra` tool with a `summary(args)`, in the attached call table, so killing a row stops just that call (`ws.interrupt({ call })`, and an embedder tool's `signal`). The new `wsPs` command lets the model list the calls, read one's result and stop one (`ws-ps`, `ws-ps out ID`, `ws-ps kill ID`).
