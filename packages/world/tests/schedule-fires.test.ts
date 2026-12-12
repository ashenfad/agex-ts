import { afterEach, expect, it, vi } from 'vitest'
import {
  type FireAlert,
  type Profile,
  type SessionRunner,
  Sessions,
  Store,
  Toolset,
  type Workspace,
  fireId,
  recoverFires,
  runFire,
  scheduleCommands,
} from '../src/index'
import { newKV } from './backends'
import recoveryCases from './schedules-corpus/crash-recovery.json'

const due = 1767225600
const id = fireId('build', due)
const path = 'cron/build.cron'
const opened: Workspace[] = []
const line = (command: string, options = '', when = '@hourly') =>
  `# home=home since=2020-01-01T00:00Z ${options}\n${when} ${command}\n`
async function setup(command: string, profile: Profile = {}) {
  const kv = await newKV()
  const store = await Store.open(kv)
  const ws = await store.open('home', { profile })
  opened.push(ws)
  await ws.files.write(path, line(command))
  const other = await Store.open(kv)
  return { ws, store, other }
}

afterEach(async () => {
  vi.restoreAllMocks()
  for (const ws of opened.splice(0)) await ws.close()
})

it('grants only real occurrences and delegates from their current checkpoint', async () => {
  const { ws, store } = await setup(
    'echo update > data && echo check | ws-sessions ask --name scout --wait - && ws-sessions pin scout',
    { commands: scheduleCommands({ timezone: 'UTC' }) },
  )
  const preview = await ws.terminal('ws-cron run build')
  expect(preview.stderr).toContain('command not found')
  expect((await runFire(ws, 'build', { now: due, alert: async () => true })).exit).toBe(127)
  const alert = vi.fn(async () => true)
  const runner: SessionRunner = {
    async run(name, task) {
      const child = await store.open(name)
      try {
        await child.files.write('private', 'child only')
        return `${task.trim()} ${await child.files.readText('data')}`
      } finally {
        await child.close()
      }
    },
  }
  const result = await runFire(ws, 'build', {
    now: due + 3600,
    scheduledRunner: () => runner,
    alert,
  })
  expect(result.outputTail).toContain('check update')
  expect(result.state).toBe('ok')
  expect(alert).not.toHaveBeenCalled()
  expect(await ws.files.exists('private')).toBe(false)
  const calls = store.calls(ws.session)
  const helper = new Sessions(ws, runner, { inbox: ws.inbox(), calls })
  try {
    expect((await calls.children()).get('home.scout')).toMatchObject({
      fire: fireId('build', due + 3600),
      pinned: true,
    })
    const terminal = new Toolset(ws, {
      sessions: helper,
      sessionsInterface: 'terminal',
    }).tools.find((t) => t.name === 'terminal')
    expect((await terminal?.call({ command: 'ws-sessions list' }))?.text).not.toContain(
      'home.scout',
    )
    expect((await terminal?.call({ command: 'ws-sessions list -a' }))?.text).toContain('home.scout')
    expect(
      JSON.parse((await terminal?.call({ command: 'ws-sessions list --json' }))?.text ?? ''),
    ).toEqual([])
    expect(
      JSON.parse((await terminal?.call({ command: 'ws-sessions list --json -a' }))?.text ?? '')[0]
        .name,
    ).toBe('home.scout')
    await expect(helper.ask('again', { resume: 'scout' })).rejects.toThrow(/originating/)
    await ws.files.write(path, line('ws-sessions result scout'))
    expect(
      (await runFire(ws, 'build', { now: due + 7200, scheduledRunner: () => runner })).outputTail,
    ).toContain('only manage its own')
  } finally {
    await helper.close()
    calls.close()
  }
})

