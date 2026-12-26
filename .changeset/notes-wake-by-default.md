---
"@agex-ts/world": minor
---

**`ws-sessions send` starts a turn in an idle recipient by default,** where the host passes `ToolOptions.wakePeer`. An agent passes `--no-wake` to leave a note for the recipient's next turn instead. This replaces `--wake`, which 0.14.0 added and which is now refused. Nothing changes for a host without `wakePeer`.
