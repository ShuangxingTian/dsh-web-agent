import type {
  HandshakeResult,
  SiteId,
  TabInfo,
  TabOpenParams,
  TabOpenResult,
  TabStateEvent,
  ToolAbortParams,
  ToolCallParams,
  ToolCallResult,
  ToolsListParams,
  ToolsListResult,
  WebAbortTurnParams,
  WebRunTurnParams,
  WebRunTurnResult,
  WsFrame,
  WsRequestFrame,
} from '@dsh-web-agent/protocol'

interface StoredGatewayConfig {
  readonly url: string
  readonly token: string
  readonly sessionToken?: string
}

interface PendingRpc {
  readonly resolve: (value: unknown) => void
  readonly reject: (err: Error) => void
}

const STORAGE_KEY = 'dsh_web_agent_gateway'
const CLIENT_ID_KEY = 'dsh_client_id'
let clientId = ''

/** Stable per-installation client id, persisted so an MV3 service-worker restart keeps its identity. */
async function ensureClientId(): Promise<string> {
  if (clientId) return clientId
  const stored = await chrome.storage.local.get(CLIENT_ID_KEY)
  const existing = stored[CLIENT_ID_KEY]
  if (typeof existing === 'string' && existing.length > 0) {
    clientId = existing
    return clientId
  }
  clientId = `ext-${crypto.randomUUID()}`
  await chrome.storage.local.set({ [CLIENT_ID_KEY]: clientId })
  return clientId
}
const SITE_DEFAULT_URLS: Record<string, string> = {
  gemini: 'https://gemini.google.com/app',
  chatgpt: 'https://chatgpt.com/',
  deepseek: 'https://chat.deepseek.com/',
  claude: 'https://claude.ai/new',
}

const SITE_URL_PATTERNS = [
  'https://gemini.google.com/*',
  'https://chatgpt.com/*',
  'https://chat.deepseek.com/*',
  'https://claude.ai/*',
]

const SITE_URL_PREFIXES: Record<string, string> = {
  gemini: 'https://gemini.google.com/',
  chatgpt: 'https://chatgpt.com/',
  deepseek: 'https://chat.deepseek.com/',
  claude: 'https://claude.ai/',
}

let socket: WebSocket | null = null
let heartbeatTimer: ReturnType<typeof setInterval> | null = null
let reconnectTimer: ReturnType<typeof setTimeout> | null = null
let connectPromise: Promise<boolean> | null = null
let authenticated = false
let rpcSeq = 0

const pending = new Map<string, PendingRpc>()
const activeTabs = new Map<number, Omit<TabInfo, 'updatedAt'>>()
// DSH session to auto-bind when a newly created tab registers / finishes loading.
const pendingSessionByTabId = new Map<number, string>()

/**
 * Broadcast the live DSH gateway connection state to every registered tab AND
 * every open matching AI site tab (recovering from MV3 service-worker restarts
 * that wipe the in-memory activeTabs map).
 */
function broadcastConnectionState(connected: boolean): void {
  const targets = new Set<number>(activeTabs.keys())
  const sendAll = (tabIds: Iterable<number>): void => {
    for (const tabId of tabIds) {
      void chrome.tabs
        .sendMessage(tabId, { type: 'bg:connection_state', connected })
        .catch(() => undefined)
    }
  }
  sendAll(targets)
  void chrome.tabs
    .query({ url: SITE_URL_PATTERNS })
    .then((tabs) => {
      const extra: number[] = []
      for (const tab of tabs) {
        if (tab.id !== undefined && !targets.has(tab.id)) {
          extra.push(tab.id)
        }
      }
      if (extra.length > 0) sendAll(extra)
    })
    .catch(() => undefined)
}

