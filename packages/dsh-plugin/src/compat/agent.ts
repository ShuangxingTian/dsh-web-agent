/** Agent / session reads, active-root resolution, followup/idle waits and host cancel. */

import type { SessionSummary } from '@dsh-web-agent/protocol'
import type {
  DshAgent,
  DshSessionEventLike,
  DshSessionTitleService,
  DshTurnBoundaryProjection,
  DshUserMessage,
  AgentRegistryLike,
} from './types.js'
import { getAgentRegistry, resolveService, titleOfSession } from './services.js'

export function agentStatus(agent: DshAgent): 'idle' | 'running' | undefined {
  return agent.status
}

export function sessionIdOf(agent: DshAgent): string {
  return agent.session?.id ?? agent.id
}

export function sessionSeq(agent: DshAgent): number | undefined {
  return agent.session?.seq
}

export function sessionCwd(agent: DshAgent): string | undefined {
  return agent.session?.header?.cwd
}

/**
 * Turn-boundary projection of the agent's session via the host agents
 * registry (feature-detected turnBoundaryOf). Returns {} when the host
 * exposes no such projection — never fabricates a 0 lastTurn.
 */
export function sessionTurnBoundary(ctx: unknown, agent: DshAgent): Partial<DshTurnBoundaryProjection> {
  try {
    const registry = getAgentRegistry(ctx)
    if (!registry || typeof registry.turnBoundaryOf !== 'function' || !agent.session) return {}
    const projection = registry.turnBoundaryOf(agent.session)
    if (!projection || typeof projection !== 'object') return {}
    const out: { -readonly [K in keyof DshTurnBoundaryProjection]?: DshTurnBoundaryProjection[K] } = {}
    if (typeof projection.openTurnStartSeq === 'number' && Number.isFinite(projection.openTurnStartSeq)) {
      out.openTurnStartSeq = projection.openTurnStartSeq
    } else if (projection.openTurnStartSeq === null) {
      out.openTurnStartSeq = null
    }
    if (typeof projection.lastStepStartSeq === 'number' && Number.isFinite(projection.lastStepStartSeq)) {
      out.lastStepStartSeq = projection.lastStepStartSeq
    } else if (projection.lastStepStartSeq === null) {
      out.lastStepStartSeq = null
    }
    const boundary = projection.lastStepBoundary
    if (
      boundary && typeof boundary === 'object'
      && (boundary.kind === 'start' || boundary.kind === 'end')
      && typeof boundary.seq === 'number' && Number.isFinite(boundary.seq)
    ) {
      out.lastStepBoundary = { kind: boundary.kind, seq: boundary.seq }
    } else if (boundary === null) {
      out.lastStepBoundary = null
    }
    if (typeof projection.lastTurn === 'number' && Number.isFinite(projection.lastTurn)) {
      out.lastTurn = projection.lastTurn
    }
    return out
  } catch {
    return {}
  }
}

function sessionCreatedAt(agent: DshAgent): number {
  return agent.session?.header?.createdAt ?? 0
}

export function snapshotEvents(agent: DshAgent): readonly DshSessionEventLike[] {
  try {
    return agent.session?.snapshotEvents?.() ?? []
  } catch {
    return []
  }
}

/**
 * Delegation depth of an agent, mirroring host `delegationDepthOf` (rc.5
 * dsh-subagent depth.ts): max(header.delegationDepth, options.subagentDepth),
 * absent/invalid values count as 0.
 */
export function delegationDepthOf(agent: DshAgent): number {
  const headerDepth = agent.session?.header?.delegationDepth
  const runtimeDepth = agent.options?.subagentDepth
  const valid = (value: unknown): number =>
    typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : 0
  return Math.max(valid(headerDepth), valid(runtimeDepth))
}

/**
 * Root (top-level, bindable) agent判定. Primary rc.5 rule: the session header
 * must not be a delegated child (`origin === 'subagent'` or
 * `delegationDepth > 0`). Legacy `parentId` / `isRoot` probe fields remain
 * as fallback for older hosts that predate header fields.
 */