it.each(['quiet', 'report', 'fail'])('pipes a %s reply through ws-wake', async (mode) => {
  const { ws } = await setup('ws-sessions ask --wait --allow-nothing --raw check | ws-wake -')
  const notes: string[] = []
  const result = await runFire(ws, 'build', {
    now: due,
    scheduledRunner: () => ({
      run: () => {
        if (mode === 'fail') throw new Error('check failed')
        return mode === 'quiet' ? 'NOTHING\nNo findings' : 'anomaly'
      },
    }),
    alert: async (note) => {
      notes.push(note.text)
      return true
    },
  })
  expect(result.state).toBe(mode === 'fail' ? 'failed' : 'ok')
  if (mode === 'fail') {
    expect(result.outputTail).toContain('check failed')
    expect(notes).toHaveLength(1)
  } else expect(notes).toEqual(mode === 'quiet' ? [] : ['anomaly'])
})

it('persists structured quiet reasons without delivering another alert', async () => {
  const { ws } = await setup('ws-sessions ask --wait --json --allow-nothing check | cat > report')
  const result = await runFire(ws, 'build', {
    now: due,
    scheduledRunner: () => ({ run: () => 'NOTHING\nNo anomalies' }),
  })
  expect(result.state, result.outputTail).toBe('ok')
  expect(JSON.parse(await ws.files.readText('report'))).toMatchObject({
    status: 'nothing',
    text: 'No anomalies',
  })
  expect(result.wake).toBe(false)
})

it('limits a manual occurrence to its own snapshot and completed delegates', async () => {
  const { ws } = await setup(
    'ws-sessions ask --name scout --wait first && ws-sessions ask --wait --resume scout second && ws-sessions ask --fork-from home third',
  )
  const tasks: string[] = []
  const result = await runFire(ws, 'build', {
    now: due,
    manual: true,
    scheduledRunner: () => ({
      run: (_, task) => {
        tasks.push(task)
        return 'reviewed'
      },
    }),
  })
  expect(result.outputTail).toContain('current snapshot')
  expect(tasks).toEqual(['first', 'second'])
})

it('combines uncollected reports with the fire note, including on a frozen snapshot', async () => {
  const { ws } = await setup('true')
  await ws.files.write(
    path,
    line(
      'ws-sessions ask --name scout check && ws-sessions ask --name silent --allow-nothing check && ws-wake summary',
      '',
      '*/5 * * * *',
    ),
  )
  const notes: string[] = []
  const result = await runFire(ws, 'build', {
    now: due,
    scheduledRunner: () => ({
      run: (name) => (name.endsWith('silent') ? 'NOTHING\nquiet' : 'found it'),
    }),
    alert: async (note) => {
      notes.push(note.text)
      return true
    },
  })
  expect(result.state, result.outputTail).toBe('ok')
  expect(notes).toHaveLength(1)
  expect(notes[0]).toContain('found it')
  expect(notes[0]).toContain('summary')
  expect(notes[0]).not.toContain('quiet')
  expect(await ws.inbox().pending()).toEqual([])
})

it('kills an outstanding scheduled delegate and drops edits and reports on timeout', async () => {
  const { ws } = await setup('true')
  await ws.files.write(
    path,
    line('echo staged > stage && ws-wake report && ws-sessions ask work', 'timeout=1s'),
  )
  const alert = vi.fn(async () => true)
  let cancelled = false
  const runner: SessionRunner = {
    run: (_name, _task, { signal }) =>
      new Promise<string>((resolve) => {
        signal.addEventListener(
          'abort',
          () => {
            cancelled = true
            resolve('late')
          },
          { once: true },
        )
      }),
  }
  expect(
    (await runFire(ws, 'build', { now: due, scheduledRunner: () => runner, alert })).state,
  ).toBe('failed')
  expect(cancelled).toBe(true)
  expect(alert).toHaveBeenCalledTimes(1)
  expect(alert).toHaveBeenCalledWith(
    expect.objectContaining({ text: 'Schedule build failed. fire timed out' }),
  )
  expect(await ws.files.exists('stage')).toBe(false)
  expect(await ws.inbox().pending()).toEqual([])
})

