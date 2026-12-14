/**
 * Direction-A tool execution loop for the content script: watch for tool-call
 * blocks in webpage-AI output, gate them by tool group + permission mode,
 * execute through the bridge RPC, then format results back into the page
 * (deferred via pending-replies while the user is still typing).
 *
 * Fully dependency-injected (adapter / rpc / ui / pathname / clock / sleep)
 * so the loop is unit-testable under plain Node with fakes — no DOM or
 * chrome.* access happens in this module.
 */

import type {
  SiteId,
  TabStatus,
  ToolAbortParams,
  ToolAttachment,
  ToolCallParams,
  ToolCallResult,
} from '@dsh-web-agent/protocol'
import type { LatestResponseSnapshot } from '../adapters/types.js'
import type { ToolsCallResponse } from '../shared/messages.js'
import { formatToolResultsForWeb, parseToolCallsFromText, type ParsedWebToolCall } from './tool-parser.js'
import { mergeReplyTexts, shouldDeferReply, splitFlushable } from './pending-replies.js'
import { groupBlockReason, shouldAutoApprove, type PermissionMode, type ToolGroup } from './tool-policy.js'
import type { PageLock } from './page-lock.js'

type ToolRunnerStatusLevel = 'paused' | 'idle' | 'busy' | 'warn' | 'error'

/** Structural subset of SiteAdapter the runner needs (DOM-free fakeable). */
interface ToolRunnerAdapter {
  readonly id: SiteId
  fillPrompt(text: string): Promise<void>
  submit(): Promise<void>
  getInputText?(): string
  attachFiles?(files: File[]): Promise<boolean>
  readLatestResponse(): LatestResponseSnapshot | null
  isLoggedIn(): boolean
}

/** Bridge RPC surface (implemented over chrome.runtime in the entry). */
export interface ToolRunnerRpc {
  callTool(params: Omit<ToolCallParams, 'tabId'>): Promise<ToolsCallResponse>
  abortTool(params: ToolAbortParams): Promise<unknown>
}

/** Floating-bar surface the runner reports through. */
interface ToolRunnerUi {
  getPermissionMode(): PermissionMode
  getEnabledGroups(): Record<ToolGroup, boolean>
  setStatus(text: string, level?: ToolRunnerStatusLevel, recordLog?: boolean): void
  appendLog(text: string, level?: ToolRunnerStatusLevel): void
  setExecuting(executing: boolean): void
  setConnected(connected: boolean): void
  setPendingReplyCount(count: number): void
  showPendingApproval(items: readonly { readonly name: string; readonly purpose?: string }[]): void
  hidePendingApproval(): void
  /** Show/hide the live isolated-subagent running indicator (optional for test fakes). */
  setIsolatedRunning?(running: boolean): void
}

interface ToolRunnerDeps {
  readonly adapter: ToolRunnerAdapter
  readonly rpc: ToolRunnerRpc
  readonly ui: ToolRunnerUi
  /** Current per-tab DSH session binding ('' = auto-follow active session). */
  readonly getTargetSessionId: () => string
  /** Current chat pathname, for anti-crosstalk checks. */
  readonly getPathname: () => string
  readonly reportState: (status: TabStatus) => void
  /** True while a Direction-B turn runs; the watcher defers to it. */
  readonly isTurnActive?: () => boolean
  /** Shared page lock (preferred over isTurnActive when provided). */
  readonly pageLock?: PageLock
  /** Per-call bridge timeout; an expired call becomes an error result, not a wedged batch. */
  readonly callTimeoutMs?: number
  readonly sleep?: (ms: number) => Promise<void>
  readonly now?: () => number
}

/** One deferred tool-result reply parked while the user is still typing. */
interface PendingReply {
  readonly formattedText: string
  readonly attachments: readonly ToolAttachment[]
  readonly originPathname: string
}

const STABLE_WINDOW_MS = 800
const MAX_PROCESSED_KEYS = 500
const DEFAULT_CALL_TIMEOUT_MS = 360_000

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function base64ToFile(attachment: ToolAttachment): File {
  const binary = atob(attachment.base64)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return new File([bytes], attachment.name, { type: attachment.mimeType })
}

