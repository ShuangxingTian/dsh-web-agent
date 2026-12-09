import { randomUUID } from 'node:crypto'
import { mkdir, readFile, readdir, stat, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, extname, isAbsolute, join } from 'node:path'
import type {
  ExposedToolSchema,
  ProjectInstructions,
  ToolAttachment,
  RuntimeContextInfo,
  SessionSummary,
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
    readonly id?: string
    readonly seq?: number
    readonly header?: { readonly cwd?: string; readonly createdAt?: number }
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
  /** Real DSH host cancellation (aborts the active turn/tool loop). */
  cancel?(cause: { readonly kind: string; readonly reason?: string }, options?: { readonly keepInbox?: boolean }): void
}

export interface DshSubagentTreeWaiter {
  waitForTreeWork?(agent: DshAgent): Promise<boolean>
}

/** One-shot child run returned by the DSH native subagents service. */
export interface DshSubagentRunnerRun {
  readonly id: string
  readonly localAgent?: DshAgent
  readonly result: Promise<{
    readonly output: readonly DshContentBlock[]
    readonly structured?: unknown
    readonly diagnostic?: string
    readonly stopReason: string
  }>
  dispose(): Promise<void>
}

/** Provider descriptor surfaced by the DSH subagents service. */
export interface DshSubagentRunnerProvider {
  readonly name: string
  readonly inheritsParentContext?: boolean
}

/** Request accepted by the DSH native subagents service start(name, request). */
export interface DshSubagentRunStartRequest {
  readonly parent: DshAgent
  readonly prompt: readonly DshContentBlock[]
  readonly signal: AbortSignal
  readonly label?: string
  readonly maxDepth?: number
  readonly agentOptions?: Record<string, unknown>
}

/** Spec for the installed 0.2.2-rc.5 `startActivation(spec)` API. */
export interface DshSubagentActivationSpec {
  readonly provider: string
  readonly label: string
  readonly prompt: readonly DshContentBlock[]
  readonly parent: DshAgent
  readonly signal: AbortSignal
  readonly delivery: 'parent' | 'caller'
  readonly name?: string
  readonly cwd?: string
  readonly maxDepth?: number
  readonly agentOptions?: Record<string, unknown>
}

/** Activation handle returned by `startActivation(spec)`. */
export interface DshSubagentActivation {
  readonly childId: string
  readonly name: string
  readonly messageId?: string
  readonly result: Promise<{
    readonly output: readonly DshContentBlock[]
    readonly structured?: unknown
    readonly diagnostic?: string
    readonly stopReason: string
  }>
  dispose(): Promise<void>
}

/**
 * The DSH-native subagents service (ctx.subagents) used by dsh_delegate
 * mode 'isolated' to derive a clean one-shot child Agent from the bound
 * session cwd / permissions / skills. All members are optional so the bridge
 * degrades gracefully when the service is absent.
 */
export interface DshSubagentRunner extends DshSubagentTreeWaiter {
  list?(): readonly string[]
  getProvider?(name: string): DshSubagentRunnerProvider | undefined
  start?(name: string, request: DshSubagentRunStartRequest): Promise<DshSubagentRunnerRun>
  /** Installed 0.2.2-rc.5 API: establish a managed child activation. */
  startActivation?(spec: DshSubagentActivationSpec): Promise<DshSubagentActivation>
}

/** DSH session-title service (ctx.sessionTitle), used to surface session titles. */
export interface DshSessionTitleService {
  get(session: unknown): { readonly title?: string } | undefined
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
  /** DSH-native subagents service: waits for main-agent children and runs isolated one-shot children. */
  readonly subagents?: DshSubagentRunner
  /** Late resolver for the subagents service (ctx.subagents ?? ctx.get('subagents')). */
  readonly getSubagents?: () => DshSubagentRunner | undefined
  /** Expose the synchronous `dsh_delegate` main-agent delegation tool to web AI sessions (default: true). */
  readonly enableMainAgentDelegate?: boolean
  /** Live DSH skill registry (`ctx.skills`), used for the catalog and `dsh_get_skill`. */
  readonly skills?: DshSkillsService
  /** Live sandbox policy service (`ctx.sandboxPolicy`). */
  readonly sandboxPolicy?: DshSandboxPolicyService
  /** Live approval service (`ctx.approval`). */
  readonly approval?: DshApprovalService
  /** Live system-prompt service (ctx.systemPrompt), used to detect the presentation mode. */
  readonly systemPrompt?: DshSystemPromptService
  /** All live root Agents (ctx.agents.roots()), surfaced as bindable sessions. */
  readonly listAgents?: () => readonly DshAgent[]
  /** Look up one live Agent by session id (ctx.agents.get). */
  readonly getAgentById?: (sessionId: string) => DshAgent | undefined
  /** Live session-title service (ctx.sessionTitle), used for session labels. */
  readonly sessionTitle?: DshSessionTitleService
  /** Called whenever a tools.list/tools.call resolves a tab's bound DSH session. */
  readonly onSessionBound?: (clientId: string, tabId: number, sessionId: string) => void
  /**
   * Provider names excluded from dsh_delegate isolated mode (default: ['web-ai'])
   * so an isolated delegation never recurses back into the browser provider.
   */
  readonly isolatedProviderExclude?: readonly string[]
}

