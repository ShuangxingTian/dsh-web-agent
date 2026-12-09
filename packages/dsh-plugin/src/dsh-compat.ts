/**
 * DSH host capability compatibility layer.
 *
 * All access to DSH host interfaces / non-interface conventions goes through
 * this module: runtime feature detection + shape normalization keep the plugin
 * working across DSH versions (e.g. subagents 'start' vs 'startActivation').
 */

import type { SessionSummary } from '@dsh-web-agent/protocol'
import type {
  DshAgent,
  DshApprovalService,
  DshContentBlock,
  DshSandboxPolicyService,
  DshSessionEventLike,
  DshSessionTitleService,
  DshSkillDefinition,
  DshSkillLookupOptions,
  DshSkillSummary,
  DshSkillsService,
  DshSubagentActivationSpec,
  DshSubagentRunner,
  DshSubagentRunnerProvider,
  DshSubagentRunnerRun,
  DshSystemPromptService,
  DshToolBatchEntry,
  DshToolDefinition,
  DshToolRegistration,
  DshToolsService,
} from './tool-bridge.js'
import type { DshSubagentProvider } from './subagent.js'

// ---------------------------------------------------------------------------
// Cordis service resolution / lifecycle / logging
// ---------------------------------------------------------------------------

export interface CompatLogger {
  info(msg: string): void
  warn(msg: string): void
}

/** Resolve a Cordis service by property first, then ctx.get(name). */
export function resolveService<T = unknown>(ctx: unknown, name: string): T | undefined {
  if (!ctx || typeof ctx !== 'object') return undefined
  const rec = ctx as Record<string, unknown> & { get?: (key: string) => unknown }
  try {
    const direct = rec[name]
    if (direct !== undefined) return direct as T
  } catch {
    // proxy may reject unknown properties; fall through to get()
  }
  try {
    const viaGet = rec.get?.(name)
    if (viaGet !== undefined) return viaGet as T
  } catch {
    // ignore
  }
  return undefined
}

/** Safe logger that never throws when the host logger is absent/broken. */
export function createLogger(ctx: unknown, name: string): CompatLogger {
  const rec = ctx as { logger?: (n: string) => CompatLogger | undefined }
  let target: CompatLogger | undefined
  try {
    target = rec.logger?.(name)
  } catch {
    target = undefined
  }
  return {
    info: (msg: string): void => {
      try {
        target?.info(msg)
      } catch {
        // ignore
      }
    },
    warn: (msg: string): void => {
      try {
        target?.warn(msg)
      } catch {
        // ignore
      }
    },
  }
}

/** Register a Cordis effect (lifecycle) callback if the host supports it. */
export function registerEffect(
  ctx: unknown,
  callback: () => void | (() => void | Promise<void>),
): unknown {
  const rec = ctx as { effect?: (cb: () => void | (() => void | Promise<void>)) => unknown }
  try {
    return rec.effect?.(callback)
  } catch {
    return undefined
  }
}

// ---------------------------------------------------------------------------
// Agent / Session reads
// ---------------------------------------------------------------------------

interface AgentRegistryLike {
  currentInitiator?(): DshAgent | undefined
  list?(): readonly DshAgent[]
  roots?(): readonly DshAgent[]
  get?(sessionId: string): DshAgent | undefined
}

export function getAgentRegistry(ctx: unknown): AgentRegistryLike | undefined {
  return resolveService<AgentRegistryLike>(ctx, 'agents')
}

export function agentId(agent: DshAgent): string {
  return agent.id
}

export function agentStatus(agent: DshAgent): 'idle' | 'running' | undefined {
  return agent.status
}

export function agentIsRunning(agent: DshAgent): boolean {
  return agent.status === 'running'
}

export function sessionIdOf(agent: DshAgent): string {
  return agent.session?.id ?? agent.id
}

export function sessionSeq(agent: DshAgent): number | undefined {
  return agent.session?.seq
}

export function sessionCwd(agent: DshAgent): string | undefined {
  return agent.session?.header?.cwd
}

export function sessionCreatedAt(agent: DshAgent): number {
  return agent.session?.header?.createdAt ?? 0
}

export function snapshotEvents(agent: DshAgent): readonly DshSessionEventLike[] {
  try {
    return agent.session?.snapshotEvents?.() ?? []
  } catch {
    return []
  }
}

