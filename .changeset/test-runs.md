---
"@agex-ts/world": minor
---

**An agent can try a command on test data.** `ws-env run [--copy-live] COMMAND` runs one terminal command on a throwaway copy of the session, uncommitted edits included, and discards its changes to files and data. Test data starts empty, or as a copy of the live data with `--copy-live`. Services called in the run use test data too, and a session can call its own there. A host grants it with `ToolOptions.environment`, whose `profile` gives each run its resources through an `EnvironmentScope`, as nontainer's does. A failed `ws-service call` now names the guide to read, and `ServiceCall.test` marks calls made in a test run.
