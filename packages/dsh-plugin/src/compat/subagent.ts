/** DSH native subagents facade: dual-API isolated-run probing (startActivation + start). */

import type {
  DshAgent,
  DshContentBlock,
  DshSessionEventLike,
  DshSubagentActivationSpec,
  DshSubagentRunner,
  DshSubagentProvider,
  DshSubagentRunnerProvider,
  DshSubagentRunnerRun,
} from './types.js'
import { delegationDepthOf } from './agent.js'
import { resolveService } from './services.js'

export interface SendSubagentMessageResult {
  readonly ok: boolean
  readonly messageId?: string
  readonly text?: string
}

export interface SubagentsFacade {
  readonly service: DshSubagentRunner | undefined
  hasStart(): boolean
  hasStartActivation(): boolean
  hasSendMessage(): boolean
  sendMessage(
    sender: DshAgent,
    targetId: string,
    content: readonly DshContentBlock[],
    signal: AbortSignal,
  ): Promise<SendSubagentMessageResult>
  providerNames(exclude?: readonly string[]): string[]
  resolveProvider(exclude?: readonly string[]): string | undefined
}

export function getSubagents(ctx: unknown): SubagentsFacade {
  return subagentsFacadeFromService(resolveService<DshSubagentRunner>(ctx, 'subagents'))
}

export function subagentsFacadeFromService(service: DshSubagentRunner | undefined): SubagentsFacade {
  const facade: SubagentsFacade = {
    service,
    hasStart: () => typeof service?.start === 'function',
    hasStartActivation: () => typeof service?.startActivation === 'function',
    hasSendMessage: () => typeof service?.sendMessage === 'function',
    sendMessage: (sender, targetId, content, signal) =>
      sendSubagentMessage(service, { sender, targetId, content, signal }),
    providerNames: (exclude?: readonly string[]): string[] => {
      const excluded = new Set(exclude ?? ['web-ai'])
      let listed: readonly string[] = []
      try {
        listed = service?.list?.() ?? []
      } catch {
        listed = []
      }
      if (listed.length > 0) return listed.filter((name) => !excluded.has(name))
      return ['spawn', 'fork'].filter((name) => {
        if (excluded.has(name)) return false
        try {
          return service?.getProvider?.(name) !== undefined
        } catch {
          return false
        }
      })
    },
    resolveProvider: (exclude?: readonly string[]): string | undefined => {
      const names = facade.providerNames(exclude)
      if (names.includes('spawn')) return 'spawn'
      const clean = names.find((name) => {
        try {
          return service?.getProvider?.(name)?.inheritsParentContext === false
        } catch {
          return false
        }
      })
      return clean ?? names[0]
    },
  }
  return facade
}

export async function waitForSubagentTreeWork(
  service: DshSubagentRunner | undefined,
  agent: DshAgent,
): Promise<boolean> {
  try {
    if (typeof service?.waitForTreeWork === 'function') return Boolean(await service.waitForTreeWork(agent))
  } catch {
    // ignore
  }
  return false
}

// ---------------------------------------------------------------------------
// Live-child lookup, events, cancel and follow-up delivery (0.3.0-rc.1)
// ---------------------------------------------------------------------------

/** True when the service can steer a follow-up message to a continuable child. */
export function hasSendMessage(service: DshSubagentRunner | undefined): boolean {
  return typeof service?.sendMessage === 'function'
}

/**
 * Look up the exact live child Agent for a durable childId through the root
 * agents registry (`ctx.agents.get(childId)`, falling back to a list scan by
 * agent id or session id). Returns undefined when no live agent matches.
 */
export function lookupLiveChildAgent(ctx: unknown, childId: string | undefined): DshAgent | undefined {
  if (!childId) return undefined
  const registry = resolveService<{
    get?: (id: string) => DshAgent | undefined
    list?: () => readonly DshAgent[]
  }>(ctx, 'agents')
  if (!registry) return undefined
  try {
    const exact = registry.get?.(childId)
    if (exact) return exact
  } catch {
    // fall through to the list scan
  }
  try {
    return registry.list?.().find((agent) => agent.id === childId || agent.session?.id === childId)
  } catch {
    return undefined
  }
}

