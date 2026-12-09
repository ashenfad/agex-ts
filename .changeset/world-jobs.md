---
"@agex-ts/world": minor
---

**`jobs(table)` lists a session's jobs from its call table alone:** as `Sessions.list()` does, for a host reading `store.calls(session)` with no workspace open; `{ unsaid: true }` keeps the children an edit unsaid too.

**A job's `touched` counts from its latest run's end too:** the later of the child's last ask, pin or un-pin and that end, as the retention sweep measures idle time.
