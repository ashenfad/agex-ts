/** Calendar rules for a workspace WHEN, after nontainer/schedule_specs.py. */
import { CYCLE_DAYS, DAY, ScheduleZone, parseTime } from './zone'

/** All instants are Unix seconds. Only one-shots have an at time and only
 * recurring schedules have a minimum separation between distinct firings. */
export interface ScheduleTiming {
  readonly at: number | null
  readonly shortestGapSeconds: number | null
  /** Last due time at or before the instant. */
  previousAt(instant: number): number | null
  /** First due time strictly after the instant. */
  nextAfter(instant: number): number | null
  matches(instant: number): boolean
}

const macros = new Map([
  ['@hourly', '0 * * * *'],
  ['@daily', '0 0 * * *'],
  ['@weekly', '0 0 * * 0'],
  ['@monthly', '0 0 1 * *'],
  ['@yearly', '0 0 1 1 *'],
])

const months = 'jan feb mar apr may jun jul aug sep oct nov dec'.split(' ')
const weekdays = 'sun mon tue wed thu fri sat'.split(' ')

function field(
  text: string,
  label: string,
  low: number,
  high: number,
  names: string[] = [],
): number[] {
  function value(token: string): number {
    const n = /^\d+$/.test(token) ? Number(token) : names.indexOf(token.toLowerCase()) + low
    if (n < low || n > high) throw new RangeError(`invalid cron ${label} '${token}'`)
    return n
  }

  const numbers = new Set<number>()
  for (const part of text.split(',')) {
    const match = /^(\*|\w+)(?:-(\w+))?(?:\/(\d+))?$/.exec(part)
    if (!match) throw new RangeError(`invalid cron ${label} '${part}'`)
    const [, first = '', last, count] = match
    const step = Number(count ?? 1)
    if (step < 1) throw new RangeError(`invalid cron ${label} step '${part}'`)
    const wildcard = first === '*'
    const start = wildcard ? low : value(first)
    // Sunday 7 is accepted explicitly, but '*' spans just seven days.
    let end = start
    if (wildcard) end = names === weekdays ? 6 : high
    else if (last) end = value(last)
    else if (count) end = high
    if (start > end || (wildcard && last)) {
      throw new RangeError(`invalid cron ${label} range '${part}'`)
    }
    const sequence = []
    for (let i = start; i <= end; i += step) {
      sequence.push(i)
      numbers.add(names === weekdays ? i % 7 : i)
    }
    if (wildcard && (end - start + 1) % step !== 0) {
      throw new RangeError(
        `'${part}' does not divide the cron ${label} field evenly, write '${sequence.join(',')}' if intended`,
      )
    }
  }
  return [...numbers].sort((a, b) => a - b)
}

interface Cron {
  slots: number[] // wall seconds since midnight
  on(date: Date): boolean
}

function parseCron(when: string): Cron {
  const expression = macros.get(when) ?? when
  if (expression.startsWith('@')) throw new RangeError(`unknown cron macro '${when}'`)
  const [minute, hour, day, month, weekday, extra] = expression.split(/\s+/)
  if (!minute || !hour || !day || !month || !weekday || extra) {
    throw new RangeError('invalid cron expression, use five fields or a supported macro')
  }
  const minutes = field(minute, 'minute', 0, 59)
  const hours = field(hour, 'hour', 0, 23)
  const dom = field(day, 'day of month', 1, 31)
  const allowedMonths = field(month, 'month', 1, 12, months)
  const dow = field(weekday, 'day of week', 0, 7, weekdays)
  const either = !day.startsWith('*') && !weekday.startsWith('*')
  return {
    slots: hours.flatMap((h) => minutes.map((m) => h * 3600 + m * 60)),
    on(date) {
      if (!allowedMonths.includes(date.getUTCMonth() + 1)) return false
      const byDate = dom.includes(date.getUTCDate())
      const byWeekday = dow.includes(date.getUTCDay())
      return either ? byDate || byWeekday : byDate && byWeekday
    },
  }
}

const firstDay = Date.parse('0001-01-01T00:00Z') / 1000
const lastDay = Date.parse('9999-12-31T00:00Z') / 1000

function search(cron: Cron, zone: ScheduleZone, instant: number, forward: boolean): number | null {
  const today = Math.floor((instant + zone.offset(instant)) / DAY) * DAY
  const step = forward ? DAY : -DAY
  const { slots } = cron
  // A fold can move the clock back to yesterday after midnight fired.
  // Search that already-started date first, still splitting slots by UTC.
  const crossedMidnight = !forward && today < lastDay && zone.instant(today + DAY) <= instant
  for (let i = crossedMidnight ? -1 : 0; i <= CYCLE_DAYS; i++) {
    const day = today + i * step
    if (day < firstDay || day > lastDay) break
    if (!cron.on(new Date(day * 1000))) continue

    // Slots stay ordered when folds choose the earlier instant and gaps
    // collapse to a single instant. Split on actual instants so even a
    // lookup during the second pass through a fold sees the whole first pass.
    let low = 0
    let high = slots.length
    while (low < high) {
      const mid = Math.floor((low + high) / 2)
      if (zone.instant(day + (slots[mid] as number)) <= instant) low = mid + 1
      else high = mid
    }
    const slot = slots[forward ? low : low - 1]
    if (slot !== undefined) return zone.instant(day + slot)
  }
  return null
}