const SUMMARY_KEYS = [
  'path',
  'file_path',
  'command',
  'cmd',
  'task',
  'query',
  'pattern',
  'url',
  'title',
  'name',
  'text',
  'message',
  'description',
  'glob',
  'id',
] as const

/** Collapse whitespace and truncate to `max` characters with an ellipsis. */
function truncateText(value: unknown, max: number): string {
  const text = String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim()
  return text.length > max ? text.slice(0, max) + '…' : text
}

/** A short human summary for a tool call: purpose first, else a key argument. */
function summarizeCall(call: ParsedWebToolCall): string {
  if (call.purpose && call.purpose.trim()) return truncateText(call.purpose, 50)
  const args = (call.arguments ?? {}) as Record<string, unknown>
  for (const key of SUMMARY_KEYS) {
    const value = args[key]
    if (typeof value === 'string' && value.trim()) return truncateText(value, 50)
    if (Array.isArray(value) && value.length > 0) return truncateText(value.join(', '), 50)
  }
  const json = JSON.stringify(args)
  if (json && json !== '{}') return truncateText(json, 50)
  return '（无参数）'
}

function formatElapsed(ms: number): string {
  if (ms < 1000) return ms + 'ms'
  return (ms / 1000).toFixed(1) + 's'
}

/**
 * Calls that are stateless enough to run concurrently within one batch:
 * isolated delegations, delegate status polls, skill loads and cancels.
 * Session-mode delegations and attach-file keep serial semantics.
 */
/**
 * Control-plane calls that must not wait behind a running batch: delegate
 * status polls, cancels, and busy-session steer/queue injections. They are
 * dispatched through the bypass and always answered (never fire-and-forget).
 */
export function isControlPlaneCall(call: ParsedWebToolCall): boolean {
  if (call.name === 'dsh_delegate_cancel' || call.name === 'dsh_delegate_status') return true
  if (call.name === 'dsh_delegate') {
    const onBusy = (call.arguments as { on_busy?: unknown } | undefined)?.on_busy
    return onBusy === 'steer' || onBusy === 'queue'
  }
  return false
}

export function isParallelSafeCall(call: ParsedWebToolCall): boolean {
  if (call.name === 'dsh_delegate_status' || call.name === 'dsh_get_skill' || call.name === 'dsh_delegate_cancel') {
    return true
  }
  if (call.name === 'dsh_delegate') {
    return (call.arguments as { mode?: unknown } | undefined)?.mode === 'isolated'
  }
  return false
}

/** True for an isolated-mode delegate call (drives the live running indicator). */
export function isIsolatedDelegateCall(call: ParsedWebToolCall): boolean {
  return (
    call.name === 'dsh_delegate' &&
    (call.arguments as { mode?: unknown } | undefined)?.mode === 'isolated'
  )
}

export class ToolRunner {
  private readonly activeCallIds = new Set<string>()
  private readonly interruptResolvers = new Map<string, () => void>()
  /** Monotonic batch generation; abort state is scoped to one generation. */
  private batchSeq = 0
  private currentBatchGeneration: number | null = null
  private abortedGeneration = -1
  private isolatedInFlight = 0
  /** Normal remainders of mixed control+normal messages arriving while busy/page-held, queued before the control reply can trigger a new AI turn that replaces the latest message. (Idle mixed messages never split, so they never land here.) */
  private readonly queuedRemainders: ParsedWebToolCall[][] = []
  private running = false
  private pendingCalls: ParsedWebToolCall[] | null = null
  private lastObservedKey = ''
  private lastObservedAt = 0
  private readonly processedKeys = new Set<string>()
  /** Message ids handed over from Direction-B turns (never re-picked by Direction A). */
  private readonly postTurnMessageIds = new Set<string>()
  /** Message keys whose cancel blocks already went through the bypass. */
  private readonly bypassedControlKeys = new Set<string>()
  private pendingReplies: PendingReply[] = []
  private preexistingMessageId = ''
  private callSeq = 0

