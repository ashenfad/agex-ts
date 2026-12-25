---
"@agex-ts/world": minor
---

**Agents can find other sessions and leave them notes.** `ToolOptions` takes `sessionDirectory`, which offers `ws-sessions directory`, and `sendTo`, which offers `ws-sessions send SESSION "note"`. The host picks the sessions for each, and is asked again at every command. A note opens the recipient's next turn and starts none. Delegates and forks get neither grant. A scheduled run can be allowed to list sessions with `scheduledDirectory`, and never to send.

**`ws-git tag --store` lists the store tags,** newest first, with the `title` in each tag's info. An agent can now find what a host published as well as read it.

**Inbox notes can be `passive`.** A passive event waits for a turn something else starts: `Wake` and `inbox.wait()` pass it over.
