import type { CommandContext } from '@agex-ts/termish'
import type { CallRows, CallTable } from '../calltable'
import { writeWithParents } from '../fs'
import { joinPath } from '../path'
import { commandFactory } from '../profile'
import type { Workspace } from '../workspace'
import { Usage, definition, describe, localTime, schedulePath } from './add'
import {
  type ScheduleHold,
  adoptSchedule,
  expired,
  nextNominal,
  parseSchedule,
  pauseSchedule,
} from './definitions'
import type { FireCall } from './fire-records'
import { delegate, fireId, testSchedule } from './fires'
import { readScheduleFiles } from './read'
import {
  type ScheduleInspection,
  inspectSchedules,
  oneShotSettled,
  scheduleActivity,
} from './status'
import { ScheduleZone } from './zone'

const help = {
  'ws-cron': `usage: ws-cron add [options] 'WHEN' 'COMMAND'
       ws-cron add [options] --every 5m 'COMMAND'
       ws-cron ls
       ws-cron next NAME [-n N]
       ws-cron log NAME [-n N] [--failed]
       ws-cron run NAME | pause NAME | resume NAME | rm NAME

Use five cron fields or a macro like @hourly. Use --every 7m for elapsed
intervals from creation (minimum 1m, stored as @every 7m). Quote WHEN and
COMMAND separately. Single quotes defer $CRON_DUE and $CRON_FIRE until the run.
Options: --name NAME --tz ZONE --notify fail|none --overlap skip --timeout DURATION --writes
Use --until +2h or --until 2026-12-24T17:00 to stop automatic starts
at that time, including catch-up. Running commands can finish.
Runs at least an hour apart may write files by default. More frequent
runs have read-only files unless you pass --writes.
ls lists all schedules. ws-at -l lists only one-shots. The next successful
add with either command removes completed or expired one-shots.
next previews upcoming times (default 3, -n 1..100) even while paused,
held or copied. It never runs the command. Check the state and zone.
Use run-ts check.ts | ws-wake - to send a note only when a check prints text.
run tests the command with pipefail and discards files and notes. External
effects still happen. resume adopts a copied file. Only a host clock runs jobs.
`,
  'ws-at': `usage: ws-at [options] TIME 'COMMAND'
       ws-at -l | -r NAME

Use +20s, +20m or a time like 2026-12-11T09:00. Quote the command.
Options: --name NAME --tz ZONE --notify fail|none --overlap skip --timeout DURATION --writes --late DURATION
One-shots may write files by default. A missed one-shot can run for an
hour by default, up to a day. Use ws-at -l for one-shots or ws-cron ls
for all schedules. The next successful add with either command removes
completed or expired one-shots.
Example: ws-at +20m 'ws-wake "check CI"'. Only a host clock runs jobs.
`,
}

export interface ScheduleCommandOptions {
  /** Default IANA zone for new definitions. Defaults to UTC. */
  readonly timezone?: string
  /** Share this policy with Scheduler or runFire to enforce a hold on
   * dispatch as well as showing it here. A disposable test is still allowed. */
  readonly hold?: ScheduleHold
}

/** Spread into profile.commands. No background clock is started. */
export function scheduleCommands(options: ScheduleCommandOptions = {}) {
  const make = (verb: keyof typeof help, description: string) =>
    commandFactory(
      ({ ws }) =>
        async (ctx) => {
          if (!ctx.args.length || ['-h', '--help', 'help'].includes(ctx.args[0] ?? '')) {
            ctx.stdout.write(help[verb])
            return
          }
          const table = ws.store.calls(ws._scheduleHome)
          try {
            const rows = await table.records.rows()
            const cmd = new Commands(ws, options, rows, Date.now() / 1000)
            return await cmd.execute(verb, ctx, table)
          } catch (error) {
            if (error instanceof Usage)
              return { exitCode: 2, stderr: `${error.message}\n${help[verb].split('\n')[0]}\n` }
            return {
              exitCode: 1,
              stderr: `${error instanceof Error ? error.message : String(error)}\n`,
            }
          } finally {
            table.close()
          }
        },
      { description },
    )
  return {
    'ws-cron': make(
      'ws-cron',
      "ws-cron add --every 5m 'run-ts check.ts | ws-wake -' schedules a check. Confirm the zone and next times. Use ws-cron ls, next NAME, log NAME and --help. Report holds. A host clock must dispatch schedules.",
    ),
    'ws-at': make(
      'ws-at',
      'ws-at +20m \'ws-wake "check CI"\' sets a one-shot reminder. Use ws-at -l to list and -r NAME to cancel.',
    ),
  }
}

function previewArgs(args: string[]) {
  const [name, flag, count] = args
  if (!name || (args.length > 1 && (flag !== '-n' || args.length !== 3)))
    throw new Usage('expected next NAME [-n N]')
  schedulePath(name)
  const limit = count === undefined ? 3 : Number(count)
  if ((count !== undefined && !/^\d+$/.test(count)) || limit < 1 || limit > 100)
    throw new Usage('-n needs an integer from 1 to 100')
  return { name, limit }
}