function isRootAgent(agent: DshAgent): boolean {
  const record = agent as unknown as Record<string, unknown>
  if (record.parentId !== undefined && record.parentId !== null) return false
  if (record.isRoot === false) return false
  return true
}

function safeAgentList(registry: AgentRegistryLike | undefined): DshAgent[] {
  try {
    return [...(registry?.list?.() ?? [])]
  } catch {
    return []
  }
}

/** All live top-level Agents (bindable DSH sessions). */
export function listRootAgents(ctx: unknown): readonly DshAgent[] {
  const registry = getAgentRegistry(ctx)
  if (!registry) return []
  try {
    if (typeof registry.roots === 'function') return registry.roots()
  } catch {
    // fall through
  }
  return safeAgentList(registry).filter(isRootAgent)
}

/**
 * Resolve the active root Agent for one target session (or the most active
 * root when omitted). Uses runtime feature detection only.
 */
export function resolveActiveAgent(ctx: unknown, targetSessionId?: string): DshAgent | undefined {
  const registry = getAgentRegistry(ctx)
  if (!registry) return undefined
  if (targetSessionId) {
    try {
      const exact = registry.get?.(targetSessionId)
      if (exact) return exact
    } catch {
      // fall through
    }
  }
  try {
    const initiator = registry.currentInitiator?.()
    if (initiator) return initiator
  } catch {
    // ignore
  }
  const list = safeAgentList(registry)
  if (list.length === 0) return undefined
  const roots = list.filter(isRootAgent)
  const pool = roots.length > 0 ? roots : list
  const running = pool.filter((agent) => agent.status === 'running')
  const candidates = running.length > 0 ? running : pool
  let best = candidates[0]
  for (const agent of candidates.slice(1)) {
    if (
      sessionCreatedAt(agent) > sessionCreatedAt(best)
      || (sessionCreatedAt(agent) === sessionCreatedAt(best) && (sessionSeq(agent) ?? 0) > (sessionSeq(best) ?? 0))
    ) {
      best = agent
    }
  }
  return best
}

/** Project one Agent into the wire SessionSummary shape. */
export function toSessionSummary(agent: DshAgent, title?: string): SessionSummary {
  const summary: { sessionId: string; title?: string; cwd?: string; status?: string; seq?: number } = {
    sessionId: agent.id,
  }
  if (title) summary.title = title
  const cwd = sessionCwd(agent)
  if (cwd !== undefined) summary.cwd = cwd
  if (agent.status !== undefined) summary.status = agent.status
  if (typeof agent.session?.seq === 'number') summary.seq = agent.session.seq
  return summary
}

export function summarizeSessions(ctx: unknown, titleService?: DshSessionTitleService): SessionSummary[] {
  return listRootAgents(ctx).map((agent) => toSessionSummary(agent, titleOfSession(titleService, agent.session)))
}

// ---------------------------------------------------------------------------
// Agent execution / real cancellation
// ---------------------------------------------------------------------------

export function canFollowup(agent: DshAgent): boolean {
  return typeof agent.followup === 'function'
}

export function canAwaitIdle(agent: DshAgent): boolean {
  return typeof agent.whenIdle === 'function'
}

export function followupAgent(
  agent: DshAgent,
  message: {
    readonly id: string
    readonly role: 'user'
    readonly content: readonly DshContentBlock[]
    readonly source: { readonly kind: string }
  },
): boolean {
  if (typeof agent.followup !== 'function') return false
  agent.followup(message)
  return true
}

/** Wait for agent quiescence, polling status when whenIdle is unavailable. */
export function whenAgentIdle(agent: DshAgent): Promise<void> {
  if (typeof agent.whenIdle === 'function') return agent.whenIdle()
  return new Promise<void>((resolve) => {
    const tick = (): void => {
      if (agent.status !== 'running') resolve()
      else setTimeout(tick, 100)
    }
    tick()
  })
}

export interface CancelResult {
  readonly ok: boolean
  readonly code?: 'NO_ABORT_API' | 'ABORT_FAILED' | 'ABORT_TIMEOUT'
  readonly message?: string
}

