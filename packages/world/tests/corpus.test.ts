/**
 * nontainer's harness corpus, run against the reference harness on the
 * world: every scenario, tiers 0 to 6, passes.
 */

import { describe, expect, it } from 'vitest'
import {
  type Clock,
  EXHAUSTED,
  type ModelStep,
  type OpenOptions,
  SCENARIOS,
  type Scenario,
  type Sent,
  applies,
  check,
  runScenario,
} from '../src/conformance/index'
import { Inbox, Store, type TurnEvent, type Workspace, summaryMessage } from '../src/index'
import { newKV } from './backends'
import { type Message, ReferenceSession, referenceHarness } from './reference-harness'

const covered = SCENARIOS.filter((s) => applies(s, referenceHarness))

/** Each scenario's store, on this run's backend. */
const onBackend = { store: async () => Store.open(await newKV()) }

function byName(name: string): Scenario {
  const scenario = SCENARIOS.find((s) => s.name === name)
  if (scenario === undefined) throw new Error(`no scenario ${name}`)
  return scenario
}

describe("nontainer's harness corpus on the world", () => {
  it('holds the scenarios, tiers 0 to 6, and covers every one', () => {
    expect(SCENARIOS).toHaveLength(29)
    expect(new Set(SCENARIOS.flatMap((s) => s.tiers))).toEqual(new Set([0, 1, 2, 3, 4, 5, 6]))
    expect(covered).toEqual(SCENARIOS)
  })

  for (const scenario of covered) {
    it(scenario.name, async () => {
      const failures = check(scenario, await runScenario(scenario, referenceHarness, onBackend))
      expect(Object.fromEntries(failures)).toEqual({})
    })
  }
})