  /** Bounded FIFO membership: remember keys, forgetting the oldest past the cap. */
  private markBounded(set: Set<string>, key: string): void {
    set.add(key)
    while (set.size > MAX_PROCESSED_KEYS) {
      const oldest = set.values().next().value as string | undefined
      if (oldest === undefined) break
      set.delete(oldest)
    }
  }

  private markProcessed(key: string): void {
    this.markBounded(this.processedKeys, key)
  }

  private keyFor(messageId: string, text: string): string {
    return `${messageId}:${text.length}:${text.slice(-64)}`
  }

  /**
   * Register a Direction-B reply message as handled so Direction A never
   * picks it up afterwards. With text, the exact poll key is marked; the
   * messageId alone is also remembered for not-yet-stable snapshots.
   */
  markMessageProcessed(messageId: string, text?: string): void {
    if (typeof text === 'string') this.markProcessed(this.keyFor(messageId, text))
    this.markBounded(this.postTurnMessageIds, messageId)
  }

  /**
   * One bridge call raced against user interrupt and a bounded timeout.
   * Interrupt/timeout resolve as a synthesized error response (never a
   * wedged await); rpc rejections propagate to the per-call catch.
   */
  private async callToolWithGuard(
    params: Parameters<ToolRunnerRpc['callTool']>[0],
  ): Promise<ToolsCallResponse> {
    const timeoutMs = this.deps.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS
    const timeoutToken = { kind: 'timeout' } as const
    const interruptToken = { kind: 'interrupt' } as const
    let timer: ReturnType<typeof setTimeout> | undefined
    let resolveInterrupt: () => void = () => undefined
    const interruptPromise = new Promise<typeof interruptToken>((resolve) => {
      resolveInterrupt = () => resolve(interruptToken)
    })
    this.interruptResolvers.set(params.callId, resolveInterrupt)
    try {
      const raced = await Promise.race([
        this.rpc.callTool(params),
        interruptPromise,
        new Promise<typeof timeoutToken>((resolve) => {
          timer = setTimeout(() => resolve(timeoutToken), timeoutMs)
        }),
      ])
      if (raced === timeoutToken) {
        // Timeout must dispose the underlying run, not orphan it: best-effort abort.
        try {
          void this.rpc
            .abortTool({
              callId: params.callId,
              ...(params.targetSessionId ? { targetSessionId: params.targetSessionId } : {}),
            })
            .catch(() => undefined)
        } catch {
          // best-effort only
        }
        return { ok: false, error: `TOOL_CALL_TIMEOUT: exceeded ${timeoutMs}ms` }
      }
      if (raced === interruptToken) {
        return { ok: false, error: 'INTERRUPTED: tool call interrupted by user' }
      }
      return raced as unknown as ToolsCallResponse
    } finally {
      if (timer) clearTimeout(timer)
      if (this.interruptResolvers.get(params.callId) === resolveInterrupt) this.interruptResolvers.delete(params.callId)
    }
  }

  private readonly adapter: ToolRunnerAdapter
  private readonly rpc: ToolRunnerRpc
  private readonly ui: ToolRunnerUi
  private readonly sleep: (ms: number) => Promise<void>
  private readonly now: () => number

  constructor(private readonly deps: ToolRunnerDeps) {
    this.adapter = deps.adapter
    this.rpc = deps.rpc
    this.ui = deps.ui
    this.sleep = deps.sleep ?? defaultSleep
    this.now = deps.now ?? Date.now
  }

  /** True while a call batch is executing or waiting for approval. */
  get busy(): boolean {
    return this.running || this.pendingCalls !== null || this.queuedRemainders.length > 0
  }

  /**
   * Treat the message already on screen as pre-existing so a page refresh does
   * not replay historical tool blocks or fire stale tool calls.
   */
  primeInitial(snapshot: LatestResponseSnapshot | null): void {
    if (!snapshot) return
    this.preexistingMessageId = snapshot.messageId
    const initialKey = this.keyFor(snapshot.messageId, snapshot.text)
    this.lastObservedKey = initialKey
    this.lastObservedAt = this.now()
    this.markProcessed(initialKey)
  }

