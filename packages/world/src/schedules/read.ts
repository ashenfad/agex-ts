import type { Repo } from '@agex-ts/kvgit'
import { InvalidNameError, UnknownRefError } from '../errors'
import { WorldFS } from '../fs'
import { sha256Hex } from '../media'
import { type ScheduleSpec, parseSchedule } from './definitions'

export interface ScheduleError {
  readonly name: string
  readonly path: string
  readonly message: string
  readonly revision: string
}

export interface ScheduleSnapshot {
  readonly commit: string | null
  readonly specs: ReadonlyMap<string, ScheduleSpec>
  readonly errors: ReadonlyMap<string, ScheduleError>
}

// The session determines ownership. A merged branch's commit cannot be
// presented as this session's own schedule history.
async function commitOn(repo: Repo<unknown>, head: string, ref: string): Promise<string> {
  if (!/^[0-9a-f]{7,}$/.test(ref)) throw new UnknownRefError(ref)
  let found: string | undefined
  for await (const { hash } of repo.log({ commit: head }, { firstParent: true })) {
    if (hash === ref) return hash
    if (!hash.startsWith(ref)) continue
    if (found) throw new UnknownRefError(ref, 'names several commits')
    found = hash
  }
  if (!found) throw new UnknownRefError(ref)
  return found
}

export async function readSchedules(
  repo: Repo<unknown>,
  session: string,
  root: string,
  head: string,
  ref?: string,
): Promise<ScheduleSnapshot> {
  const commit = ref === undefined || ref === head ? head : await commitOn(repo, head, ref)
  const fs = new WorldFS(await repo.snapshot({ commit }), { cwd: root })
  const specs = new Map<string, ScheduleSpec>()
  const errors = new Map<string, ScheduleError>()
  const result = { commit, specs, errors }
  if (!(await fs.exists('cron'))) return result
  if (!(await fs.isDir('cron'))) {
    errors.set('cron/', {
      name: 'cron/',
      path: 'cron',
      message: 'expected cron/ to be a directory',
      revision: await sha256Hex(await fs.read('cron')),
    })
    return result
  }

  const paths = (await fs.list('cron'))
    .filter((file) => file.endsWith('.cron'))
    .map((file) => `cron/${file}`)
  // readMany skips directories, including ones whose names end in .cron.
  for (const [path, raw] of await fs.readMany(paths)) {
    const name = path.slice('cron/'.length, -'.cron'.length)
    try {
      specs.set(name, await parseSchedule(name, raw, session))
    } catch (error) {
      if (!(error instanceof RangeError || error instanceof InvalidNameError)) throw error
      errors.set(name, { name, path, message: error.message, revision: await sha256Hex(raw) })
    }
  }
  return result
}
