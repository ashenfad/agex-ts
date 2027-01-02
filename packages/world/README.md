# @agex-ts/world

A versioned world for agents: every session a branch of one
[kvgit](https://github.com/ashenfad/kvgit/tree/main/ts) repository, holding its files and its
cache, with the history of both. The TypeScript
counterpart of [nontainer](https://github.com/ashenfad/nontainer)'s
store and workspace, with the same semantics and its own storage
layout.

> **Status:** Pre-alpha. Public API is unstable; pin a specific minor
> version. [`agex-ts`](../agex-ts) is the loop built on it.

## Use

```ts
import { Store } from '@agex-ts/world'
import { IndexedDB } from '@agex-ts/kvgit/backends/idb'

const store = await Store.open(await IndexedDB.open({ dbName: 'world' }))
const ws = await store.open('alice') // created if new, at /workspace

await ws.files.write('notes/todo.md', '- write the tests\n') // one commit
await ws.tags.add('v1')

const draft = await ws.fork('alice-draft') // O(1): a new branch
await draft.files.write('notes/todo.md', '- done\n')

await ws.files.write('notes/todo.md', '- skip the tests\n')
await ws.checkout('v1') // a new commit restoring v1; history is kept
await ws.close() // stops its code worker: a Node process waits on it
```

## Concepts

- **A store** is one kvgit repository on any `KVStore` (memory,
  IndexedDB, SQLite). Each session is a branch named by its id, and
  exists exactly when its branch does. `store.sessions()`, `exists`,
  `delete` (the session's name, tags, inbox and calls), `clean` (collect
  the commits deletes leave, when the embedder chooses), `expire`
  ([below](#expiring-old-commits)), `fork`, and `resolve('session@ref')`
  for a frozen view.
- **A workspace** is one session, opened with `store.open(id)`. A new
  session starts with its root directory (`/workspace` by default),
  committed as `{tool: 'init'}`. No commit holds a working directory:
  every call starts at the root, or in the `cwd` it is given.
- **Files:** `ws.files.read` (a range with `{ offset, size }`),
  `readText`, `exists` and `list` read; `write` (creating
  directories), `edit` (below) and `remove` each commit (`file_write`,
  `file_edit`, `file_remove`). `ws.files.fs` is the whole
  filesystem, termish's `FileSystem`, for a shell or a kernel: its
  writes stay pending until something commits, and its `chdir` is
  stored with the session.
- **The cache:** `ws.cache` holds named values (anything CBOR holds:
  JSON data, bytes, typed arrays, `Map`, `Set`, `Date`, bigints),
  versioned with the files and left out of file diffs.
- **Commits:** with `autocommit` on (the default) every call that
  changes the session commits. Otherwise `ws.commit(info)` does.
  `ws.log()`, `ws.diff(a, b)`, `ws.discard()`, `ws.refresh()`.
- **Checkout** restores the whole session (files, cache, working
  directory) as a new commit `{tool: 'checkout', target}`; the commits
  after the target stay in the log. With `paths`, it takes just those
  files from the target. Nothing differing, it commits nothing.
- **Where it stands:** `ws.head`, `ws.ref`, `ws.frozen` and
  `ws.uncommitted`; `ws.resolveRef` and `ws.expandRef` turn a tag, a
  short hash or `HEAD~n` into a commit.
- **Closing:** `ws.close()` stops the session's code worker and drops
  pending changes; later calls throw. Close a workspace that ran code
  when done with it: in Node, its worker keeps the process alive.
- **Fork** makes a child session from the current commit, or from
  `at`. `inherit: 'fresh'` leaves out the conversation and compaction's
  record.
- **Tags** never move: `ws.tags` names a session's commits, and
  `store.tags` the store's, outliving the sessions they name.
  `tags.at(name)` opens a frozen view.
  An agent lists the store's with `ws-git tag --store`, newest first,
  with the `title` in each tag's info.
- **One call at a time:** a workspace runs the calls that change it in
  order, so one call's writes and its commit never interleave with
  another's. `ws.exclusive(fn)` runs a host's own multi-step call the
  same way. Several workspaces on one session (two tabs) each commit;
  the one that loses a race merges onto the other's commit, and throws
  `CommitConflictError` only when the two changed the same thing in
  ways no merge rule settles.

## Expiring old commits

A session keeps every state it was ever in, so one that lives long keeps
every version of everything it wrote. `store.expire` removes what old
commits held and keeps the commits:

```ts
const WEEK = 7 * 24 * 3600
const count = await store.expire({ olderThan: WEEK })
await store.expire({ olderThan: WEEK, keep: ['alice@3f2a9c1'] })
```

Nothing calls it for you, and it can't be undone. Run it on a schedule of
your own, one process at a time, at a quiet moment.

- **What stays for `olderThan` seconds:** every state a session was in
  during that time, to open, restore or fork.
- **What is left after that:** the log still lists the commit, with
  `expired` true (`ws-git log` marks it), and its message and paths.
  Opening it throws `CommitExpiredError`, an `UnknownRefError`.
- **What stays at any age:** every session as it is now; every tag; what
  `ws-git` points at (its tags, its last commit and the one before it,
  where a fork or stash began, where `merge --abort` goes back to), and
  the same in every state that `olderThan`, a tag or `keep` holds, so
  `ws-git` works after restoring one; a delegate's fork point and latest
  answer, until its branch is swept; and where any two of these would
  merge from. If that has expired anyway, `merge` and `ws-git diff`
  refuse, and say how to take the files.
- **What isn't a session's keeps its whole history:** any other branch in
  the repository, and the tags on it. `@agex-ts/kvsql` rebuilds a
  database from every commit of its log, so call `store.expire`, never
  `repo.expire`, on a store that holds one.
- **`keep`** is for commits you have written down where the store can't
  see them: `session@commit`, or a whole commit id. It holds for one call,
  so pass it every time.
- **Upgrade first.** The first commit to expire marks the store, and
  kvgit before 0.6 refuses to open it.
- **Sending a session elsewhere:** an expired commit is sent as its log
  entry, and is expired there too. A store that has it whole keeps what it
  held, so each device can expire on its own schedule. This needs kvgit
  0.7 on every device: earlier ones refuse such a transfer.
- **Disk:** SQLite reuses the freed space, so the file stops growing. It
  shrinks only when `VACUUM` is run on it.

## TypeScript in the terminal

An agex-ts agent with the built-in `run_ts` can also run TypeScript in
ordinary pipelines. To enable it directly, use
`ws.terminal('echo hello | run-ts greet.ts', { runTs: true })`
or `worldTools(ws, { runTs: true })`. The last command still sets the
pipeline status. A profile command named `run-ts` takes precedence.

For scheduled work, use `scheduled: true` to enable both `run-ts` and
termish's `pipefail`. The rightmost failing command sets the status.

```ts
await ws.files.write('check.ts', `
  const lines = stdin.trim().split("\\n")
  if (lines.includes(argv[0])) return 0
  console.error("missing", argv[0])
  return 7
`)
const result = await ws.terminal('echo blue | run-ts check.ts red 2>&1 | cat', {
  scheduled: true,
})
// result.exitCode === 7, result.stdout === "missing red\n"
```

- Write the entry script as the body of an async function. Top-level
  `await` works. Put exports in imported modules. Read `stdin` directly
  as a string and use `argv[0]` for the first argument. For example,
  `echo hello | run-ts -e 'console.log(argv[0], stdin.trim())' greeting`
  prints `greeting hello`.
- `run-ts FILE [args...]` and `run-ts -e CODE [args...]` receive UTF-8
  `stdin` with trailing newlines intact and an array `argv` of just the
  arguments. `run-ts` or `run-ts - [args...]` consumes stdin as source,
  so the program reads an empty string. Relative imports in a file
  resolve from its directory. File operations start in the shell's cwd.
- `console.log/info` write lines to stdout and `console.warn/error` to
  stderr. Use shell redirects to capture warnings separately. Return an
  integer from 0 to 255 to set the status. No return succeeds. Throwing
  or returning an invalid status exits 1 with a diagnostic on stderr.
- Each command starts a fresh kernel worker using the workspace's
  filesystem, cache, host objects, variables and import policy. It uses
  the kernel timeout even inside a pipe. A pipe or a file gets everything
  the script prints, and only what `terminal` returns is cut to
  `maxObservation`. Printing more than 32 million characters fails the
  script. The terminal owns the commit. UI artifacts and images are outside this text bridge.
  `ws.interrupt()` or aborting the call's signal stops a
  running script with status 130.

Enable this only where you would allow `runCode`. The entry script
receives `undefined` for `process` and `require`. Worker isolation does
not confine malicious code. In particular Node worker threads still
have ambient Node access. Use trusted scripts or enforce confinement
outside the worker.

## The kernel

`ws.runCode(code)` runs TypeScript in a worker (a browser Web Worker,
or Node `worker_threads`) as one call, committed as `{tool: 'run_ts'}`
when it changed anything. It starts at the root, or in
`ws.runCode(code, {cwd})`, as a terminal call does:

```ts
const result = await ws.runCode(`
  import { summarize } from './lib/stats.ts'
  const rows = JSON.parse(await fs.read('data.json', 'utf8'))
  await fs.write('summary.json', JSON.stringify(summarize(rows)))
  return rows.length
`)
// result: { stdout, stderr, images, value: '120', error: null, commit, cwd, … }
```

- **Code** is the body of an async function: top-level `await`, and a
  top-level `return` shows its value. Types are stripped by
  ts-blank-space (or the profile's `transform`).
- **Its bindings:** `fs` (the session's files, every method async, with
  `read(path, 'utf8')` and string writes), `cache`, `env` (the
  profile's variables), `console` (`log`/`info` to stdout, `warn`/
  `error` to stderr, images shown as images, a module's as well), the
  profile's values (a copy each run), and the host objects.
- **Nothing carries over between runs** but the files and the cache,
  as in nontainer: each run gets a fresh scope.
- **Imports:** the world's own modules by path (relative to the working
  directory, or absolute), `'host'`, URLs, and bare names the profile's
  `resolve` maps to URLs (``(name) => `https://esm.sh/${name}` ``). A
  module reaches the host objects through `import { db } from 'host'`;
  only the code run has them as bare names. `'host'` also has the run's
  `fs`, `env` and `cache` (`import { fs, cache } from 'host'`), as
  nontainer's `host` module does: a module gets the run's own, since
  modules are evaluated afresh each run. Importing a name `'host'` lacks
  is a `SyntaxError` before the code runs. A dynamic `import(spec)`,
  in the code or a module, resolves as a static import from the same
  place would, computed specifiers included.
- **Output** keeps at most `maxObservation` characters of stdout and of
  stderr (32,000 by default), setting `truncated`; the terminal's
  transcript is capped the same way.
- **Its worker** is the package's built script (`@agex-ts/world/worker`,
  or `/worker.node` for Node), found next to the module; a bundled app
  whose bundler moves it gives `profile.code.worker.url` (and `target`:
  `'browser'`, `'node'` or `'auto'`, the default). In a browser, a
  script of another origin than the page's (a world loaded from a CDN)
  starts through a same-origin `blob:` module that imports it, which
  the browser allows where it refuses the script itself; it needs CORS
  from its host, as a CDN serves it.
- **A host-managed worker.** Set `profile.code.worker.factory` to a
  `WorkerHandleFactory` to supply the transport. A Node host running
  code in a browser can pass `{ target: 'browser', url, factory }`.
  The factory receives the worker script URL and resolved target and
  returns a fresh `WorkerHandle` or a promise for one. Forward the
  `Host2Worker` and `Worker2Host` messages unchanged. Deliver `ready`
  and errors asynchronously after subscription, buffering early events.
  The kernel reuses a live handle and terminates it on stop or close.
  A failed start fails the run. The next run tries the factory again.
- **`fetch('/path')`** reads the world's files with
  `profile.code.routeFetch`: true for every path (a miss goes to the
  network), a list of prefixes (a miss is a 404), or false (the
  default).
- **Stopping:** a run longer than the profile's timeout (30 seconds by
  default, of the code's own time: a host object's call doesn't count,
  up to `hostTime`, 10 minutes by default)
  is stopped with a `TimeoutError`, and `ws.interrupt()` stops
  one with a `CancelledError`. Either way the worker is terminated, what
  the code wrote is committed, and the next run starts a fresh worker.

### `ui` artifacts

With `profile.code.ui` on, code also has `ui`, an empty object each
run, for what it wants shown: `ui.revenue = { data, layout }`. When the
run ends, each value that renders is written under `<root>/ui` before
the commit, by kind, and named in `result.artifacts`; why a value gave
nothing is in `result.uiNotes`. nontainer's convention, with
JavaScript's values in place of Python's:

| value | file |
|---|---|
| a Plotly spec, `{data: [...], layout: {...}}` | `<name>.plotly.json` |
| an array of row objects, or an Arrow table | `<name>.table.json`: `{columns, data, total, columnTypes}`, 200 rows at most |
| an array of stat (`{label, value, sublabel?}`) and callout (`{type: 'callout', title, body, tone?}`) cards, or one callout | `<name>.cards.json`: `{items}` |
| image bytes, a `data:image` URL, a Blob, an `OffscreenCanvas` | `<name>.png` (or `.jpg`, `.gif`, `.webp`) |
| the path of a file the code saved | that file |

Anything else is data, and isn't written. run_ts's result ends with
`[ui artifacts: revenue -> /workspace/ui/revenue.plotly.json]` and a
`[ui note: …]` per problem, and its description tells the agent to
embed an artifact in its reply as
`![revenue](/workspace/ui/revenue.plotly.json)`. A harness renders one
by `artifactKind(path)`, finds a result's with `parseArtifactsNote`, and
shows after the reply the ones the reply doesn't embed.

## The profile

What the host grants a session, given to `store.open(id, {profile})`,
kept in memory only, and inherited by forks:

```ts
const ws = await store.open('alice', {
  profile: {
    hostObjects: {
      db: myDatabase, // its public methods, callable from code
      sessions: hostFactory((ws) => new Delegation(ws)), // made per world
    },
    values: { scores: [{ student: 'ada', total: 7 }] }, // data, bound by name
    variables: { SUPABASE_URL: 'https://…' }, // env in code
    secrets: { GITHUB_TOKEN: '…' }, // never in the world: host commands only
    code: { timeout: 60, resolve: (name) => `https://esm.sh/${name}` },
  },
})
```

- **Host objects** are called over async messages: code writes
  `await db.query(…)`. Methods whose names start with `_` aren't
  reachable, and arguments and results cross by value (see Values).
- **`typedHost(obj, contract)`** types an object's methods with
  Standard Schemas (below): only the contract's methods are reachable,
  each argument is checked on the host, and the result before it goes
  back.
- **`hostFactory(make)`** makes an object per world (`make(ws)` as each
  workspace opens, forks included), so it knows which session it serves.
- **Values** are data code reads by name, sent with each run, so every
  run gets a fresh copy and none can change the host's. A value with a
  live part is refused when the session opens.
- **`withStub(host, source)`** gives a host object a stub: the source
  of `(remote) => object`, run in the worker for each run, whose result
  is what code gets by the object's name. A stub hands code what can't
  cross (functions, classes, errors of its own) and checks or converts
  what code passes before it does. agex's `agex` is one.
- **`withCall(fn)`** declares a method that receives a `HostCall` first:
  its `ws` is the calling workspace as part of the code's call, so the
  method can fork or commit without waiting behind the call that's
  waiting for it.

## Values

What crosses the worker, and what is stored, crosses by value:

- **Live parts are refused where they'd cross:** a function, an
  instance of a class (structured clone would make it a plain object,
  its methods gone), a promise, a symbol, a getter, and shared memory
  (a `SharedArrayBuffer` or a view over one), which would cross as the
  same memory. The error names where: `at [0].client: a live Client`.
  `findLive(value)` asks first.
- **A stored value** is one blob: `encode(value)` and `decode(bytes)`,
  on the session's CBOR codec, behind a `world-value/1` header. Data,
  bytes, typed arrays, `Map`, `Set`, `Date`, `RegExp` and bigints come
  back as themselves; what wouldn't (an `ArrayBuffer`, an error, a value
  holding itself, an array with a property besides its items) is
  refused with `Unencodable`. `copy(value)` copies
  by the same rules, and the cache stores by them.
- **A declared type is a Standard Schema** (zod, valibot, arktype…):
  `check(value, schema)` gives what the schema's validation returns, or
  throws a `Mismatch` naming where it doesn't fit (`at
  scores[1].total: …`). `jsonSchemaOf(schema)` is the library's JSON
  Schema for it, for a model to read.

```ts
const catalog = typedHost(new Catalog(), {
  search: {
    args: { query: z.string(), limit: z.number().int().optional() },
    returns: z.array(Item),
  },
})
// in code: await catalog.search(42)
// TypeError: catalog.search: at query: Invalid input: expected string, received number
```

Arguments are a schema per position (an array) or by name (an object,
in the method's order, the names showing in errors). Tables aren't
carried yet: an Arrow table is refused as a live object.

## The shell

`ws.terminal(script)` runs a termish script over the session's files as
one call, committed as `{tool: 'terminal'}` when it changed anything,
and returns `{stdout, exitCode, stderr, truncated, commit, cwd}`; a
failure is a result (127 for a command not found, 2 for a script that
doesn't parse, 130 when interrupted), not a throw. A script starts at
the root, or in `ws.terminal(script, {cwd})`; a `cd` lasts for that
call, and `cwd` in the result says where it ended. `$NAME` expands the
profile's variables, and the profile's `commands` sit beside termish's
own.

`curlCommand()` is a command a host grants (`commands: {curl:
curlCommand()}`) to fetch over the network: `-o`, `-L`, `-H`, `-X`,
`-d`, `--json`, `-f`, `-s`, `-m`, `-i`, `-w` (`%{http_code}`,
`%{content_type}`, `%{url_effective}`, `%{size_download}`), and a size
cap. What it prints is scrubbed of the secrets. In a browser it tells
a CORS refusal from a dead network. A command made with
`commandFactory` gets a workspace that is part of the shell call it
runs in, so it can write and commit without waiting on that call.

## Secrets

A secret never enters the world: no code or shell reads its value, and
nothing stores it. The shell has `$TOKEN` and code has `secret('TOKEN')`,
both a reference (`${TOKEN}`) that the host's own code fills at the
request that needs it:

- **`curl`** fills it in a URL or header (`-H "Authorization: Bearer
  $TOKEN"`).
