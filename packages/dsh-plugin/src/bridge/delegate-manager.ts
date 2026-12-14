/**
 * dsh_delegate execution engine: session/isolated delegation, the async
 * job table (status/cancel), and the SESSION_BUSY single-owner guard.
 */

import { randomUUID } from 'node:crypto'
import {
  agentStatus,
  canAwaitIdle,
  canFollowup,
  canSteer,
  cancelAgent,
  followupAgent,
  getAgentInboxCounts,
  sessionIdOf,
  sessionSeq,
  sessionTurnBoundary,
  snapshotEvents,
  steerAgent,
  tryCancelAgentSync,
  whenAgentIdle,
} from '../compat/agent.js'
import {
  assistantMessageBlocks,
  assistantStreamText,
  extractVisibleAssistantText,
  isAssistantEvent,
  subscribeSessionEvents,
} from '../compat/events.js'
import {
  startIsolatedRun,
  subagentsFacadeFromService,
  waitForSubagentTreeWork,
  cancelLiveChildAgent,
  describeChildError,
  hasSendMessage,
  lookupLiveChildAgent,
  sendSubagentMessage,
  subscribeChildEvents,
} from '../compat/subagent.js'
import { detectAgentPreset, resolveService } from '../compat/services.js'
import type {
  DshAgent,
  DshContentBlock,
  DshSessionEventLike,
  DshSubagentRunner,
  DshSubagentRunnerRun,
  DshUserMessage,
} from '../compat/types.js'

export interface DelegateJob {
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
  /** Live isolated child identity, once the activation publishes it. */
  childId?: string
  /** Resume handle retained after this isolated job settled, when continuable. */
  resumeJobId?: string
  /** Lightweight live progress (session mode event stream). */
  stepCount: number
  lastTool: string | null
  lastStep: string | null
  lastActivityAt: number | null
  readonly done: Promise<void>
  readonly finish: () => void
}

export interface DelegateProgress {
  readonly stepCount: number
  readonly lastTool: string | null
  readonly lastStep: string | null
  readonly lastActivityAt: number | null
}

/** Mutable fold state shared by session-mode and isolated child progress. */
interface ProgressState {
  stepCount: number
  lastTool: string | null
  lastStep: string | null
  lastActivityAt: number | null
}

/** Fold one session event into progress counters (step/tool/activity). */
function applyProgressEvent(state: ProgressState, ev: DshSessionEventLike): void {
  state.lastStep = ev.type
  state.lastActivityAt = Date.now()
  if (isAssistantEvent(ev)) state.stepCount += 1
  const blocks = isAssistantEvent(ev) ? assistantMessageBlocks(ev) : undefined
  const toolBlock = blocks?.find((b) => b.type === 'tool-call')
  const toolName = toolBlock ? (toolBlock as { name?: unknown }).name : undefined
  if (typeof toolName === 'string' && toolName) state.lastTool = toolName
  const streamTool = ev.data?.stream?.find(
    (r) => r.type === 'tool-call-chunks' && typeof (r as { name?: unknown }).name === 'string',
  ) as { name?: unknown } | undefined
  if (streamTool && typeof streamTool.name === 'string' && streamTool.name) state.lastTool = streamTool.name
}

