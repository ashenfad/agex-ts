import { isSessionName } from '../names'
import { basename } from '../path'
import {
  type ScheduleSpec,
  duration,
  lineBreak,
  nextNominal,
  parseSchedule,
  serialize,
} from './definitions'
import { parseScheduleTiming } from './timing'
import { DAY, ScheduleZone, parseTime } from './zone'

export class Usage extends Error {}

export function schedulePath(name: string) {
  if (!isSessionName(name)) throw new RangeError(`invalid schedule name '${name}'`)
  return `cron/${name}.cron`
}

export function localTime(seconds: number, zone = new ScheduleZone('UTC')) {
  const offset = zone.offset(seconds)
  const local = new Date((seconds + offset) * 1000)
  if (!(local.getUTCFullYear() >= 1 && local.getUTCFullYear() <= 9999))
    throw new RangeError('time outside years 1 to 9999')
  const time = local.toISOString().slice(0, 19)
  if (!offset) return `${time}Z`
  const minutes = Math.abs(offset) / 60
  const part = (n: number) => String(Math.floor(n)).padStart(2, '0')
  return `${time}${offset > 0 ? '+' : '-'}${part(minutes / 60)}:${part(minutes % 60)}`
}

function interval(value: string) {
  const n = duration(value)
  if (n === 7 * DAY) return '@weekly'
  if (n === DAY) return '@daily'
  if (n === 3600) return '@hourly'
  if (n > 0 && n % 60 === 0 && 3600 % n === 0) return `*/${n / 60} * * * *`
  if (n > 3600 && n % 3600 === 0 && DAY % n === 0) return `0 */${n / 3600} * * *`
  throw new RangeError(`cron cannot express an even interval of '${value}', specify WHEN`)
}

function scriptName(command: string) {
  const [exe = '', file] = command.split(/\s+/, 2)
  const script = basename(exe) === 'run-ts' && file && !file.startsWith('-') ? file : exe
  return (
    basename(script)
      .replace(/\.[^.]*$/, '')
      .replace(/[^A-Za-z0-9_.-]+/g, '-')
      .replace(/^\.+/, '') || 'schedule'
  )
}

function parseAdd(args: string[], once: boolean) {
  const opts = new Map<string, string>()
  const valued = [
    'name',
    'tz',
    'notify',
    'overlap',
    'timeout',
    ...(once ? ['late'] : ['every', 'until']),
  ]
  while (args[0]?.startsWith('--')) {
    const flag = args.shift() as string
    if (flag === '--') break
    const [key = '', supplied] = flag.slice(2).split(/=(.*)/s)
    if (opts.has(key)) throw new Usage(`duplicate option --${key}`)
    if (flag === '--writes') opts.set(key, 'true')
    else if (key === 'jitter') throw new Usage('--jitter is not supported yet')
    else if (!valued.includes(key)) throw new Usage(`unknown option '${flag}'`)
    else {
      const value = supplied ?? args.shift()
      if (!value || value.startsWith('--') || /\s/.test(value) || lineBreak.test(value))
        throw new Usage(`--${key} needs a single value`)
      opts.set(key, value)
    }
  }
  const every = opts.get('every')
  opts.delete('every')
  if (args.length !== (every ? 1 : 2))
    throw new Usage('quote the command and put schedule options first')
  const raw = args.pop() as string
  const command = raw.trim()
  if (!command || command.startsWith('#') || lineBreak.test(raw))
    throw new Usage('give one nonempty command line in quotes')
  return { opts, command, when: every ? interval(every) : (args[0] as string) }
}

function span(total: number) {
  let seconds = total
  let out = ''
  for (const [suffix, size] of [
    ['w', 604800],
    ['d', DAY],
    ['h', 3600],
    ['m', 60],
    ['s', 1],
  ] as const) {
    if (seconds >= size) out += Math.floor(seconds / size) + suffix
    seconds %= size
  }
  return out || '0s'
}

export async function definition(
  args: string[],
  once: boolean,
  home: string,
  now: number,
  timezone: string,
  available: (name: string) => Promise<boolean>,
) {
  const { opts, command, when: input } = parseAdd(args, once)
  const tz = opts.get('tz') ?? timezone
  const zone = new ScheduleZone(tz)
  let suggested: string
  let when: string
  function future(value: string, option: string) {
    const delay = value.startsWith('+') ? duration(value.slice(1)) : null
    if (delay === 0) throw new RangeError(`a relative ${option} delay must be positive`)
    const at = delay === null ? parseTime(value, zone) : Math.ceil(now + delay)
    if (at <= now) throw new RangeError(`${option} needs a time in the future`)
    return at
  }
  if (once) {
    const at = future(input, 'ws-at')
    const stamp = localTime(at, zone)
    when = `@at ${stamp}`
    suggested = `at-${stamp.slice(0, 19).replace(/\D/g, '')}`
    if (!opts.has('late')) opts.set('late', '1h')
  } else {
    if (lineBreak.test(input)) throw new Usage('give WHEN on one line')
    when = input.trim().split(/\s+/).join(' ')
    if (when.startsWith('@at')) throw new RangeError('use ws-at for a one-shot')
    // Validate WHEN on its own so an extra field cannot become part of COMMAND.
    parseScheduleTiming(when, tz)
    const until = opts.get('until')
    if (until !== undefined) opts.set('until', localTime(future(until, '--until')))
    suggested = scriptName(command)
  }
  const chosen = opts.get('name')
  opts.delete('name')
  let name = chosen ?? suggested
  for (let i = 2; !(await available(name)); i++) {
    if (chosen) throw new RangeError(`schedule '${name}' already exists`)
    name = `${suggested}-${i}`
  }
  const header = new Map([
    ['home', home],
    ['since', localTime(now)],
    ['tz', tz],
    ['notify', 'fail'],
    ['overlap', 'skip'],
    ...opts,
  ])
  const lines = [`${when}  ${command}`]
  const parsed = await parseSchedule(name, serialize(header, lines), home)
  if (parsed.until !== null && nextNominal(parsed, now) === null)
    throw new RangeError('no run falls before --until')
  header.set('timeout', span(parsed.timeout))
  const contents = serialize(header, lines)
  return { contents, spec: await parseSchedule(name, contents, home) }
}

export function describe(spec: ScheduleSpec, now: number) {
  const mode = spec.canWrite ? 'may write files' : 'read-only files'
  const lines = [`${spec.name} — ${spec.path}`, `${spec.when} (${spec.tz}) — ${mode}`]
  const zone = new ScheduleZone(spec.tz)
  if (spec.until !== null) lines.push(`until ${localTime(spec.until, zone)} (exclusive)`)
  let cursor = now
  for (let i = 0; i < 3; i++) {
    const due = nextNominal(spec, cursor)
    if (due === null) break
    lines.push(`  ${localTime(due, zone)} (in ${span(Math.ceil(due - now))})`)
    cursor = due
  }
  return `${lines.join('\n')}\n`
}
