import { randomUUID } from 'node:crypto'
import { mkdir, readdir, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type {
  ExposedToolSchema,
  RuntimeContextInfo,
  SkillCatalogEntry,
  ToolAbortParams,
  ToolCallParams,
  ToolCallResult,
  ToolsListParams,
  ToolsListResult,
} from '@dsh-web-agent/protocol'
import type { LocalWsGateway } from './gateway.js'

export interface DshContentBlock {
  readonly type: string
  readonly text?: string
  readonly [key: string]: unknown
}

export interface DshToolDefinition {
  readonly name: string
  readonly description: string
  readonly parameters: Record<string, unknown>
}

export interface DshSessionEventLike {
  readonly seq?: number
  readonly type: string
  readonly data?: {
    readonly message?: { readonly content?: readonly DshContentBlock[] }
    readonly stream?: readonly { readonly type?: string; readonly text?: string; readonly delta?: string }[]
  }
}

/** Minimal DSH Agent handle: authorizes tool execution and optionally accepts main-agent follow-ups. */
export interface DshAgent {
  readonly id: string
  readonly status?: 'idle' | 'running'
  readonly session?: {
    readonly seq?: number
    readonly header?: { readonly cwd?: string }
    snapshotEvents?(): readonly DshSessionEventLike[]
  }
  readonly ctx?: {
    on?(event: string, listener: (...args: unknown[]) => void): () => void
  }
  followup?(message: {
    readonly id: string
    readonly role: 'user'
    readonly content: readonly DshContentBlock[]
    readonly source: { readonly kind: string }
  }): void
  whenIdle?(): Promise<void>
}

export interface DshSubagentTreeWaiter {
  waitForTreeWork?(agent: DshAgent): Promise<boolean>
}

export interface DshToolExecutionResult {
  readonly content: readonly DshContentBlock[]
  readonly isError?: boolean
}

export interface DshToolRegistration extends DshToolDefinition {
  readonly output: {
    readonly schema: Record<string, unknown>
    render(args: unknown, value: unknown): readonly DshContentBlock[]
  }
  execute(args: unknown, exec: { readonly signal: AbortSignal }): Promise<unknown>
}

/** One settled entry of a real `ctx.tools.execute()` batch. */
export interface DshToolBatchEntry {
  readonly callId?: string
  readonly content?: readonly DshContentBlock[]
  readonly isError?: boolean
  /** Legacy wrapped shape, tolerated for backward compatibility. */
  readonly result?: DshToolExecutionResult
}

export interface DshToolsService {
  register?(tool: DshToolRegistration): () => void
  /** Real DSH capability listing (scope = Agent or preset). */
  definitions?(scope?: unknown): readonly DshToolDefinition[]
  /** Real DSH model-facing schema projection. */
  schemas?(scope?: unknown): readonly DshToolDefinition[]
  getAll?(): readonly DshToolDefinition[]
  /** Presentation-agnostic lookup (used to probe for the PTC transport). */
  get?(name: string, scope?: unknown): DshToolDefinition | undefined
  execute(input: {
    readonly calls: readonly {
      readonly type: 'tool-call'
      readonly id: string
      readonly name: string
      readonly arguments: string
    }[]
    readonly agent?: DshAgent
    readonly signal: AbortSignal
  }): Promise<{
    readonly results: readonly DshToolBatchEntry[]
  }>
}

/** Provider-specific base for a skill's relative resources. */
export interface DshSkillResourceBase {
  readonly kind: 'directory' | 'url' | 'opaque'
  readonly path?: string
  readonly url?: string
  readonly description?: string
}

/** Invocation-neutral skill summary from `ctx.skills.list()`. */
export interface DshSkillSummary {
  readonly name: string
  readonly description: string
  readonly whenToUse?: string
  readonly resourceBase?: DshSkillResourceBase
}

/** Full skill definition from `ctx.skills.get()`. */
export interface DshSkillDefinition extends DshSkillSummary {
  readonly content: string
  readonly path?: string
  readonly provider?: string
}

export interface DshSkillLookupOptions {
  readonly cwd?: string
  readonly signal?: AbortSignal
  readonly scope?: unknown
}

export interface DshSkillsService {
  list(options?: DshSkillLookupOptions): Promise<readonly DshSkillSummary[]>
  get(name: string, options?: DshSkillLookupOptions): Promise<DshSkillDefinition | undefined>
}

export interface DshSandboxExecutionPolicy {
  readonly mode?: string
  readonly workspaceRoot?: string
}

export interface DshSandboxPolicyService {
  resolve(request?: { session?: unknown; mode?: string }): DshSandboxExecutionPolicy
}

export interface DshApprovalService {
  readonly config?: { readonly policy?: string }
  overrideOf?(session: unknown): string | undefined
}

export interface DshSystemPromptService {
  assemble(context?: { agent?: unknown; scope?: unknown; signal?: AbortSignal }): Promise<{
    tools: readonly { readonly name: string }[]
  }>
}

export interface ToolBridgeOptions {
  readonly allowTools?: readonly string[]
  readonly denyTools?: readonly string[]
  readonly maxResultChars?: number
  readonly spillDir?: string
  /** Resolve the Agent that authorizes tool execution (for approval/sandbox) and receives dsh_delegate turns. */
  readonly getAgent?: () => DshAgent | undefined
  /** Optional subagents service used to wait for child subagents spawned by the main agent during dsh_delegate. */
  readonly subagents?: DshSubagentTreeWaiter
  /** Expose the synchronous `dsh_delegate` main-agent delegation tool to web AI sessions (default: true). */
  readonly enableMainAgentDelegate?: boolean
  /** Live DSH skill registry (`ctx.skills`), used for the catalog and `dsh_get_skill`. */
  readonly skills?: DshSkillsService
  /** Live sandbox policy service (`ctx.sandboxPolicy`). */
  readonly sandboxPolicy?: DshSandboxPolicyService
  /** Live approval service (`ctx.approval`). */
  readonly approval?: DshApprovalService
  /** Live system-prompt service (`ctx.systemPrompt`), used to detect the presentation mode. */
  readonly systemPrompt?: DshSystemPromptService
}

export const DSH_DELEGATE_TOOL_NAME = 'dsh_delegate'
export const DSH_GET_SKILL_TOOL_NAME = 'dsh_get_skill'
export const RUN_CODE_TOOL_NAME = 'run_code'

const DSH_DELEGATE_SCHEMA: ExposedToolSchema = {
  name: DSH_DELEGATE_TOOL_NAME,
  description:
    'Delegate a task to the DSH main model, which decides whether to execute directly or spawn local subagents, waits for all work to finish, and returns its final synthesized answer.',
  parameters: {
    type: 'object',
    properties: {
      task: {
        type: 'string',
        description: 'Clear task description and expected deliverable for the DSH main model.',
      },
      context: {
        type: 'string',
        description: 'Optional extra context, file paths, or constraints.',
      },
    },
    required: ['task'],
  },
}

const DSH_GET_SKILL_SCHEMA: ExposedToolSchema = {
  name: DSH_GET_SKILL_TOOL_NAME,
  description:
    'Load a DSH skill by name: returns its SKILL.md body, absolute path, resource base, and (for directory skills) a shallow list of references/examples so you can read them with run_code.',
  parameters: {
    type: 'object',
    properties: {
      name: {
        type: 'string',
        description: 'Exact kebab-case skill name from the DSH skills catalog.',
      },
    },
    required: ['name'],
  },
}

const DEFAULT_MAX_RESULT_CHARS = 12_000

/**
 * Read-only tools exposed to web AI sessions by default. Any write, terminal
 * write, or delegation tool must be opted in explicitly via `allowTools`.
 */
export const DEFAULT_READONLY_ALLOW_TOOLS: readonly string[] = [
  'read',
  'grep',
  'glob',
  'working_directory',
  'session_search',
  'session_event_search',
  'session_trace',
  'session_event_read',
  'load_workspace_dependencies',
  'user_terminal_list',
  'user_terminal_read',
]

/**
 * Full workspace allowlist (read + write + terminal + skill/lsp/mcp + PTC).
 * Direct subagent spawning is omitted in favor of `dsh_delegate` so results
 * return to the web AI through the DSH main model.
 * Supports trailing-`*` prefix patterns.
 */
export const DEFAULT_WORKSPACE_ALLOW_TOOLS: readonly string[] = [
  // files
  'read',
  'write',
  'edit',
  'apply_patch',
  'glob',
  'grep',
  'working_directory',
  // session + deps
  'session_*',
  'load_workspace_dependencies',
  // terminal / processes
  'terminal_*',
  'user_terminal_*',
  'job_*',
  // skill / delegation / other plugins
  'dsh_delegate',
  'dsh_get_skill',
  'run_code',
  'skill*',
  'load_skill*',
  'lsp*',
  'mcp_*',
]

/** Whether a tool name matches an allow/deny pattern (trailing `*` = prefix match). */
export function matchesPattern(name: string, pattern: string): boolean {
  if (pattern.endsWith('*')) return name.startsWith(pattern.slice(0, -1))
  return name === pattern
}

function listRegisteredTools(
  tools: DshToolsService,
  agent: DshAgent | undefined,
): readonly DshToolDefinition[] {
  const obj = tools as unknown as Record<string, unknown>
  // Prefer the real contract (`definitions`/`schemas`, scope = Agent) before
  // falling back to the legacy `getAll` listing shape.
  for (const method of ['definitions', 'schemas', 'getAll'] as const) {
    if (typeof obj[method] === 'function') {
      return (obj[method] as (scope?: unknown) => readonly DshToolDefinition[]).call(tools, agent)
    }
  }
  throw new Error('Unsupported ctx.tools listing API: expected definitions, schemas, or getAll')
}

function toExposed(tool: DshToolDefinition): ExposedToolSchema {
  return { name: tool.name, description: tool.description, parameters: tool.parameters }
}

function dedupeByName(tools: readonly ExposedToolSchema[]): ExposedToolSchema[] {
  const seen = new Set<string>()
  const out: ExposedToolSchema[] = []
  for (const tool of tools) {
    if (seen.has(tool.name)) continue
    seen.add(tool.name)
    out.push(tool)
  }
  return out
}

function serializeResourceBase(base: DshSkillResourceBase | undefined): string | undefined {
  if (base === undefined) return undefined
  if (base.kind === 'directory') return base.path ? 'directory: ' + base.path : 'directory'
  if (base.kind === 'url') return base.url ? 'url: ' + base.url : 'url'
  if (base.kind === 'opaque') return base.description ? 'opaque: ' + base.description : 'opaque'
  return String((base as { kind?: unknown }).kind ?? 'unknown')
}

function flattenContent(blocks: readonly DshContentBlock[]): string {
  return blocks
    .map((block) => {
      if (typeof block.text === 'string') return block.text
      return JSON.stringify(block)
    })
    .join('\n')
}

function waitWithSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(signal.reason instanceof Error ? signal.reason : new Error('Aborted'))
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(signal.reason instanceof Error ? signal.reason : new Error('Aborted'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (err) => {
        signal.removeEventListener('abort', onAbort)
        reject(err)
      },
    )
  })
}

