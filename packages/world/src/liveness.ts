/**
 * Telling whether whoever holds a lease is still alive.
 *
 * A tab or worker that writes to a device's shared state (a delivery in
 * a session's inbox) does so as an **owner**, under a token of its own.
 * Others need to know when an owner is gone, so its work can be taken
 * back. Two signals, either enough:
 *
 * - **Beats.** The owner renews what it holds every {@link BEAT_EVERY}
 *   milliseconds; what nobody renewed for {@link ORPHAN_AFTER} is
 *   abandoned. This works everywhere, and also catches an owner that
 *   lives on but has stopped making progress, since renewal stops then.
 *   A hidden tab's timers can be slowed to about once a minute, which
 *   these numbers allow for.
 * - **Liveness**, where the platform can say at once. With Web Locks an
 *   owner holds a lock named by its token for as long as it lives; the
 *   browser lets go of it when the page closes or reloads or the worker
 *   ends, so an owner whose lock nobody holds is gone, without waiting
 *   out {@link ORPHAN_AFTER}. A throttled or frozen tab keeps its lock.
 *
 * Web Locks are per origin, as the store's IndexedDB is, so they cover
 * exactly the tabs and workers sharing it.
 */

/** How often, in milliseconds, an owner renews what it holds. */
export const BEAT_EVERY = 30_000

/** How long, in milliseconds, what nobody renewed stays held. */
export const ORPHAN_AFTER = 300_000

/** Whether owners are alive, as the platform tells it. */
export interface Liveness {
  /** Hold `owner` from now until {@link release} (or the end of this
   *  page or worker); resolves once it is held. */
  hold(owner: string): Promise<void>
  /** Stop holding `owner`. */
  release(owner: string): void
  /** Which of `owners` someone holds now. */
  alive(owners: Iterable<string>): Promise<ReadonlySet<string>>
}

const LOCK_PREFIX = 'agex-ts/owner/'

interface Locks {
  request(name: string, callback: () => Promise<unknown>): Promise<unknown>
  query(): Promise<{ held?: { name?: string }[] }>
}

/** Liveness by Web Locks, or null where there are none. */
export function webLocks(): Liveness | null {
  const locks = (globalThis as { navigator?: { locks?: Locks } }).navigator?.locks
  if (locks === undefined || typeof locks.request !== 'function') return null
  const releases = new Map<string, () => void>()
  return {
    hold(owner) {
      if (releases.has(owner)) return Promise.resolve()
      return new Promise<void>((held, failed) => {
        locks
          .request(
            LOCK_PREFIX + owner,
            () =>
              new Promise<void>((release) => {
                releases.set(owner, release)
                held()
              }),
          )
          .catch(failed)
      })
    },
    release(owner) {
      releases.get(owner)?.()
      releases.delete(owner)
    },
    async alive(owners) {
      const held = new Set(((await locks.query()).held ?? []).map((lock) => lock.name))
      return new Set([...owners].filter((owner) => held.has(LOCK_PREFIX + owner)))
    },
  }
}
