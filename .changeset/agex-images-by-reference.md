---
"agex-ts": minor
---

**Images by reference:** with `SessionOptions.media` (`{ thumbnail }`, and the store's `media` by default), a tool's image is kept in the run record as the smaller copy the host's encoder makes, with a `ref` to the full image in the media store; the model is sent the full image while the store has it and the smaller copy after, and any session reads references. A record's `ref` is optional, so its format stays 1 and older readers see the smaller copy.
