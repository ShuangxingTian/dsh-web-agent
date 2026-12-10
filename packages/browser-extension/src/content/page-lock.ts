/**
 * Page execution lock: a tiny explicit 3-state machine arbitrating the one
 * shared prompt input between Direction-A tool batches and Direction-B web
 * turns. Pure logic, zero DOM/chrome dependencies (leaf module).
 *
 * acquire() returns a monotonically increasing generation token on success
 * and null when already held; release(generation) only releases when the
 * generation still matches, so a stale owner can never free a newer lock.
 */

export type PageLockOwner = 'tool-batch' | 'web-turn'

export type PageLockState = 'idle' | PageLockOwner

/**
 * Status to report on (re-)registration: locked page is genuinely busy;
 * otherwise idle when logged in, logged_out when not. Pure helper so the
 * content entry stays wiring-only and this stays unit-testable.
 */
export function pageRegisterStatus(locked: boolean, loggedIn: boolean): 'busy' | 'idle' | 'logged_out' {
  if (locked) return 'busy'
  return loggedIn ? 'idle' : 'logged_out'
}

export class PageLock {
  private currentOwner: PageLockOwner | null = null
  private activeGeneration: number | null = null
  private generationCounter = 0

  /** Current state: 'idle' or the owning subsystem. */
  state(): PageLockState {
    return this.currentOwner ?? 'idle'
  }

  /** Current owner, or null when free. */
  owner(): PageLockOwner | null {
    return this.currentOwner
  }

  /** True while either subsystem holds the page. */
  isLocked(): boolean {
    return this.currentOwner !== null
  }

  /** Generation token of the current holder (null when free). */
  generation(): number | null {
    return this.activeGeneration
  }

  /**
   * Try to take the lock for `owner`. Returns the new monotonically
   * increasing generation token, or null when the page is already held.
   */
  acquire(owner: PageLockOwner): number | null {
    if (this.currentOwner !== null) return null
    this.currentOwner = owner
    this.activeGeneration = ++this.generationCounter
    return this.activeGeneration
  }

  /**
   * Release only when `generation` is the current holder's token. Returns
   * whether the lock was actually freed (false for stale/foreign tokens).
   */
  release(generation: number | null): boolean {
    if (generation === null || this.activeGeneration !== generation) return false
    this.currentOwner = null
    this.activeGeneration = null
    return true
  }
}