/** Best-effort immediate cancellation without waiting (for teardown paths). */
export function tryCancelAgentSync(agent: DshAgent): boolean {
  const rec = agent as unknown as Record<string, unknown>
  try {
    if (typeof agent.cancel === 'function') {
      agent.cancel({ kind: 'user' }, { keepInbox: true })
      return true
    }
    for (const method of ['abort', 'interrupt', 'stop'] as const) {
      const fn = rec[method]
      if (typeof fn === 'function') {
        ;(fn as () => void).call(agent)
        return true
      }
    }
  } catch {
    // ignore
  }
  return false
}

/**
 * Really abort the host Agent's active turn/tool loop and wait until it leaves
 * 'running'. Never fakes success: missing API => NO_ABORT_API, timeout =>
 * ABORT_TIMEOUT.
 */
export async function cancelAgent(agent: DshAgent, timeoutMs = 8000): Promise<CancelResult> {
  if (agent.status !== 'running') return { ok: true }
  const rec = agent as unknown as Record<string, unknown>
  let invoked = false
  try {
    if (typeof agent.cancel === 'function') {
      agent.cancel({ kind: 'user' }, { keepInbox: true })
      invoked = true
    } else if (typeof rec.abort === 'function') {
      ;(rec.abort as () => void).call(agent)
      invoked = true
    } else if (typeof rec.interrupt === 'function') {
      ;(rec.interrupt as () => void).call(agent)
      invoked = true
    } else if (typeof rec.stop === 'function') {
      ;(rec.stop as () => void).call(agent)
      invoked = true
    }
  } catch (err) {
    return {
      ok: false,
      code: 'ABORT_FAILED',
      message: 'ABORT_FAILED: ' + (err instanceof Error ? err.message : String(err)),
    }
  }
  if (!invoked) {
    return {
      ok: false,
      code: 'NO_ABORT_API',
      message: 'NO_ABORT_API: this DSH Agent exposes no cancel()/abort()/interrupt()/stop() API',
    }
  }
  const deadline = Date.now() + timeoutMs
  while (agent.status === 'running' && Date.now() < deadline) {
    if (typeof agent.whenIdle === 'function') {
      const remaining = Math.max(1, deadline - Date.now())
      try {
        await Promise.race([
          agent.whenIdle(),
          new Promise<void>((resolve) => setTimeout(resolve, remaining)),
        ])
      } catch {
        // keep polling status
      }
    } else {
      await new Promise<void>((resolve) => setTimeout(resolve, 50))
    }
  }
  if (agent.status === 'running') {
    return {
      ok: false,
      code: 'ABORT_TIMEOUT',
      message: 'ABORT_TIMEOUT: agent stayed running after cancel()',
    }
  }
  return { ok: true }
}

// ---------------------------------------------------------------------------
// Session events / content blocks
// ---------------------------------------------------------------------------

export interface NormalizedAssistantEvent {
  readonly seq?: number
  readonly type: string
  readonly blocks?: readonly DshContentBlock[]
  readonly streamText?: string
}

/** Subscribe to one Agent's 'session/event'; returns an unsubscribe fn. */
export function subscribeSessionEvents(
  agent: DshAgent,
  listener: (event: DshSessionEventLike) => void,
): () => void {
  const on = agent.ctx?.on
  if (typeof on !== 'function') return () => {}
  try {
    const unsubscribe = on('session/event', (session: unknown, event: unknown) => {
      if (agent.session && session !== agent.session) return
      listener(event as DshSessionEventLike)
    })
    return typeof unsubscribe === 'function' ? unsubscribe : () => {}
  } catch {
    return () => {}
  }
}

export function isAssistantEvent(event: DshSessionEventLike): boolean {
  return event.type === 'assistant/message' || event.type === 'assistant/attempt'
}

export function assistantMessageBlocks(
  event: DshSessionEventLike,
): readonly DshContentBlock[] | undefined {
  const blocks = event.data?.message?.content
  return Array.isArray(blocks) && blocks.length > 0 ? blocks : undefined
}

/** Extract assistant stream text, excluding reasoning/thinking chunks. */
export function assistantStreamText(event: DshSessionEventLike): string {
  const stream = event.data?.stream
  if (!Array.isArray(stream)) return ''
  const parts: string[] = []
  for (const chunk of stream) {
    if (typeof chunk?.text === 'string' && chunk.type !== 'reasoning' && chunk.type !== 'thinking') {
      parts.push(chunk.text)
    } else if (typeof chunk?.delta === 'string' && chunk.type !== 'reasoning' && chunk.type !== 'thinking') {
      parts.push(chunk.delta)
    }
  }
  return parts.join('')
}