it('admits one owner, skips an overlap, and keeps a compact receipt after trimming', async () => {
  let go!: () => void
  const gate = new Promise<void>((r) => {
    go = r
  })
  let started!: () => void
  const begun = new Promise<void>((r) => {
    started = r
  })
  const block = vi.fn(async () => {
    started()
    await gate
  })
  const { ws, other } = await setup('block && echo result > done', { commands: { block } })
  const tab = await other.open('home', { profile: { commands: { block } } })
  opened.push(tab)
  const both = Promise.all([ws, tab].map((w) => runFire(w, 'build', { now: due })))
  await begun
  try {
    expect(await runFire(tab, 'build', { now: due + 2, manual: true })).toMatchObject({
      state: 'skipped',
      error: 'already running',
    })
    expect(await ws.files.fs.exists('done')).toBe(false)
  } finally {
    go()
  }
  expect((await both).map((r) => r.state).sort()).toEqual(['duplicate', 'ok'])
  const table = other.calls('home', { keep: 0 })
  await table.records.change((rows) => ({ result: undefined, removed: table.trim(rows) }))
  expect(await table.calls()).toEqual([])
  expect((await runFire(ws, 'build', { now: due + 1 })).state).toBe('duplicate')
  expect(block).toHaveBeenCalledTimes(1)
  table.close()
})

async function lapse(store: Store, occurrence = id) {
  const table = store.calls('home')
  await table.records.change((rows) => {
    const row = rows.calls.get(occurrence)
    if (!row) throw Error('missing row')
    rows.calls.set(occurrence, { ...row, beat: 0 })
    return { result: undefined }
  })
  await table.reconcile()
  table.close()
}

it.each(recoveryCases)(
  'recovers $point with a foreground edit and a single alert',
  async ({ point, note: expected, definition_stays: before, state }) => {
    const started = vi.fn(async () => {
      await ws.files.write('foreground', 'edit')
    })
    const { ws, other } = await setup(
      "started && echo report > build.txt && rm cron/build.cron && echo report && ws-wake 'build passed'",
      { commands: { started } },
    )
    const delivered = new Map<string, FireAlert>()
    const alert = async (note: FireAlert) => {
      if (delivered.has(note.id)) return false
      delivered.set(note.id, note)
      if (point === 'after_take') throw Error('crash')
      return true
    }
    const land = ws._landClaimed.bind(ws)
    vi.spyOn(ws, '_landClaimed').mockImplementationOnce(async (...args) => {
      const row = await other.calls('home').get(id)
      expect(row.landing).toBe(true)
      expect(row.fire?.note?.text).toBe('build passed')
      expect(delivered.size).toBe(0)
      if (point === 'before_land') throw Error('crash')
      const commit = await land(...args)
      if (point === 'after_land') throw Error('crash')
      return commit
    })
    const promise = runFire(ws, 'build', { now: due + 5, alert })
    if (point === 'after_take') expect((await promise).state).toBe('ok')
    else await expect(promise).rejects.toThrow('crash')
    await lapse(other)
    const opts = { now: due + 15, alert }
    const waking = await Promise.all([
      recoverFires(other, 'home', opts),
      recoverFires(ws.store, 'home', opts),
    ])
    expect(waking.filter(Boolean)).toHaveLength(expected === null ? 0 : 1)
    expect(await recoverFires(other, 'home', opts)).toBe(false)
    expect((await runFire(ws, 'build', { ...opts, due })).state).toBe('duplicate')
    expect(started).toHaveBeenCalledTimes(1)
    expect(delivered.size).toBe(1)
    const note = [...delivered.values()][0]
    expect(note?.text).toContain(expected ?? 'build passed')
    expect(note?.final).toBe(!before)
    expect((await other.calls('home').get(id)).fire?.result?.state).toBe(state)
    expect(await other.calls('home').output(id)).toBe(before ? '' : 'report')
    expect(await ws.files.fs.exists(path)).toBe(before)
    expect(await ws.files.fs.exists('build.txt')).toBe(!before)
    expect(await ws.files.readText('foreground')).toBe('edit')
  },
)