// Compare within-day and overnight gaps across a complete Gregorian cycle,
// including the wrap to the first matching day of the next cycle.
function calendarGap(cron: Cron): number {
  const { slots } = cron
  const overnight = DAY + (slots[0] as number) - (slots[slots.length - 1] as number)
  let gap = Number.POSITIVE_INFINITY
  for (let i = 1; i < slots.length; i++)
    gap = Math.min(gap, (slots[i] as number) - (slots[i - 1] as number))
  const start = Date.UTC(2000, 0, 1) / 1000
  let first: number | undefined
  let previous: number | undefined
  for (let i = 0; i < CYCLE_DAYS; i++) {
    if (!cron.on(new Date((start + i * DAY) * 1000))) continue
    first ??= i
    if (previous !== undefined) gap = Math.min(gap, overnight + (i - previous - 1) * DAY)
    if (gap <= overnight) return gap
    previous = i
  }
  if (first === undefined || previous === undefined) {
    throw new RangeError('cron expression never occurs')
  }
  return Math.min(gap, overnight + (first + CYCLE_DAYS - previous - 1) * DAY)
}

function shortestGap(cron: Cron, zone: ScheduleZone): number {
  let gap = calendarGap(cron)
  if (gap === 60) return gap
  // Only forward shifts can shorten the nominal calendar gap.
  for (const shift of zone.forwardTransitions()) {
    const before = search(cron, zone, shift - 1, false)
    const at = search(cron, zone, shift, false)
    const after = search(cron, zone, shift, true)
    if (before !== null && after !== null) {
      gap = Math.min(gap, at === shift ? Math.min(shift - before, after - shift) : after - before)
      if (gap === 60) break
    }
  }
  return gap
}

// UTC year 10000, past what a time here can spell.
const END = lastDay + DAY

/** Elapsed intervals from `since`: the first is due one period after it.
 * `resumed` excludes the slots up to it and keeps the grid. A file with
 * no `since` has no grid, so nothing is due. */
export function elapsedTiming(
  seconds: number,
  since: number | null,
  resumed: number | null,
): ScheduleTiming {
  function slot(instant: number, forward: boolean): number | null {
    if (since === null) return null
    // Estimate the index, then compare the slot itself: a difference of
    // two floats can round a just-early time up.
    let index = Math.max(0, Math.floor((instant - since) / seconds))
    if (index > 0 && since + index * seconds > instant) index--
    else if (since + (index + 1) * seconds <= instant) index++
    if (forward) index++
    const due = since + index * seconds
    return index > 0 && due < END ? due : null
  }
  const previousAt = (instant: number) => {
    const due = slot(instant, false)
    return due !== null && resumed !== null && due <= resumed ? null : due
  }
  return {
    at: null,
    shortestGapSeconds: seconds,
    previousAt,
    nextAfter: (instant) => slot(Math.max(instant, resumed ?? instant), true),
    matches: (instant) => previousAt(instant) === instant,
  }
}

// Keep the cycle scan off the path of repeated reads of the same definition.
const gaps = new Map<string, number>()

export function parseScheduleTiming(when: string, timezone = 'UTC'): ScheduleTiming {
  const zone = new ScheduleZone(timezone)
  const expression = when.trim()
  const once = /^@at\s+(.+)$/.exec(expression)
  if (once) {
    const at = parseTime(once[1] as string, zone)
    return {
      at,
      shortestGapSeconds: null,
      previousAt: (instant) => (instant >= at ? at : null),
      nextAfter: (instant) => (instant < at ? at : null),
      matches: (instant) => instant === at,
    }
  }
  const cron = parseCron(expression)
  const key = `${zone.name} ${expression}`
  let gap = gaps.get(key)
  if (gap === undefined) {
    gap = shortestGap(cron, zone)
    if (gaps.size >= 512) gaps.delete(gaps.keys().next().value as string)
    gaps.set(key, gap)
  }
  const previousAt = (instant: number) => search(cron, zone, instant, false)
  return {
    at: null,
    shortestGapSeconds: gap,
    previousAt,
    nextAfter: (instant) => search(cron, zone, instant, true),
    matches: (instant) => previousAt(instant) === instant,
  }
}
