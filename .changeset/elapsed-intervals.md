---
"@agex-ts/world": minor
---

**Breaking: `ws-cron add --every` counts from creation, not the clock:** `--every 5m` at 09:02 first runs at 09:07, and any interval of at least a minute works, such as `7m` or `90m`. It is stored as `@every 5m`. Files that already hold five cron fields or a macro run as before. To follow the clock, give those fields: `'*/5 * * * *'` or `@daily`.

`ScheduleSpec` gains `every` and `resumed`. Resuming or adopting an `@every` schedule keeps its `since` and writes `resumed=`, so `adoptSchedule` no longer moves `since` for one.
