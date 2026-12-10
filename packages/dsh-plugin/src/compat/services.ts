/**
 * Cordis service resolution, logging/effect lifecycle, the tools service,
 * auxiliary-service safe degradation, presentation-mode detection and
 * host-capability diagnostics. Depends one-way on compat/agent + compat/types.
 */

import { existsSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type { SkillCatalogEntry } from '@dsh-web-agent/protocol'
import type {
  AgentRegistryLike,
  DshAgent,
  DshAgentPresetsService,
  DshApprovalService,
  DshNativeToolBatchInput,
  DshPtcRuntimeService,
  DshSandboxExecutionPolicy,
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
  DshToolsPipelineModule,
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

/** Agent-preset registry service (ctx.agentPresets), when the host exposes it. */
export function getAgentPresets(ctx: unknown): DshAgentPresetsService | undefined {
  return resolveService<DshAgentPresetsService>(ctx, 'agentPresets')
}

/**
 * Preset composing one agent, feature-detected with graceful degradation:
 * composedPreset(agent.ctx) -> presetForSession(agent.session) -> the frozen
 * session-header preset (creation-time fallback only). Undefined when the
 * host exposes none of them.
 */
export function detectAgentPreset(ctx: unknown, agent: DshAgent | undefined): string | undefined {
  if (!agent) return undefined
  const presets = getAgentPresets(ctx)
  try {
    const composed = presets?.composedPreset?.(agent.ctx)
    if (typeof composed === 'string' && composed) return composed
  } catch {
    // fall through to the per-session selection
  }
  try {
    const selected = presets?.presetForSession?.(agent.session)
    if (typeof selected === 'string' && selected) return selected
  } catch {
    // fall through to the creation-time header value
  }
  const headerPreset = agent.session?.header?.agentPreset
  return typeof headerPreset === 'string' && headerPreset ? headerPreset : undefined
}

/** PTC runtime service (ctx.ptcRuntime), when the host exposes it. */
export function getPtcRuntime(ctx: unknown): DshPtcRuntimeService | undefined {
  return resolveService<DshPtcRuntimeService>(ctx, 'ptcRuntime')
}

/**
 * Resolved sandbox execution policy for one agent: the host sandboxPolicy
 * resolver first ({ session } request), else a minimal policy carrying only
 * the session workspace root. Never fabricates a mode.
 */
export function resolveSandboxExecutionPolicy(
  ctx: unknown,
  agent: DshAgent | undefined,
): DshSandboxExecutionPolicy {
  const service = resolveService<DshSandboxPolicyService>(ctx, 'sandboxPolicy')
  try {
    const resolved = service?.resolve?.({ session: agent?.session })
    if (resolved && typeof resolved === 'object') return resolved
  } catch {
    // fall through to the minimal policy below
  }
  const workspaceRoot = agent?.session?.header?.cwd
  return workspaceRoot !== undefined ? { workspaceRoot } : {}
}

const PIPELINE_SPECIFIER: string = '@deepseek-ai/dsh-tools/pipeline'

/**
 * Ordered host anchor candidates for resolving the host-bundled pipeline
 * module. The plugin normally lives outside the host's node_modules tree
 * (repo checkout), so a bare import only works when the host was installed
 * next to it; otherwise resolution must be anchored at the host instead:
 * Cordis loader/baseDir ctx hints first, then the running entry script,
 * then the Electron resourcesPath app.asar fallback. Pure stdlib, each
 * candidate best-effort (ctx proxies may throw on unknown properties).
 */
function collectPipelineAnchorFiles(ctx: unknown): string[] {
  const anchors: string[] = []
  const push = (value: unknown): void => {
    try {
      if (typeof value === 'string' && value) anchors.push(value)
    } catch {
      // hostile ctx getter: skip this candidate
    }
  }
  try {
    const rec = ctx as Record<string, any> | null | undefined
    push(rec?.loader?.baseUrl)
    push(rec?.root?.loader?.baseUrl)
    push(rec?.baseDir)
    push(rec?.root?.baseDir)
  } catch {
    // fall through to process anchors
  }
  push(process.argv[1])
  const resourcesPath = (process as { resourcesPath?: string }).resourcesPath
  if (resourcesPath) anchors.push(join(resourcesPath, 'app.asar', 'dsh', 'package.json'))
  return anchors
}

/** Normalize an anchor (path or file URL, file or directory) to a createRequire base URL. */
function pipelineAnchorUrl(anchor: string): URL {
  const href = anchor.startsWith('file:') ? anchor : pathToFileURL(anchor).href
  try {
    const filePath = fileURLToPath(href)
    if (existsSync(filePath) && statSync(filePath).isDirectory()) {
      return pathToFileURL(join(filePath, '__dsh_pipeline_anchor__.js'))
    }
  } catch {
    // keep the literal URL form as the require base
  }
  return new URL(href)
}

/**
 * Lazily import the host native tools pipeline (never statically resolved).
 * Tries the bare specifier first (host-installed layouts), then resolves
 * through createRequire anchored at each host candidate and imports the
 * resolved file URL. Fails closed with the last resolution error when no
 * anchor can locate the host module.
 */
export async function loadToolsPipelineModule(ctx?: unknown): Promise<DshToolsPipelineModule> {
  const specifier: string = PIPELINE_SPECIFIER
  try {
    return (await import(specifier)) as DshToolsPipelineModule
  } catch (bareError) {
    let lastError: unknown = bareError
    for (const anchor of collectPipelineAnchorFiles(ctx)) {
      try {
        const req = createRequire(pipelineAnchorUrl(anchor))
        const resolved = req.resolve(specifier)
        return (await import(pathToFileURL(resolved).href)) as DshToolsPipelineModule
      } catch (err) {
        lastError = err
      }
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError))
  }
}

export interface ExecuteNativeToolsOptions {
  /** Explicit tools service for the non-PTC executeTools fallback. */
  readonly tools?: DshToolsService
  /** Resolved tool set forwarded to the pipeline batch input. */
  readonly toolSet?: unknown
  /** Concurrency reader handed to executeToolBatch (default 10). */
  readonly maxParallel?: number
  /** Known presentation mode; skips preset re-detection for the fallback gate. */
  readonly presentationMode?: 'native' | 'ptc' | 'both'
  /** Injectable pipeline importer (tests / alternate host layouts). */
  readonly importPipeline?: () => Promise<DshToolsPipelineModule>
}

/**
 * Execute native tool calls through the host tools pipeline
 * (new ToolExecutionPipeline(ctx) + executeToolBatch) WITHOUT a log step:
 * zero session-log writes, safe outside an open model turn (the pipeline's
 * documented agentless path). If the pipeline module cannot be loaded and
 * the session is not PTC, falls back to ctx.tools.execute; in PTC mode a
 * missing pipeline is a hard error instead of a silent transport swap.
 * A failure thrown by executeToolBatch itself always propagates (retrying
 * through executeTools could double-execute side effects).
 */
export async function executeNativeTools(
  ctx: unknown,
  input: DshNativeToolBatchInput,
  options: ExecuteNativeToolsOptions = {},
): Promise<{ readonly results: readonly DshToolBatchEntry[] }> {
  const maxParallel = options.maxParallel !== undefined && Number.isInteger(options.maxParallel) && options.maxParallel > 0
    ? options.maxParallel
    : 10
  let pipelineModule: DshToolsPipelineModule
  let pipeline: unknown
  try {
    pipelineModule = await (options.importPipeline ?? (() => loadToolsPipelineModule(ctx)))()
    pipeline = new pipelineModule.ToolExecutionPipeline(ctx)
  } catch (err) {
    const isPtc = options.presentationMode !== undefined
      ? options.presentationMode === 'ptc'
      : detectAgentPreset(ctx, input.agent) === 'ptc'
    if (!isPtc) {
      const tools = options.tools ?? resolveService<DshToolsService>(ctx, 'tools')
      if (tools) return await executeTools(tools, input)
    }
    throw new Error(
      'NATIVE_PIPELINE_UNAVAILABLE: cannot load the host tools pipeline ('
      + PIPELINE_SPECIFIER + '): ' + (err instanceof Error ? err.message : String(err)),
    )
  }
  const batch = await pipelineModule.executeToolBatch(
    {
      calls: input.calls,
      ...(input.agent === undefined ? {} : { agent: input.agent }),
      signal: input.signal,
      ...(options.toolSet === undefined ? {} : { toolSet: options.toolSet }),
    },
    pipeline,
    () => maxParallel,
  )
  return { results: batch.results }
}

export async function detectPresentationMode(
  ctx: unknown,
  agent: DshAgent | undefined,
): Promise<'native' | 'ptc' | 'both'> {
  // A ptc-composed preset is authoritative: the web frontend must switch to
  // the dsh_ptc transport instead of top-level native tools.
  if (detectAgentPreset(ctx, agent) === 'ptc') return 'ptc'
  const service = resolveService<DshSystemPromptService>(ctx, 'systemPrompt')
  const names = await assembleToolNames(service, agent)
  if (names) {
    if (names.includes('run_code')) return names.length === 1 ? 'ptc' : 'both'
    return 'native'
  }
  const tools = resolveService<DshToolsService>(ctx, 'tools')
  if (!tools) return 'native'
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
