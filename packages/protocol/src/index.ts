/**
 * Shared bidirectional WebSocket protocol between the DSH plugin gateway
 * and the multi-site browser extension.
 */

export type KnownSiteId = 'gemini' | 'chatgpt' | 'deepseek' | 'claude'
export type SiteId = KnownSiteId | (string & {})

export type TabStatus =
  | 'idle'
  | 'busy'
  | 'waiting_human'
  | 'logged_out'
  | 'selector_broken'

export interface SiteCapabilities {
  readonly fileUpload: boolean
  readonly newChat: boolean
}

export interface TabInfo {
  readonly tabId: number
  readonly siteId: SiteId
  readonly url: string
  readonly title?: string
  readonly status: TabStatus
  readonly capabilities: SiteCapabilities
  readonly updatedAt: number
  /** Owning extension client id (set by the gateway-side TabPool; absent on register params). */
  readonly clientId?: string
}

export type ProtocolErrorCode =
  | 'UNAUTHORIZED'
  | 'INVALID_FRAME'
  | 'UNKNOWN_METHOD'
  | 'TAB_NOT_FOUND'
  | 'TAB_BUSY'
  | 'NO_AVAILABLE_TAB'
  | 'SELECTOR_BROKEN'
  | 'LOGGED_OUT'
  | 'HUMAN_INTERVENTION_REQUIRED'
  | 'TOOL_NOT_FOUND'
  | 'TOOL_DENIED'
  | 'TOOL_FAILED'
  | 'ABORTED'
  | 'TIMEOUT'
  | 'INTERNAL_ERROR'

export interface ProtocolError {
  readonly code: ProtocolErrorCode
  readonly message: string
}

export interface WsRequestFrame<TParams = unknown> {
  readonly kind: 'req'
  readonly id: string
  readonly method: string
  readonly params?: TParams
}

export interface WsSuccessResponseFrame<TResult = unknown> {
  readonly kind: 'res'
  readonly id: string
  readonly ok: true
  readonly result?: TResult
}

export interface WsErrorResponseFrame {
  readonly kind: 'res'
  readonly id: string
  readonly ok: false
  readonly error: ProtocolError
}

export type WsResponseFrame<TResult = unknown> =
  | WsSuccessResponseFrame<TResult>
  | WsErrorResponseFrame

export interface WsEventFrame<TPayload = unknown> {
  readonly kind: 'event'
  readonly topic: string
  readonly payload: TPayload
}

export type WsFrame = WsRequestFrame | WsResponseFrame | WsEventFrame

// --- Handshake & Health ---

export interface HandshakeParams {
  readonly token: string
  readonly extensionVersion: string
  readonly clientId: string
  /** Reconnect credential issued by a prior handshake. When present the gateway accepts a returning client without consuming the one-time handshake token. */
  readonly sessionToken?: string
}

export interface HandshakeResult {
  readonly sessionToken: string
  readonly protocolVersion: string
  readonly heartbeatIntervalMs: number
}

export const PROTOCOL_VERSION = '0.2.0'
export const DEFAULT_HEARTBEAT_INTERVAL_MS = 20_000

// --- Tab Management ---

export interface TabRegisterParams {
  readonly tab: Omit<TabInfo, 'updatedAt'>
}

export interface TabUnregisterParams {
  readonly tabId: number
}

export interface TabStateEvent {
  readonly tabId: number
  readonly siteId: SiteId
  readonly status: TabStatus
}

export interface TabOpenParams {
  readonly siteId: SiteId
  readonly url?: string
  readonly active?: boolean
}

export interface TabOpenResult {
  readonly tabId: number
}

// --- Direction A: Web AI -> DSH Tools / Subagents ---

export interface ExposedToolSchema {
  readonly name: string
  readonly description: string
  readonly parameters: Record<string, unknown>
}

/** One local file attached to the web AI conversation (base64 payload). */
export interface ToolAttachment {
  readonly name: string
  readonly mimeType: string
  readonly base64: string
  readonly size: number
}

/** One live DSH session the webpage may explicitly bind to. */
export interface SessionSummary {
  readonly sessionId: string
  readonly title?: string
  readonly cwd?: string
  readonly status?: string
  /** Durable session log seq; grows as the session becomes active again. */
  readonly seq?: number
}

export interface ToolsListParams {
  readonly siteId: SiteId
  readonly tabId: number
  /** Bind to a specific live DSH root session; omit to follow the active session. */
  readonly targetSessionId?: string
}