/**
 * Really cancel one live child Agent with its host cancel API
 * (`cancel({ kind: 'abort' }, { keepInbox: false })`; falls back to the
 * host `user` cause when the runtime rejects the abort cause, then to
 * abort()/interrupt()/stop() probes). Returns true when an API was invoked
 * without throwing — callers still await dispose/settlement convergence.
 */
export function cancelChildAgent(childAgent: DshAgent | undefined): boolean {
  if (!childAgent) return false
  const rec = childAgent as unknown as Record<string, unknown>
  try {
    if (typeof childAgent.cancel === 'function') {
      try {
        childAgent.cancel({ kind: 'abort' }, { keepInbox: false })
      } catch {
        childAgent.cancel({ kind: 'user' }, { keepInbox: false })
      }
      return true
    }
    for (const method of ['abort', 'interrupt', 'stop'] as const) {
      const fn = rec[method]
      if (typeof fn === 'function') {
        ;(fn as () => void).call(childAgent)
        return true
      }
    }
  } catch {
    // ignore: disposal remains the caller's convergence path
  }
  return false
}

/** Resolve the live child (registry first, snapshot fallback) and cancel it. */
export function cancelLiveChildAgent(
  ctx: unknown,
  childId: string | undefined,
  childAgent?: DshAgent,
): boolean {
  return cancelChildAgent(lookupLiveChildAgent(ctx, childId) ?? childAgent)
}

/**
 * Human-readable one-line description of a child failure, preserving a
 * structured error code (e.g. PI_AI_ERROR) alongside its message so instant
 * failure propagation never loses the machine-readable reason.
 */
export function describeChildError(error: unknown): string {
  const codeOf = (rec: Record<string, unknown>): string | undefined => {
    const code = rec.code
    if (typeof code === 'string' && code) return code
    const name = rec.name
    return typeof name === 'string' && name && name !== 'Error' ? name : undefined
  }
  if (error instanceof Error) {
    const code = codeOf(error as unknown as Record<string, unknown>)
    const message = error.message || error.name
    return code && !message.includes(code) ? code + ': ' + message : message
  }
  if (typeof error === 'string') return error
  if (error && typeof error === 'object') {
    const rec = error as Record<string, unknown>
    const code = codeOf(rec)
    const message = typeof rec.message === 'string' ? rec.message : undefined
    if (code && message) return message.includes(code) ? message : code + ': ' + message
    if (message) return message
    if (code) return code
    try {
      return JSON.stringify(error).slice(0, 300)
    } catch {
      return String(error)
    }
  }
  return String(error)
}

export interface ChildEventHandlers {
  /** Second arg is the emitting session when the host emitter provides one. */
  readonly onSessionEvent?: (event: DshSessionEventLike, session?: unknown) => void
  /** Third arg is the payload's live `agent` instance when available. */
  readonly onError?: (error: unknown, payload: unknown, agent?: DshAgent) => void
  /** Third arg is the payload's live `agent` instance when available. */
  readonly onStatus?: (status: string, payload: unknown, agent?: DshAgent) => void
  /**
   * Called whenever a matching `agent/status` / `agent/error` /
   * `agent/inbox/*` payload carries a live Agent instance. Host restore
   * (dsh-subagent `restoreTarget`) materializes a brand-new Agent with the
   * same childId, so callers must refresh their live reference from here
   * (or via lookupLiveChildAgent) instead of trusting a pre-send handle.
   */
  readonly onLiveAgent?: (agent: DshAgent) => void
  /**
   * Optional inbox lifecycle notification (`agent/inbox/inserted` /
   * `agent/inbox/claimed` / `agent/inbox/discarded` in 0.3.0-rc.1, the
   * signals the host settlement watcher wakes on). Only subscribed when a
   * handler is provided, so existing three-event subscriptions are unchanged.
   */
  /** Third arg is the payload's live `agent` instance when available. */
  readonly onInbox?: (kind: string, payload: unknown, agent?: DshAgent) => void
}

