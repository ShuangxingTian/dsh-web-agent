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
import type {
  DshAgent,
  DshApprovalService,
  DshSandboxPolicyService,
  DshSessionTitleService,
  DshSkillsService,
  DshSubagentRunner,
  DshSystemPromptService,
  DshToolsService,
} from './compat/types.js'
import {
  createLogger,
  getSubagents,
  inspectHostCapabilities,
  listRootAgents as compatListRootAgents,
  registerEffect,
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
  readonly defaultSite?: SiteId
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
  const boundSessionByTab = new Map<number, string>()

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
        onSessionBound: (_clientId, tabId, sessionId) => {
          boundSessionByTab.set(tabId, sessionId)
        },
        sessionTitle: resolveService<DshSessionTitleService>(ctx, 'sessionTitle'),
        subagents: subagentsRaw,
        getSubagents: resolveSubagents,
        isolatedProviderExclude: ['web-ai'],
        skills: resolveService<DshSkillsService>(ctx, 'skills'),
        sandboxPolicy: resolveService<DshSandboxPolicyService>(ctx, 'sandboxPolicy'),
        approval: resolveService<DshApprovalService>(ctx, 'approval'),
        systemPrompt: resolveService<DshSystemPromptService>(ctx, 'systemPrompt'),
      })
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

  registerEffect(ctx, () => {
    void gateway.start().then(({ host, port }) => {
      log?.info(`Web AI bridge listening on ws://${host}:${port}`)
    })
    return async () => {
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
  }
}