  /**
   * Detect a completed, stable, not-yet-processed tool-call message.
   * Updates the stability window even while busy (so the cancel bypass can
   * measure stability during a long-running batch). Does not mark processed.
   */
  private detectStableCalls(): { key: string; calls: ParsedWebToolCall[] } | null {
    const snap = this.adapter.readLatestResponse()
    if (!snap || !snap.text) return null
    if (snap.messageId === this.preexistingMessageId) return null
    const key = this.keyFor(snap.messageId, snap.text)
    if (this.postTurnMessageIds.has(snap.messageId)) {
      // Direction-B reply: consume it here so Direction A never picks it up.
      this.postTurnMessageIds.delete(snap.messageId)
      this.markProcessed(key)
      return null
    }
    if (key !== this.lastObservedKey) {
      this.lastObservedKey = key
      this.lastObservedAt = this.now()
      return null
    }
    if (!snap.isComplete || this.now() - this.lastObservedAt < STABLE_WINDOW_MS) return null
    if (this.processedKeys.has(key)) return null
    const calls = parseToolCallsFromText(snap.text)
    return calls.length > 0 ? { key, calls } : null
  }

  /**
   * Control-plane bypass: pure control-only calls (cancel / busy steer /
   * queue / status poll) at any time, plus the control part of mixed
   * messages arriving while a batch is running or the page is held, are
   * dispatched straight to the gateway without the lock. (Idle mixed
   * messages never reach here — pollOnce runs them as one normal batch.)
   * Every bypass result is formatted as a dsh_action result and
   * delivered back (or parked while typing / during a web turn) — never
   * fire-and-forget. A cancel additionally aborts the blocking in-flight
   * calls once its own result has landed.
   */
  private async tryControlBypass(key: string, calls: readonly ParsedWebToolCall[]): Promise<void> {
    const control = calls.filter(isControlPlaneCall)
    if (control.length === 0) return
    if (this.bypassedControlKeys.has(key) || this.processedKeys.has(key)) return
    const normal = calls.filter((c) => !isControlPlaneCall(c))
    // Claim the message and queue any normal remainder BEFORE dispatching or
    // delivering the control reply: that reply triggers a new AI turn, after
    // which this message is no longer the latest and could never be re-detected.
    this.markBounded(this.bypassedControlKeys, key)
    this.markProcessed(key)
    if (normal.length > 0) this.queuedRemainders.push([...normal])
    const results: ToolCallResult[] = []
    let sawCancel = false
    for (const call of control) {
      if (call.name === 'dsh_delegate_cancel') sawCancel = true
      results.push(await this.dispatchControlBypass(call))
    }
    if (sawCancel) this.abortInFlightCalls()
    const reply = formatToolResultsForWeb(results)
    const pathname = this.deps.getPathname()
    if (shouldDeferReply(this.adapter.getInputText?.() ?? '')) {
      this.pendingReplies.push({ formattedText: reply, attachments: [], originPathname: pathname })
      this.ui.setPendingReplyCount(this.pendingReplies.length)
      this.ui.appendLog('输入框非空，已暂存控制面回执（点「待回填」发送）', 'warn')
      this.drainQueuedRemainder()
      return
    }
    await this.deliverReply(reply, [], pathname).catch(() => undefined)
    this.drainQueuedRemainder()
  }

  /**
   * Run the next queued normal remainder (from a mixed control+normal
   * message) once the runner is free. Approval gating matches pollOnce.
   * Safe to call on every poll tick and at every batch/bypass completion:
   * it is a no-op while running, awaiting approval, or the page is held.
   */
  private drainQueuedRemainder(): void {
    const next = this.queuedRemainders[0]
    if (!next || next.length === 0) {
      if (next) this.queuedRemainders.shift()
      return
    }
    if (this.running || this.pendingCalls !== null) return
    const pageHeld = this.deps.pageLock
      ? this.deps.pageLock.owner() !== null
      : this.deps.isTurnActive?.()
    if (pageHeld) return
    this.queuedRemainders.shift()
    const mode = this.ui.getPermissionMode()
    const allAuto = next.every((c) => shouldAutoApprove(mode, c.name, c.arguments))
    if (allAuto) {
      void this.executeCalls(next)
    } else {
      this.pendingCalls = next
      this.ui.showPendingApproval(next.map((c) => ({ name: c.name, purpose: c.purpose })))
      this.ui.setStatus(`等待确认（${next.length} 个工具）`, 'warn')
    }
  }

