#!/usr/bin/env node
// The timing and recovery cases are authored JSON, separate from the exported harness corpus.
import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const [repo, ref = 'origin/main'] = process.argv.slice(2)
if (!repo) {
  console.error('usage: node scripts/sync-schedule-timing.mjs PATH/TO/nontainer [ref]')
  process.exit(2)
}

const git = (...args) => execFileSync('git', ['-C', repo, ...args])
const commit = git('rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`).toString().trim()
const timing = git('show', `${commit}:nontainer/conformance/schedules/timing.json`)
const recovery = git('show', `${commit}:nontainer/conformance/schedules/crash-recovery.json`)
const dir = join(import.meta.dirname, '..', 'tests', 'schedules-corpus')
mkdirSync(dir, { recursive: true })
writeFileSync(join(dir, 'timing.json'), timing)
writeFileSync(join(dir, 'crash-recovery.json'), recovery)
writeFileSync(join(dir, 'timing.commit'), `${commit}\n`)
console.log(`synced timing and recovery cases from nontainer ${commit}`)
