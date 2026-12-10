/**
 * Direction-B turn executor for the content script: drives one webpage-AI
 * generation (fill -> submit -> poll until stable) on behalf of the DSH
 * main model. Fully dependency-injected (adapter / status / sleep / clock)
 * so the loop is unit-testable under plain Node with a scripted adapter.
 */

import type { TabStatus, WebRunTurnParams, WebRunTurnResult } from '@dsh-web-agent/protocol'
import type { LatestResponseSnapshot } from '../adapters/types.js'
import { PageLock } from './page-lock.js'

export type TurnExecutorStatusLevel = 'paused' | 'idle' | 'busy' | 'warn' | 'error'

/** Structural subset of SiteAdapter the executor needs (DOM-free fakeable). */
export interface TurnExecutorAdapter {
  fillPrompt(text: string): Promise<void>
  submit(): Promise<void>
  stop(): Promise<void>
  startNewChat(): Promise<void>
  readLatestResponse(): LatestResponseSnapshot | null
  isLoggedIn(): boolean
  readonly capabilities: { readonly newChat: boolean }
}

export interface TurnExecutorDeps {
  readonly adapter: TurnExecutorAdapter
  readonly reportState: (status: TabStatus, reason?: string) => void
  readonly setStatus: (text: string, level?: TurnExecutorStatusLevel, recordLog?: boolean) => void
  readonly sleep?: (ms: number) => Promise<void>
  readonly now?: () => number
  /** Shared page lock (injected by the content entry); defaults to a private one. */
  readonly pageLock?: PageLock
  /** Called with the captured reply snapshot before the web-turn lock releases. */
  readonly onTurnComplete?: (snapshot: { readonly messageId: string; readonly text: string }) => void
}

const STABLE_WINDOW_MS = 800
const POLL_INTERVAL_MS = 250
const DEFAULT_TIMEOUT_MS = 180_000

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export class TurnExecutor {
  private activeRunId: string | null = null
  private activeAborted = false
  private lastResponse: { messageId: string; text: string } | null = null
  private readonly sleep: (ms: number) => Promise<void>
  private readonly now: () => number
  private readonly pageLock: PageLock

  constructor(private readonly deps: TurnExecutorDeps) {
    this.sleep = deps.sleep ?? defaultSleep
    this.now = deps.now ?? Date.now
    this.pageLock = deps.pageLock ?? new PageLock()
  }

  /** True while a Direction-B turn is executing. */
  isRunning(): boolean {
    return this.activeRunId !== null
  }

  /** Abort the active turn if it belongs to runId (also stops generation). */
  abortRun(runId: string): void {
    if (this.activeRunId === runId) {
      this.activeAborted = true
      void this.deps.adapter.stop().catch(() => undefined)
    }
  }

  /** Drive one webpage generation to completion, abort, or timeout. */
  async runTurn(params: WebRunTurnParams): Promise<WebRunTurnResult> {
    const adapter = this.deps.adapter
    // Mutual exclusion first: never touch active state while the page lock
    // is held (e.g. by a Direction-A tool batch) — fail as busy instead.
    const generation = this.pageLock.acquire('web-turn')
    if (generation === null) {
      return {
        runId: params.runId,
        tabId: params.tabId,
        messageId: '',
        text: '',
        stopReason: 'error',
        diagnostic: 'PAGE_BUSY: page is occupied by another execution (tool batch or web turn)',
      }
    }
    this.activeRunId = params.runId
    this.activeAborted = false
    this.lastResponse = null
    this.deps.reportState('busy')
    this.deps.setStatus('正在执行 DSH 委派任务...', 'busy')
    const abortedResult = (text: string): WebRunTurnResult => ({
      runId: params.runId,
      tabId: params.tabId,
      messageId: '',
      text,
      stopReason: 'aborted',
    })

    try {
      if (!adapter.isLoggedIn()) {
        this.deps.reportState('logged_out', 'Not logged in')
        return {
          runId: params.runId,
          tabId: params.tabId,
          messageId: '',
          text: '',
          stopReason: 'error',
          diagnostic: 'LOGGED_OUT: Please sign in to the web AI site first.',
        }
      }

      if (params.newChat && adapter.capabilities.newChat) {
        await adapter.startNewChat()
        if (this.activeAborted) return abortedResult('')
        await this.sleep(600)
        if (this.activeAborted) return abortedResult('')
      }

      const previous = adapter.readLatestResponse()
      await adapter.fillPrompt(params.prompt)
      if (this.activeAborted) return abortedResult('')
      await this.sleep(150)
      if (this.activeAborted) return abortedResult('')
      await adapter.submit()
      if (this.activeAborted) {
        await adapter.stop()
        return abortedResult('')
      }

      const deadline = this.now() + (params.timeoutMs ?? DEFAULT_TIMEOUT_MS)
      let lastText = ''
      let lastChangedAt = this.now()
      let sawNewResponse = false

      while (this.now() < deadline) {
        if (this.activeAborted) {
          await adapter.stop()
          return {
            runId: params.runId,
            tabId: params.tabId,
            messageId: '',
            text: lastText,
            stopReason: 'aborted',
          }
        }

        const current = adapter.readLatestResponse()
        if (
          current &&
          (!previous || current.messageId !== previous.messageId || current.text !== previous.text)
        ) {
          sawNewResponse = true
          this.lastResponse = { messageId: current.messageId, text: current.text }
          if (current.text !== lastText) {
            lastText = current.text
            lastChangedAt = this.now()
          }
          if (current.isComplete && this.now() - lastChangedAt >= STABLE_WINDOW_MS && lastText.length > 0) {
            return {
              runId: params.runId,
              tabId: params.tabId,
              messageId: current.messageId,
              text: lastText,
              stopReason: 'completed',
            }
          }
        }

        await this.sleep(POLL_INTERVAL_MS)
      }

      return {
        runId: params.runId,
        tabId: params.tabId,
        messageId: sawNewResponse ? 'timeout-partial' : '',
        text: lastText,
        stopReason: 'timeout',
        diagnostic: 'Timed out waiting for web AI response to finish.',
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      if (message.startsWith('SELECTOR_BROKEN')) {
        this.deps.reportState('selector_broken', message)
      }
      return {
        runId: params.runId,
        tabId: params.tabId,
        messageId: '',
        text: '',
        stopReason: 'error',
        diagnostic: message,
      }
    } finally {
      // Generation-guarded cleanup: only clear state that is still ours.
      if (this.activeRunId === params.runId) {
        this.activeRunId = null
        // Register the captured reply as handled BEFORE releasing the lock,
        // so Direction A can never pick up this Direction-B response.
        const doneSnapshot = this.lastResponse
        this.lastResponse = null
        if (doneSnapshot && doneSnapshot.messageId) this.deps.onTurnComplete?.(doneSnapshot)
        this.pageLock.release(generation)
        this.deps.setStatus('空闲', 'idle')
        this.deps.reportState(adapter.isLoggedIn() ? 'idle' : 'logged_out')
      }
    }
  }
}
