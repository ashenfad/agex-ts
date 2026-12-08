---
"agex-ts": patch
---

**A known gap in the harness corpus:** `agexHarness.knownGaps` names the checks agex-ts fails at nontainer 0.21.1, where a cancelled turn doesn't yet stop the delegates it asked, and the corpus test requires exactly those to fail.
