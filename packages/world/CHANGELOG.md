# @agex-ts/world

## 0.23.3

### Patch Changes

- 802ff19: Added revocable `runTsHosts` for direct `run_ts` calls, including scratch calls, scoped to one toolset.

## 0.23.2

### Patch Changes

- 2708721: Guide agents to batch independent commands, use search results to choose focused follow-up reads, and verify summary details after a fold. Replace the one-call limit with guidance on ordered edits, testing TypeScript modules and collecting delegate work. Require Termish 0.10.1 so repeated grep include and exclude filters all apply.

## 0.23.1

### Patch Changes

- 88e4546: Fixed workspace imports and service checks missing later names in declarations such as `export const a = 1, b = 2`.

## 0.23.0

### Minor Changes

- f67cefe: **A host's own tool can work on the session as `run_ts` does.** A tool with `writes: true` gets the workspace to work on (`CallOptions.ws`) and runs where `terminal` and `run_ts` calls run: with `calls: 'fork'`, on a scratch session that lands when it ends, so it can go on in the background. What it changed is one commit under its name. Give it a `summary`, since its calls are recorded.

### Patch Changes

- **Stopping a terminal call stops the code its command runs.** When one of a host's own commands called `ws.runCode`, `ws.interrupt()` or a kill reached the command and left the code running until it ended or timed out.

## 0.22.0

### Minor Changes

- 6b902e8: **A pipe or a file gets everything `run-ts` prints.** `run-ts big.ts | wc -l` and `run-ts big.ts > out.csv` used to pass on only the first 32,000 characters, exit 0, and leave whatever read them to work with part of the data. Now only what the terminal itself returns is cut to `maxObservation`, and `truncated` says so. One value longer than 50,000 characters, such as a large JSON array, prints whole too. `ws-env run` passes on a command's whole output too. A script that prints more than 32 million characters fails and says why.

## 0.21.0

### Minor Changes

- 058d38e: **On `@agex-ts/kvgit` 0.7:** a session with expired history can be sent to a store that has none of it. Its expired commits arrive as their log entries, and a store that has them whole keeps what they held, so each device can call `store.expire` on its own schedule. Update every device before one of them does: kvgit before 0.7 refuses such a transfer. An app that imports kvgit itself moves to 0.7 with these packages, so one copy is installed.

## 0.20.0

### Minor Changes

- 20cfde8: **`store.expire({ olderThan })` removes what old commits held and keeps the commits,** so a long-lived session stops growing without losing its log. Every state from the last `olderThan` seconds stays, and so does what sessions, tags, `ws-git`, stashes and delegates point at. `keep` adds commits of your own. What isn't a session's, such as `@agex-ts/kvsql` databases, keeps its whole history. Nothing calls it for you, and it can't be undone.

  An expired commit reads `(expired)` in `ws-git log`. `ws-git show` gives its message and paths, and opening, restoring or forking it throws `CommitExpiredError`.

  **This needs kvgit 0.6.** The first commit to expire marks the store, and kvgit before 0.6 then refuses to open it: upgrade everything that uses the store first.

- 20cfde8: **On `@agex-ts/kvgit` 0.6,** which reads stores whose old commits have expired. An app that imports kvgit itself moves to 0.6 with these packages, so one copy is installed.

### Patch Changes

- 159fcf1: **`ws-git merge SESSION` brings everything git would after going back.** After a checkout past an earlier merge, by the agent or by `ws.checkout`, it left out the work merged before, which `ws-git diff SESSION` still listed. Merging again after `merge --abort` now gives the same conflict again, and popping a stash again brings its change: it used to bring nothing and drop the stash. Merging a session that went back past a merge of your work keeps your work, where it used to delete it. A merge with nothing new to bring prints `Already up to date.` Needs `@agex-ts/kvgit` 0.6.1.

## 0.19.0

### Minor Changes

- b0ee9e7: **An agent can call another session's app.** An app's routes are modules `app/api/NAME.js` that export `GET(request)`, `POST(request)` and so on, and return a `Response`. A session offers some of them by listing them in `shared/NAME/service.toml`, and `ws-service call SESSION:shared/NAME GET /api/NAME` gets the JSON answer. The app's own committed code answers with its own data, and no agent wakes. A host grants this with `ToolOptions.services`, which says whose services may be called and opens the session that answers. `ws-sessions directory` then lists each offer's routes.
- c09fe43: **Code can call another session's app.** `ws-service use SESSION:shared/NAME` links a service under a local name, kept in `ws-services.toml` as nontainer keeps it, and `services.get('NAME', '/api/PATH', { params })`, `post`, `put`, `patch` and `delete` from `'host'` call it in `run_ts`, `run-ts` scripts and handlers. A status outside 200 to 299 throws `services.ServiceError` with its `status`. `ws-service ls`, `refresh` and `remove` manage the links. In `ws-env run` the same code uses test data. A handler's calls use its own session's links and share the first call's deadline and budget, and a `services.sessions` function is given the session that asks. `ToolOptions.services` grants it with the command, so a profile can no longer have a `services` of its own beside it. Also new: `hostObjects` for one `runCode` or `terminal` call, and `HostCall.signal`, which aborts when the run that made a call ends.
- 8f8df1d: **An agent can try a command on test data.** `ws-env run [--copy-live] COMMAND` runs one terminal command on a throwaway copy of the session, uncommitted edits included, and discards its changes to files and data. Test data starts empty, or as a copy of the live data with `--copy-live`. Services called in the run use test data too, and a session can call its own there. A host grants it with `ToolOptions.environment`, whose `profile` gives each run its resources through an `EnvironmentScope`, as nontainer's does. A failed `ws-service call` now names the guide to read, and `ServiceCall.test` marks calls made in a test run.
- afded2f: **A test run takes several commands.** `ws-env run --copy-live sh -c 'COMMAND && COMMAND'` runs them on the same test data, so an agent can write a row and then look for it. `sh FILE` and a script on stdin work too, and `bash` is the same. In a test run, code reaches the session's own service as `services.get('NAME', …)` with no link. Where `/tmp` is a scratch folder it is always there: writing to it failed until something made it.

