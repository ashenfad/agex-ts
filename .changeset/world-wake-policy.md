---
"@agex-ts/world": minor
---

**The wake policy:** `Wake` decides what a session does once a turn ends. A principal note starts the next turn, answers and events wake it within a budget, and a stopped turn stays stopped. `wake.take` hands a turn what is waiting as its own message, and `untilSettled` runs on it.
