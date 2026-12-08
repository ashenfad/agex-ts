---
"@agex-ts/world": minor
---

**Conformance at nontainer 0.21.1:** the harness corpus has 24 scenarios, adding a cancel that stops the turn's own delegates and a checkout that unsays the delegates of the turns it cuts. A checkout act now quietly cancels the cut turns' runs, and `DelegateExp` reads `killed` and `unsaid`.
