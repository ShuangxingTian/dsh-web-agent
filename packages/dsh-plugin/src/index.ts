import { existsSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type {
  SessionSummary,
  SiteId,
  TabRegisterParams,
  TabStateEvent,
  TabUnregisterParams,
} from '@dsh-web-agent/protocol'
import { LocalWsGateway } from './transport/gateway.js'
import {
  buildHandshakeUrl,
  detectBrowserExecutable,
  launchIsolatedBrowser,
  type LaunchBrowserOptions,
} from './transport/launcher.js'
import { TabPool } from './transport/tab-pool.js'
import { attachToolBridge } from './bridge/index.js'
import {
  createGatewayWebTurnRunner,
  createWebAiSubagentProvider,
  type WebTurnRunner,
} from './bridge/web-subagent.js'
import type {
  DshAgent,
  DshApprovalService,
  DshSandboxPolicyService,
  DshSessionTitleService,
  DshSkillsService,
  DshSubagentProvider,
  DshSubagentRunner,
  DshSystemPromptService,
  DshToolRegistration,
  DshToolsService,
} from './compat/types.js'
import {
  createLogger,
  getSubagents,
  inspectHostCapabilities,
  listRootAgents as compatListRootAgents,
  registerEffect,
  registerSubagentProvider,
  registerTool,
  resolveActiveAgent,
  resolveService,
  summarizeSessions as compatSummarizeSessions,
} from './compat/index.js'

export { LocalWsGateway } from './transport/gateway.js'
export { TabPool } from './transport/tab-pool.js'
export {
  buildHandshakeUrl,
  detectBrowserExecutable,
  launchIsolatedBrowser,
  type LaunchBrowserOptions,
} from './transport/launcher.js'
export { attachToolBridge, registerToolBridge } from './bridge/index.js'
export type { ToolBridgeOptions } from './bridge/index.js'
export type { DshToolRegistration, DshToolsService } from './compat/types.js'

export interface WebAiBridgeConfig {
  readonly host?: string
  readonly port?: number
  readonly allowedOrigins?: readonly string[]
  readonly defaultTurnTimeoutMs?: number
  readonly defaultSite?: SiteId
  readonly subagentProviderName?: string
  readonly newChatPerRun?: boolean
  readonly allowTools?: readonly string[]
  readonly denyTools?: readonly string[]
  readonly maxResultChars?: number
  readonly maxConcurrentPerSite?: number
  readonly leaseTimeoutMs?: number
  readonly extensionDir?: string
  readonly profileDir?: string
  readonly browserExecutablePath?: string
}

export interface CordisLikeContext {
  readonly tools?: DshToolsService
  readonly subagents?: DshSubagentRunner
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
  runWebTurn: WebTurnRunner['runWebTurn']
}

export const name = 'dsh-web-agent'
export const inject = ['tools', 'subagents', 'agents'] as const

/** Resolve the Agent that should authorize Direction A tool calls for one target session. */
function resolveAgentFromContext(ctx: CordisLikeContext, targetSessionId?: string): DshAgent | undefined {
  return resolveActiveAgent(ctx, targetSessionId)
}

/** All live root Agents (bindable DSH sessions) from the registry. */
function listRootAgents(ctx: CordisLikeContext): readonly DshAgent[] {
  return compatListRootAgents(ctx)
}

function summarizeSessions(ctx: CordisLikeContext): SessionSummary[] {
  return compatSummarizeSessions(ctx, resolveService<DshSessionTitleService>(ctx, 'sessionTitle'))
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
  const log = createLogger(ctx, 'web-ai-bridge')
  try {
    log.info('host capabilities: ' + JSON.stringify(inspectHostCapabilities(ctx)))
  } catch {
    // diagnostics are best-effort
  }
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

  // All DSH service access goes through compat/ (ctx[name] ?? ctx.get(name)).
  const toolsService = resolveService<DshToolsService>(ctx, 'tools')
  const subagentsRaw = getSubagents(ctx).service as unknown as DshSubagentRunner | undefined
  const resolveSubagents = (): DshSubagentRunner | undefined => getSubagents(ctx).service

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
  const unregToolBridge = toolsService
    ? attachToolBridge(gateway, toolsService, {
        allowTools: config.allowTools,
        denyTools,
        maxResultChars: config.maxResultChars,
        getAgent: () => resolveAgentFromContext(ctx),
        listAgents: () => listRootAgents(ctx),
        getAgentById: (sessionId) => resolveAgentFromContext(ctx, sessionId),
        onSessionBound: (clientId, tabId, sessionId) => {
          tabs.setTabBoundSession(clientId, tabId, sessionId)
        },
        sessionTitle: resolveService<DshSessionTitleService>(ctx, 'sessionTitle'),
        subagents: subagentsRaw,
        getSubagents: resolveSubagents,
        isolatedProviderExclude: ['web-ai'],
        skills: resolveService<DshSkillsService>(ctx, 'skills'),
        sandboxPolicy: resolveService<DshSandboxPolicyService>(ctx, 'sandboxPolicy'),
        approval: resolveService<DshApprovalService>(ctx, 'approval'),
        systemPrompt: resolveService<DshSystemPromptService>(ctx, 'systemPrompt'),
        // Compat preset / PTC-runtime / turn-boundary detection resolves
        // agentPresets, ptcRuntime and agents lazily from the live host ctx.
        hostContext: ctx,
      })
    : () => undefined

  const webTurnRunner = createGatewayWebTurnRunner({
    gateway,
    tabs,
    defaultTimeoutMs: config.defaultTurnTimeoutMs,
  })
  const subagentProvider = createWebAiSubagentProvider(webTurnRunner, {
    tabs,
    providerName: config.subagentProviderName ?? 'web-ai',
    defaultSite: config.defaultSite ?? 'gemini',
    newChatPerRun: config.newChatPerRun ?? false,
  })
  const unregSubagent = registerSubagentProvider(getSubagents(ctx), subagentProvider)

  const getBridgeStatus = () => {
    const addr = gateway.address
    const defaultSessionId = resolveAgentFromContext(ctx)?.id ?? ''
    return {
      gatewayUrl: addr ? `ws://${addr.host}:${addr.port}` : '',
      connectedClients: gateway.connectedClients,
      defaultSessionId,
      tabs: tabs.list().map((t) => {
        const boundSessionId = t.clientId ? (tabs.getBoundSessionId(t.clientId, t.tabId) ?? null) : null
        return {
          tabId: t.tabId,
          siteId: t.siteId,
          url: t.url,
          status: t.status,
          clientId: t.clientId ?? null,
          boundSessionId,
          effectiveSessionId: boundSessionId ?? defaultSessionId,
          pageStatus: t.status,
          leased: t.clientId ? tabs.isLocked(t.clientId, t.tabId) : false,
        }
      }),
      waiters: tabs.getWaiterSummary(),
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
        // Route to the client that owns a tab for this site when known, so
        // multi-client setups never send tab operations to the wrong browser.
        const siteTab = tabs.list().find((t) => t.siteId === site)
        const routeClientId = siteTab?.clientId ?? gateway.connectedClients[0]
        // Force a NEW tab (and pre-bind a DSH session) instead of reusing.
        if (args.newTab === true) {
          const opened = await gateway.request<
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
            { clientId: routeClientId, timeoutMs: 10_000 },
          )
          if (args.targetSessionId && opened.tabId !== undefined) {
            tabs.setTabBoundSession(routeClientId, opened.tabId, args.targetSessionId)
          }
          return {
            status: 'opened',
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
          const existingClientId = existingTab.clientId ?? routeClientId
          await gateway.request<{ tabId: number }, { ok: boolean }>(
            'tab.focus',
            { tabId: existingTab.tabId },
            { clientId: existingClientId, timeoutMs: 10_000 },
          )
          const existingBound = tabs.getBoundSessionId(existingClientId, existingTab.tabId)
          if (args.targetSessionId) {
            tabs.setTabBoundSession(existingClientId, existingTab.tabId, args.targetSessionId)
          }
          const warning =
            existingTab.status === 'busy'
              ? 'reused tab is busy (page status: busy); a delegation may wait, fail fast (TAB_BUSY), or be steered/queued'
              : existingBound && args.targetSessionId && existingBound !== args.targetSessionId
                ? 'reused tab was bound to a different session; binding updated to targetSessionId'
                : undefined
          return {
            status: 'reused',
            site,
            gatewayUrl,
            handshakeUrl: '',
            extensionDir,
            ...(warning ? { warning } : {}),
          }
        }
        const openedTab = await gateway.request<{ siteId: SiteId; url?: string; active: boolean }, { tabId: number }>(
          'tab.open',
          { siteId: site, url: args.targetUrl, active: true },
          { clientId: routeClientId, timeoutMs: 10_000 },
        )
        if (args.targetSessionId && openedTab.tabId !== undefined) {
          tabs.setTabBoundSession(routeClientId, openedTab.tabId, args.targetSessionId)
        }
        return {
          status: 'opened',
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
      status: 'opened',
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
  if (toolsService?.register) {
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
          newTab: {
            type: 'boolean',
            description: 'Force opening a NEW tab (status "opened") instead of reusing an existing one; optionally pre-bound via targetSessionId.',
          },
          targetSessionId: {
            type: 'string',
            description: 'Optional DSH session id to bind the opened/reused tab to.',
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
            warning: { type: 'string' },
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
          newTab?: boolean
          targetSessionId?: string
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

    registeredToolDisposers.push(registerTool(toolsService, launchTool))
    registeredToolDisposers.push(registerTool(toolsService, statusTool))
  }
  registerEffect(ctx, () => {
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
    runWebTurn: webTurnRunner.runWebTurn,
  }
}
