---
"@agex-ts/world": minor
---

**An agent can call another session's app.** An app's routes are modules `app/api/NAME.js` that export `GET(request)`, `POST(request)` and so on, and return a `Response`. A session offers some of them by listing them in `shared/NAME/service.toml`, and `ws-service call SESSION:shared/NAME GET /api/NAME` gets the JSON answer. The app's own committed code answers with its own data, and no agent wakes. A host grants this with `ToolOptions.services`, which says whose services may be called and opens the session that answers. `ws-sessions directory` then lists each offer's routes.
