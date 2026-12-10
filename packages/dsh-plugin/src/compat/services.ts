/**
 * Cordis service resolution, logging/effect lifecycle, the tools service,
 * auxiliary-service safe degradation, presentation-mode detection and
 * host-capability diagnostics. Depends one-way on compat/agent + compat/types.
 */

import type { SkillCatalogEntry } from '@dsh-web-agent/protocol'
import type {
  AgentRegistryLike,
  DshAgent,
  DshApprovalService,
  DshSandboxPolicyService,
  DshSessionEventLike,
  DshSessionTitleService,
  DshSkillDefinition,
  DshSkillLookupOptions,
  DshSkillSummary,
  DshSkillsService,
  DshSystemPromptService,
  DshToolBatchEntry,
  DshToolDefinition,
  DshToolRegistration,
  DshToolsService,
} from './types.js'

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

export function getAgentRegistry(ctx: unknown): AgentRegistryLike | undefined {
  return resolveService<AgentRegistryLike>(ctx, 'agents')
}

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

/**
 * Whether a skill may be exposed to a model (the external web AI here).
 * Mirrors host semantics: an explicit `invocation.modelInvocable === false`
 * (`disable-model-invocation`) is fail-closed out at both list and get time;
 * a missing `invocation` field follows the host registry's own default
 * ({ modelInvocable: true }) so older hosts keep working.
 */
export function isModelInvocableSkill(skill: DshSkillSummary): boolean {
  if (!skill.invocation) return true
  return skill.invocation.modelInvocable === true
}

export async function listSkills(
  service: DshSkillsService | undefined,
  options?: DshSkillLookupOptions,
): Promise<readonly DshSkillSummary[]> {
  if (!service || typeof service.list !== 'function') return []
  try {
    return (await service.list(options)).filter(isModelInvocableSkill)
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
  const definition = await service.get(name, options)
  if (definition && !isModelInvocableSkill(definition)) return undefined
  return definition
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
  const subagents = resolveService<Record<string, unknown>>(ctx, 'subagents')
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