/** Flatten content blocks; unknown / spilled blocks are JSON-stringified. */
export function flattenBlocks(blocks: readonly DshContentBlock[]): string {
  return blocks
    .map((block) => (typeof block.text === 'string' ? block.text : JSON.stringify(block)))
    .join('\n')
}

// ---------------------------------------------------------------------------
// Tools service
// ---------------------------------------------------------------------------

export function listToolDefinitions(
  tools: DshToolsService,
  agent: DshAgent | undefined,
): readonly DshToolDefinition[] {
  const obj = tools as unknown as Record<string, unknown>
  for (const method of ['definitions', 'schemas', 'getAll'] as const) {
    if (typeof obj[method] === 'function') {
      return (obj[method] as (scope?: unknown) => readonly DshToolDefinition[]).call(tools, agent)
    }
  }
  throw new Error('Unsupported ctx.tools listing API: expected definitions, schemas, or getAll')
}

export function executeTools(
  tools: DshToolsService,
  input: {
    readonly calls: readonly {
      readonly type: 'tool-call'
      readonly id: string
      readonly name: string
      readonly arguments: string
    }[]
    readonly agent?: DshAgent
    readonly signal: AbortSignal
  },
): Promise<{ readonly results: readonly DshToolBatchEntry[] }> {
  if (typeof tools.execute !== 'function') {
    return Promise.reject(new Error('Unsupported ctx.tools.execute API'))
  }
  return tools.execute(input)
}

export function registerTool(
  tools: DshToolsService,
  tool: DshToolRegistration,
): () => void {
  if (typeof tools.register !== 'function') return () => {}
  return tools.register(tool)
}

// ---------------------------------------------------------------------------
// Auxiliary services (skills / session title / sandbox / approval / prompt)
// ---------------------------------------------------------------------------

export async function listSkills(
  service: DshSkillsService | undefined,
  options?: DshSkillLookupOptions,
): Promise<readonly DshSkillSummary[]> {
  if (!service || typeof service.list !== 'function') return []
  try {
    return await service.list(options)
  } catch {
    return []
  }
}

export async function getSkillDefinition(
  service: DshSkillsService | undefined,
  name: string,
  options?: DshSkillLookupOptions,
): Promise<DshSkillDefinition | undefined> {
  if (!service || typeof service.get !== 'function') return undefined
  return service.get(name, options)
}

export function titleOfSession(
  service: DshSessionTitleService | undefined,
  session: unknown,
): string | undefined {
  try {
    const title = service?.get?.(session)?.title
    return typeof title === 'string' && title.trim() ? title.trim() : undefined
  } catch {
    return undefined
  }
}

export function titleOfAgent(
  service: DshSessionTitleService | undefined,
  agent: DshAgent,
): string | undefined {
  return titleOfSession(service, agent.session)
}

export function resolveSandboxMode(
  service: DshSandboxPolicyService | undefined,
  session: unknown,
): string | undefined {
  try {
    return service?.resolve?.({ session })?.mode
  } catch {
    return undefined
  }
}

export function resolveApprovalPolicy(
  service: DshApprovalService | undefined,
  session: unknown,
): string {
  try {
    return service?.overrideOf?.(session) ?? service?.config?.policy ?? 'ask'
  } catch {
    return 'ask'
  }
}

export async function assembleToolNames(
  service: DshSystemPromptService | undefined,
  agent: DshAgent | undefined,
): Promise<string[] | undefined> {
  if (!service || typeof service.assemble !== 'function') return undefined
  try {
    const assembly = await service.assemble({ agent, scope: agent })
    return assembly.tools.map((tool) => tool.name)
  } catch {
    return undefined
  }
}

export async function detectPresentationMode(
  service: DshSystemPromptService | undefined,
  tools: DshToolsService,
  agent: DshAgent | undefined,
): Promise<'native' | 'ptc' | 'both'> {
  const names = await assembleToolNames(service, agent)
  if (names) {
    if (names.includes('run_code')) return names.length === 1 ? 'ptc' : 'both'
    return 'native'
  }
  try {
    const defs = listToolDefinitions(tools, agent)
    return defs.some((def) => def.name === 'run_code') ? 'ptc' : 'native'
  } catch {
    return 'native'
  }
}

// ---------------------------------------------------------------------------
// Subagents service (0.2.2-rc.5 startActivation vs newer start/list)
// ---------------------------------------------------------------------------

