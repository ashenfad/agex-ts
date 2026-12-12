/**
 * Zone conversions use Unix seconds. A wall time is the local calendar
 * reading encoded as if it were UTC, so Date's UTC methods can do arithmetic
 * on it independently of the host zone.
 */
export const DAY = 86_400
export const CYCLE_DAYS = 146_097 // 400 Gregorian years

type Offset = (instant: number) => number

function zoneFormatter(timeZone: string): Intl.DateTimeFormat {
  try {
    // Some engines accept fixed offsets in addition to IANA names.
    if (!timeZone || /^[+-]/.test(timeZone)) throw new RangeError()
    return new Intl.DateTimeFormat('en-US', { timeZone, timeZoneName: 'longOffset' })
  } catch {
    throw new RangeError(`unknown time zone '${timeZone}'`)
  }
}

function zoneOffset(formatter: Intl.DateTimeFormat): Offset {
  return (instant) => {
    const name = formatter
      .formatToParts(instant * 1000)
      .find((part) => part.type === 'timeZoneName')?.value
    if (name === 'GMT') return 0
    const parts = name?.match(/^GMT([+-])(\d\d):(\d\d)(?::(\d\d))?$/)
    if (!parts) throw new RangeError(`unexpected zone offset '${name}'`)
    const [, sign, hour, minute, second = 0] = parts
    return (sign === '-' ? -1 : 1) * (Number(hour) * 3600 + Number(minute) * 60 + Number(second))
  }
}

// The bounds straddle a single forward shift. Find its first real second.
function transition(start: number, end: number, offset: Offset): number {
  let low = start
  let high = end
  const before = offset(low)
  while (high - low > 1) {
    const mid = Math.floor((low + high) / 2)
    if (offset(mid) === before) low = mid
    else high = mid
  }
  return high
}

const shifts = new Map<string, readonly number[]>()

export class ScheduleZone {
  readonly offset: Offset
  readonly name: string

  constructor(name: string) {
    const formatter = zoneFormatter(name)
    this.name = formatter.resolvedOptions().timeZone
    this.offset = this.name === 'UTC' ? () => 0 : zoneOffset(formatter)
  }

  instant(wall: number): number {
    // Try the earlier offset first. In a repeated hour both readings
    // round-trip, and only the first fires. In a gap neither does.
    const first = wall - this.offset(wall - DAY)
    const back = first + this.offset(first)
    if (back === wall) return first
    const other = wall - this.offset(wall + DAY)
    if (other + this.offset(other) === wall) return other
    return transition(other, first, this.offset)
  }

  /** Same daily probes as nontainer, amortized over schedules in a zone. */
  forwardTransitions(): readonly number[] {
    if (this.name === 'UTC') return []
    const cached = shifts.get(this.name)
    if (cached) return cached
    const start = Date.UTC(2000, 0, 1) / 1000
    const transitions = []
    let previous = this.offset(start)
    for (let i = 1; i <= CYCLE_DAYS; i++) {
      const day = start + i * DAY
      const offset = this.offset(day)
      if (offset > previous) transitions.push(transition(day - DAY, day, this.offset))
      previous = offset
    }
    if (shifts.size >= 64) shifts.delete(shifts.keys().next().value as string)
    shifts.set(this.name, transitions)
    return transitions
  }
}

/** The @at grammar permits seconds and an optional explicit offset. */
export function parseTime(value: string, zone: ScheduleZone): number {
  const match = /^(\d{4}-\d\d-\d\dT\d\d:\d\d)(:\d\d)?(Z|[+-]\d\d:\d\d)?$/.exec(value)
  if (match && !value.startsWith('0000')) {
    const [, date, seconds = ':00', suffix] = match
    const local = `${date}${seconds}`
    const wall = Date.parse(`${local}Z`)
    // Date normalizes some invalid dates (February 30, hour 24).
    if (Number.isFinite(wall) && new Date(wall).toISOString().startsWith(local)) {
      if (!suffix) return zone.instant(wall / 1000)
      if (suffix === 'Z') return wall / 1000
      // datetime.fromisoformat normalizes the offset's minutes before
      // checking that the total is strictly less than a day.
      const offset = Number(suffix.slice(1, 3)) * 3600 + Number(suffix.slice(4)) * 60
      if (offset < DAY) return wall / 1000 + (suffix.startsWith('-') ? offset : -offset)
    }
  }
  throw new RangeError(`invalid time '${value}'`)
}