- **`httpHost()`**, a host object (`hostObjects: {http: httpHost()}`),
  does the same for code: `await http.fetch(url, {headers:
  {Authorization: 'Bearer ' + secret('TOKEN')}, as: 'json'})`.
- **A host object made with `hostFactory((ws, {secrets}) => …)`** can
  build a client with `secrets.get('TOKEN')`, so code calls the client
  and never holds the key.

A secret given as `{value, origins: ['https://abc.supabase.co']}` is
filled only for requests to those origins, and a request carrying one
follows no redirect; a plain string goes wherever it is asked to. A
secret a response echoes back is replaced by its reference before it
reaches the world.

A secret given as `{origins}` alone is declared: the host holds its
value somewhere the world can't reach (another process, a page's
parent). The world lists it and gives its reference as for any secret,
but `curl`, `httpHost()` and `request()` refuse a request carrying it
(`secret STRIPE_KEY has no value here: …`) rather than send the
reference; `secrets.get` throws `DeclaredSecretError` for it, and
`secrets.declared(name)` tells it apart. A host object that sends the
request on to where the value is held, reference and all, has it filled
there.

`secrets` may also be a function returning them, for a host whose keys
change while the session is open: the world calls it at each use (a
request, the shell's environment, the tools' descriptions), so a key
granted mid-turn is there for the next tool call and one revoked is
gone. What it returns is checked whenever it changes.

`variables` may be a function too, read the same way (a run's `env`,
the shell's environment, the tools' descriptions), for configuration a
host changes while the session is open. A name both a variable and a
secret is refused whenever either is read.

## The tools