it.each(['before the draft', 'during landing', 'without a write'])(
  'keeps changes if ownership lapses %s',
  async (when) => {
    const lose = async () => {
      await lapse(other)
      await recoverFires(other, 'home')
    }
    const stage = async () => {
      if (when !== 'during landing') await lose()
    }
    const write = when === 'without a write' ? '' : 'echo staged > out && '
    const { ws, other } = await setup(`${write}stage && ws-wake passed`, {
      commands: { stage },
    })
    const land = ws._landClaimed.bind(ws)
    vi.spyOn(ws, '_landClaimed').mockImplementationOnce(async (...args) => {
      await lose()
      return land(...args)
    })
    const result = await runFire(ws, 'build', { now: due })
    expect(result.state).toBe('lost')
    expect(await ws.files.fs.exists('out')).toBe(false)
    const row = await other.calls('home').get(id)
    expect(row.fire?.note?.text).not.toContain('passed')
    if (!row.fork) throw Error('missing lost fork')
    const held = await other.resolve(row.fork)
    opened.push(held)
    if (write) expect(await held.files.readText('out')).toBe('staged\n')
    else expect(await held.files.fs.exists('out')).toBe(false)
  },
)

it('runs frequent checks read-only, exposes cron variables and advances last only on success', async () => {
  const { ws } = await setup('echo "$CRON_ID $CRON_DUE $CRON_LAST $CRON_MISSED $CRON_FIRE"')
  expect((await runFire(ws, 'build', { now: due, missed: 2 })).outputTail).toBe(
    `build 2026-01-01T00:00:00Z  2 home/${id}`,
  )
  await ws.files.write(path, line('echo denied > new.txt', '', '* * * * *'))
  expect((await runFire(ws, 'build', { now: due + 60 })).state).toBe('failed')
  expect(await ws.files.fs.exists('new.txt')).toBe(false)
  await ws.files.write(path, line('echo "$CRON_LAST"', '', '* * * * *'))
  expect((await runFire(ws, 'build', { now: due + 120 })).outputTail).toBe('2026-01-01T00:00:00Z')
})

it('rejects the whole change if another schedule is edited', async () => {
  const { ws } = await setup('echo no > out && rm cron/other.cron && ws-wake passed')
  await ws.files.write('cron/other.cron', line('true'))
  const result = await runFire(ws, 'build', { now: due })
  expect(result.error).toContain('cron/other.cron')
  expect(await ws.files.fs.exists('out')).toBe(false)
  expect(await ws.files.fs.exists('cron/other.cron')).toBe(true)
})

it('discards a killed or paused fire including its buffered alert', async () => {
  const { ws, other } = await setup('ws-wake passed && stop && echo no > out', {
    commands: {
      stop: async () => {
        await other.calls('home').kill(id)
      },
      pause: async () => {
        await ws.files.write(path, line('true', 'paused=true'))
      },
    },
  })
  const alert = vi.fn(async () => true)
  expect((await runFire(ws, 'build', { now: due, alert })).state).toBe('killed')
  await ws.files.write(path, line('ws-wake passed && pause && echo no > out'))
  expect((await runFire(ws, 'build', { now: due + 3600, alert })).state).toBe('killed')
  expect(alert).not.toHaveBeenCalled()
  expect(await ws.files.fs.exists('out')).toBe(false)
})

it('keeps temporary files private on both frozen and writable scratch', async () => {
  const { ws } = await setup('echo report > "$TMPDIR/file" && cat "$TMPDIR/file" > saved')
  expect((await runFire(ws, 'build', { now: due })).state).toBe('ok')
  expect(await ws.files.readText('saved')).toBe('report\n')
  await ws.files.write(
    path,
    line(
      'echo $CRON_ID > "$TMPDIR/file" && cat "$TMPDIR/file"; echo denied > bad',
      '',
      '* * * * *',
    ),
  )
  expect(await runFire(ws, 'build', { now: due + 60 })).toMatchObject({
    state: 'failed',
    outputTail: expect.stringContaining('build\n'),
  })
  expect(await ws.files.fs.exists('/tmp/file')).toBe(false)
  expect(await ws.files.fs.exists('bad')).toBe(false)
})

