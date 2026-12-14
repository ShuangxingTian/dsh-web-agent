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
  DshPtcRunResult,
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

/**
 * Wrap a program source in an awaited async IIFE so top-level `return` is
 * legal on repl/script runtimes AND the completion value is the resolved
 * JSON value: in `scoped-repl` mode a bare `(async () => ...)()`
 * evaluates to a Promise object, which the host rejects as non-lossless
 * (`invalid-output`). The leading `await` makes the repl completion the
 * IIFE's resolved value instead.
 */
export function wrapPtcProgram(code: string): string {
  return ['await (async () => {', code, '})()'].join('\n')
}

/**
 * Whether `code` has a `return` outside any nested function body (top-level
 * blocks included). Strings, comments, template literals and regex literals
 * are skipped; `obj.return` and object keys are not statements.
 */
export function hasTopLevelReturn(code: string): boolean {
  const stack: boolean[] = []
  let funcDepth = 0
  let prevSignificant = ''
  const braceIsFunction = (index: number): boolean => {
    const before = code.slice(0, index).replace(/\s+$/, '')
    if (before.endsWith('=>')) return true
    if (/(?:^|[^\w$])function\s*\*?\s*(?:[A-Za-z_$][\w$]*)?\s*\([^()]*\)\s*$/.test(before)) return true
    const method = before.match(/(?:^|[;{}])\s*(?:async\s+)?(?:get\s+|set\s+)?[A-Za-z_$][\w$]*\s*\([^()]*\)\s*$/)
    if (!method) return false
    return !/(?:^|[;{}])\s*(?:if|for|while|switch|catch|with)\b/.test(method[0])
  }
  let i = 0
  while (i < code.length) {
    const ch = code[i]
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') { i += 1; continue }
    if (ch === '/' && code[i + 1] === '/') {
      const end = code.indexOf('\n', i + 2)
      i = end === -1 ? code.length : end
      continue
    }
    if (ch === '/' && code[i + 1] === '*') {
      const end = code.indexOf('*/', i + 2)
      i = end === -1 ? code.length : end + 2
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch
      i += 1
      while (i < code.length) {
        if (code[i] === '\\') { i += 2; continue }
        if (code[i] === quote) { i += 1; break }
        i += 1
      }
      prevSignificant = 'literal'
      continue
    }
    if (ch === '/' && (prevSignificant === '' || '(=,:;{'.includes(prevSignificant) || prevSignificant === 'return' || prevSignificant === 'await')) {
      i += 1
      let inClass = false
      while (i < code.length) {
        const rc = code[i]
        if (rc === '\\') { i += 2; continue }
        if (rc === '[') inClass = true
        else if (rc === ']') inClass = false
        else if (rc === '/' && !inClass) { i += 1; break }
        else if (rc === '\n') break
        i += 1
      }
      prevSignificant = 'literal'
      continue
    }
    if (ch === '{') {
      const isFunction = braceIsFunction(i)
      stack.push(isFunction)
      if (isFunction) funcDepth += 1
      prevSignificant = '{'
      i += 1
      continue
    }
    if (ch === '}') {
      if (stack.pop()) funcDepth -= 1
      prevSignificant = '}'
      i += 1
      continue
    }
    if (/[A-Za-z_$]/.test(ch)) {
      let end = i + 1
      while (end < code.length && /[\w$]/.test(code[end])) end += 1
      const word = code.slice(i, end)
      if (word === 'return' && funcDepth === 0 && prevSignificant !== '.') {
        let next = end
        while (next < code.length && /\s/.test(code[next])) next += 1
        if (code[next] !== ':') return true
      }
      prevSignificant = word
      i = end
      continue
    }
    prevSignificant = ch
    i += 1
  }
  return false
}

/** True when a runtime failure says a top-level return was rejected (repl/script syntax). */
export function isReturnStatementError(error: unknown): boolean {
  const text = error instanceof Error ? error.name + ': ' + error.message : String(error ?? '')
  return /return statement is not allowed/i.test(text)
}

/**
 * Captured-output text projection: 0.3.0-rc.1 `output` text blocks joined
 * without separators (host PtcOutput contract — fragments retain their own
 * line breaks), falling back to 0.2.x `logs` lines joined with newlines.
 */
export function collectPtcOutputText(result: DshPtcRunResult): string {
  if (Array.isArray(result.output)) {
    const text = result.output
      .filter((block) => block.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text as string)
      .join('')
    if (text) return text
  }
  if (result.logs && result.logs.length > 0) return result.logs.join('\n')
  return ''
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
    // 0.3.0-rc.1 repl/script runtimes reject top-level `return`: wrap it in
    // an async IIFE up front whenever the format is not 'function-body'
    // (undefined counts as a 0.3 runtime that may be repl-based).
    const preWrapped = runtime.programFormat !== 'function-body' && hasTopLevelReturn(input.code)
    const request = {
      program: preWrapped ? wrapPtcProgram(input.code) : input.code,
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
    const attemptRun = async (program: string): Promise<DshPtcRunResult> => {
      const spec = await runtime.resolve({ ...request, program })
      return runtime.run(spec)
    }
    const finalize = (result: DshPtcRunResult): { text: string; isError: boolean } => {
      const parts: string[] = []
      // Captured output rides before the error, mirroring host ptc.ts
      // ('code run failed (...): ... Captured output: ...').
      const outputText = collectPtcOutputText(result)
      if (outputText) parts.push(outputText)
      if (result.outputTruncated) parts.push('Output was truncated.')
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
    }
    let result: DshPtcRunResult
    try {
      result = await attemptRun(request.program)
    } catch (err) {
      // Parse-time rejection of a top-level return on a repl/script runtime:
      // retry once wrapped (nothing executed yet, so no subcall double-runs).
      if (!preWrapped && isReturnStatementError(err)) {
        result = await attemptRun(wrapPtcProgram(input.code))
      } else {
        throw err
      }
    }
    if (!preWrapped && result.error && isReturnStatementError(result.error.message)) {
      result = await attemptRun(wrapPtcProgram(input.code))
    }
    return finalize(result)
  } catch (err) {
    return {
      text: 'PTC_RUN_FAILED: ' + (err instanceof Error ? err.message : String(err)),
      isError: true,
    }
  }
}
