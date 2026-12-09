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
import { buildHandoffPrompt, buildToolsSystemPrompt } from './prompt-builder.js'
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

const SUMMARY_KEYS = [
  'path',
  'file_path',
  'command',
  'cmd',
  'task',
  'query',
  'pattern',
  'url',
  'title',
  'name',
  'text',
  'message',
  'description',
  'glob',
  'id',
] as const

/** Collapse whitespace and truncate to `max` characters with an ellipsis. */
function truncateText(value: unknown, max: number): string {
  const text = String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim()
  return text.length > max ? text.slice(0, max) + '…' : text
}

/** A short human summary for a tool call: purpose first, else a key argument. */
function summarizeCall(call: ParsedWebToolCall): string {
  if (call.purpose && call.purpose.trim()) return truncateText(call.purpose, 50)
  const args = (call.arguments ?? {}) as Record<string, unknown>
  for (const key of SUMMARY_KEYS) {
    const value = args[key]
    if (typeof value === 'string' && value.trim()) return truncateText(value, 50)
    if (Array.isArray(value) && value.length > 0) return truncateText(value.join(', '), 50)
  }
  const json = JSON.stringify(args)
  if (json && json !== '{}') return truncateText(json, 50)
  return '（无参数）'
}

function formatElapsed(ms: number): string {
  if (ms < 1000) return ms + 'ms'
  return (ms / 1000).toFixed(1) + 's'
}

function bootstrapContentScript(): void {
  const registry = createDefaultAdapterRegistry()
  const matched = registry.matchUrl(window.location.href)
  if (!matched) return
  const adapter: SiteAdapter = matched

  let activeRunId: string | null = null
  let activeAborted = false
  let autoApprove = false
  let activeCallId: string | null = null
  let abortRequested = false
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
    reportState('busy')

    try {
      const results: ToolCallResult[] = []
      let aborted = false
      for (let i = 0; i < calls.length; i++) {
        const call = calls[i]
        const callId = `web-${Date.now()}-${i}`
        const startedAt = Date.now()
        activeCallId = callId
        // Start log + top status: "name：summary" (busy). No aggregate "N tools" line.
        ui.setStatus(`${call.name}：${summarizeCall(call)}`, 'busy')
        ui.setExecuting(true)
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
        ui.setExecuting(false)
        activeCallId = null
        const elapsed = formatElapsed(Date.now() - startedAt)
        const failed = !res.ok || !res.result || Boolean(res.result.isError)
        if (res.ok && res.result) {
          if (!res.result.isError) ui.setConnected(true)
          results.push(res.result)
        } else {
          if (res.error?.includes('WebSocket not connected')) ui.setConnected(false)
          results.push({
            callId,
            content: res.error ?? 'Bridge call failed',
            isError: true,
          })
        }

        if (abortRequested) {
          ui.appendLog(`已中断 ${call.name}（${elapsed}）`, 'warn')
          aborted = true
          break
        }
        if (failed) {
          const rawErr = (res.ok && res.result ? res.result.content : res.error) ?? '未知错误'
          ui.appendLog(`✗ ${call.name}（${elapsed}）：${truncateText(rawErr, 50)}`, 'error')
        } else {
          ui.appendLog(`✓ ${call.name}（${elapsed}）`, 'idle')
        }
      }

      if (aborted) {
        ui.setStatus('已中断', 'warn', false)
        return
      }

      const reply = formatToolResultsForWeb(results)
      await adapter.fillPrompt(reply)
      await sleep(500)
      await adapter.submit()
      // Only refresh top status; the per-call results already logged above.
      ui.setStatus('已回填工具结果', 'idle', false)
    } catch (err) {
      ui.setStatus(err instanceof Error ? err.message : '工具执行出错', 'error')
    } finally {
      runningDirectionA = false
      pendingCalls = null
      abortRequested = false
      activeCallId = null
      ui.setExecuting(false)
      reportState(adapter.isLoggedIn() ? 'idle' : 'logged_out')
    }
  }

  const ui = createFloatingBar(adapter.displayName, {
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
          await adapter.fillPrompt(buildToolsSystemPrompt(res.result))
          ui.setStatus(`已注入 ${res.result.tools.length} 个工具`, 'idle')
        })
    },
    onHandoff() {
      void adapter
        .fillPrompt(buildHandoffPrompt())
        .then(() => ui.setStatus('已填入跨会话接力提示词', 'idle'))
        .catch((err) =>
          ui.setStatus(err instanceof Error ? err.message : '填入接力提示词失败', 'error'),
        )
    },
    onReconnect() {
      ui.setStatus('正在重连网关...', 'busy')
      void chrome.runtime
        .sendMessage<{ ok?: boolean; error?: string }>({ type: 'content:reconnect' })
        .then((res) => {
          if (res && res.ok === false) ui.setStatus(res.error ?? '重连失败', 'error')
        })
        .catch(() => ui.setStatus('重连请求失败', 'error'))
    },
    onInterrupt() {
      const callId = activeCallId
      if (!callId) {
        ui.setStatus('当前没有可中断的调用', 'warn')
        return
      }
      abortRequested = true
      ui.setStatus('正在中断工具执行...', 'warn', false)
      void chrome.runtime
        .sendMessage({ type: 'content:tools.abort', payload: { callId } })
        .catch(() => undefined)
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
    if (activeRunId !== null || runningDirectionA || pendingCalls !== null) {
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
      ui.showPendingApproval(calls.map((c) => ({ name: c.name, purpose: c.purpose })))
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