it('records first-seen misses silently even with the default notify=fail', async () => {
  const { ws, store } = await setup('echo never')
  const alert = vi.fn(async () => true)
  await ws.files.write('cron/late.cron', line('echo never', 'late=1m', '@at 2026-01-01T00:00:00Z'))
  expect(await runFire(ws, 'late', { due, now: due + 61, alert })).toMatchObject({
    state: 'missed',
    wake: false,
  })
  expect(await runFire(ws, 'build', { due, now: due + 3599, alert })).toMatchObject({
    state: 'missed',
    wake: false,
  })
  expect(await recoverFires(store, 'home', { now: due + 3600, alert })).toBe(false)
  expect(alert).not.toHaveBeenCalled()
})

it('lets a paused one-shot resume within its late window and reports an expired one once', async () => {
  const { ws, store } = await setup('true')
  const at = '@at 2026-01-01T00:00:00Z'
  for (const name of ['build', 'late']) {
    await ws.files.write(`cron/${name}.cron`, line('echo resumed', 'paused=true late=1m', at))
    expect((await runFire(ws, name, { now: due + 1 })).state).toBe('skipped')
  }
  expect((await store.calls('home').get(id)).state).toBe('waiting')
  await ws.files.write(path, line('echo resumed', 'late=1m', at))
  expect(await runFire(ws, 'build', { now: due + 59 })).toMatchObject({
    state: 'ok',
    outputTail: 'resumed',
  })
  const alert = vi.fn(async () => true)
  expect(await recoverFires(store, 'home', { now: due + 61, alert })).toBe(true)
  expect(await recoverFires(store, 'home', { now: due + 62, alert })).toBe(false)
  expect(alert).toHaveBeenCalledTimes(1)
})

it('drops the scratch change and success note on timeout', async () => {
  const { ws, store } = await setup('true', {
    commands: {
      wait: async ({ signal }) => {
        await new Promise<void>((resolve) =>
          signal.addEventListener('abort', () => resolve(), { once: true }),
        )
      },
    },
  })
  await ws.files.write(path, line('echo staged > out && ws-wake passed && wait', 'timeout=1s'))
  const alert = vi.fn(async (_: FireAlert) => true)
  expect(await runFire(ws, 'build', { now: due, alert })).toMatchObject({
    state: 'failed',
    error: 'fire timed out',
  })
  expect(alert.mock.calls[0]?.[0].text).not.toContain('passed')
  expect(await ws.files.fs.exists('out')).toBe(false)
  expect(await store.sessions()).toEqual(['home'])
})

it('does not land an old line over a pause between recheck and the guarded land', async () => {
  const { ws } = await setup('echo staged > out && ws-wake passed')
  const land = ws._landClaimed.bind(ws)
  vi.spyOn(ws, '_landClaimed').mockImplementationOnce(async (...args) => {
    await ws.files.write(path, line('true', 'paused=true'))
    return land(...args)
  })
  expect((await runFire(ws, 'build', { now: due })).state).toBe('killed')
  expect(await ws.files.fs.exists('out')).toBe(false)
})

it('holds only the latest conflicting change and withholds both success alerts', async () => {
  let count = 0
  const { ws, store } = await setup('move && echo scratch > out && ws-wake passed', {
    commands: {
      move: async () => {
        await ws.files.write('out', `edit ${++count}`)
      },
    },
  })
  const alert = vi.fn(async (_: FireAlert) => true)
  for (const now of [due, due + 3600]) {
    expect((await runFire(ws, 'build', { now, alert })).state).toBe('failed')
  }
  const rows = await store.calls('home').calls()
  expect(rows.map((r) => r.state)).toEqual(['held', 'held'])
  expect(rows[0]?.fork).toBeNull()
  expect(await store.sessions()).toEqual(['home', rows[1]?.fork])
  expect(await ws.files.readText('out')).toBe('edit 2')
  expect(alert.mock.calls.map(([note]) => note.label)).toEqual(['ws-cron', 'ws-cron'])
})

