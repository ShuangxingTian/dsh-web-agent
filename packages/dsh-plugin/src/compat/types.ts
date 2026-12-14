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
    on?(event: string, listener: (...args: unknown[]) => void, options?: { global?: boolean }): () => void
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
  /** Durable child session id (0.3.0-rc.1 activations; preserved for lookup/resume). */
  readonly childId?: string
  /** Model-facing child name (slash-separated path from the root), when known. */
  readonly name?: string
  /** Accepted initial inbox message id (local continuable children), when known. */
  readonly messageId?: string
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
  /**
   * 0.3.0-rc.1 API: steer one follow-up message to another live continuable
   * member of the same subagent tree (sender must be the exact live parent
   * Agent). Resolves with the accepted inbox message id; cancellation in
   * options stops only pre-acceptance work.
   */
  sendMessage?(
    sender: DshAgent,
    targetId: string,
    content: readonly DshContentBlock[],
    options: { readonly signal: AbortSignal },
  ): Promise<string>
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
  /**
   * Resolve the conditional tool set for one agent run (host dsh-tools
   * ResolvedToolSet; opaque here, forwarded to the pipeline batch input so
   * 'when'-gated tools resolve inside ToolExecutionPipeline).
   */
  resolve?(request: { readonly agent?: DshAgent; readonly signal?: AbortSignal }): unknown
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

/**
 * Resolved sandbox authority for one execution (host dsh-sandbox
 * SandboxExecutionPolicy). The host resolver always supplies mode and
 * workspaceRoot; they stay optional here so older-host / fake resolutions
 * degrade without fabricating values.
 */
export interface DshSandboxExecutionPolicy {
  readonly mode?: string
  readonly workspaceRoot?: string
  /** Extra writable roots beyond workspaceRoot (absent = none). */
  readonly additionalWritableRoots?: readonly string[]
  /** Owning session id, when the call is session-scoped. */
  readonly sessionId?: string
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
  /** rc.5 (0.2.2-rc.5 dsh-agent): read-only turn-boundary projection of a session. */
  turnBoundaryOf?(session: DshAgent['session']): DshTurnBoundaryProjection | undefined
}

/**
 * Turn-boundary projection of a session (host dsh-agent TurnBoundaryProjection,
 * folded from turn/step boundary events). openTurnStartSeq is null between
 * turns; lastTurn is the most recent turn/start number (0 before the first).
 */
export interface DshTurnBoundaryProjection {
  readonly openTurnStartSeq?: number | null
  readonly lastStepStartSeq?: number | null
  readonly lastStepBoundary?: { readonly kind: 'start' | 'end'; readonly seq: number } | null
  readonly lastTurn?: number
}

/**
 * Agent-preset registry service (host dsh-agent-preset-registry, registered
 * as ctx.agentPresets). defaultId is a getter on the host service.
 * composedPreset(ctx) resolves the preset of a live Agent context;
 * presetForSession(session) reads the committed per-session selection
 * (null when none was ever selected).
 */
export interface DshAgentPresetsService {
  readonly defaultId?: string
  composedPreset?(ctx: unknown): string | undefined
  presetForSession?(session: unknown): string | null | undefined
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

/** Lossless JSON value transferable across the PTC runtime seam (host dsh-ptc-runtime). */
export type DshPtcJsonValue =
  | null
  | boolean
  | number
  | string
  | readonly DshPtcJsonValue[]
  | { readonly [key: string]: DshPtcJsonValue }

/** One host-side function exposed to a PTC program (args/results are lossless JSON). */
export type DshPtcBindingFunction = (args: unknown) => Promise<DshPtcJsonValue>

/** Program-visible typed rejection contract for one binding namespace. */
export interface DshPtcBindingErrorClass {
  readonly name: string
  readonly memberNameProperty: string
}

/** A named group of binding functions exposed to the program as one global object. */
export interface DshPtcBindingNamespace {
  readonly global: string
  readonly functions: Record<string, DshPtcBindingFunction>
  readonly errorClass?: DshPtcBindingErrorClass
}

/** Caller inputs for one PTC program (host dsh-ptc-runtime PtcRunRequest). */
export interface DshPtcRunRequest {
  readonly program: string
  /** Object-identity state owner; omit for a fresh one-shot environment. */
  readonly stateOwner?: object
  readonly bindings: readonly DshPtcBindingNamespace[]
  readonly cwd?: string
  readonly timeoutMs?: number | null
  readonly sandboxPolicy?: DshSandboxExecutionPolicy
  readonly signal?: AbortSignal
}

/** Fully resolved PTC execution inputs (host PtcRunSpec). */
export interface DshPtcRunSpec extends Omit<DshPtcRunRequest, 'timeoutMs'> {
  readonly cwd: string
  readonly timeoutMs: number | null
}

/** Why a PTC run failed; reported as a result field, never a rejection. */
export interface DshPtcRunFailure {
  readonly kind:
    | 'exception'
    | 'timeout'
    | 'abort'
    | 'worker-exit'
    | 'invalid-output'
    | 'output-limit'
    | 'protocol'
    | 'sandbox-unavailable'
  readonly message: string
}

/** File confinement applied to a PTC run, when the provider enforces it. */
export interface DshPtcRunSandbox {
  readonly mode: string
  readonly denied: boolean
  readonly enforcement?: unknown
}

/** Outcome of one PTC run (host dsh-ptc-runtime PtcRunResult). */
export interface DshPtcRunResult {
  readonly sandbox?: DshPtcRunSandbox
  readonly value?: DshPtcJsonValue
  /**
   * 0.3.0-rc.1 captured output blocks in emission order. Adjacent text
   * fragments concatenate without separators (host PtcOutput contract);
   * image blocks carry no text and are ignored by the text projection.
   */
  readonly output?: readonly { readonly type: string; readonly text?: string }[]
  /** True when captured output/diagnostic text was truncated by the runtime. */
  readonly outputTruncated?: boolean
  /** 0.2.x captured log lines; kept optional for backwards compatibility. */
  readonly logs?: readonly string[]
  readonly error?: DshPtcRunFailure
}

/**
 * PTC runtime service (host dsh-ptc-runtime, registered as ctx.ptcRuntime).
 * resolve() validates/supplies cwd, deadline and authority; run() executes
 * and reports program failure through the result, not by rejecting.
 */
export interface DshPtcRuntimeService {
  readonly timeout?: { readonly defaultMs: number; readonly maxMs: number }
  readonly programFormat?: string
  readonly retainsState?: boolean
  resolve(request: DshPtcRunRequest): DshPtcRunSpec | Promise<DshPtcRunSpec>
  run(spec: DshPtcRunSpec): Promise<DshPtcRunResult>
  release?(owner: object): Promise<void>
}

/** Batch input for the host native tools pipeline (host dsh-tools ToolBatchInput subset). */
export interface DshNativeToolBatchInput {
  readonly calls: readonly {
    readonly type: 'tool-call'
    readonly id: string
    readonly name: string
    readonly arguments: string
  }[]
  readonly agent?: DshAgent
  readonly signal: AbortSignal
  readonly toolSet?: unknown
}

/**
 * Lazy-loaded host tools pipeline module (host '@deepseek-ai/dsh-tools/pipeline').
 * Kept structural: the bridge reaches it only through compat executeNativeTools.
 */
export interface DshToolsPipelineModule {
  readonly ToolExecutionPipeline: new (ctx: unknown, source?: unknown) => unknown
  executeToolBatch(
    input: DshNativeToolBatchInput,
    pipeline: unknown,
    maxParallel: () => number,
  ): Promise<{ readonly results: readonly DshToolBatchEntry[] }>
}