function agentMatchesChild(
  agent: unknown,
  childId: string | undefined,
  childAgent: DshAgent | undefined,
): boolean {
  if (childAgent && agent === childAgent) return true
  if (!childId) return childAgent === undefined
  if (!agent || typeof agent !== 'object') return agent === childAgent
  const rec = agent as { id?: unknown; session?: { id?: unknown } }
  return rec.id === childId || rec.session?.id === childId
}

/**
 * Subscribe to one child's Cordis events (`session/event` for its session,
 * `agent/error` and `agent/status` for its agent) on the first context that
 * offers `.on` (explicit host ctx, then the child/parent scoped ctx).
 * Listeners are registered with `{ global: true }` (host 0.3.0-rc.2
 * manager.ts parity) so events from restored/child scopes actually reach
 * the plugin, falling back to a plain subscription when the host `on`
 * rejects the options argument. Listeners filter to the child identity;
 * foreign payloads are ignored. Matching payloads carrying a live `agent`
 * also fire `onLiveAgent` (and pass the agent as an extra handler arg) so
 * callers can refresh a restored Agent reference.
 * The returned cleanup is idempotent and removes every listener.
 */
export function subscribeChildEvents(options: {
  readonly ctx?: unknown
  readonly childId?: string
  readonly childAgent?: DshAgent
  readonly parentAgent?: DshAgent
  readonly handlers: ChildEventHandlers
}): () => void {
  const { childId, childAgent, handlers } = options
  const matchesSession = (session: unknown): boolean => {
    if (!childId && !childAgent) return true
    if (childAgent && session === childAgent.session) return true
    if (childAgent && session === childAgent) return true
    if (session && typeof session === 'object') {
      const rec = session as { id?: unknown; type?: unknown; session?: { id?: unknown } }
      if (childId && rec.id === childId) return true
      // Tolerate emitters that pass the (possibly restored) Agent itself:
      // a brand-new Agent instance still carries the durable session id.
      if (childId && rec.session?.id === childId) return true
      // Tolerate emitters that pass only the event (no session argument).
      if (typeof rec.type === 'string' && rec.id === undefined && childAgent?.session?.id === undefined) return true
    }
    return false
  }
  const onSessionEvent = (...args: unknown[]): void => {
    const [session, event] = args
    if (event === undefined) {
      // Single-argument emitter: the argument itself is the event.
      if (matchesSession(undefined) || (session && typeof session === 'object' && typeof (session as { type?: unknown }).type === 'string')) {
        handlers.onSessionEvent?.(session as DshSessionEventLike)
      }
      return
    }
    if (!matchesSession(session)) return
    handlers.onSessionEvent?.(event as DshSessionEventLike, session)
  }
  const liveAgentOf = (candidate: unknown): DshAgent | undefined =>
    candidate && typeof candidate === 'object' ? (candidate as DshAgent) : undefined
  const onAgentError = (payload: unknown): void => {
    const rec = (payload && typeof payload === 'object' ? payload : {}) as { agent?: unknown; error?: unknown }
    if (!agentMatchesChild(rec.agent, childId, childAgent)) return
    const live = liveAgentOf(rec.agent)
    if (live) handlers.onLiveAgent?.(live)
    handlers.onError?.(rec.error ?? payload, payload, live)
  }
  const onAgentStatus = (payload: unknown): void => {
    const rec = (payload && typeof payload === 'object' ? payload : {}) as { agent?: unknown; status?: unknown }
    if (!agentMatchesChild(rec.agent, childId, childAgent)) return
    const live = liveAgentOf(rec.agent)
    if (live) handlers.onLiveAgent?.(live)
    if (typeof rec.status === 'string') handlers.onStatus?.(rec.status, payload, live)
  }
  const makeOnInbox = (kind: string) => (payload: unknown): void => {
    // Host inbox events are published on the child's scoped ctx, so a
    // payload without an `agent` field is already child-scoped; a payload
    // naming a different agent is foreign and ignored.
    let live: DshAgent | undefined
    if (payload && typeof payload === 'object') {
      const rec = payload as { agent?: unknown }
      if (rec.agent !== undefined && !agentMatchesChild(rec.agent, childId, childAgent)) return
      live = liveAgentOf(rec.agent)
    }
    if (live) handlers.onLiveAgent?.(live)
    handlers.onInbox?.(kind, payload, live)
  }
  const registrations: ReadonlyArray<readonly [string, (...args: unknown[]) => void]> = [
    ['session/event', onSessionEvent],
    ['agent/error', onAgentError],
    ['agent/status', onAgentStatus],
    ...(handlers.onInbox
      ? ([
          ['agent/inbox/inserted', makeOnInbox('inserted')],
          ['agent/inbox/claimed', makeOnInbox('claimed')],
          ['agent/inbox/discarded', makeOnInbox('discarded')],
        ] as const)
      : []),
  ]
  const sources: unknown[] = []
  for (const candidate of [options.ctx, childAgent?.ctx, options.parentAgent?.ctx]) {
    if (candidate && typeof candidate === 'object' && !sources.includes(candidate)) sources.push(candidate)
  }
  const unsubscribes: Array<() => void> = []
  for (const source of sources) {
    const on = (source as { on?: unknown }).on
    if (typeof on !== 'function') continue
    const local: Array<() => void> = []
    try {
      for (const [eventName, listener] of registrations) {
        // Host 0.3.0-rc.2 (dsh-subagent manager.ts subscribes the same way):
        // events from restored/child scopes only reach a `{ global: true }`
        // listener. A host whose `on` rejects the options argument falls
        // back to the plain scoped subscription instead of failing.
        let unsubscribe: unknown
        try {
          unsubscribe = (on as (...a: unknown[]) => unknown).call(source, eventName, listener, { global: true })
        } catch {
          unsubscribe = (on as (...a: unknown[]) => unknown).call(source, eventName, listener)
        }
        if (typeof unsubscribe === 'function') local.push(unsubscribe as () => void)
      }
      unsubscribes.push(...local)
      break
    } catch {
      for (const unsubscribe of local) {
        try { unsubscribe() } catch { /* ignore */ }
      }
    }
  }
  let cleaned = false
  return () => {
    if (cleaned) return
    cleaned = true
    for (const unsubscribe of unsubscribes) {
      try { unsubscribe() } catch { /* ignore */ }
    }
  }
}

