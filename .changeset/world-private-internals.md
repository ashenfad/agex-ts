---
"@agex-ts/world": minor
---

**Breaking: the inbox's and call table's internal steps are private:** `Inbox.claim`, `requeue`, `recover`, `withdrawAll`, `renew`, `state` and `attempt`, `CallTable.lease` and `bindRun`, `LiveCall.bind`, `release`, `decide`, `moved`, `kill`, `wait` and `interruptAgain`, and the inbox's `frame` as a property; `Inbox.shared(kv, name)` is `new Inbox({ store: new KvInboxStore(kv, name) })`, and `CallTable.child(name)` is `(await table.children()).get(name)`.

**Breaking: names nothing used are gone:** `LiveCall.done` and `table`, `CallTable.orphanAfter`, and the `DONE_TTL`, `MAX_HOLD`, `MAX_ID_LENGTH`, `KEEP`, `POLL_EVERY`, `MAX_SUMMARY`, `Verdict` and `Lease` exports.

**Breaking: `ws.turn(runId, { sources })` and `Inbox.deliverNow` are gone:** notes reach a turn through its inbox.