/** Focus an existing tab for the given site if one is open, else create one. */
async function focusOrOpenSiteTab(siteId: SiteId, explicitUrl?: string, active = true): Promise<number> {
  const prefix = SITE_URL_PREFIXES[siteId]
  if (!explicitUrl && prefix) {
    const existing = await chrome.tabs.query({ url: `${prefix}*` }).catch(() => [])
    const reusable = existing.find((t) => t.id !== undefined)
    if (reusable?.id !== undefined) {
      if (active) {
        await chrome.tabs.update(reusable.id, { active: true }).catch(() => undefined)
      }
      return reusable.id
    }
  }
  const url = explicitUrl ?? SITE_DEFAULT_URLS[siteId] ?? SITE_DEFAULT_URLS.gemini
  const tab = await chrome.tabs.create({ url, active })
  return tab.id ?? -1
}

/** In-flight web.run_turn requests awaiting a content-script completion message, keyed by runId. */
const pendingTurns = new Map<string, { frameId: string }>()
const pendingTurnKeepalives = new Map<string, ReturnType<typeof setInterval>>()

function sendFrame(frame: WsFrame): void {
  if (socket && socket.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify(frame))
  }
}

function sendRequest<TParams = unknown, TResult = unknown>(
  method: string,
  params?: TParams,
): Promise<TResult> {
  if (!socket || socket.readyState !== WebSocket.OPEN) {
    return Promise.reject(new Error('WebSocket not connected to DSH gateway'))
  }
  const id = `bg-${++rpcSeq}`
  const frame: WsRequestFrame<TParams> = { kind: 'req', id, method, params }
  return new Promise<TResult>((resolve, reject) => {
    pending.set(id, { resolve: resolve as (v: unknown) => void, reject })
    sendFrame(frame)
  })
}

function stopHeartbeat(): void {
  if (heartbeatTimer !== null) {
    clearInterval(heartbeatTimer)
    heartbeatTimer = null
  }
}

function startHeartbeat(intervalMs: number): void {
  stopHeartbeat()
  heartbeatTimer = setInterval(() => {
    if (authenticated && socket?.readyState === WebSocket.OPEN) {
      void sendRequest('ping').catch(() => undefined)
    }
  }, intervalMs)
}

async function loadGatewayConfig(): Promise<StoredGatewayConfig | null> {
  const stored = await chrome.storage.local.get(STORAGE_KEY)
  const cfg = stored[STORAGE_KEY] as Partial<StoredGatewayConfig> | undefined
  if (!cfg?.url || !cfg?.token) return null
  return { url: cfg.url, token: cfg.token, sessionToken: cfg.sessionToken }
}

function scheduleReconnect(): void {
  if (reconnectTimer !== null) return
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null
    void connectGateway()
  }, 3_000)
}

async function syncRegisteredTabs(): Promise<void> {
  for (const tab of activeTabs.values()) {
    await sendRequest('tab.register', { tab }).catch(() => undefined)
  }
}