describe('the checks', () => {
  it('catch a harness that drops aborted runs and stamps no status', async () => {
    const forgetful = {
      ...referenceHarness,
      async open(...args: Parameters<typeof referenceHarness.open>) {
        const session = await referenceHarness.open(...args)
        return {
          inbox: session.inbox,
          turn: (p: string) => session.turn(p),
          resume: () => session.resume(),
          cancel: () => session.cancel(),
          close: () => session.close(),
          runs: async () => [],
          runStatuses: () => [],
        }
      },
    }
    const scenario = SCENARIOS.find((s) => s.name === 'a-cancel-after-a-tool-keeps-the-run')
    if (scenario === undefined) throw new Error('missing scenario')
    const failures = check(scenario, await runScenario(scenario, forgetful, onBackend))
    expect([...failures.keys()].sort()).toEqual(['commits', 'runs'])
  })

  it("catch a harness whose turns don't deliver the inbox", async () => {
    const deaf = {
      ...referenceHarness,
      async open(...args: Parameters<typeof referenceHarness.open>) {
        const session = await referenceHarness.open(...args)
        return {
          inbox: new Inbox(),
          turn: (p: string) => session.turn(p),
          resume: () => session.resume(),
          cancel: () => session.cancel(),
          close: () => session.close(),
          runs: () => session.runs(),
          runStatuses: (info: Parameters<typeof session.runStatuses>[0]) =>
            session.runStatuses(info),
        }
      },
    }
    const scenario = SCENARIOS.find((s) => s.name === 'a-note-rides-the-next-tool-result-once')
    if (scenario === undefined) throw new Error('missing scenario')
    const failures = check(scenario, await runScenario(scenario, deaf, onBackend))
    expect([...failures.keys()].sort()).toEqual(['inbox', 'turn1.events', 'turn1.notes_apart'])
  })

  it('catch a harness that never detaches a call spoken over', async () => {
    // it runs the gated call to its end however long the person waits:
    // the gate gives up (sooner here), and the call never came back as a
    // stand-in or told its end
    const neverDetaches = {
      ...referenceHarness,
      async open(ws: Workspace, clock: Clock, opts?: OpenOptions) {
        return new ReferenceSession(ws, clock, opts, false)
      },
    }
    const scenario = byName('a-call-spoken-over-runs-on-and-tells-how-it-ended')
    const failures = check(
      scenario,
      await runScenario(scenario, neverDetaches, { ...onBackend, patience: 300 }),
    )
    expect([...failures.keys()]).toEqual(
      expect.arrayContaining(['call.build.detached', 'call.build.told']),
    )
  })

  it("catch an end note that isn't in the shape a host parses", async () => {
    const scenario = byName('a-call-spoken-over-runs-on-and-tells-how-it-ended')
    const seen = await runScenario(scenario, referenceHarness, onBackend)
    expect(Object.fromEntries(check(scenario, seen))).toEqual({})
    const call = seen.calls.build
    if (call === undefined) throw new Error('the gated call never ran')
    const noted = (changes: Partial<typeof call>) =>
      check(scenario, { ...seen, calls: { build: { ...call, ...changes } } }).get('call.build.note')
    expect(noted({ note: 'The build is done: build done' })).toContain("doesn't open")
    expect(noted({ note: call.note.replace(call.id, 't99') })).toContain('names call')
    expect(noted({ note: '' })).toContain('no note')
    expect(noted({ state: 'held' })).toContain("doesn't say where")
  })

  it('catch a harness that sends notes inside a tool result', async () => {
    // a note goes to the model in a message of its own after the round's
    // tool results: one inside a tool result reads as the tool's output
    class InBand extends ReferenceSession {
      protected override async request(
        current: Message[],
        events: TurnEvent[],
      ): Promise<Message[]> {
        const out: Message[] = []
        for (const m of await super.request(current, events)) {
          const last = out.at(-1)
          if (m.role === 'user' && last?.role === 'tool') {
            out[out.length - 1] = { ...last, text: last.text + m.text }
          } else out.push(m)
        }
        return out
      }
    }
    const inBand = {
      ...referenceHarness,
      async open(ws: Workspace, clock: Clock, opts?: OpenOptions) {
        return new InBand(ws, clock, opts)
      },
    }
    const scenario = SCENARIOS.find((s) => s.name === 'a-note-rides-the-next-tool-result-once')
    if (scenario === undefined) throw new Error('missing scenario')
    const failures = check(scenario, await runScenario(scenario, inBand, onBackend))
    expect(Object.fromEntries(failures)).toEqual({
      'turn1.notes_apart': `note "also mention the date" reached the model inside a tool result`,
    })
  })

  it('catch a harness that stops after its tools, without the last reply', async () => {
    const hasty = {
      ...referenceHarness,
      open(ws: Workspace, clock: Clock) {
        let stop = false
        const early = {
          async next(sent?: readonly Sent[]): Promise<ModelStep> {
            if (stop) return { ...EXHAUSTED, text: '' }
            const step = await clock.next(sent)
            stop = step.tool_calls.length > 0
            return step
          },
        }
        return referenceHarness.open(ws, early as Clock)
      },
    }
    const scenario = SCENARIOS.find((s) => s.name === 'a-full-fork-carries-the-conversation')
    if (scenario === undefined) throw new Error('missing scenario')
    const failures = check(scenario, await runScenario(scenario, hasty, onBackend))
    expect([...failures.keys()]).toEqual(['turn1.script'])
  })

  it('catch a harness that stores a fold’s summary', async () => {
    class Storing extends ReferenceSession {
      protected override async request(current: Message[], events: TurnEvent[]) {
        const request = await super.request(current, events)
        current.push(...request.filter((m) => m.summary === true && !current.includes(m)))
        return request
      }
    }
    const storing = {
      ...referenceHarness,
      async open(ws: Workspace, clock: Clock, opts?: OpenOptions) {
        return new Storing(ws, clock, opts)
      },
    }
    const scenario = byName('a-request-over-budget-folds-the-earlier-turns')
    expect(check(scenario, await runScenario(scenario, storing, onBackend)).has('summary')).toBe(
      true,
    )
  })

  it("can't check a fold when the harness passes nothing it sent", async () => {
    const silent = {
      ...referenceHarness,
      open(ws: Workspace, clock: Clock, opts?: OpenOptions) {
        const quiet = { next: () => clock.next() }
        return referenceHarness.open(ws, quiet as Clock, opts)
      },
    }
    const scenario = byName('a-request-over-budget-folds-the-earlier-turns')
    const failures = check(scenario, await runScenario(scenario, silent, onBackend))
    expect([...failures.keys()].sort()).toEqual(['turn1.folded', 'turn2.folded'])
    expect(failures.get('turn2.folded')).toMatch(/didn't pass/)
  })

  it('catch a harness that sends a stale summary', async () => {
    class Stale extends ReferenceSession {
      readonly #ws: Workspace
      constructor(ws: Workspace, clock: Clock, opts?: OpenOptions) {
        super(ws, clock, opts)
        this.#ws = ws
      }
      protected override async spliced(earlier: Message[]) {
        const recorded = await this.#ws.compaction.folds()
        const first = recorded[0]
        if (recorded.length < 2 || first === undefined) return super.spliced(earlier)
        const end = earlier.findIndex((m) => m.id === first.through)
        const stale: Message = { role: 'user', text: summaryMessage(first.summary), summary: true }
        return [stale, ...earlier.slice(end + 1)]
      }
    }
    const stale = {
      ...referenceHarness,
      async open(ws: Workspace, clock: Clock, opts?: OpenOptions) {
        return new Stale(ws, clock, opts)
      },
    }
    const scenario = byName('a-second-fold-takes-in-the-first')
    const failures = check(scenario, await runScenario(scenario, stale, onBackend))
    expect([...failures.keys()]).toEqual(['turn3.folded'])
    expect(failures.get('turn3.folded')).toMatch(/fold in force/)
  })
})