`worldTools(ws)` gives the tools an agent loop hands a model, with
nontainer's names, schemas and result text: `terminal`, `file_write`,
`file_edit`, `view_image` (unless `vision: false`, for a model that
can't see) and `run_ts`, and `sessions` given a delegation helper
(`worldTools(ws, {sessions})`, with `runner` for asks it runs itself).

Set `sessionsInterface: 'terminal'` alongside the helper to expose
`ws-sessions` through the terminal. In agex-ts pass
`agent.session(ws, { sessions: true, toolOptions: { sessionsInterface: 'terminal' } })`.
For example, `cat brief.md | ws-sessions ask --name scout -` starts a
delegate. Use `--wait` to collect the answer in the pipeline, or let
it arrive as a note. With `--allow-nothing`, a first line of `NOTHING`
keeps the answer in `ws-sessions result NAME` without sending a note
or printing anything with plain `--wait`. Failures still surface. See
`ws-sessions --help` for the remaining commands.

Use `--raw` or `--json` with `ask --wait` and `result`. Pick one.

```sh
ws-sessions ask --wait --raw 'Summarize the changes' > summary.md
ws-sessions result --json reviewer | run-ts handle.ts
ws-sessions list --json
```

- `--raw` writes the reply verbatim, without a footer or added newline.
  A quiet answer writes zero bytes. Errors go to stderr.
- `--json` writes one answer with `status`, `text`, `branch`, `ref`,
  `changed` (arrays `seed` and `elsewhere`), `artifacts`, `provenance` and
  `uncommitted`. A quiet reply has `status: "nothing"` and its reason in
  `text`. To consume JSON written by the delegate itself, ask for it in
  the task and use `--raw`.
- `list --json` writes an array of jobs. CLI timestamps are Unix seconds,
  including times in answer provenance and follow-up asks.

For a completed answer, `answered` and `nothing` exit 0. `failed`, `killed`,
`lost`, `declined` and `capped` exit nonzero in every format. JSON still
includes the record. If no answer is available (for example, an interrupted
wait), both machine formats exit nonzero with a diagnostic on stderr and
empty stdout. Empty piped input to `ask -` skips the ask and exits 0.

New delegate runs keep their full answer in the existing output body
until the run is swept or forgotten. Inbox and `ws-ps out` previews can
be shortened. Redirect `ws-sessions result --raw NAME > report` to
bypass display limits. Older, already shortened replies cannot be restored.

A delegate sees the home session's last commit. Finish edits in a separate
call first. Like ws-git, commands naming ws-sessions run on the home
workspace even with `calls: 'fork'`. Bare workspace terminals and
scheduled runs receive no delegation grant from these tools.

### Finding other sessions and leaving notes

Two grants let an agent work with sessions it didn't start. Neither needs
a delegation helper.

```ts
const tools = worldTools(ws, {
  sessionDirectory: () => [
    { session: 'home', title: 'Scoreboard' },
    { session: 'characters', title: 'Character library', description: 'Posable models' },
  ],
  sendTo: ['characters'],
})
```

- **`sessionDirectory`** offers `ws-sessions directory`: the sessions the
  function returns, in its order, each as `session@head` with its title and
  description. The caller's own row is marked `[this session]`. The plain
  listing stops at 30 sessions and says how many there are; `--jsonl` and
  `--json` hold every one, with `self` and an `activity` token that changes
  when that session has a new run. Under each session is what it offers.
- **`sendTo`** offers `ws-sessions send SESSION "note"`, or `-` to read the
  note from stdin (up to 4096 bytes). It takes a list of session ids or a
  function that returns one. The caller's own session is always refused.

**What a session offers.** A session offers a folder `shared/NAME/` by
committing an `ABOUT.md` in it. The directory lists each one with the first
line of that file that isn't a heading, as `characters:shared/poses "Twelve
poses for the models"`, up to 10 for a session. `--json` and `--jsonl` hold
them all, as `offers: [{ source, summary }]`. Another session reads one with
`ws-git show characters:shared/poses/ABOUT.md`. Nothing outside `shared/`
counts, so a copy kept in an app isn't taken for its source. The summaries
are another agent's words: treat them as data.

A note sent this way is a *passive* event, marked as coming from the
sending session and as data rather than instructions. A turn running in the
recipient reads it with its next tool result. Otherwise it opens the next
turn and, without `wakePeer`, starts none: `Wake` stays idle and
`inbox.wait()` keeps waiting while only passive notes are there. A host can leave one itself with
`inbox.put(text, { kind: 'event', passive: true })`, and add `hold: true` to
keep it out of a running turn.

**Waking the recipient.** With `wakePeer`, a note starts a turn in an idle
recipient:

```ts
const tools = worldTools(ws, {
  sendTo: ['characters'],
  wakePeer: (session) => {
    if (host.running(session)) return 'running'
    return host.startTurn(session) ? 'waking' : 'waiting'
  },
})
```

An agent passes `--no-wake` to leave a passive note instead, for news that
needs nothing done. `wakePeer` is called once the note is queued, and the
sender is told which of the three happened. That note is an ordinary event,
so the recipient's `Wake` starts the turn and spends one from its budget.
**Keep that budget:** it is what stops two agents waking each other without
end.

Both functions are called again at each command. Forks and delegates get
neither grant. `Scheduler` and `runFire` take `scheduledDirectory(home,
spec, id)` to let one scheduled run list sessions, and a schedule can never
send. Being unlisted hides nothing: any session on the store can be read by
name, so keep sessions that shouldn't see each other in separate stores.

`terminalPrimer` and `codePrimer` add to the terminal's and the code
tool's descriptions. Each returns `{text, images,
written?, isError}`; a failure the agent can act on is an error result,
and `toMcpResult(out)` is the MCP `CallToolResult` for it. The
descriptions name what the world grants (variables, secrets, commands,
host objects, packages), and `toolInstructions(ws)` says how to pace
calls.

Use `runTsHosts` for host objects available only to the direct `run_ts` tool
of a particular toolset. For example, give one agent session a sensor.

```ts
const grant = new AbortController()
const tools = new Toolset(ws, {
  calls: 'fork',
  runTsHosts: { sensor },
  runTsHostSignal: grant.signal,
})
// When the session loses permission, including during a call
grant.abort()
```

The same options work in an agent session's `toolOptions`. The host is
available in scratch calls and imports from `'host'` in the same execution.
It stays out of the workspace profile, other toolsets, delegates, terminal
scripts, scheduled commands and service handlers. Names must be distinct
from profile hosts, values and built-ins, including `services`.

Access ends on return, detachment or cancellation of the direct call.
Aborting the optional grant signal also revokes current and future calls.
Make a fresh toolset for a new grant. The bridge withholds late replies.
Use `withCall` to stop pending work on its signal and check permission
before side effects. Revocation cannot undo actions or recall data already
given to code.

`new Toolset(ws, opts)` is the same set as an object (`toolset.tools`),
with the embedder's own tools after the world's (`extra`; one named like
a world tool replaces it). Its long calls are rows in the call table
attached to the workspace (`ws.attachCalls`, read as each call starts;
a toolset that forks or detaches calls attaches one in memory when none
is, and otherwise, with none attached, nothing is recorded): every `terminal` and `run_ts`
call, and each call of an extra tool that says how to name one
(`summary(args)`, for a call that can run long, a browser test say).
Each row carries the turn the call belongs to. A kill (`calls.kill(id)`,
`ws-ps kill`, a stop of that turn) interrupts a `terminal` or `run_ts`
call where it runs, and no other call (`ws.interrupt({call})`), or
aborts an extra tool's `signal`; the call's result then ends with
`[call t3 was stopped (ws-ps kill).]`. A call whose turn was stopped
before it started runs nothing and reads `NOT_RUN`.

**`ws-ps`** reads the table from the agent's terminal, for a profile
that offers it:

```ts
import { wsPs } from '@agex-ts/world'
const ws = await store.open('main', { profile: { commands: { 'ws-ps': wsPs } } })
await ws.terminal('ws-ps') // the last 20 calls: id, state, time, tool, command
await ws.terminal('ws-ps out t3') // the result the agent read
await ws.terminal('ws-ps kill t3') // stop it
```

`-n N` lists the last N, `-a` all kept. Rows an edit unsaid are hidden,
and a call another tab runs that has gone quiet shows how long it has
gone without a beat. A call can't kill itself.

**Forked calls.** With `calls: 'fork'` (`new Toolset(ws, { calls:
'fork' })`), each `terminal` and `run_ts` call runs in a scratch session
at the workspace's head (`store.scratch`: files, cache, the agent's git
and a narrowed view as the commit holds them), and its change lands on
the workspace as one commit under the call's own tool (`ws.land`). The
log, `ws-git status` and the result read as they would had the call run
in place, but the workspace's queue is held only to start and to land
the call, so a turn's end, a delegate's land or a host's write doesn't
wait behind it. The scratch session is deleted once the call lands, and
its kernel serves the next call.

- A change that no longer applies when the call ends (the workspace
  changed the same file or cache key meanwhile) is not applied: the
  result says so, names the scratch session that keeps the change, and
  is an error, and the call's row reads `held`. A change to other paths
  lands onto the moved head.
- Writes the workspace holds pending when a call starts or lands are
  committed first, under `{tool: 'fork', call: tool}` at the start and
  `{tool: 'land', call: tool}` at the land. Writes the call leaves
  pending on its fork are part of its change.
- `ws.interrupt()` doesn't reach a forked call; a kill of its row stops
  it and drops its change (`… Nothing it changed was applied to the
  workspace.`). `ws.close()` waits for a running one to land and for
  its row to record how it ended.
- Runs in place instead: a frozen workspace, one whose calls don't
  commit (`autocommit` off), one with trees attached
  (`ws.files.attach`), which belong to the open workspace and not to its
  commit, and a terminal command that names `ws-git`, whose index and
  history live in the session's own bookkeeping. A `ws-git` reached
  another way inside a forked call refuses and says to run it as a
  command of its own.

`runForked(ws, tool, call, { live })` does the same for an embedder's
own call: `call(scratch)` runs on the scratch session, and it returns
`[result, landing]` (`landing.commit`, or `held` and `reason` for a
change kept apart). `unforkable(ws)` says why a workspace's calls run in
place.

`landCall(ws, tool, base, theirs, { live, info, expectHead })` publishes
a change made elsewhere as a call's result, such as a worker's result
already validated against the parent it was dispatched from, without
copying it through a scratch session. It makes the same claim
`runForked` does, inside a strict `ws.land`:

```ts
const live = await calls.start('worker', "publish the worker's result", { scope, run })
let landing: Landing
try {
  landing = await landCall(ws, 'worker', parent, resultRef, {
    live,
    info: { op: opId, result: resultId },
    expectHead: parentCommit,
  })
} catch (e) {
  // HeadMovedError, LandConflictError, CallLostError, …
  await live.finish('failed', { output: String(e), error: true })
  throw e
}
await live.finish(landing.killed ? 'killed' : 'done', { commit: landing.commit })
```

- What can be checked without writing is checked before the claim, so
  a claim isn't spent on a land bound to fail: `info` names neither
  `tool` nor `landed`, nothing is pending, both states resolve, and the
  branch's head is `expectHead`.
- A kill before the claim wins: nothing is written, and the landing
  says `killed`. After the claim `kill()` resolves `false`.
- With `expectHead`, a head another writer moves after the check throws
  `HeadMovedError` after the claim, with nothing written, even when the
  change would apply cleanly. A kill in that window got `false` though
  nothing was published: the claim and the land are two changes to two
  keys.
- The commit carries `{ tool, ...info }`. A retry after a crash looks
  for its operation id in `ws.log()` to tell whether the result landed.
- A call whose row was found lost before the claim throws
  `CallLostError`, with nothing written. It isn't reported as held: a
  held call's session is the sweep's to delete, and here that would be
  the worker's.

This is nontainer's `land_call`.

**Detaching.** An extra tool whose calls hold no workspace says so
(`detachable: true`, beside its `summary`). With `detach`
(`new Toolset(ws, { detach: true, extra })`), such a call listens to the
inbox while it runs (the one given, else the helper's, else the attached
table's, else the session's, `ws.inbox()`): once a note from the person
(a `principal` note) has waited `DETACH_GRACE` (1.5 s; a number of
milliseconds sets another), the call returns a stand-in, `[call t3
(probe: …) is still running after 1.6 s. …]`, so the agent can answer
at once. It runs on, and when it ends puts a `mechanism` note in the
inbox saying how it ended, with its result (cut at `END_INLINE`
characters, `ws-ps out` printing the rest) and the images it
returned. The tool's description says a call can come back still
running. With nobody speaking, every call returns its own result.
With `calls: 'fork'`, detaching is on unless `detach: false` (or the
call table attached tells another inbox, since an unsay takes a
detached call's end note back from the table's inbox), and
`terminal` and `run_ts` calls on a scratch session detach the same way,
since they hold the workspace only to start and to land: when one ends, its change lands, or stays held on
its scratch session, and its note says which.
`toolset.settle()` waits for the calls still running to end and be
told of.

A person's note the open turn delivered with one call's result
(`turn.deliver()`) counts as waiting until the model is sent it
(`turn.sending()`, as each request goes out), so it detaches the
round's later calls too.

A `sessions` ask with `wait=true` gives the turn back before the answer
once a note from the person has waited the grace window, once its turn
is stopped, or after `waitLimit` (`WAIT_LIMIT`, 10 minutes; `null` for
none), saying why; the delegate goes on, and its answer comes as a
note. An extra tool is handed the same rule with each call (`until` and
`wakes` in its call options), so one that wraps `sessionsTool` ends its
waits the same way. `wakes: true`, for a harness that starts a turn when a note lands
while the agent is idle, tells the agent to end its turn rather than
sleep or poll for such work (`WAKE_HINT`).

`file_edit` (and `ws.files.edit`) is nontainer's edit engine, checked
against it case by case: an exact match, then trailing-whitespace and
indent-flexible ones (the replacement re-indented), "already applied"
for a retry, and on a miss the closest lines of the file, plus a note
when the quote missed only by typographic look-alikes or Unicode form.

### Calling another session's app

An app can answer other sessions without waking its agent. Its routes are
modules under `app/api/`, one export per method, in the web's own
`Request` and `Response`:

```js
// app/api/events.js answers /api/events
import { db } from 'host'
import { eventsOn } from '../lib/calendar.js'

