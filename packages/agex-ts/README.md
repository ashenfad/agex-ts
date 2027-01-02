# agex-ts

Agents that act by writing TypeScript and running a shell, in a
versioned world. The TypeScript counterpart of
[agex](https://github.com/ashenfad/agex), matching its meaning.

An agent works in a workspace from
[`@agex-ts/world`](https://github.com/ashenfad/agex-ts/tree/main/packages/world): files, a shell, a code kernel in a
worker, and the conversation, all on one branch of a versioned store.
A rewind is a checkout, a fork is cheap, and everything the agent did
is a commit. agex-ts is the loop over it:

- **Sessions:** chat with an agent over a workspace, turn by turn,
  streaming as it goes.
- **Tasks:** a typed call (`rank({ scores })`) that runs an agent on a
  world of its own and hands back a checked value.
- **Agent-defined tasks:** the agent's own code hands work to helper
  agents (`agex.task(...)`).
- **Delegation:** an agent asks delegates, each on a fork of its world.
- **Folding:** a long conversation is summarised as it grows, within a
  task as well as across turns.
- **Any [AI SDK](https://ai-sdk.dev) model** (on its v4 provider
  spec), in Node or a browser.

## Install

```bash
npm install agex-ts @agex-ts/world @agex-ts/kvgit @ai-sdk/anthropic zod
```

Any AI SDK provider built on `@ai-sdk/provider` 4 works in place of
`@ai-sdk/anthropic` (4 or later). `zod` is for task types (any Standard
Schema that gives its JSON Schema works). Node 22 or later.
With pnpm 11, add the one `pnpm-workspace.yaml` entry in
[kvgit's install note](https://github.com/ashenfad/kvgit/blob/main/ts/README.md#install).

## Quick start

```ts
import { Memory } from '@agex-ts/kvgit/backends/memory'
import { Store } from '@agex-ts/world'
import { createAnthropic } from '@ai-sdk/anthropic'
import { Agent } from 'agex-ts'
import { z } from 'zod'

const model = createAnthropic({ apiKey: process.env.ANTHROPIC_API_KEY })('claude-haiku-5-5')
const agent = new Agent({ model, primer: 'You work in a sandboxed workspace. Be brief.' })

// a session: the agent works in a workspace, turn by turn
const store = await Store.open(new Memory())
const ws = await store.open('notes')
const chat = agent.session(ws)
const out = await chat.say('Write a haiku about rivers to /workspace/haiku.txt')
console.log(out.status, out.text)
console.log(await ws.files.readText('/workspace/haiku.txt'))

// a task: a typed call on a world of its own
const factor = agent.task({
  name: 'factor',
  instructions: 'Factor n into its primes, smallest first.',
  params: { n: z.number().int() },
  returns: z.array(z.number().int()),
})
console.log(await factor({ n: 391 })) // [17, 23]
```

The repository's
[`examples/`](https://github.com/ashenfad/agex-ts/tree/main/packages/agex-ts/examples)
has this as a script (`quickstart.mjs`), and one where an agent hands
work to helpers (`helpers.mjs`). They run from a clone: `pnpm install &&
pnpm -r build`, then `node examples/<name>.mjs` in `packages/agex-ts`
with `ANTHROPIC_API_KEY` set.

## Worlds

A workspace is one session of a `Store`, which keeps every session as a
branch of one versioned key-value store: in memory, in SQLite
(`@agex-ts/kvgit/backends/sqlite`, Node) or in IndexedDB
(`@agex-ts/kvgit/backends/idb`, browsers). The workspace's README
covers what an agent can do there and what the host can grant it: host
objects, values, secrets, terminal commands and skills, given as a
`profile` when a session opens.

## Sessions

```ts
const chat = agent.session(ws)

const out = await chat.say('make a flashcard app') // Outcome: status, text, head, events
for await (const event of chat.stream('add a timer')) render(event) // TurnEvents as they happen
await chat.inbox.put('also add a shuffle button') // reaches the model after the next tool result
chat.cancel('stopped by the user') // the turn ends cancelled, its work kept
```

- **A turn is one run.** The model is asked, the tools it calls run
  against the workspace (each change committed as it lands), and the
  loop goes round until the model answers without calling one. The
  turn's end stores the run and lands a commit stamped with how it
  ended.
- **The tools** are the world's: `terminal`, `run_ts`, `file_write`,
  `file_edit`, and `view_image` with `toolOptions: { vision: true }`,
  plus any of your own (`tools`, in the same shape; one named like a
  built-in replaces it). With vision on, the images a note carries go
  to the model in the notes message, after the text naming them, and
  `media` keeps them by reference as it does a tool's.
- **TypeScript in pipelines.** With the built-in `run_ts`, the terminal
  also offers `run-ts`, e.g. `cat data.txt | run-ts filter.ts > out.txt`.
  Set `toolOptions: { runTs: false }` to disable the built-in command.
  If you replace `run_ts`, the command requires an explicit `runTs: true`.
- **Calls are recorded:** a session over a workspace with no call
  table attached attaches its own (and detaches it on `close()`),
  shared with its `sessions` helper. Every `terminal` and `run_ts`
  call is a row in it, stamped with the turn's run, as is every call
  of one of your tools that has a `summary(args)`; such a tool gets a
  `signal` that aborts when its row is killed. Add `wsPs` to the
  profile's commands (`{ 'ws-ps': wsPs }`) and the model can list the
  calls, read one's result and stop one from its terminal.
- **Detaching:** with `toolOptions: { calls: 'fork' }` (or
  `detach: true` alone), a call of one of your tools that holds no
  workspace (`detachable: true`, beside its `summary`) comes back as a
  stand-in once a note from the person has waited 1.5 s, so the model
  can answer them; it runs on, and a note tells of its end. With
  `calls: 'fork'`, `terminal` and `run_ts` calls run on scratch
  sessions and detach the same way (`detach: false` keeps every call
  to its end); a stop kills the turn's forked calls, detached ones
  included, drops their changes, and waits for them to end before the
  turn ends (one already landing lands first). A note delivered with
  one call's result detaches the round's later calls too. A `sessions`
  ask with `wait=true` gives the turn back early the same way, or after
  `waitLimit`. With
  `wakes: true`, for a host that starts a turn when a note lands, the
  model is told to end its turn rather than wait for that work.
  `close()` waits for detached calls to end.
- **Endings:** `completed`, `cancelled`, `failed` (an error, or
  `maxSteps` model calls) or `interrupted` (a provider error worth
  retrying), which `resume()` continues in place and `abandon(reason)`
  ends. A cancelled or failed turn keeps its work with a closing note.
  None of them throw.
- **Limits:** `maxSteps` model calls per run, and `maxToolCalls`, past
  which the model is told to reply and further calls aren't run.
- **Images by reference:** with `media: { thumbnail }`, a tool's image
  is kept in the run record as the smaller copy your encoder makes,
  with a reference (`ref`) to the full image in the store's media
  store (`store.media`, outside the history). The model is sent the
  full image while the store has it, the smaller copy after; a session
  without the option still reads references. An encoder that fails,
  or a copy that isn't smaller, keeps the image whole. `mediaInUse(ws,
  { runs })` names the full images a session still needs (those the
  fold in force doesn't cover, and those of its last `runs` runs, 20 by
  default): sweep the media store with the union over every session
  (`store.media.sweep(keep)`), and past it a run shows its smaller
  copies.
- **The record:** `chat.runs()` reads the stored runs, oldest first,
  each message with its parts and usage (`runUsage(run)` sums it);
  `readRuns(ws)` reads the same from a workspace alone, with no agent,
  as a page restoring a chat's history needs. A checkout of the
  workspace rewinds them with the files.
- **As a trace:** with `Store.open(kv, { traces: { [HARNESS]: new
  AgexTraces() } })`, another session reads an agex session's runs as
  markdown beside its files (`ws-git worktree add --trace`, or
  `ws.files.attach(ref, at, { trace: true })`): each run's input,
  reply, tool calls, failures and the files it changed. agex builds
  its system prompt per request, so a trace says it wasn't kept.
- **The agent holds nothing:** a change of model or primer is a new
  `Agent` for the next turn, over the same workspace. A session's inbox
  is the workspace's shared one (`ws.inbox()`) unless you pass one, so
  notes still waiting reach the next agent, and a note put from another
  tab (`store.inbox(session).put(...)`) reaches this one.
- **`say` and `stream`** take `{ onEvent }` too; `chat.last` is the
  latest outcome, and `chat.running` whether a turn runs.

### Observations before inference

Use `beforeInference` to sample a changing source after any fold, immediately
before each ordinary request. A wake and the follow-up to a complete round
of tool results and notes each get a fresh read. Summary calls and other
sessions, including tasks and delegates, do not inherit the hook.

```ts
const session = agent.session(ws, {
  toolOptions: { vision: true },
  beforeInference: async ({ runId, step, vision, signal }) => {
    const sample = await source.read({ runId, step, vision, signal })
    if (!sample) return null
    return { text: sample.label, images: sample.images }
  },
})
```

The zero-based step counts assistant replies. Label the observation for the
model. The session preserves the prompt and appends a separate user-role
message with `message.observation.step` in history. Check that field before
quoting user messages. A null result adds nothing. A hook error fails the
turn. Respect cancellation and return null for expected gaps.

Supply up to 4,096 UTF-16 code units of text and one base64 image of at most
2 MiB decoded. Vision disabled keeps only text. Images follow the same
`media` policy as tool results. The fold decision reserves 1,028 estimated
tokens for text and another 2,048 with vision. Image costs vary by model.
Size images for the provider and leave room in the context window.

With checkpointing enabled, a completed read, even null, gets a save before
dispatch. Recovery from an earlier checkpoint samples on resume. A saved
read or an interrupted provider request reuses the same observation and
fold. Use `runId` and `step` to deduplicate source work across a crash during
the read itself or before its checkpoint becomes durable.

### Recovering after a process exit

A host can keep the latest `RunCheckpoint` for an admitted turn in its
own durable store, outside the versioned workspace. With the option off
(the default) the agent still records the run only when it ends.

```ts
const session = agent.session(ws, {
  checkpoint: async snapshot => {
    await admissions.saveCheckpoint(requestId, JSON.stringify(snapshot))
  },
})
const outcome = await session.say(prompt)
await admissions.finish(requestId, outcome)
```

The host supplies `admissions` and must atomically replace the snapshot
for that request. The loop waits for the save before the first model
request, before dispatching each tool and after each full tool round.
A failed save stops the turn. Keep this private data as carefully as the
conversation, and retain it until the outcome is durable.

After the old process is gone, reopen the workspace under exclusive
ownership and recover **before** accepting more work:

```ts
const saved = JSON.parse(await admissions.readCheckpoint(requestId))
const recovered = await agent.session(reopened).recover(saved)
```

Recovery returns an already committed ending or records the saved
conversation as an interrupted run with the same ID. It preserves landed
edits and never invokes the model or tools. A crash before the first
checkpoint needs the host's admission record. Use only the latest snapshot
for the same repository, session and request. Discard stale snapshots
on checkout, deletion and replacement.

Show the owner any `saved.pending` calls. A tool may have completed an
external action before the crash. Its result in the recovered transcript
says the outcome is unknown, and later undispatched calls are marked
unrun. Reconcile detached calls and outstanding inbox deliveries before
explicitly choosing `resume()` or `abandon(reason)`. A new model request
can propose the same action again.

## Models

Any AI SDK model on the v4 provider spec is a model: install its
provider and hand the model to the agent (`aiSdk(model, { name })`
wraps one with a name of your own). agex-ts drives its `doStream`
directly, without the AI SDK's core, and depends on `@ai-sdk/provider`
alone. An older provider package (spec v3 or before) isn't recognised.

```ts
const agent = new Agent({ model, settings: { thinking: 'medium', maxTokens: 8000 } })
```

- **Thinking** is an effort (`'minimal'` to `'xhigh'`, `true` or
  `false`), which each provider maps for its model. The model's
  reasoning, and whatever its provider attached to a part (signatures,
  encrypted reasoning), is kept in the run and sent back to that
  provider alone, so a session can change providers between turns.
- **`settings.extra`** is provider options, by provider
  (`{ anthropic: { cacheControl: { type: 'ephemeral' } } }`).
- **Errors:** a rate limit, an overload, a timeout or stall, a server
  error or a provider out of reach interrupts the turn (`resume()`
  continues it); a refused request fails it, in the provider's words.
- **A `Provider` of your own** works too: a `name`, `stream(messages,
  tools, settings, { signal })`, which yields deltas and one `Reply`,
  and `transient(error)`, which says whether a failed request is worth
  resuming (interrupting the turn rather than failing it); `describe(error)`,
  optional, puts a failure in words. `ScriptedProvider` replies from a
  script, for tests.

## Tasks

```ts
const rank = agent.task({
  name: 'rank',
  instructions: 'Rank the scores, best first.',
  params: { scores: z.array(Score) }, // Standard Schemas that give their JSON Schema (zod 4)
  returns: Ranking,
})

const ranking = await rank({ scores }) // the value, or throws a TaskError (below)
const out = await rank.run({ scores }, { world: ws, keep: true }) // an Outcome: .value, .ref
const next = await out.resume?.('by total') // a task that asked carries on from the answer
```

A task runs the agent on a world of its own and hands back a typed
value. The caller's world is never touched.

- **What a call throws** when there's no value: `TaskFailed`,
  `NeedsInput` (with the `question`, and the `ref` to resume by),
  `TaskInterrupted`, or for a cancelled task their base, `TaskError`.
- **Its world:** a scratch world built from the agent's `profile`, or a
  fork of `world`'s last commit, deleted when the task ends unless
  `keep`. Scratch worlds go on a memory store, or on
  `new Agent({ scratch: store })`; `keep` needs one of the two (a
  `world`, or a scratch store), or it throws.
- **Inside it,** agent code sees each input by name and `task`:
  `await task.success(value)`, `task.fail(reason)` and
  `task.needsInput(question)`. A value that doesn't fit the return type
  is a `TypeError` at the call, which the agent can fix. The call that
  settles the task ends the script it's in.
- **Inputs are checked at the call** and reach the code as a copy each
  run. A `live({ name, description, methods })` input is an object on
  the host whose methods the code calls: those `methods` only, each
  checked, or without them any public method, unchecked. Data with a
  live part in it is refused, as is a live return type.
- **The model reads TypeScript,** never a schema: the brief shows each
  input's type and a preview of it, the declarations of the types they
  name, and a live input's methods. The types come from each schema's
  JSON Schema (`~standard.jsonSchema`); a schema without one still
  checks values, but the model sees `unknown`.
- **A task that asks** keeps its world, and its `__task__` plane holds
  what it is, its inputs and how it stands. It resumes through the
  outcome, or by ref with `rank.resume(ref, answer, { world })`, after
  a restart too where its store persists (a live input is passed again).
- **A model that stops without finishing** is sent back twice, then the
  task fails. `signal` stops a task; it ends `cancelled`.

`fromJsonSchema(schema)` makes a Standard Schema of a JSON Schema
literal, for types written that way.

## Agent-defined tasks

Grant `agex` and the agent's own code can hand work to helper agents:

```ts
const ws = await store.open('lead', {
  profile: { hostObjects: { agex: agentTasks(agent) } },
})
const chat = agent.session(ws, { sessions: true, toolOptions: { codePrimer: AGEX_GUIDE } })
```

```ts
// the agent's code, in run_ts
const factor = agex.task({
  name: 'factor',
  instructions: 'Factor n into its primes, smallest first.',
  params: { n: { type: 'integer' } }, // JSON Schema, or a Standard Schema that makes it
  returns: { type: 'array', items: { type: 'integer' } },
})
const primes = await factor({ n: 391 })
const all = await factor.map([{ n: 391 }, { n: 403 }]) // at most 4 at once (agentTasks's maxParallel)
```

- **A definition is checked where it's written,** in the worker, by
  `agex`'s stub: a missing type or instructions, a reserved parameter
  name or a live type is a `TypeError` there. Inputs are checked at the
  call, and the value against the return type, as a task's are.
- **Each call is a helper:** a task run by the calling agent, given the
  task's `primer` too. A helper that fails throws `agex.TaskFailed` in
  the calling code, and one that asks throws `agex.TaskNeedsInput`.
- **Helpers are delegates** of the calling world, forked with an empty
  view inside the code's call and listed with its other delegates;
  their answers go to the call, never to the caller's model. A world
  with no delegation helper open, or `agentTasks(agent, { scratch: true })`,
  puts them on scratch worlds instead.
- **A helper holds what its caller holds,** without `agex`; a task's
  `objects` narrows that to the host objects it names. A helper's time
  doesn't count against the calling script's timeout (up to the
  profile's `code.hostTime`), and a cancel of the caller's turn stops
  its helpers.
- **`standInTasks(answer?)`** answers every call at once, without a
  model: by `answer(name, inputs)`, or with the simplest value of the
  return type, for a page check or a handler test.
- **`AGEX_GUIDE`** tells the model how to use `agex`, for the code
  tool's description.

## Delegation

```ts
const chat = agent.session(ws, { sessions: true })
await chat.say('ask a delegate to write the tests while you fix the bug')
await chat.sessions?.list() // the jobs: running, answered, killed...
await chat.close() // done with the workspace: waits for the delegates
```

With `sessions: true` the model gets the world's `sessions` tool: each
ask forks the session, and a delegate works on its own branch, as a
session of the asking agent.

- **A delegate runs until it has nothing outstanding.** Its task is its
  first turn. If it ends that turn waiting on delegates of its own, or
  with a note unread, it is woken when they come in, up to ten woken
  turns unless the ask sets a `budget`. Its reply then is its answer,
  and a turn that doesn't complete answers `failed`.
- **Answers come back as notes,** in the session's inbox (`ws.inbox()`,
  shared by every tab on the store). One that lands during a turn goes
  to the model with the next tool result, in a message of its own after
  the round's results; one that lands between turns waits for the next,
  and `wake()` runs a turn that opens with it. Held notes, including
  schedule reports, wait for a fresh turn. `say()` sends those notes
  before the person's prompt. A failed wake returns its opening notes
  to the inbox with a warning about the earlier attempt.
- **A delegate can be asked again while it works.** A resume of a
  running delegate (`sessions ask` with `resume`, or
  `chat.sessions?.ask(task, { resume })`) reaches it at its next tool
  result, from its own session's inbox; one it never reads starts its
  next run. Either way an answer covers the follow-up.
- **A turn that ends cancelled stops the delegates it asked,** as does
  one that ends interrupted, and the session's inbox gets a note for
  each saying it stopped before it answered (its job reads `killed`).
  Delegates an earlier turn asked run on.
- **The jobs are the workspace's, not the agent's.** A new `Agent` for
  the next turn finds the same helper (`Sessions.of(ws)`, from
  `@agex-ts/world`): its new
  delegates run on it, and those in flight finish on the agent that
  asked. Close the session only when done with the workspace.
- **A delegate holds what its parent holds:** its fork opens with the
  parent's settings and profile, and nothing more. Its work stays on
  its branch until the asking agent merges or takes it with `ws-git`,
  which the profile grants:
  `profile: { commands: { 'ws-git': wsGit } }` (`wsGit` from
  `@agex-ts/world`). Without it, delegates' work can't come back.
- A `Sessions` of your own (`{ sessions: helper }`) runs every ask on
  its own runner; build it with the inbox the session reads
  (`new Sessions(ws, runner, { inbox: ws.inbox() })`).

## Folding

```ts
import { Policy } from 'agex-ts'

const agent = new Agent({ model, compaction: new Policy(120_000) })
// new Policy(budget, window): with the model's context length, a summary
// request that wouldn't fit in it is made from a reduced history
```

Past the budget, the conversation is folded into a summary in what the
model is sent, within a run too, so a long task keeps going. The stored
runs are never rewritten: the person still sees everything.

- **The agent's own model writes the summary,** asked with nearly the
  request it was about to send, which is mostly in the provider's
  cache. A reply with no text falls back to a transcript with tool
  output cut down.
- **A fold covers everything before the run's latest step,** and never
  falls between a tool call and its result. The run's opening message
  is sent again after the summary.
- **Each fold is recorded in the workspace** (`ws.compaction`) and
  streamed as `Compacted`. A checkout before it takes it back, and a
  full fork carries it.
- **Summary calls count** against `maxSteps` and in the run's usage
  (`Run.compaction`).

Set the budget well above what no fold can take out (the system prompt,
the tools, the opening message).

Between turns, an embedder can show and steer it:

```ts
const { tokens, fold } = await chat.context()  // the next request's size, as the policy measures it
const folded = await chat.fold()               // fold the turns so far now, whatever the budget
```

`fold()` makes the fold a budget would (the same cut, summary and
fallback), commits it on its own (`{ tool: 'fold' }`, so a checkout
before it takes it back), emits `Compacted` to `onEvent`, and returns
it with the summary calls' usage; null when nothing is left to fold or
the summary couldn't be written. It refuses while a turn runs, after
an interrupted turn (resume or abandon it first), and on another
harness's conversation (`HarnessMismatchError`); `cancel` stops it.

## In a browser

The same code runs in a browser, with the store on IndexedDB and the
code kernel in a Web Worker (the world's built `worker.js`; bundlers
need it served, or `profile.code.worker.url` pointing at it). Anthropic
needs `headers: { 'anthropic-dangerous-direct-browser-access': 'true' }`
for a key in the page.

## Conformance

`agex-ts/conformance` runs agex-ts against the Python projects'
corpora, so the two stay aligned on meaning: nontainer's harness corpus
(sessions, endings, the inbox, folding and delegation; `agexHarness`)
and agex's shape corpus (tasks, `AgexTasks`; agent-defined tasks,
`runCodeScenario`). Every scenario that applies passes; tables and
arrays aren't carried yet.

`scripts/smoke.mjs` runs sessions, folding, delegation, tasks and
agent-defined tasks on each real provider whose key is set
(`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`,
`OPENROUTER_API_KEY`): `pnpm build && node scripts/smoke.mjs`.

## License

MIT