async function handleIncomingRequest(frame: WsRequestFrame): Promise<void> {
  // web.run_turn completes asynchronously: accept immediately, let the content
  // script drive generation, and answer the WS request only when content posts
  // `content:web.turn_done`. This avoids holding an async response channel open
  // across a long generation (which dies when the MV3 worker is recycled).
  if (frame.method === 'web.run_turn') {
    const params = frame.params as WebRunTurnParams
    pendingTurns.set(params.runId, { frameId: frame.id })
    const keepalive = setInterval(() => {
      void chrome.storage.local.get('__dsh_keepalive').catch(() => undefined)
    }, 20_000)
    pendingTurnKeepalives.set(params.runId, keepalive)
    try {
      await chrome.tabs.sendMessage(params.tabId, { type: 'dsh:web.run_turn', params })
    } catch (err) {
      clearInterval(keepalive)
      pendingTurnKeepalives.delete(params.runId)
      pendingTurns.delete(params.runId)
      sendFrame({
        kind: 'res',
        id: frame.id,
        ok: false,
        error: { code: 'INTERNAL_ERROR', message: err instanceof Error ? err.message : String(err) },
      })
    }
    return
  }

  try {
    let result: unknown
    if (frame.method === 'web.abort_turn') {
      const params = frame.params as WebAbortTurnParams
      result = await chrome.tabs.sendMessage(params.tabId, {
        type: 'dsh:web.abort_turn',
        params,
      })
    } else if (frame.method === 'tab.open') {
      const params = frame.params as TabOpenParams
      const tabId = await focusOrOpenSiteTab(params.siteId, params.url, params.active ?? false)
      const openResult: TabOpenResult = { tabId }
      result = openResult
    } else if (frame.method === 'tab.focus') {
      const params = frame.params as {
        tabId?: number
        siteId?: SiteId
        url?: string
        targetUrl?: string
        newTab?: boolean
        targetSessionId?: string
      }
      if (params.newTab === true) {
        const url = params.url
          ?? params.targetUrl
          ?? (params.siteId ? SITE_DEFAULT_URLS[params.siteId] : undefined)
          ?? SITE_DEFAULT_URLS.gemini
        const created = await chrome.tabs.create({ url, active: true })
        if (created.id !== undefined && params.targetSessionId) {
          pendingSessionByTabId.set(created.id, params.targetSessionId)
        }
        result = { ok: true, tabId: created.id ?? -1 }
      } else {
        const tabId = params.tabId
        if (tabId === undefined) throw new Error('tab.focus requires tabId when newTab is not true')
        await chrome.tabs.update(tabId, { active: true })
        result = { ok: true }
      }
    } else {
      sendFrame({
        kind: 'res',
        id: frame.id,
        ok: false,
        error: { code: 'UNKNOWN_METHOD', message: `Unknown extension method: ${frame.method}` },
      })
      return
    }
    sendFrame({ kind: 'res', id: frame.id, ok: true, result })
  } catch (err) {
    sendFrame({
      kind: 'res',
      id: frame.id,
      ok: false,
      error: {
        code: 'INTERNAL_ERROR',
        message: err instanceof Error ? err.message : String(err),
      },
    })
  }
}

function connectGateway(): Promise<boolean> {
  if (socket && socket.readyState === WebSocket.OPEN && authenticated) {
    return Promise.resolve(true)
  }
  if (connectPromise) return connectPromise

  connectPromise = (async (): Promise<boolean> => {
    const id = await ensureClientId()
    const config = await loadGatewayConfig()
    if (!config) return false

    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer)
      reconnectTimer = null
    }

    const ws = new WebSocket(config.url)
    socket = ws
    authenticated = false

    return await new Promise<boolean>((resolveConnect) => {
      let settled = false
      const settle = (ok: boolean): void => {
        if (settled) return
        settled = true
        resolveConnect(ok)
      }

      ws.addEventListener('open', async () => {
        if (socket !== ws) {
          ws.close()
          settle(false)
          return
        }
        try {
          const res = await sendRequest<unknown, HandshakeResult>('handshake', {
            token: config.token,
            ...(config.sessionToken ? { sessionToken: config.sessionToken } : {}),
            extensionVersion: '0.1.0',
            clientId: id,
          })
          if (socket !== ws) {
            settle(false)
            return
          }
          authenticated = true
          broadcastConnectionState(true)
          startHeartbeat(res.heartbeatIntervalMs)
          // Persist the issued session token so a later reconnect can bypass the
          // one-time pairing token.
          await chrome.storage.local
            .set({
              [STORAGE_KEY]: {
                url: config.url,
                token: config.token,
                sessionToken: res.sessionToken,
              },
            })
            .catch(() => undefined)
          await syncRegisteredTabs()
          settle(true)
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          if (msg.includes('UNAUTHORIZED')) {
            // Clear expired sessionToken so we do not loop forever against a restarted DSH.
            await chrome.storage.local
              .set({ [STORAGE_KEY]: { url: config.url, token: config.token } })
              .catch(() => undefined)
          }
          ws.close(msg.includes('UNAUTHORIZED') ? 4001 : 1000)
          settle(false)
        }
      })

      ws.addEventListener('message', (event) => {
        if (socket !== ws) return
        let frame: WsFrame
        try {
          frame = JSON.parse(String(event.data)) as WsFrame
        } catch {
          return
        }
        if (frame.kind === 'res') {
          const entry = pending.get(frame.id)
          if (!entry) return
          pending.delete(frame.id)
          if (frame.ok) entry.resolve(frame.result)
          else entry.reject(new Error(`${frame.error.code}: ${frame.error.message}`))
          return
        }
        if (frame.kind === 'req') {
          void handleIncomingRequest(frame)
        }
      })

      ws.addEventListener('close', (ev) => {
        settle(false)
        // Ignore stale sockets that have already been replaced by a newer handshake.
        if (socket !== ws) return
        authenticated = false
        broadcastConnectionState(false)
        stopHeartbeat()
        socket = null
        for (const [reqId, entry] of pending) {
          entry.reject(new Error('WebSocket closed'))
          pending.delete(reqId)
        }
        // Do not tight-loop reconnect when the server explicitly rejected auth
        // (e.g. DSH restarted and needs a fresh web_ai_launch handshake).
        if (ev.code !== 4001) {
          scheduleReconnect()
        }
      })
    })
  })().finally(() => {
    connectPromise = null
  })

  return connectPromise
}