export async function GET(request) {
  const day = new URL(request.url).searchParams.get('day')
  return Response.json({ events: await eventsOn(db, day) })
}
```

The session lists the routes others may call beside its offer's `ABOUT.md`:

```toml
# shared/calendar/service.toml
[service]
routes = ["GET /api/events", "POST /api/events"]
```

Another session's agent then runs `ws-service call family:shared/calendar
GET '/api/events?day=mon'` and gets the JSON. `--json JSON` or `--json @file`
sends a body. `ws-service check calendar` looks over the session's own files
without running them. A route answers from the session's newest saved state,
but `ws-git show` reads its last `ws-git` commit, so commit the `ABOUT.md`.

Code calls a service by a name its session links to it. `ws-service use
family:shared/calendar` links `calendar` (`--as NAME` picks another), and then
in `run_ts`, a `run-ts` script or a handler:

```js
import { services } from 'host'

const { events } = await services.get('calendar', '/api/events', { params: { day: 'mon' } })
await services.post('calendar', '/api/events', { title: 'Lunch', day: 'mon' })
```

`put`, `patch` and `delete` take the same arguments as `post`. The answer is
the parsed JSON. A status outside 200 to 299 throws `services.ServiceError`,
whose `status` has it, and anything else that goes wrong throws an `Error`.
Links are kept in `ws-services.toml`, the same file as nontainer's, with the
routes offered when each was made. `ws-service ls` shows what changed since,
`refresh NAME` takes on the routes offered now, and `remove NAME` unlinks one.

A handler that calls services uses its own session's links. What one call
leads to shares its deadline, makes at most 32 calls, goes at most four
sessions deep, and can't ask a session that is waiting for the answer.

A host grants the command and `services` in code together:

```ts
const tools = worldTools(ws, {
  services: {
    sessions: ['family'],
    open: (ref) => store.resolve(ref, { profile: profileOf(ref.split('@')[0]) }),
    onCall: ({ source, route, outcome, error }) => log(source, route, outcome, error),
  },
})
```

- **The name `services`** is the toolset's here. The agent's profile, those
  `open` gives and those of a test run can't have a host object or value of
  that name: rename it.
- **`sessions`** is whose services may be called, as `sendTo` is who may be
  written to. The agent can use every route they list, writes included. A
  function is given the session that asks, which is another than the agent's
  when a handler calls a service.
- **`open`** opens the commit that answers. Give it the answering session's
  own profile: its host objects are all a handler can reach. The files are
  frozen, so a handler changes data through a host object such as a database.
- **`timeout`** is the longest a call may take, 10 seconds unless given. A
  call that passes it, or is stopped, may still have changed something, and
  the caller is told the outcome is unknown.
- **`onCall`** hears of each call, with the reason one failed. The caller
  gets only the status, so what a handler throws stays with its session.
  `origin` is the agent's session, `caller` the one that asked, and `test`
  says the call was made in a test run.

With `services`, `ws-sessions directory` lists each offer's routes, and its
JSON rows gain `routes`. Delegates, forks and schedules don't get the grant.
A handler named `_name.js` can't be offered. A request body and an answer can
each be up to 1 MiB.

### Trying a command on test data

`ws-env run COMMAND` runs one terminal command on a throwaway copy of the
session, with test data of its own:

```sh
ws-env run --copy-live run-ts check.ts
ws-env run --copy-live ws-service call family:shared/calendar GET /api/events
ws-env run --copy-live sh -c 'COMMAND && COMMAND'
```

`sh` runs several commands on the same test data, given with `-c`, in a file
or on stdin. A pipe or `&&` outside the quotes is the outer shell's, on live
data. The copy has the session's files as they are, uncommitted edits included.
Test data starts empty, or as a copy of the live data with `--copy-live`.
Every service called in the run uses test data too, and the session can call
its own there, from code too and with no link, which it can't outside one. Changes to files and data are
discarded when the command ends. nontainer has the same command.

A host grants it with `environment`, whose `profile` gives the resources for
the command and for each service it calls:

```ts
const tools = worldTools(ws, {
  runTs: true,
  services,
  environment: {
    profile({ scope, target }) {
      const db = scope.resource(
        target,
        () => testDatabase(scope.copyLive ? databases[target] : null),
        (db) => db.close(),
      )
      return { code, hostObjects: { db } }
    },
  },
})
```

- **`scope.resource(key, make, close)`** makes a resource on first use and
  closes it when the run ends. Key it by the session it belongs to, so the
  command and the services it calls share it.
- **`target`** is the session whose code will run, `caller` the one that
  asked, `revision` the commit, and `route` a service's route, or null for the
  command itself. Return null to refuse.
- **The host decides what a run can reach.** It gets only the host objects,
  commands and variables this profile names, and the world can't tell whether
  one is live. Leave out whatever would change something real. Code can still
  use the network as the profile's `code` settings allow.

A run has `ws-service`, `services` in code and, with `runTs`, `run-ts`, so an
agent tests an integration by running the code that uses it. It has no `ws-sessions`, so
it can't send a note or start a delegate, and no `ws-env`. Like `services`, the
grant isn't passed to delegates, forks or schedules.

## Turns and the conversation

A harness frames each agent run as a turn:

```ts
const turn = await ws.turn(runId, { harness: 'my-loop' })
// … the run: each tool call commits on its own …
await turn.end('completed', { body: runMessages })
// one more commit: {tool: 'turn', runs: {[runId]: 'completed'}}
```

- **Statuses:** `completed`; `cancelled` (stopped from outside);
  `interrupted` (an error to resume from: `ws.turn(runId, {resume:
  true})` continues the run in place); `failed`.
- **The end** stores the run's body (the harness's format) in the
  conversation and commits what's left, stamped with the status and an
  optional message. A turn that changed nothing makes no commit.
- **An end that throws** (a `CommitConflictError`, say) still releases
  the turn. What it stored stays pending: `ws.refresh()` drops it, and a
  new turn can store the run again.
- **An interrupt, not a rollback:** a cancelled or failed run's files
  stay, and the harness keeps the run with a closing note in its body.
- **One turn at a time** per workspace; a fork has its own.
  `ws.runTurn(fn)` ends the turn however `fn` does (an abort is
  `cancelled`, any other error `failed`).
- **Its scope:** every turn attempt has one of its own (`turn.scope`), a
  resume included. Calls recorded in the call table attached to the
  workspace (`ws.attachCalls(table)`) carry the scope of
  `ws.turnForCall()` and its run (`turn.bind` names a run minted
  late). A turn that ends cancelled or interrupted stops its calls
  there and closes its scope, so a tool call still on its way runs
  nothing; calls an earlier turn left running go on.

**The inbox** carries words to an agent that is already working.
Anyone may `await inbox.put(text)` at any moment; a turn opened with
the inbox delivers what is queued as the next tool result lands, each
note behind a frame that says who is speaking. A loop that builds its
own messages sends them in a user message after the round's tool
results, the slot a model reads as someone speaking:

```ts
const inbox = ws.inbox() // the session's, shared by every tab on the store
const turn = await ws.turn(runId, { harness: 'my-loop', inbox })
// … as each tool result lands:
const { text, notes } = await turn.deliver({ vision: true })
// … send `text` in a user message after the round's results, with
// noteImages(notes) beside it, and the end settles what was delivered;
// as each model request goes out:
turn.sending()
```

To place the notes some other way, `turn.collect()` hands them back
and `inbox.render(notes)` renders them, behind a visible mark.

- **Delivery is at a tool result, never sooner:** nothing interrupts a
  run, and a run that ends without another tool call leaves its notes
  for the next turn. `turn.opening()` is the first message of a turn
  woken for what is waiting rather than by a prompt, with the notes in
  it.
- **Who is speaking:** a `principal` note is from whoever the session
  works for; a `mechanism` note is the machinery around the agent (a
  delegate's answer), framed as evidence rather than instruction.
- **States:** pending, then delivered (in an attempt that may yet be
  thrown away: a retry's `inbox.begin()` puts its notes back), then
  settled when the turn ends. A pending note taken back (`withdraw`, or
  `retire(ids)`, which ends notes in any state and returns where each
  was) ends withdrawn, so its producer can tell unread from read. A
  settled or withdrawn note is remembered for seven days (`doneTtl`), so a
  retried `put` of its id doesn't bring it back. `onDelivered` hears of
  every delivery, and so does each `inbox.listen(fn)` until the function
  it returns is called (for an inbox someone else made).
- **Named notes:** `put(text, {id})` returns the note already held
  under `id`, in whatever state, rather than queueing it twice; the same
  id with different text, kind, label, call or images is refused, unless
  `{ifAbsent: true}`, which keeps whichever came first. Unnamed notes
  get random ids.
- **Events:** an `event` note is from a system the session is connected
  to (`label` names it), framed as data that may be wrong or hostile.
- **Images:** `put(text, {images: [{png, label}]})`. The rendered text
  names them under the note (or says they were left out, with
  `vision: false`), and the harness hands the model the bytes
  (`noteImages(notes)`).
- **Waiting:** `inbox.wait(timeout?)` resolves with what is pending once
  something is, without delivering it.
- **Shared and durable:** `store.inbox(session)` is the session's inbox
  in the store's KV, beside the sessions and outside every one: every
  tab and worker on the store sees the same notes, a checkout unsends
  nothing, a fork starts with an empty one, and deleting the session
  deletes it. Each call is a new object on the same notes;
  `ws.inbox()` keeps one per workspace and closes it with the workspace
  (a frozen workspace has none). `new Inbox()` is one in memory,
  `new Inbox({ store: new KvInboxStore(kv, name) })` one by name in any
  `KVStore`, and `{store}` takes an `InboxStore` of your own.
- **Attempts and leases:** what a turn delivers belongs to its attempt;
  `inbox.begin()` starts another, putting back what the last one
  delivered, each note where it stood: behind any note still pending
  from before it. `wake.take` takes what is pending into an attempt of
  its own, so a tool result delivering at
  the same moment races it and each note goes to exactly one of them.
  A shared inbox renews
  the deliveries it holds every 30 s; one nobody renewed for five
  minutes, or whose tab Web Locks say is gone (`webLocks()`), is
  pending again, so a note a closed tab held is delivered rather than
  lost. A turn stuck for an hour (`maxHold`) lapses the same way.

**Schedule delivery.** Use a stable fire ID for retries.

```ts
await inbox.putSchedule('Tests passed', {
  origin: 'build', fire: fireId, label: 'ws-wake', command: 'check-build',
})
```

`putSchedule` records a fire receipt and updates the pending note in
one transaction. It returns the note, or `null` for a duplicate fire.
Each origin keeps its four most recent distinct texts with repeat
counts and the latest images for each text. The default `ws-cron`
frame reports a workspace event. The `ws-wake` frame identifies the
command that supplied the text. A new fire during delivery starts a
new group. If the earlier turn fails or its lease expires, the groups
rejoin and keep all receipts. Receipts remain until `doneTtl` after
the group settles or is withdrawn. Custom stores must support rows
without bodies and atomic replacement of bodies and images.

These notes and ordinary notes with `hold: true` wait for the next
opening. `pending()` includes them. `pending({ includeHeld: false })`
and tool-result drains skip them. Use `turn.opening()` for a wake or
`turn.opening({ woken: false })` to take only held notes and events before a
person's prompt. Lower-level hosts can use `inbox.drainOpening()`.
At opening, a workspace inbox checks the schedule names at the current
head. It withdraws held notes whose originating file is gone, unless
`final: true`. Pass `{ root }` to `store.inbox` for a custom root or
supply a `scheduleOrigins` callback to a standalone inbox.

**Wake policy migration.** `new Wake()` now allows unlimited woken turns.
Pass `new Wake(10)` for the previous cap, or `new Wake(0)` to disable
automatic wakes. A schedule can keep triggering model calls indefinitely.
Set a finite budget to limit that cost. `untilSettled` still defaults
to ten wakes and charges even a delegate's parent messages.

```ts
const wake = new Wake(10, { regainEvery: 60_000 })
// After each turn, before requesting another decision
await wake.ended(status, { toolCalls })
const decision = await wake.next(inbox)
if (decision.kind === 'message' || decision.kind === 'woken') {
  const [text, notes] = await wake.take(inbox, decision)
  // Start a turn only when notes were taken. Send text and noteImages(notes).
}
```

- A principal message refills the budget. A finite budget with
  `regainEvery` earns one wake per interval in milliseconds, up to the cap.
  `notYet.at` gives the earliest retry time in epoch milliseconds.
- `take` settles principal messages immediately. Woken notes stay claimed
  until **`await wake.ended(status, { toolCalls })`**. A failed wake
  returns its notes with a warning naming the previous tool count.
  Hosts using `turn.opening()` instead of `take` let `turn.end()`
  handle the opening notes and still report the status to `wake.ended`.
- Failed wakes retry after one minute and then five minutes. The third
  consecutive failure stops waking. Announce `spent` when `say` is true.
  Its `reason` is `failed` or `budget`. Cancellation, interruption and
  a failed principal turn stop waking immediately. Call `wake.heard()`
  when the person speaks again.
- Keep one policy per session. The budget and retry clock live in memory.
  The shared inbox persists notes and receipts independently of the policy.

The conversation lives in the branch (`__conversation__/`): an index
(the harness, the session, the runs in order, the session it was forked
from), the harness's record, and a body per run, read back with
`ws.conversation`. So a checkout rewinds it with the files, a full fork
carries it (as the child's), and a fresh fork starts without it.

## Schedule definitions

Read the immediate `cron/*.cron` files at one committed snapshot. This
opens no workspace, ignores staged edits and runs no commands.

```ts
const { commit, specs, errors } = await store.schedules('main')
for (const error of errors.values()) console.warn(error.path, error.message)
const check = specs.get('check')
if (check?.state === 'active') {
  console.log(commit, check.command, check.nextAfter(Date.now() / 1000))
}
```

- Pass `{ root: '/data' }` for a workspace rooted there. The default is
  `/workspace`. A missing session returns a null commit and empty maps.
- Pass `{ commit }` for a historical read. The full hash or unique prefix
  of at least seven hex digits must belong to the session's first-parent
  history. An explicit lookup rejects a missing session or unknown commit.
- Both maps use the filename without `.cron`. Each entry has a relative
  path and a revision, the SHA-256 of the exact bytes, including comments.
  A file in place of the directory yields an error keyed by `cron/`.

A UTF-8 file such as `cron/check.cron` holds one command. Comments that
start with `key=value` set options.

```text
# home=main since=2026-01-01T00:00Z tz=America/New_York
# Check the morning report
0 9 * * MON-FRI cat report.txt
```

Use five cron fields, `@hourly`, `@daily`, `@weekly`, `@monthly`, `@yearly`,
an elapsed interval such as `@every 7m` (at least `1m`) or a one-shot such
as `@at 2026-12-11T09:00:17`. The default zone is UTC. An interval counts
from `since`: the first run is one period later, whatever the calendar says.
Times and durations on a spec are in seconds. A recurring timeout defaults
to 90% of the shortest gap. A gap under an hour requires `writes=true`
for `canWrite`. One-shots allow writes and default to a one-hour timeout
and a one-hour late window.

`await parseSchedule(name, contents, session)` validates text or bytes
and returns a spec with `previousAt`, `nextAfter` and `matches`. A file
without a home or inherited from another session is `not enabled here`.
In its home it is `active` unless `paused=true`. A home requires `since`.
To adopt a validated file, commit the text returned by
`adoptSchedule(text, newSession, Date.now() / 1000)`. This resets the
home and start time, clears the pause and keeps ordinary comments and
the command. An `@every` schedule keeps its `since`, so its runs stay on
the same grid, and `resumed=` records when to start again. The host decides when to run work.

### Managing schedules from the terminal

Install both verbs in a profile. The terminal describes them to the agent.
The host supplies the clock and decides when to start a turn.

```ts
import { scheduleCommands } from '@agex-ts/world'

const commands = scheduleCommands({ timezone: 'Europe/Berlin' })
const ws = await store.open('main', { profile: { commands } })
await ws.terminal(`ws-at --name remind +20m 'ws-wake "check CI"'`)
await ws.terminal("ws-cron add --name check --every 5m 'run-ts check.ts | ws-wake -'")
await ws.terminal('ws-cron ls')
await ws.terminal('ws-cron next check -n 5')
await ws.terminal('ws-cron log check -n 5 --failed')
```

Pass options first and quote the time expression and the command
separately. Single quotes defer variables such as `$CRON_DUE` to the run.
Check the next times and zone the command prints. The default is UTC.
Use `--tz` to override it for one definition. Run checks in scripts and
print only actionable output. Empty input to `ws-wake -` sends no note.

- `ws-cron ls` lists all schedules. `ws-at -l` lists only one-shots, and
  `ws-at -r NAME` removes one. The next successful `ws-cron add` or
  `ws-at` addition removes this session's completed or expired one-shots.
  One-shots and schedules at least an hour apart can write files by
  default. For shorter gaps, pass `--writes` to allow file changes.
- `--every 7m` runs at elapsed intervals from creation and is stored as
  `@every 7m`. Added at 09:03, it first runs at 09:10. Editing the interval
  keeps the starting point, and resuming skips the runs missed while
  paused. To follow the clock instead, use fields such as `*/5 * * * *`.
- For a bounded check, use
  `ws-cron add --every 5m --until +2h 'run-ts check.ts | ws-wake -'`.
  `--until` also accepts an absolute `ws-at` time such as
  `2026-12-24T17:00` in the schedule's zone. The command requires at
  least one slot before the cutoff and stores the cutoff once in UTC.
  A file's `until=` takes an absolute time. Only recurring jobs allow it.
  No automatic run starts at or after the cutoff, even on catch-up.
  Running commands keep their normal deadlines. Expired checks show
  `done` and keep the file and history. Edit the cutoff to extend a job.
  Pausing and resuming preserve it. Manual runs and previews still work.
- `ws-cron next NAME` shows the name, zone and state of the working
  definition, then up to three future times in that zone.
  Use `-n N` for 1 to 100 times. Recurring previews start strictly after
  both now and `since`. A one-shot shows only its future time. A dash
  means there are no remaining times. Previewing never runs the command.
  You can preview paused, held and copied schedules even when the
  listing shows `-` under `NEXT`. A past one-shot can still run within
  its late window even though it has no future time to show.
- `ws-cron log NAME` shows retained outcomes by due time, newest first,
  in the working definition's zone. Missing or invalid definitions use
  UTC. With `--failed`, the limit applies to failures only.
- `ws-cron pause NAME`, `resume NAME` and `rm NAME` edit the working tree.
  Resume adopts a copied or handwritten file into the current session.
  A forked terminal call still writes its caller's home. Edits take effect
  on commit or landing. Listings include staged changes and invalid files.
  History and today's UTC counts cover retained shared fire rows.
- `ws-cron run NAME` tests the working definition with staged files, the
  scheduled environment, pipefail and the same write restrictions. It
  discards file changes and notes and records no occurrence. It can test
  paused and held definitions. **External effects still happen.** Use a
  test endpoint for commands that contact other services.
- Pass `hold(session, spec)` in the options to return a host hold reason
  or `null`, synchronously or asynchronously. Adds and listings show holds.
  Resume cannot release one. Pass the same policy to `Scheduler` or `runFire`
  to enforce it at dispatch. `runFire` checks before and after claiming a
  run. To stop work already in progress, set the hold first, then call
  `table.kill(id)` for matching live fires. Cancellation is too late once
  landing starts. Scheduled shells and delegates can inspect
  definitions and history but cannot edit or test through these verbs.

### Reading schedule status

Use `scheduleStatuses` to inspect the committed schedules in a workspace.
Pass the same `hold` policy as the clock. The optional `now` is in Unix seconds.

```ts
import { scheduleStatuses } from '@agex-ts/world'