function preview(status: ScheduleInspection, state: string, now: number, limit: number) {
  const { spec, running } = status
  const zone = new ScheduleZone(spec.tz)
  const lines = [`${spec.name}  ${spec.tz}  ${state}`]
  const claimed = spec.at !== null && running?.id === fireId(spec.name, spec.at)
  if (status.state !== 'done' && !claimed) {
    let cursor = now
    for (let i = 0; i < limit; i++) {
      const due = nextNominal(spec, cursor)
      if (due === null) break
      lines.push(localTime(due, zone))
      cursor = due
    }
  }
  if (lines.length === 1) lines.push('-')
  return `${lines.join('\n')}\n`
}

function elapsed(row: FireCall) {
  return `${Math.max(0, ((row.finished ?? row.started) - row.started) / 1000).toFixed(1)}s`
}

async function log(ws: Workspace, rows: CallRows, table: CallTable, args: string[]) {
  const name = args.shift()
  if (!name) throw new Usage('log takes a schedule name')
  schedulePath(name)
  let limit = 20
  let failed = false
  while (args.length) {
    const flag = args.shift()
    if (flag === '--failed') failed = true
    else if (flag === '-n') {
      const count = args.shift() ?? ''
      if (!/^\d+$/.test(count) || !Number.isSafeInteger(Number(count)))
        throw new Usage('-n needs a nonnegative number')
      limit = Number(count)
    } else throw new Usage(`unknown log option '${flag}'`)
  }
  const { history } = scheduleActivity(rows, new Set([name]))
  const calls = (history.get(name) ?? [])
    .filter((c) => !failed || ['failed', 'killed', 'lost'].includes(c.fire.result?.state ?? ''))
    .slice(0, limit)
  if (!calls.length) return `no fires for ${name}\n`
  const { specs } = await readScheduleFiles(ws.files.fs, ws._scheduleHome, ws.root, name)
  const zone = new ScheduleZone(specs.get(name)?.tz ?? 'UTC')
  const outputs = await table.records.outputs(calls.map((c) => c.id))
  const lines = ['DUE  STATE  EXIT  DURATION  COMMIT  BASE']
  for (const row of calls) {
    const { result, due, base } = row.fire
    if (!result) continue
    lines.push(
      `${localTime(due, zone)}  ${result.state}  ${result.exit ?? '-'}  ${elapsed(row)}  ${result.commit ?? '-'}  ${base}`,
    )
    const text = outputs.get(row.id) || result.error
    if (text) for (const line of text.trimEnd().split('\n')) lines.push(`  ${line}`)
  }
  return `${lines.join('\n')}\n`
}

class Commands {
  readonly home: string
  constructor(
    readonly ws: Workspace,
    readonly options: ScheduleCommandOptions,
    readonly rows: CallRows,
    readonly now: number,
  ) {
    this.home = ws._scheduleHome
  }

  async execute(verb: keyof typeof help, ctx: CommandContext, table: CallTable) {
    const args = [...ctx.args]
    const once = verb === 'ws-at'
    const sub = once ? (args[0] === '-l' ? 'ls' : args[0] === '-r' ? 'rm' : 'add') : args.shift()
    if (once && sub !== 'add') args.shift()
    if (sub === 'ls' || sub === 'list') {
      if (args.length) throw new Usage('listing takes no arguments')
      ctx.stdout.write(await this.list(once))
      return
    }
    if (sub === 'next') {
      ctx.stdout.write(await this.list(false, previewArgs(args)))
      return
    }
    if (sub === 'log') {
      ctx.stdout.write(await log(this.ws, this.rows, table, args))
      return
    }
    if (this.ws._scheduled)
      throw new Error('schedule edits and ws-cron run are disabled inside a schedule run')
    if (await delegate(this.ws, this.rows))
      throw new Error('schedule edits and ws-cron run are disabled for delegates')
    if (this.ws.frozen) throw new Error('schedules need a live session')
    if (sub === 'add') {
      ctx.stdout.write(await this.add(args, once))
      return
    }
    if (!sub || !['rm', 'run', 'pause', 'resume'].includes(sub))
      throw new Usage(`unknown subcommand '${sub}'`)
    const [name] = args
    if (args.length !== 1 || !name) throw new Usage(`${sub} takes one schedule name`)
    const path = schedulePath(name)
    const abs = joinPath(this.ws.root, path)
    const fs = this.ws.files.fs
    if (!(await fs.isFile(abs))) throw new Error(`no schedule '${name}'`)
    if (sub === 'rm') {
      if (once && (await parseSchedule(name, await fs.read(abs), this.home)).at === null)
        throw new Error(`'${name}' is a recurring schedule, use ws-cron rm`)
      await fs.remove(abs)
      ctx.stdout.write(`removed ${path}\n`)
      return
    }
    const raw = await fs.read(abs)
    const spec = await parseSchedule(name, raw, this.home)
    if (sub === 'run') {
      const out = await testSchedule(
        this.ws,
        spec,
        this.now,
        this.rows.lastSuccess?.get(name) ?? null,
        ctx.signal,
      )
      ctx.stdout.write(out.stdout)
      return { exitCode: out.exitCode, stderr: out.stderr }
    }
    if (expired(spec, this.now))
      throw new Error(`${name} is done. Edit until in ${path} to extend it.`)
    const pause = sub === 'pause'
    if (!pause) {
      const reason = await this.options.hold?.(this.home, spec)
      if (reason) throw new Error(`${name} is held: ${reason}`)
    }
    if (pause ? spec.paused : spec.state === 'active') {
      ctx.stdout.write(`${name} is already ${pause ? 'paused' : 'active'}\n`)
      return
    }
    const text = new TextDecoder('utf-8', { ignoreBOM: true }).decode(raw)
    const changed = pause ? pauseSchedule(text) : adoptSchedule(text, this.home, this.now)
    const revised = await parseSchedule(name, changed, this.home)
    const hold = pause ? null : await this.options.hold?.(this.home, revised)
    await fs.write(abs, new TextEncoder().encode(changed))
    const label = pause ? 'paused' : spec.home !== this.home ? 'adopted' : 'resumed'
    ctx.stdout.write(`${label} ${path}\n${hold ? `held: ${hold}\n` : ''}`)
    return
  }