export interface SubagentsFacade {
  readonly service: DshSubagentRunner | undefined
  hasStart(): boolean
  hasStartActivation(): boolean
  providerNames(exclude?: readonly string[]): string[]
  resolveProvider(exclude?: readonly string[]): string | undefined
}

export function getSubagents(ctx: unknown): SubagentsFacade {
  const service = resolveService<DshSubagentRunner>(ctx, 'subagents')
  const facade: SubagentsFacade = {
    service,
    hasStart: () => typeof service?.start === 'function',
    hasStartActivation: () => typeof service?.startActivation === 'function',
    providerNames: (exclude?: readonly string[]): string[] => {
      const excluded = new Set(exclude ?? ['web-ai'])
      let listed: readonly string[] = []
      try {
        listed = service?.list?.() ?? []
      } catch {
        listed = []
      }
      if (listed.length > 0) return listed.filter((name) => !excluded.has(name))
      return ['spawn', 'fork'].filter((name) => {
        if (excluded.has(name)) return false
        try {
          return service?.getProvider?.(name) !== undefined
        } catch {
          return false
        }
      })
    },
    resolveProvider: (exclude?: readonly string[]): string | undefined => {
      const names = facade.providerNames(exclude)
      if (names.includes('spawn')) return 'spawn'
      const clean = names.find((name) => {
        try {
          return service?.getProvider?.(name)?.inheritsParentContext === false
        } catch {
          return false
        }
      })
      return clean ?? names[0]
    },
  }
  return facade
}

export function subagentsFacadeFromService(service: DshSubagentRunner | undefined): SubagentsFacade {
  const facade: SubagentsFacade = {
    service,
    hasStart: () => typeof service?.start === 'function',
    hasStartActivation: () => typeof service?.startActivation === 'function',
    providerNames: (exclude?: readonly string[]): string[] => {
      const excluded = new Set(exclude ?? ['web-ai'])
      let listed: readonly string[] = []
      try {
        listed = service?.list?.() ?? []
      } catch {
        listed = []
      }
      if (listed.length > 0) return listed.filter((name) => !excluded.has(name))
      return ['spawn', 'fork'].filter((name) => {
        if (excluded.has(name)) return false
        try {
          return service?.getProvider?.(name) !== undefined
        } catch {
          return false
        }
      })
    },
    resolveProvider: (exclude?: readonly string[]): string | undefined => {
      const names = facade.providerNames(exclude)
      if (names.includes('spawn')) return 'spawn'
      const clean = names.find((name) => {
        try {
          return service?.getProvider?.(name)?.inheritsParentContext === false
        } catch {
          return false
        }
      })
      return clean ?? names[0]
    },
  }
  return facade
}

export async function waitForSubagentTreeWork(
  service: DshSubagentRunner | undefined,
  agent: DshAgent,
): Promise<boolean> {
  try {
    if (typeof service?.waitForTreeWork === 'function') return Boolean(await service.waitForTreeWork(agent))
  } catch {
    // ignore
  }
  return false
}

export interface IsolatedStartOptions {
  readonly agent: DshAgent
  readonly promptText: string
  readonly signal: AbortSignal
  readonly exclude?: readonly string[]
  readonly label?: string
}

export interface IsolatedStartResult {
  readonly ok: boolean
  readonly run?: DshSubagentRunnerRun
  readonly text?: string
}

