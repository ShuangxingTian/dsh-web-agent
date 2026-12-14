/**
 * MV3 service-worker entry: owns tab registration/binding state and routes
 * chrome.runtime messages between content scripts and the WsClient
 * (./ws-client.js). All transport concerns (handshake, heartbeat,
 * reconnect, RPC tracking) live in the client.
 */

import type {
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
} from '@dsh-web-agent/protocol'
import { MSG } from '../shared/messages.js'
import { WsClient, type GatewayConfigStore, type StoredGatewayConfig } from './ws-client.js'
import { TurnRouter } from './turn-router.js'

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
        .sendMessage(tabId, { type: MSG.ConnectionState, connected })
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

const gatewayStore: GatewayConfigStore = {
  async load(): Promise<StoredGatewayConfig | null> {
    const stored = await chrome.storage.local.get(STORAGE_KEY)
    const cfg = stored[STORAGE_KEY] as Partial<StoredGatewayConfig> | undefined
    if (!cfg?.url || !cfg?.token) return null
    return { url: cfg.url, token: cfg.token, sessionToken: cfg.sessionToken }
  },
  async save(config: StoredGatewayConfig): Promise<void> {
    await chrome.storage.local.set({ [STORAGE_KEY]: config })
  },
}

async function syncRegisteredTabs(): Promise<void> {
  for (const tab of activeTabs.values()) {
    await wsClient.request('tab.register', { tab }).catch(() => undefined)
  }
}

const wsClient = new WsClient({
  store: gatewayStore,
  clientId: ensureClientId,
  onStateChange: broadcastConnectionState,
  onAuthenticated: syncRegisteredTabs,
})

const turnRouter = new TurnRouter({
  sendToTab: (tabId, message) => chrome.tabs.sendMessage(tabId, message),
  keepalive: () => {
    void chrome.storage.local.get('__dsh_keepalive').catch(() => undefined)
  },
})

wsClient.onRequest(async (method, params) => {
  if (method === 'tab.open') {
    const openParams = params as TabOpenParams
    const tabId = await focusOrOpenSiteTab(openParams.siteId, openParams.url, openParams.active ?? false)
    return { tabId } satisfies TabOpenResult
  }
  if (method === 'tab.focus') {
    const focusParams = params as {
      tabId?: number
      siteId?: SiteId
      url?: string
      targetUrl?: string
      newTab?: boolean
      targetSessionId?: string
    }
    if (focusParams.newTab === true) {
      const url =
        focusParams.url
        ?? focusParams.targetUrl
        ?? (focusParams.siteId ? SITE_DEFAULT_URLS[focusParams.siteId] : undefined)
        ?? SITE_DEFAULT_URLS.gemini
      const created = await chrome.tabs.create({ url, active: true })
      if (created.id !== undefined && focusParams.targetSessionId) {
        pendingSessionByTabId.set(created.id, focusParams.targetSessionId)
      }
      return { ok: true, tabId: created.id ?? -1 }
    }
    const tabId = focusParams.tabId
    if (tabId === undefined) throw new Error('tab.focus requires tabId when newTab is not true')
    await chrome.tabs.update(tabId, { active: true })
    return { ok: true }
  }
  if (method === 'web.run_turn') {
    return turnRouter.runTurn(params as WebRunTurnParams)
  }
  if (method === 'web.abort_turn') {
    return turnRouter.abortTurn(params as WebAbortTurnParams)
  }
  throw { code: 'UNKNOWN_METHOD', message: `Unknown extension method: ${method}` }
})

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
      const paired = await wsClient.reconnectNow()
      if (!paired) {
        // Pairing failed (e.g. transient gateway hiccup): unmark the token
        // so the next service-worker wake rescans this tab and retries.
        handledHandshakeTokens.delete(token)
        return
      }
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
        .sendMessage(tabId, { type: MSG.BindSession, targetSessionId: pendingSession })
        .catch(() => undefined)
    }
  }
})

chrome.tabs.onRemoved.addListener((tabId) => {
  turnRouter.handleTabRemoved(tabId)
  pendingSessionByTabId.delete(tabId)
  if (activeTabs.delete(tabId) && wsClient.authenticated) {
    void wsClient.request('tab.unregister', { tabId }).catch(() => undefined)
  }
})

