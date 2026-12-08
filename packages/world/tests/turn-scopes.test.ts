/**
 * A turn's calls are recorded under its scope, and a stopped turn stops
 * them: the workspace, its attached call table and the turn together.
 */

import { describe, expect, it } from 'vitest'
import {
  CallTable,
  Inbox,
  type LiveCall,
  ScopeClosedError,
  Store,
  type Workspace,
} from '../src/index'
import { newKV } from './backends'

async function open(): Promise<{ ws: Workspace; table: CallTable }> {
  const ws = await (await Store.open(await newKV())).open('s')
  const table = new CallTable({ inbox: new Inbox() })
  ws.attachCalls(table)
  return { ws, table }
}

/** A call started now, as a loop records one: in the turn it belongs to. */
function start(ws: Workspace, table: CallTable, command: string): Promise<LiveCall> {
  const turn = ws.turnForCall()
  return table.start('terminal', command, {
    scope: turn?.scope ?? null,
    run: turn?.runId ?? null,
  })
}

describe('what a call records', () => {
  it('carries its turn’s scope and run, and none outside a turn', async () => {
    const { ws, table } = await open()
    const turn = await ws.turn('r1')
    await (await start(ws, table, 'echo hi')).finish('done')
    await turn.end('completed')
    const [call] = await table.calls()
    expect([call?.scope, call?.run]).toEqual([turn.scope, 'r1'])
    // outside any turn: no scope, and no turn's stop reaches it
    await (await start(ws, table, 'echo outside')).finish('done')
    expect((await table.calls()).at(-1)?.scope).toBeNull()
    await ws.close()
  })

  it('gives every turn attempt a scope of its own', async () => {
    const { ws } = await open()
    const one = await ws.turn('r1', { harness: 'h' })
    await one.end('interrupted', { body: { said: 'hi' } })
    const two = await ws.turn('r1', { resume: true, harness: 'h' })
    await two.end('completed')
    expect(one.scope).toMatch(/^turn-[0-9a-f]{12}$/)
    expect(one.scope).not.toBe(two.scope)
    await ws.close()
  })

  it('names a run named late on its calls', async () => {
    const { ws, table } = await open()
    const turn = await ws.turn()
    const live = await start(ws, table, 'echo hi')
    expect((await table.get(live.id)).run).toBeNull()
    turn.bind('r9')
    expect((await table.get(live.id)).run).toBe('r9')
    await live.finish('done')
    await turn.end('completed')
    await ws.close()
  })
})

describe('a stopped turn', () => {
  it.each(['cancelled', 'interrupted'] as const)(
    'stops its running call when it ends %s',
    async (status) => {
      const { ws, table } = await open()
      const turn = await ws.turn('r1')
      const live = await start(ws, table, 'sleep 9')
      await turn.end(status)
      expect(live.killed).toBe(true)
      expect(live.signal.aborted).toBe(true)
      await live.finish('killed')
      expect((await table.get(live.id)).state).toBe('killed')
      await ws.close()
    },
  )

  it('runs nothing a tool call still on its way asks for', async () => {
    const { ws, table } = await open()
    const turn = await ws.turn('r1')
    await turn.end('cancelled')
    expect(ws.turnForCall()).toBe(turn)
    await expect(start(ws, table, 'echo late')).rejects.toThrow(ScopeClosedError)
    expect(await table.calls()).toEqual([])
    // the next turn has a scope of its own
    const next = await ws.turn('r2')
    expect(ws.turnForCall()).toBe(next)
    await (await start(ws, table, 'echo hi')).finish('done')
    await next.end('completed')
    await ws.close()
  })

  it('leaves later calls unscoped after a completed turn', async () => {
    const { ws, table } = await open()
    await (await ws.turn('r1')).end('completed')
    expect(ws.turnForCall()).toBeNull()
    const live = await start(ws, table, 'echo hi')
    expect((await table.get(live.id)).scope).toBeNull()
    await live.finish('done')
    await ws.close()
  })

  it('leaves an earlier turn’s call running', async () => {
    const { ws, table } = await open()
    const first = await ws.turn('r1')
    const earlier = await start(ws, table, 'sleep 9')
    await first.end('completed')
    const second = await ws.turn('r2')
    const mine = await start(ws, table, 'sleep 9')
    await second.end('cancelled')
    expect([earlier.killed, mine.killed]).toEqual([false, true])
    await earlier.finish('done')
    await mine.finish('killed')
    await ws.close()
  })

  it('ends as ever with no call table attached', async () => {
    const { ws } = await open()
    ws.attachCalls(null)
    expect(ws.calls).toBeNull()
    const turn = await ws.turn('r1')
    turn.bind('r1')
    expect(await turn.end('cancelled')).toBeNull()
    await ws.close()
  })
})