export const DSH_DELEGATE_TOOL_NAME = 'dsh_delegate'
export const DSH_DELEGATE_STATUS_TOOL_NAME = 'dsh_delegate_status'
export const DSH_DELEGATE_CANCEL_TOOL_NAME = 'dsh_delegate_cancel'
export const DSH_GET_SKILL_TOOL_NAME = 'dsh_get_skill'
export const DSH_ATTACH_FILE_TOOL_NAME = 'dsh_attach_file'
export const RUN_CODE_TOOL_NAME = 'run_code'

const MAX_ATTACH_BYTES = 10 * 1024 * 1024

const ATTACH_MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.json': 'application/json',
  '.csv': 'text/csv',
  '.log': 'text/plain',
  '.sv': 'text/plain',
  '.v': 'text/plain',
  '.ts': 'text/plain',
  '.js': 'text/plain',
  '.yaml': 'text/plain',
  '.yml': 'text/plain',
  '.py': 'text/plain',
  '.sh': 'text/plain',
}

const DSH_DELEGATE_SCHEMA: ExposedToolSchema = {
  name: DSH_DELEGATE_TOOL_NAME,
  description:
    'Delegate a task to DSH. mode="session" (default) continues the bound session via followup; mode="isolated" derives a clean one-shot child Agent from the bound session cwd/permissions/skills, runs it, returns the final text and releases it without polluting the main session.',
  parameters: {
    type: 'object',
    properties: {
      task: {
        type: 'string',
        description: 'Clear task description and expected deliverable for the DSH main model.',
      },
      context: {
        type: 'string',
        description:
          'Optional extra context, file paths, or constraints. For session mode, add a 2-5 line delta brief of decisions made after the previous dsh_delegate result.',
      },
      mode: {
        type: 'string',
        enum: ['session', 'isolated'],
        description:
          'session (default): continue the bound session (multi-round edits). isolated: run a clean one-shot child Agent with zero pollution to the main session (read-only research / triage / build+test).',
      },
      async: {
        type: 'boolean',
        description:
          'Set true to run the delegation in the background and return a jobId immediately (for long compile/simulation/synthesis tasks). Poll with dsh_delegate_status. Works for both modes and supports concurrent isolated jobs.',
      },
    },
    required: ['task'],
  },
}

const DSH_DELEGATE_STATUS_SCHEMA: ExposedToolSchema = {
  name: 'dsh_delegate_status',
  description:
    'Check an async dsh_delegate job. Optionally wait up to wait_ms (max 60000) for it to finish; returns status, elapsed time, and the full result once completed.',
  parameters: {
    type: 'object',
    properties: {
      job_id: { type: 'string', description: 'The jobId returned by dsh_delegate({ async: true }).' },
      wait_ms: { type: 'number', description: 'Optional max wait in milliseconds (capped at 60000).' },
    },
    required: ['job_id'],
  },
}

const DSH_DELEGATE_CANCEL_SCHEMA: ExposedToolSchema = {
  name: 'dsh_delegate_cancel',
  description: 'Cancel a running async dsh_delegate job by its jobId.',
  parameters: {
    type: 'object',
    properties: {
      job_id: { type: 'string', description: 'The jobId to cancel.' },
    },
    required: ['job_id'],
  },
}

