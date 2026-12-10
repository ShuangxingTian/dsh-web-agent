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
  readonly sessionId?: string
  readonly resolve: (lease: TabLease) => void
  readonly reject: (err: Error) => void
  readonly cleanup: () => void
}

export interface TabAcquireOptions {
  /** Owning DSH session: prefer its bound tab, then unbound tabs; never steal another session's tab. */
  readonly sessionId?: string
  /** Reject immediately with TAB_BUSY instead of queueing indefinitely. */
  readonly failFast?: boolean
  /** Max queue wait before TAB_BUSY (ignored when failFast rejects immediately). */
  readonly queueTimeoutMs?: number
}

export interface TabAvailability {
  readonly ok: boolean
  readonly boundToOther: boolean
  readonly idleCount: number
  readonly leasedCount: number
  readonly waiters: number
  readonly totalTabs: number
}

export interface TabSnapshotEntry {
  readonly clientId: string
  readonly tabId: number
  readonly siteId: SiteId
  readonly status: TabStatus
  readonly boundSessionId: string | null
  readonly leased: boolean
}

export interface TabWaiterSummary {
  readonly count: number
  readonly bySite: Readonly<Record<string, number>>
  readonly waiters: readonly { readonly siteId: SiteId; readonly sessionId: string | null }[]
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
  /** key (${clientId}:${tabId}) -> bound DSH session id. */
  private readonly boundSessions = new Map<string, string>()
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

  /** Record the DSH session a tab is bound to (ownership isolation). */
  setTabBoundSession(clientId: string, tabId: number, sessionId: string): void {
    this.boundSessions.set(keyOf(clientId, tabId), sessionId)
  }

  getBoundSessionId(clientId: string, tabId: number): string | undefined {
    return this.boundSessions.get(keyOf(clientId, tabId))
  }