  async add(args: string[], once: boolean) {
    const {
      root,
      files: { fs },
    } = this.ws
    const { specs } = await readScheduleFiles(fs, this.home, root)
    const settled = new Set(
      [...specs.values()].filter((s) => oneShotSettled(s, this.rows, this.now)).map((s) => s.name),
    )
    const { contents, spec } = await definition(
      args,
      once,
      this.home,
      this.now,
      this.options.timezone ?? 'UTC',
      async (name) => settled.has(name) || !(await fs.exists(joinPath(root, schedulePath(name)))),
    )
    const hold = await this.options.hold?.(this.home, spec)
    const text = describe(spec, this.now)
    await writeWithParents(fs, joinPath(root, spec.path), new TextEncoder().encode(contents))
    settled.delete(spec.name)
    for (const name of settled) await fs.remove(joinPath(root, schedulePath(name)))
    return text + (hold ? `held: ${hold}\n` : '')
  }

  async list(once: boolean, next?: { name: string; limit: number }) {
    const {
      root,
      files: { fs },
    } = this.ws
    const { specs, errors } = await readScheduleFiles(fs, this.home, root, next?.name)
    if (next && !specs.has(next.name))
      throw new Error(errors.get(next.name)?.message ?? `no schedule '${next.name}'`)
    if (once) {
      for (const [name, spec] of specs) if (spec.at === null) specs.delete(name)
    }
    const committed = await this.ws.store.schedules(this.home, { root })
    const schedules = await inspectSchedules(this.ws, this.rows, specs, this.now, this.options.hold)
    const lines: string[] = []
    for (const name of [...specs.keys(), ...errors.keys()].sort()) {
      const status = schedules.get(name)
      if (!status) {
        if (!once) lines.push(`${name}  invalid: ${errors.get(name)?.message}`)
        continue
      }
      const { spec, hold, nextDue, counts } = status
      let state: string = status.state
      if (state === 'held') state = `held: ${hold}`
      else if (state === 'paused' && hold !== null) state = `paused (held: ${hold})`
      else if (
        (state === 'active' || state === 'running') &&
        committed.specs.get(name)?.revision !== spec.revision
      )
        state = this.ws.autocommit ? 'takes effect when this call ends' : 'pending commit'
      if (next) return preview(status, state, this.now, next.limit)
      const zone = new ScheduleZone(spec.tz)
      const upcoming = nextDue === null || nextDue < this.now ? '-' : localTime(nextDue, zone)
      const last = status.history[0]
      const recent = last
        ? `${localTime(last.fire.due, zone)} ${last.fire.result?.state} ${elapsed(last)}`
        : '-'
      const today = [...counts].map(([state, n]) => `${n} ${state}`).join(', ') || '-'
      const summary = last?.fire.result?.summary
      const when =
        spec.until === null ? spec.when : `${spec.when} until ${localTime(spec.until, zone)}`
      lines.push(
        `${name}  ${when}  ${state}  ${upcoming}  ${recent}  ${today}  ${spec.command}${summary ? `  [${summary}]` : ''}`,
      )
    }
    if (!lines.length) return once ? 'no one-shot schedules\n' : 'no schedules\n'
    return `NAME  WHEN  STATE  NEXT  LAST  TODAY(UTC)  COMMAND\n${lines.join('\n')}\n`
  }
}
