---
"@agex-ts/world": patch
---

Recheck host holds after claiming a scheduled run so a concurrent pause can stop it before execution. A held one-shot stays eligible through its late window.