/** Dispose a run handle, bounded so a hung dispose never wedges the caller. */
async function disposeRunBounded(
  run: { dispose(): Promise<void> } | undefined,
  timeoutMs: number,
): Promise<void> {
  if (!run) return
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      run.dispose().catch(() => undefined),
      new Promise<void>((resolve) => { timer = setTimeout(resolve, timeoutMs) }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/** A retained continuable isolated child that a later call can resume. */
export interface ResumableIsolatedHandle {
  readonly resumeId: string
  readonly childId: string
  childAgent?: DshAgent
  readonly parentAgent: DshAgent
  readonly service?: DshSubagentRunner
  readonly run?: DshSubagentRunnerRun
  createdAt: number
  expiresAt: number
}

export interface ResumableRegistry {
  put(handle: ResumableIsolatedHandle, aliases?: readonly string[]): void
  get(key: string): ResumableIsolatedHandle | undefined
  alias(resumeId: string, aliasKey: string): void
  /** Detach a handle; dispose=true also disposes the underlying run (bounded, async). */
  removeByKey(key: string, dispose?: boolean): void
  disposeAll(): void
  size(): number
}

export const RESUMABLE_MAX_ENTRIES = 10
export const RESUMABLE_TTL_MS = 15 * 60_000

/**
 * Bounded map of resumable isolated handles (max entries, TTL): continuable
 * children are kept resident instead of disposed so a later
 * dsh_delegate(resume_job_id) can steer a follow-up into the same child.
 * Eviction, expiry and disposeAll dispose the underlying run.
 */
export function createResumableRegistry(
  options: {
    readonly maxEntries?: number
    readonly ttlMs?: number
    readonly disposeTimeoutMs?: number
  } = {},
): ResumableRegistry {
  const maxEntries = options.maxEntries !== undefined && Number.isInteger(options.maxEntries) && options.maxEntries > 0
    ? options.maxEntries
    : RESUMABLE_MAX_ENTRIES
  const ttlMs = options.ttlMs !== undefined && Number.isFinite(options.ttlMs) && options.ttlMs > 0
    ? options.ttlMs
    : RESUMABLE_TTL_MS
  const disposeTimeoutMs = options.disposeTimeoutMs ?? 5_000
  interface Entry { handle: ResumableIsolatedHandle; keys: Set<string> }
  const entries = new Map<string, Entry>()
  const aliasToResumeId = new Map<string, string>()
  const removeEntry = (resumeId: string, dispose: boolean): void => {
    const entry = entries.get(resumeId)
    if (!entry) return
    entries.delete(resumeId)
    for (const key of entry.keys) {
      if (aliasToResumeId.get(key) === resumeId) aliasToResumeId.delete(key)
    }
    if (dispose) void disposeRunBounded(entry.handle.run, disposeTimeoutMs)
  }
  const detachKeys = (resumeId: string): void => {
    const entry = entries.get(resumeId)
    if (!entry) return
    for (const key of entry.keys) {
      if (aliasToResumeId.get(key) === resumeId) aliasToResumeId.delete(key)
    }
  }
  const prune = (): void => {
    const now = Date.now()
    for (const [resumeId, entry] of [...entries]) {
      if (entry.handle.expiresAt > 0 && entry.handle.expiresAt <= now) removeEntry(resumeId, true)
    }
  }
  return {
    put(handle, aliases = []) {
      prune()
      detachKeys(handle.resumeId)
      handle.createdAt = Date.now()
      handle.expiresAt = handle.createdAt + ttlMs
      const keys = new Set<string>([handle.resumeId, handle.childId, ...aliases].filter(Boolean))
      entries.set(handle.resumeId, { handle, keys })
      for (const key of keys) aliasToResumeId.set(key, handle.resumeId)
      while (entries.size > maxEntries) {
        let oldestId: string | undefined
        let oldestAt = Infinity
        for (const [resumeId, entry] of entries) {
          if (entry.handle.createdAt < oldestAt) {
            oldestAt = entry.handle.createdAt
            oldestId = resumeId
          }
        }
        if (oldestId === undefined) break
        removeEntry(oldestId, true)
      }
    },
    get(key) {
      prune()
      const resumeId = aliasToResumeId.get(key)
      return resumeId === undefined ? undefined : entries.get(resumeId)?.handle
    },
    alias(resumeId, aliasKey) {
      const entry = entries.get(resumeId)
      if (!entry) return
      entry.keys.add(aliasKey)
      aliasToResumeId.set(aliasKey, resumeId)
    },
    removeByKey(key, dispose = false) {
      const resumeId = aliasToResumeId.get(key) ?? key
      removeEntry(resumeId, dispose)
    },
    disposeAll() {
      for (const resumeId of [...entries.keys()]) removeEntry(resumeId, true)
    },
    size() {
      prune()
      return entries.size
    },
  }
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

/** Shared web-ai user-message construction for followup/steer/queue deliveries. */
function buildUserMessage(text: string): DshUserMessage {
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'web-ai' },
  }
}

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
 * `agent.cancel({ kind: 'user' }, { keepInbox: false })` (clears queued
 * next-step/next-turn messages so nothing ghost-resumes); then wait briefly for
 * it to leave `running`. Returns ok:false (never fakes success) when the host
 * exposes no cancel API or the abort times out.
 */
export async function abortSessionAgent(
  agent: DshAgent,
  timeoutMs = 8000,
): Promise<{ ok: boolean; message?: string }> {
  return await cancelAgent(agent, timeoutMs)
}

/** Identity of a freshly started isolated child, reported to job owners. */
export interface IsolatedChildStartInfo {
  readonly childId?: string
  readonly name?: string
  readonly messageId?: string
  readonly childAgent?: DshAgent
}

interface IsolatedExecutionOptions {
  readonly ctx?: unknown
  readonly onProgress?: (progress: DelegateProgress) => void
  readonly onChildStart?: (info: IsolatedChildStartInfo) => void
  readonly resumableRegistry?: ResumableRegistry
  readonly resumeJobId?: string
}

interface IsolatedExecutionResult {
  readonly text: string
  readonly isError: boolean
  readonly childId?: string
  readonly name?: string
  readonly messageId?: string
  readonly resumeJobId?: string
}

/** Latched settlement signals folded from one watched child's live events. */
interface IsolatedWatchSignals {
  readonly sawRunning: boolean
  readonly sawTurnEnd: boolean
  readonly sawNewAssistant: boolean
  readonly lastStatus?: string
  readonly eventCount: number
}

interface IsolatedWatch {
  /** Resolves (never rejects) with the first child agent/error payload. */
  readonly errorPromise: Promise<{ readonly error: unknown }>
  collectedText(): string
  foldEvent(ev: DshSessionEventLike | undefined): void
  cleanup(): void
  /** Latched running / turn-end / assistant signals for settlement waits. */
  signals(): IsolatedWatchSignals
  /** Resolve on the next watched activity (session/status/inbox) or after timeoutMs. */
  waitForActivity(timeoutMs: number): Promise<void>
  /**
   * Latest known live Agent instance. Host restore materializes a new
   * Agent (same childId) when a disposed child is resumed, so this must
   * be preferred over any pre-send handle captured before `sendMessage`.
   */
  liveAgent(): DshAgent | undefined
  /**
   * Adopt `candidate` (or a fresh registry lookup) as the live Agent when
   * it is a distinct instance for this child; a new session instance also
   * resets the event-seq floor to that session's pre-turn seq (never the
   * dead instance's seq). Returns the current live Agent.
   */
  refreshLiveAgent(candidate?: DshAgent): DshAgent | undefined
  /**
   * Fold `agent`'s snapshot events as the post-settlement fallback. Uses
   * the live session's captured pre-turn floor (or resets to "accept all"
   * for a restored instance never seen live), instead of the old dead
   * instance's seq/session.
   */
  foldSnapshot(agent: DshAgent): void
}

/**
 * Subscribe to one isolated child's session/agent events BEFORE awaiting its
 * result (host wait_agent/dsh-timeline pattern): session events fold into
 * live progress and collected assistant text, agent/error resolves the
 * fast-fail race immediately instead of hanging until the job timeout.
 */
function watchIsolatedChild(options: {
  readonly ctx?: unknown
  readonly parentAgent: DshAgent
  readonly childId?: string
  readonly childAgent?: DshAgent
  readonly startSeq: number
  readonly onProgress?: (progress: DelegateProgress) => void
}): IsolatedWatch {
  const state: ProgressState = { stepCount: 0, lastTool: null, lastStep: null, lastActivityAt: null }
  let lastAssistantBlocks: readonly DshContentBlock[] | undefined
  const streamedFallback: string[] = []
  let settleError: (value: { error: unknown }) => void = () => {}
  const errorPromise = new Promise<{ error: unknown }>((resolve) => { settleError = resolve })
  // Latched settlement signals. These must survive a fast turn that runs
  // and settles entirely before `sendMessage` returns, so resume waits can
  // distinguish "turn already finished" from "turn has not started yet".
  let sawRunning = false
  let sawTurnEnd = false
  let sawNewAssistant = false
  let lastStatus: string | undefined
  let eventCount = 0
  const activityWaiters = new Set<() => void>()
  const pokeActivity = (): void => {
    for (const waiter of [...activityWaiters]) waiter()
  }
  // Live-Agent tracking (0.3.0-rc.2 restoreTarget): resuming a disposed
  // child materializes a BRAND-NEW Agent instance with the same childId;
  // the pre-send handle stays frozen (idle, old session seq) forever.
  // `liveAgent` always follows the newest instance seen via payloads or
  // registry lookup, and the seq floor is per-session: the pre-turn seq
  // captured for the live session (never the dead instance's seq), or
  // first-seq - 1 for a restored session first observed via its events.
  let liveAgentState: DshAgent | undefined = options.childAgent
  let activeSession: unknown = options.childAgent?.session
  let activeStartSeq = options.startSeq
  const preTurnSeqBySession = new Map<unknown, number>()
  const foldedSeqBySession = new Map<unknown, number>()
  if (activeSession !== undefined) preTurnSeqBySession.set(activeSession, options.startSeq)
  const adoptLiveAgent = (candidate: DshAgent | undefined): DshAgent | undefined => {
    if (!candidate || typeof candidate !== 'object') return liveAgentState
    if (candidate === liveAgentState) return liveAgentState
    liveAgentState = candidate
    const sess: unknown = candidate.session
    if (sess && sess !== activeSession) {
      activeSession = sess
      if (!preTurnSeqBySession.has(sess)) {
        // No event folded for this session yet: its current seq is the
        // best pre-turn floor available at adoption time.
        preTurnSeqBySession.set(
          sess,
          typeof candidate.session?.seq === 'number' ? candidate.session.seq : -1,
        )
      }
      activeStartSeq = preTurnSeqBySession.get(sess) ?? -1
    } else if (sess && !preTurnSeqBySession.has(sess)) {
      preTurnSeqBySession.set(sess, activeStartSeq)
    }
    return liveAgentState
  }
  const foldEvent = (ev: DshSessionEventLike | undefined, sessionHint?: unknown): void => {
    if (!ev) return
    const sess: unknown = sessionHint ?? activeSession
    if (sess && sess !== activeSession) {
      // First event from a different session instance (restored child):
      // reset the floor to just before this event instead of filtering
      // it against the dead instance's seq.
      activeSession = sess
      if (!preTurnSeqBySession.has(sess)) {
        preTurnSeqBySession.set(sess, typeof ev.seq === 'number' ? ev.seq - 1 : -1)
      }
      activeStartSeq = preTurnSeqBySession.get(sess) ?? -1
    }
    if (typeof ev.seq === 'number') {
      if (ev.seq <= activeStartSeq) return
      const foldedMax = foldedSeqBySession.get(sess)
      if (foldedMax !== undefined && ev.seq <= foldedMax) return
    }
    if (typeof ev.seq === 'number') {
      foldedSeqBySession.set(sess, Math.max(foldedSeqBySession.get(sess) ?? -Infinity, ev.seq))
    }
    eventCount += 1
    if (ev.type === 'turn/start') sawRunning = true
    if (ev.type === 'turn/end') sawTurnEnd = true
    if (isAssistantEvent(ev)) sawNewAssistant = true
    pokeActivity()
    applyProgressEvent(state, ev)
    options.onProgress?.({ ...state })
    if (isAssistantEvent(ev)) {
      const blocks = assistantMessageBlocks(ev)
      if (blocks) {
        lastAssistantBlocks = blocks
        streamedFallback.length = 0
        return
      }
      if (lastAssistantBlocks === undefined) {
        const text = assistantStreamText(ev)
        if (text) streamedFallback.push(text)
      }
    }
  }
  const rawCleanup = subscribeChildEvents({
    ctx: options.ctx,
    childId: options.childId,
    childAgent: options.childAgent,
    parentAgent: options.parentAgent,
    handlers: {
      onSessionEvent: (ev, session) => foldEvent(ev, session),
      onLiveAgent: (agent) => { adoptLiveAgent(agent) },
      onError: (error) => { settleError({ error }) },
      onStatus: (status) => {
        lastStatus = status
        if (status === 'running') sawRunning = true
        pokeActivity()
        state.lastStep = 'agent/status:' + status
        state.lastActivityAt = Date.now()
        options.onProgress?.({ ...state })
      },
      onInbox: () => { pokeActivity() },
    },
  })
  let cleaned = false
  return {
    errorPromise,
    foldEvent,
    collectedText: (): string => {
      const blockText = lastAssistantBlocks !== undefined
        ? extractVisibleAssistantText(lastAssistantBlocks)
        : ''
      return (blockText || streamedFallback.join('')).trim()
    },
    signals: (): IsolatedWatchSignals => ({
      sawRunning,
      sawTurnEnd,
      sawNewAssistant,
      ...(lastStatus === undefined ? {} : { lastStatus }),
      eventCount,
    }),
    waitForActivity: (timeoutMs: number): Promise<void> => new Promise<void>((resolve) => {
      let done = false
      const finish = (): void => {
        if (done) return
        done = true
        activityWaiters.delete(finish)
        clearTimeout(timer)
        resolve()
      }
      const timer = setTimeout(finish, timeoutMs)
      activityWaiters.add(finish)
    }),
    liveAgent: (): DshAgent | undefined => liveAgentState,
    refreshLiveAgent: (candidate?: DshAgent): DshAgent | undefined => {
      const looked = candidate
        ?? lookupLiveChildAgent(options.ctx, options.childId)
        ?? lookupLiveChildAgent(options.parentAgent.ctx, options.childId)
      return looked ? adoptLiveAgent(looked) : liveAgentState
    },
    foldSnapshot: (agent: DshAgent): void => {
      const events = snapshotEvents(agent)
      const sess: unknown = agent.session
      if (sess) {
        activeSession = sess
        let floor = preTurnSeqBySession.get(sess)
        if (floor === undefined) {
          // Restored instance never seen live: accept its events (the
          // pre-turn seq is unknowable post-hoc; the last assistant wins).
          floor = -1
          preTurnSeqBySession.set(sess, floor)
        } else if (!foldedSeqBySession.has(sess) && events.length > 0) {
          const lastSeq = events[events.length - 1]?.seq
          if (typeof lastSeq === 'number' && floor >= lastSeq) {
            // Floor captured too late (at/after the final event): reset
            // rather than filtering the whole new turn out.
            floor = -1
            preTurnSeqBySession.set(sess, floor)
          }
        }
        activeStartSeq = floor
      }
      for (const ev of events) foldEvent(ev, sess)
    },
    cleanup: (): void => {
      if (cleaned) return
      cleaned = true
      pokeActivity()
      rawCleanup()
    },
  }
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
  disposeTimeoutMs = 5_000,
  options: IsolatedExecutionOptions = {},
): Promise<IsolatedExecutionResult> {
  const promptText = buildDelegationPrompt(rawTask, rawContext).join('\n')
  const started = await startIsolatedRun(subagentsFacadeFromService(subagents), {
    agent,
    promptText,
    signal,
    ...(exclude === undefined ? {} : { exclude }),
    label: 'web-ai isolated',
    ...(options.ctx === undefined ? {} : { ctx: options.ctx }),
  })
  if (!started.ok || !started.run) {
    return { text: started.text ?? 'ISOLATED_DELEGATE_FAILED: unknown isolated start error', isError: true }
  }
  const run = started.run
  const childId = run.childId ?? run.localAgent?.session?.id ?? run.localAgent?.id
  const childAgent = run.localAgent
    ?? lookupLiveChildAgent(options.ctx, childId)
    ?? lookupLiveChildAgent(agent.ctx, childId)
  options.onChildStart?.({ childId, name: run.name, messageId: run.messageId, childAgent })
  const baseIds: Pick<IsolatedExecutionResult, 'childId' | 'name' | 'messageId'> = {
    ...(childId === undefined ? {} : { childId }),
    ...(run.name === undefined ? {} : { name: run.name }),
    ...(run.messageId === undefined ? {} : { messageId: run.messageId }),
  }
  // Subscribe BEFORE awaiting the result so progress and instant
  // agent/error fast-fail are observed from the first child event.
  const watch = watchIsolatedChild({
    ctx: options.ctx,
    parentAgent: agent,
    childId,
    childAgent,
    startSeq: typeof childAgent?.session?.seq === 'number' ? childAgent.session.seq : -1,
    onProgress: options.onProgress,
  })
  let childCancelSent = false
  const cancelChildNow = (): void => {
    if (childCancelSent) return
    childCancelSent = true
    cancelLiveChildAgent(options.ctx, childId, childAgent)
  }
  if (signal.aborted) {
    cancelChildNow()
  } else {
    signal.addEventListener('abort', cancelChildNow, { once: true })
  }
  const canRetain = (): boolean =>
    Boolean(options.resumableRegistry && childId && hasSendMessage(subagents) && !signal.aborted)
  const retainHandle = (): string | undefined => {
    if (!options.resumableRegistry || !childId || !hasSendMessage(subagents)) return undefined
    const handle: ResumableIsolatedHandle = {
      resumeId: 'resume-' + randomUUID(),
      childId,
      parentAgent: agent,
      createdAt: Date.now(),
      expiresAt: 0,
      ...(childAgent === undefined ? {} : { childAgent }),
      ...(subagents === undefined ? {} : { service: subagents }),
      run,
    }
    options.resumableRegistry.put(handle)
    return handle.resumeId
  }
  let retain = false
  try {
    // Race the child result against caller abort AND instant child error:
    // a PI_AI_ERROR (model/transport failure) settles here immediately
    // instead of hanging until the outer job timeout.
    const outcome = await Promise.race([
      waitWithSignal(run.result, signal).then((value) => ({ kind: 'result' as const, value })),
      watch.errorPromise.then(({ error }) => ({ kind: 'child-error' as const, error })),
    ])
    if (outcome.kind === 'child-error') {
      retain = canRetain()
      const resumeJobId = retain ? retainHandle() : undefined
      return {
        text: 'ISOLATED_DELEGATE_FAILED: child agent error: ' + describeChildError(outcome.error),
        isError: true,
        ...baseIds,
        ...(resumeJobId === undefined ? {} : { resumeJobId }),
      }
    }
    const res = outcome.value
    const text = extractVisibleAssistantText(res.output ?? [])
    const ok = res.stopReason === 'completed'
    retain = canRetain()
    const resumeJobId = retain ? retainHandle() : undefined
    if (!text) {
      return {
        text: ok
          ? 'DSH isolated agent finished without producing assistant text.'
          : (res.diagnostic ?? 'DSH isolated delegation failed (' + res.stopReason + ').'),
        isError: !ok,
        ...baseIds,
        ...(resumeJobId === undefined ? {} : { resumeJobId }),
      }
    }
    return {
      text,
      isError: !ok,
      ...baseIds,
      ...(resumeJobId === undefined ? {} : { resumeJobId }),
    }
  } catch (err) {
    if (signal.aborted) {
      // Real cancel path: stop the live child, then dispose (finally).
      cancelChildNow()
      return {
        text: 'ISOLATED_DELEGATE_FAILED: ' + (err instanceof Error ? err.message : String(err)),
        isError: true,
        ...baseIds,
      }
    }
    retain = canRetain()
    const resumeJobId = retain ? retainHandle() : undefined
    return {
      text: 'ISOLATED_DELEGATE_FAILED: ' + (err instanceof Error ? err.message : String(err)),
      isError: true,
      ...baseIds,
      ...(resumeJobId === undefined ? {} : { resumeJobId }),
    }
  } finally {
    signal.removeEventListener('abort', cancelChildNow)
    watch.cleanup()
    if (!retain) {
      // Dispose the child, but bound the wait: a hung dispose must not keep
      // the job (and its cancel caller) waiting forever. Retained handles
      // stay resident for a later resume_job_id instead of being disposed.
      await disposeRunBounded(run, disposeTimeoutMs)
    }
  }
}

/**
 * Wait until a resumed child's newly admitted turn has actually run and
 * settled. Host 0.3.0-rc.1 `sendMessage` resolves at inbox admission
 * (`steer` delivery returns the message id synchronously after admission),
 * while the child may still be idle with the message merely queued; a
 * single `whenIdle()` taken at that moment resolves immediately and the
 * resumed text is missed. Mirrors the host settlement watcher: require
 * latched evidence the turn started (`agent/status` running, `turn/start`,
 * a new assistant event, or `turn/end` — all latched by the watcher, which
 * is subscribed BEFORE `sendMessage`, so a turn that finishes before the
 * send call returns is still observed), then require idle with an empty
 * inbox and a session seq / event count that stays stable across a
 * post-start `whenIdle()`. Without a live child handle, `turn/end` or an
 * idle `agent/status` is the idle evidence.
 */
async function waitForResumedTurnSettled(options: {
  readonly childAgent?: DshAgent
  /** Re-resolve the live Agent each poll (restore swaps the instance). */
  readonly getLiveAgent?: () => DshAgent | undefined
  readonly watch: IsolatedWatch
  readonly signal: AbortSignal
  readonly pollMs?: number
}): Promise<void> {
  const pollMs = options.pollMs ?? 25
  const { watch, signal } = options
  // ALWAYS read status/inbox/whenIdle()/session from the live Agent: a
  // stale pre-send handle is frozen idle and would settle the resume
  // instantly with empty text while the restored instance still runs.
  const resolveLive = (): DshAgent | undefined =>
    options.getLiveAgent?.() ?? watch.liveAgent() ?? options.childAgent
  let sawRunning = false
  for (;;) {
    if (signal.aborted) return
    const childAgent = resolveLive()
    const sig = watch.signals()
    if (childAgent?.status === 'running') sawRunning = true
    if (sig.lastStatus === 'running') sawRunning = true
    const started = sawRunning || sig.sawRunning || sig.sawTurnEnd || sig.sawNewAssistant
    const inbox = childAgent ? getAgentInboxCounts(childAgent) : { nextStep: 0, nextTurn: 0 }
    const inboxEmpty = inbox.nextStep === 0 && inbox.nextTurn === 0
    const idleConfirmed = childAgent
      ? childAgent.status !== 'running'
      : sig.sawTurnEnd || sig.lastStatus === 'idle'
    if (started && idleConfirmed && inboxEmpty) {
      // Stability window: await idle only now that the turn has started,
      // and require no session activity across that wait (host finalSeq
      // recheck). Activity during the wait loops back for a fresh window.
      const eventsBefore = watch.signals().eventCount
      const seqBefore = childAgent?.session?.seq
      if (childAgent && canAwaitIdle(childAgent)) {
        await Promise.race([
          whenAgentIdle(childAgent),
          watch.waitForActivity(pollMs),
        ])
      }
      // Re-resolve after the idle wait: if restore swapped the instance
      // during the window, seq/status comparisons against the previous
      // instance are meaningless — loop and re-check the new instance.
      const liveAfter = resolveLive()
      if (liveAfter !== childAgent) {
        await watch.waitForActivity(pollMs)
        continue
      }
      const afterInbox = childAgent ? getAgentInboxCounts(childAgent) : { nextStep: 0, nextTurn: 0 }
      const afterIdle = childAgent
        ? childAgent.status !== 'running'
        : watch.signals().sawTurnEnd || watch.signals().lastStatus === 'idle'
      if (
        watch.signals().eventCount === eventsBefore
        && childAgent?.session?.seq === seqBefore
        && afterInbox.nextStep === 0
        && afterInbox.nextTurn === 0
        && afterIdle
      ) {
        return
      }
      await watch.waitForActivity(pollMs)
      continue
    }
    await watch.waitForActivity(pollMs)
  }
}

/**
 * Resume a retained continuable isolated child: steer the follow-up through
 * ctx.subagents.sendMessage(sender, childId, content, { signal }) and await
 * settlement with the same progress/error watchers as a fresh run. The
 * handle is re-retained (TTL refreshed) unless the resume was aborted.
 */
async function executeIsolatedResume(
  agent: DshAgent,
  subagents: DshSubagentRunner | undefined,
  rawTask: string,
  rawContext: string,
  signal: AbortSignal,
  disposeTimeoutMs = 5_000,
  options: IsolatedExecutionOptions = {},
): Promise<IsolatedExecutionResult> {
  const resumeJobId = options.resumeJobId ?? ''
  const registry = options.resumableRegistry
  const handle = registry?.get(resumeJobId)
  if (!handle) {
    return {
      text: 'RESUME_UNAVAILABLE: resume_job_id "' + resumeJobId + '" is expired or unknown '
        + '(resumable isolated handles expire after 15 minutes, are capped at 10 entries, and are '
        + 'disposed on eviction or bridge dispose); start a new isolated delegation instead.',
      isError: true,
    }
  }
  const childId = handle.childId
  const service = subagents
    ?? handle.service
    ?? resolveService<DshSubagentRunner>(options.ctx, 'subagents')
  if (!hasSendMessage(service)) {
    return {
      text: 'RESUME_UNAVAILABLE: isolated child "' + childId + '" is not continuable '
        + '(ctx.subagents.sendMessage is unavailable); start a new isolated delegation instead.',
      isError: true,
      childId,
      resumeJobId: handle.resumeId,
    }
  }
  const preSendChildAgent = lookupLiveChildAgent(options.ctx, childId)
    ?? lookupLiveChildAgent(agent.ctx, childId)
    ?? handle.childAgent
  options.onChildStart?.({ childId, childAgent: preSendChildAgent })
  const promptText = buildDelegationPrompt(rawTask, rawContext).join('\n')
  const watch = watchIsolatedChild({
    ctx: options.ctx,
    parentAgent: agent,
    childId,
    childAgent: preSendChildAgent,
    startSeq: typeof preSendChildAgent?.session?.seq === 'number' ? preSendChildAgent.session.seq : -1,
    onProgress: options.onProgress,
  })
  // Resuming a completed/disposed child makes host restoreTarget swap in
  // a BRAND-NEW Agent instance (same childId); the pre-send handle above
  // is then dead/frozen. Always re-resolve the live instance (registry
  // lookup, then payload-adopted watcher state) instead of trusting it.
  let liveChildAgent: DshAgent | undefined = preSendChildAgent
  const resolveLiveChild = (): DshAgent | undefined => {
    const looked = lookupLiveChildAgent(options.ctx, childId)
      ?? lookupLiveChildAgent(agent.ctx, childId)
    if (looked) {
      liveChildAgent = watch.refreshLiveAgent(looked) ?? looked
    } else {
      liveChildAgent = watch.liveAgent() ?? liveChildAgent
    }
    return liveChildAgent
  }
  let childCancelSent = false
  const cancelChildNow = (): void => {
    if (childCancelSent) return
    childCancelSent = true
    cancelLiveChildAgent(options.ctx, childId, resolveLiveChild())
  }
  if (signal.aborted) {
    cancelChildNow()
  } else {
    signal.addEventListener('abort', cancelChildNow, { once: true })
  }
  let keepHandle = true
  try {
    const sent = await sendSubagentMessage(service, {
      sender: agent,
      targetId: childId,
      content: [{ type: 'text', text: promptText }],
      signal,
    })
    if (!sent.ok) {
      if (signal.aborted) {
        keepHandle = false
        return { text: 'ISOLATED_DELEGATE_FAILED: ' + (signal.reason instanceof Error ? signal.reason.message : 'Aborted'), isError: true, childId }
      }
      return { text: 'RESUME_FAILED: ' + (sent.text ?? 'sendMessage failed'), isError: true, childId, resumeJobId: handle.resumeId }
    }
    // sendMessage may have restored a brand-new Agent instance: refresh
    // the live reference NOW (payload adoption during the send may have
    // beaten the registry swap, registry lookup is authoritative).
    resolveLiveChild()
    // sendMessage resolved at inbox admission: the child may still be
    // idle with the follow-up merely queued (a bare whenIdle() here would
    // resolve instantly and miss the new turn), or the turn may already
    // have run and settled before the send returned. The watcher was
    // subscribed BEFORE the send and latches running/assistant/turn-end
    // signals, so waitForResumedTurnSettled observes both orderings.
    const settled = waitForResumedTurnSettled({
      childAgent: liveChildAgent,
      getLiveAgent: resolveLiveChild,
      watch,
      signal,
    })
    const outcome = await Promise.race([
      waitWithSignal(settled, signal).then(() => ({ kind: 'idle' as const })),
      watch.errorPromise.then(({ error }) => ({ kind: 'child-error' as const, error })),
    ])
    if (outcome.kind === 'child-error') {
      return {
        text: 'ISOLATED_DELEGATE_FAILED: child agent error: ' + describeChildError(outcome.error),
        isError: true,
        childId,
        resumeJobId: handle.resumeId,
      }
    }
    let text = watch.collectedText()
    if (!text) {
      // Snapshot fallback against the LIVE (possibly restored) instance
      // and its session, with that session's pre-turn seq floor — never
      // the frozen pre-send handle or its dead session.
      const settledLive = resolveLiveChild()
      if (settledLive) {
        watch.foldSnapshot(settledLive)
        text = watch.collectedText()
      }
    }
    if (!text) {
      return { text: 'DSH isolated agent finished without producing assistant text.', isError: false, childId, resumeJobId: handle.resumeId }
    }
    return { text, isError: false, childId, resumeJobId: handle.resumeId }
  } catch (err) {
    if (signal.aborted) {
      keepHandle = false
      cancelChildNow()
      return { text: 'ISOLATED_DELEGATE_FAILED: ' + (err instanceof Error ? err.message : String(err)), isError: true, childId }
    }
    return { text: 'RESUME_FAILED: ' + (err instanceof Error ? err.message : String(err)), isError: true, childId, resumeJobId: handle.resumeId }
  } finally {
    signal.removeEventListener('abort', cancelChildNow)
    watch.cleanup()
    if (!keepHandle) {
      registry?.removeByKey(handle.resumeId)
      await disposeRunBounded(handle.run, disposeTimeoutMs)
    } else if (registry) {
      // Retain the latest live instance so a subsequent resume starts
      // from (and re-resolves against) the restored Agent, not the dead one.
      const latestLive = resolveLiveChild()
      if (latestLive) handle.childAgent = latestLive
      registry.put(handle)
    }
  }
}

/** Parsed dsh_delegate call options (single parsing source for bridge + engine). */
export interface DelegateCallOptions {
  readonly task: string
  readonly context: string
  readonly mode: 'session' | 'isolated'
  readonly onBusy: 'reject' | 'queue' | 'steer'
  readonly async: boolean
  /** Optional isolated-mode resume handle (resume_job_id); empty when absent. */
  readonly resumeJobId: string
}

export function parseDelegateOptions(args: Record<string, unknown> | undefined): DelegateCallOptions {
  return {
    task: typeof args?.task === 'string' ? args.task.trim() : '',
    context: typeof args?.context === 'string' ? args.context.trim() : '',
    mode: args?.mode === 'isolated' ? 'isolated' : 'session',
    onBusy: args?.on_busy === 'steer' || args?.on_busy === 'queue' ? args.on_busy : 'reject',
    async: args?.async === true,
    resumeJobId: typeof args?.resume_job_id === 'string' && args.resume_job_id.trim()
      ? args.resume_job_id.trim()
      : typeof args?.resumeJobId === 'string'
        ? args.resumeJobId.trim()
        : '',
  }
}

export function onBusyUnsupportedText(onBusy: string): string {
  return 'ON_BUSY_UNSUPPORTED: on_busy "' + onBusy + '" is only supported in session mode; isolated runs cannot steer or queue onto a running turn.'
}

export function sessionBusyText(): string {
  return 'SESSION_BUSY: 当前会话正在运行其他任务，无法再执行 session 模式委派。请等待其完成、先取消，或改用 mode="isolated"。'
}

/** Compact live summary of one running isolated delegate job. */
export interface DelegateJobSummary {
  readonly jobId: string
  readonly childId?: string
  readonly resumeJobId?: string
  readonly startedAt: number
  readonly stepCount: number
  readonly lastTool: string | null
  readonly lastStep: string | null
  readonly lastActivityAt: number | null
}

/** Live bound-session status snapshot (dsh_delegate_status without job_id). */
export interface SessionStatusSnapshot {
  readonly status: 'idle' | 'running'
  readonly sessionId: string
  readonly agentPreset?: string
  readonly lastTurn?: number
  readonly openTurn: boolean
  readonly activeJobId?: string
  readonly progress?: DelegateProgress
  readonly inbox?: { readonly nextStep: number; readonly nextTurn: number }
  /** Running isolated jobs bound to this session, when any. */
  readonly isolatedJobs?: readonly DelegateJobSummary[]
}

/**
 * Inspect the bound main session live status. When waitMs > 0 and the
 * session is running, races idle-wait against the wait budget and the
 * caller signal, then returns the latest snapshot (never throws on abort).
 */
export async function inspectSessionStatus(
  ctx: unknown,
  agent: DshAgent,
  waitMs: number,
  signal: AbortSignal,
  activeJob?: DelegateJob,
  isolatedJobs?: readonly DelegateJob[],
): Promise<SessionStatusSnapshot> {
  const build = (): SessionStatusSnapshot => {
    const boundary = sessionTurnBoundary(ctx, agent)
    const preset = detectAgentPreset(ctx, agent)
    const base: SessionStatusSnapshot = {
      status: agentStatus(agent) === 'running' ? 'running' : 'idle',
      sessionId: sessionIdOf(agent),
      openTurn: boundary.openTurnStartSeq !== undefined && boundary.openTurnStartSeq !== null,
      ...(preset === undefined ? {} : { agentPreset: preset }),
      ...(boundary.lastTurn === undefined ? {} : { lastTurn: boundary.lastTurn }),
      ...(activeJob === undefined ? {} : {
        activeJobId: activeJob.id,
        progress: {
          stepCount: activeJob.stepCount,
          lastTool: activeJob.lastTool,
          lastStep: activeJob.lastStep,
          lastActivityAt: activeJob.lastActivityAt,
        },
        inbox: getAgentInboxCounts(agent),
      }),
      ...(isolatedJobs === undefined || isolatedJobs.length === 0 ? {} : {
        isolatedJobs: isolatedJobs.map((job) => ({
          jobId: job.id,
          ...(job.childId === undefined ? {} : { childId: job.childId }),
          ...(job.resumeJobId === undefined ? {} : { resumeJobId: job.resumeJobId }),
          startedAt: job.startedAt,
          stepCount: job.stepCount,
          lastTool: job.lastTool,
          lastStep: job.lastStep,
          lastActivityAt: job.lastActivityAt,
        })),
      }),
    }
    return base
  }
  const clampedWait = Number.isFinite(waitMs) ? Math.max(0, Math.min(waitMs, 300_000)) : 0
  if (clampedWait <= 0 || agentStatus(agent) !== 'running') return build()
  let timer: ReturnType<typeof setTimeout> | undefined
  let onAbort: (() => void) | undefined
  try {
    await Promise.race([
      whenAgentIdle(agent),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, clampedWait)
      }),
      new Promise<void>((resolve) => {
        if (signal.aborted) {
          resolve()
          return
        }
        onAbort = () => resolve()
        signal.addEventListener('abort', onAbort, { once: true })
      }),
    ])
  } catch {
    // idle-wait failures degrade to the latest snapshot below
  } finally {
    if (timer) clearTimeout(timer)
    if (onAbort) signal.removeEventListener('abort', onAbort)
  }
  return build()
}
export async function executeMainAgentDelegation(
  agent: DshAgent,
  subagents: DshSubagentRunner | undefined,
  args: Record<string, unknown> | undefined,
  signal: AbortSignal,
  options: {
    readonly isolatedProviderExclude?: readonly string[]
    readonly isolatedDisposeTimeoutMs?: number
    readonly onProgress?: (progress: DelegateProgress) => void
    /** Host ctx for live-child lookup and Cordis event subscription. */
    readonly ctx?: unknown
    /** Retained continuable isolated handles (resume_job_id support). */
    readonly resumableRegistry?: ResumableRegistry
    readonly onChildStart?: (info: IsolatedChildStartInfo) => void
  } = {},
): Promise<{ text: string; isError: boolean; childId?: string; name?: string; messageId?: string; resumeJobId?: string }> {
  const parsed = parseDelegateOptions(args)
  const { task: rawTask, context: rawContext, mode, onBusy } = parsed
  if (!rawTask) {
    return { text: 'dsh_delegate requires a non-empty string "task" argument.', isError: true }
  }
  if (mode === 'isolated') {
    if (onBusy !== 'reject') {
      return { text: onBusyUnsupportedText(onBusy), isError: true }
    }
    const isolatedOptions: IsolatedExecutionOptions = {
      ctx: options.ctx,
      onProgress: options.onProgress,
      onChildStart: options.onChildStart,
      resumableRegistry: options.resumableRegistry,
      resumeJobId: parsed.resumeJobId,
    }
    const result = parsed.resumeJobId
      ? await executeIsolatedResume(agent, subagents, rawTask, rawContext, signal, options.isolatedDisposeTimeoutMs, isolatedOptions)
      : await executeIsolatedDelegation(agent, subagents, rawTask, rawContext, signal, options.isolatedProviderExclude, options.isolatedDisposeTimeoutMs, isolatedOptions)
    const text = result.resumeJobId && !result.text.includes(result.resumeJobId)
      ? result.text + '\nresume_job_id: ' + result.resumeJobId
      : result.text
    return { ...result, text }
  }
  // Busy-session handling precedes the availability gate: steering needs no
  // idle-wait, and queueing needs no whenIdle. Fail-closed default 'reject'
  // preserves the historical SESSION_BUSY behaviour.
  if (agentStatus(agent) === 'running') {
    const promptText = buildDelegationPrompt(rawTask, rawContext).join('\n')
    if (onBusy === 'steer') {
      if (!canSteer(agent) || !steerAgent(agent, buildUserMessage(promptText))) {
        return {
          text: 'STEER_UNAVAILABLE: active DSH Agent exposes no steer()/send(next-step) API for next-step injection.',
          isError: true,
        }
      }
      return {
        text: JSON.stringify({
          status: 'steered',
          target: 'next-step',
          inbox: getAgentInboxCounts(agent),
          note: '已注入当前运行轮次（next-step）：模型将在当前回合内处理该插话；无独立 jobId，不要轮询 dsh_delegate_status。',
        }),
        isError: false,
      }
    }
    if (onBusy === 'queue') {
      if (!canFollowup(agent) || !followupAgent(agent, buildUserMessage(promptText))) {
        return {
          text: 'MAIN_AGENT_UNAVAILABLE: active DSH Agent does not expose followup()/send(next-turn) for queueing.',
          isError: true,
        }
      }
      return {
        text: JSON.stringify({
          status: 'queued',
          target: 'next-turn',
          inbox: getAgentInboxCounts(agent),
          note: '已排入下一轮（next-turn）：将在当前轮结束后自动执行；无独立 jobId，不要轮询 dsh_delegate_status。',
        }),
        isError: false,
      }
    }
    return { text: sessionBusyText(), isError: true }
  }
  if (!canFollowup(agent) || !canAwaitIdle(agent)) {
    return {
      text: 'MAIN_AGENT_UNAVAILABLE: active DSH Agent does not expose followup()/whenIdle() for delegation.',
      isError: true,
    }
  }
  const promptParts = buildDelegationPrompt(rawTask, rawContext)

  const startSeq = sessionSeq(agent) ?? 0
  let lastAssistantBlocks: readonly DshContentBlock[] | undefined
  const streamedFallback: string[] = []

  const progressState: ProgressState = { stepCount: 0, lastTool: null, lastStep: null, lastActivityAt: null }

  const foldEvent = (ev: DshSessionEventLike | undefined): void => {
    if (!ev || (typeof ev.seq === 'number' && ev.seq <= startSeq)) return
    applyProgressEvent(progressState, ev)
    options.onProgress?.({ ...progressState })
    const blocks = isAssistantEvent(ev) ? assistantMessageBlocks(ev) : undefined
    if (blocks) {
      lastAssistantBlocks = blocks
      streamedFallback.length = 0
      return
    }
    if (isAssistantEvent(ev) && lastAssistantBlocks === undefined) {
      const text = assistantStreamText(ev)
      if (text) streamedFallback.push(text)
    }
  }

  const unsubscribe = subscribeSessionEvents(agent, foldEvent)

  try {
    followupAgent(agent, buildUserMessage(promptParts.join('\n')))

    // Converge until both the main agent and any subagents it spawned settle.
    while (!signal.aborted) {
      await waitWithSignal(whenAgentIdle(agent), signal)
      const idleSeq = sessionSeq(agent)
      const hasTreeWork = await waitWithSignal(waitForSubagentTreeWork(subagents, agent), signal)
      if (
        !hasTreeWork &&
        (agentStatus(agent) === undefined || agentStatus(agent) === 'idle') &&
        sessionSeq(agent) === idleSeq
      ) {
        break
      }
    }

    if (lastAssistantBlocks === undefined && streamedFallback.length === 0) {
      const snapshot = snapshotEvents(agent)
      for (const ev of snapshot) foldEvent(ev)
    }

    const blockText =
      lastAssistantBlocks !== undefined ? extractVisibleAssistantText(lastAssistantBlocks) : ''
    const finalText = (blockText || streamedFallback.join('')).trim()

    if (!finalText) {
      return { text: 'DSH main agent finished without producing assistant text.', isError: false }
    }
    return { text: finalText, isError: false }
  } finally {
    unsubscribe()
  }
}