/**
 * Steer one follow-up message to a live continuable child through the host
 * subagents service (`sendMessage(sender, targetId, content, { signal })`,
 * 0.3.0-rc.1). Simplified two-argument/one-argument host fakes are tolerated
 * by arity. Never throws: failures return ok:false with a stable prefix.
 */
export async function sendSubagentMessage(
  service: DshSubagentRunner | undefined,
  input: {
    readonly sender: DshAgent
    readonly targetId: string
    readonly content: readonly DshContentBlock[]
    readonly signal: AbortSignal
  },
): Promise<SendSubagentMessageResult> {
  const fn = service?.sendMessage
  if (typeof fn !== 'function') {
    return { ok: false, text: 'SEND_MESSAGE_UNAVAILABLE: ctx.subagents.sendMessage is not available; the isolated child is not continuable.' }
  }
  try {
    let messageId: unknown
    const raw = fn as unknown as (...args: unknown[]) => Promise<unknown>
    if (fn.length === 2) {
      messageId = await raw.call(service, input.targetId, input.content)
    } else if (fn.length === 1) {
      messageId = await raw.call(service, { sender: input.sender, targetId: input.targetId, content: input.content, signal: input.signal })
    } else {
      messageId = await raw.call(service, input.sender, input.targetId, input.content, { signal: input.signal })
    }
    return typeof messageId === 'string' ? { ok: true, messageId } : { ok: true }
  } catch (err) {
    return { ok: false, text: 'SEND_MESSAGE_FAILED: ' + describeChildError(err) }
  }
}

