import { randomUUID } from 'node:crypto'
import { mkdir, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type {
  ExposedToolSchema,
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
}

export const DSH_DELEGATE_TOOL_NAME = 'dsh_delegate'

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
 * Full workspace allowlist (read + write + terminal + skill/lsp/mcp).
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

  const isDenied = (name: string): boolean =>
    denyPatterns.some((pattern) => matchesPattern(name, pattern))

  const isAllowed = (name: string): boolean => {
    // deny always wins over allow (prevents e.g. web_ai_subagent loops)
    if (isDenied(name)) return false
    return allowPatterns.some((pattern) => matchesPattern(name, pattern))
  }

  const isDelegateEnabled = (): boolean => enableDelegate && isAllowed(DSH_DELEGATE_TOOL_NAME)

  const finalizeResult = async (
    callId: string,
    rawText: string,
    isError: boolean,
  ): Promise<ToolCallResult> => {
    if (rawText.length <= maxResultChars) {
      return {
        callId,
        content: rawText,
        isError,
      }
    }

    await mkdir(spillDir, { recursive: true, mode: 0o700 })
    const safeId = callId.replace(/[^a-zA-Z0-9_-]/g, '_')
    const spillPath = join(spillDir, `${safeId}.txt`)
    await writeFile(spillPath, rawText, { encoding: 'utf8', mode: 0o700 })
    createdFiles.add(spillPath)

    const head = rawText.slice(0, maxResultChars)
    const content =
      `${head}\n\n[Output truncated at ${maxResultChars} chars; full ${rawText.length} chars saved to ${spillPath}]`

    return {
      callId,
      content,
      isError,
      truncated: true,
      spillPath,
    }
  }

  const unregList = gateway.handle<ToolsListParams, ToolsListResult>(
    'tools.list',
    () => {
      const agent = options.getAgent?.()
      const exposed: ExposedToolSchema[] = listRegisteredTools(tools, agent)
        .filter((tool) => isAllowed(tool.name))
        .map((tool) => ({
          name: tool.name,
          description: tool.description,
          parameters: tool.parameters,
        }))
      if (isDelegateEnabled() && !exposed.some((t) => t.name === DSH_DELEGATE_TOOL_NAME)) {
        exposed.push(DSH_DELEGATE_SCHEMA)
      }
      return { tools: exposed }
    },
  )

  const unregCall = gateway.handle<ToolCallParams, ToolCallResult>(
    'tools.call',
    async (params, clientId) => {
      const isDelegateCall = params.name === DSH_DELEGATE_TOOL_NAME && isDelegateEnabled()
      if (!isDelegateCall && !isAllowed(params.name)) {
        return {
          callId: params.callId,
          content: `Tool "${params.name}" is not permitted for web AI sessions.`,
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
        if (isDelegateCall) {
          const delegated = await executeMainAgentDelegation(
            agent,
            options.subagents,
            params.args,
            controller.signal,
          )
          return await finalizeResult(params.callId, delegated.text, delegated.isError)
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
        return await finalizeResult(params.callId, rawText, isError)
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
    // Remove spill files produced during this session.
    for (const file of createdFiles) {
      void unlink(file).catch(() => undefined)
    }
    createdFiles.clear()
  }
}
