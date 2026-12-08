---
"@agex-ts/world": minor
---

**The helper attaches its own table:** a `Sessions` built without `calls` attaches its table to the workspace when none is attached (`ws.attachCalls`) and takes it off as it closes, so a turn that ends cancelled stops the delegates it asked.