export interface IsolatedStartOptions {
  readonly agent: DshAgent
  readonly promptText: string
  readonly signal: AbortSignal
  readonly exclude?: readonly string[]
  readonly label?: string
  /** Absolute depth cap; defaults to parentDepth + 1 (one delegation level). */
  readonly maxDepth?: number
  /** Host ctx used to resolve the live child agent after activation (ctx.agents.get). */
  readonly ctx?: unknown
}

export interface IsolatedStartResult {
  readonly ok: boolean
  readonly run?: DshSubagentRunnerRun
  readonly text?: string
}

/** Start a clean one-shot isolated child across both DSH subagent APIs. */
export async function startIsolatedRun(
  facade: SubagentsFacade,
  options: IsolatedStartOptions,
): Promise<IsolatedStartResult> {
  const service = facade.service
  if (!service || (!facade.hasStartActivation() && !facade.hasStart())) {
    return {
      ok: false,
      text: 'ISOLATED_UNAVAILABLE: DSH native subagents service is unavailable (resolved via ctx.subagents ?? ctx.get("subagents"); expected startActivation(spec) or start(name, request)); use mode="session" instead.',
    }
  }
  const provider = facade.resolveProvider(options.exclude)
  if (!provider) {
    return {
      ok: false,
      text: 'ISOLATED_UNAVAILABLE: no isolated subagent provider is registered (available: none); use mode="session" instead.',
    }
  }
  const label = options.label ?? 'web-ai isolated'
  const maxDepth = options.maxDepth ?? delegationDepthOf(options.agent) + 1
  try {
    if (typeof service.startActivation === 'function') {
      const spec: DshSubagentActivationSpec = {
        provider,
        label,
        prompt: [{ type: 'text', text: options.promptText }],
        parent: options.agent,
        signal: options.signal,
        delivery: 'caller',
        maxDepth,
      }
      const activation = await service.startActivation(spec)
      return {
        ok: true,
        run: {
          id: activation.childId,
          childId: activation.childId,
          name: activation.name,
          messageId: activation.messageId,
          localAgent:
            lookupLiveChildAgent(options.ctx, activation.childId)
            ?? lookupLiveChildAgent(options.agent.ctx, activation.childId),
          result: activation.result,
          dispose: async () => {
            await activation.dispose()
          },
        },
      }
    }
    if (typeof service.start === 'function') {
      const run = await service.start(provider, {
        parent: options.agent,
        prompt: [{ type: 'text', text: options.promptText }],
        signal: options.signal,
        label,
        maxDepth,
      })
      const childId = run.childId ?? run.localAgent?.session?.id ?? run.localAgent?.id
      return {
        ok: true,
        run: {
          id: run.id,
          ...(childId === undefined ? {} : { childId }),
          ...(run.name === undefined ? {} : { name: run.name }),
          ...(run.messageId === undefined ? {} : { messageId: run.messageId }),
          ...(run.localAgent === undefined ? {} : { localAgent: run.localAgent }),
          result: run.result,
          dispose: async () => {
            await run.dispose()
          },
        },
      }
    }
  } catch (err) {
    return {
      ok: false,
      text: 'ISOLATED_DELEGATE_FAILED: ' + (err instanceof Error ? err.message : String(err)),
    }
  }
  return {
    ok: false,
    text: 'ISOLATED_UNAVAILABLE: no compatible subagent start method is available; use mode="session" instead.',
  }
}

export function registerSubagentProvider(
  facade: SubagentsFacade,
  provider: DshSubagentProvider,
): () => void {
  const service = facade.service as unknown as
    | { registerProvider?: (p: DshSubagentProvider) => () => void }
    | undefined
  try {
    if (typeof service?.registerProvider === 'function') {
      return service.registerProvider(provider)
    }
  } catch {
    // ignore
  }
  return () => {}
}

// ---------------------------------------------------------------------------
// Diagnostics
// ---------------------------------------------------------------------------