const { commit, schedules, errors } = await scheduleStatuses(ws, { hold })
for (const [name, job] of schedules) {
  console.log(name, job.spec.home, job.state, job.hold, job.nextDue)
  console.log(job.running?.id, job.last?.summary, job.last?.error)
}
for (const error of errors.values()) console.warn(commit, error.path, error.message)
```

The snapshot includes the same `specs` and `errors` maps as `store.schedules`.
It reads the session's call rows once and batches output reads, retrying
if the branch moves. It never ticks the clock or recovers expired leases.
A job can be `active`, `running`, `paused`, `held`, `not enabled here` or
`done`. `nextDue` is null when no run is scheduled. A live occurrence
remains visible in `running` even while a host hold is taking effect.

Like `ws-cron log`, `history` covers retained outcomes for the name, newest
first. `last` is the first entry or null. `counts` groups retained outcomes
due today (UTC) by state. Each entry includes the nominal `due`, actual
`started` and `finished` times in Unix seconds, and the stored `outputTail`.
Skipped and missed occurrences have no start time. After trimming, a
one-shot can still be `done` with no retained history.

### Ticking schedules from a host

Give `Scheduler` the open workspaces it may serve, all from one `Store`.
The host chooses when to tick, which workspaces to keep open and whether
to start a turn after a wake. The clock starts no timer.

```ts
import { Scheduler } from '@agex-ts/world'

