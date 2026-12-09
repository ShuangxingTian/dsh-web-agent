import type {
  TabStatus,
  ToolAttachment,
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
import {
  PERMISSION_LABELS,
  filterToolsByGroups,
  groupBlockReason,
  shouldAutoApprove,
} from './tool-policy.js'
import { mergeReplyTexts, shouldDeferReply, splitFlushable } from './pending-replies.js'

function base64ToFile(attachment: ToolAttachment): File {
  const binary = atob(attachment.base64)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return new File([bytes], attachment.name, { type: attachment.mimeType })
}

/** One deferred tool-result reply parked while the user is still typing. */
interface PendingReply {
  readonly formattedText: string
  readonly attachments: readonly ToolAttachment[]
  readonly originPathname: string
}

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
  let activeCallId: string | null = null
  let abortRequested = false
  let runningDirectionA = false
  let pendingCalls: ParsedWebToolCall[] | null = null
  let lastObservedKey = ''
  let lastObservedAt = 0
  const processedKeys = new Set<string>()
  const pendingReplies: PendingReply[] = []
  let preexistingMessageId = ''
  // Per-tab explicit DSH session binding ('' = auto-follow the active session).
  let targetSessionId = ''
  const bindStorageKey = 'dsh_target_session:' + window.location.origin + window.location.pathname
  const persistBinding = (sessionId: string): void => {
    try {
      void chrome.storage.local.set({ [bindStorageKey]: sessionId }).catch(() => undefined)
    } catch {
      // storage unavailable
    }
  }
  void chrome.storage.local
    .get(bindStorageKey)
    .then((stored) => {
      const value = (stored as Record<string, unknown>)[bindStorageKey]
      if (typeof value === 'string') targetSessionId = value
    })
    .catch(() => undefined)

  const reportState = (status: TabStatus, reason?: string): void => {
    void chrome.runtime.sendMessage({
      type: 'content:tab.state',
      payload: { siteId: adapter.id, status, reason },
    })
  }

  const registerCurrentTab = (): void => {
    const status: TabStatus = adapter.isLoggedIn() ? 'idle' : 'logged_out'
    void chrome.runtime
      .sendMessage<{ ok: boolean; tabId?: number; connected?: boolean; initialTargetSessionId?: string }>({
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
        if (res && typeof res.connected === 'boolean') {
          ui.setConnected(res.connected)
          if (res.connected) void fetchToolsList(false)
        }
        if (res && typeof res.initialTargetSessionId === 'string' && res.initialTargetSessionId) {
          applyBoundSession(res.initialTargetSessionId)
        }
      })
      .catch(() => undefined)
  }

  async function deliverReply(
    formattedText: string,
    attachments: readonly ToolAttachment[],
    sourcePathname: string,
  ): Promise<boolean> {
    if (window.location.pathname !== sourcePathname) {
      ui.appendLog('⚠ 检测到已切换对话，已中止结果回填', 'warn')
      ui.setStatus('已切换对话，回填中止', 'warn', false)
      return false
    }
    if (attachments.length > 0) {
      if (adapter.attachFiles) {
        try {
          const files = attachments.map(base64ToFile)
          const attached = await adapter.attachFiles(files)
          if (attached) ui.appendLog('📎 已附加 ' + attachments.map((a) => a.name).join('、'), 'idle')
          else ui.appendLog('📎 附件附加失败（未找到上传入口）', 'warn')
          await sleep(600)
        } catch (err) {
          ui.appendLog('📎 附件附加失败：' + (err instanceof Error ? err.message : String(err)), 'warn')
        }
      } else {
        ui.appendLog('📎 当前站点不支持附件上传', 'warn')
      }
    }
    await adapter.fillPrompt(formattedText)
    await sleep(500)
    await adapter.submit()
    ui.setStatus('已回填工具结果', 'idle', false)
    return true
  }

  async function flushPendingReplies(): Promise<void> {
    if (pendingReplies.length === 0) return
    if (shouldDeferReply(adapter.getInputText?.() ?? '')) {
      ui.appendLog('请先发送或清空输入框中的内容后再点待回填', 'warn')
      ui.setStatus('输入框仍有内容，暂不能回填', 'warn', false)
      return
    }
    const currentPath = window.location.pathname
    const { eligible, dropped } = splitFlushable(pendingReplies, currentPath)
    pendingReplies.length = 0
    ui.setPendingReplyCount(0)
    if (dropped > 0) ui.appendLog('⚠ 已切换对话，丢弃 ' + dropped + ' 条暂存回填', 'warn')
    if (eligible.length === 0) return
    const mergedText = mergeReplyTexts(eligible.map((r) => r.formattedText))
    const mergedAttachments = eligible.reduce<ToolAttachment[]>((acc, r) => acc.concat(r.attachments), [])
    await deliverReply(mergedText, mergedAttachments, currentPath)
  }

  async function executeDirectionACalls(calls: readonly ParsedWebToolCall[]): Promise<void> {
    if (runningDirectionA || calls.length === 0) return
    runningDirectionA = true
    const originPathname = window.location.pathname
    ui.hidePendingApproval()
    reportState('busy')

    try {
      const results: ToolCallResult[] = []
      const collectedAttachments: ToolAttachment[] = []
      const groups = ui.getEnabledGroups()
      let aborted = false
      for (let i = 0; i < calls.length; i++) {
        const call = calls[i]
        const callId = `web-${Date.now()}-${i}`
        const startedAt = Date.now()
        const blockReason = groupBlockReason(call.name, call.arguments, groups)
        if (blockReason) {
          ui.appendLog(`⛔ ${call.name}：${blockReason}`, 'warn')
          results.push({ callId, content: blockReason, isError: true })
          continue
        }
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
            ...(targetSessionId ? { targetSessionId } : {}),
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

        // Attachments are delivered together with the reply (deferred when the
        // user is still typing), never attached mid-loop.
        const callAttachments = res.ok && res.result ? res.result.attachments : undefined
        if (callAttachments && callAttachments.length > 0) {
          for (const attachment of callAttachments) collectedAttachments.push(attachment)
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

      // Anti-crosstalk: if the user switched conversations mid-flight, never
      // inject the stale result into a different chat.
      if (window.location.pathname !== originPathname) {
        ui.appendLog('⚠ 检测到已切换对话，已中止结果回填', 'warn')
        ui.setStatus('已切换对话，回填中止', 'warn', false)
        return
      }

      const reply = formatToolResultsForWeb(results)
      // Defer when the user is still typing: never touch the input or send.
      const inputText = adapter.getInputText?.() ?? ''
      if (shouldDeferReply(inputText)) {
        pendingReplies.push({ formattedText: reply, attachments: collectedAttachments, originPathname })
        ui.setPendingReplyCount(pendingReplies.length)
        ui.appendLog('输入框非空，已暂存工具回填（点「待回填」发送）', 'warn')
        ui.setStatus('已暂存工具回填（待回填）', 'warn', false)
        return
      }

      await deliverReply(reply, collectedAttachments, originPathname)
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
    onCyclePermissionMode(mode) {
      ui.setStatus('权限模式：' + PERMISSION_LABELS[mode], 'idle')
    },
    onGroupsChanged() {
      // Group switches take effect on the next injection / tool call.
    },
    onBindSession(sessionId) {
      targetSessionId = sessionId || ''
      persistBinding(targetSessionId)
      ui.appendLog(targetSessionId ? '已绑定 DSH 会话 ' + targetSessionId : '已切换为自动跟随活跃会话', 'idle')
      void fetchToolsList(false)
    },
    onRefreshSessions() {
      void fetchToolsList(false)
    },
    onDrawerOpened() {
      void fetchToolsList(false)
    },
    onInjectTools() {
      void fetchToolsList(true)
    },
    onFlushPendingReplies() {
      void flushPendingReplies()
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
        .sendMessage({ type: 'content:tools.abort', payload: { callId, ...(targetSessionId ? { targetSessionId } : {}) } })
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

  /** Fetch the tool catalog for the current binding; optionally inject the prompt. */
  async function fetchToolsList(fill: boolean): Promise<void> {
    ui.setStatus('正在拉取工具...', 'busy')
    try {
      const res = await chrome.runtime.sendMessage<{ ok: boolean; result?: ToolsListResult; error?: string }>({
        type: 'content:tools.list',
        payload: { siteId: adapter.id, ...(targetSessionId ? { targetSessionId } : {}) },
      })
      if (!res.ok || !res.result) {
        if (res.error?.includes('WebSocket not connected')) ui.setConnected(false)
        ui.setStatus(res.error ?? '未连接网关', 'error')
        return
      }
      ui.setConnected(true)
      ui.setSessions(res.result.sessionInfo, res.result.availableSessions ?? [], targetSessionId)
      const groups = ui.getEnabledGroups()
      const filtered: ToolsListResult = {
        ...res.result,
        tools: filterToolsByGroups(res.result.tools ?? [], groups),
      }
      if (fill) {
        await adapter.fillPrompt(buildToolsSystemPrompt(filtered))
        ui.setStatus('已注入 ' + filtered.tools.length + ' 个工具', 'idle')
      } else {
        const info = res.result.sessionInfo
        const label = info?.title || info?.cwd || '活跃会话'
        ui.setStatus('已绑定：' + label, 'idle')
      }
    } catch (err) {
      ui.setStatus(err instanceof Error ? err.message : '拉取工具失败', 'error')
    }
  }

  /** Apply a session binding pushed by the background (new-tab auto-binding). */
  const applyBoundSession = (sessionId: string): void => {
    if (!sessionId) return
    targetSessionId = sessionId
    persistBinding(sessionId)
    ui.appendLog('已自动绑定 DSH 会话 ' + sessionId, 'idle')
    void fetchToolsList(false)
  }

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

    const mode = ui.getPermissionMode()
    const allAuto = calls.every((c) => shouldAutoApprove(mode, c.name, c.arguments))
    if (allAuto) {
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
    const msg = message as { type?: string; params?: unknown; connected?: unknown; targetSessionId?: unknown }
    if (msg.type === 'bg:bind_session') {
      if (typeof msg.targetSessionId === 'string') applyBoundSession(msg.targetSessionId)
      sendResponse({ ok: true })
      return false
    }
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
