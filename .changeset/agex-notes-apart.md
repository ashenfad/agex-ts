---
"agex-ts": minor
---

**Notes apart from tool results:** a note queued mid-turn, or a delegate's answer, now reaches the model in a user message after the round's tool results rather than inside one, where a model can read a person's words as the tool's output, or as an injection. A note that lands as the run finishes waits for the next turn. Breaking: `ScriptedProvider` passes a script each part sent as `[role, text]`, and `texts` is now `sent`.
