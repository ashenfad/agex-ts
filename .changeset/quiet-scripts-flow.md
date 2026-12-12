---
"@agex-ts/world": minor
"agex-ts": minor
---

Added scheduled terminal calls with pipefail and fresh TypeScript workers that receive stdin and arguments and return an exit status.

**Breaking shell changes** from [termish 0.5.0](https://github.com/ashenfad/termish/releases/tag/v0.5.0) also apply to ordinary terminals. `find` now includes its starting path. Use `-mindepth 1` to list only descendants. The parser rejects unterminated quotes, `;;` and `<<<`.
