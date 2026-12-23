/** One workspace cron file. All times and durations are in seconds. */
import { sha256Hex } from '../media'
import { checkSessionName, isSessionName } from '../names'
import { type ScheduleTiming, elapsedTiming, parseScheduleTiming } from './timing'
import { DAY, ScheduleZone, parseTime } from './zone'

/** Host policy for the exact committed revision, or null to permit it. */
export type ScheduleHold = (
  session: string,
  spec: ScheduleSpec,
) => string | null | Promise<string | null>

export interface ScheduleSpec extends ScheduleTiming {
  readonly name: string
  readonly path: string
  readonly home: string | null
  readonly since: number | null
  /** Exclusive cutoff for automatic starts, in Unix seconds. */
  readonly until: number | null
  /** The period of an `@every` schedule, whose slots count from `since`. */
  readonly every: number | null
  /** When an `@every` schedule was last resumed or adopted. Slots up to
   * then are skipped. */
  readonly resumed: number | null
  readonly when: string
  readonly command: string
  readonly tz: string
  readonly notify: 'fail' | 'none'
  readonly overlap: 'skip'
  readonly timeout: number
  readonly writes: boolean
  readonly paused: boolean
  readonly late: number
  readonly revision: string
  readonly state: 'active' | 'paused' | 'not enabled here'
  readonly canWrite: boolean
}

const keys = new Set([
  'home',
  'since',
  'resumed',
  'until',
  'tz',
  'notify',
  'overlap',
  'timeout',
  'writes',
  'paused',
  'late',
])