### Patch Changes

- 8f65a83: In Node, code that ends without waiting for a call to the host no longer ends its worker when it made the call through an async function, its own or a stub's. The next run failed with "the kernel's worker failed: the run ended before this call was answered", and what code kept between runs was lost.

## 0.18.0

### Minor Changes

- dfce555: **A session can have scratch folders, whose files are never saved.** `store.open(id, { scratch: ['tmp/'] })` keeps what is written in any folder named `tmp` in memory while the workspace is open, 256 MB at most, and out of every commit. A bundle rebuilt thirty times no longer leaves thirty copies in the session's history. A call run in the background shares its session's scratch files; a fork inherits the setting and starts without them. `WorkspaceSettings` gains `scratch`, and a `KeyWriter`'s `set` may return a promise.

## 0.17.0

### Minor Changes

- 213864c: **`ws-sessions directory` lists what each session offers.** A session offers a folder `shared/NAME/` by committing an `ABOUT.md` in it. Each is listed under its session as `SESSION:shared/NAME` with a one-line summary, and `--json` and `--jsonl` rows gain `offers`. Nothing outside `shared/` counts, so a copy in an app isn't taken for its source.

## 0.16.0

### Minor Changes

- 802df3f: **Another session's `ws-git` tag works in `checkout`.** `ws-git checkout SESSION@TAG -- PATHS` was refused, though `ws-git show SESSION@TAG:PATH` worked. `ws.checkout`, `ws.cherryPick` and `ws.resolveRef` take the spelling too. A tag can also be read later on the command line that made it.

  **`ws-git diff` takes one state of another session,** as `SESSION@COMMIT` or `SESSION@TAG`. It shows what a checkout of that state would change.

  **A refused name that is another session's tag says so,** with the spelling that works. `ws-git tag NAME` now prints that spelling, where it used to print nothing, and refuses the name of a session: such a tag hid the session from `show`, `checkout` and other commands.

## 0.15.0

### Minor Changes

- 60b5125: **`ws-sessions send` starts a turn in an idle recipient by default,** where the host passes `ToolOptions.wakePeer`. An agent passes `--no-wake` to leave a note for the recipient's next turn instead. This replaces `--wake`, which 0.14.0 added and which is now refused. Nothing changes for a host without `wakePeer`.

## 0.14.0

### Minor Changes

- 9cba39e: **A note from another session reaches one at work.** A turn already running reads a `ws-sessions send` note with its next tool result, where it used to wait for the next turn.

  **`ws-sessions send --wake` asks for a turn in the recipient.** A host allows it with `ToolOptions.wakePeer`, which starts the turn and says whether one is running, starting or has to wait. The turn counts against the recipient's own limit on automatic turns.

  **A `passive` note is no longer held.** `inbox.put` with `passive: true` can reach a running turn at a tool result. Add `hold: true` to keep it for the next turn. `turn.opening({ woken: false })` takes every pending event as well as held notes.

### Patch Changes

- c48c4cc: A call table closed while it was checking its calls no longer renews their leases once more, so another table finds those calls lost on time.

## 0.13.0

### Minor Changes

- cfc4247: **Agents can find other sessions and leave them notes.** `ToolOptions` takes `sessionDirectory`, which offers `ws-sessions directory`, and `sendTo`, which offers `ws-sessions send SESSION "note"`. The host picks the sessions for each, and is asked again at every command. A note opens the recipient's next turn and starts none. Delegates and forks get neither grant. A scheduled run can be allowed to list sessions with `scheduledDirectory`, and never to send.

  **`ws-git tag --store` lists the store tags,** newest first, with the `title` in each tag's info. An agent can now find what a host published as well as read it.

  **Inbox notes can be `passive`.** A passive event waits for a turn something else starts: `Wake` and `inbox.wait()` pass it over.

## 0.12.0

### Minor Changes

- 116815f: **Upgrade to `@agex-ts/termish` 0.10.0.** Scripts in workspace terminals can assign variables (`NAME=value`), capture a command's output as a whole argument or value (`f=$(ls *.txt | head -1)`), nest `for` loops and use `date -d`. The terminal's description teaches the first three.

  **Breaking: `diff` exits 1 when files differ and 2 on an error,** as GNU's does. It exited 0 for a difference. A terminal call or schedule that ends with a `diff` that finds a difference now fails with exit code 1, with the diff in its output.

  `xargs` and `find -exec` keep the output of a command that fails.

## 0.11.0

### Minor Changes

- 8a8b5ed: **Breaking: `ws-cron add --every` counts from creation, not the clock:** `--every 5m` at 09:02 first runs at 09:07, and any interval of at least a minute works, such as `7m` or `90m`. It is stored as `@every 5m`. Files that already hold five cron fields or a macro run as before. To follow the clock, give those fields: `'*/5 * * * *'` or `@daily`.

  `ScheduleSpec` gains `every` and `resumed`. Resuming or adopting an `@every` schedule keeps its `since` and writes `resumed=`, so `adoptSchedule` no longer moves `since` for one.

### Patch Changes

- d98ff8a: **The harness corpus covers schedule notes:** the runner queues them with the `schedule_wake` and `schedule_failure` events, so a harness must open its next turn with them. The `ws-wake` frame now quotes the schedule and command in single quotes, as nontainer does.
- 746a0a4: **`ws-git ls [-r] <ref> [<dir>]` lists the files at a state:** another session, one of its commits, a tag, or its conversation under `.trace`. `ls-tree` is an alias. A listing reads names, not files. The terminal's description shows `ws-git ls -r SESSION` beside `ws-git show SESSION:PATH`.

  A merge refused over uncommitted work now says that `ws-git checkout` also discards uncommitted files that schedules wrote.

## 0.10.2

### Patch Changes

