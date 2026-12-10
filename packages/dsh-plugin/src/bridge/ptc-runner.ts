/**
 * dsh_ptc execution: runs a one-shot async-function-body program through the
 * host PTC runtime with native tools bound as async tools.* functions.
 * Subcalls go through compat executeNativeTools (no log step, zero session
 * writes). The bound session agent is never used as a state owner: every run
 * is a fresh one-shot execution. Depends one-way on compat/.
 */

import { sessionCwd } from '../compat/agent.js'
import { flattenBlocks } from '../compat/events.js'
import {
  executeNativeTools,
  getPtcRuntime,
  resolveSandboxExecutionPolicy,
} from '../compat/services.js'
import type {
  DshAgent,
  DshPtcBindingFunction,
  DshPtcJsonValue,
  DshPtcRuntimeService,
  DshToolsService,
} from '../compat/types.js'
import { RUN_CODE_TOOL_NAME, listRegisteredTools } from './schemas.js'

export const PTC_DEFAULT_TIMEOUT_MS = 60_000
export const PTC_MAX_TIMEOUT_MS = 300_000
export const PTC_MAX_SUB_CALLS = 128
export const PTC_MAX_PARALLEL_SUB_CALLS = 10

export interface PtcToolRunnerDeps {
  /** Host context used to resolve the PTC runtime / presets / sandbox policy. */
  readonly ctx?: unknown
  /** Native tools service (tool definitions + executeTools fallback). */
  readonly tools: DshToolsService
  /** Explicit PTC runtime override (tests / direct composition). */
  readonly ptcRuntime?: DshPtcRuntimeService
  /** Late PTC runtime resolver (mirrors the subagents late-resolver pattern). */
  readonly getPtcRuntime?: () => DshPtcRuntimeService | undefined
  /** Allow predicate for native tools (deny already folded in). */
  readonly isAllowed: (name: string) => boolean
  /** Hard cap on program subcalls per run (default 128). */
  readonly maxSubCalls?: number
  /** Max concurrent subcalls in flight (default 10). */
  readonly maxParallelSubCalls?: number
}

export interface ExecutePtcToolInput {
  readonly agent: DshAgent
  readonly code: string
  readonly description?: string
  readonly timeoutMs?: number
  readonly signal: AbortSignal
}

/** Bridge-internal tools that must never be callable from inside a program. */
function isExcludedFromProgram(name: string): boolean {
  // run_code would recurse the PTC transport; every dsh_* bridge tool would loop the bridge into itself.
  return name === RUN_CODE_TOOL_NAME || name.startsWith('dsh_')
}

function sanitizeTimeoutMs(requested: number | undefined, runtime: DshPtcRuntimeService): number {
  const cap = Math.min(PTC_MAX_TIMEOUT_MS, runtime.timeout?.maxMs ?? PTC_MAX_TIMEOUT_MS)
  const valid = typeof requested === 'number' && Number.isFinite(requested) && requested > 0
  // Zero/invalid never disables the deadline: fall back to the default budget.
  return valid ? Math.min(requested, cap) : Math.min(PTC_DEFAULT_TIMEOUT_MS, cap)
}