function extractStreamText(
  stream: readonly { readonly type?: string; readonly text?: string; readonly delta?: string }[] | undefined,
): string {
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

async function executeMainAgentDelegation(
  agent: DshAgent,
  subagents: DshSubagentTreeWaiter | undefined,
  args: Record<string, unknown> | undefined,
  signal: AbortSignal,
): Promise<{ text: string; isError: boolean }> {
  const rawTask = typeof args?.task === 'string' ? args.task.trim() : ''
  if (!rawTask) {
    return { text: 'dsh_delegate requires a non-empty string "task" argument.', isError: true }
  }
  if (typeof agent.followup !== 'function' || typeof agent.whenIdle !== 'function') {
    return {
      text: 'MAIN_AGENT_UNAVAILABLE: active DSH Agent does not expose followup()/whenIdle() for delegation.',
      isError: true,
    }
  }

  const rawContext = typeof args?.context === 'string' ? args.context.trim() : ''
  const promptParts = [
    '[Delegated from Web AI]',
    'Execute the task below. You may decide whether to handle it directly or delegate to local subagents, wait for all work to finish, and respond with a clear final summary of results and any changed files.',
    '',
    rawTask,
  ]
  if (rawContext) {
    promptParts.push('', 'Additional context:', rawContext)
  }

  const startSeq = agent.session?.seq ?? 0
  let lastAssistantBlocks: readonly DshContentBlock[] | undefined
  const streamedFallback: string[] = []

  const foldEvent = (ev: DshSessionEventLike | undefined): void => {
    if (!ev || (typeof ev.seq === 'number' && ev.seq <= startSeq)) return
    if (ev.type === 'assistant/message') {
      const blocks = ev.data?.message?.content
      if (Array.isArray(blocks) && blocks.length > 0) {
        lastAssistantBlocks = blocks
        streamedFallback.length = 0
        return
      }
    }
    if (ev.type === 'assistant/message' || ev.type === 'assistant/attempt') {
      if (lastAssistantBlocks === undefined) {
        const text = extractStreamText(ev.data?.stream)
        if (text) streamedFallback.push(text)
      }
    }
  }

  const unsubscribe = agent.ctx?.on?.('session/event', (session: unknown, event: unknown) => {
    if (agent.session && session !== agent.session) return
    foldEvent(event as DshSessionEventLike)
  })

  try {
    agent.followup({
      id: randomUUID(),
      role: 'user',
      content: [{ type: 'text', text: promptParts.join('\n') }],
      source: { kind: 'web-ai' },
    })

    // Converge until both the main agent and any subagents it spawned settle.
    while (!signal.aborted) {
      await waitWithSignal(agent.whenIdle(), signal)
      const idleSeq = agent.session?.seq
      const hasTreeWork = subagents?.waitForTreeWork
        ? await waitWithSignal(subagents.waitForTreeWork(agent), signal)
        : false
      if (
        !hasTreeWork &&
        (agent.status === undefined || agent.status === 'idle') &&
        agent.session?.seq === idleSeq
      ) {
        break
      }
    }

    if (lastAssistantBlocks === undefined && streamedFallback.length === 0) {
      const snapshot = agent.session?.snapshotEvents?.() ?? []
      for (const ev of snapshot) foldEvent(ev)
    }

    const visibleBlocks =
      lastAssistantBlocks !== undefined
        ? lastAssistantBlocks.filter((b) => b.type !== 'reasoning' && b.type !== 'thinking')
        : undefined
    const finalText =
      visibleBlocks && visibleBlocks.length > 0
        ? flattenContent(visibleBlocks).trim()
        : lastAssistantBlocks !== undefined
          ? flattenContent(lastAssistantBlocks).trim()
          : streamedFallback.join('').trim()

    if (!finalText) {
      return { text: 'DSH main agent finished without producing assistant text.', isError: false }
    }
    return { text: finalText, isError: false }
  } finally {
    unsubscribe?.()
  }
}

interface ActiveCall {
  readonly controller: AbortController
  readonly clientId: string
}

interface ContextSnapshot {
  readonly runtimeContext: RuntimeContextInfo
  readonly skills: readonly SkillCatalogEntry[]
  readonly presentationMode: 'native' | 'ptc' | 'both'
  readonly fingerprint: string
}

async function listSkillDirectory(root: string): Promise<string> {
  const lines: string[] = []
  const walk = async (rel: string, depth: number): Promise<void> => {
    if (lines.length > 80) return
    let entries
    try {
      entries = await readdir(rel ? join(root, rel) : root, { withFileTypes: true })
    } catch {
      return
    }
    const sorted = entries.slice().sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    for (const entry of sorted) {
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue
      const path = rel ? rel + '/' + entry.name : entry.name
      lines.push(depth === 0 ? path : '  ' + path)
      if (entry.isDirectory() && depth < 1) await walk(path, depth + 1)
      if (lines.length > 80) return
    }
  }
  await walk('', 0)
  return lines.join('\n')
}

export function attachToolBridge(
  gateway: LocalWsGateway,
  tools: DshToolsService,
  options: ToolBridgeOptions = {},
): () => void {
  const maxResultChars = options.maxResultChars ?? DEFAULT_MAX_RESULT_CHARS
  const spillDir = options.spillDir ?? join(tmpdir(), 'dsh-web-agent-spill')
  const allowPatterns = options.allowTools ?? DEFAULT_READONLY_ALLOW_TOOLS
  const denyPatterns = options.denyTools ?? []
  const enableDelegate = options.enableMainAgentDelegate !== false && Boolean(options.getAgent)
  const activeCalls = new Map<string, ActiveCall>()
  const createdFiles = new Set<string>()
  // Last runtime+skills snapshot already synced to each client (for contextUpdate diffs).
  const snapshots = new Map<string, ContextSnapshot>()

  const isDenied = (name: string): boolean =>
    denyPatterns.some((pattern) => matchesPattern(name, pattern))

  const isAllowed = (name: string): boolean => {
    // deny always wins over allow (prevents e.g. web_ai_subagent loops)
    if (isDenied(name)) return false
    return allowPatterns.some((pattern) => matchesPattern(name, pattern))
  }

  const isDelegateEnabled = (): boolean => enableDelegate && isAllowed(DSH_DELEGATE_TOOL_NAME)
  // dsh_get_skill is bridge-provided like dsh_delegate: allowed whenever the
  // skill service is present, while an explicit deny still wins.
  const isGetSkillEnabled = (): boolean =>
    Boolean(options.skills) && !isDenied(DSH_GET_SKILL_TOOL_NAME)

  const detectPresentationMode = async (
    agent: DshAgent | undefined,
  ): Promise<'native' | 'ptc' | 'both'> => {
    try {
      if (options.systemPrompt?.assemble) {
        const assembly = await options.systemPrompt.assemble({ agent, scope: agent })
        const names = assembly.tools.map((tool) => tool.name)
        if (names.includes(RUN_CODE_TOOL_NAME)) {
          return names.length === 1 ? 'ptc' : 'both'
        }
        return 'native'
      }
    } catch {
      // fall through to the listing probe
    }
    try {
      const defs = listRegisteredTools(tools, agent)
      return defs.some((def) => def.name === RUN_CODE_TOOL_NAME) ? 'ptc' : 'native'
    } catch {
      return 'native'
    }
  }

  const collectSnapshot = async (agent: DshAgent | undefined): Promise<ContextSnapshot> => {
    const cwd = agent?.session?.header?.cwd
    let sandboxMode: string | undefined
    try {
      sandboxMode = options.sandboxPolicy?.resolve({ session: agent?.session })?.mode
    } catch {
      sandboxMode = undefined
    }
    let approvalPolicy: string | undefined
    try {
      approvalPolicy = options.approval?.overrideOf?.(agent?.session)
        ?? options.approval?.config?.policy
        ?? 'ask'
    } catch {
      approvalPolicy = 'ask'
    }
    const presentationMode = await detectPresentationMode(agent)
    let skills: SkillCatalogEntry[] = []
    try {
      const listed = await options.skills?.list({ cwd, scope: agent })
      skills = (listed ?? []).map((skill) => {
        const resourceBase = serializeResourceBase(skill.resourceBase)
        return {
          name: skill.name,
          description: skill.description,
          ...(skill.whenToUse === undefined ? {} : { whenToUse: skill.whenToUse }),
          ...(resourceBase === undefined ? {} : { resourceBase }),
        }
      })
      skills.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    } catch {
      skills = []
    }
    const runtimeContext: RuntimeContextInfo = {
      ...(cwd === undefined ? {} : { cwd }),
      ...(sandboxMode === undefined ? {} : { sandboxMode }),
      ...(approvalPolicy === undefined ? {} : { approvalPolicy }),
      presentationMode,
    }
    const fingerprint = JSON.stringify({
      runtimeContext,
      skills: skills.map((skill) => [skill.name, skill.description]),
    })
    return { runtimeContext, skills, presentationMode, fingerprint }
  }

  const describeContextDiff = (
    prev: ContextSnapshot,
    next: ContextSnapshot,
  ): string | undefined => {
    const lines: string[] = []
    const p = prev.runtimeContext
    const n = next.runtimeContext
    if (p.cwd !== n.cwd) lines.push('cwd: ' + String(p.cwd ?? '(none)') + ' -> ' + String(n.cwd ?? '(none)'))
    if (p.sandboxMode !== n.sandboxMode) lines.push('sandboxMode: ' + String(p.sandboxMode ?? '-') + ' -> ' + String(n.sandboxMode ?? '-'))
    if (p.approvalPolicy !== n.approvalPolicy) lines.push('approvalPolicy: ' + String(p.approvalPolicy ?? '-') + ' -> ' + String(n.approvalPolicy ?? '-'))
    if (p.presentationMode !== n.presentationMode) lines.push('presentationMode: ' + String(p.presentationMode ?? '-') + ' -> ' + String(n.presentationMode ?? '-'))
    const prevNames = new Set(prev.skills.map((skill) => skill.name))
    const nextNames = new Set(next.skills.map((skill) => skill.name))
    const added = [...nextNames].filter((name) => !prevNames.has(name))
    const removed = [...prevNames].filter((name) => !nextNames.has(name))
    if (added.length > 0) lines.push('skills added: ' + added.join(', '))
    if (removed.length > 0) lines.push('skills removed: ' + removed.join(', '))
    if (lines.length === 0) return undefined
    return 'DSH 上下文已更新：' + lines.join('；')
  }

  const computeContextUpdate = async (
    clientId: string,
    agent: DshAgent | undefined,
  ): Promise<string | undefined> => {
    const current = await collectSnapshot(agent)
    const previous = snapshots.get(clientId)
    if (previous === undefined) {
      snapshots.set(clientId, current)
      return undefined
    }
    const diff = describeContextDiff(previous, current)
    snapshots.set(clientId, current)
    return diff
  }

  const executeGetSkill = async (
    agent: DshAgent,
    args: Record<string, unknown> | undefined,
    signal: AbortSignal,
  ): Promise<{ text: string; isError: boolean }> => {
    const rawName = typeof args?.name === 'string' ? args.name.trim() : ''
    if (!rawName) {
      return { text: 'dsh_get_skill requires a non-empty string "name" argument.', isError: true }
    }
    if (!options.skills) {
      return { text: 'SKILL_SERVICE_UNAVAILABLE: no DSH skills service is mounted.', isError: true }
    }
    const lookup: DshSkillLookupOptions = {
      cwd: agent.session?.header?.cwd,
      signal,
      scope: agent,
    }
    let definition: DshSkillDefinition | undefined
    try {
      definition = await options.skills.get(rawName, lookup)
    } catch (err) {
      return { text: '读取 skill 失败：' + (err instanceof Error ? err.message : String(err)), isError: true }
    }
    if (!definition) {
      let available = ''
      try {
        const listed = await options.skills.list(lookup)
        available = listed.map((skill) => skill.name).join(', ')
      } catch {
        available = ''
      }
      return {
        text: '未知 skill "' + rawName + '"。可用 skills：' + (available || '(无)'),
        isError: true,
      }
    }
    const parts: string[] = []
    parts.push('# Skill: ' + definition.name)
    parts.push('')
    if (definition.provider) parts.push('provider: ' + definition.provider)
    if (definition.path) parts.push('path: ' + definition.path)
    parts.push('resourceBase: ' + (serializeResourceBase(definition.resourceBase) ?? '-'))
    if (definition.whenToUse) parts.push('whenToUse: ' + definition.whenToUse)
    parts.push('')
    parts.push(definition.content)
    if (definition.resourceBase?.kind === 'directory' && definition.resourceBase.path) {
      try {
        const listing = await listSkillDirectory(definition.resourceBase.path)
        if (listing) {
          parts.push('')
          parts.push('## References / 示例文件（可用 run_code 读取）')
          parts.push(listing)
        }
      } catch {
        // listing is best-effort
      }
    }
    return { text: parts.join('\n'), isError: false }
  }

  const finalizeResult = async (
    callId: string,
    rawText: string,
    isError: boolean,
    contextUpdate?: string,
  ): Promise<ToolCallResult> => {
    const withContext = contextUpdate === undefined ? {} : { contextUpdate }
    if (rawText.length <= maxResultChars) {
      return {
        callId,
        content: rawText,
        isError,
        ...withContext,
      }
    }

    await mkdir(spillDir, { recursive: true, mode: 0o700 })
    const safeId = callId.replace(/[^a-zA-Z0-9_-]/g, '_')
    const spillPath = join(spillDir, safeId + '.txt')
    await writeFile(spillPath, rawText, { encoding: 'utf8', mode: 0o700 })
    createdFiles.add(spillPath)

    const head = rawText.slice(0, maxResultChars)
    const content =
      head + '\n\n[Output truncated at ' + maxResultChars + ' chars; full ' + rawText.length + ' chars saved to ' + spillPath + ']'

    return {
      callId,
      content,
      isError,
      truncated: true,
      spillPath,
      ...withContext,
    }
  }

  const unregList = gateway.handle<ToolsListParams, ToolsListResult>(
    'tools.list',
    async (_params, clientId) => {
      const agent = options.getAgent?.()
      const snapshot = await collectSnapshot(agent)
      snapshots.set(clientId, snapshot)

      const nativeExposed = listRegisteredTools(tools, agent)
        .filter((tool) => isAllowed(tool.name))
        .map(toExposed)

      const toolsOut: ExposedToolSchema[] = []
      let ptcTools: ExposedToolSchema[] | undefined
      if (snapshot.presentationMode === 'ptc') {
        // Only directly-callable transports at the top level; native tools move
        // into ptcTools for use inside a run_code program.
        const runCode = nativeExposed.find((tool) => tool.name === RUN_CODE_TOOL_NAME)
        if (runCode) toolsOut.push(runCode)
        ptcTools = nativeExposed.filter((tool) => tool.name !== RUN_CODE_TOOL_NAME)
        if (isGetSkillEnabled()) toolsOut.push(DSH_GET_SKILL_SCHEMA)
        if (isDelegateEnabled()) toolsOut.push(DSH_DELEGATE_SCHEMA)
      } else {
        toolsOut.push(...nativeExposed)
        if (isGetSkillEnabled()) toolsOut.push(DSH_GET_SKILL_SCHEMA)
        if (isDelegateEnabled()) toolsOut.push(DSH_DELEGATE_SCHEMA)
      }

      return {
        tools: dedupeByName(toolsOut),
        runtimeContext: snapshot.runtimeContext,
        ...(snapshot.skills.length === 0 ? {} : { skills: snapshot.skills }),
        ...(ptcTools && ptcTools.length > 0 ? { ptcTools } : {}),
      }
    },
  )

  const unregCall = gateway.handle<ToolCallParams, ToolCallResult>(
    'tools.call',
    async (params, clientId) => {
      const isDelegateCall = params.name === DSH_DELEGATE_TOOL_NAME && isDelegateEnabled()
      const isGetSkillCall = params.name === DSH_GET_SKILL_TOOL_NAME && isGetSkillEnabled()
      if (!isDelegateCall && !isGetSkillCall && !isAllowed(params.name)) {
        return {
          callId: params.callId,
          content: 'Tool "' + params.name + '" is not permitted for web AI sessions.',
          isError: true,
        }
      }

      const agent = options.getAgent?.()
      if (!agent) {
        return {
          callId: params.callId,
          content: 'NO_ACTIVE_AGENT: no active Agent is available to authorize this tool call.',
          isError: true,
        }
      }

      const controller = new AbortController()
      activeCalls.set(params.callId, { controller, clientId })

      try {
        if (isGetSkillCall) {
          const fetched = await executeGetSkill(agent, params.args, controller.signal)
          const update = await computeContextUpdate(clientId, agent).catch(() => undefined)
          return await finalizeResult(params.callId, fetched.text, fetched.isError, update)
        }

        if (isDelegateCall) {
          const delegated = await executeMainAgentDelegation(
            agent,
            options.subagents,
            params.args,
            controller.signal,
          )
          const update = await computeContextUpdate(clientId, agent).catch(() => undefined)
          return await finalizeResult(params.callId, delegated.text, delegated.isError, update)
        }

        const batch = await tools.execute({
          calls: [
            {
              type: 'tool-call',
              id: params.callId,
              name: params.name,
              arguments: JSON.stringify(params.args ?? {}),
            },
          ],
          agent,
          signal: controller.signal,
        })

        const entry = batch.results[0]
        if (!entry) {
          return {
            callId: params.callId,
            content: 'Tool execution returned no result.',
            isError: true,
          }
        }

        const inner: DshToolExecutionResult = entry.result ?? {
          content: entry.content ?? [],
          isError: entry.isError,
        }
        const rawText = flattenContent(inner.content)
        const isError = Boolean(inner.isError)
        const update = await computeContextUpdate(clientId, agent).catch(() => undefined)
        return await finalizeResult(params.callId, rawText, isError, update)
      } catch (err) {
        return {
          callId: params.callId,
          content: err instanceof Error ? err.message : String(err),
          isError: true,
        }
      } finally {
        activeCalls.delete(params.callId)
      }
    },
  )

  const unregAbort = gateway.handle<ToolAbortParams, { aborted: boolean }>(
    'tools.abort',
    ({ callId }) => {
      const entry = activeCalls.get(callId)
      if (!entry) return { aborted: false }
      entry.controller.abort(new Error('Aborted by browser extension'))
      return { aborted: true }
    },
  )

  // Abort any in-flight tool calls owned by a client that just disconnected.
  const unregDisconnect = gateway.onDisconnect((clientId) => {
    for (const [callId, entry] of activeCalls) {
      if (entry.clientId !== clientId) continue
      entry.controller.abort(new Error('Client disconnected'))
      activeCalls.delete(callId)
    }
    snapshots.delete(clientId)
  })

  return () => {
    unregList()
    unregCall()
    unregAbort()
    unregDisconnect()
    for (const entry of activeCalls.values()) {
      entry.controller.abort(new Error('Tool bridge disposed'))
    }
    activeCalls.clear()
    snapshots.clear()
    // Remove spill files produced during this session.
    for (const file of createdFiles) {
      void unlink(file).catch(() => undefined)
    }
    createdFiles.clear()
  }
}