export function duration(value: string): number {
  const match = /^(?=.)(?:(\d+)w)?(?:(\d+)d)?(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/.exec(value)
  if (!match) throw new RangeError(`invalid duration '${value}', use e.g. 1h30m`)
  const total = [604800, 86400, 3600, 60, 1].reduce(
    (n, scale, i) => n + scale * Number(match[i + 1] ?? 0),
    0,
  )
  if (!Number.isSafeInteger(total)) throw new RangeError('duration exceeds safe integer seconds')
  return total
}

/** Python's datetime range, in seconds. */
const LONGEST = 3_652_059 * DAY

/** The period of `@every DURATION`, for both the file and `--every`. */
export function interval(value: string): number {
  const seconds = duration(value)
  if (seconds < 60) throw new RangeError('minimum interval is 1m')
  if (seconds >= LONGEST) throw new RangeError('interval outside timestamp range')
  return seconds
}

function flag(options: Map<string, string>, key: string): boolean {
  const value = options.get(key) ?? 'false'
  if (value !== 'true' && value !== 'false') throw new RangeError(`${key} needs true or false`)
  return value === 'true'
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: Python splitlines() includes file, group and record separators.
export const lineBreak = /\r\n|[\r\n\v\f\u001c-\u001e\u0085\u2028\u2029]/

// Keep the command intact, including quotes, spacing, and literal # characters.
function parts(contents: string) {
  const options = new Map<string, string>()
  const lines = []
  const commands = []
  if (contents.includes('\0')) throw new RangeError('cron files cannot contain NUL bytes')
  const source = contents.split(lineBreak)
  if (source.at(-1) === '') source.pop()
  for (const raw of source) {
    // Python treats U+FEFF as text, while JS trim() would discard it.
    const line = raw.replace(/^\p{White_Space}+|(?<!\p{White_Space})\p{White_Space}+$/gu, '')
    if (!/^#\s*[^\s=]+=/.test(line)) {
      lines.push(raw)
      if (line && !line.startsWith('#')) commands.push(line)
      continue
    }
    for (const pair of line.slice(1).trim().split(/\s+/)) {
      const [key = ''] = pair.split('=', 1)
      if (options.has(key)) throw new RangeError(`duplicate cron option '${key}'`)
      if (key === 'jitter') throw new RangeError('jitter is not supported yet')
      if (!keys.has(key)) throw new RangeError(`unknown cron option '${key}'`)
      const value = pair.slice(key.length + 1)
      if (!value) throw new RangeError(`cron option '${key}' needs a value`)
      options.set(key, value)
    }
  }
  const [line] = commands
  if (!line || commands.length !== 1) throw new RangeError('expected one schedule line')
  const fields = line.match(/^@(?:at|every)(?:\s|$)/) ? 2 : line.startsWith('@') ? 1 : 5
  const words = line.split(/\s+/, fields)
  let offset = 0
  for (const word of words) offset = line.indexOf(word, offset) + word.length
  const command = line.slice(offset).trimStart()
  if (!command) throw new RangeError('expected WHEN followed by a command')
  return { options, when: words.join(' '), command, lines }
}

/** Hash the exact bytes so even a comment edit creates a new revision. */
export async function parseSchedule(
  name: string,
  contents: string | Uint8Array,
  session: string,
): Promise<ScheduleSpec> {
  if (!isSessionName(name)) throw new RangeError(`invalid schedule name '${name}'`)
  const raw = typeof contents === 'string' ? new TextEncoder().encode(contents) : contents
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(raw)
  } catch {
    throw new RangeError('cron files must be UTF-8 text')
  }
  const { options, when, command } = parts(text)
  const home = options.get('home') ?? null
  if (home !== null) checkSessionName(home)
  const start = options.get('since')
  const since = start === undefined ? null : parseTime(start, new ScheduleZone('UTC'))
  if (home !== null && since === null) throw new RangeError('a schedule with home needs since')
  const notify = options.get('notify') ?? 'fail'
  const overlap = options.get('overlap') ?? 'skip'
  if (notify === 'change') throw new RangeError('notify=change is not supported yet')
  if (notify !== 'fail' && notify !== 'none') throw new RangeError('notify needs fail or none')
  if (overlap === 'allow' || overlap === 'replace')
    throw new RangeError(`overlap=${overlap} is not supported yet`)
  if (overlap !== 'skip') throw new RangeError('overlap needs skip')
  const writes = flag(options, 'writes')
  const paused = flag(options, 'paused')
  const tz = options.get('tz') ?? 'UTC'
  if (!when.startsWith('@at ') && options.has('late'))
    throw new RangeError('late applies only to @at')
  const zone = new ScheduleZone(tz)
  const cutoff = options.get('resumed')
  const resumed = cutoff === undefined ? null : parseTime(cutoff, new ScheduleZone('UTC'))
  const every = when.startsWith('@every ') ? interval(when.slice('@every '.length)) : null
  const timing =
    every === null ? parseScheduleTiming(when, tz) : elapsedTiming(every, since, resumed)
  const end = options.get('until')
  if (end !== undefined && timing.at !== null)
    throw new RangeError('until applies only to recurring schedules')
  const until = end === undefined ? null : parseTime(end, zone)
  const gap = timing.shortestGapSeconds
  const limit = options.get('timeout')
  const timeout =
    limit !== undefined ? duration(limit) : gap === null ? 3600 : Math.floor(gap * 0.9)
  if (timeout <= 0) throw new RangeError('timeout must be positive')
  const late = duration(options.get('late') ?? '1h')
  if (late > 86400) throw new RangeError('late cannot exceed 1d')
  return {
    ...timing,
    name,
    path: `cron/${name}.cron`,
    home,
    since,
    until,
    every,
    resumed,
    when,
    command,
    tz,
    notify,
    overlap,
    timeout,
    writes,
    paused,
    late,
    revision: await sha256Hex(raw),
    state: home !== session ? 'not enabled here' : paused ? 'paused' : 'active',
    canWrite: writes || gap === null || gap >= 3600,
  }
}

export function expired(spec: ScheduleSpec, now: number) {
  return spec.until !== null && now >= spec.until
}

// Keep the raw calendar cadence for run deadlines and catch-up windows.
export function nextNominal(spec: ScheduleSpec, now: number) {
  const due = spec.nextAfter(spec.at === null ? Math.max(now, spec.since ?? now) : now)
  return due !== null && expired(spec, due) ? null : due
}

/** Rewrite a validated schedule for adoption or resume. The caller commits it.
 * An `@every` schedule keeps its `since`, so its slots stay on their grid. */
export function adoptSchedule(contents: string, home: string, since: number): string {
  const { options, when, lines } = parts(contents)
  options.set('paused', 'false')
  options.set('home', checkSessionName(home))
  const date = new Date(since * 1000)
  if (!(date.getUTCFullYear() >= 1 && date.getUTCFullYear() <= 9999))
    throw new RangeError('since needs a Unix timestamp in years 1 to 9999')
  const anchored = when.startsWith('@every ') && options.has('since')
  options.set(anchored ? 'resumed' : 'since', `${date.toISOString().slice(0, 19)}Z`)
  return serialize(options, lines)
}

export function pauseSchedule(contents: string): string {
  const { options, lines } = parts(contents)
  options.set('paused', 'true')
  return serialize(options, lines)
}

export function serialize(options: Map<string, string>, lines: string[]): string {
  const header = Array.from(options, ([key, value]) => `${key}=${value}`).join(' ')
  return `# ${header}\n${lines.join('\n')}\n`
}