/** Start a clean one-shot isolated child across both DSH subagent APIs. */
export async function startIsolatedRun(
  facade: SubagentsFacade,
  options: IsolatedStartOptions,
): Promise<IsolatedStartResult> {
  const service = facade.service
  if (!service || (!facade.hasStartActivation() && !facade.hasStart())) {
    return {
      ok: false,
      text: 'ISOLATED_UNAVAILABLE: DSH native subagents service is unavailable (resolved via ctx.subagents ?? ctx.get("subagents"); expected startActivation(spec) or start(name, request)); use mode="session" instead.',
    }
  }
  const provider = facade.resolveProvider(options.exclude)
  if (!provider) {
    return {
      ok: false,
      text: 'ISOLATED_UNAVAILABLE: no isolated subagent provider is registered (available: none); use mode="session" instead.',
    }
  }
  const label = options.label ?? 'web-ai isolated'
  try {
    if (typeof service.startActivation === 'function') {
      const spec: DshSubagentActivationSpec = {
        provider,
        label,
        prompt: [{ type: 'text', text: options.promptText }],
        parent: options.agent,
        signal: options.signal,
        delivery: 'caller',
      }
      const activation = await service.startActivation(spec)
      return {
        ok: true,
        run: {
          id: activation.childId,
          result: activation.result,
          dispose: async () => {
            await activation.dispose()
          },
        },
      }
    }
    if (typeof service.start === 'function') {
      const run = await service.start(provider, {
        parent: options.agent,
        prompt: [{ type: 'text', text: options.promptText }],
        signal: options.signal,
        label,
      })
      return { ok: true, run }
    }
  } catch (err) {
    return {
      ok: false,
      text: 'ISOLATED_DELEGATE_FAILED: ' + (err instanceof Error ? err.message : String(err)),
    }
  }
  return {
    ok: false,
    text: 'ISOLATED_UNAVAILABLE: no compatible subagent start method is available; use mode="session" instead.',
  }
}

export function registerSubagentProvider(
  facade: SubagentsFacade,
  provider: DshSubagentProvider,
): () => void {
  const service = facade.service as unknown as
    | { registerProvider?: (p: DshSubagentProvider) => () => void }
    | undefined
  try {
    if (typeof service?.registerProvider === 'function') {
      return service.registerProvider(provider)
    }
  } catch {
    // ignore
  }
  return () => {}
}

export async function waitForTreeWork(
  facade: SubagentsFacade,
  agent: DshAgent,
): Promise<boolean> {
  try {
    if (typeof facade.service?.waitForTreeWork === 'function') {
      return Boolean(await facade.service.waitForTreeWork(agent))
    }
  } catch {
    // ignore
  }
  return false
}

// ---------------------------------------------------------------------------
// Diagnostics
// ---------------------------------------------------------------------------

export interface HostCapabilities {
  readonly services: Record<string, boolean>
  readonly agents: { list: boolean; roots: boolean; get: boolean; currentInitiator: boolean }
  readonly tools: { definitions: boolean; schemas: boolean; getAll: boolean; execute: boolean; register: boolean }
  readonly subagents: { present: boolean; list: boolean; getProvider: boolean; start: boolean; startActivation: boolean; registerProvider: boolean }
  readonly skillServices: { skills: boolean; sessionTitle: boolean; sandboxPolicy: boolean; approval: boolean; systemPrompt: boolean }
}

/** Lightweight host capability snapshot for startup diagnostics. */
export function inspectHostCapabilities(ctx: unknown): HostCapabilities {
  const tools = resolveService<Record<string, unknown>>(ctx, 'tools')
  const agents = getAgentRegistry(ctx)
  const subagents = getSubagents(ctx).service as unknown as Record<string, unknown> | undefined
  const has = (obj: Record<string, unknown> | undefined, key: string): boolean =>
    typeof obj?.[key] === 'function'
  const services: Record<string, boolean> = {}
  for (const name of ['tools', 'subagents', 'agents', 'skills', 'sessionTitle', 'sandboxPolicy', 'approval', 'systemPrompt']) {
    services[name] = resolveService(ctx, name) !== undefined
  }
  return {
    services,
    agents: {
      list: typeof agents?.list === 'function',
      roots: typeof agents?.roots === 'function',
      get: typeof agents?.get === 'function',
      currentInitiator: typeof agents?.currentInitiator === 'function',
    },
    tools: {
      definitions: has(tools, 'definitions'),
      schemas: has(tools, 'schemas'),
      getAll: has(tools, 'getAll'),
      execute: has(tools, 'execute'),
      register: has(tools, 'register'),
    },
    subagents: {
      present: subagents !== undefined,
      list: has(subagents, 'list'),
      getProvider: has(subagents, 'getProvider'),
      start: has(subagents, 'start'),
      startActivation: has(subagents, 'startActivation'),
      registerProvider: has(subagents, 'registerProvider'),
    },
    skillServices: {
      skills: resolveService(ctx, 'skills') !== undefined,
      sessionTitle: resolveService(ctx, 'sessionTitle') !== undefined,
      sandboxPolicy: resolveService(ctx, 'sandboxPolicy') !== undefined,
      approval: resolveService(ctx, 'approval') !== undefined,
      systemPrompt: resolveService(ctx, 'systemPrompt') !== undefined,
    },
  }
}