export interface DelegateManagerOptions {
  readonly subagents?: DshSubagentRunner
  readonly getSubagents?: () => DshSubagentRunner | undefined
  readonly isolatedProviderExclude?: readonly string[]
  /** How long finished jobs are retained for status polling (default 10 min). */
  readonly finishedJobTtlMs?: number
  /** Hard cap on retained finished jobs (default 100). */
  readonly maxFinishedJobs?: number
  /** Max wait for an isolated job to settle after abort before CANCEL_TIMEOUT (default 6s). */
  readonly cancelTimeoutMs?: number
  /** Max wait for a child run's dispose() during isolated cleanup (default 5s). */
  readonly isolatedDisposeTimeoutMs?: number
  /** Host ctx for live-child lookup and Cordis event subscription. */
  readonly ctx?: unknown
  /** Max retained resumable isolated handles (default 10). */
  readonly resumableMaxEntries?: number
  /** TTL for retained resumable isolated handles (default 15 min). */
  readonly resumableTtlMs?: number
}

export function createDelegateManager(options: DelegateManagerOptions = {}) {
  const delegateJobs = new Map<string, DelegateJob>()
  const finishedJobTtlMs = options.finishedJobTtlMs ?? 600_000
  const maxFinishedJobs = Math.max(1, options.maxFinishedJobs ?? 100)
  const cancelTimeoutMs = options.cancelTimeoutMs ?? 6_000
  const resumableRegistry = createResumableRegistry({
    maxEntries: options.resumableMaxEntries,
    ttlMs: options.resumableTtlMs,
    disposeTimeoutMs: options.isolatedDisposeTimeoutMs,
  })

  /** Drop finished jobs past their grace TTL / beyond the retention cap, releasing agent refs and result text. Running jobs are never pruned. */
  const pruneFinishedJobs = (): void => {
    const now = Date.now()
    const finished: DelegateJob[] = []
    for (const job of delegateJobs.values()) {
      if (job.status === 'running') continue
      if (job.finishedAt !== undefined && now - job.finishedAt > finishedJobTtlMs) {
        delegateJobs.delete(job.id)
      } else {
        finished.push(job)
      }
    }
    finished.sort((a, b) => (a.finishedAt ?? 0) - (b.finishedAt ?? 0))
    while (finished.length > maxFinishedJobs) {
      const oldest = finished.shift()!
      delegateJobs.delete(oldest.id)
    }
  }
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
      sessionId: sessionIdOf(agent),
      cancelRequested: false,
      status: 'running',
      stepCount: 0,
      lastTool: null,
      lastStep: null,
      lastActivityAt: null,
      done,
      finish,
    }
    delegateJobs.set(job.id, job)
    return job
  }

  const finishDelegateJob = (job: DelegateJob): void => {
    job.finishedAt = Date.now()
    job.finish()
    pruneFinishedJobs()
  }

  const runDelegateJob = async (
    job: DelegateJob,
    agent: DshAgent,
    args: Record<string, unknown> | undefined,
  ): Promise<void> => {
    try {
      const delegated = await executeMainAgentDelegation(agent, options.subagents ?? options.getSubagents?.(), args, job.controller.signal, {
        isolatedProviderExclude: options.isolatedProviderExclude,
        isolatedDisposeTimeoutMs: options.isolatedDisposeTimeoutMs,
        ctx: options.ctx,
        resumableRegistry,
        onChildStart: (info) => {
          if (info.childId) job.childId = info.childId
        },
        onProgress: (progress) => {
          job.stepCount = progress.stepCount
          job.lastTool = progress.lastTool
          job.lastStep = progress.lastStep
          job.lastActivityAt = progress.lastActivityAt
        },
      })
      job.text = delegated.text
      job.isError = delegated.isError
      if (delegated.childId) job.childId = delegated.childId
      if (delegated.resumeJobId) {
        job.resumeJobId = delegated.resumeJobId
        resumableRegistry.alias(delegated.resumeJobId, job.id)
      }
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
      // Convergence: success only once the job actually settled (its result
      // race rejects on abort and dispose runs in the finally). Never fake it.
      let timer: ReturnType<typeof setTimeout> | undefined
      await Promise.race([
        job.done,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, cancelTimeoutMs)
        }),
      ])
      if (timer) clearTimeout(timer)
      if (job.status === 'running') {
        return { ok: false, message: 'CANCEL_TIMEOUT: isolated delegate still running after abort' }
      }
      return { ok: true }
    }
    // session mode: abort the real host Agent turn/tool loop
    const result = await abortSessionAgent(job.agent)
    // The job may have reached a terminal state naturally during the await;
    // never overwrite a finished job's status/cancel flag.
    if (job.status !== 'running') return { ok: true }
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
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        job.done,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, waitMs)
        }),
      ])
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  const delegateStatusResult = (job: DelegateJob): { text: string; isError: boolean } => {
    const elapsed = (job.finishedAt ?? Date.now()) - job.startedAt
    if (job.status === 'completed') return { text: job.text ?? '', isError: Boolean(job.isError) }
    if (job.status === 'failed') return { text: job.text ?? 'delegation failed', isError: true }
    if (job.status === 'cancelled') {
      return { text: JSON.stringify({ jobId: job.id, status: 'cancelled', elapsedMs: elapsed }), isError: false }
    }
    return {
      text: JSON.stringify({
        jobId: job.id,
        status: 'running',
        elapsedMs: elapsed,
        startedAt: job.startedAt,
        stepCount: job.stepCount,
        lastTool: job.lastTool,
        lastStep: job.lastStep,
        lastActivityAt: job.lastActivityAt,
        ...(job.childId === undefined ? {} : { childId: job.childId }),
        ...(job.resumeJobId === undefined ? {} : { resumeJobId: job.resumeJobId }),
        ...(job.mode === 'session' ? { inbox: getAgentInboxCounts(job.agent) } : {}),
      }),
      isError: false,
    }
  }

  return {
    startJob(agent: DshAgent, mode: 'session' | 'isolated', args: Record<string, unknown> | undefined): DelegateJob {
      pruneFinishedJobs()
      const job = createDelegateJob(agent, mode)
      void runDelegateJob(job, agent, args)
      return job
    },
    getJob: (jobId: string): DelegateJob | undefined => delegateJobs.get(jobId),
    hasRunningSessionJob,
    /** The running session-mode job owning one session, when any. */
    runningSessionJob: (sessionId: string): DelegateJob | undefined =>
      [...delegateJobs.values()].find(
        (job) => job.status === 'running' && job.mode === 'session' && job.sessionId === sessionId,
      ),
    cancelJob: cancelRunningJob,
    waitForJob,
    statusResult: delegateStatusResult,
    resumableRegistry,
    /** Running isolated jobs (one session when sessionId is given, else all). */
    runningIsolatedJobs: (sessionId?: string): DelegateJob[] =>
      [...delegateJobs.values()].filter(
        (job) => job.status === 'running'
          && job.mode === 'isolated'
          && (sessionId === undefined || job.sessionId === sessionId),
      ),
    elapsedOf: (job: DelegateJob): number => (job.finishedAt ?? Date.now()) - job.startedAt,
    dispose(): void {
      for (const job of delegateJobs.values()) {
        if (job.status !== 'running') continue
        if (job.mode === 'session') {
          tryCancelAgentSync(job.agent)
        }
        job.cancelRequested = true
        job.controller.abort(new Error('Tool bridge disposed'))
        job.status = 'cancelled'
        job.finishedAt = Date.now()
        job.finish()
      }
      delegateJobs.clear()
      resumableRegistry.disposeAll()
    },
  }
}