export function isRootAgent(agent: DshAgent): boolean {
  const header = agent.session?.header
  if (header?.origin === 'subagent') return false
  if ((header?.delegationDepth ?? 0) > 0) return false
  if (header?.origin === undefined && header?.delegationDepth === undefined) {
    const record = agent as unknown as Record<string, unknown>
    if (record.parentId !== undefined && record.parentId !== null) return false
    if (record.isRoot === false) return false
  }
  return true
}

function safeAgentList(registry: AgentRegistryLike | undefined): DshAgent[] {
  try {
    return [...(registry?.list?.() ?? [])]
  } catch {
    return []
  }
}

/** All live top-level Agents (bindable DSH sessions). */
export function listRootAgents(ctx: unknown): readonly DshAgent[] {
  const registry = getAgentRegistry(ctx)
  if (!registry) return []
  try {
    if (typeof registry.roots === 'function') return registry.roots()
  } catch {
    // fall through
  }
  return safeAgentList(registry).filter(isRootAgent)
}

/**
 * Resolve the active root Agent for one target session (or the most active
 * root when omitted). Uses runtime feature detection only.
 */
export function resolveActiveAgent(ctx: unknown, targetSessionId?: string): DshAgent | undefined {
  const registry = getAgentRegistry(ctx)
  if (!registry) return undefined
  if (targetSessionId) {
    try {
      const exact = registry.get?.(targetSessionId)
      if (exact) return exact
    } catch {
      // fall through
    }
  }
  try {
    const initiator = registry.currentInitiator?.()
    if (initiator) return initiator
  } catch {
    // ignore
  }
  const list = safeAgentList(registry)
  if (list.length === 0) return undefined
  const roots = list.filter(isRootAgent)
  const pool = roots.length > 0 ? roots : list
  const running = pool.filter((agent) => agent.status === 'running')
  const candidates = running.length > 0 ? running : pool
  let best = candidates[0]
  for (const agent of candidates.slice(1)) {
    if (
      sessionCreatedAt(agent) > sessionCreatedAt(best)
      || (sessionCreatedAt(agent) === sessionCreatedAt(best) && (sessionSeq(agent) ?? 0) > (sessionSeq(best) ?? 0))
    ) {
      best = agent
    }
  }
  return best
}

/** Project one Agent into the wire SessionSummary shape. */
export function toSessionSummary(agent: DshAgent, title?: string): SessionSummary {
  const summary: { sessionId: string; title?: string; cwd?: string; status?: string; seq?: number } = {
    sessionId: agent.id,
  }
  if (title) summary.title = title
  const cwd = sessionCwd(agent)
  if (cwd !== undefined) summary.cwd = cwd
  if (agent.status !== undefined) summary.status = agent.status
  if (typeof agent.session?.seq === 'number') summary.seq = agent.session.seq
  return summary
}

export function summarizeSessions(ctx: unknown, titleService?: DshSessionTitleService): SessionSummary[] {
  return listRootAgents(ctx).map((agent) => toSessionSummary(agent, titleOfSession(titleService, agent.session)))
}

// ---------------------------------------------------------------------------
// Agent execution / real cancellation
// ---------------------------------------------------------------------------

export function canFollowup(agent: DshAgent): boolean {
  return typeof agent.followup === 'function' || typeof agent.send === 'function'
}

/** True when the agent accepts next-step steering (steer(), or send(next-step)). */
export function canSteer(agent: DshAgent): boolean {
  return typeof agent.steer === 'function' || typeof agent.send === 'function'
}

/**
 * Steer the currently running turn: prefer native steer(), fall back to
 * send(message, 'next-step', true). Returns false when neither exists or
 * the host call throws — callers must not fake success.
 */
export function steerAgent(agent: DshAgent, message: DshUserMessage): boolean {
  try {
    if (typeof agent.steer === 'function') {
      agent.steer(message)
      return true
    }
    if (typeof agent.send === 'function') {
      agent.send(message, 'next-step', true)
      return true
    }
  } catch {
    return false
  }
  return false
}

