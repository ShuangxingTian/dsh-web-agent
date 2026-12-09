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
}

interface PendingTurn {
  readonly resolve: (result: WebRunTurnResult) => void
  readonly reject: (err: Error) => void
  readonly timer: unknown
}

const KEEPALIVE_MS = 20_000

export class TurnRouter {
  private readonly pending = new Map<string, PendingTurn>()
  private readonly setIntervalFn: (fn: () => void, ms: number) => unknown
  private readonly clearIntervalFn: (handle: unknown) => void

  constructor(private readonly deps: TurnRouterDeps) {
    this.setIntervalFn = deps.setIntervalFn ?? ((fn, ms) => setInterval(fn, ms))
    this.clearIntervalFn = deps.clearIntervalFn ?? ((h) => clearInterval(h as ReturnType<typeof setInterval>))
  }

  get pendingCount(): number {
    return this.pending.size
  }

  /** Forward a run-turn request and await its content-script completion. */
  async runTurn(params: WebRunTurnParams): Promise<WebRunTurnResult> {
    const resultPromise = new Promise<WebRunTurnResult>((resolve, reject) => {
      const timer = this.setIntervalFn(() => {
        try {
          this.deps.keepalive?.()
        } catch {
          // ignore
        }
      }, KEEPALIVE_MS)
      this.pending.set(params.runId, { resolve, reject, timer })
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
    this.clearIntervalFn(pending.timer)
    pending.resolve(result)
    return true
  }

  /** Forward an abort to the owning content script. */
  async abortTurn(params: WebAbortTurnParams): Promise<unknown> {
    return this.deps.sendToTab(params.tabId, { type: MSG.WebAbortTurn, params })
  }

  private fail(runId: string, err: Error): void {
    const pending = this.pending.get(runId)
    if (!pending) return
    this.pending.delete(runId)
    this.clearIntervalFn(pending.timer)
    pending.reject(err)
  }
}