  private async dispatchControlBypass(call: ParsedWebToolCall): Promise<ToolCallResult> {
    const callId = `web-${this.now()}-control-${++this.callSeq}`
    const targetSessionId = this.deps.getTargetSessionId()
    this.ui.appendLog(`⏭ 控制面旁路直发 ${call.name}`, 'warn')
    this.activeCallIds.add(callId)
    this.ui.setExecuting(true)
    let res: ToolsCallResponse
    try {
      res = await this.callToolWithGuard({
        callId,
        name: call.name,
        args: call.arguments,
        siteId: this.adapter.id,
        ...(targetSessionId ? { targetSessionId } : {}),
      })
    } catch (err) {
      res = { ok: false, error: err instanceof Error ? err.message : String(err) }
    } finally {
      this.activeCallIds.delete(callId)
      if (this.activeCallIds.size === 0 && !this.running) this.ui.setExecuting(false)
    }
    if (res.ok) return res.result
    if (res.error?.includes('WebSocket not connected')) this.ui.setConnected(false)
    return { callId, content: res.error ?? 'Bridge call failed', isError: true }
  }

  /**
   * Abort every in-flight guarded call (resolve guards + bridge aborts).
   * Scoped to the currently running batch generation only: invoking this
   * while idle or awaiting approval (no active batch) records nothing, so
   * it can never poison/abort a subsequent batch.
   */
  private abortInFlightCalls(): void {
    if (this.currentBatchGeneration !== null) {
      this.abortedGeneration = this.currentBatchGeneration
    }
    for (const resolve of this.interruptResolvers.values()) resolve()
    const targetSessionId = this.deps.getTargetSessionId()
    for (const callId of this.activeCallIds) {
      void this.rpc
        .abortTool({ callId, ...(targetSessionId ? { targetSessionId } : {}) })
        .catch(() => undefined)
    }
  }

  /** One watcher tick: detect a completed assistant message with tool calls. */
  pollOnce(): void {
    // Stranded remainders drain independent of the latest message: the
    // control reply may already have triggered a new AI turn.
    this.drainQueuedRemainder()
    const pageHeld = this.deps.pageLock
      ? this.deps.pageLock.owner() !== null
      : this.deps.isTurnActive?.()
    const detected = this.detectStableCalls()
    if (!detected) return
    const { key, calls } = detected
    if (calls.some(isControlPlaneCall)) {
      const hasNormal = calls.some((c) => !isControlPlaneCall(c))
      // Pure control-only messages ALWAYS take the bypass (idle or busy),
      // so a long dsh_delegate_status(wait_ms) never acquires or blocks
      // the normal tool-batch lock.
      //
      // Mixed control + normal messages take the bypass ONLY while busy
      // or page-held (urgent cancel/status/steer must not wait behind a
      // running batch; the normal remainder is queued). While IDLE a
      // mixed message must NOT be split: submitting an early
      // control-only reply would trigger a new AI turn that replaces
      // this message as latest and strands/delays the normal blocks
      // (observed live: dsh_ptc flushed minutes later into an
      // unrelated turn). Idle mixed messages fall through to the
      // normal batch path below so every block executes together in
      // this turn and returns in ONE combined, order-preserving reply.
      if (!hasNormal || this.busy || pageHeld) {
        void this.tryControlBypass(key, calls)
        return
      }
    }
    if (this.running || this.pendingCalls !== null || pageHeld) return
    this.markProcessed(key)

    const mode = this.ui.getPermissionMode()
    const allAuto = calls.every((c) => shouldAutoApprove(mode, c.name, c.arguments))
    if (allAuto) {
      void this.executeCalls(calls)
    } else {
      this.pendingCalls = calls
      this.ui.showPendingApproval(calls.map((c) => ({ name: c.name, purpose: c.purpose })))
      this.ui.setStatus(`等待确认（${calls.length} 个工具）`, 'warn')
    }
  }

