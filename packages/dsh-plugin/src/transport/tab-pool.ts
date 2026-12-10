import type { SiteId, TabInfo, TabStatus } from '@dsh-web-agent/protocol'

export interface TabLease {
  readonly tab: TabInfo
  /** Owning extension client id; pass to gateway.request for exact routing. */
  readonly clientId: string
  /** Unique per-lease token; stale timers/releases never free a newer lease. */
  readonly leaseId: number
  release(): void
}

export interface TabPoolOptions {
  /** Maximum number of concurrently leased tabs per site (default 1). */
  readonly maxConcurrentPerSite?: number
  /** Maximum lifetime of a single lease before it is force-released (default 240s). */
  readonly leaseTimeoutMs?: number
}

interface StoredTab extends TabInfo {
  readonly clientId: string
}

interface Waiter {
  readonly siteId: SiteId
  readonly resolve: (lease: TabLease) => void
  readonly reject: (err: Error) => void
  readonly cleanup: () => void
}

function keyOf(clientId: string, tabId: number): string {
  return `${clientId}:${tabId}`
}

function toTabInfo(stored: StoredTab): TabInfo {
  return { ...stored }
}

/**
 * Tracks connected AI tabs across all sites and enforces exclusive per-tab
 * ownership so concurrent DSH turns never collide on the same page.
 *
 * Tabs are keyed by (clientId, tabId) because a numeric tabId is only unique
 * within one browser instance; several extensions/clients can be connected at
 * once. A client that disconnects is removed wholesale via
 * {@link unregisterClient}, releasing its locks and waking waiters.
 */
export class TabPool {
  private readonly tabs = new Map<string, StoredTab>()
  /** key -> lease token of the current holder. */
  private readonly lockedTabs = new Map<string, number>()
  private readonly waiters: Waiter[] = []
  private readonly lockedSite = new Map<string, SiteId>()
  private readonly maxPerSite: number
  private readonly leaseTimeoutMs: number
  private leaseSeq = 0

  constructor(options: TabPoolOptions = {}) {
    this.maxPerSite = Math.max(1, options.maxConcurrentPerSite ?? 1)
    this.leaseTimeoutMs = Math.max(1, options.leaseTimeoutMs ?? 240_000)
  }

  register(clientId: string, tab: Omit<TabInfo, 'updatedAt'>): TabInfo {
    const entry: StoredTab = { ...tab, clientId, updatedAt: Date.now() }
    this.tabs.set(keyOf(clientId, tab.tabId), entry)
    this.dispatchWaiters()
    return toTabInfo(entry)
  }

  unregister(clientId: string, tabId: number): void {
    const key = keyOf(clientId, tabId)
    this.lockedTabs.delete(key)
    // Releasing a still-locked tab must also free its per-site slot so the
    // concurrency counter does not leak.
    this.lockedSite.delete(key)
    this.tabs.delete(key)
    this.dispatchWaiters()
  }

  /** Remove every tab owned by a disconnected client, releasing locks and waking waiters. */
  unregisterClient(clientId: string): void {
    const prefix = `${clientId}:`
    let removed = false
    for (const key of [...this.tabs.keys()]) {
      if (!key.startsWith(prefix)) continue
      this.tabs.delete(key)
      this.lockedTabs.delete(key)
      this.lockedSite.delete(key)
      removed = true
    }
    if (removed) this.dispatchWaiters()
  }

  updateStatus(clientId: string, tabId: number, status: TabStatus): TabInfo | undefined {
    const key = keyOf(clientId, tabId)
    const existing = this.tabs.get(key)
    if (!existing) return undefined
    const updated: StoredTab = { ...existing, status, updatedAt: Date.now() }
    this.tabs.set(key, updated)
    if (status === 'idle') this.dispatchWaiters()
    return toTabInfo(updated)
  }

  list(siteId?: SiteId): readonly TabInfo[] {
    const all = Array.from(this.tabs.values())
    const filtered = siteId ? all.filter((t) => t.siteId === siteId) : all
    return filtered.map(toTabInfo)
  }

  get(clientId: string, tabId: number): TabInfo | undefined {
    const stored = this.tabs.get(keyOf(clientId, tabId))
    return stored ? toTabInfo(stored) : undefined
  }

  isLocked(clientId: string, tabId: number): boolean {
    return this.lockedTabs.has(keyOf(clientId, tabId))
  }

  /**
   * Acquire an idle, unlocked tab for `siteId`. Respects the per-site
   * concurrency cap and waits until one becomes available or `signal` aborts.
   */
  acquire(siteId: SiteId, signal: AbortSignal): Promise<TabLease> {
    if (signal.aborted) {
      return Promise.reject(new Error('Tab acquisition aborted before start'))
    }

    const immediate = this.tryAcquireNow(siteId)
    if (immediate) return Promise.resolve(immediate)

    return new Promise<TabLease>((resolve, reject) => {
      const onAbort = () => {
        const idx = this.waiters.indexOf(waiter)
        if (idx >= 0) this.waiters.splice(idx, 1)
        reject(new Error(`Tab acquisition for site "${siteId}" aborted`))
      }

      const waiter: Waiter = {
        siteId,
        resolve,
        reject,
        cleanup: () => signal.removeEventListener('abort', onAbort),
      }

      signal.addEventListener('abort', onAbort, { once: true })
      this.waiters.push(waiter)
    })
  }

  clear(): void {
    this.tabs.clear()
    this.lockedTabs.clear()
    this.lockedSite.clear()
    while (this.waiters.length > 0) {
      const waiter = this.waiters.shift()!
      waiter.cleanup()
      waiter.reject(new Error('TabPool disposed'))
    }
  }

  private activeCount(siteId: SiteId): number {
    let count = 0
    for (const site of this.lockedSite.values()) {
      if (site === siteId) count += 1
    }
    return count
  }

  private tryAcquireNow(siteId: SiteId): TabLease | undefined {
    if (this.activeCount(siteId) >= this.maxPerSite) return undefined
    for (const [key, tab] of this.tabs) {
      if (tab.siteId !== siteId) continue
      if (tab.status !== 'idle') continue
      if (this.lockedTabs.has(key)) continue
      return this.createLease(key, tab)
    }
    return undefined
  }

  private createLease(key: string, tab: StoredTab): TabLease {
    const leaseId = ++this.leaseSeq
    this.lockedTabs.set(key, leaseId)
    this.lockedSite.set(key, tab.siteId)

    let released = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const releaseInternal = () => {
      if (released) return
      released = true
      if (timer) clearTimeout(timer)
      // Token guard: unregister/clear may have deleted this lease and a
      // newer lease may now hold the same key. A stale timer or a late
      // release() from the previous holder must never free the new lease.
      if (this.lockedTabs.get(key) !== leaseId) return
      this.lockedTabs.delete(key)
      this.lockedSite.delete(key)
      this.dispatchWaiters()
    }

    // Force-release a lease that outlives its allowed lifetime so a hung page
    // cannot hold the slot (and its waiters) forever.
    timer = setTimeout(() => releaseInternal(), this.leaseTimeoutMs)
    if (typeof timer.unref === 'function') timer.unref()

    return {
      tab: toTabInfo(tab),
      clientId: tab.clientId,
      leaseId,
      release: releaseInternal,
    }
  }

  private dispatchWaiters(): void {
    for (let i = 0; i < this.waiters.length; ) {
      const waiter = this.waiters[i]
      const lease = this.tryAcquireNow(waiter.siteId)
      if (lease) {
        this.waiters.splice(i, 1)
        waiter.cleanup()
        waiter.resolve(lease)
      } else {
        i += 1
      }
    }
  }
}
