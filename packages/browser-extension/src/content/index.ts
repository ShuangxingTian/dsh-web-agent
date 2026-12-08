import type {
  TabStatus,
  ToolCallResult,
  ToolsListResult,
  WebAbortTurnParams,
  WebRunTurnParams,
  WebRunTurnResult,
} from '@dsh-web-agent/protocol'
import { createDefaultAdapterRegistry, type SiteAdapter } from '../adapters/index.js'
import { createFloatingBar } from './floating-bar.js'
import { buildInitToolsPrompt } from './prompt-builder.js'
import {
  formatToolResultsForWeb,
  parseToolCallsFromText,
  type ParsedWebToolCall,
} from './tool-parser.js'

const STABLE_WINDOW_MS = 800
const POLL_INTERVAL_MS = 250

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function bootstrapContentScript(): void {
  const registry = createDefaultAdapterRegistry()
  const matched = registry.matchUrl(window.location.href)
  if (!matched) return
  const adapter: SiteAdapter = matched

  let activeRunId: string | null = null
  let activeAborted = false
  let bridgeEnabled = true
  let autoApprove = false
  let runningDirectionA = false
  let pendingCalls: ParsedWebToolCall[] | null = null
  let lastObservedKey = ''
  let lastObservedAt = 0
  const processedKeys = new Set<string>()
  let preexistingMessageId = ''

  const reportState = (status: TabStatus, reason?: string): void => {
    void chrome.runtime.sendMessage({
      type: 'content:tab.state',
      payload: { siteId: adapter.id, status, reason },
    })
  }

  const registerCurrentTab = (): void => {
    const status: TabStatus = adapter.isLoggedIn() ? 'idle' : 'logged_out'
    void chrome.runtime
      .sendMessage<{ ok: boolean; tabId?: number; connected?: boolean }>({
        type: 'content:tab.register',
        payload: {
          siteId: adapter.id,
          url: window.location.href,
          title: document.title,
          status,
          capabilities: adapter.capabilities,
        },
      })
      .then((res) => {
        if (res && typeof res.connected === 'boolean') ui.setConnected(res.connected)
      })
      .catch(() => undefined)
  }

  async function executeDirectionACalls(calls: readonly ParsedWebToolCall[]): Promise<void> {
    if (runningDirectionA || calls.length === 0) return
    runningDirectionA = true
    ui.hidePendingApproval()
    ui.setStatus(`正在执行 ${calls.length} 个工具...`, 'busy')
    reportState('busy')

    try {
      const results: ToolCallResult[] = []
      for (let i = 0; i < calls.length; i++) {
        const call = calls[i]
        const callId = `web-${Date.now()}-${i}`
        const res = await chrome.runtime.sendMessage<{
          ok: boolean
          result?: ToolCallResult
          error?: string
        }>({
          type: 'content:tools.call',
          payload: {
            callId,
            name: call.name,
            args: call.arguments,
            siteId: adapter.id,
          },
        })
        if (res.ok && res.result) {
          ui.setConnected(true)
          results.push(res.result)
        } else {
          if (res.error?.includes('WebSocket not connected')) ui.setConnected(false)
          results.push({
            callId,
            content: res.error ?? 'Bridge call failed',
            isError: true,
          })
        }
      }

      const reply = formatToolResultsForWeb(results)
      await adapter.fillPrompt(reply)
      await sleep(500)
      await adapter.submit()
      ui.setStatus('已回填工具结果', 'idle')
    } catch (err) {
      ui.setStatus(err instanceof Error ? err.message : '工具执行出错', 'error')
    } finally {
      runningDirectionA = false
      pendingCalls = null
      reportState(adapter.isLoggedIn() ? 'idle' : 'logged_out')
    }
  }

  const ui = createFloatingBar(adapter.displayName, {
    onToggleBridge(enabled) {
      bridgeEnabled = enabled
      ui.setStatus(enabled ? '监听中' : '已暂停', enabled ? 'idle' : 'paused')
      if (!enabled) {
        pendingCalls = null
        ui.hidePendingApproval()
      }
    },
    onToggleAutoApprove(enabled) {
      autoApprove = enabled
    },
    onInjectTools() {
      ui.setStatus('正在拉取工具...', 'busy')
      void chrome.runtime
        .sendMessage<{ ok: boolean; result?: ToolsListResult; error?: string }>({
          type: 'content:tools.list',
          payload: { siteId: adapter.id },
        })
        .then(async (res) => {
          if (!res.ok || !res.result) {
            if (res.error?.includes('WebSocket not connected')) ui.setConnected(false)
            ui.setStatus(res.error ?? '未连接网关', 'error')
            return
          }
          ui.setConnected(true)
          await adapter.fillPrompt(buildInitToolsPrompt(res.result.tools))
          ui.setStatus(`已注入 ${res.result.tools.length} 个工具`, 'idle')
        })
    },
    onApprovePending() {
      if (pendingCalls) {
        void executeDirectionACalls(pendingCalls)
      }
    },
    onDismissPending() {
      pendingCalls = null
      ui.hidePendingApproval()
      ui.setStatus('已跳过本次调用', 'idle')
    },
  })

  // Default to "not connected" until the background confirms the real WS state
  // via the tab-register response or a bg:connection_state push.
  ui.setConnected(false)

  // Treat the message already on screen as pre-existing so a page refresh does
  // not replay historical ```json tool blocks or fire stale tool calls.
  const initialSnapshot = adapter.readLatestResponse()
  if (initialSnapshot) {
    preexistingMessageId = initialSnapshot.messageId
    const initialKey = `${initialSnapshot.messageId}:${initialSnapshot.text.length}:${initialSnapshot.text.slice(-64)}`
    lastObservedKey = initialKey
    lastObservedAt = Date.now()
    processedKeys.add(initialKey)
  }

  // Direction A watcher: detects completed assistant messages containing ```json tool calls
  setInterval(() => {
    if (!bridgeEnabled || activeRunId !== null || runningDirectionA || pendingCalls !== null) {
      return
    }
    const snap = adapter.readLatestResponse()
    if (!snap || !snap.text) return
    if (snap.messageId === preexistingMessageId) return
    const key = `${snap.messageId}:${snap.text.length}:${snap.text.slice(-64)}`
    if (key !== lastObservedKey) {
      lastObservedKey = key
      lastObservedAt = Date.now()
      return
    }
    if (!snap.isComplete || Date.now() - lastObservedAt < STABLE_WINDOW_MS) return
    if (processedKeys.has(key)) return

    const calls = parseToolCallsFromText(snap.text)
    if (calls.length === 0) return
    processedKeys.add(key)

    if (autoApprove) {
      void executeDirectionACalls(calls)
    } else {
      pendingCalls = calls
      ui.showPendingApproval(calls.map((c) => c.name))
      ui.setStatus(`等待确认（${calls.length} 个工具）`, 'warn')
    }
  }, 400)

  async function runTurn(site: SiteAdapter, params: WebRunTurnParams): Promise<WebRunTurnResult> {
    activeRunId = params.runId
    activeAborted = false
    reportState('busy')
    ui.setStatus('正在执行 DSH 委派任务...', 'busy')

    try {
      if (!site.isLoggedIn()) {
        reportState('logged_out', 'Not logged in')
        return {
          runId: params.runId,
          tabId: params.tabId,
          messageId: '',
          text: '',
          stopReason: 'error',
          diagnostic: 'LOGGED_OUT: Please sign in to the web AI site first.',
        }
      }

      if (params.newChat && site.capabilities.newChat) {
        await site.startNewChat()
        await sleep(600)
      }

      const previous = site.readLatestResponse()
      await site.fillPrompt(params.prompt)
      await sleep(150)
      await site.submit()

      const deadline = Date.now() + (params.timeoutMs ?? 180_000)
      let lastText = ''
      let lastChangedAt = Date.now()
      let sawNewResponse = false

      while (Date.now() < deadline) {
        if (activeAborted) {
          await site.stop()
          return {
            runId: params.runId,
            tabId: params.tabId,
            messageId: '',
            text: lastText,
            stopReason: 'aborted',
          }
        }

        const current = site.readLatestResponse()
        if (
          current &&
          (!previous || current.messageId !== previous.messageId || current.text !== previous.text)
        ) {
          sawNewResponse = true
          if (current.text !== lastText) {
            lastText = current.text
            lastChangedAt = Date.now()
          }
          if (current.isComplete && Date.now() - lastChangedAt >= STABLE_WINDOW_MS && lastText.length > 0) {
            return {
              runId: params.runId,
              tabId: params.tabId,
              messageId: current.messageId,
              text: lastText,
              stopReason: 'completed',
            }
          }
        }

        await sleep(POLL_INTERVAL_MS)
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
        reportState('selector_broken', message)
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
      activeRunId = null
      ui.setStatus('空闲', 'idle')
      reportState(site.isLoggedIn() ? 'idle' : 'logged_out')
    }
  }

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    const msg = message as { type?: string; params?: unknown; connected?: unknown }
    if (msg.type === 'bg:connection_state') {
      if (typeof msg.connected === 'boolean') {
        ui.setConnected(msg.connected)
        if (msg.connected) registerCurrentTab()
      }
      sendResponse({ ok: true })
      return false
    }
    if (msg.type === 'dsh:web.run_turn') {
      const params = msg.params as WebRunTurnParams
      // Acknowledge immediately; report completion separately so the background
      // never keeps a long-lived async message channel open.
      sendResponse({ accepted: true })
      void runTurn(adapter, params).then((result) => {
        void chrome.runtime
          .sendMessage({ type: 'content:web.turn_done', payload: { runId: params.runId, result } })
          .catch(() => undefined)
      })
      return false
    }
    if (msg.type === 'dsh:web.abort_turn') {
      const params = msg.params as WebAbortTurnParams
      if (activeRunId === params.runId) {
        activeAborted = true
        void adapter.stop()
      }
      sendResponse({ ok: true })
      return false
    }
    return false
  })

  registerCurrentTab()
}

if (typeof window !== 'undefined' && typeof chrome !== 'undefined' && chrome.runtime) {
  bootstrapContentScript()
}
