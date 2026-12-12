#!/usr/bin/env node
// The schedule cases are authored JSON, separate from the exported harness corpus.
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
const dir = join(import.meta.dirname, '..', 'tests', 'schedules-corpus')
const files = ['timing.json', 'crash-recovery.json', 'commands.json'].map((name) => ({
  name,
  data: git('show', `${commit}:nontainer/conformance/schedules/${name}`),
}))
mkdirSync(dir, { recursive: true })
for (const { name, data } of files) writeFileSync(join(dir, name), data)
writeFileSync(join(dir, 'timing.commit'), `${commit}\n`)
console.log(`synced schedule cases from nontainer ${commit}`)