const clock = new Scheduler([ws], {
  maxWorkers: 8,
  perSession: 2,
  onWake: session => console.log('Check the inbox for', session),
})

// Call this from the host's clock, for example every few seconds.
async function poll() {
  for (const { session, name, due, result } of await clock.tick()) {
    result.then(outcome => console.log(session, name, due, outcome.state), console.error)
  }
}

await poll()
// At shutdown, stop polling and wait for dispatched commands.
await clock.close()
```

- `tick(now)` takes Unix seconds, defaulting to wall time. Concurrent ticks
  on one clock run in order. Each returns the occurrences it dispatched,
  including skips and misses. Await each `result` to see its `FireResult`.
  A failed session poll warns and leaves other sessions eligible. A storage
  error before claim leaves the occurrence eligible for the next tick.
- To change the live set, pass a function that returns an iterable of
  workspaces or a promise for one. Closed, frozen, deleted and delegated
  sessions are ignored. A tick reads the latest committed definitions,
  even when another tab changed the branch. It never creates a session.
  `close()` refuses future ticks and leaves workspaces open.
- Recurring runs start after both the file's `since` and the clock's first
  tick. After a restart, the session's shared call table supplies the
  last safe heartbeat, checkpointed about once a minute. A late tick offers
  the latest due occurrence and counts earlier ones within one interval
  (at most a day) in `CRON_MISSED`. It records up to 50 older misses from
  the preceding day per schedule. A one-shot can run on the first tick
  within its late window. A paused or held one-shot waits until released
  or expired. A one-shot first seen after its window expires stays silent.
- The concurrency limits above are the defaults for one clock. Overflow
  records a `queue full` skip. Clocks sharing the store use the same
  occurrence claims. Pass `hold(session, spec)` to check host policy
  before allocating a worker and again on the revision used by `runFire`.
- A tick reconciles changes, requests cancellation for stopped schedules
  and recovers owed alerts even with an unchanged head. `onWake` signals
  new held inbox notes, including invalid definitions and recovered
  alerts. Check the inbox at startup for earlier notes. Use `Wake` to
  decide when to open a turn and how many automatic wakes to allow.

### Running one occurrence

The host calls `runFire` with an open workspace and a schedule name.
It runs the committed command in a scheduled terminal. By default the
shell has no `ws-sessions`. For either `Scheduler` or `runFire`, a host
can grant delegation for one occurrence at a time.

```ts
const clock = new Scheduler([ws], {
  scheduledRunner: (home, spec, id) =>
    approved(home.session, spec.name, spec.revision) ? runnerFor(id) : null,
})
```

The host supplies `approved` and `runnerFor`. Return a `SessionRunner`
that honors its abort signal and gives unattended work only the tools
it needs. A run can ask multiple times and incur model costs. Set the
host's policy accordingly. A preview (`ws-cron run`) never asks for this
grant.

A new delegate sees the command's current snapshot, including earlier
writes in the same command. Its own edits stay on its branch. Omit
`--name` on recurring asks so each gets a fresh name. Within a run,
only that run's delegates can be managed. The shell can use `--wait` or
`result` to collect an answer. The occurrence waits for the remaining
delegates and includes uncollected reports with any `ws-wake` text in
one alert. A quiet answer with `--allow-nothing` adds nothing. Cancelled
runs discard staged reports. Use `ws-sessions list -a` back in the chat
to see scheduled delegates too.
The host can recover outstanding work at startup without opening a
workspace. Both `due` and `now` use Unix seconds.

```ts
import { inboxAlerts, runFire, recoverFires } from '@agex-ts/world'

const ws = await store.open('home')
await ws.files.write('cron/build.cron', [
  '# home=home since=2026-01-01T00:00Z',
  '@hourly echo report > build.txt && rm cron/build.cron && ws-wake "build passed"',
].join('\n'))