/** Queued inbox bucket sizes (0 when the host exposes no inbox). */
export function getAgentInboxCounts(agent: DshAgent): { nextStep: number; nextTurn: number } {
  const count = (bucket: readonly unknown[] | undefined): number =>
    Array.isArray(bucket) ? bucket.length : 0
  return {
    nextStep: count(agent.inbox?.nextStep),
    nextTurn: count(agent.inbox?.nextTurn),
  }
}

export function canAwaitIdle(agent: DshAgent): boolean {
  return typeof agent.whenIdle === 'function'
}

export function followupAgent(agent: DshAgent, message: DshUserMessage): boolean {
  if (typeof agent.followup === 'function') {
    agent.followup(message)
    return true
  }
  if (typeof agent.send === 'function') {
    agent.send(message, 'next-turn', true)
    return true
  }
  return false
}

/** Wait for agent quiescence, polling status when whenIdle is unavailable. */
export function whenAgentIdle(agent: DshAgent): Promise<void> {
  if (typeof agent.whenIdle === 'function') return agent.whenIdle()
  return new Promise<void>((resolve) => {
    const tick = (): void => {
      if (agent.status !== 'running') resolve()
      else setTimeout(tick, 100)
    }
    tick()
  })
}

export interface CancelResult {
  readonly ok: boolean
  readonly code?: 'NO_ABORT_API' | 'ABORT_FAILED' | 'ABORT_TIMEOUT'
  readonly message?: string
}

/** Best-effort immediate cancellation without waiting (for teardown paths). */
export function tryCancelAgentSync(agent: DshAgent, options?: { keepInbox?: boolean }): boolean {
  const rec = agent as unknown as Record<string, unknown>
  try {
    if (typeof agent.cancel === 'function') {
      agent.cancel({ kind: 'user' }, { keepInbox: options?.keepInbox ?? false })
      return true
    }
    for (const method of ['abort', 'interrupt', 'stop'] as const) {
      const fn = rec[method]
      if (typeof fn === 'function') {
        ;(fn as () => void).call(agent)
        return true
      }
    }
  } catch {
    // ignore
  }
  return false
}

/**
 * Really abort the host Agent's active turn/tool loop and wait until it leaves
 * 'running'. Never fakes success: missing API => NO_ABORT_API, timeout =>
 * ABORT_TIMEOUT.
 */
export async function cancelAgent(
  agent: DshAgent,
  timeoutMs = 8000,
  options?: { keepInbox?: boolean },
): Promise<CancelResult> {
  if (agent.status !== 'running') return { ok: true }
  const rec = agent as unknown as Record<string, unknown>
  let invoked = false
  try {
    if (typeof agent.cancel === 'function') {
      agent.cancel({ kind: 'user' }, { keepInbox: options?.keepInbox ?? false })
      invoked = true
    } else if (typeof rec.abort === 'function') {
      ;(rec.abort as () => void).call(agent)
      invoked = true
    } else if (typeof rec.interrupt === 'function') {
      ;(rec.interrupt as () => void).call(agent)
      invoked = true
    } else if (typeof rec.stop === 'function') {
      ;(rec.stop as () => void).call(agent)
      invoked = true
    }
  } catch (err) {
    return {
      ok: false,
      code: 'ABORT_FAILED',
      message: 'ABORT_FAILED: ' + (err instanceof Error ? err.message : String(err)),
    }
  }
  if (!invoked) {
    return {
      ok: false,
      code: 'NO_ABORT_API',
      message: 'NO_ABORT_API: this DSH Agent exposes no cancel()/abort()/interrupt()/stop() API',
    }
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
        // keep polling status
      }
    } else {
      await new Promise<void>((resolve) => setTimeout(resolve, 50))
    }
  }
  if (agent.status === 'running') {
    return {
      ok: false,
      code: 'ABORT_TIMEOUT',
      message: 'ABORT_TIMEOUT: agent stayed running after cancel()',
    }
  }
  return { ok: true }
}

// ---------------------------------------------------------------------------
// Session events / content blocks
// ---------------------------------------------------------------------------

/** Subscribe to one Agent's 'session/event'; returns an unsubscribe fn. */