/** Live DSH runtime facts surfaced alongside the tool catalog. */
export interface RuntimeContextInfo {
  /** Id of the DSH session this context describes. */
  readonly sessionId?: string
  readonly cwd?: string
  readonly sandboxMode?: string
  readonly approvalPolicy?: string
  readonly presentationMode?: 'native' | 'ptc' | 'both'
  /** DSH agent preset composing the bound session (e.g. 'ptc'), when detectable. */
  readonly agentPreset?: string
  /** Live bound-session turn status. */
  readonly sessionStatus?: 'idle' | 'running'
  /** Most recent committed turn number of the bound session (0 before the first turn). */
  readonly sessionLastTurn?: number
}

/** One skill in the live DSH skill catalog (summaries only; bodies via dsh_get_skill). */
export interface SkillCatalogEntry {
  readonly name: string
  readonly description: string
  readonly whenToUse?: string
  /** Serialized resource base, e.g. "directory: D:/path" or "url: https://...". */
  readonly resourceBase?: string
}

/** Loaded project instruction files (AGENTS.md / CLAUDE.md), already truncated. */
export interface ProjectInstructions {
  /** Absolute paths of the contributing instruction files. */
  readonly sources: readonly string[]
  /** Concatenated instruction content, capped for the prompt. */
  readonly content: string
  /** True when content was cut; read the full file(s) via run_code. */
  readonly truncated?: boolean
}

export interface ToolsListResult {
  /** Tools the web AI may call directly at the top level. */
  readonly tools: readonly ExposedToolSchema[]
  /** Live runtime context (cwd / sandbox / approval / presentation). */
  readonly runtimeContext?: RuntimeContextInfo
  /** Live skill catalog summaries. */
  readonly skills?: readonly SkillCatalogEntry[]
  /** Project instructions (AGENTS.md / CLAUDE.md) discovered from the session cwd. */
  readonly projectInstructions?: ProjectInstructions
  /** Summary of the DSH session this tool list is bound to. */
  readonly sessionInfo?: SessionSummary
  /** All live DSH root sessions that a tab may bind to. */
  readonly availableSessions?: readonly SessionSummary[]
  /**
   * Native tools callable from inside dsh_ptc programs (PTC mode only):
   * the frontend renders their tools.* signatures for program authoring.
   * Absent in native mode, where the same tools are exposed top-level instead.
   */
  readonly ptcCallableTools?: readonly ExposedToolSchema[]
}

export interface ToolCallParams {
  readonly callId: string
  readonly name: string
  readonly args: Record<string, unknown>
  readonly siteId: SiteId
  readonly tabId: number
  /** Bind to a specific live DSH root session; omit to follow the active session. */
  readonly targetSessionId?: string
}

export interface ToolCallResult {
  readonly callId: string
  readonly content: string
  readonly isError: boolean
  readonly truncated?: boolean
  readonly spillPath?: string
  /** Present only when the live runtime context / skill list changed since the last sync. */
  readonly contextUpdate?: string
  /** Local files to attach to the web AI conversation (base64; not part of content). */
  readonly attachments?: readonly ToolAttachment[]
}

export interface ToolAbortParams {
  readonly callId: string
  /** Session the aborted call was targeting (advisory routing hint). */
  readonly targetSessionId?: string
}

// --- Direction B: DSH -> Web AI Subagent (slim turn protocol) ---

export interface WebRunTurnParams {
  readonly runId: string
  readonly tabId: number
  readonly siteId: SiteId
  readonly prompt: string
  readonly newChat?: boolean
  readonly timeoutMs?: number
}

export interface WebRunTurnResult {
  readonly runId: string
  readonly tabId: number
  readonly messageId: string
  readonly text: string
  readonly stopReason: 'completed' | 'aborted' | 'error' | 'timeout'
  readonly diagnostic?: string
  /** Owning extension client id of the leased tab (filled gateway-side). */
  readonly clientId?: string
  /** DSH session the leased tab was bound to, or null when unbound. */
  readonly boundSessionId?: string | null
}

export interface WebAbortTurnParams {
  readonly runId: string
  readonly tabId: number
}

// --- Runtime Frame Guard ---

export function isWsFrame(value: unknown): value is WsFrame {
  if (typeof value !== 'object' || value === null) return false
  const record = value as Record<string, unknown>
  if (record.kind === 'req') {
    return typeof record.id === 'string' && typeof record.method === 'string'
  }
  if (record.kind === 'res') {
    return typeof record.id === 'string' && typeof record.ok === 'boolean'
  }
  if (record.kind === 'event') {
    return typeof record.topic === 'string' && 'payload' in record
  }
  return false
}
