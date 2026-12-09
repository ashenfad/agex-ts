---
"@agex-ts/world": minor
---

**Breaking: `turn.deliver()` is the apart delivery:** `deliverApart` is renamed, and the `deliver(result)` that appended notes to a tool result is gone (`turn.collect()` and `inbox.render(notes)` place notes yourself).

**Breaking: the turn counts what the model has not been sent:** `turn.collect()`, and so `deliver` and `opening`, counts the person's notes as `turn.unsent` until `turn.sending()`, which the loop calls before each model request; `Toolset.unread` and `Toolset.read` are gone.

**Breaking: `calls: 'fork'` detaches by default:** after `DETACH_GRACE`, unless `detach: false`. A toolset listens to the helper's inbox, else the attached table's, else, where it needs one, `ws.inbox()`, and attaches an in-memory call table for its forked or detached calls when none is attached.
