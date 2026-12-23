/**
 * nontainer's harness corpus, run against agex-ts's session loop: every
 * scenario its capabilities cover passes, every tier, 0 to 6, except the
 * checks `agexHarness.knownGaps` names for a scenario, which must be
 * exactly the ones that fail, so a gap that closes is noticed.
 */

import { SCENARIOS, applies, check, runScenario } from '@agex-ts/world/conformance'
import { describe, expect, it } from 'vitest'
import { agexHarness } from '../src/conformance/index'

const covered = SCENARIOS.filter((s) => applies(s, agexHarness))

describe("nontainer's harness corpus on agex-ts", () => {
  it('covers tiers 0 to 6', () => {
    expect(covered.map((s) => s.name)).toEqual([
      'a-failed-command-is-a-failed-call',
      'a-turn-that-writes-a-file',
      'a-cancel-after-a-tool-keeps-the-run',
      'a-failure-keeps-the-run-with-a-closing-note',
      'a-provider-error-interrupts-and-resume-continues',
      'a-reply-alone-completes',
      'a-checkout-rewinds-the-conversation-with-the-files',
      'a-fresh-fork-drops-the-folds',
      'a-fresh-fork-starts-without-the-conversation',
      'a-full-fork-carries-the-conversation',
      'a-full-fork-carries-the-folds',
      'a-rewind-takes-back-its-folds',
      'a-cancel-settles-what-was-delivered',
      'a-note-after-the-last-tool-waits-for-the-next-turn',
      'a-note-rides-the-next-tool-result-once',
      'fire-notes-open-the-next-turn-with-their-source',
      'a-fold-stays-in-force-without-another-summary',
      'a-request-over-budget-folds-the-earlier-turns',
      'a-second-fold-takes-in-the-first',
      'a-cancel-stops-the-turns-own-delegates',
      'a-checkout-unsays-the-delegates-of-the-turns-it-cuts',
      'a-delegate-hears-from-its-own-delegate-before-answering',
      'a-delegate-out-of-wakes-names-who-it-did-not-hear-from',
      'a-delegates-answer-is-delivered-once-on-the-next-tool-result',
      'a-note-left-for-a-delegate-is-read-before-it-answers',
      'a-background-call-that-ends-after-its-turn-wakes-the-next',
      'a-background-change-that-no-longer-applies-is-held',
      'a-call-spoken-over-runs-on-and-tells-how-it-ended',
      'a-checkout-that-cuts-a-background-call-tells-nothing',
      'a-stopped-background-call-applies-nothing',
    ])
  })

  it('names known gaps only for scenarios it covers', () => {
    const names = new Set(covered.map((s) => s.name))
    for (const name of Object.keys(agexHarness.knownGaps ?? {})) expect(names).toContain(name)
  })

  for (const scenario of covered) {
    it(scenario.name, async () => {
      const failures = Object.fromEntries(check(scenario, await runScenario(scenario, agexHarness)))
      const gaps = agexHarness.knownGaps?.[scenario.name] ?? {}
      expect(Object.keys(failures).sort()).toEqual(Object.keys(gaps).sort())
    })
  }
})
