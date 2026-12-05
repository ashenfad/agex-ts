---
"@agex-ts/world": minor
---

**Ask a delegate still working:** a `resume` while the child's run is in flight goes into that run as a note in the inbox the helper keeps for the child (`sessions.inbox(name)`, passed to the runner as `RunOptions.inbox`), and the ask returns the job; a follow-up the run never read starts the next run of the same job, and its answer folds in every answer the caller hasn't heard. `Job` gains `asks` and `answerKept`: a cancel leaves follow-ups unanswered and keeps an earlier unheard answer. Breaking: a resume of a running delegate no longer refuses, and a runner must read from `RunOptions.inbox` (the conformance `OpenOptions.inbox` hands it to a delegate's harness session).