  unregister(clientId: string, tabId: number): void {
    const key = keyOf(clientId, tabId)
    this.boundSessions.delete(key)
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
      this.boundSessions.delete(key)
      this.lockedTabs.delete(key)
      this.lockedSite.delete(key)
      removed = true
    }
    for (const key of [...this.boundSessions.keys()]) {
      if (key.startsWith(prefix)) this.boundSessions.delete(key)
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
   * concurrency cap; with `options.sessionId` it prefers that session's own
   * bound tab, then any unbound tab, and fail-closed refuses tabs bound to
   * other sessions. Without failFast it queues until a tab frees, the
   * signal aborts, or queueTimeoutMs expires.
   */
  acquire(siteId: SiteId, signal: AbortSignal, options: TabAcquireOptions = {}): Promise<TabLease> {
    if (signal.aborted) {
      return Promise.reject(new Error('Tab acquisition aborted before start'))
    }
    const { sessionId, failFast = false, queueTimeoutMs } = options

    const immediate = this.tryAcquireNow(siteId, sessionId)
    if (immediate) return Promise.resolve(immediate)

    if (sessionId && this.hasIdleBoundToOthers(siteId, sessionId)) {
      return Promise.reject(this.boundToOtherError(siteId))
    }
    if (failFast) {
      return Promise.reject(this.busyError(siteId))
    }

    return new Promise<TabLease>((resolve, reject) => {
      let queueTimer: ReturnType<typeof setTimeout> | undefined
      const removeWaiter = (): void => {
        const idx = this.waiters.indexOf(waiter)
        if (idx >= 0) this.waiters.splice(idx, 1)
      }
      const onAbort = () => {
        removeWaiter()
        reject(new Error(`Tab acquisition for site "${siteId}" aborted`))
      }

      const waiter: Waiter = {
        siteId,
        sessionId,
        resolve,
        reject,
        cleanup: () => {
          signal.removeEventListener('abort', onAbort)
          if (queueTimer) clearTimeout(queueTimer)
        },
      }

      if (queueTimeoutMs !== undefined && queueTimeoutMs > 0) {
        queueTimer = setTimeout(() => {
          removeWaiter()
          waiter.cleanup()
          reject(this.busyError(siteId))
        }, queueTimeoutMs)
        if (typeof queueTimer.unref === 'function') queueTimer.unref()
      }

      signal.addEventListener('abort', onAbort, { once: true })
      this.waiters.push(waiter)
    })
  }

  private boundToOtherError(siteId: SiteId): Error {
    return new Error(
      `TAB_BOUND_TO_OTHER_SESSION: all idle "${siteId}" tabs are bound to other sessions; call web_ai_launch(newTab: true) to open a dedicated tab`,
    )
  }

  private busyError(siteId: SiteId): Error {
    const availability = this.inspectAvailability(siteId)
    return new Error(
      `TAB_BUSY: no idle "${siteId}" tab available (leased=${availability.leasedCount}, idle=${availability.idleCount}, waiters=${availability.waiters})`,
    )
  }

  /** Idle, unlocked tabs for a site, in registration order. */
  private idleCandidates(siteId: SiteId): [string, StoredTab][] {
    const candidates: [string, StoredTab][] = []
    for (const [key, tab] of this.tabs) {
      if (tab.siteId !== siteId) continue
      if (tab.status !== 'idle') continue
      if (this.lockedTabs.has(key)) continue
      candidates.push([key, tab])
    }
    return candidates
  }

  private hasIdleBoundToOthers(siteId: SiteId, sessionId: string): boolean {
    const idle = this.idleCandidates(siteId)
    if (idle.length === 0) return false
    return idle.every(([key]) => {
      const bound = this.boundSessions.get(key)
      return bound !== undefined && bound !== sessionId
    })
  }

  /** Non-mutating availability probe used for fail-fast prechecks. */
  inspectAvailability(siteId: SiteId, sessionId?: string): TabAvailability {
    const idle = this.idleCandidates(siteId)
    const hasTierCandidate = idle.some(([key]) => {
      if (!sessionId) return true
      const bound = this.boundSessions.get(key)
      return bound === sessionId || bound === undefined
    })
    const leasedCount = [...this.lockedSite.values()].filter((s) => s === siteId).length
    let totalTabs = 0
    for (const tab of this.tabs.values()) if (tab.siteId === siteId) totalTabs += 1
    return {
      ok: hasTierCandidate && this.activeCount(siteId) < this.maxPerSite,
      boundToOther: sessionId !== undefined && idle.length > 0 && this.hasIdleBoundToOthers(siteId, sessionId),
      idleCount: idle.length,
      leasedCount,
      waiters: this.waiters.filter((w) => w.siteId === siteId).length,
      totalTabs,
    }
  }

  /** Per-tab ownership + lease snapshot for status surfaces. */
  getSnapshot(): readonly TabSnapshotEntry[] {
    const entries: TabSnapshotEntry[] = []
    for (const [key, tab] of this.tabs) {
      entries.push({
        clientId: tab.clientId,
        tabId: tab.tabId,
        siteId: tab.siteId,
        status: tab.status,
        boundSessionId: this.boundSessions.get(key) ?? null,
        leased: this.lockedTabs.has(key),
      })
    }
    return entries
  }

  /** Current waiter queue summary for status surfaces. */
  getWaiterSummary(): TabWaiterSummary {
    const bySite: Record<string, number> = {}
    for (const w of this.waiters) bySite[w.siteId] = (bySite[w.siteId] ?? 0) + 1
    return {
      count: this.waiters.length,
      bySite,
      waiters: this.waiters.map((w) => ({ siteId: w.siteId, sessionId: w.sessionId ?? null })),
    }
  }

  clear(): void {
    this.tabs.clear()
    this.boundSessions.clear()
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

  private tryAcquireNow(siteId: SiteId, sessionId?: string): TabLease | undefined {
    if (this.activeCount(siteId) >= this.maxPerSite) return undefined
    let unboundFallback: [string, StoredTab] | undefined
    for (const [key, tab] of this.idleCandidates(siteId)) {
      if (!sessionId) return this.createLease(key, tab)
      const bound = this.boundSessions.get(key)
      if (bound === sessionId) return this.createLease(key, tab)
      if (bound === undefined && !unboundFallback) unboundFallback = [key, tab]
    }
    return unboundFallback ? this.createLease(unboundFallback[0], unboundFallback[1]) : undefined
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
      const lease = this.tryAcquireNow(waiter.siteId, waiter.sessionId)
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