const DSH_GET_SKILL_SCHEMA: ExposedToolSchema = {
  name: DSH_GET_SKILL_TOOL_NAME,
  description:
    'Load a DSH skill by name: returns its SKILL.md body, absolute path, resource base, and (for directory skills) a shallow list of references/examples. Use dsh_delegate to have DSH read/act on them.',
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

const DSH_ATTACH_FILE_SCHEMA: ExposedToolSchema = {
  name: DSH_ATTACH_FILE_TOOL_NAME,
  description:
    'Read a local file (image or document, <=10MB) and attach it to the current web AI conversation so the model can see it. Returns only metadata; the bytes travel out-of-band.',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Absolute or workspace-relative path to the file.' },
      caption: { type: 'string', description: 'Optional short caption shown with the file.' },
    },
    required: ['path'],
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
  // skill / delegation / attachment / other plugins
  'dsh_delegate',
  'dsh_delegate_status',
  'dsh_delegate_cancel',
  'dsh_get_skill',
  'dsh_attach_file',
  // NOTE: `run_code` is intentionally NOT allowlisted. Executing run_code
  // directly through the bridge on an idle agent writes `tool/ptc-dispatch-start`
  // outside an open turn and corrupts the DSH session log. run_code stays a
  // DSH-internal transport; web AI reaches internal tools via `dsh_delegate`.
  'skill*',
  'load_skill*',
  // LSP registers the single tool `lsp`; MCP tools are `mcp__<server>__<raw>`.
  'lsp*',
  'mcp_*',
  'mcp__*',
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

/** Build the shared delegated-task prompt lines. */
function buildDelegationPrompt(rawTask: string, rawContext: string): string[] {
  const promptParts = [
    '[Delegated from Web AI]',
    'Execute the task below. You may decide whether to handle it directly or delegate to local subagents, wait for all work to finish, and respond with a clear final summary of results and any changed files.',
    '',
    rawTask,
  ]
  if (rawContext) promptParts.push('', 'Additional context:', rawContext)
  return promptParts
}

/**
 * Really abort the host Agent's active turn/tool loop. Real DSH API is
 * `agent.cancel({ kind: 'user' }, { keepInbox: true })`; then wait briefly for
 * it to leave `running`. Returns ok:false (never fakes success) when the host
 * exposes no cancel API or the abort times out.
 */
async function abortSessionAgent(
  agent: DshAgent,
  timeoutMs = 8000,
): Promise<{ ok: boolean; message?: string }> {
  if (agent.status !== 'running') return { ok: true }
  if (typeof agent.cancel !== 'function') {
    return { ok: false, message: 'NO_ABORT_API: this DSH Agent exposes no cancel()/abort API' }
  }
  try {
    agent.cancel({ kind: 'user' }, { keepInbox: true })
  } catch (err) {
    return { ok: false, message: 'ABORT_FAILED: ' + (err instanceof Error ? err.message : String(err)) }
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
        // keep polling status until deadline
      }
    } else {
      await new Promise<void>((resolve) => setTimeout(resolve, 50))
    }
  }
  if (agent.status === 'running') return { ok: false, message: 'ABORT_TIMEOUT: agent stayed running after cancel()' }
  return { ok: true }
}

/**
 * Isolated delegation: derive a clean one-shot child Agent from the bound
 * session via the DSH native subagents service, run it, return its final text,
 * and dispose it. Zero pollution to the bound (main) session.
 */
async function executeIsolatedDelegation(
  agent: DshAgent,
  subagents: DshSubagentRunner | undefined,
  rawTask: string,
  rawContext: string,
  signal: AbortSignal,
  exclude: readonly string[] | undefined,
): Promise<{ text: string; isError: boolean }> {
  const canStart = typeof subagents?.startActivation === 'function' || typeof subagents?.start === 'function'
  if (!subagents || !canStart) {
    return {
      text: 'ISOLATED_UNAVAILABLE: DSH native subagents service is unavailable (resolved via ctx.subagents ?? ctx.get("subagents"); expected startActivation(spec) or start(name, request)); use mode="session" instead.',
      isError: true,
    }
  }
  const excluded = new Set(exclude ?? ['web-ai'])
  const listed = (subagents.list?.() ?? []).filter((name) => !excluded.has(name))
  // 0.2.2-rc.5 has no list(); probe known in-process provider names instead.
  const candidates = listed.length > 0
    ? listed
    : ['spawn', 'fork'].filter((name) => !excluded.has(name) && subagents.getProvider?.(name) !== undefined)
  const provider = candidates.includes('spawn')
    ? 'spawn'
    : (candidates.find((name) => subagents.getProvider?.(name)?.inheritsParentContext === false) ?? candidates[0])
  if (!provider) {
    return {
      text: 'ISOLATED_UNAVAILABLE: no isolated subagent provider is registered (available: '
        + ((subagents.list?.() ?? []).join(', ') || 'none')
        + '); use mode="session" instead.',
      isError: true,
    }
  }
  const promptText = buildDelegationPrompt(rawTask, rawContext).join('\n')
  let run: DshSubagentRunnerRun
  try {
    if (typeof subagents.startActivation === 'function') {
      const activation = await subagents.startActivation({
        provider,
        label: 'web-ai isolated',
        prompt: [{ type: 'text', text: promptText }],
        parent: agent,
        signal,
        delivery: 'caller',
      })
      run = {
        id: activation.childId,
        result: activation.result,
        dispose: async () => { await activation.dispose() },
      }
    } else {
      run = await subagents.start!(provider, {
        parent: agent,
        prompt: [{ type: 'text', text: promptText }],
        signal,
        label: 'web-ai isolated',
      })
    }
  } catch (err) {
    return { text: 'ISOLATED_DELEGATE_FAILED: ' + (err instanceof Error ? err.message : String(err)), isError: true }
  }
  try {
    const res = await run.result
    const text = flattenContent(res.output ?? []).trim()
    const ok = res.stopReason === 'completed'
    if (!text) {
      return {
        text: ok
          ? 'DSH isolated agent finished without producing assistant text.'
          : (res.diagnostic ?? 'DSH isolated delegation failed (' + res.stopReason + ').'),
        isError: !ok,
      }
    }
    return { text, isError: !ok }
  } catch (err) {
    return { text: 'ISOLATED_DELEGATE_FAILED: ' + (err instanceof Error ? err.message : String(err)), isError: true }
  } finally {
    await run.dispose().catch(() => undefined)
  }
}

