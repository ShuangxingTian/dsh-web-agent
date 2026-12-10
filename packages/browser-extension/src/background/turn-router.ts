/**
 * Direction-B turn correlation for the background worker. Forwards
 * web.run_turn to a content script and resolves the gateway request only
 * when the content script posts web.turn_done back — holding a Promise
 * (instead of an async chrome message channel) keeps long generations
 * alive across MV3 service-worker recycling, with a keepalive poke while
 * any turn is pending. sendToTab and timers are injected for unit tests.
 */

import type { WebAbortTurnParams, WebRunTurnParams, WebRunTurnResult } from '@dsh-web-agent/protocol'
import { MSG, type BgToContentMessage } from '../shared/messages.js'

export type SendToTabFn = (tabId: number, message: BgToContentMessage) => Promise<unknown>

export interface TurnRouterDeps {
  readonly sendToTab: SendToTabFn
  /** Poked every 20s while a turn is pending (keeps the SW alive). */
  readonly keepalive?: () => void
  readonly setIntervalFn?: (fn: () => void, ms: number) => unknown
  readonly clearIntervalFn?: (handle: unknown) => void
  readonly setTimeoutFn?: (fn: () => void, ms: number) => unknown
  readonly clearTimeoutFn?: (handle: unknown) => void
  /** Grace added on top of params.timeoutMs for the hard deadline (default 15s). */
  readonly deadlineGraceMs?: number
}

interface PendingTurn {
  readonly tabId: number
  readonly resolve: (result: WebRunTurnResult) => void
  readonly reject: (err: Error) => void
  readonly timer: unknown
  readonly deadlineTimer: unknown
}

const KEEPALIVE_MS = 20_000
const DEFAULT_TURN_TIMEOUT_MS = 180_000
const DEFAULT_DEADLINE_GRACE_MS = 15_000

export class TurnRouter {
  private readonly pending = new Map<string, PendingTurn>()
  private readonly setIntervalFn: (fn: () => void, ms: number) => unknown
  private readonly clearIntervalFn: (handle: unknown) => void
  private readonly setTimeoutFn: (fn: () => void, ms: number) => unknown
  private readonly clearTimeoutFn: (handle: unknown) => void
  private readonly deadlineGraceMs: number

  constructor(private readonly deps: TurnRouterDeps) {
    this.setIntervalFn = deps.setIntervalFn ?? ((fn, ms) => setInterval(fn, ms))
    this.clearIntervalFn = deps.clearIntervalFn ?? ((h) => clearInterval(h as ReturnType<typeof setInterval>))
    this.setTimeoutFn = deps.setTimeoutFn ?? ((fn, ms) => setTimeout(fn, ms))
    this.clearTimeoutFn = deps.clearTimeoutFn ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>))
    this.deadlineGraceMs = deps.deadlineGraceMs ?? DEFAULT_DEADLINE_GRACE_MS
  }

  private clearPendingTimers(entry: PendingTurn): void {
    this.clearIntervalFn(entry.timer)
    this.clearTimeoutFn(entry.deadlineTimer)
  }

  get pendingCount(): number {
    return this.pending.size
  }

  /** Forward a run-turn request and await its content-script completion. */
  async runTurn(params: WebRunTurnParams): Promise<WebRunTurnResult> {
    // A stale entry under the same runId is superseded, never silently leaked.
    if (this.pending.has(params.runId)) {
      this.fail(params.runId, new Error('Duplicate web turn runId superseded: ' + params.runId))
    }
    const resultPromise = new Promise<WebRunTurnResult>((resolve, reject) => {
      const timer = this.setIntervalFn(() => {
        try {
          this.deps.keepalive?.()
        } catch {
          // ignore
        }
      }, KEEPALIVE_MS)
      const deadlineMs = (params.timeoutMs ?? DEFAULT_TURN_TIMEOUT_MS) + this.deadlineGraceMs
      const deadlineTimer = this.setTimeoutFn(() => {
        this.fail(params.runId, new Error(`Web turn timed out after ${deadlineMs}ms without completion`))
      }, deadlineMs)
      const maybeUnref = deadlineTimer as { unref?: () => void } | null
      if (maybeUnref && typeof maybeUnref.unref === 'function') maybeUnref.unref()
      this.pending.set(params.runId, { tabId: params.tabId, resolve, reject, timer, deadlineTimer })
    })
    try {
      await this.deps.sendToTab(params.tabId, { type: MSG.WebRunTurn, params })
    } catch (err) {
      this.fail(params.runId, err instanceof Error ? err : new Error(String(err)))
    }
    return resultPromise
  }

  /** Resolve a pending turn from its content-script completion message. */
  complete(runId: string, result: WebRunTurnResult): boolean {
    const pending = this.pending.get(runId)
    if (!pending) return false
    this.pending.delete(runId)
    this.clearPendingTimers(pending)
    pending.resolve(result)
    return true
  }

  /**
   * Forward an abort to the owning content script, then settle the pending
   * turn as aborted so its gateway caller never hangs on a dead tab.
   */
  async abortTurn(params: WebAbortTurnParams): Promise<unknown> {
    let sendResult: unknown
    try {
      sendResult = await this.deps.sendToTab(params.tabId, { type: MSG.WebAbortTurn, params })
    } catch (err) {
      sendResult = { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
    if (this.pending.has(params.runId)) {
      this.complete(params.runId, {
        runId: params.runId,
        tabId: params.tabId,
        messageId: '',
        text: '',
        stopReason: 'aborted',
      })
    }
    return sendResult
  }

  /** Fail every pending turn owned by a removed tab (tab closed/navigated away). */
  handleTabRemoved(tabId: number): void {
    for (const [runId, entry] of [...this.pending]) {
      if (entry.tabId === tabId) {
        this.fail(runId, new Error('Tab closed during web turn'))
      }
    }
  }

  private fail(runId: string, err: Error): void {
    const pending = this.pending.get(runId)
    if (!pending) return
    this.pending.delete(runId)
    this.clearPendingTimers(pending)
    pending.reject(err)
  }
}
