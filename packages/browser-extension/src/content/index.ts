/**
 * Content-script entry: mounts the site adapter + floating bar, owns the
 * per-tab session binding and tool-list injection, and delegates the
 * Direction-A execution loop to ToolRunner (./tool-runner.js). All
 * background communication goes through the shared MSG constants.
 */

import type { TabStatus, ToolsListResult, WebAbortTurnParams, WebRunTurnParams } from '@dsh-web-agent/protocol'
import { createDefaultAdapterRegistry, type SiteAdapter } from '../adapters/index.js'
import { MSG, type ReconnectResponse, type TabRegisterResponse, type ToolsCallResponse, type ToolsListResponse } from '../shared/messages.js'
import { createFloatingBar } from '../ui/floating-bar.js'
import { buildHandoffPrompt, buildToolsSystemPrompt } from './prompt-builder.js'
import { PageLock, pageRegisterStatus } from './page-lock.js'
import { ToolRunner, type ToolRunnerRpc } from './tool-runner.js'
import { TurnExecutor } from './turn-executor.js'
import { PERMISSION_LABELS, filterToolsByGroups } from './tool-policy.js'

const WINDOW_CLEANUP_KEY = '__dshWebAgentCleanup__'

function bootstrapContentScript(): void {
  // Hot-reload idempotency: a previous bootstrap in this page (same isolated
  // world surviving an extension reload) tears itself down first.
  const windowRecord = window as unknown as Record<string, unknown>
  const previousCleanup = windowRecord[WINDOW_CLEANUP_KEY]
  if (typeof previousCleanup === 'function') {
    try {
      previousCleanup()
    } catch {
      // ignore teardown failures; mount fresh regardless
    }
    windowRecord[WINDOW_CLEANUP_KEY] = undefined
  }
  const registry = createDefaultAdapterRegistry()
  const matched = registry.matchUrl(window.location.href)
  if (!matched) return
  const adapter: SiteAdapter = matched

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

  const reportState = (status: TabStatus): void => {
    void chrome.runtime.sendMessage({
      type: MSG.TabState,
      payload: { siteId: adapter.id, status },
    })
  }

  const rpc: ToolRunnerRpc = {
    callTool: (params) =>
      chrome.runtime.sendMessage<ToolsCallResponse>({ type: MSG.ToolsCall, payload: params }),
    abortTool: (params) =>
      chrome.runtime.sendMessage({ type: MSG.ToolsAbort, payload: params }),
  }

  // Assigned right after the floating bar exists; callbacks only fire on
  // user interaction, i.e. after bootstrap has completed.
  let runner!: ToolRunner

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
      void runner.flushPendingReplies()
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
        .sendMessage<ReconnectResponse>({ type: MSG.Reconnect })
        .then((res) => {
          if (res && res.ok === false) ui.setStatus(res.error ?? '重连失败', 'error')
        })
        .catch(() => ui.setStatus('重连请求失败', 'error'))
    },
    onInterrupt() {
      runner.interruptActive()
    },
    onApprovePending() {
      runner.approvePending()
    },
    onDismissPending() {
      runner.dismissPending()
    },
  })

  // One shared lock arbitrating the prompt input between Direction-A tool
  // batches and Direction-B web turns.
  const pageLock = new PageLock()

  const turnExecutor = new TurnExecutor({
    adapter,
    reportState,
    setStatus: (text, level, recordLog) => ui.setStatus(text, level, recordLog),
    pageLock,
    onTurnComplete: (snapshot) => runner.markMessageProcessed(snapshot.messageId, snapshot.text),
  })

  runner = new ToolRunner({
    adapter,
    rpc,
    ui,
    getTargetSessionId: () => targetSessionId,
    getPathname: () => window.location.pathname,
    reportState,
    isTurnActive: () => turnExecutor.isRunning(),
    pageLock,
  })

  // Default to "not connected" until the background confirms the real WS state
  // via the tab-register response or a bg:connection_state push.
  ui.setConnected(false)

  /** Fetch the tool catalog for the current binding; optionally inject the prompt. */
  async function fetchToolsList(fill: boolean): Promise<void> {
    ui.setStatus('正在拉取工具...', 'busy')
    try {
      const res = await chrome.runtime.sendMessage<ToolsListResponse>({
        type: MSG.ToolsList,
        payload: { siteId: adapter.id, ...(targetSessionId ? { targetSessionId } : {}) },
      })
      if (!res.ok) {
        if (res.error?.includes('WebSocket not connected')) ui.setConnected(false)
        ui.setStatus(res.error ?? '未连接网关', 'error')
        return
      }
      if (!res.result) {
        ui.setStatus('未连接网关', 'error')
        return
      }
      ui.setConnected(true)
      ui.setSessions(res.result.sessionInfo, res.result.availableSessions ?? [], targetSessionId)
      const groups = ui.getEnabledGroups()
      const filtered: ToolsListResult = {
        ...res.result,
        tools: filterToolsByGroups(res.result.tools ?? [], groups),
        // PTC-mode callable signatures obey the same group switches.
        ...(res.result.ptcCallableTools === undefined
          ? {}
          : { ptcCallableTools: filterToolsByGroups(res.result.ptcCallableTools, groups) }),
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

  const registerCurrentTab = (): void => {
    const status: TabStatus = pageRegisterStatus(pageLock.isLocked(), adapter.isLoggedIn())
    void chrome.runtime
      .sendMessage<TabRegisterResponse>({
        type: MSG.TabRegister,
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

  // Treat the message already on screen as pre-existing so a page refresh does
  // not replay historical tool blocks or fire stale tool calls.
  runner.primeInitial(adapter.readLatestResponse())

  // Direction A watcher: detects completed assistant messages containing tool calls
  const watcherTimer = setInterval(() => {
    runner.pollOnce()
  }, 400)

  const onContentMessage = (message: any, _sender: any, sendResponse: (response?: unknown) => void): boolean => {
    const msg = message as { type?: string; connected?: unknown; targetSessionId?: unknown; params?: unknown }
    if (msg.type === MSG.BindSession) {
      if (typeof msg.targetSessionId === 'string') applyBoundSession(msg.targetSessionId)
      sendResponse({ ok: true })
      return false
    }
    if (msg.type === MSG.ConnectionState) {
      if (typeof msg.connected === 'boolean') {
        ui.setConnected(msg.connected)
        if (msg.connected) registerCurrentTab()
      }
      sendResponse({ ok: true })
      return false
    }
    if (msg.type === MSG.WebRunTurn) {
      const params = msg.params as WebRunTurnParams
      // Acknowledge immediately; report completion separately so the background
      // never keeps a long-lived async message channel open.
      sendResponse({ accepted: true })
      void turnExecutor.runTurn(params).then((result) => {
        void chrome.runtime
          .sendMessage({ type: MSG.WebTurnDone, payload: { runId: params.runId, result } })
          .catch(() => undefined)
      })
      return false
    }
    if (msg.type === MSG.WebAbortTurn) {
      const params = msg.params as WebAbortTurnParams
      turnExecutor.abortRun(params.runId)
      sendResponse({ ok: true })
      return false
    }
    return false
  }
  chrome.runtime.onMessage.addListener(onContentMessage)

  // Publish the teardown hook: re-injection (extension hot reload) invokes
  // it before mounting a fresh instance, so watchers/listeners/hosts from
  // the previous bootstrap never stack.
  windowRecord[WINDOW_CLEANUP_KEY] = (): void => {
    clearInterval(watcherTimer)
    try {
      ;(chrome.runtime.onMessage as unknown as { removeListener?: (fn: unknown) => void }).removeListener?.(onContentMessage)
    } catch {
      // listener registry may already be gone after context invalidation
    }
    ui.destroy()
  }

  registerCurrentTab()
}

if (typeof window !== 'undefined' && typeof chrome !== 'undefined' && chrome.runtime) {
  bootstrapContentScript()
}
