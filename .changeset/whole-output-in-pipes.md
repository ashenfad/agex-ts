---
"@agex-ts/world": minor
---

**A pipe or a file gets everything `run-ts` prints.** `run-ts big.ts | wc -l` and `run-ts big.ts > out.csv` used to pass on only the first 32,000 characters, exit 0, and leave whatever read them to work with part of the data. Now only what the terminal itself returns is cut to `maxObservation`, and `truncated` says so. One value longer than 50,000 characters, such as a large JSON array, prints whole too. `ws-env run` passes on a command's whole output too. A script that prints more than 32 million characters fails and says why.