  /** Approve the pending batch (floating-bar callback). */
  approvePending(): void {
    if (this.pendingCalls) {
      void this.executeCalls(this.pendingCalls)
    }
  }

  /** Drop the pending batch without executing (floating-bar callback). */
  dismissPending(): void {
    this.pendingCalls = null
    this.ui.hidePendingApproval()
    this.ui.setStatus('已跳过本次调用', 'idle')
  }

  /** Interrupt all in-flight calls, if any (floating-bar callback). */
  interruptActive(): void {
    if (this.activeCallIds.size === 0) {
      this.ui.setStatus('当前没有可中断的调用', 'warn')
      return
    }
    this.ui.setStatus('正在中断工具执行...', 'warn', false)
    this.abortInFlightCalls()
  }

  /** Deliver parked replies once the input box is free (floating-bar callback). */
  async flushPendingReplies(): Promise<void> {
    if (this.pendingReplies.length === 0) return
    if (this.deps.pageLock?.owner() === 'web-turn') {
      this.ui.appendLog('网页回合进行中，暂存回填延后', 'warn')
      this.ui.setStatus('网页回合进行中，回填延后', 'warn', false)
      return
    }
    if (shouldDeferReply(this.adapter.getInputText?.() ?? '')) {
      this.ui.appendLog('请先发送或清空输入框中的内容后再点待回填', 'warn')
      this.ui.setStatus('输入框仍有内容，暂不能回填', 'warn', false)
      return
    }
    const currentPath = this.deps.getPathname()
    const { eligible, dropped } = splitFlushable(this.pendingReplies, currentPath)
    if (dropped > 0) this.ui.appendLog('⚠ 已切换对话，丢弃 ' + dropped + ' 条暂存回填', 'warn')
    if (eligible.length === 0) {
      this.pendingReplies = []
      this.ui.setPendingReplyCount(0)
      return
    }
    const mergedText = mergeReplyTexts(eligible.map((r) => r.formattedText))
    const mergedAttachments = eligible.reduce<ToolAttachment[]>((acc, r) => acc.concat(r.attachments), [])
    let delivered = false
    try {
      delivered = await this.deliverReply(mergedText, mergedAttachments, currentPath)
    } catch (err) {
      this.ui.appendLog('⚠ 暂存回填失败，已保留待重试：' + (err instanceof Error ? err.message : String(err)), 'warn')
      delivered = false
    }
    if (delivered) {
      // Dequeue only after successful delivery; failures keep the queue intact.
      const deliveredSet = new Set(eligible)
      this.pendingReplies = this.pendingReplies.filter((r) => !deliveredSet.has(r))
    }
    this.ui.setPendingReplyCount(this.pendingReplies.length)
  }

  private async deliverReply(
    formattedText: string,
    attachments: readonly ToolAttachment[],
    sourcePathname: string,
  ): Promise<boolean> {
    if (this.deps.getPathname() !== sourcePathname) {
      this.ui.appendLog('⚠ 检测到已切换对话，已中止结果回填', 'warn')
      this.ui.setStatus('已切换对话，回填中止', 'warn', false)
      return false
    }
    if (this.deps.pageLock?.owner() === 'web-turn') {
      // A Direction-B turn owns the input: park instead of colliding.
      this.pendingReplies.push({ formattedText, attachments, originPathname: sourcePathname })
      this.ui.setPendingReplyCount(this.pendingReplies.length)
      this.ui.appendLog('网页回合进行中，已暂存工具回填（点「待回填」发送）', 'warn')
      this.ui.setStatus('已暂存工具回填（待回填）', 'warn', false)
      return false
    }
    if (attachments.length > 0) {
      if (this.adapter.attachFiles) {
        try {
          const files = attachments.map(base64ToFile)
          const attached = await this.adapter.attachFiles(files)
          if (attached) this.ui.appendLog('📎 已附加 ' + attachments.map((a) => a.name).join('、'), 'idle')
          else this.ui.appendLog('📎 附件附加失败（未找到上传入口）', 'warn')
          await this.sleep(600)
        } catch (err) {
          this.ui.appendLog('📎 附件附加失败：' + (err instanceof Error ? err.message : String(err)), 'warn')
        }
      } else {
        this.ui.appendLog('📎 当前站点不支持附件上传', 'warn')
      }
    }
    await this.adapter.fillPrompt(formattedText)
    await this.sleep(500)
    await this.adapter.submit()
    this.ui.setStatus('已回填工具结果', 'idle', false)
    return true
  }

