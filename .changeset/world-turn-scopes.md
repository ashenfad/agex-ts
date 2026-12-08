---
"@agex-ts/world": minor
---

**Turn scopes:** every turn attempt has a `scope`, and a call table attached with `ws.attachCalls(table)` records each call's scope and run (`ws.turnForCall()`, with `turn.bind` naming a late run). `calls.cancel({scopes, runs, quiet})` stops those calls and closes their scopes, so a call still on its way throws `ScopeClosedError`; a turn that ends cancelled or interrupted closes its own. A quiet cancel unsays the calls besides, withdrawing their pending notes.