// Messages from content scripts (Direction A + tab registration)
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  const msg = message as { type?: string; payload?: unknown }
  const tabId = sender.tab?.id

  if (msg.type === MSG.TabRegister && tabId !== undefined) {
    const partial = msg.payload as Omit<TabInfo, 'tabId' | 'updatedAt'>
    const tab: Omit<TabInfo, 'updatedAt'> = { ...partial, tabId }
    activeTabs.set(tabId, tab)
    if (wsClient.authenticated) {
      void wsClient.request('tab.register', { tab }).catch(() => undefined)
    }
    const initialTargetSessionId = pendingSessionByTabId.get(tabId)
    if (initialTargetSessionId) pendingSessionByTabId.delete(tabId)
    sendResponse({
      ok: true,
      tabId,
      connected: wsClient.authenticated,
      ...(initialTargetSessionId ? { initialTargetSessionId } : {}),
    })
    return false
  }

  if (msg.type === MSG.TabState && tabId !== undefined) {
    const ev = msg.payload as Omit<TabStateEvent, 'tabId'>
    const existing = activeTabs.get(tabId)
    if (existing) {
      activeTabs.set(tabId, { ...existing, status: ev.status })
    }
    if (wsClient.authenticated) {
      wsClient.notify('tab.state', { ...ev, tabId })
    }
    sendResponse({ ok: true })
    return false
  }

  if (msg.type === MSG.ToolsList && tabId !== undefined) {
    const params = { ...(msg.payload as Omit<ToolsListParams, 'tabId'>), tabId }
    void (wsClient.authenticated ? Promise.resolve(true) : wsClient.connect())
      .then(() => wsClient.request<ToolsListResult>('tools.list', params))
      .then((res) => sendResponse({ ok: true, result: res }))
      .catch((err) => sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }))
    return true
  }

  if (msg.type === MSG.ToolsCall && tabId !== undefined) {
    const params = { ...(msg.payload as Omit<ToolCallParams, 'tabId'>), tabId }
    const keepalive = setInterval(() => {
      void chrome.storage.local.get('__dsh_keepalive').catch(() => undefined)
    }, 20_000)
    void (wsClient.authenticated ? Promise.resolve(true) : wsClient.connect())
      // Bounded above the content-side 360s guard and the 300s delegate_status wait cap.
      .then(() => wsClient.request<ToolCallResult>('tools.call', params, {
        timeoutMs: 420_000,
        // On the 420s background timeout, best-effort abort gateway-side so
        // the plugin cancels/disposes the underlying tool run (no orphans).
        abortOnTimeout: {
          method: 'tools.abort',
          params: {
            callId: params.callId,
            ...(params.targetSessionId ? { targetSessionId: params.targetSessionId } : {}),
          },
        },
      }))
      .then((res) => sendResponse({ ok: true, result: res }))
      .catch((err) => sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }))
      .finally(() => clearInterval(keepalive))
    return true
  }

  if (msg.type === MSG.ToolsAbort) {
    const params = msg.payload as ToolAbortParams
    void wsClient.request('tools.abort', params)
      .then((res) => sendResponse({ ok: true, result: res }))
      .catch((err) => sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }))
    return true
  }

  if (msg.type === MSG.Reconnect) {
    // Manual reconnect requested from the floating bar's status dot: tear down
    // any existing socket and hand control back to the client for a fresh handshake.
    void wsClient.reconnectNow()
      .then((ok) => sendResponse({ ok }))
      .catch((err) => sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }))
    return true
  }

  if (msg.type === MSG.WebTurnDone) {
    const payload = msg.payload as { runId?: string; result?: WebRunTurnResult }
    const runId = payload?.runId
    if (!runId) {
      sendResponse({ ok: false, error: 'missing runId' })
      return false
    }
    turnRouter.complete(runId, payload.result as WebRunTurnResult)
    sendResponse({ ok: true })
    return false
  }

  return false
})

chrome.alarms.create('dsh-ws-keepalive', { periodInMinutes: 1 })
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === 'dsh-ws-keepalive') {
    void wsClient.connect()
  }
})

void scanExistingHandshakeTabs()
void wsClient.connect()