const handledHandshakeTokens = new Set<string>()

function tryHandleHandshakeUrl(tabId: number, rawUrl?: string): void {
  if (!rawUrl || !rawUrl.startsWith('http://127.0.0.1:')) return
  try {
    const parsed = new URL(rawUrl)
    if (parsed.pathname !== '/dsh-handshake') return
    const token = parsed.searchParams.get('token')
    const site = (parsed.searchParams.get('site') ?? 'gemini') as SiteId
    if (!token || handledHandshakeTokens.has(token)) return
    handledHandshakeTokens.add(token)
    const wsUrl = `ws://127.0.0.1:${parsed.port}`
    void chrome.storage.local.set({ [STORAGE_KEY]: { url: wsUrl, token } }).then(async () => {
      const oldSocket = socket
      socket = null
      authenticated = false
      connectPromise = null
      oldSocket?.close()
      await connectGateway()
      const explicitTarget = parsed.searchParams.get('target') ?? undefined
      await focusOrOpenSiteTab(site, explicitTarget, true)
      await chrome.tabs.remove(tabId).catch(() => undefined)
    })
  } catch {
    // ignore malformed URL
  }
}

async function scanExistingHandshakeTabs(): Promise<void> {
  const tabs = await chrome.tabs.query({ url: 'http://127.0.0.1/*' }).catch(() => [])
  for (const tab of tabs) {
    if (tab.id !== undefined) {
      tryHandleHandshakeUrl(tab.id, tab.url)
    }
  }
}

// Capture local handshake URL opened by DSH launcher: http://127.0.0.1:<port>/dsh-handshake?token=...&site=gemini
chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  tryHandleHandshakeUrl(tabId, changeInfo.url ?? tab.url)
  if (changeInfo.status === 'complete') {
    const pendingSession = pendingSessionByTabId.get(tabId)
    if (pendingSession) {
      pendingSessionByTabId.delete(tabId)
      void chrome.tabs
        .sendMessage(tabId, { type: 'bg:bind_session', targetSessionId: pendingSession })
        .catch(() => undefined)
    }
  }
})

chrome.tabs.onRemoved.addListener((tabId) => {
  pendingSessionByTabId.delete(tabId)
  if (activeTabs.delete(tabId) && authenticated) {
    void sendRequest('tab.unregister', { tabId }).catch(() => undefined)
  }
})