- 8f066cc: Set `profile.code.worker.factory` to run the world's code worker over a host-managed transport. The package exports the handle, factory and message types.

## 0.10.1

### Patch Changes

- Upgrade to `@agex-ts/termish` 0.6.0 for shell conditionals, bounded `for` loops and `find -prune` in workspace terminals.

## 0.10.0

### Minor Changes

- 50cac60: Hosts can opt into scheduled delegation with `scheduledRunner`. Reports are delivered with the schedule note. Previews receive no grant.
- 8ffbaf0: Choose `toolOptions.sessionsInterface: 'terminal'` with sessions enabled to delegate through `ws-sessions`. Use `--allow-nothing` for quiet checks, `--raw` for pipelines and `--json` for answer or job records. Only answered and quiet results exit successfully. The separate tool remains the default. Host commands provided in `terminalCommands` stay local to the toolset.

### Patch Changes

- 748a898: Support an exclusive `--until` time on recurring workspace schedules. Check it when previewing, dispatching and catching up, while allowing a running command to finish.
- be9a702: Keep complete delegate replies for collection and later reads. Inbox and ws-ps previews remain bounded.
- fbaba11: Add `ws-cron next NAME [-n N]` to preview calendar times without running a command. Hide unavailable next runs in listings, order retained history by due time, and show logs in the working schedule's time zone with UTC fallback.
- c9dcac0: Explain the `run-ts` script body, standard input, arguments and exit status in the terminal description and add a runnable pipeline to `run-ts --help`.

## 0.9.1

### Patch Changes

- 8dff0ff: Add `scheduleStatuses(ws, { hold, now })` for a batched view of committed schedules, definition errors, holds, next due times, live runs and retained outcomes with actual start and finish times.
- ec7ce31: Recheck host holds after claiming a scheduled run so a concurrent pause can stop it before execution. A held one-shot stays eligible through its late window.
- f7fd3c4: Run TypeScript in ordinary terminal pipelines with `run-ts`. Agent sessions with the built-in `run_ts` enable it by default. Workspace and toolset callers can opt in with `runTs: true`.

## 0.9.0

### Minor Changes

- cb1d195: **Breaking changes for wake hosts.** `new Wake()` is unbounded and `WAKE_BUDGET`, `budget` and `left` use `null` for that state. Use `new Wake(10)` to retain the previous cap. Delegate loops still default to ten wakes. Await `wake.ended(status, { toolCalls })` after each turn. A woken `take` holds its own attempt until then. Handle the new `notYet` decision using its epoch-millisecond `at` and check `spent.reason` for budget exhaustion or repeated failures.

  Schedule notes wait for turn opening. The inbox groups recent fire texts and images by origin and records each fire atomically. The default retention window after settlement or withdrawal increases to seven days. Custom inbox stores must support replacement of note bodies and receipt rows without bodies. The agent also includes held notes before a new prompt and retries failed wake openings with a warning about prior tool calls.