// Use this session's inbox on dispatch and recovery. A held note waits
// for turn opening and its receipt survives delivery and restart.
const alert = inboxAlerts(ws.inbox())
const due = Date.parse('2026-01-01T00:00Z') / 1000
await recoverFires(store, 'home', { alert, now: due })
const result = await runFire(ws, 'build', { due, now: due + 5, alert })
console.log(result.state, result.commit, result.wake, await ws.inbox().pending())
await ws.close()
```

- A shared call row keyed by `fireId(name, due)` claims the occurrence.
  A retry returns `duplicate`. A different occurrence of a running schedule
  is skipped. A paused one-shot can resume during its late window.
  Omit `due` to select the latest occurrence. Use `manual: true` to request
  a distinct occurrence at `now`, even while the definition is paused.
- The command gets `CRON_ID`, `CRON_DUE`, `CRON_FIRE`, `CRON_MISSED`,
  `CRON_LAST` (last successful due time) and a private `TMPDIR`.
  Checks more frequent than hourly run on a frozen view unless granted
  writes. A writable scratch may only remove its own file under `cron/`.
  A normal nonzero exit still lands permitted changes. Kills and
  timeouts discard them. The latest conflicting or lost fork stays for inspection.
  To stop a running fire, call `store.calls(session).kill(fireId(name, due))`.
- `ws-wake TEXT` or `ws-wake -` buffers text until landing succeeds,
  even on a nonzero exit. A failed exit adds a failure report unless
  the file sets `notify=none`. A loss discards the draft and reports
  the loss alone, subject to the same setting.
  The sink receives a stable per-session id, origin, command, fire id,
  label, text and a final flag for a self-removal. Return true for a fresh
  alert and false for an existing receipt. Throwing or omitting the sink
  leaves delivery pending. Keep receipts even after consuming the alert.
- After a lease lapses, recovery checks the session's first-parent history
  for the landing commit before releasing a buffered success. Without a
  matching commit, it records a loss. It never reruns a claimed command.
  `recoverFires` returns whether the sink accepted a fresh alert.

## The call table

A session's calls, as every tab on the store sees them: one row per
call a loop records, with its tool, the start of its command, when it
started and ended, what became of it, and the output the agent read.
It is the session's record of the calls its tools run and of the
delegates they made, kept in one set of rows changed together, so
anyone holding the store reads both (`store.calls(session)`) without
opening the session.

```ts
const calls = store.calls(ws.session) // shared; new CallTable() is in memory
const live = await calls.start('terminal', command)
// … run it, stopping when live.signal aborts (a kill), then:
await live.finish('done', { output, error })
// from anywhere on the store:
await calls.calls() // every call kept, oldest first
await calls.kill('t3') // another tab's call: a request its owner carries out
await calls.wait('t3') // the call once it has ended
```

- **States:** `running`, then `done`, `failed`, `killed`, `held` (a
  forked call whose change no longer applied), or `lost`. The newest
  100 finished calls are kept (`keep`), with their outputs.
- **Leases:** a running call's row names its owner, the table running
  it, which renews it every 30 s. `reconcile()` finds a call lost once
  nobody renewed it for five minutes, or at once where Web Locks say its
  owner is gone, and tells the agent in a note in the session's inbox
  (one note per call, `noteId(id, owner)`, framed as the workspace
  reporting on its own tool calls). Reads never change the table; a
  table reconciles as it starts, kills or waits for calls, and on its
  beat while it runs them.
- **Fencing:** a forked call (`runForked(ws, tool, call, { live })`)
  asks its table before landing its change; a call found lost or killed
  first holds or drops it, and once it has claimed the landing a kill is
  too late.
- **A runner of its own** (a delegate's runs) writes rows through
  `calls.records`, naming `calls.owner` as their owner, then
  `calls.adopt(id, onKill)` for the live handle. The first kill calls
  `onKill`; one that throws is reported, and the kill stands. It checks `calls.admit(rows, scope, run, what)`
  in the change that adds the row, as `start` does.
- **Turn scopes:** `start(tool, command, {scope, run})` records the
  turn attempt and run a call started in. `calls.cancel({scopes})`
  stops the calls of those scopes and closes them (for `orphanAfter`),
  so a start in one throws `ScopeClosedError`.
- **Unsaying:** `calls.unsay(runs)`, for an edit that cuts turns from
  the conversation, selects the calls of those runs, every attempt of
  each, and closes their scopes: a running one ends without a note, a
  finished one's pending note is withdrawn, and the row is marked
  `quiet`, which `ws-ps` does not list. A kill or a cancel leaves a
  detached call's end note to say it was stopped.
- **Delegates' runs** are rows too (`tool: 'sessions'`): the child,
  the task, the follow-ups asked of the run, and its answer as the
  row's output, told in the run's note. `calls.children()` holds a
  record per child (its fork point, pin, last touch, and the run that
  asked for it), and `calls.pin(name)` exempts one from the sweep.
  `calls.unsay(runs)` unsays the children those runs asked for.
- **The sweep:** `calls.sweep({idle, spare})` deletes the
  sessions finished work left behind once they go `idle` ms unused, and
  returns their names. Two kinds go: the scratch session of a call that
  ended `held` or `lost`, and the branch of a delegate's child that is
  unpinned, has no run in flight and no answer a turn is reading, and
  has gone `idle` since its last ask, pin or run end. Reading an answer
  doesn't count. The child's record stays, `expired`; its answers go
  with the branch. Nothing sweeps on its own: an embedder schedules it,
  as it does `store.clean()`, on a table built with `store` (as
  `store.calls()` and a `Sessions` helper's are).

**A call your own loop runs.** A harness's own tool, or a coordinator
applying what an external worker returned, records its call with
`calls.start` and runs it with `runForked(ws, tool, call, { live })`,
so a kill and the land agree on which came first. The change is staged
on the call's scratch session, and reaches the workspace only through
the land, which follows the claim: the one change to the rows that
checks for a kill request and marks the call landing.

```ts
const live = await calls.start('worker', "apply the worker's files", { scope, run })
let landing: Landing
try {
  ;[, landing] = await runForked(ws, 'worker', async (scratch) => {
    live.signal.throwIfAborted() // a kill that came first
    const res = await fetch(workerUrl, { method: 'POST', body, signal: live.signal })
    const files = validate(await res.json()) // throw, and nothing lands
    for (const [path, text] of Object.entries(files)) {
      await scratch.files.write(path, text) // staged: the workspace doesn't see it yet
    }
  }, { live })
} catch (e) {
  // a kill that stopped the worker throws here too
  await live.finish(live.killed ? 'killed' : 'failed', { output: String(e), error: true })
  throw e
}
const state = live.killed ? 'killed' : landing.held !== null ? 'held' : 'done'
await live.finish(state, { output: '…', commit: landing.commit, held: landing.held })
```

- A kill before the claim wins: the change is dropped with the scratch
  session (`landing.killed`), and `kill()` resolves `true`. Once the
  claim is made, `kill()` resolves `false`, too late, and
  `calls.wait(id)` resolves the row as `finish` records it: `done`, with
  the commit the change landed as. On a shared table both are changes
  to the store, so this holds between tabs.
- A kill interrupts the scratch session, which doesn't reach a request
  the call waits on. `live.signal` does: the first kill aborts it,
  whether it came from this table, a `cancel`, or another tab's request
  carried out on the table's watch. A listener added after the abort
  is never called, so check `signal.aborted` (or `throwIfAborted()`)
  before handing work on. This is nontainer's `live.on_kill(hook)`,
  which calls a hook registered late at once.
- A tab that closes after the claim leaves the row to be found lost,
  still marked landing: the agent is told the change may have landed,
  and the commit tagged `{ tool: 'worker' }` says whether it did.

## Compaction's record

Past a token budget, a loop replaces the earlier turns, in what the
model is sent, by one summary. The stored conversation is never
rewritten. The world keeps the record of each fold, under
`__compaction__/`, so it goes where the conversation goes: a rewind
takes back the folds made after it, a full fork carries them, a fresh
fork starts without them, and a merge never brings another session's.

```ts
const folds = await ws.compaction.folds() // oldest first
const fold = await ws.compaction.inForce(messageIds) // null: send everything
await ws.compaction.record({ through: lastFoldedId, summary, runs: 4 }) // lands with the turn
```

- **The anchor:** a fold names the last message it covers by its id in
  the loop's history. It's in force only while that message is in the
  history; otherwise an earlier fold whose anchor is, or none.
- **The loop's choices:** when to fold, what a fold covers, what it
  splices into a request and how the summary is written. The helpers
  are there to use or not: `Policy(budget, window)`, `summaryRequest()`,
  `summaryMessage(summary)` and `ACK` for the pair spliced in its place,
  `reduce`, `transcript` and `chunks` for a history too large to
  summarise in one request, `estimateTokens`, and `COMPACTION_MARK` /
  `isOurs` for the ids of inserted messages.
- **The event:** a new fold is streamed as `Compacted`.

## Media

Bytes worth keeping once and outside every session's history, the full
images a run record refers to, go in the store's media store, by the
SHA-256 of their bytes. It is one per store, shared by every session
in it, and nothing in it is versioned: a checkout, an undo or a fork
moves only references, and kvgit's sweep never touches it.

```ts
const { sha256, bytes } = await store.media.put(png) // the same bytes are kept once
const back = await store.media.get(sha256) // null once swept
const removed = await store.media.sweep(inUse) // past an hour, what `inUse` lacks
```

- **What's in use:** the harness says, since the references are in its
  records; `sweep(keep, { minAge })` keeps everything in `keep`, and
  anything put within `minAge` seconds (an hour by default), so an image
  a turn put before committing its reference stays.
- **Put again, kept again:** putting bytes already kept starts their
  minimum age again, and a sweep doesn't remove bytes put while it runs.

## Traces

A session's conversation, mounted beside its files as markdown a model
reads: another agent learns from what a session went through, not only
from what it produced. The store says how to read each harness's runs:

```ts
const store = await Store.open(kv, { traces: { neutral: new NeutralTraces() } })
await ws.files.attach('analyst', 'an', { trace: true, since: 'analyst@a3f9c2e' })
// an/ holds the files, an/.trace/ the conversation, at the same commit
```

The agent's spelling is `ws-git worktree add --trace [--since <ref>] an
analyst`. With nothing mounted, `ws-git ls analyst .trace/runs` lists the
runs and `ws-git show analyst:.trace/index.md` reads one file.

- **The files:** `README.md` (whose conversation, at which commit),
  `index.md` (one line per run: status, time, calls, errors, files,
  tokens, input), `system/<hash>.md` (each distinct prompt once), and per
  run `run.md` (its facts, input, reply and a line per tool call),
  `changed.md` (the files it changed, commit by commit) and `events/`
  (one file per event). `grep -l notes.md */.trace/runs/*/changed.md`
  finds the run that wrote a file.
- **What a run changed** comes from the branch's history: the commits
  after the run before it landed, through its own landing, the host's
  among them, and nothing from before the session's fork.
  A run with an [expired](#expiring-old-commits) commit among them has
  no count of files (`-`), and `changed.md` says how many can't be read.
- **`since`** marks the runs new since a state with `+` (a ref, or a bare
  commit of the session traced): a run that landed before it and again
  after is new.
- **Lazy and read-only:** nothing but the index is read until the trace
  is, and each file renders on its first read. It hides a `.trace` the
  tree holds of its own. A state with no conversation is refused, and so
  is one a harness wrote that the store has no source for. With
  `traces`, every session's conversation is readable store-wide.
- **The shape:** a `TraceSource` reads one stored run into the neutral
  `TraceRun` (status, times, model, token counts, the system prompt, and
  events: user, assistant, thinking, and one per tool call with its
  result), and `Trace` renders every file from it, the same whichever
  harness wrote the run. `NeutralTraces` reads runs stored in that
  shape itself (`neutralBody`), which is how the corpora seed them.
- **A port of nontainer's projection**, checked against its trace corpus
  byte for byte, and its ws-git scripts for what the verb prints.

## Planes

A harness's own records in the session, beside the files and the
conversation, under `__plane__/<name>/`: code and tools never see them,
and a commit, a fork or a checkout carries them with everything else.
A write lands with the next commit. agex keeps a task's spec, inputs,
state and value on its `__task__` plane.

```ts
const plane = ws.plane('__task__')
plane.set('state', { status: 'running' }) // lands with the next commit
await plane.get('state') // pending writes included; null for none
await plane.keys() // sorted
```

## The agent's git

`ws.index` is the agent's own git over the session: an index it fills
across several edits, commits it names, and a log of just those. It is
metadata over the session's history (a blob at `__ws_git__`), so the
framework's commit per call never disturbs what the agent is composing:

```ts
await ws.index.stage(['/workspace/a.py'])
const commit = await ws.index.commit('add a') // the staged set, or all modified
await ws.index.status() // {staged, unstaged, added, removed, mergeSource, …}
await ws.index.log() // the agent's commits, newest first
await ws.index.checkout(commit) // files back, as a new commit
await ws.index.tags.add('v1') // the agent's own bookmarks
```

- **An agent commit holds exactly what it committed:** paths outside it
  are put back for the commit and restored after, in a bookkeeping
  commit (`ws-git.restore`) that `ws.log()` leaves out (`{kind: 'all'}`
  shows it; `{kind: 'agent'}` is the agent's alone).
- **A fork starts afresh:** no index, no head, no tags, and the commit
  it started from recorded as its `base`, so its first commit takes only
  what it changed.
- **The tools `ws-git` and `ws-git.*` are reserved** to these commits:
  `ws.commit` refuses them.

**`ws-git`** is the same git as a terminal command, for the agent:
give it in the profile, and the shell has it.

```ts
import { wsGit } from '@agex-ts/world'
const ws = await store.open('main', { profile: { commands: { 'ws-git': wsGit } } })
await ws.terminal('ws-git status')
// stage/add, unstage, reset, commit, status, diff, log, show, ls,
// checkout, tag, stash, branch, merge, revert, cherry-pick, worktree,
// sparse-checkout, help
```

To read another session, list its files and then print the one you need.
The terminal's description teaches both:

```sh
ws-git ls -r analyst              # every file, at its last commit
ws-git ls analyst@3c1e9a0 app     # one directory, at one commit
ws-git show analyst:app/index.html
```

`ws-git ls-tree` is the same verb, and `<ref>:<dir>` works too. Listing
reads names only.

It is a port of nontainer's `ws-git`, and prints what it prints, word
for word: `tests/wsgit-corpus/` holds nontainer's recorded scripts
(every command's stdout, stderr and exit code), and the world's test
replays each one and compares.

Work comes back across sessions by three verbs, one three-way engine:

- **`ws.merge(session)`** brings another session's committed work: at
  its agent's last commit, refused while either side has ws-git work
  uncommitted. It brings files only; the cache, the conversation and the
  agent's git stay this session's. After a checkout past an earlier merge,
  or `abortMerge`, it brings that merge's work again, as git does after a
  reset.
- **`ws.revert(commit)`** undoes one commit's change as a new commit;
  **`ws.cherryPick('session@commit')`** brings one. A commit's change is
  measured in the agent's graph, so a delegate's commit brings its own
  work and nothing it inherited.
- **Conflicts** land as markers in the commit (`conflicts` in the
  outcome) and stay outstanding, refusing other moves, until the markers
  are gone or `ws.index.abortMerge()`. Something no rule settles (a file
  made a directory) isn't merged at all.

**`ws.land(base, theirs, { info, expectHead })`** applies work run
apart, outside the agent's git: the change between two exact states
(`session@commit`) lands as one commit, files and cache only. A file or
cache key this session changed differently since refuses all of it
(`LandConflictError`), and `expectHead` refuses a head that moved
(`HeadMovedError`). **`store.scratch('session@commit', name)`** opens a
writable session whose head is that commit, for the work to run in.

## Views, takes and attachments

**A narrowed fork** sees only some paths: `ws.fork(name, {paths:
['auth.py']})`. Its branch still holds everything (so the merge back
is an ordinary three-way); its files list and read only the view.
It may create a path anywhere, which joins its view, but changing or
removing a path outside the view is refused (`EACCES`). `paths: []` is
an empty view. `ws.view` reads it, and `ws.diff` names what a narrowed
session was given (`seed`), splitting its changes into `inSeed` and
`elsewhere`, so a delegate's collateral doesn't go unnoticed.

**`ws.checkout(ref, {paths})`** takes paths from anywhere: another
session by name (at its agent's last commit), `session@commit`,
`session@tag` with that session's own `ws-git` tag, or a store tag. A
file is taken; a directory is mirrored (what `ref` lacks there is
removed). The commit records `takenFrom`, the files taken, and what was
removed.

**`ws.files.attach(ref, at)`** mounts another session's tree, frozen,
read-only, at `at`: for reading a delegate's work in place before
deciding to merge it. Not versioned, not carried by a fork, gone when
the session closes; `detach(at)` and `attachments()` go with it. The
agent's shell and code see it too. `{ trace: true }` mounts the
session's conversation beside it, at `<at>/.trace` ([Traces](#traces)).

**Ignore patterns** (`store.open(id, {ignore: ['*.log', 'node_modules/']})`,
a `.gitignore` subset) name paths that are never work, as is anything
outside the root: ws-git, diffs and merges leave them out (a merge keeps
this side's copy), and a directory take skips them unless named. They're
still written and read back. Forks inherit them.

**Scratch folders** (`store.open(id, {scratch: ['tmp/']})`, the same
patterns, matched from `/`, so `/tmp` too) hold files that are never
saved: they stay in memory while the workspace is open, 256 MB at most,
and no commit has them, so no fork, merge or checkout does. An ignored
file is in every commit's history, one version per rewrite, and a
scratch file in none. A background call shares its session's. A file
saved before its folder was scratch leaves the session when it is next
written. Where `/tmp` is scratch it is always there, without being made.

## Skills

Packaged instructions, as Claude Code lays them out:
`<root>/skills/<name>/SKILL.md`, with frontmatter (`name`,
`description`), and any files beside it.

```ts
const skills = [starterMarkdown, { name: 'media', files: { 'SKILL.md': md, 'helpers/make.ts': ts } }]
const ws = await store.open('alice', { profile: { skills } }) // mounted read-only
await toolInstructions(ws) // the pacing notes, then one line per skill
```

- **The embedder's skills are mounted** (the profile's `skills`): each
  read-only at `<root>/skills/<name>` on every open, forks included. Not
  being the session's files, ws-git never sees them and no commit
  carries them.
- **An agent's own skills are files it writes** there, beside the
  mounted ones, and they're its work like any other files. There's no
  installing a skill as session files: a copy the framework committed
  would read in ws-git as work the agent never did.
- **Discovery** is the tool text's: `skillCatalog(ws)` lists every
  skill's name and description, and `toolInstructions` carries it. The
  shell and code read the rest as files.

A directory that holds only mount points (`<root>/skills` before the
agent writes one of its own, or `/reviews` under an attachment at
`/reviews/alice`) reads as a directory: it lists, and the shell can
enter it.

## Delegation

A delegate is a fork: `Sessions` is the calling convention over `fork`,
`diff`, `checkout` and `merge` that hands one to an agent loop and
collects what it says back. The loop is the embedder's, a
`SessionRunner`:

```ts
const sessions = new Sessions(ws, {
  async run(session, task, { budget, forkedAt, signal }) {
    // open `session`, run its turns on its own ws.inbox() until it settles
    return reply // a string, or {text, status, artifacts, provenance}
  },
}, { inbox: ws.inbox() })
const job = await sessions.ask('polish the report', { paths: ['report.md'] })
// … later: the answer comes back as a note in ws.inbox(), or
const answer = await sessions.result(job.name) // JobRunningError until it lands
await ws.merge(answer.branch) // or checkout(answer.branch, {paths}), or leave it
```

- **`ask`** forks under a scoped pet name (`alice.sleepy-otter`) at a
  real commit (pending writes land first) and starts the run;
  `{wait: true}` returns the answer. `paths` narrows what the child
  sees. A fork of this session starts with a fresh conversation
  (`inherit: 'full'` brings it along); `forkFrom` starts it elsewhere (a
  session as it is now, a store tag, `session@commit`), carrying that
  state's conversation unless `inherit: 'fresh'`; `resume` gives a child
  its next task on the same branch. A child runs one task at a time, and
  at most `maxWorkers` (4) run at once.
- **Every run is a row** of the helper's call table (`calls`, or one of
  its own in memory), so `ws-ps` lists it and a kill stops it. An ask
  made in a turn records the turn's scope and run: with the table
  attached to the workspace (`ws.attachCalls`), a turn that ends
  cancelled or interrupted stops the delegates it asked for, and an ask
  in a stopped turn starts nothing (`ScopeClosedError`).
- **An answer comes back as a note:** each run's answer is put in the
  session's inbox (`inbox`, which the helper needs) as one `mechanism`
  note, the answer with it (`note.answer`), so a harness delivers it as
  any note. `result` reads the latest run's answer and changes nothing;
  `collect` reads it and takes its note back while still pending, for
  the `sessions result` verb, an ask that waited, and a host that hands
  the answer on itself. `list()` shows the jobs; `jobs(table)` reads
  the same from a call table alone, such as `store.calls(session)` for
  a session no workspace has open (`{unsaid: true}` keeps the children
  an edit unsaid too).
- **Asking a delegate still working:** a `resume` while the child's run
  is in flight goes into that run, as a `principal` note in the child's
  own inbox (`store.inbox(child)`, which the delegate's turns read from).
  The ask returns the job, with the follow-up in `job.asks`. When the
  run lands, a follow-up it delivered is `read`; one it never read is
  `carried` into the next run, started at once, with every such ask in
  its prompt. Each run answers in its own note. Options that would shape
  a new run (`paths`, `budget`, `forkFrom`, `inherit: 'full'`) are
  refused while one is working; a `runner` is used only by a run the
  ask starts.
- **Everything a delegate wrote is its answer.** One that never used
  ws-git answers at its branch head; one that committed and then wrote
  more has the remainder committed for it, unless a merge of its own is
  unresolved (then `answer.uncommitted`, and a merge refuses it).
  `answer.changed` groups its paths into `seed` and `elsewhere`, and
  `provenance.chain` names every hop behind it.
- **`untilSettled(runTurn, sessions, inbox, {prompt})`** is the loop a
  runner drives a delegate with: a reply given while the delegate's own
  delegates are out, or a note is waiting, is it waiting, so it's woken
  (`runTurn(null)`, which opens with `turn.opening()`) until nothing is
  outstanding, or its wakes run out (a `Wake` with `maxWakes` as its
  budget and no refill).
- **`cancel`** kills the run's row: its signal is aborted, its answer
  discarded, and once it has ended a note says it was stopped (the job
  reads `killed`). The branch stays. Follow-ups the run was to answer
  are left `unanswered` and their notes withdrawn; an earlier run's
  answer keeps its own note. **`pin(name)`** exempts a child from the
  retention sweep, `sessions.calls.sweep(...)` (`{pinned: false}` puts
  it back).
- **From code,** a host method declared `withCall` asks with `{call}`,
  so the fork runs as part of the code's call; `Sessions.of(ws)` finds
  the session's helper.

## Conformance

`@agex-ts/world/conformance` holds nontainer's harness corpus (its
exported scenarios, synced with `scripts/sync-corpus.mjs`) and a runner:
`runScenario(scenario, harness)` plays a scenario against a harness
through a scripted model, and `check` says how it differs from what the
scenario expects (including a turn that leaves script steps unused:
a harness that stops early). A harness declares its capabilities, and the
scenarios it covers apply, and `knownGaps` names the checks a harness is
known to fail, so a gap that closes is noticed. The package's own
reference harness passes every scenario, tiers 0 to 6; with
`delegation`, a harness hands the runner a `CorpusDelegates`, which runs
each delegate as a session of that harness through `untilSettled`. A
turn that ends cancelled stops the delegates it asked through the call
table the helper attached to the workspace. A checkout act unsays the
turns it cuts, as a host's edit does: `unsay` of their runs on that
table.

Tier 6 needs `detach`: calls in the background. The runner gives each
scenario's workspace a `gate NAME` command, which holds a `terminal`
call open until the script ends it (`call_ends`) or stops it on the call
table (`stop_call`), so a call spoken over is still running when the
note arrives, whatever the machine's speed. Each such call's row is
checked once it has ended: its state, whether it came back as a
stand-in, and whether its end was told in a note that opens as
`END_NOTE` says (with `HELD_LINE` when its change was held). Events
can be acts between turns, and a woken turn runs through the
session's `wake`.

The same script syncs every other corpus nontainer shares into `tests/`:
its ws-git scripts, trace cases, schedule cases and delegate output.
`nontainer.commit` records the commit they came from.

```sh
node scripts/sync-corpus.mjs ../../../nontainer          # its origin/main
node scripts/sync-corpus.mjs --check ../../../nontainer  # only compare
```

CI makes the same check every day and on each pull request, and warns when
nontainer's `main` has moved ahead. Never edit a synced file to make a test
pass. Skip the case in the test instead, and say why there.

## Layout

| key | value |
|---|---|
| `__file__<abs path>` | a file's bytes |
| `__meta__<abs path>` | `{size, createdAt, modifiedAt, isDir}` |
| `__cwd__` | a working directory older commits hold; nothing reads it |
| `__cache__/<key>` | a cache entry |
| `__conversation__/…`, `__compaction__/…` | the turn's records |
| `__plane__/<name>/…` | a harness's own records (`ws.plane(name)`) |
| `__ws_git__` | the agent's git: index, head, merge, tags |
| `__ws_view__` | a narrowed fork's view and seed |
| `world:media:<sha256>`, `world:media-at:<sha256>` | the media store's bytes and when each was last put, outside every commit |
| `world:inbox:<session>/…` | a session's shared inbox: `state`, `note/<id>`, `image/<id>/<n>`, outside every commit |
| `world:calls:<session>/…` | a session's call table: `state`, `out/<id>`, outside every commit |

Content and metadata are separate keys, so unchanged content keeps its
stored blob.

## License

MIT
