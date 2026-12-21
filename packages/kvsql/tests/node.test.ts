import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { CrashingDirectory, openDatabase } from '../src/index'
import { NodeDirectory } from '../src/node'
import { NAME, dump, integrity, open, quietSqliteWarnings, replica, repoOver } from './log-helpers'

describe('NodeDirectory', () => {
  let root: string
  let dir: NodeDirectory
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'kvsql-'))
    dir = await NodeDirectory.at(root)
  })
  afterEach(() => rm(root, { force: true, recursive: true }))

  it('writes at offsets, preserves a short read tail and releases the handle', async () => {
    const file = await dir.open(NAME)
    file.write(Uint8Array.of(9, 7, 6).subarray(1), 2)
    file.truncate(3)
    file.truncate(4)
    file.sync()
    file.close()
    file.close()
    const fresh = await NodeDirectory.at(root)
    expect(await fresh.exists(NAME)).toBe(true)
    const again = await fresh.open(NAME)
    expect(() => file.size()).toThrow(/closed/)
    expect(again.size()).toBe(4)
    const bytes = new Uint8Array(5).fill(9)
    expect(again.read(bytes, 1)).toBe(3)
    expect([...bytes]).toEqual([0, 7, 0, 9, 9])
    again.close()
    await dir.delete(NAME)
    await dir.delete(NAME)
    expect(await fresh.exists(NAME)).toBe(false)
  })

  it('keeps handles exclusive and names distinct across directory objects', async () => {
    const other = await NodeDirectory.at(root)
    const file = await dir.open('a')
    await expect(other.open('a')).rejects.toThrow(/locked/)
    await expect(other.delete('a')).rejects.toThrow(/locked/)
    const upper = await other.open('A')
    upper.write(Uint8Array.of(2), 0)
    expect(file.size()).toBe(0)
    upper.close()
    file.close()
    await other.delete('a')
    for (const name of ['', '.', '..', 'some/file', 'some\\file', 'a\0b']) {
      await expect(dir.open(name)).rejects.toThrow(/plain file name/)
      await expect(dir.delete(name)).rejects.toThrow(/plain file name/)
    }
  })

  quietSqliteWarnings()
  it('recovers the previous transaction from an on-disk hot journal', async () => {
    const crashing = new CrashingDirectory(dir)
    const file = await openDatabase(crashing, NAME)
    file.db.exec('CREATE TABLE t (v); INSERT INTO t VALUES (1)')
    // The database pages were written and the journal is still hot.
    crashing.crashAt({ op: 'sync', n: 3 })
    expect(() => file.db.exec('UPDATE t SET v = 2')).toThrow()
    expect(crashing.crashed).toEqual({ op: 'sync', n: 3 })
    file.close()
    const reopened = await openDatabase(await NodeDirectory.at(root), NAME)
    expect(reopened.db.selectValue('SELECT v FROM t')).toBe(1)
    expect(reopened.db.selectValue('PRAGMA integrity_check')).toBe('ok')
    reopened.close()
  })

  it('reopens a log, restores its checkpoint and replays on a different adapter', async () => {
    const repo = await repoOver()
    const first = await open(dir, repo)
    await first.query('CREATE TABLE events (id INTEGER PRIMARY KEY, name TEXT)')
    await first.query("INSERT INTO events VALUES (1, 'dentist')")
    const checkpoint = await first.checkpoint('before rename')
    const before = await dump(first)
    await first.query("UPDATE events SET name = 'doctor'")
    await first.close()
    const db = await open(await NodeDirectory.at(root), repo)
    expect((await db.query('SELECT name FROM events')).rows).toEqual([{ name: 'doctor' }])
    await db.restore(checkpoint.id)
    expect(await integrity(db)).toBe('ok')
    expect(await dump(db)).toEqual(before)
    await db.close()
    const other = await replica(repo)
    expect(await dump(other)).toEqual(before)
    await other.close()
  })
})
