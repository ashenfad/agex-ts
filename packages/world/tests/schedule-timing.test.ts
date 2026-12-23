import { describe, expect, it } from 'vitest'
import { elapsedTiming, parseScheduleTiming } from '../src/schedules/timing'
import { cases } from './schedules-corpus/timing.json'

const utc = (text: string) => Date.parse(text) / 1000

describe('nontainer schedule timing', () => {
  it.each(cases)('$name', (test) => {
    const timing = parseScheduleTiming(test.when, test.timezone)
    const now = utc(test.instant)
    const previous = test.previousAt === null ? null : utc(test.previousAt)
    const next = test.nextAfter === null ? null : utc(test.nextAfter)
    for (let pass = 0; pass < 2; pass++) {
      expect(timing.previousAt(now)).toBe(previous)
      expect(timing.nextAfter(now)).toBe(next)
      expect(timing.matches(now)).toBe(now === previous)
      if ('shortestGapSeconds' in test)
        expect(timing.shortestGapSeconds).toBe(test.shortestGapSeconds)
    }
  })
})

describe('calendar boundaries', () => {
  it.each([
    ['@hourly', '2026-03-16T13:00:00Z', 3600],
    ['@daily', '2026-03-17T00:00:00Z', 86400],
    ['@weekly', '2026-03-22T00:00:00Z', 7 * 86400],
    ['@monthly', '2026-04-01T00:00:00Z', 28 * 86400],
    ['@yearly', '2027-01-01T00:00:00Z', 365 * 86400],
  ] as const)('%s uses UTC by default', (when, expected, gap) => {
    const timing = parseScheduleTiming(when)
    const due = utc(expected)
    expect(timing.at).toBeNull()
    expect(timing.nextAfter(utc('2026-03-16T12:34:56Z'))).toBe(due)
    expect(timing.previousAt(due + 0.5)).toBe(due)
    expect(timing.matches(due)).toBe(true)
    expect(timing.matches(due + 0.5)).toBe(false)
    expect(timing.shortestGapSeconds).toBe(gap)
  })

  it('uses the first reading of a fold unless an offset selects the second', () => {
    const zone = 'America/New_York'
    const when = '@at 2026-11-01T01:45:17'
    const first = utc('2026-11-01T05:45:17Z')
    expect(parseScheduleTiming(when, zone).at).toBe(first)
    expect(parseScheduleTiming(`${when}-05:00`, zone).at).toBe(first + 3600)
    expect(parseScheduleTiming(`${when}Z`, zone).at).toBe(utc('2026-11-01T01:45:17Z'))
    const cron = parseScheduleTiming('45 1 * * *', zone)
    expect(cron.matches(utc('2026-11-01T06:45:00Z'))).toBe(false)
  })

  it('normalizes the explicit offset before checking its total, like datetime.fromisoformat', () => {
    expect(parseScheduleTiming('@at 2026-03-01T09:00+00:60').at).toBe(utc('2026-03-01T08:00:00Z'))
  })

  it('deduplicates Sunday and steps from the stated start through the field', () => {
    const timing = parseScheduleTiming('15/30 0 * * sun,7')
    const first = utc('2026-01-11T00:15:00Z')
    expect(timing.nextAfter(first)).toBe(first + 1800)
    expect(timing.shortestGapSeconds).toBe(1800)
  })

  it('keeps a wildcard day restricted by weekday even with a step', () => {
    const timing = parseScheduleTiming('0 0 */1 * MON-Fri')
    expect(timing.nextAfter(utc('2026-01-09T00:00:00Z'))).toBe(utc('2026-01-12T00:00:00Z'))
  })

  it('stops at the limits of the reference calendar', () => {
    const timing = parseScheduleTiming('@yearly')
    expect(timing.previousAt(utc('0001-01-01T00:00:00Z'))).toBe(utc('0001-01-01T00:00:00Z'))
    expect(timing.nextAfter(utc('9999-01-01T00:00:00Z'))).toBeNull()
    expect(parseScheduleTiming('@weekly').previousAt(utc('0001-01-01T00:00:00Z'))).toBeNull()
  })
})

describe('elapsed intervals', () => {
  const since = utc('2026-03-08T06:55:00Z')

  it('starts one period after since and lands on exact slots', () => {
    const timing = elapsedTiming(420, since, null)
    expect(timing).toMatchObject({ at: null, shortestGapSeconds: 420 })
    expect(timing.nextAfter(since - 1e6)).toBe(since + 420)
    expect(timing.previousAt(since + 419.999)).toBeNull()
    expect(timing.previousAt(since + 420)).toBe(since + 420)
    expect(timing.nextAfter(since + 420)).toBe(since + 840)
    expect(timing.matches(since + 840)).toBe(true)
    expect(timing.matches(since)).toBe(false)
    expect(timing.nextAfter(since + 420 * 1e6 + 1)).toBe(since + 420 * (1e6 + 1))
  })

  it('skips the slots up to resumed, keeping the grid', () => {
    const timing = elapsedTiming(420, since, since + 840)
    expect(timing.previousAt(since + 1259)).toBeNull()
    expect(timing.nextAfter(since)).toBe(since + 1260)
    expect(timing.matches(since + 420)).toBe(false)
    expect(timing.matches(since + 1260)).toBe(true)
  })

  it('has no slot without since, or past the calendar', () => {
    const loose = elapsedTiming(420, null, null)
    expect(loose.nextAfter(since)).toBeNull()
    expect(loose.previousAt(since)).toBeNull()
    expect(elapsedTiming(420, since, null).nextAfter(utc('9999-12-31T23:59:00Z'))).toBeNull()
  })
})

describe('invalid schedules', () => {
  it.each([
    ['*/45 * * * *', '0,45'],
    ['0 9 30 FEB *', 'never occurs'],
    ['@reboot', 'unknown cron macro'],
    ['0 0 * *', 'five fields'],
    ['60 * * * *', 'minute'],
    ['* */0 * * *', 'hour step'],
    ['0 0 ? * MON', 'day of month'],
    ['0 0 * DEC-JAN *', 'month range'],
    ['0 0 * * 8', 'day of week'],
    ['@at 2026-02-30T09:00', 'invalid time'],
    ['@at 2026-03-01T24:00', 'invalid time'],
    ['@at 2026-03-01T09:00:00.1Z', 'invalid time'],
    ['@at 2026-03-01T09:00+24:00', 'invalid time'],
  ])('rejects %s', (when, reason) => {
    expect(() => parseScheduleTiming(when)).toThrow(reason)
  })

  it.each(['', 'Local', '+02:00'])('rejects non-IANA zone %s', (zone) => {
    expect(() => parseScheduleTiming('@daily', zone)).toThrow('unknown time zone')
  })
})