async function executeMainAgentDelegation(
  agent: DshAgent,
  subagents: DshSubagentRunner | undefined,
  args: Record<string, unknown> | undefined,
  signal: AbortSignal,
  options: { readonly isolatedProviderExclude?: readonly string[] } = {},
): Promise<{ text: string; isError: boolean }> {
  const rawTask = typeof args?.task === 'string' ? args.task.trim() : ''
  if (!rawTask) {
    return { text: 'dsh_delegate requires a non-empty string "task" argument.', isError: true }
  }
  const rawContext = typeof args?.context === 'string' ? args.context.trim() : ''
  const mode = args?.mode === 'isolated' ? 'isolated' : 'session'
  if (mode === 'isolated') {
    return await executeIsolatedDelegation(agent, subagents, rawTask, rawContext, signal, options.isolatedProviderExclude)
  }
  if (typeof agent.followup !== 'function' || typeof agent.whenIdle !== 'function') {
    return {
      text: 'MAIN_AGENT_UNAVAILABLE: active DSH Agent does not expose followup()/whenIdle() for delegation.',
      isError: true,
    }
  }
  const promptParts = buildDelegationPrompt(rawTask, rawContext)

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
  readonly sessionId?: string
  cancelDelegate?: () => Promise<{ ok: boolean; message?: string }>
}

interface ContextSnapshot {
  readonly runtimeContext: RuntimeContextInfo
  readonly skills: readonly SkillCatalogEntry[]
  readonly presentationMode: 'native' | 'ptc' | 'both'
  readonly projectInstructions?: ProjectInstructions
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

interface DelegateJob {
  readonly id: string
  readonly startedAt: number
  readonly controller: AbortController
  readonly mode: 'session' | 'isolated'
  readonly agent: DshAgent
  readonly sessionId: string
  cancelRequested: boolean
  status: 'running' | 'completed' | 'cancelled' | 'failed'
  text?: string
  isError?: boolean
  finishedAt?: number
  readonly done: Promise<void>
  readonly finish: () => void
}

const PROJECT_INSTRUCTION_FILES = ['AGENTS.md', 'CLAUDE.md'] as const
const PROJECT_INSTRUCTIONS_MAX_CHARS = 3000

async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile()
  } catch {
    return false
  }
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory()
  } catch {
    return false
  }
}

/**
 * Collect AGENTS.md / CLAUDE.md from the session cwd upward to the project root
 * (nearest ancestor containing .git), ancestors first, capped in length.
 */
