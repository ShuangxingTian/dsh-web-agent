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

/** One rc.5 assistant-stream record (dsh-llm AssistantStreamRecord), plus legacy flat chunks. */
export interface DshStreamRecordLike {
  readonly type?: string
  /** rc.5 text-chunks payload. */
  readonly texts?: readonly string[]
  /** rc.5 chunk wrapper: { type: 'text-delta' | 'reasoning-delta', text }. */
  readonly chunk?: { readonly type?: string; readonly text?: string }
  /** Legacy flat-chunk fields (pre-rc.5 hosts). */
  readonly text?: string
  readonly delta?: string
}

export interface DshSessionEventLike {
  readonly seq?: number
  readonly type: string
  readonly data?: {
    readonly message?: { readonly content?: readonly DshContentBlock[] }
    readonly stream?: readonly DshStreamRecordLike[]
  }
}

/** User message shape accepted by followup/steer/inject/send on the host Agent. */
export interface DshUserMessage {
  readonly id: string
  readonly role: 'user'
  readonly content: readonly DshContentBlock[]
  readonly source: { readonly kind: string }
}

/** Minimal DSH Agent handle: authorizes tool execution and optionally accepts main-agent follow-ups. */
export interface DshAgent {
  readonly id: string
  readonly status?: 'idle' | 'running'
  readonly session?: {
    readonly id?: string
    readonly seq?: number
    readonly header?: {
      readonly cwd?: string
      readonly createdAt?: number
      /** rc.5 SessionHeader.origin: only value 'subagent' marks a delegated child session. */
      readonly origin?: string
      /** rc.5 SessionHeader.delegationDepth: absent/0 for top-level, parent+1 for children. */
      readonly delegationDepth?: number
      readonly parentSession?: string
      readonly agentPreset?: string
    }
    snapshotEvents?(): readonly DshSessionEventLike[]
  }
  /** rc.5 AgentOptions augmentation stamped by dsh-subagent (child depth). */
  readonly options?: { readonly subagentDepth?: number }
  readonly ctx?: {
    on?(event: string, listener: (...args: unknown[]) => void): () => void
  }
  followup?(message: DshUserMessage): void
  /** rc.5: inject into the currently running turn (next-step). */
  steer?(message: DshUserMessage): void
  /** rc.5: queue a message for a later step/turn. */
  inject?(message: DshUserMessage): void
  /** rc.5 unified delivery: target 'next-step' (steer) or 'next-turn' (queue). */
  send?(message: DshUserMessage, target: 'next-turn' | 'next-step', wakeup: boolean): void
  /** rc.5 queued inbox buckets, when the host exposes them. */
  readonly inbox?: {
    readonly nextTurn?: readonly unknown[]
    readonly nextStep?: readonly unknown[]
  }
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

/** Host skill invocation policy (dsh-skill SkillInvocationPolicy). */
export interface DshSkillInvocation {
  readonly modelInvocable?: boolean
  readonly userInvocable?: boolean
}

/** Invocation-neutral skill summary from `ctx.skills.list()`. */
export interface DshSkillSummary {
  readonly name: string
  readonly description: string
  readonly whenToUse?: string
  readonly resourceBase?: DshSkillResourceBase
  /** rc.5: required on host summaries; optional here for older-host tolerance. */
  readonly invocation?: DshSkillInvocation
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
  /** Absolute delegation-depth cap (host semantics: computed child depth must be <= this). */
  readonly maxDepth?: number
  /** Spawning agent, passed through untouched by the host manager on the external path. */
  readonly parent?: DshAgent
}

export interface DshSubagentResult {
  readonly output: readonly DshContentBlock[]
  readonly diagnostic?: string
  readonly stopReason: 'completed' | 'aborted' | 'error' | 'max-tokens' | 'refusal'
  /** Direction-B landing metadata (webpage turns only). */
  readonly tabId?: number
  readonly clientId?: string
  readonly boundSessionId?: string | null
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