// Messages from content scripts (Direction A + tab registration)
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  const msg = message as { type?: string; payload?: unknown }
  const tabId = sender.tab?.id

  if (msg.type === 'content:tab.register' && tabId !== undefined) {
    const partial = msg.payload as Omit<TabInfo, 'tabId' | 'updatedAt'>
    const tab: Omit<TabInfo, 'updatedAt'> = { ...partial, tabId }
    activeTabs.set(tabId, tab)
    if (authenticated) {
      void sendRequest('tab.register', { tab }).catch(() => undefined)
    }
    const initialTargetSessionId = pendingSessionByTabId.get(tabId)
    if (initialTargetSessionId) pendingSessionByTabId.delete(tabId)
    sendResponse({
      ok: true,
      tabId,
      connected: authenticated,
      ...(initialTargetSessionId ? { initialTargetSessionId } : {}),
    })
    return false
  }

  if (msg.type === 'content:tab.state' && tabId !== undefined) {
    const ev = msg.payload as Omit<TabStateEvent, 'tabId'>
    const existing = activeTabs.get(tabId)
    if (existing) {
      activeTabs.set(tabId, { ...existing, status: ev.status })
    }
    if (authenticated) {
      sendFrame({ kind: 'event', topic: 'tab.state', payload: { ...ev, tabId } })
    }
    sendResponse({ ok: true })
    return false
  }

  if (msg.type === 'content:tools.list' && tabId !== undefined) {
    const params = { ...(msg.payload as Omit<ToolsListParams, 'tabId'>), tabId }
    void (authenticated ? Promise.resolve(true) : connectGateway())
      .then(() => sendRequest<ToolsListParams, ToolsListResult>('tools.list', params))
      .then((res) => sendResponse({ ok: true, result: res }))
      .catch((err) => sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }))
    return true
  }

  if (msg.type === 'content:tools.call' && tabId !== undefined) {
    const params = { ...(msg.payload as Omit<ToolCallParams, 'tabId'>), tabId }
    const keepalive = setInterval(() => {
      void chrome.storage.local.get('__dsh_keepalive').catch(() => undefined)
    }, 20_000)
    void (authenticated ? Promise.resolve(true) : connectGateway())
      .then(() => sendRequest<ToolCallParams, ToolCallResult>('tools.call', params))
      .then((res) => sendResponse({ ok: true, result: res }))
      .catch((err) => sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }))
      .finally(() => clearInterval(keepalive))
    return true
  }

  if (msg.type === 'content:tools.abort') {
    const params = msg.payload as ToolAbortParams
    void sendRequest('tools.abort', params)
      .then((res) => sendResponse({ ok: true, result: res }))
      .catch((err) => sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }))
    return true
  }

  if (msg.type === 'content:reconnect') {
    // Manual reconnect requested from the floating bar's status dot: tear down
    // any existing socket (its close handler is neutralised by nulling socket
    // first) and hand control back to connectGateway for a fresh handshake.
    const oldSocket = socket
    socket = null
    authenticated = false
    connectPromise = null
    stopHeartbeat()
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer)
      reconnectTimer = null
    }
    try {
      oldSocket?.close()
    } catch {
      // ignore
    }
    broadcastConnectionState(false)
    void connectGateway()
      .then((ok) => sendResponse({ ok }))
      .catch((err) => sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }))
    return true
  }

  if (msg.type === 'content:web.turn_done') {
    const payload = msg.payload as { runId?: string; result?: WebRunTurnResult }
    const runId = payload?.runId
    if (!runId) {
      sendResponse({ ok: false, error: 'missing runId' })
      return false
    }
    const pendingTurn = pendingTurns.get(runId)
    if (pendingTurn) {
      pendingTurns.delete(runId)
      const keepalive = pendingTurnKeepalives.get(runId)
      if (keepalive) {
        clearInterval(keepalive)
        pendingTurnKeepalives.delete(runId)
      }
      sendFrame({ kind: 'res', id: pendingTurn.frameId, ok: true, result: payload.result })
    }
    sendResponse({ ok: true })
    return false
  }

  return false
})

chrome.alarms.create('dsh-ws-keepalive', { periodInMinutes: 1 })
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === 'dsh-ws-keepalive') {
    void connectGateway()
  }
})

void scanExistingHandshakeTabs()
void connectGateway()