async function collectProjectInstructions(
  cwd: string | undefined,
): Promise<ProjectInstructions | undefined> {
  if (!cwd) return undefined
  const dirs: string[] = []
  let current = cwd
  for (let depth = 0; depth < 64; depth += 1) {
    dirs.push(current)
    const parent = join(current, '..')
    if (parent === current) break
    if (await isDirectory(join(current, '.git'))) break
    current = parent
  }
  const ordered = dirs.slice().reverse()
  const sources: string[] = []
  const chunks: string[] = []
  for (const dir of ordered) {
    for (const fileName of PROJECT_INSTRUCTION_FILES) {
      const path = join(dir, fileName)
      if (!(await isFile(path))) continue
      let text = ''
      try {
        text = await readFile(path, 'utf8')
      } catch {
        continue
      }
      const trimmed = text.trim()
      if (!trimmed) continue
      sources.push(path)
      chunks.push('<!-- ' + path + ' -->\n' + trimmed)
    }
  }
  if (chunks.length === 0) return undefined
  const joined = chunks.join('\n\n')
  if (joined.length <= PROJECT_INSTRUCTIONS_MAX_CHARS) {
    return { sources, content: joined }
  }
  return {
    sources,
    content:
      joined.slice(0, PROJECT_INSTRUCTIONS_MAX_CHARS)
      + '\n\n[已截断，完整内容请通过 dsh_delegate 让 DSH 读取上述来源文件]',
    truncated: true,
  }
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
  // Async dsh_delegate jobs keyed by jobId.
  const delegateJobs = new Map<string, DelegateJob>()

  /** All live root Agents that a webpage may explicitly bind to. */
  const listRootAgents = (): readonly DshAgent[] => {
    try {
      return options.listAgents?.() ?? []
    } catch {
      return []
    }
  }

  /** Resolve the Agent for a target session id, or the default active root when omitted. */
  const resolveAgent = (targetSessionId?: string): DshAgent | undefined => {
    if (targetSessionId) {
      try {
        const exact = options.getAgentById?.(targetSessionId)
        if (exact) return exact
      } catch {
        // fall through to the active root
      }
    }
    return options.getAgent?.()
  }

  const titleOf = (agent: DshAgent): string | undefined => {
    try {
      const title = options.sessionTitle?.get(agent.session)?.title
      return typeof title === 'string' && title.trim() ? title.trim() : undefined
    } catch {
      return undefined
    }
  }

  /** Project one Agent into the wire SessionSummary shape. */
  const toSessionSummary = (agent: DshAgent): SessionSummary => {
    const title = titleOf(agent)
    const cwd = agent.session?.header?.cwd
    const summary: { sessionId: string; title?: string; cwd?: string; status?: string } = { sessionId: agent.id }
    if (title !== undefined) summary.title = title
    if (cwd !== undefined) summary.cwd = cwd
    if (agent.status !== undefined) summary.status = agent.status
    return summary
  }

  /** Snapshot cache key: one entry per client+tab, so switching the bound session in a tab diffs correctly. */
  const snapshotKey = (clientId: string, tabId: number): string =>
    clientId + '|' + tabId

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
  // dsh_attach_file is a self-contained bridge tool; only an explicit deny hides it.
  const isAttachEnabled = (): boolean => !isDenied(DSH_ATTACH_FILE_TOOL_NAME)

  const createDelegateJob = (agent: DshAgent, mode: 'session' | 'isolated'): DelegateJob => {
    let finish = (): void => {}
    const done = new Promise<void>((resolve) => {
      finish = resolve
    })
    const job: DelegateJob = {
      id: 'job-' + randomUUID(),
      startedAt: Date.now(),
      controller: new AbortController(),
      mode,
      agent,
      sessionId: agent.id,
      cancelRequested: false,
      status: 'running',
      done,
      finish,
    }
    delegateJobs.set(job.id, job)
    return job
  }

  const finishDelegateJob = (job: DelegateJob): void => {
    job.finishedAt = Date.now()
    job.finish()
  }

  const runDelegateJob = async (
    job: DelegateJob,
    agent: DshAgent,
    args: Record<string, unknown> | undefined,
  ): Promise<void> => {
    try {
      const delegated = await executeMainAgentDelegation(agent, options.subagents ?? options.getSubagents?.(), args, job.controller.signal, {
        isolatedProviderExclude: options.isolatedProviderExclude,
      })
      job.text = delegated.text
      job.isError = delegated.isError
      job.status = job.cancelRequested || job.controller.signal.aborted ? 'cancelled' : 'completed'
    } catch (err) {
      job.text = err instanceof Error ? err.message : String(err)
      job.isError = true
      job.status = job.cancelRequested || job.controller.signal.aborted ? 'cancelled' : 'failed'
    } finally {
      finishDelegateJob(job)
    }
  }

  /** True when another unfinished session-mode delegation already owns this session. */
  const hasRunningSessionJob = (sessionId: string): boolean =>
    [...delegateJobs.values()].some(
      (job) => job.status === 'running' && job.mode === 'session' && job.sessionId === sessionId,
    )

  /** Really cancel one running delegate job (isolated: dispose child; session: host cancel). */
  const cancelRunningJob = async (job: DelegateJob): Promise<{ ok: boolean; message?: string }> => {
    if (job.status !== 'running') return { ok: true }
    if (job.mode === 'isolated') {
      job.cancelRequested = true
      job.controller.abort(new Error('Cancelled by web AI'))
      return { ok: true }
    }
    // session mode: abort the real host Agent turn/tool loop
    const result = await abortSessionAgent(job.agent)
    if (!result.ok) {
      job.cancelRequested = false
      return result
    }
    job.cancelRequested = true
    // Unblock the waiting loop if it has not observed idle yet.
    job.controller.abort(new Error('Cancelled by web AI'))
    return { ok: true }
  }

  const waitForJob = async (job: DelegateJob, waitMs: number): Promise<void> => {
    if (job.status !== 'running' || waitMs <= 0) return
    await Promise.race([
      job.done,
      new Promise<void>((resolve) => setTimeout(resolve, waitMs)),
    ])
  }

  const delegateStatusResult = (job: DelegateJob): { text: string; isError: boolean } => {
    const elapsed = (job.finishedAt ?? Date.now()) - job.startedAt
    if (job.status === 'completed') return { text: job.text ?? '', isError: Boolean(job.isError) }
    if (job.status === 'failed') return { text: job.text ?? 'delegation failed', isError: true }
    if (job.status === 'cancelled') {
      return { text: JSON.stringify({ jobId: job.id, status: 'cancelled', elapsedMs: elapsed }), isError: false }
    }
    return {
      text: JSON.stringify({ jobId: job.id, status: 'running', elapsedMs: elapsed, startedAt: job.startedAt }),
      isError: false,
    }
  }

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
    let projectInstructions: ProjectInstructions | undefined
    try {
      projectInstructions = await collectProjectInstructions(cwd)
    } catch {
      projectInstructions = undefined
    }
    const sessionId = agent?.id
    const runtimeContext: RuntimeContextInfo = {
      ...(sessionId === undefined ? {} : { sessionId }),
      ...(cwd === undefined ? {} : { cwd }),
      ...(sandboxMode === undefined ? {} : { sandboxMode }),
      ...(approvalPolicy === undefined ? {} : { approvalPolicy }),
      presentationMode,
    }
    const fingerprint = JSON.stringify({
      runtimeContext,
      skills: skills.map((skill) => [skill.name, skill.description]),
      projectInstructions:
        projectInstructions === undefined
          ? null
          : { sources: projectInstructions.sources, content: projectInstructions.content },
    })
    return {
      runtimeContext,
      skills,
      presentationMode,
      ...(projectInstructions === undefined ? {} : { projectInstructions }),
      fingerprint,
    }
  }

  const describeContextDiff = (
    prev: ContextSnapshot,
    next: ContextSnapshot,
  ): string | undefined => {
    const lines: string[] = []
    const p = prev.runtimeContext
    const n = next.runtimeContext
    if (p.sessionId !== n.sessionId) lines.push('sessionId: ' + String(p.sessionId ?? '(none)') + ' -> ' + String(n.sessionId ?? '(none)'))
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
    const prevPi = prev.projectInstructions === undefined ? '' : JSON.stringify(prev.projectInstructions)
    const nextPi = next.projectInstructions === undefined ? '' : JSON.stringify(next.projectInstructions)
    if (prevPi !== nextPi) {
      lines.push('projectInstructions 已更新：' + (next.projectInstructions ? next.projectInstructions.sources.join(', ') : '(无)'))
    }
    if (lines.length === 0) return undefined
    return 'DSH 上下文已更新：' + lines.join('；')
  }

  const computeContextUpdate = async (
    key: string,
    agent: DshAgent | undefined,
  ): Promise<string | undefined> => {
    const current = await collectSnapshot(agent)
    const previous = snapshots.get(key)
    if (previous === undefined) {
      snapshots.set(key, current)
      return undefined
    }
    const diff = describeContextDiff(previous, current)
    snapshots.set(key, current)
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
          parts.push('## References / 示例文件（可通过 dsh_delegate 让 DSH 读取）')
          parts.push(listing)
        }
      } catch {
        // listing is best-effort
      }
    }
    return { text: parts.join('\n'), isError: false }
  }

  const executeAttachFile = async (
    agent: DshAgent,
    args: Record<string, unknown> | undefined,
    signal: AbortSignal,
  ): Promise<{ text: string; isError: boolean; attachments?: ToolAttachment[] }> => {
    const rawPath = typeof args?.path === 'string' ? args.path.trim() : ''
    if (!rawPath) {
      return { text: 'dsh_attach_file requires a non-empty "path" argument.', isError: true }
    }
    const cwd = agent.session?.header?.cwd
    const fullPath = isAbsolute(rawPath) ? rawPath : cwd ? join(cwd, rawPath) : rawPath
    let stats
    try {
      stats = await stat(fullPath)
    } catch {
      return { text: '文件不存在或无法读取: ' + fullPath, isError: true }
    }
    if (!stats.isFile()) {
      return { text: '不是普通文件: ' + fullPath, isError: true }
    }
    if (stats.size > MAX_ATTACH_BYTES) {
      return {
        text: '文件过大（' + stats.size + ' bytes），上限为 10MB',
        isError: true,
      }
    }
    let buffer
    try {
      buffer = await readFile(fullPath)
    } catch (err) {
      return { text: '读取文件失败: ' + (err instanceof Error ? err.message : String(err)), isError: true }
    }
    if (signal.aborted) {
      return { text: '已取消', isError: true }
    }
    const name = basename(fullPath)
    const mimeType = ATTACH_MIME_BY_EXT[extname(fullPath).toLowerCase()] ?? 'application/octet-stream'
    const caption = typeof args?.caption === 'string' ? args.caption.trim() : ''
    const lines = ['已附加文件：' + name, 'mimeType: ' + mimeType, 'size: ' + stats.size + ' bytes']
    if (caption) lines.push('caption: ' + caption)
    return {
      text: lines.join('\n'),
      isError: false,
      attachments: [{ name, mimeType, base64: buffer.toString('base64'), size: stats.size }],
    }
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
    async (params, clientId) => {
      const agent = resolveAgent(params?.targetSessionId)
      const snapshot = await collectSnapshot(agent)
      snapshots.set(snapshotKey(clientId, params.tabId), snapshot)
      if (agent) options.onSessionBound?.(clientId, params.tabId, agent.id)

      // `run_code` is never exposed for direct top-level invocation: doing so on
      // an idle agent writes tool/ptc-dispatch-* outside an open turn and corrupts
      // the DSH session. Internal tools are reached via dsh_delegate instead.
      const nativeExposed = listRegisteredTools(tools, agent)
        .filter((tool) => tool.name !== RUN_CODE_TOOL_NAME && isAllowed(tool.name))
        .map(toExposed)

      const toolsOut: ExposedToolSchema[] = []
      const pushBuiltins = (): void => {
        if (isGetSkillEnabled()) toolsOut.push(DSH_GET_SKILL_SCHEMA)
        if (isAttachEnabled()) toolsOut.push(DSH_ATTACH_FILE_SCHEMA)
        if (isDelegateEnabled()) {
          toolsOut.push(DSH_DELEGATE_SCHEMA, DSH_DELEGATE_STATUS_SCHEMA, DSH_DELEGATE_CANCEL_SCHEMA)
        }
      }
      // PTC mode: expose ONLY the safe self-authored bridge tools that the webpage
      // can actually call directly (dsh_delegate / dsh_delegate_status /
      // dsh_delegate_cancel / dsh_get_skill / dsh_attach_file). Native DSH tools
      // and run_code stay internal and are reached via dsh_delegate. No ptcTools
      // reference list is emitted (the protocol field stays optional/compatible).
      // Native mode: also expose the native tool schemas directly.
      if (snapshot.presentationMode !== 'ptc') {
        toolsOut.push(...nativeExposed)
      }
      pushBuiltins()

      const availableSessions = listRootAgents().map(toSessionSummary)
      return {
        tools: dedupeByName(toolsOut),
        runtimeContext: snapshot.runtimeContext,
        ...(snapshot.skills.length === 0 ? {} : { skills: snapshot.skills }),
        ...(snapshot.projectInstructions === undefined ? {} : { projectInstructions: snapshot.projectInstructions }),
        ...(agent === undefined ? {} : { sessionInfo: toSessionSummary(agent) }),
        ...(availableSessions.length === 0 ? {} : { availableSessions }),
      }
    },
  )

  const unregCall = gateway.handle<ToolCallParams, ToolCallResult>(
    'tools.call',
    async (params, clientId) => {
      const isDelegateCall = params.name === DSH_DELEGATE_TOOL_NAME && isDelegateEnabled()
      const isDelegateStatusCall = params.name === DSH_DELEGATE_STATUS_TOOL_NAME && isDelegateEnabled()
      const isDelegateCancelCall = params.name === DSH_DELEGATE_CANCEL_TOOL_NAME && isDelegateEnabled()
      const isGetSkillCall = params.name === DSH_GET_SKILL_TOOL_NAME && isGetSkillEnabled()
      const isAttachCall = params.name === DSH_ATTACH_FILE_TOOL_NAME && isAttachEnabled()
      // Hard reject top-level run_code regardless of any allowlist: executing it
      // through the bridge on an idle agent corrupts the DSH session log.
      if (params.name === RUN_CODE_TOOL_NAME) {
        return {
          callId: params.callId,
          content:
            'Tool "run_code" cannot be called directly from a web AI session. '
            + 'run_code runs inside DSH; delegate tasks to dsh_delegate (async: true for long jobs + dsh_delegate_status).',
          isError: true,
        }
      }
      if (!isDelegateCall && !isDelegateStatusCall && !isDelegateCancelCall && !isGetSkillCall && !isAttachCall && !isAllowed(params.name)) {
        return {
          callId: params.callId,
          content: 'Tool "' + params.name + '" is not permitted for web AI sessions.',
          isError: true,
        }
      }

      const agent = resolveAgent(params.targetSessionId)
      if (!agent) {
        return {
          callId: params.callId,
          content: 'NO_ACTIVE_AGENT: no active Agent is available to authorize this tool call.',
          isError: true,
        }
      }
      options.onSessionBound?.(clientId, params.tabId, agent.id)

      const controller = new AbortController()
      activeCalls.set(params.callId, { controller, clientId, sessionId: agent.id })

      try {
        if (isAttachCall) {
          const attached = await executeAttachFile(agent, params.args, controller.signal)
          if (attached.attachments) {
            return {
              callId: params.callId,
              content: attached.text,
              isError: attached.isError,
              attachments: attached.attachments,
            }
          }
          return await finalizeResult(params.callId, attached.text, attached.isError)
        }

        if (isGetSkillCall) {
          const fetched = await executeGetSkill(agent, params.args, controller.signal)
          const update = await computeContextUpdate(snapshotKey(clientId, params.tabId), agent).catch(() => undefined)
          return await finalizeResult(params.callId, fetched.text, fetched.isError, update)
        }

        if (isDelegateStatusCall) {
          const jobId = typeof params.args?.job_id === 'string' ? params.args.job_id : ''
          const job = delegateJobs.get(jobId)
          if (!job) {
            return { callId: params.callId, content: '未知 job_id: ' + jobId, isError: true }
          }
          const waitMs = typeof params.args?.wait_ms === 'number'
            ? Math.max(0, Math.min(params.args.wait_ms, 60000))
            : 0
          await waitForJob(job, waitMs)
          const status = delegateStatusResult(job)
          const update = await computeContextUpdate(snapshotKey(clientId, params.tabId), agent).catch(() => undefined)
          return await finalizeResult(params.callId, status.text, status.isError, update)
        }

        if (isDelegateCancelCall) {
          const jobId = typeof params.args?.job_id === 'string' ? params.args.job_id : ''
          const job = delegateJobs.get(jobId)
          if (!job) {
            return { callId: params.callId, content: '未知 job_id: ' + jobId, isError: true }
          }
          if (job.status === 'running') {
            const cancelled = await cancelRunningJob(job)
            if (!cancelled.ok) {
              return await finalizeResult(
                params.callId,
                'CANCEL_FAILED: ' + (cancelled.message ?? 'unable to cancel the underlying DSH session'),
                true,
              )
            }
            await waitForJob(job, 6000)
            if (job.status === 'running') {
              return await finalizeResult(
                params.callId,
                'CANCEL_TIMEOUT: abort was requested but the delegate job is still running',
                true,
              )
            }
          }
          const elapsed = (job.finishedAt ?? Date.now()) - job.startedAt
          return await finalizeResult(
            params.callId,
            JSON.stringify({ jobId: job.id, status: job.status, elapsedMs: elapsed }),
            false,
          )
        }

        if (isDelegateCall) {
          const delegateMode = params.args?.mode === 'isolated' ? 'isolated' : 'session'
          // Never silently queue a second session-mode delegation on a busy session.
          if (delegateMode === 'session' && (agent.status === 'running' || hasRunningSessionJob(agent.id))) {
            return await finalizeResult(
              params.callId,
              'SESSION_BUSY: 当前会话正在运行其他任务，无法再执行 session 模式委派。请等待其完成、先取消，或改用 mode="isolated"。',
              true,
            )
          }
          if (params.args?.async === true) {
            const job = createDelegateJob(agent, delegateMode)
            void runDelegateJob(job, agent, params.args)
            return await finalizeResult(
              params.callId,
              JSON.stringify({ jobId: job.id, status: 'running', startedAt: job.startedAt }),
              false,
            )
          }
          if (delegateMode === 'session') {
            const entry = activeCalls.get(params.callId)
            if (entry) entry.cancelDelegate = () => abortSessionAgent(agent)
          }
          const delegated = await executeMainAgentDelegation(
            agent,
            options.subagents ?? options.getSubagents?.(),
            params.args,
            controller.signal,
            { isolatedProviderExclude: options.isolatedProviderExclude },
          )
          const update = await computeContextUpdate(snapshotKey(clientId, params.tabId), agent).catch(() => undefined)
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
        const update = await computeContextUpdate(snapshotKey(clientId, params.tabId), agent).catch(() => undefined)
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

  const unregAbort = gateway.handle<ToolAbortParams, { aborted: boolean; error?: string }>(
    'tools.abort',
    async ({ callId }) => {
      const entry = activeCalls.get(callId)
      if (!entry) return { aborted: false }
      if (entry.cancelDelegate) {
        const result = await entry.cancelDelegate()
        if (!result.ok) return { aborted: false, error: result.message }
      }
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
    for (const key of [...snapshots.keys()]) {
      if (key === clientId || key.startsWith(clientId + '|')) snapshots.delete(key)
    }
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
    for (const job of delegateJobs.values()) {
      if (job.status !== 'running') continue
      if (job.mode === 'session') {
        try {
          job.agent.cancel?.({ kind: 'user' }, { keepInbox: true })
        } catch {
          // best-effort real abort during teardown
        }
      }
      job.cancelRequested = true
      job.controller.abort(new Error('Tool bridge disposed'))
      job.status = 'cancelled'
      job.finishedAt = Date.now()
      job.finish()
    }
    delegateJobs.clear()
    // Remove spill files produced during this session.
    for (const file of createdFiles) {
      void unlink(file).catch(() => undefined)
    }
    createdFiles.clear()
  }
}
