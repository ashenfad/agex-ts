/** Node-only local storage for the same SQLite WASM VFS as OPFS. */
import { createHash } from 'node:crypto'
import {
  constants,
  closeSync,
  fstatSync,
  fsyncSync,
  ftruncateSync,
  lstatSync,
  openSync,
  readSync,
  unlinkSync,
  writeSync,
} from 'node:fs'
import { mkdir, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type { Directory, SyncFile } from './files'

/**
 * SQLite's native OS lock gives each file one owner across workers and
 * processes. It releases on crash without a timeout or a stale PID check.
 * Never unlink the lock file: another opener must lock the same inode.
 * Only this empty sidecar goes through node:sqlite. All data (including
 * rollback journals) goes through the usual kvsql VFS.
 */
function lock(path: string): DatabaseSync {
  const sidecar = `${path}.lock`
  regular(sidecar)
  // Load the prefix-only builtin directly. Older bundlers strip "node:".
  const sqlite = process.getBuiltinModule('node:sqlite')
  if (!sqlite) throw new Error('NodeDirectory requires node:sqlite')
  const db = new sqlite.DatabaseSync(sidecar)
  try {
    db.exec('BEGIN EXCLUSIVE')
    return db
  } catch (err) {
    db.close()
    throw err
  }
}

function regular(path: string): boolean {
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (!stat) return false
  if (!stat.isFile() || stat.nlink !== 1) throw new Error('expected a private regular file')
  return true
}

function syncDirectory(root: string): void {
  // Windows does not support opening directories as file descriptors.
  if (process.platform === 'win32') return
  const fd = openSync(root, constants.O_RDONLY | constants.O_DIRECTORY)
  try {
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}

class NodeFile implements SyncFile {
  constructor(
    private fd: number,
    private readonly guard: DatabaseSync,
  ) {}

  private get handle(): number {
    if (this.fd < 0) throw new Error('file is closed')
    return this.fd
  }

  read(into: Uint8Array, at: number): number {
    const fd = this.handle
    let offset = 0
    while (offset < into.byteLength) {
      const n = readSync(fd, into, offset, into.byteLength - offset, at + offset)
      if (!n) break
      offset += n
    }
    return offset
  }

  write(from: Uint8Array, at: number): void {
    const fd = this.handle
    let offset = 0
    while (offset < from.byteLength) {
      const n = writeSync(fd, from, offset, from.byteLength - offset, at + offset)
      if (!n) throw new Error('short write')
      offset += n
    }
  }

  truncate(size: number): void {
    ftruncateSync(this.handle, size)
  }

  sync(): void {
    fsyncSync(this.handle)
  }

  size(): number {
    return fstatSync(this.handle).size
  }

  close(): void {
    if (this.fd < 0) return
    const fd = this.fd
    this.fd = -1
    try {
      closeSync(fd)
    } finally {
      this.guard.close()
    }
  }
}

/**
 * A private local directory owned by kvsql. Supply a trusted root on
 * a filesystem with SQLite locking. Never change its files externally.
 */
export class NodeDirectory implements Directory {
  private constructor(private readonly root: string) {}

  /** Creates the directory if missing. Relative paths resolve once. */
  static async at(path: string): Promise<NodeDirectory> {
    await mkdir(path, { recursive: true, mode: 0o700 })
    return new NodeDirectory(await realpath(path))
  }

  private path(name: string): string {
    if (!name || name === '.' || name === '..' || /[/\\\0]/.test(name))
      throw new Error('expected a plain file name')
    // Keep case, normalization and reserved names distinct on every OS.
    return join(this.root, createHash('sha256').update(name, 'utf16le').digest('hex'))
  }

  async exists(name: string): Promise<boolean> {
    return regular(this.path(name))
  }

  async open(name: string): Promise<SyncFile> {
    const path = this.path(name)
    const guard = lock(path)
    try {
      const exists = regular(path)
      const flags = constants.O_RDWR | (exists ? 0 : constants.O_CREAT | constants.O_EXCL)
      const fd = openSync(path, flags | constants.O_NOFOLLOW, 0o600)
      try {
        if (!exists) syncDirectory(this.root)
        return new NodeFile(fd, guard)
      } catch (err) {
        closeSync(fd)
        throw err
      }
    } catch (err) {
      guard.close()
      throw err
    }
  }

  async delete(name: string): Promise<void> {
    const path = this.path(name)
    if (!regular(path)) return
    const guard = lock(path)
    try {
      if (regular(path)) {
        unlinkSync(path)
        syncDirectory(this.root)
      }
    } finally {
      guard.close()
    }
  }
}
