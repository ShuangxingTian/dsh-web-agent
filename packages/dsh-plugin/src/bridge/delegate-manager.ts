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
} from '../compat/subagent.js'
import { detectAgentPreset } from '../compat/services.js'
import type {
  DshAgent,
  DshContentBlock,
  DshSessionEventLike,
  DshSubagentRunner,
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
): Promise<{ text: string; isError: boolean }> {
  const promptText = buildDelegationPrompt(rawTask, rawContext).join('\n')
  const started = await startIsolatedRun(subagentsFacadeFromService(subagents), {
    agent,
    promptText,
    signal,
    ...(exclude === undefined ? {} : { exclude }),
    label: 'web-ai isolated',
  })
  if (!started.ok || !started.run) {
    return { text: started.text ?? 'ISOLATED_DELEGATE_FAILED: unknown isolated start error', isError: true }
  }
  const run = started.run
  try {
    // Race the child result against the caller's signal: a host provider
    // that ignores the signal must not wedge the job (and its dispose)
    // forever when the delegation is cancelled.
    const res = await waitWithSignal(run.result, signal)
    const text = extractVisibleAssistantText(res.output ?? [])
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
    // Always initiate dispose, but bound the wait: a hung dispose must not
    // keep the job (and its cancel caller) waiting forever.
    const disposePromise = run.dispose().catch(() => undefined)
    await Promise.race([
      disposePromise,
      new Promise<void>((resolve) => setTimeout(resolve, disposeTimeoutMs)),
    ])
  }
}

/** Parsed dsh_delegate call options (single parsing source for bridge + engine). */
export interface DelegateCallOptions {
  readonly task: string
  readonly context: string
  readonly mode: 'session' | 'isolated'
  readonly onBusy: 'reject' | 'queue' | 'steer'
  readonly async: boolean
}

export function parseDelegateOptions(args: Record<string, unknown> | undefined): DelegateCallOptions {
  return {
    task: typeof args?.task === 'string' ? args.task.trim() : '',
    context: typeof args?.context === 'string' ? args.context.trim() : '',
    mode: args?.mode === 'isolated' ? 'isolated' : 'session',
    onBusy: args?.on_busy === 'steer' || args?.on_busy === 'queue' ? args.on_busy : 'reject',
    async: args?.async === true,
  }
}

export function onBusyUnsupportedText(onBusy: string): string {
  return 'ON_BUSY_UNSUPPORTED: on_busy "' + onBusy + '" is only supported in session mode; isolated runs cannot steer or queue onto a running turn.'
}

export function sessionBusyText(): string {
  return 'SESSION_BUSY: 当前会话正在运行其他任务，无法再执行 session 模式委派。请等待其完成、先取消，或改用 mode="isolated"。'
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
  } = {},
): Promise<{ text: string; isError: boolean }> {
  const parsed = parseDelegateOptions(args)
  const { task: rawTask, context: rawContext, mode, onBusy } = parsed
  if (!rawTask) {
    return { text: 'dsh_delegate requires a non-empty string "task" argument.', isError: true }
  }
  if (mode === 'isolated') {
    if (onBusy !== 'reject') {
      return { text: onBusyUnsupportedText(onBusy), isError: true }
    }
    return await executeIsolatedDelegation(agent, subagents, rawTask, rawContext, signal, options.isolatedProviderExclude, options.isolatedDisposeTimeoutMs)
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

  let stepCount = 0
  let lastTool: string | null = null
  let lastStep: string | null = null
  let lastActivityAt: number | null = null

  const foldEvent = (ev: DshSessionEventLike | undefined): void => {
    if (!ev || (typeof ev.seq === 'number' && ev.seq <= startSeq)) return
    lastStep = ev.type
    lastActivityAt = Date.now()
    if (isAssistantEvent(ev)) stepCount += 1
    const blocks = isAssistantEvent(ev) ? assistantMessageBlocks(ev) : undefined
    const toolBlock = blocks?.find((b) => b.type === 'tool-call')
    const toolName = toolBlock ? (toolBlock as { name?: unknown }).name : undefined
    if (typeof toolName === 'string' && toolName) lastTool = toolName
    const streamTool = ev.data?.stream?.find(
      (r) => r.type === 'tool-call-chunks' && typeof (r as { name?: unknown }).name === 'string',
    ) as { name?: unknown } | undefined
    if (streamTool && typeof streamTool.name === 'string' && streamTool.name) lastTool = streamTool.name
    options.onProgress?.({ stepCount, lastTool, lastStep, lastActivityAt })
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
}

export function createDelegateManager(options: DelegateManagerOptions = {}) {
  const delegateJobs = new Map<string, DelegateJob>()
  const finishedJobTtlMs = options.finishedJobTtlMs ?? 600_000
  const maxFinishedJobs = Math.max(1, options.maxFinishedJobs ?? 100)
  const cancelTimeoutMs = options.cancelTimeoutMs ?? 6_000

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
        onProgress: (progress) => {
          job.stepCount = progress.stepCount
          job.lastTool = progress.lastTool
          job.lastStep = progress.lastStep
          job.lastActivityAt = progress.lastActivityAt
        },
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
    },
  }
}
