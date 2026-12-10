/**
 * DSH host interface types (single source of truth for the compat layer).
 * Pure type declarations with no runtime imports; bridge/ and index.ts
 * depend on these shapes instead of reaching into host internals directly.
 */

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

/** Live root-agent registry (ctx.agents) shape. */
export interface AgentRegistryLike {
  currentInitiator?(): DshAgent | undefined
  list?(): readonly DshAgent[]
  roots?(): readonly DshAgent[]
  get?(sessionId: string): DshAgent | undefined
}

/** Start-request shape handed to a DSH subagent provider (e.g. web-ai). */
export interface DshSubagentStartRequest {
  readonly cwd: string
  readonly agentPreset?: string
  readonly label?: string
  readonly prompt: readonly DshContentBlock[]
  readonly signal: AbortSignal
  readonly maxDepth?: number
}

export interface DshSubagentResult {
  readonly output: readonly DshContentBlock[]
  readonly diagnostic?: string
  readonly stopReason: 'completed' | 'aborted' | 'error' | 'max-tokens' | 'refusal'
}

export interface DshSubagentRun {
  readonly id: string
  readonly result: Promise<DshSubagentResult>
  dispose(): Promise<void>
}

export interface DshSubagentProvider {
  readonly name: string
  readonly capabilities: {
    readonly agentOptions: boolean
    readonly agentPreset: boolean
    readonly outputSchema: boolean
    readonly depthLimit: boolean
  }
  readonly inheritsParentContext: boolean
  start(request: DshSubagentStartRequest): Promise<DshSubagentRun>
}

export interface DshSubagentsService {
  registerProvider(provider: DshSubagentProvider): () => void
}