- 6e7d794: Added scheduled terminal calls with pipefail and fresh TypeScript workers that receive stdin and arguments and return an exit status.

  **Breaking shell changes** from [termish 0.5.0](https://github.com/ashenfad/termish/releases/tag/v0.5.0) also apply to ordinary terminals. `find` now includes its starting path. Use `-mindepth 1` to list only descendants. The parser rejects unterminated quotes, `;;` and `<<<`.

### Patch Changes

- 4450f1e: Added `runFire()`, `fireId()` and `recoverFires()` for host-triggered scheduled calls. Occurrences share durable claims, guard scratch changes at landing and retry buffered alerts by id after a restart.
- fa66f7c: Added `Store.schedules()` to read committed schedule definitions and per-file errors, plus `parseSchedule()` and `adoptSchedule()` to inspect and adopt individual files.
- 3d51b34: Added a host-driven `Scheduler` for open workspaces. Ticks reconcile committed schedules, catch up from a shared heartbeat, cap concurrent commands and signal new or recovered inbox notes. Hosts can share a `hold` policy with `scheduleCommands` and `runFire`.
- 2c43b97: **An adopted call's `onKill` that throws is reported, and the kill stands:** the error no longer escapes the kill or ends the table's watch round. The README shows a coordinator applying a worker's result through `runForked(ws, tool, call, { live })`, with `live.signal` reaching the worker, so a kill and the land agree on which came first.
- bf5e0c6: **`landCall` publishes a change made elsewhere as a call's result:** the claim `runForked` makes, inside a strict `ws.land(base, theirs, { info, expectHead })`, so a winning stop writes nothing, a later one gets `false`, a moved head refuses, and `info` (an operation id) lands on the commit for a retry to find. **`CallLostError`** is thrown for a call whose row was found lost before it claimed its landing.
- 8f8184c: Added opt-in `scheduleCommands()` for `ws-at` and `ws-cron`, including disposable command tests. Hosts can pass `inboxAlerts(ws.inbox())` to `runFire` and `recoverFires` for durable, held wake notes. Delegated sessions retain their scheduling restriction across reopens.

## 0.8.0

### Minor Changes

- fb425db: **The harness corpus covers calls in the background (tier 6):** a harness with the `detach` capability is checked on a call spoken over, a held change, a stopped call, a call that ends after its turn, and a checkout that cuts one. The runner holds such a call open with a `gate` command until the script ends it (`call_ends`, `stop_call`), events can be acts between turns, a turn can be `woken`, and `Expect.calls` checks each call's row and end note (`END_NOTE`, `HELD_LINE`).
- 6fa7a0e: **Breaking: `turn.deliver()` is the apart delivery:** `deliverApart` is renamed, and the `deliver(result)` that appended notes to a tool result is gone (`turn.collect()` and `inbox.render(notes)` place notes yourself).

  **Breaking: the turn counts what the model has not been sent:** `turn.collect()`, and so `deliver` and `opening`, counts the person's notes as `turn.unsent` until `turn.sending()`, which the loop calls before each model request; `Toolset.unread` and `Toolset.read` are gone.

  **Breaking: `calls: 'fork'` detaches by default:** after `DETACH_GRACE`, unless `detach: false`. A toolset listens to the helper's inbox, else the attached table's, else, where it needs one, `ws.inbox()`, and attaches an in-memory call table for its forked or detached calls when none is attached.

- 312b899: **`jobs(table)` lists a session's jobs from its call table alone:** as `Sessions.list()` does, for a host reading `store.calls(session)` with no workspace open; `{ unsaid: true }` keeps the children an edit unsaid too.

  **A job's `touched` counts from its latest run's end too:** the later of the child's last ask, pin or un-pin and that end, as the retention sweep measures idle time.

- 6d3ec27: **Breaking: the inbox's and call table's internal steps are private:** `Inbox.claim`, `requeue`, `recover`, `withdrawAll`, `renew`, `state` and `attempt`, `CallTable.lease` and `bindRun`, `LiveCall.bind`, `release`, `decide`, `moved`, `kill`, `wait` and `interruptAgain`, and the inbox's `frame` as a property; `Inbox.shared(kv, name)` is `new Inbox({ store: new KvInboxStore(kv, name) })`, and `CallTable.child(name)` is `(await table.children()).get(name)`.

  **Breaking: names nothing used are gone:** `LiveCall.done` and `table`, `CallTable.orphanAfter`, and the `DONE_TTL`, `MAX_HOLD`, `MAX_ID_LENGTH`, `KEEP`, `POLL_EVERY`, `MAX_SUMMARY`, `Verdict` and `Lease` exports.

  **Breaking: `ws.turn(runId, { sources })` and `Inbox.deliverNow` are gone:** notes reach a turn through its inbox.

- aebdc57: **Breaking: `CallTable.unsay(runs)` replaces `cancel({ runs, quiet: true })`:** `cancel` keeps `scopes` and `stop` for stopping a turn's calls, and an edit that cuts turns unsays their runs.

### Patch Changes

- 8107e6f: **`calls: 'fork'` detaches by default only where the attached table tells the toolset's inbox:** an unsay takes a detached call's end note back from the table's inbox, so a toolset over a table telling another inbox, or none, keeps its calls to their end unless `detach` is given.

## 0.7.0

### Minor Changes

- eb244a6: **Breaking: deletes no longer collect.** `store.delete`, `store.tags.delete` and `ws.tags.delete` drop names only; `store.clean()` collects what they leave. `store.delete` and `CallTable.sweep` lose `minAge`.

## 0.6.0

### Minor Changes

- 4a796b7: **Breaking: nothing keeps a working directory between calls.** Every `terminal` and `runCode` call starts at the root or in its `cwd` (`ws.terminal(script, {cwd})`, `ws.runCode(code, {cwd})`, and a `cwd` argument on the agent's `terminal` and `run_ts`); a `cd` lasts for that call, `result.cwd` says where it ended, and the tool result says so when a call ends elsewhere. A reopen, a fork and a checkout start at the root, and commits no longer hold a cwd: the `__cwd__` key older commits hold is ignored, and `WorldFS` loses `persistCwd`.
- de3d27c: **A row for every long call:** `new Toolset(ws, opts)` records each `terminal` and `run_ts` call, and each call of an `extra` tool with a `summary(args)`, in the attached call table, so killing a row stops just that call (`ws.interrupt({ call })`, and an embedder tool's `signal`). The new `wsPs` command lets the model list the calls, read one's result and stop one (`ws-ps`, `ws-ps out ID`, `ws-ps kill ID`).
- f0d9b02: **Forked calls detach:** with `calls: 'fork'` and `detach`, a `terminal` or `run_ts` call on a scratch session comes back as a stand-in once the person speaks, as a `detachable` tool's does; when it ends its change lands (or stays held) and the note says which. A forked call now holds the workspace's close until its row records how it ended.
- 4b0fb67: **Detach for calls that hold no workspace:** with `detach` and an `inbox`, a call of a `detachable` tool comes back as a stand-in once a note from the person has waited the grace window, runs on (its row marked `detached` from then), and puts a note in the inbox when it ends, with its result and images. A `sessions` wait gives the turn back early on such a note, a stop or `waitLimit`; `wakes` tells the agent to end its turn rather than wait, and `unread`/`read` count a note delivered with one result as waiting until the model is sent it.
- 71a3f00: **`calls: 'fork'` runs `terminal` and `run_ts` calls on a scratch session:** each call's change lands on the workspace as one commit under its own tool when it ends, so the workspace's queue is free while it runs. A change that no longer applies is held on the scratch session (the result says so, the row reads `held`), a kill drops it, and `ws.interrupt()` doesn't reach it; `ws-git` commands, frozen workspaces, autocommit off and attached trees run in place. `runForked`, `unforkable` and `namesWsGit` serve an embedder's own calls, and `calls.cancel({ scopes, stop: 'forked' })` closes a turn's scopes while stopping only its forked calls.
- 706dba5: **`ws.land(base, theirs, {info, expectHead})` applies work run apart:** the change between two exact states lands on the session as one commit, moving files and cache and leaving its bookkeeping (the agent's git, a view's seed, the conversation, compaction's record, planes) as it is. A file or cache key the session changed differently refuses the whole change (`LandConflictError`), `expectHead` refuses a moved head by the commit's own compare-and-swap (`HeadMovedError`), and a narrowed view's rule holds. **`store.scratch(ref, name)`** opens a writable session whose head is exactly that commit, for the work to run in.
- b9aa324: **A note's image keeps its format:** `NoteImage.format` (`png`, `jpeg`, `gif` or `webp`; `png` when a put leaves it out) is stored with the note, so a detached call's WebP or JPEG captures reach the model as what they are.

## 0.5.0

### Minor Changes

- 618c8ba: **The call table:** `store.calls(session)` (or `new CallTable()` in memory) keeps a row per call a loop records with `start`, shared by every tab on the store. Another tab can list, wait for and kill a call, and a call whose tab closed is found lost by its lease (beats, or Web Locks at once) and told of once in the session's inbox. Notes gain a `call` field, and a call's note is framed as the workspace reporting on its own tool calls.
- 416a235: **`inbox.claim(ids)` claims just those notes,** for a host that delivers one note a turn: the ones still pending come back in a fresh attempt, and every other note stays pending where it stands. A requeued or recovered note now goes back where it stood, behind any note still pending from before it, instead of jumping to the front of the queue.
- 54db6c3: **Conformance at nontainer 0.21.1:** the harness corpus has 24 scenarios, adding a cancel that stops the turn's own delegates and a checkout that unsays the delegates of the turns it cuts. A checkout act now quietly cancels the cut turns' runs, and `DelegateExp` reads `killed` and `unsaid`.
- f5ddca2: **Delegates as rows:** every delegate's run is a row of the call table, so `ws-ps` lists it, a kill or a stop of the turn that asked stops it, and an ask in a stopped turn starts nothing. Each run's answer comes back as one note in the session's inbox, carrying the answer; `collect` reads it and takes the note back, `result` only reads, and `pin` exempts a child from the sweep. Breaking: `Sessions` needs `{inbox}` and its verbs are async; `take`, `wait`, `outstanding`, `answers`, `onAnswer`, `answerNotes`, `keep` and `Sessions.sweep` are gone, `cancelled` is now `killed`, runners read the child's own `ws.inbox()`, and the tool's `keep` is `pin`.
- 75a0c22: **A durable, shared inbox:** `store.inbox(session)` and `ws.inbox()` keep a session's notes in the store's KV, outside every branch, so every tab and worker on the store shares them and they outlive a reload; deliveries are leased (beats, and Web Locks where there are any), so a note a closed tab held is delivered again. Notes gain random ids, `put({ifAbsent})`, `event` notes, images and `inbox.wait()`, and an `InboxStore` seam takes a backend of your own. Breaking: the inbox is async throughout (`await inbox.put(...)`), as are a turn's `collect` and its sources, and `answerNotes`.
- 3c43a5b: **Notes apart from tool results:** `turn.deliverApart()` hands back the notes waiting as a tool result lands, rendered for a user message after the round's results (`render(notes, frame, { marked: false })`), the slot a model reads as someone speaking; `turn.deliver` still appends them for a loop that can't add a message. A person's note is now framed as "NOT part of any tool's output", which fits both places. Breaking for harnesses: the conformance `Clock.next` takes each part sent as `[role, text]` (`Sent`), and a turn can expect `notes_apart`, resynced from nontainer 0.20's corpus.
- 629e21e: **One sweep:** `CallTable.sweep({ idle, spare, minAge })` deletes the scratch sessions held and lost calls left and the branches of idle, unpinned delegates, marking their children `expired`. A child stays while a run is in flight or a turn is reading its answer, and `inbox.withdrawAll(ids)` takes its answers back together, or none while one is delivered.
- 21aaa16: **A woken turn's opening comes with its notes:** `turn.opening()` returns `{ text, notes }` (or null), so a harness can send the notes' images beside the text. Breaking for harnesses that read it as a string.
- e3c9b31: **The helper attaches its own table:** a `Sessions` built without `calls` attaches its table to the workspace when none is attached (`ws.attachCalls`) and takes it off as it closes, so a turn that ends cancelled stops the delegates it asked.
- 46b0384: **Turn scopes:** every turn attempt has a `scope`, and a call table attached with `ws.attachCalls(table)` records each call's scope and run (`ws.turnForCall()`, with `turn.bind` naming a late run). `calls.cancel({scopes, runs, quiet})` stops those calls and closes their scopes, so a call still on its way throws `ScopeClosedError`; a turn that ends cancelled or interrupted closes its own. A quiet cancel unsays the calls besides, withdrawing their pending notes.
- f4674e4: **The wake policy:** `Wake` decides what a session does once a turn ends. A principal note starts the next turn, answers and events wake it within a budget, and a stopped turn stays stopped. `wake.take` hands a turn what is waiting as its own message, and `untilSettled` runs on it.

## 0.4.1

### Patch Changes

- d34b9fc: **Listen to an inbox:** `inbox.listen(fn)` hears every delivery, as `onDelivered` does, until the function it returns is called; for watching an inbox someone else made, such as the one a delegate's helper keeps for it.

## 0.4.0

### Minor Changes

- f6f4564: **Ask a delegate still working:** a `resume` while the child's run is in flight goes into that run as a note in the inbox the helper keeps for the child (`sessions.inbox(name)`, passed to the runner as `RunOptions.inbox`), and the ask returns the job; a follow-up the run never read starts the next run of the same job, and its answer folds in every answer the caller hasn't heard. `Job` gains `asks` and `answerKept`: a cancel leaves follow-ups unanswered and keeps an earlier unheard answer. Breaking: a resume of a running delegate no longer refuses, and a runner must read from `RunOptions.inbox` (the conformance `OpenOptions.inbox` hands it to a delegate's harness session).
- f6f4564: **Inbox note states:** `put(text, { id })` returns the note already held under that id; `state(id)` reads where a note is, `retire(ids)` ends notes in any state, and a pending note taken back ends `withdrawn`. Settled and withdrawn ids are remembered for `doneTtl` (a day).

## 0.3.0

### Minor Changes

- 1b82a03: **A media store:** `store.media` keeps bytes once per store by their SHA-256 (`put`, `get`, `has`, `delete`, `list`), outside every session's history, and `sweep(keep, { minAge })` removes what `keep` lacks past a minimum age (an hour by default); for the full images a run record will refer to instead of holding them.

## 0.2.0

### Minor Changes

- 6d477aa: **On `@agex-ts/kvgit` 0.5:** kvgit now comes from [its own repository](https://github.com/ashenfad/kvgit), on one Rust core shared with Python's kvgit, and these packages depend on `^0.5.0`; an app that imports kvgit itself moves to 0.5 with them, so one copy is installed. Breaking for GitHub sync: kvgit 0.5 writes its pack format 2, and a device on an earlier version leaves a branch written that way alone.

### Patch Changes

- Updated dependencies [6d477aa]
  - @agex-ts/termish@0.4.0

## 0.1.8

### Patch Changes

- 70f8d77: **curl takes -i and -w:** `-i` prints the status line and headers before the body, and `-w` writes out `%{http_code}`, `%{content_type}`, `%{url_effective}` or `%{size_download}` after it, both scrubbed of secrets.
- 43ba3f5: **'host' gives modules `fs`, `cache` and `env`:** `import { cache } from 'host'` binds the run's own in any module, a module's `console` prints to the run's output, and a name `'host'` lacks is a `SyntaxError` before the code runs.

## 0.1.7

### Patch Changes

- 5583612: **A profile's variables can be read live:** `variables` may be a function, called at each use, so configuration set while the session is open is there at the next tool call.

## 0.1.6

### Patch Changes

- 0ee8a71: **A profile's secrets can be read live:** `secrets` may be a function, called at each use, so a key granted or revoked while the session is open takes effect at the next tool call.

## 0.1.5

### Patch Changes

- ab9084c: **A mount inside a mount shows in listings:** `ls`, `find` and `fs.list` of an attached tree name what is attached inside it (a directory it lacks reads as one leading there), and leave out what the inner mount covers.
- 21020d5: **An agent reads another session's conversation:** `Store.open(kv, { traces })` names a trace source per harness, `ws.files.attach(ref, at, { trace: true, since })` mounts the conversation stored at that commit beside its files, at `<at>/.trace` (each run's `changed.md` read from the branch's history, `+` on the runs new since a state), and ws-git gains `worktree add --trace [--since <ref>]` and `show <ref>:.trace/<path>`, printing what nontainer's does.
- 297ff23: **A stored conversation renders as files a model reads:** `Trace`, with the neutral `TraceRun` shape a `TraceSource` reads a harness's run into, `NeutralTraces` for runs stored in that shape, and `runRanges` for which commits are whose. A port of nontainer's renderer, checked against its trace corpus byte for byte.

## 0.1.4

### Patch Changes

- 80df704: **A secret can be declared without a value:** `{ origins }` alone names a secret the host holds, listed and referenced as any other, and the world's own requests refuse to carry it (`DeclaredSecretError`).

## 0.1.3

### Patch Changes

- 9414881: **A browser code worker of another origin starts:** a world loaded from a CDN starts its worker through a same-origin `blob:` module that imports the script, where the browser refused the cross-origin module worker.
- adde488: **`fs.remove` in code takes `fs.rm`'s `{ recursive, force }`:** a folder goes with everything under it, and a missing path is fine with `force`, where `recursive` was ignored and a folder failed `Is a directory`; `rmdir` takes `recursive` too, and both refuse an option they don't know.
- Updated dependencies [8a29999]
- Updated dependencies [ee3020b]
- Updated dependencies [e3b247f]
- Updated dependencies [83c2b5b]
  - @agex-ts/kvgit@0.2.1

## 0.1.2

### Patch Changes

- 0e4eb83: **`fs.write` in code creates parent directories:** as `file_write` does, while a write under a file still fails `ENOTDIR` and one on a frozen workspace `EROFS`; `file_write` under a file now says `Not a directory` rather than `File exists`.
  **`fs.mkdir` takes `{ recursive: true }`:** Node's spelling, which makes missing parents and accepts an existing directory; `mkdir`, `list` and `listDetailed` refuse an option they don't know instead of ignoring it.
  **Code's filesystem errors say where a relative path went:** `No such file or directory: app/x.js (resolved to /workspace/app/systems/app/x.js; cwd /workspace/app/systems)`.
  **Tool text says a turn's calls run in order:** several `file_edit`s to one file may share a turn.
- **`ws-git add /` no longer stages the whole workspace:** a path above the root is refused like any path outside it, and on a frozen view `add -A` with nothing to stage reports the view frozen rather than succeeding.
- a586ab3: **`ws-git stage` is `ws-git add` under its own name, and a verb given arguments it doesn't take answers in one line:** `stage -A`, `stage .` and `stage <dir>` work as `add` does, and an argument error prints what was wrong, the verb's synopsis and `see 'ws-git help'` instead of the whole usage text.
- Updated dependencies [feab74b]
- Updated dependencies
  - @agex-ts/termish@0.3.2

## 0.1.1

### Patch Changes

- 1ad4048: **Dynamic imports resolve:** `await import(spec)` in code and world modules resolves as a static import does: a world path relative to the working directory or the importing module, `'host'`, a URL, or a bare name through the profile's `resolve`, instead of fetching from the page's origin.
- 347162d: **A failed terminal command's stderr appears once, as it was written:** `stderr` is empty after `2>&1`, `2>/dev/null`, `2>file` or a silent failure such as `grep` with no match (no more `grep: exited with code 1`), and reads `ls: ...` rather than `ls: ls: ...`.
- Updated dependencies [b26bbb7]
  - @agex-ts/termish@0.3.1

## 0.1.0

### Minor Changes

- a05bdb1: **An unset variable is an error:** `$NAME` with `NAME` unset stops the script with `NAME: unbound variable`, as under bash's `set -u`; `${NAME:-word}` and `${NAME-word}` give a default.
  **Brace expansion:** `{a,b}` lists and `{1..3}`, `{a..e}`, `{01..10}`, `{1..10..2}` sequences expand before variables and globs, and a brace with nothing to expand stays literal.
  **`$PWD` and `$HOME`:** `$PWD` is always the current directory, and world's terminal sets `HOME` to the session's root unless the profile does.
  **Parse errors say where:** each gives its line and column, every unsupported construct in a script is reported at once, and `$((...))` and `NAME=value` get messages of their own.
- cca0960: **The inbox:** words for an agent that is already working. `inbox.put(text)` queues a note at any moment, and a turn opened with `{inbox}` delivers it on the next tool result.

  - **Delivery:** `turn.deliver(result)` appends the queued notes behind a visible mark, framed by who is speaking: the principal the session works for, or the mechanism around the agent. `turn.opening()` opens a turn woken for what is waiting. A turn's `sources` add notes of their own at each delivery.
  - **States:** notes go from pending to delivered, then settle when the turn ends, whatever its status, or go back to the queue if its run can't be stored. `inbox.requeue()` puts a thrown-away attempt's notes back. `splitNotes` separates a result from its notes by the block's trailer.
  - **Turn events:** `Delivered` comes before the `ToolEnded` whose result carried the notes.

  **Conformance:** a harness session has an `inbox`, and may have `wake()` for woken turns. The runner delivers `queue_note` events, and the reference harness passes tiers 0 to 3.

- b2c181f: **The kernel:** `ws.runCode(code)` runs TypeScript in a worker (a browser Web Worker or Node `worker_threads`) as one call, committed as `{tool: 'run_ts'}`.

  - **What code has:** the session's files as `fs`, the cache, `env`, a captured console, and the profile's host objects.
  - **What it can import:** the world's own modules, `'host'`, URLs, and bare names through a resolver.
  - **Timeouts and interrupts:** a timeout (30 seconds by default) or `ws.interrupt()` stops a run, keeping and committing what it wrote.

  **Profiles:** granted at `store.open(id, {profile})` and inherited by forks.

  - They carry host objects, made per world with `hostFactory`, plus variables, secrets and code settings.
  - A host method declared `withCall` can change the calling workspace as part of the code's call.

- af5df2b: **`readMany`:** the world's filesystems read a batch of files at once (`WorldFS` in two of the store's reads, its records and then their contents), through views and attachments, so `grep -r` over a session no longer reads file by file.
- c2e9ed2: **A runner per call:** `runAction`, `sessionsTool` and `worldTools` take a `runner` (`ActionOptions`, `ToolOptions.runner`), which runs the delegates that call asks for over the helper's own. A tool call takes a `signal` (`CallOptions`), aborted when its turn ends: an ask that waits stops waiting (`AskOptions.signal`), and its delegate runs on. `Sessions.close()` waits on every call, a second as well as the first.
- 4d77423: **Skills:** a profile's `skills` are mounted read-only at `<root>/skills/<name>/` on every open, never committed; `skillCatalog` lists them with any the agent writes there, and `toolInstructions` (now async) carries it. A directory that holds only mount points reads as a directory.
- ef608ae: **A new package: the world.** Sessions as branches of one kvgit repository, each with its files, cache and working directory, with nontainer's semantics:

  - **A commit per mutating call,** with nontainer's commit info.
  - **Checkout as an appended restore commit.**
  - **Forks:** O(1) branches, full or fresh.
  - **Tags:** per session and per store.
  - **Calls that change a session run one at a time.**

  `WorldFS` passes termish's filesystem conformance kit on memory and IndexedDB.

- a507f31: **Stubs:** `withStub(host, source)` gives a host object a code-side half, the source of `(remote) => object` run in the worker for each run, so code can get functions, classes and errors of its own from a host object. A run's timeout now counts the code's own time: a host object's call doesn't count against it, up to `CodeSettings.hostTime` (600 seconds by default), past which the clock runs whatever is pending.
- f73fead: **The tools:** `worldTools(ws)` gives `terminal`, `file_write`, `file_edit`, `view_image` and `run_ts`, with nontainer's names, schemas and result text. Results are MCP-shaped via `toMcpResult`.

  **The shell:** `ws.terminal(script)` runs termish over the world's files, committed as `terminal`.

  - `$NAME` expands the profile's variables.
  - The profile's `commands` (a handler, or `commandFactory` for one made per world with the secrets) run beside termish's own.

  **`ws.files.edit`:** nontainer's edit engine (exact, trailing-whitespace and indent-flexible matching, "already applied", "did you mean these lines?"), checked against it by golden cases.

  **`curlCommand()`:** a host-granted `curl` that fills secrets into URLs and headers, refuses oversized responses, and tells a CORS refusal from a dead network.

  **`httpHost()`:** the same requests for code, through `http.fetch`.

  **Secrets:**

  - Code passes `secret('NAME')`, a reference that `http` fills.
  - `hostFactory` factories receive the secrets, so a host-built client can hold one.
  - A secret given as `{value, origins}` is filled only for those origins, and its requests follow no redirect.
  - A command made with `commandFactory` gets a workspace that is part of the shell call it runs in.

  **Code errors:** they show the code's own frames at its own line numbers, and an error from a host call points at the line that made it.

- 056800c: **Turns:** `ws.turn(runId, {resume, harness})` frames one agent run.

  - **Ending:** `turn.end(status, {body, record, message})` stores the run's body in the conversation and commits what's left, stamped `{tool: 'turn', runs: {[runId]: status}}`.
  - **Helpers:** `ws.runTurn(fn)` maps an error to `cancelled` or `failed`.

  **The conversation** lives in the branch, under `__conversation__/`, read with `ws.conversation`. A full fork rebinds it to the child, a checkout reclaims a commit from before a fork, and a fresh fork starts without it.

  **`@agex-ts/world/conformance`:** nontainer's harness corpus, bundled verbatim, with a TS port of its runner. A reference harness passes every scenario of tiers 0 to 2.

- 707259e: **Values and planes:** `Profile.values` binds data by name in code, sent with each run so every run gets a fresh copy, and a value with a live part is refused. `ws.plane(name)` keeps a harness's own records in the session under `__plane__/<name>/`, out of code's and the tools' sight, carried by commits, forks and checkouts.
- d54e54f: **Values:** what crosses the worker and what is stored, by value.

  - **Live parts are refused where they'd cross:** a function, a class's instance, a promise, a symbol or a getter in a host call's arguments or result fails the call, naming where (`at [0].client: a live Client`), rather than arriving changed. `findLive(value)` asks first.
  - **Stored values:** `encode` and `decode` make one blob of a value on the session's CBOR codec (`world-value/1`), and `copy` copies by the same rules. What the encoding wouldn't keep as itself is refused with `Unencodable`; the cache now refuses it too.
  - **Declared types are Standard Schemas:** `check(value, schema)` gives the validated value or throws a `Mismatch` with its path, and `jsonSchemaOf(schema)` is the library's JSON Schema.

  **`typedHost(obj, contract)`** types a host object's methods: only the contract's methods are reachable, arguments are checked on the host (a `TypeError` at the call in the code), the method gets what the schemas return, and the result is checked before it goes back.

- 992eacf: **Narrowed forks:** `ws.fork(name, {paths})` gives the child a view. Its branch keeps everything, but its files show only those paths and what it creates.

  - **The write rule:** changing or removing a path outside the view is refused with `EACCES`.
  - **The record:** the view merges as ours, and a fork given the whole tree doesn't inherit it.
  - **Diffs:** `ws.diff` reports the `seed` the session was given and splits its changes into `inSeed` and `elsewhere`.

  **Taking paths:** `ws.checkout(ref, {paths})` takes from any ref: another session by name, `session@commit`, or a store tag.

  - **What it takes:** a named file is taken; a named directory is mirrored.
  - **What it records:** `takenFrom`, the files taken, and what was removed.
  - **Under a view:** the take is refused whole if any of it falls outside the view.

  **Attachments:** `ws.files.attach(ref, at)` mounts another session's frozen tree read-only, for the host, the shell and code. `detach` and `attachments` manage them. Attachments aren't versioned or carried by a fork, and they close with the session.

  **Ignore patterns:** `ignore` on `store.open` takes `.gitignore`-style patterns, which forks inherit.

  - **What they cover:** matched paths, and anything outside the root, are left out of ws-git, diffs and merges; a merge keeps this side's copy.
  - **Directory takes** skip them unless they're named.

  **`ws.files.fs`** is now the composed filesystem the agent sees, with the view and attachments (typed as termish's `FileSystem`).

- 88439fe: **The agent's git (`ws.index`):** nontainer's ws-git host verbs, as metadata over the session's history.

  - **The index and commits:** `stage`, `unstage`, `discard`, `status`, `commit` (the staged set, or everything modified, holding exactly that), `log`, `checkout`, `resolve`, and the agent's own `tags`.
  - **Untouched by framework commits:** commits the framework makes between the agent's leave its composition alone.
  - **Forks:** a fork starts with a fresh state that records where it began.
  - **The log:** the bookkeeping commits ws-git makes are left out of `ws.log()` unless you ask with `{kind: 'all'}`; `{kind: 'agent'}` gives the agent's commits alone.
  - **Reserved tools:** `ws.commit` refuses the `ws-git` tool names.

  **Merges:** `ws.merge(session)`, `ws.revert(commit)` and `ws.cherryPick('session@commit')`.

  - **Engine:** they share one three-way engine on kvgit's merge and apply.
  - **What they bring:** files, merged as text, with conflict markers left outstanding until resolved or `ws.index.abortMerge()`. The cache, the conversation and the agent's git stay this session's.
  - **What they take:** each takes only committed work on both sides.

- 3f0b814: **`ws-git`, the agent's git as a terminal command.** Give `commands: {'ws-git': wsGit}` in the profile.

  - **The verbs:** stage, add, unstage, commit, reset, status, diff, log, show, checkout, tag, stash, branch, merge, revert, cherry-pick, worktree, sparse-checkout and help, over `ws.index` and the merge verbs.
  - **Parity:** it's a word-for-word port of nontainer's, checked against nontainer's recorded script corpus (`tests/wsgit-corpus/`, synced by `scripts/sync-corpus.mjs`), and diffs print Python difflib's hunks.

  **Supporting changes:**

  - **Stashes:** the index records a stash's branch.
  - **Forks:** `ws.fork({at})` reads the agent's own tags.
  - **Store tags** are labelled `@store/tag/<name>@<commit>` when attached or taken.
  - **Messages:** the agent-git messages now match nontainer's text.

### Patch Changes

- 1c9308b: **Small commands:** `date`, `seq`, `du`, `stat`, `realpath`, `paste`, `comm`, `rev`, `md5sum`/`sha256sum`, `which`, `command` and `help`, which lists every command (a host's too) and shows how one is used.
- 701d47f: **awk in the terminal's description:** the command list names it.
- 03c1930: The default TypeScript transform (ts-blank-space, which brings the TypeScript compiler) loads on the first run that needs it, not when the package is imported, so a host that imports the world without running code (or with a transform of its own) doesn't load the compiler: a browser host bundling the world puts it in a chunk of its own.
- Updated dependencies [cbaa8ea]
- Updated dependencies [6115187]
- Updated dependencies [3c938b2]
- Updated dependencies [f72a259]
- Updated dependencies [f154ccc]
- Updated dependencies [7de1515]
- Updated dependencies [36a2042]
- Updated dependencies [7ab2502]
- Updated dependencies [1494f5c]
- Updated dependencies [f65aaec]
- Updated dependencies [d7a3f69]
- Updated dependencies [62727b0]
- Updated dependencies [1cfdbf5]
- Updated dependencies [3f0b814]
- Updated dependencies [b382ec7]
- Updated dependencies [a574362]
- Updated dependencies [231a95e]
- Updated dependencies [bd9900f]
- Updated dependencies [9b4cfef]
- Updated dependencies [326eedf]
- Updated dependencies [701d47f]
- Updated dependencies [06eb396]
- Updated dependencies [992eacf]
- Updated dependencies [af5df2b]
- Updated dependencies [07ed17d]
- Updated dependencies [778df2f]
- Updated dependencies [50a53b7]
- Updated dependencies [610e7eb]
- Updated dependencies [a05bdb1]
- Updated dependencies [1c9308b]
  - @agex-ts/kvgit@0.2.0
  - @agex-ts/termish@0.3.0
