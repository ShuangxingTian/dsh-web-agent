/**
 * Tool-bridge RPC composition: wires schemas, the delegate manager, the
 * context collector and file IO into the tools.list / tools.call /
 * tools.abort gateway handlers. Depends on transport/ for the gateway
 * type and on compat/ for all host access (one-way: entry -> bridge ->
 * transport/compat -> protocol).
 */

import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type {
  ExposedToolSchema,
  SessionSummary,
  ToolAbortParams,
  ToolCallParams,
  ToolCallResult,
  ToolsListParams,
  ToolsListResult,
} from '@dsh-web-agent/protocol'
import type { LocalWsGateway } from '../transport/gateway.js'
import { agentStatus, sessionIdOf, toSessionSummary as compatToSessionSummary } from '../compat/agent.js'
import { flattenBlocks } from '../compat/events.js'
import { executeTools, titleOfAgent as compatTitleOfAgent } from '../compat/services.js'
import type {
  DshAgent,
  DshApprovalService,
  DshSandboxPolicyService,
  DshSessionTitleService,
  DshSkillsService,
  DshSubagentRunner,
  DshSystemPromptService,
  DshToolExecutionResult,
  DshToolsService,
} from '../compat/types.js'
import { createContextCollector } from './context-collector.js'
import { abortSessionAgent, createDelegateManager, executeMainAgentDelegation } from './delegate-manager.js'
import { DEFAULT_MAX_RESULT_CHARS, SpillWriter, executeAttachFile } from './file-io.js'
import {
  DEFAULT_READONLY_ALLOW_TOOLS,
  DSH_ATTACH_FILE_SCHEMA,
  DSH_ATTACH_FILE_TOOL_NAME,
  DSH_DELEGATE_CANCEL_SCHEMA,
  DSH_DELEGATE_CANCEL_TOOL_NAME,
  DSH_DELEGATE_SCHEMA,
  DSH_DELEGATE_STATUS_SCHEMA,
  DSH_DELEGATE_STATUS_TOOL_NAME,
  DSH_DELEGATE_TOOL_NAME,
  DSH_GET_SKILL_SCHEMA,
  DSH_GET_SKILL_TOOL_NAME,
  RUN_CODE_TOOL_NAME,
  dedupeByName,
  listRegisteredTools,
  makeToolFilter,
  toExposed,
} from './schemas.js'
export interface ToolBridgeOptions {
  readonly allowTools?: readonly string[]
  readonly denyTools?: readonly string[]
  readonly maxResultChars?: number
  readonly spillDir?: string
  /** Resolve the Agent that authorizes tool execution (for approval/sandbox) and receives dsh_delegate turns. */
  readonly getAgent?: () => DshAgent | undefined
  /** DSH-native subagents service: waits for main-agent children and runs isolated one-shot children. */
  readonly subagents?: DshSubagentRunner
  /** Late resolver for the subagents service (ctx.subagents ?? ctx.get('subagents')). */
  readonly getSubagents?: () => DshSubagentRunner | undefined
  /** Expose the synchronous `dsh_delegate` main-agent delegation tool to web AI sessions (default: true). */
  readonly enableMainAgentDelegate?: boolean
  /** Live DSH skill registry (`ctx.skills`), used for the catalog and `dsh_get_skill`. */
  readonly skills?: DshSkillsService
  /** Live sandbox policy service (`ctx.sandboxPolicy`). */
  readonly sandboxPolicy?: DshSandboxPolicyService
  /** Live approval service (`ctx.approval`). */
  readonly approval?: DshApprovalService
  /** Live system-prompt service (ctx.systemPrompt), used to detect the presentation mode. */
  readonly systemPrompt?: DshSystemPromptService
  /** All live root Agents (ctx.agents.roots()), surfaced as bindable sessions. */
  readonly listAgents?: () => readonly DshAgent[]
  /** Look up one live Agent by session id (ctx.agents.get). */
  readonly getAgentById?: (sessionId: string) => DshAgent | undefined
  /** Live session-title service (ctx.sessionTitle), used for session labels. */
  readonly sessionTitle?: DshSessionTitleService
  /** Called whenever a tools.list/tools.call resolves a tab's bound DSH session. */
  readonly onSessionBound?: (clientId: string, tabId: number, sessionId: string) => void
  /**
   * Provider names excluded from dsh_delegate isolated mode (default: ['web-ai'])
   * so an isolated delegation never recurses back into the browser provider.
   */
  readonly isolatedProviderExclude?: readonly string[]
}

export interface ActiveCall {
  readonly controller: AbortController
  readonly clientId: string
  readonly sessionId?: string
  cancelDelegate?: () => Promise<{ ok: boolean; message?: string }>
}

