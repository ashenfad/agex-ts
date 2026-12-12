import type { CommandContext } from '@agex-ts/termish'
import type { CallRows, CallTable } from '../calltable'
import { writeWithParents } from '../fs'
import { joinPath } from '../path'
import { commandFactory } from '../profile'
import type { Workspace } from '../workspace'
import { Usage, definition, describe, localTime, schedulePath } from './add'
import { type ScheduleSpec, adoptSchedule, parseSchedule, pauseSchedule } from './definitions'
import type { FireCall } from './fire-records'
import { delegate, fireId, testSchedule } from './fires'
import { readScheduleFiles } from './read'
import { DAY, ScheduleZone } from './zone'

const help = {
  'ws-cron': `usage: ws-cron add [options] 'WHEN' 'COMMAND'
       ws-cron add [options] --every 5m 'COMMAND'
       ws-cron ls | log NAME [-n N] [--failed]
       ws-cron run NAME | pause NAME | resume NAME | rm NAME

Use five cron fields or a macro like @hourly. Quote WHEN and COMMAND
separately. Single quotes defer $CRON_DUE and $CRON_FIRE until the run.
Options: --name NAME --tz ZONE --notify fail|none --overlap skip --timeout DURATION --writes
Schedules less than an hour apart have read-only files unless you pass --writes.
Use run-ts check.ts | ws-wake - to send a note only when a check prints text.
run tests the command with pipefail and discards files and notes. External
effects still happen. resume adopts a copied file. Only a host clock runs jobs.
`,
  'ws-at': `usage: ws-at [options] TIME 'COMMAND'
       ws-at -l | -r NAME

Use +20s, +20m or a time like 2026-12-11T09:00. Quote the command.
Options: --name NAME --tz ZONE --notify fail|none --overlap skip --timeout DURATION --writes --late DURATION
A missed one-shot can run for an hour by default, up to a day.
Example: ws-at +20m 'ws-wake "check CI"'. Only a host clock runs jobs.
`,
}

export interface ScheduleCommandOptions {
  /** Default IANA zone for new definitions. Defaults to UTC. */
  readonly timezone?: string
  /** A host-owned reason to withhold dispatch. The host must also check
   * its policy before calling runFire. A disposable test is still allowed. */
  readonly hold?: (session: string, spec: ScheduleSpec) => string | null | Promise<string | null>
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
      "ws-cron add --every 5m 'run-ts check.ts | ws-wake -' schedules a check. Confirm the zone and next times. Use ws-cron ls, log NAME and --help. Report holds. A host clock must dispatch schedules.",
    ),
    'ws-at': make(
      'ws-at',
      'ws-at +20m \'ws-wake "check CI"\' sets a one-shot reminder. Use ws-at -l to list and -r NAME to cancel.',
    ),
  }
}

function history(rows: CallRows, name: string) {
  return [...rows.calls.values()]
    .filter((c): c is FireCall => c.fire?.name === name && !!c.fire.result)
    .reverse()
}

function elapsed(row: FireCall) {
  return `${Math.max(0, ((row.finished ?? row.started) - row.started) / 1000).toFixed(1)}s`
}

async function log(rows: CallRows, table: CallTable, args: string[]) {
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
  const calls = history(rows, name)
    .filter((c) => !failed || ['failed', 'killed', 'lost'].includes(c.fire.result?.state ?? ''))
    .slice(0, limit)
  if (!calls.length) return `no fires for ${name}\n`
  const outputs = await table.records.outputs(calls.map((c) => c.id))
  const lines = ['DUE  STATE  EXIT  DURATION  COMMIT  BASE']
  for (const row of calls) {
    const { result, due, base } = row.fire
    if (!result) continue
    lines.push(
      `${localTime(due)}  ${result.state}  ${result.exit ?? '-'}  ${elapsed(row)}  ${result.commit ?? '-'}  ${base}`,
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
    if (sub === 'log') {
      ctx.stdout.write(await log(this.rows, table, args))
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

  settled(spec: ScheduleSpec) {
    if (spec.at === null || spec.home !== this.home) return false
    const id = fireId(spec.name, spec.at)
    if (this.rows.fireClaims?.has(id)) return true
    const row = this.rows.calls.get(id)
    return row ? !!row.fire?.result : this.now > spec.at + spec.late
  }

  async add(args: string[], once: boolean) {
    const {
      root,
      files: { fs },
    } = this.ws
    const { specs } = await readScheduleFiles(fs, this.home, root)
    const settled = new Set([...specs.values()].filter((s) => this.settled(s)).map((s) => s.name))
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

  async list(once: boolean) {
    const {
      root,
      files: { fs },
    } = this.ws
    const { specs, errors } = await readScheduleFiles(fs, this.home, root)
    const committed = await this.ws.store.schedules(this.home, { root })
    const lines: string[] = []
    for (const name of [...specs.keys(), ...errors.keys()].sort()) {
      const spec = specs.get(name)
      if (!spec) {
        if (!once) lines.push(`${name}  invalid: ${errors.get(name)?.message}`)
        continue
      }
      if (once && spec.at === null) continue
      let state: string = spec.state
      if (this.settled(spec)) state = 'done'
      else if (this.home === spec.home) {
        const reason = await this.options.hold?.(this.home, spec)
        if (reason) state = spec.paused ? `paused (held: ${reason})` : `held: ${reason}`
        else if (!spec.paused && committed.specs.get(name)?.revision !== spec.revision)
          state = this.ws.autocommit ? 'takes effect when this call ends' : 'pending commit'
      }
      const zone = new ScheduleZone(spec.tz)
      const due = spec.at ?? spec.nextAfter(this.now)
      const next = state === 'done' || due === null ? '-' : localTime(due, zone)
      const calls = history(this.rows, name)
      const last = calls[0]
      const recent = last
        ? `${localTime(last.fire.due, zone)} ${last.fire.result?.state} ${elapsed(last)}`
        : '-'
      const counts = new Map<string, number>()
      for (const { fire } of calls) {
        if (Math.floor(fire.due / DAY) !== Math.floor(this.now / DAY) || !fire.result) continue
        const key = fire.result.state
        counts.set(key, (counts.get(key) ?? 0) + 1)
      }
      const today = [...counts].map(([state, n]) => `${n} ${state}`).join(', ') || '-'
      const summary = last?.fire.result?.summary
      lines.push(
        `${name}  ${spec.when}  ${state}  ${next}  ${recent}  ${today}  ${spec.command}${summary ? `  [${summary}]` : ''}`,
      )
    }
    if (!lines.length) return once ? 'no one-shot schedules\n' : 'no schedules\n'
    return `NAME  WHEN  STATE  NEXT  LAST  TODAY  COMMAND\n${lines.join('\n')}\n`
  }
}
