import { existsSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type {
  SessionSummary,
  SiteId,
  TabRegisterParams,
  TabStateEvent,
  TabUnregisterParams,
  WebAbortTurnParams,
  WebRunTurnParams,
  WebRunTurnResult,
} from '@dsh-web-agent/protocol'
import { LocalWsGateway } from './gateway.js'
import {
  buildHandshakeUrl,
  detectBrowserExecutable,
  launchIsolatedBrowser,
  type LaunchBrowserOptions,
} from './launcher.js'
import { TabPool } from './tab-pool.js'
import {
  attachToolBridge,
  type DshAgent,
  type DshApprovalService,
  type DshSandboxPolicyService,
  type DshSessionTitleService,
  type DshSkillsService,
  type DshSubagentRunner,
  type DshSystemPromptService,
  type DshToolRegistration,
  type DshToolsService,
} from './tool-bridge.js'
import {
  createWebAiSubagentProvider,
  type DshSubagentsService,
  type DshSubagentProvider,
} from './subagent.js'

export { LocalWsGateway } from './gateway.js'
export { TabPool } from './tab-pool.js'
export {
  buildHandshakeUrl,
  detectBrowserExecutable,
  launchIsolatedBrowser,
  type LaunchBrowserOptions,
} from './launcher.js'
export { attachToolBridge } from './tool-bridge.js'
export type { DshToolRegistration, DshToolsService, ToolBridgeOptions } from './tool-bridge.js'
export { createWebAiSubagentProvider } from './subagent.js'
export type {
  DshSubagentProvider,
  DshSubagentResult,
  DshSubagentRun,
  DshSubagentStartRequest,
  DshSubagentsService,
  WebSubagentOptions,
} from './subagent.js'

export interface WebAiBridgeConfig {
  readonly host?: string
  readonly port?: number
  readonly allowedOrigins?: readonly string[]
  readonly defaultTurnTimeoutMs?: number
  readonly defaultSite?: SiteId
  readonly subagentProviderName?: string
  readonly allowTools?: readonly string[]
  readonly denyTools?: readonly string[]
  readonly maxResultChars?: number
  readonly maxConcurrentPerSite?: number
  readonly leaseTimeoutMs?: number
  readonly newChatPerRun?: boolean
  readonly extensionDir?: string
  readonly profileDir?: string
  readonly browserExecutablePath?: string
}

export interface CordisLikeContext {
  readonly tools?: DshToolsService
  readonly subagents?: DshSubagentsService
  readonly agents?: {
    currentInitiator?(): DshAgent | undefined
    list?(): readonly DshAgent[]
    roots?(): readonly DshAgent[]
    get?(sessionId: string): DshAgent | undefined
  }
  get?(name: string): unknown
  effect(callback: () => void | (() => void | Promise<void>)): unknown
  logger?(name: string): { info(msg: string): void; warn(msg: string): void }
}

export interface WebAiBridgeService {
  readonly gateway: LocalWsGateway
  readonly tabs: TabPool
  readonly subagentProvider: DshSubagentProvider
  runWebTurn(
    params: Omit<WebRunTurnParams, 'tabId'>,
    signal: AbortSignal,
  ): Promise<WebRunTurnResult>
}

export const name = 'dsh-web-agent'
export const inject = ['tools', 'subagents', 'agents'] as const

/** Resolve the Agent that should authorize Direction A tool calls for one target session. */
function resolveAgentFromContext(ctx: CordisLikeContext, targetSessionId?: string): DshAgent | undefined {
  const agents = ctx.agents ?? (ctx.get?.('agents') as CordisLikeContext['agents'])
  if (!agents) return undefined
  if (targetSessionId) {
    try {
      const exact = agents.get?.(targetSessionId)
      if (exact) return exact
    } catch {
      // fall through to the active root
    }
  }
  try {
    const initiator = agents.currentInitiator?.()
    if (initiator) return initiator
  } catch {
    // ignore: no active initiator boundary
  }
  try {
    const list = [...(agents.list?.() ?? [])]
    if (list.length > 0) {
      // Prefer a non-child (root) agent; fall back to any live agent.
      const roots = list.filter((agent) => {
        const record = agent as unknown as Record<string, unknown>
        const parentId = record.parentId
        if (parentId !== undefined && parentId !== null) return false
        if (record.isRoot === false) return false
        return true
      })
      const pool = roots.length > 0 ? roots : list
      // Prefer a running session; otherwise the most recently created session
      // (then the most events). Never fall back to an old dormant session.
      const running = pool.filter((agent) => agent.status === 'running')
      const candidates = running.length > 0 ? running : pool
      const created = (agent: DshAgent): number => agent.session?.header?.createdAt ?? 0
      const seq = (agent: DshAgent): number => agent.session?.seq ?? 0
      let best = candidates[0]
      for (const agent of candidates.slice(1)) {
        if (created(agent) > created(best) || (created(agent) === created(best) && seq(agent) > seq(best))) {
          best = agent
        }
      }
      return best
    }
  } catch {
    // ignore: agent registry unavailable
  }
  return undefined
}

/** All live root Agents (bindable DSH sessions) from the registry. */
function listRootAgents(ctx: CordisLikeContext): readonly DshAgent[] {
  const agents = ctx.agents ?? (ctx.get?.('agents') as CordisLikeContext['agents'])
  if (!agents) return []
  try {
    if (typeof agents.roots === 'function') return agents.roots()
    const list = [...(agents.list?.() ?? [])]
    return list.filter((agent) => {
      const record = agent as unknown as Record<string, unknown>
      if (record.parentId !== undefined && record.parentId !== null) return false
      if (record.isRoot === false) return false
      return true
    })
  } catch {
    return []
  }
}

function summarizeSessions(ctx: CordisLikeContext): SessionSummary[] {
  const titleSvc = ctx.get?.('sessionTitle') as DshSessionTitleService | undefined
  return listRootAgents(ctx).map((agent) => {
    const summary: { sessionId: string; title?: string; cwd?: string; status?: string; seq?: number } = { sessionId: agent.id }
    let title: string | undefined
    try {
      const t = titleSvc?.get(agent.session)?.title
      if (typeof t === 'string' && t.trim()) title = t.trim()
    } catch {
      title = undefined
    }
    if (title !== undefined) summary.title = title
    const cwd = agent.session?.header?.cwd
    if (cwd !== undefined) summary.cwd = cwd
    if (agent.status !== undefined) summary.status = agent.status
    if (typeof agent.session?.seq === 'number') summary.seq = agent.session.seq
    return summary
  })
}

const HERE = dirname(fileURLToPath(import.meta.url))

function resolveExtensionDir(explicit?: string, configured?: string): string {
  if (explicit) return resolve(explicit)
  const sibling = resolve(HERE, '../../browser-extension')
  if (existsSync(resolve(sibling, 'manifest.json'))) return sibling
  if (configured) return resolve(configured)
  return sibling
}

export function apply(ctx: CordisLikeContext, config: WebAiBridgeConfig = {}): WebAiBridgeService {
  const log = ctx.logger?.('web-ai-bridge')
  const gateway = new LocalWsGateway({
    host: config.host ?? '127.0.0.1',
    port: config.port ?? 0,
    allowedOrigins: config.allowedOrigins,
  })
  const tabs = new TabPool({
    maxConcurrentPerSite: config.maxConcurrentPerSite,
    leaseTimeoutMs: config.leaseTimeoutMs,
  })
  // Last DSH session each browser tab bound to (by numeric tabId).
  const boundSessionByTab = new Map<number, string>()

  // Resolve the DSH subagents service robustly: Cordis mounts it as `subagents`,
  // but in some host compositions only ctx.get('subagents') resolves it.
  const resolveSubagents = (): DshSubagentRunner | undefined =>
    (ctx.subagents ?? ctx.get?.('subagents')) as DshSubagentRunner | undefined
  const subagentsRaw = (ctx.subagents ?? ctx.get?.('subagents')) as
    | (DshSubagentsService & DshSubagentRunner)
    | undefined

  const unregRegister = gateway.handle<TabRegisterParams, { ok: true }>(
    'tab.register',
    ({ tab }, clientId) => {
      tabs.register(clientId, tab)
      return { ok: true }
    },
  )

  const unregUnregister = gateway.handle<TabUnregisterParams, { ok: true }>(
    'tab.unregister',
    ({ tabId }, clientId) => {
      tabs.unregister(clientId, tabId)
      return { ok: true }
    },
  )

  const unregTabState = gateway.onEvent<TabStateEvent>('tab.state', (ev, clientId) => {
    tabs.updateStatus(clientId, ev.tabId, ev.status)
  })

  const unregDisconnect = gateway.onDisconnect((clientId) => {
    tabs.unregisterClient(clientId)
  })

  const denyTools = Array.from(
    new Set([
      ...(config.denyTools ?? []),
      // Never allow top-level run_code from web AI sessions: it corrupts the DSH
      // session log when dispatched on an idle agent. Internal tools go via dsh_delegate.
      'run_code',
      'web_ai_launch',
      'web_ai_status',
      'web_ai_subagent',
      'subagent',
      'subagent_fork',
      'wait_agent',
    ]),
  )
  const unregToolBridge = ctx.tools
    ? attachToolBridge(gateway, ctx.tools, {
        allowTools: config.allowTools,
        denyTools,
        maxResultChars: config.maxResultChars,
        getAgent: () => resolveAgentFromContext(ctx),
        listAgents: () => listRootAgents(ctx),
        getAgentById: (sessionId) => resolveAgentFromContext(ctx, sessionId),
        onSessionBound: (_clientId, tabId, sessionId) => {
          boundSessionByTab.set(tabId, sessionId)
        },
        sessionTitle: ctx.get?.('sessionTitle') as DshSessionTitleService | undefined,
        subagents: subagentsRaw,
        getSubagents: resolveSubagents,
        isolatedProviderExclude: [config.subagentProviderName ?? 'web-ai'],
        skills: ctx.get?.('skills') as DshSkillsService | undefined,
        sandboxPolicy: ctx.get?.('sandboxPolicy') as DshSandboxPolicyService | undefined,
        approval: ctx.get?.('approval') as DshApprovalService | undefined,
        systemPrompt: ctx.get?.('systemPrompt') as DshSystemPromptService | undefined,
      })
    : () => undefined

  const runWebTurn: WebAiBridgeService['runWebTurn'] = async (params, signal) => {
    const lease = await tabs.acquire(params.siteId, signal)
    const timeoutMs = params.timeoutMs ?? config.defaultTurnTimeoutMs ?? 180_000
    const onAbort = () => {
      const abortPayload: WebAbortTurnParams = {
        runId: params.runId,
        tabId: lease.tab.tabId,
      }
      void gateway.request('web.abort_turn', abortPayload).catch(() => undefined)
    }
    signal.addEventListener('abort', onAbort, { once: true })

    try {
      return await gateway.request<WebRunTurnParams, WebRunTurnResult>(
        'web.run_turn',
        { ...params, tabId: lease.tab.tabId, timeoutMs },
        { timeoutMs: timeoutMs + 10_000, signal },
      )
    } finally {
      signal.removeEventListener('abort', onAbort)
      lease.release()
    }
  }

  const subagentProvider = createWebAiSubagentProvider(
    { runWebTurn },
    {
      providerName: config.subagentProviderName ?? 'web-ai',
      defaultSite: config.defaultSite ?? 'gemini',
      newChatPerRun: config.newChatPerRun ?? false,
    },
  )

  const unregSubagent = subagentsRaw?.registerProvider
    ? subagentsRaw.registerProvider(subagentProvider)
    : () => undefined

  const getBridgeStatus = () => {
    const addr = gateway.address
    return {
      gatewayUrl: addr ? `ws://${addr.host}:${addr.port}` : '',
      connectedClients: gateway.connectedClients,
      defaultSessionId: resolveAgentFromContext(ctx)?.id ?? '',
      tabs: tabs.list().map((t) => ({
        tabId: t.tabId,
        siteId: t.siteId,
        url: t.url,
        status: t.status,
        boundSessionId: boundSessionByTab.get(t.tabId) ?? resolveAgentFromContext(ctx)?.id ?? '',
      })),
      sessions: summarizeSessions(ctx),
    }
  }

  const performLaunch = async (args: {
    site?: SiteId
    targetUrl?: string
    extensionDir?: string
    newTab?: boolean
    targetSessionId?: string
  }) => {
    const site: SiteId = args.site ?? config.defaultSite ?? 'gemini'
    const { host, port } = await gateway.start()
    const extensionDir = resolveExtensionDir(args.extensionDir, config.extensionDir)
    const gatewayUrl = `ws://${host}:${port}`

    // Reuse an already-connected extension instead of spawning another Edge
    // process. On Windows a second --load-extension can be ignored or corrupt
    // the profile's extension index when an instance is already alive.
    if (gateway.connectedClients.length > 0) {
      try {
        // Force a NEW tab (and pre-bind a DSH session) instead of reusing.
        if (args.newTab === true) {
          await gateway.request<
            { siteId: SiteId; targetUrl?: string; newTab: true; targetSessionId?: string },
            { ok: boolean; tabId?: number }
          >(
            'tab.focus',
            {
              siteId: site,
              targetUrl: args.targetUrl,
              newTab: true,
              ...(args.targetSessionId ? { targetSessionId: args.targetSessionId } : {}),
            },
            { timeoutMs: 10_000 },
          )
          return {
            status: 'reused',
            site,
            gatewayUrl,
            handshakeUrl: '',
            extensionDir,
            newTab: true,
            ...(args.targetSessionId ? { targetSessionId: args.targetSessionId } : {}),
          }
        }
        const existingTab = !args.targetUrl
          ? tabs.list().find((t) => t.siteId === site)
          : undefined
        if (existingTab) {
          await gateway.request<{ tabId: number }, { ok: boolean }>(
            'tab.focus',
            { tabId: existingTab.tabId },
            { timeoutMs: 10_000 },
          )
        } else {
          await gateway.request<{ siteId: SiteId; url?: string; active: boolean }, { tabId: number }>(
            'tab.open',
            { siteId: site, url: args.targetUrl, active: true },
            { timeoutMs: 10_000 },
          )
        }
        return {
          status: 'reused',
          site,
          gatewayUrl,
          handshakeUrl: '',
          extensionDir,
        }
      } catch (err) {
        log?.warn?.(
          `reuse existing extension failed, launching a new browser: ${
            err instanceof Error ? err.message : String(err)
          }`,
        )
      }
    }

    // Always mint a fresh one-time pairing token for a new browser launch so
    // clearing the extension cache / reopening the profile neither needs a
    // DSH plugin restart nor reuses an already-consumed token.
    const handshakeToken = gateway.mintHandshakeToken()
    const handshakeUrl = buildHandshakeUrl({
      gatewayPort: port,
      handshakeToken,
      site,
      targetUrl: args.targetUrl,
    })
    launchIsolatedBrowser({
      gatewayPort: port,
      handshakeToken,
      extensionDir,
      site,
      targetUrl: args.targetUrl,
      profileDir: config.profileDir,
      executablePath: config.browserExecutablePath,
    })
    return {
      status: 'launched',
      site,
      gatewayUrl,
      handshakeUrl,
      extensionDir,
    }
  }

  gateway.setHttpApiHandler(async (req, res, url) => {
    if (req.method === 'GET' && url.pathname === '/api/status') {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify(getBridgeStatus()))
      return true
    }
    if (req.method === 'POST' && url.pathname === '/api/launch') {
      const chunks: Buffer[] = []
      for await (const chunk of req) {
        chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk)
      }
      let body: { site?: SiteId; targetUrl?: string; newTab?: boolean; targetSessionId?: string } = {}
      try {
        const raw = Buffer.concat(chunks).toString('utf8').trim()
        if (raw) body = JSON.parse(raw) as { site?: SiteId; targetUrl?: string; newTab?: boolean; targetSessionId?: string }
      } catch {
        res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ error: 'Invalid JSON body' }))
        return true
      }
      const result = await performLaunch(body)
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify(result))
      return true
    }
    return false
  })

  const registeredToolDisposers: Array<() => void> = []
  if (ctx.tools?.register) {
    const launchTool: DshToolRegistration = {
      name: 'web_ai_launch',
      description:
        'Launch an isolated Edge/Chrome browser profile with the DSH Web Agent extension loaded and automatically pair it with this DSH session for Gemini, ChatGPT, DeepSeek, or Claude.',
      parameters: {
        type: 'object',
        properties: {
          site: {
            type: 'string',
            description: 'Target AI web site id (gemini, chatgpt, deepseek, claude). Defaults to gemini.',
          },
          targetUrl: {
            type: 'string',
            description: 'Optional explicit URL to open after handshake.',
          },
          extensionDir: {
            type: 'string',
            description: 'Optional path to the unpacked browser-extension directory.',
          },
        },
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            status: { type: 'string' },
            site: { type: 'string' },
            gatewayUrl: { type: 'string' },
            handshakeUrl: { type: 'string' },
            extensionDir: { type: 'string' },
          },
          required: ['status', 'site', 'gatewayUrl', 'handshakeUrl', 'extensionDir'],
        },
        render(_args, value) {
          return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
        },
      },
      async execute(rawArgs) {
        const args = (rawArgs ?? {}) as {
          site?: SiteId
          targetUrl?: string
          extensionDir?: string
        }
        return await performLaunch(args)
      },
    }

    const statusTool: DshToolRegistration = {
      name: 'web_ai_status',
      description:
        'Inspect the DSH Web Agent gateway status, connected browser extensions, and registered AI web tabs.',
      parameters: {
        type: 'object',
        properties: {},
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            gatewayUrl: { type: 'string' },
            connectedClients: { type: 'array', items: { type: 'string' } },
            tabs: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  tabId: { type: 'number' },
                  siteId: { type: 'string' },
                  url: { type: 'string' },
                  status: { type: 'string' },
                },
                required: ['tabId', 'siteId', 'url', 'status'],
              },
            },
          },
          required: ['gatewayUrl', 'connectedClients', 'tabs'],
        },
        render(_args, value) {
          return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
        },
      },
      async execute() {
        return getBridgeStatus()
      },
    }

    registeredToolDisposers.push(ctx.tools.register(launchTool))
    registeredToolDisposers.push(ctx.tools.register(statusTool))
  }

  ctx.effect(() => {
    void gateway.start().then(({ host, port }) => {
      log?.info(`Web AI bridge listening on ws://${host}:${port}`)
    })
    return async () => {
      for (const dispose of registeredToolDisposers) dispose()
      unregSubagent()
      unregToolBridge()
      unregRegister()
      unregUnregister()
      unregTabState()
      unregDisconnect()
      tabs.clear()
      await gateway.stop()
    }
  })

  return {
    gateway,
    tabs,
    subagentProvider,
    runWebTurn,
  }
}