it.each(['fail', 'none'])(
  'preserves a landed explicit note on nonzero exit with notify=%s',
  async (notify) => {
    const { ws } = await setup('true')
    await ws.files.write(
      path,
      line("rm cron/build.cron && ws-wake 'check the log' && false", `notify=${notify}`),
    )
    const alert = vi.fn(async (_: FireAlert) => true)
    const result = await runFire(ws, 'build', { now: due, alert })
    expect(result).toMatchObject({ state: 'failed', exit: 1, wake: true })
    expect(result.commit).toBeTruthy()
    expect(await ws.files.fs.exists(path)).toBe(false)
    expect(alert).toHaveBeenCalledTimes(1)
    const note = alert.mock.calls[0]?.[0]
    expect(note).toMatchObject({ label: 'ws-wake', final: true })
    if (notify === 'none') expect(note?.text).toBe('check the log')
    else expect(note?.text).toContain('check the log\n\nSchedule build failed.')
  },
)

it('retains only the newest unlanded fork across repeated owner losses', async () => {
  const { ws, store } = await setup('echo staged > out && ws-wake passed')
  vi.spyOn(ws, '_landClaimed').mockRejectedValue(Error('crash'))
  const alert = vi.fn(async (_: FireAlert) => true)
  for (const now of [due, due + 3600]) {
    await expect(runFire(ws, 'build', { now, alert })).rejects.toThrow('crash')
    await lapse(store, fireId('build', now))
    await recoverFires(store, 'home', { now, alert })
  }
  const rows = await store.calls('home').calls()
  expect(rows.map((r) => r.state)).toEqual(['lost', 'lost'])
  expect(rows[0]?.fork).toBeNull()
  expect(await store.sessions()).toEqual(['home', rows[1]?.fork])
  expect(alert.mock.calls.map(([note]) => note.label)).toEqual(['ws-cron', 'ws-cron'])
})

it('checks holds again with a visible claim before executing a command', async () => {
  const external = vi.fn(async () => {})
  const { ws, other } = await setup('external', { commands: { external } })
  const table = other.calls('home')
  const hold = async () =>
    (await table.calls()).some((row) => row.state === 'running') ? 'paused by host' : null
  try {
    for (const manual of [true, false]) {
      expect(await runFire(ws, 'build', { now: due, manual, hold })).toMatchObject({
        state: 'skipped',
        error: 'paused by host',
      })
      expect((await table.get(fireId('build', due, manual))).state).toBe('skipped')
    }
    await ws.files.write('cron/once.cron', line('external', 'late=1m', '@at 2026-01-01T00:00Z'))
    expect((await runFire(ws, 'once', { now: due, hold })).state).toBe('skipped')
    expect((await table.get(fireId('once', due))).state).toBe('waiting')
    expect(external).not.toHaveBeenCalled()
    expect((await runFire(ws, 'once', { now: due + 59, hold: () => null })).state).toBe('ok')
    expect(external).toHaveBeenCalledTimes(1)
  } finally {
    table.close()
  }
})

it('leaves an unstarted occurrence retryable on a transient policy error after claim', async () => {
  const { ws } = await setup('echo retry')
  const hold = vi
    .fn(async () => null)
    .mockResolvedValueOnce(null)
    .mockRejectedValueOnce(new Error('policy unavailable'))
  await expect(runFire(ws, 'build', { now: due, hold })).rejects.toThrow('policy unavailable')
  expect((await runFire(ws, 'build', { now: due })).outputTail).toBe('retry')
})
