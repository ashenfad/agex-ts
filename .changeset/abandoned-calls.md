---
"@agex-ts/world": patch
---

In Node, code that ends without waiting for a call to the host no longer ends its worker when it made the call through an async function, its own or a stub's. The next run failed with "the kernel's worker failed: the run ended before this call was answered", and what code kept between runs was lost.
