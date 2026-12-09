---
"@agex-ts/world": minor
---

**The harness corpus covers calls in the background (tier 6):** a harness with the `detach` capability is checked on a call spoken over, a held change, a stopped call, a call that ends after its turn, and a checkout that cuts one. The runner holds such a call open with a `gate` command until the script ends it (`call_ends`, `stop_call`), events can be acts between turns, a turn can be `woken`, and `Expect.calls` checks each call's row and end note (`END_NOTE`, `HELD_LINE`).
