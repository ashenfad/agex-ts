---
"agex-ts": minor
---

**Delegates on the world's call table:** a session's helper takes the session's inbox, where each delegate's answer comes back as a note, and a delegate reads follow-ups from its own `ws.inbox()`. Helpers agent code runs collect their answers so the caller's model never reads them, and a stopped one reads `killed`.