  /** Execute a batch of parsed calls in order, then reply into the chat. */
  async executeCalls(calls: readonly ParsedWebToolCall[]): Promise<void> {
    if (this.running || calls.length === 0) return
    // Take the page lock for the whole batch. When a web turn holds it, the
    // batch stays pending (approval flow keeps pendingCalls for a retry).
    const generation = this.deps.pageLock?.acquire('tool-batch') ?? null
    if (this.deps.pageLock && generation === null) {
      this.ui.appendLog('页面正被网页回合占用，工具批次已延后', 'warn')
      this.ui.setStatus('页面被占用，工具执行延后', 'warn', false)
      return
    }
    this.running = true
    const batchGeneration = ++this.batchSeq
    this.currentBatchGeneration = batchGeneration
    const isAborted = (): boolean => this.abortedGeneration === batchGeneration
    const originPathname = this.deps.getPathname()
    const targetSessionId = this.deps.getTargetSessionId()
    this.ui.hidePendingApproval()
    this.deps.reportState('busy')

    try {
      const results: ToolCallResult[] = new Array(calls.length)
      const attachmentsByIndex: ToolAttachment[][] = calls.map(() => [])
      const groups = this.ui.getEnabledGroups()
      let aborted = false
      let completed = 0

      const runOne = async (call: ParsedWebToolCall, index: number): Promise<void> => {
        const callId = `web-${this.now()}-${index}-${++this.callSeq}`
        const startedAt = this.now()
        const blockReason = groupBlockReason(call.name, call.arguments, groups)
        if (blockReason) {
          this.ui.appendLog(`⛔ ${call.name}：${blockReason}`, 'warn')
          results[index] = { callId, content: blockReason, isError: true }
          completed += 1
          return
        }
        this.activeCallIds.add(callId)
        const isolated = isIsolatedDelegateCall(call)
        if (isolated) {
          this.isolatedInFlight += 1
          if (this.isolatedInFlight === 1) this.ui.setIsolatedRunning?.(true)
        }
        this.ui.setStatus(`${call.name}：${summarizeCall(call)}`, 'busy')
        if (isolated) this.ui.setStatus('isolated 子代理运行中 · 0s', 'busy', false)
        this.ui.setExecuting(true)
        let res: ToolsCallResponse
        try {
          res = await this.callToolWithGuard({
            callId,
            name: call.name,
            args: call.arguments,
            siteId: this.adapter.id,
            ...(targetSessionId ? { targetSessionId } : {}),
          })
        } catch (err) {
          // One call's failure must not discard the rest of the batch.
          res = { ok: false, error: err instanceof Error ? err.message : String(err) }
        }
        this.activeCallIds.delete(callId)
        if (isolated) {
          this.isolatedInFlight = Math.max(0, this.isolatedInFlight - 1)
          if (this.isolatedInFlight === 0) this.ui.setIsolatedRunning?.(false)
        }
        if (this.activeCallIds.size === 0) this.ui.setExecuting(false)
        const elapsed = formatElapsed(this.now() - startedAt)
        const result: ToolCallResult | undefined = res.ok ? res.result : undefined
        const failed = !result || Boolean(result.isError)
        if (result) {
          if (!result.isError) this.ui.setConnected(true)
          results[index] = result
        } else if (!res.ok) {
          if (res.error?.includes('WebSocket not connected')) this.ui.setConnected(false)
          results[index] = {
            callId,
            content: res.error ?? 'Bridge call failed',
            isError: true,
          }
        }
        // Attachments are delivered together with the reply (deferred when the
        // user is still typing), never attached mid-loop.
        const callAttachments = result?.attachments
        if (callAttachments && callAttachments.length > 0) {
          attachmentsByIndex[index] = [...callAttachments]
        }
        completed += 1
        if (isAborted()) {
          this.ui.appendLog(`已中断 ${call.name}（${elapsed}）`, 'warn')
          aborted = true
          return
        }
        if (failed) {
          const rawErr = result ? result.content : !res.ok ? res.error : '未知错误'
          this.ui.appendLog(`✗ ${call.name}（${elapsed}）：${truncateText(rawErr, 50)}`, 'error')
        } else {
          this.ui.appendLog(`✓ ${call.name}（${elapsed}）`, 'idle')
        }
      }

      // Dispatch consecutive parallel-safe calls as one Promise.all segment;
      // stateful calls stay serial barriers. Results keep original order.
      let cursor = 0
      while (cursor < calls.length) {
        if (isAborted()) { aborted = true; break }
        if (isParallelSafeCall(calls[cursor])) {
          const segment: number[] = []
          while (cursor < calls.length && isParallelSafeCall(calls[cursor])) segment.push(cursor++)
          if (segment.length === 1) {
            await runOne(calls[segment[0]], segment[0])
          } else {
            this.ui.setStatus(`并行执行 ${segment.length} 个工具…`, 'busy')
            await Promise.all(segment.map((idx) => runOne(calls[idx], idx)))
            this.ui.setStatus(`并行已完成 ${completed}/${calls.length} 个工具`, 'busy', false)
          }
        } else {
          await runOne(calls[cursor], cursor)
          cursor += 1
        }
        if (aborted) break
      }
      const collectedAttachments: ToolAttachment[] = attachmentsByIndex.flat()

      if (aborted) {
        // Interrupt must always answer: backfill INTERRUPTED results for
        // calls that never ran, then fall through to the shared reply path
        // so the web side receives a terminal dsh_action result.
        for (let i = 0; i < calls.length; i++) {
          if (!results[i]) {
            results[i] = {
              callId: `web-${this.now()}-${i}-interrupted-${++this.callSeq}`,
              content: 'INTERRUPTED: tool call interrupted by user',
              isError: true,
            }
          }
        }
        this.ui.setStatus('已中断', 'warn', false)
      } else if (this.deps.getPathname() !== originPathname) {
        // Anti-crosstalk: if the user switched conversations mid-flight, never
        // inject the stale result into a different chat.
        this.ui.appendLog('⚠ 检测到已切换对话，已中止结果回填', 'warn')
        this.ui.setStatus('已切换对话，回填中止', 'warn', false)
        return
      }

      const reply = formatToolResultsForWeb(results)
      // Defer when the user is still typing: never touch the input or send.
      const inputText = this.adapter.getInputText?.() ?? ''
      if (shouldDeferReply(inputText)) {
        this.pendingReplies.push({ formattedText: reply, attachments: collectedAttachments, originPathname })
        this.ui.setPendingReplyCount(this.pendingReplies.length)
        this.ui.appendLog('输入框非空，已暂存工具回填（点「待回填」发送）', 'warn')
        this.ui.setStatus('已暂存工具回填（待回填）', 'warn', false)
        return
      }

      await this.deliverReply(reply, collectedAttachments, originPathname)
    } catch (err) {
      this.ui.setStatus(err instanceof Error ? err.message : '工具执行出错', 'error')
    } finally {
      this.running = false
      this.pendingCalls = null
      if (this.currentBatchGeneration === batchGeneration) this.currentBatchGeneration = null
      if (this.isolatedInFlight > 0) {
        this.isolatedInFlight = 0
        this.ui.setIsolatedRunning?.(false)
      }
      if (this.activeCallIds.size === 0) this.ui.setExecuting(false)
      if (generation !== null) this.deps.pageLock?.release(generation)
      this.deps.reportState(this.adapter.isLoggedIn() ? 'idle' : 'logged_out')
      this.drainQueuedRemainder()
    }
  }
}
