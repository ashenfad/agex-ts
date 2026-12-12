import { expect, it, vi } from 'vitest'
import { Store, scheduleCommands } from '../src/index'
import { newKV } from './backends'
import { cases } from './schedules-corpus/commands.json'

it.each(cases)('nontainer schedule commands > $name', async (test) => {
  const store = await Store.open(await newKV())
  const ws = await store.open('main', {
    root: '/jobs',
    profile: { commands: scheduleCommands({ hold: () => test.hold ?? null }) },
  })
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.parse(test.now))
  try {
    await ws.files.write('cron/watch.cron', test.raw)
    const before = ws.head
    const preview = await ws.terminal(test.command)
    expect(preview.exitCode, preview.stderr).toBe(0)
    expect(preview.stdout.trimEnd().split('\n')).toEqual(test.preview)
    const listing = await ws.terminal('ws-cron ls')
    expect(listing.exitCode, listing.stderr).toBe(0)
    expect(listing.stdout.split('\n')[1]?.split('  ')[3]).toBe(test.next)
    expect(ws.head).toBe(before)
  } finally {
    clock.mockRestore()
    await ws.close()
  }
})