export function registerToolBridge(
  gateway: LocalWsGateway,
  tools: DshToolsService,
  options: ToolBridgeOptions = {},
): () => void {
  const allowPatterns = options.allowTools ?? DEFAULT_READONLY_ALLOW_TOOLS
  const denyPatterns = options.denyTools ?? []
  const { isAllowed, isDenied } = makeToolFilter(allowPatterns, denyPatterns)
  const enableDelegate = options.enableMainAgentDelegate !== false && Boolean(options.getAgent)
  const activeCalls = new Map<string, ActiveCall>()
  const collector = createContextCollector({
    tools,
    skills: options.skills,
    sandboxPolicy: options.sandboxPolicy,
    approval: options.approval,
    systemPrompt: options.systemPrompt,
  })
  const delegateManager = createDelegateManager({
    subagents: options.subagents,
    getSubagents: options.getSubagents,
    isolatedProviderExclude: options.isolatedProviderExclude,
  })
  const spill = new SpillWriter(
    options.maxResultChars ?? DEFAULT_MAX_RESULT_CHARS,
    options.spillDir ?? join(tmpdir(), 'dsh-web-agent-spill'),
  )

  /** All live root Agents that a webpage may explicitly bind to. */
  const listRootAgents = (): readonly DshAgent[] => {
    try {
      return options.listAgents?.() ?? []
    } catch {
      return []
    }
  }

  /** Resolve the Agent for a target session id, or the default active root when omitted. */
  const resolveAgent = (targetSessionId?: string): DshAgent | undefined => {
    if (targetSessionId) {
      try {
        const exact = options.getAgentById?.(targetSessionId)
        if (exact) return exact
      } catch {
        // fall through to the active root
      }
    }
    return options.getAgent?.()
  }

  const titleOf = (agent: DshAgent): string | undefined =>
    compatTitleOfAgent(options.sessionTitle, agent)

  /** Project one Agent into the wire SessionSummary shape. */
  const toSessionSummary = (agent: DshAgent): SessionSummary =>
    compatToSessionSummary(agent, titleOf(agent))

  /** Snapshot cache key: one entry per client+tab, so switching the bound session in a tab diffs correctly. */
  const snapshotKey = (clientId: string, tabId: number): string =>
    clientId + '|' + tabId

  const isDelegateEnabled = (): boolean => enableDelegate && isAllowed(DSH_DELEGATE_TOOL_NAME)
  // dsh_get_skill is bridge-provided like dsh_delegate: allowed whenever the
  // skill service is present, while an explicit deny still wins.
  const isGetSkillEnabled = (): boolean =>
    Boolean(options.skills) && !isDenied(DSH_GET_SKILL_TOOL_NAME)
  // dsh_attach_file is a self-contained bridge tool; only an explicit deny hides it.
  const isAttachEnabled = (): boolean => !isDenied(DSH_ATTACH_FILE_TOOL_NAME)
  const unregList = gateway.handle<ToolsListParams, ToolsListResult>(
    'tools.list',
    async (params, clientId) => {
      const agent = resolveAgent(params?.targetSessionId)
      const snapshot = await collector.collectSnapshot(agent)
      collector.setSnapshot(snapshotKey(clientId, params.tabId), snapshot)
      if (agent) options.onSessionBound?.(clientId, params.tabId, sessionIdOf(agent))

      // `run_code` is never exposed for direct top-level invocation: doing so on
      // an idle agent writes tool/ptc-dispatch-* outside an open turn and corrupts
      // the DSH session. Internal tools are reached via dsh_delegate instead.
      const nativeExposed = listRegisteredTools(tools, agent)
        .filter((tool) => tool.name !== RUN_CODE_TOOL_NAME && isAllowed(tool.name))
        .map(toExposed)

      const toolsOut: ExposedToolSchema[] = []
      const pushBuiltins = (): void => {
        if (isGetSkillEnabled()) toolsOut.push(DSH_GET_SKILL_SCHEMA)
        if (isAttachEnabled()) toolsOut.push(DSH_ATTACH_FILE_SCHEMA)
        if (isDelegateEnabled()) {
          toolsOut.push(DSH_DELEGATE_SCHEMA, DSH_DELEGATE_STATUS_SCHEMA, DSH_DELEGATE_CANCEL_SCHEMA)
        }
      }
      // PTC mode: expose ONLY the safe self-authored bridge tools that the webpage
      // can actually call directly (dsh_delegate / dsh_delegate_status /
      // dsh_delegate_cancel / dsh_get_skill / dsh_attach_file). Native DSH tools
      // and run_code stay internal and are reached via dsh_delegate.
      // Native mode: also expose the native tool schemas directly.
      if (snapshot.presentationMode !== 'ptc') {
        toolsOut.push(...nativeExposed)
      }
      pushBuiltins()

      const availableSessions = listRootAgents().map(toSessionSummary)
      return {
        tools: dedupeByName(toolsOut),
        runtimeContext: snapshot.runtimeContext,
        ...(snapshot.skills.length === 0 ? {} : { skills: snapshot.skills }),
        ...(snapshot.projectInstructions === undefined ? {} : { projectInstructions: snapshot.projectInstructions }),
        ...(agent === undefined ? {} : { sessionInfo: toSessionSummary(agent) }),
        ...(availableSessions.length === 0 ? {} : { availableSessions }),
      }
    },
  )

  const unregCall = gateway.handle<ToolCallParams, ToolCallResult>(
    'tools.call',
    async (params, clientId) => {
      const isDelegateCall = params.name === DSH_DELEGATE_TOOL_NAME && isDelegateEnabled()
      const isDelegateStatusCall = params.name === DSH_DELEGATE_STATUS_TOOL_NAME && isDelegateEnabled()
      const isDelegateCancelCall = params.name === DSH_DELEGATE_CANCEL_TOOL_NAME && isDelegateEnabled()
      const isGetSkillCall = params.name === DSH_GET_SKILL_TOOL_NAME && isGetSkillEnabled()
      const isAttachCall = params.name === DSH_ATTACH_FILE_TOOL_NAME && isAttachEnabled()
      // Hard reject top-level run_code regardless of any allowlist: executing it
      // through the bridge on an idle agent corrupts the DSH session log.
      if (params.name === RUN_CODE_TOOL_NAME) {
        return {
          callId: params.callId,
          content:
            'Tool "run_code" cannot be called directly from a web AI session. '
            + 'run_code runs inside DSH; delegate tasks to dsh_delegate (async: true for long jobs + dsh_delegate_status).',
          isError: true,
        }
      }
      if (!isDelegateCall && !isDelegateStatusCall && !isDelegateCancelCall && !isGetSkillCall && !isAttachCall && !isAllowed(params.name)) {
        return {
          callId: params.callId,
          content: 'Tool "' + params.name + '" is not permitted for web AI sessions.',
          isError: true,
        }
      }

      const agent = resolveAgent(params.targetSessionId)
      if (!agent) {
        return {
          callId: params.callId,
          content: 'NO_ACTIVE_AGENT: no active Agent is available to authorize this tool call.',
          isError: true,
        }
      }
      options.onSessionBound?.(clientId, params.tabId, sessionIdOf(agent))

      const controller = new AbortController()
      activeCalls.set(params.callId, { controller, clientId, sessionId: sessionIdOf(agent) })

      try {
        if (isAttachCall) {
          const attached = await executeAttachFile(agent, params.args, controller.signal)
          if (attached.attachments) {
            return {
              callId: params.callId,
              content: attached.text,
              isError: attached.isError,
              attachments: attached.attachments,
            }
          }
          return await spill.finalize(params.callId, attached.text, attached.isError)
        }

        if (isGetSkillCall) {
          const fetched = await collector.executeGetSkill(agent, params.args, controller.signal)
          const update = await collector.computeContextUpdate(snapshotKey(clientId, params.tabId), agent).catch(() => undefined)
          return await spill.finalize(params.callId, fetched.text, fetched.isError, update)
        }

        if (isDelegateStatusCall) {
          const jobId = typeof params.args?.job_id === 'string' ? params.args.job_id : ''
          const job = delegateManager.getJob(jobId)
          if (!job) {
            return { callId: params.callId, content: '未知 job_id: ' + jobId, isError: true }
          }
          const waitMs = typeof params.args?.wait_ms === 'number'
            ? Math.max(0, Math.min(params.args.wait_ms, 60000))
            : 0
          await delegateManager.waitForJob(job, waitMs)
          const status = delegateManager.statusResult(job)
          const update = await collector.computeContextUpdate(snapshotKey(clientId, params.tabId), agent).catch(() => undefined)
          return await spill.finalize(params.callId, status.text, status.isError, update)
        }

        if (isDelegateCancelCall) {
          const jobId = typeof params.args?.job_id === 'string' ? params.args.job_id : ''
          const job = delegateManager.getJob(jobId)
          if (!job) {
            return { callId: params.callId, content: '未知 job_id: ' + jobId, isError: true }
          }
          if (job.status === 'running') {
            const cancelled = await delegateManager.cancelJob(job)
            if (!cancelled.ok) {
              return await spill.finalize(
                params.callId,
                'CANCEL_FAILED: ' + (cancelled.message ?? 'unable to cancel the underlying DSH session'),
                true,
              )
            }
            await delegateManager.waitForJob(job, 6000)
            if (job.status === 'running') {
              return await spill.finalize(
                params.callId,
                'CANCEL_TIMEOUT: abort was requested but the delegate job is still running',
                true,
              )
            }
          }
          const elapsed = (job.finishedAt ?? Date.now()) - job.startedAt
          return await spill.finalize(
            params.callId,
            JSON.stringify({ jobId: job.id, status: job.status, elapsedMs: elapsed }),
            false,
          )
        }

        if (isDelegateCall) {
          const delegateMode = params.args?.mode === 'isolated' ? 'isolated' : 'session'
          const onBusy = params.args?.on_busy === 'steer' || params.args?.on_busy === 'queue' ? params.args.on_busy : 'reject'
          if (delegateMode === 'isolated' && onBusy !== 'reject') {
            return await spill.finalize(
              params.callId,
              'ON_BUSY_UNSUPPORTED: on_busy "' + onBusy + '" is only supported in session mode; isolated runs cannot steer or queue onto a running turn.',
              true,
            )
          }
          // Never silently queue a second session-mode delegation on a busy session.
          // on_busy steer/queue are explicit opt-ins handled by the delegate
          // execution path (immediate structured steered/queued results).
          if (delegateMode === 'session' && onBusy === 'reject' && (agentStatus(agent) === 'running' || delegateManager.hasRunningSessionJob(sessionIdOf(agent)))) {
            return await spill.finalize(
              params.callId,
              'SESSION_BUSY: 当前会话正在运行其他任务，无法再执行 session 模式委派。请等待其完成、先取消，或改用 mode="isolated"。',
              true,
            )
          }
          if (params.args?.async === true) {
            const job = delegateManager.startJob(agent, delegateMode, params.args)
            return await spill.finalize(
              params.callId,
              JSON.stringify({ jobId: job.id, status: 'running', startedAt: job.startedAt }),
              false,
            )
          }
          if (delegateMode === 'session') {
            const entry = activeCalls.get(params.callId)
            if (entry) entry.cancelDelegate = () => abortSessionAgent(agent)
          }
          const delegated = await executeMainAgentDelegation(
            agent,
            options.subagents ?? options.getSubagents?.(),
            params.args,
            controller.signal,
            { isolatedProviderExclude: options.isolatedProviderExclude },
          )
          const update = await collector.computeContextUpdate(snapshotKey(clientId, params.tabId), agent).catch(() => undefined)
          return await spill.finalize(params.callId, delegated.text, delegated.isError, update)
        }

        const batch = await executeTools(tools, {
          calls: [
            {
              type: 'tool-call',
              id: params.callId,
              name: params.name,
              arguments: JSON.stringify(params.args ?? {}),
            },
          ],
          agent,
          signal: controller.signal,
        })

        const entry = batch.results[0]
        if (!entry) {
          return {
            callId: params.callId,
            content: 'Tool execution returned no result.',
            isError: true,
          }
        }

        const inner: DshToolExecutionResult = entry.result ?? {
          content: entry.content ?? [],
          isError: entry.isError,
        }
        const rawText = flattenBlocks(inner.content)
        const isError = Boolean(inner.isError)
        const update = await collector.computeContextUpdate(snapshotKey(clientId, params.tabId), agent).catch(() => undefined)
        return await spill.finalize(params.callId, rawText, isError, update)
      } catch (err) {
        return {
          callId: params.callId,
          content: err instanceof Error ? err.message : String(err),
          isError: true,
        }
      } finally {
        activeCalls.delete(params.callId)
      }
    },
  )

  const unregAbort = gateway.handle<ToolAbortParams, { aborted: boolean; error?: string }>(
    'tools.abort',
    async ({ callId }) => {
      const entry = activeCalls.get(callId)
      if (!entry) return { aborted: false }
      if (entry.cancelDelegate) {
        const result = await entry.cancelDelegate()
        if (!result.ok) return { aborted: false, error: result.message }
      }
      entry.controller.abort(new Error('Aborted by browser extension'))
      return { aborted: true }
    },
  )

  // Abort any in-flight tool calls owned by a client that just disconnected.
  const unregDisconnect = gateway.onDisconnect((clientId) => {
    for (const [callId, entry] of activeCalls) {
      if (entry.clientId !== clientId) continue
      // Really abort the delegated host turn too (bounded, non-blocking):
      // controller.abort alone only unblocks our wait, the host would keep
      // running the turn to completion in the background (ghost run).
      void entry.cancelDelegate?.().catch(() => undefined)
      entry.controller.abort(new Error('Client disconnected'))
      activeCalls.delete(callId)
    }
    collector.clearClient(clientId)
  })

  return () => {
    unregList()
    unregCall()
    unregAbort()
    unregDisconnect()
    for (const entry of activeCalls.values()) {
      void entry.cancelDelegate?.().catch(() => undefined)
      entry.controller.abort(new Error('Tool bridge disposed'))
    }
    activeCalls.clear()
    collector.clearAll()
    delegateManager.dispose()
    spill.cleanup()
  }
}

/** Backward-compatible alias for the long-standing attachToolBridge name. */
export const attachToolBridge = registerToolBridge