export async function executePtcTool(
  deps: PtcToolRunnerDeps,
  input: ExecutePtcToolInput,
): Promise<{ text: string; isError: boolean }> {
  const runtime = deps.getPtcRuntime?.() ?? deps.ptcRuntime ?? (deps.ctx !== undefined ? getPtcRuntime(deps.ctx) : undefined)
  if (!runtime || typeof runtime.resolve !== 'function' || typeof runtime.run !== 'function') {
    return {
      text: 'PTC_RUNTIME_UNAVAILABLE: no DSH PTC runtime service (ctx.ptcRuntime) is mounted; dsh_ptc requires a PTC-composed session.',
      isError: true,
    }
  }
  const agent = input.agent
  const maxSubCalls = deps.maxSubCalls !== undefined && Number.isInteger(deps.maxSubCalls) && deps.maxSubCalls > 0
    ? deps.maxSubCalls
    : PTC_MAX_SUB_CALLS
  const maxParallel = deps.maxParallelSubCalls !== undefined && Number.isInteger(deps.maxParallelSubCalls) && deps.maxParallelSubCalls > 0
    ? deps.maxParallelSubCalls
    : PTC_MAX_PARALLEL_SUB_CALLS

  let subCallCount = 0
  let inFlight = 0
  interface SlotWaiter {
    resolve: () => void
    reject: (err: unknown) => void
    onAbort: () => void
  }
  const waiters: SlotWaiter[] = []
  const abortError = (): Error => {
    const reason = input.signal.reason
    if (reason instanceof Error) return reason
    return Object.assign(new Error('Aborted'), { name: 'AbortError' })
  }
  const pumpSlots = (): void => {
    while (inFlight < maxParallel && waiters.length > 0) {
      const waiter = waiters.shift() as SlotWaiter
      input.signal.removeEventListener('abort', waiter.onAbort)
      inFlight += 1
      waiter.resolve()
    }
  }
  const acquireSlot = async (): Promise<void> => {
    if (input.signal.aborted) throw abortError()
    if (inFlight < maxParallel && waiters.length === 0) {
      inFlight += 1
      return
    }
    await new Promise<void>((resolve, reject) => {
      let waiter: SlotWaiter
      waiter = {
        resolve,
        reject,
        onAbort: () => {
          const idx = waiters.indexOf(waiter)
          if (idx >= 0) waiters.splice(idx, 1)
          reject(abortError())
        },
      }
      input.signal.addEventListener('abort', waiter.onAbort, { once: true })
      waiters.push(waiter)
    })
    if (input.signal.aborted) {
      // The pump granted this slot but the caller aborted in the meantime:
      // hand the slot to the next waiter instead of executing.
      inFlight -= 1
      pumpSlots()
      throw abortError()
    }
  }
  const releaseSlot = (): void => {
    inFlight -= 1
    pumpSlots()
  }

  const visibleTools = listRegisteredTools(deps.tools, agent).filter(
    (tool) => !isExcludedFromProgram(tool.name) && deps.isAllowed(tool.name),
  )
  // Conditional tool set ('when'-gated tools): resolve once per run and
  // forward into every pipeline subcall; resolution failure degrades to
  // undefined (only unconditional tools admitted) instead of failing the run.
  let toolSet: unknown
  try {
    if (typeof deps.tools.resolve === 'function') {
      toolSet = await deps.tools.resolve({ agent, signal: input.signal })
    }
  } catch {
    toolSet = undefined
  }

  const functions: Record<string, DshPtcBindingFunction> = Object.create(null) as Record<string, DshPtcBindingFunction>
  for (const tool of visibleTools) {
    const toolName = tool.name
    functions[toolName] = async (args: unknown): Promise<DshPtcJsonValue> => {
      subCallCount += 1
      if (subCallCount > maxSubCalls) {
        throw new Error('PTC_SUBCALL_LIMIT: program exceeded the maximum of ' + maxSubCalls + ' native subcalls per run')
      }
      await acquireSlot()
      try {
        const batch = await executeNativeTools(deps.ctx, {
          calls: [{
            type: 'tool-call',
            id: 'ptc-subcall-' + subCallCount,
            name: toolName,
            arguments: typeof args === 'string' ? args : JSON.stringify(args ?? {}),
          }],
          agent,
          signal: input.signal,
        }, { tools: deps.tools, maxParallel: 1, ...(toolSet === undefined ? {} : { toolSet }) })
        const entry = batch.results[0]
        const inner = entry?.result ?? { content: entry?.content ?? [], isError: entry?.isError }
        const text = flattenBlocks(inner.content ?? [])
        if (inner.isError || entry?.isError) {
          throw Object.assign(new Error(text || ('native tool ' + toolName + ' failed')), { toolName })
        }
        return text
      } finally {
        releaseSlot()
      }
    }
  }

  try {
    const policy = deps.ctx !== undefined ? resolveSandboxExecutionPolicy(deps.ctx, agent) : undefined
    const request = {
      program: input.code,
      // One-shot function-body run: deliberately NO stateOwner (never the agent).
      bindings: [{
        global: 'tools',
        functions,
        errorClass: { name: 'ToolCallError', memberNameProperty: 'toolName' },
      }],
      cwd: sessionCwd(agent),
      timeoutMs: sanitizeTimeoutMs(input.timeoutMs, runtime),
      // Only forward a complete policy; partial policies are left for the
      // host runtime resolver to complete authoritatively.
      ...(policy?.mode !== undefined && policy?.workspaceRoot !== undefined
        ? { sandboxPolicy: {
            mode: policy.mode,
            workspaceRoot: policy.workspaceRoot,
            ...(policy.additionalWritableRoots === undefined ? {} : { additionalWritableRoots: policy.additionalWritableRoots }),
            ...(policy.sessionId === undefined ? {} : { sessionId: policy.sessionId }),
          } }
        : {}),
      signal: input.signal,
    }
    const spec = await runtime.resolve(request)
    const result = await runtime.run(spec)
    const parts: string[] = []
    if (result.logs && result.logs.length > 0) parts.push(result.logs.join('\n'))
    if (result.error) {
      parts.push('PTC_ERROR [' + result.error.kind + ']: ' + result.error.message)
      return { text: parts.join('\n'), isError: true }
    }
    if (result.sandbox?.denied === true) {
      parts.push('PTC_SANDBOX_DENIED: 沙箱拒绝了本次程序的文件访问（sandbox.denied=true，mode=' + String(result.sandbox.mode) + '）')
      return { text: parts.join('\n'), isError: true }
    }
    if (result.value !== undefined) {
      parts.push(typeof result.value === 'string' ? result.value : JSON.stringify(result.value))
    }
    return { text: parts.join('\n') || '(no output)', isError: false }
  } catch (err) {
    return {
      text: 'PTC_RUN_FAILED: ' + (err instanceof Error ? err.message : String(err)),
      isError: true,
    }
  }
}
