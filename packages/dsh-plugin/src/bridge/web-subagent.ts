/**
 * Direction B (DSH -> webpage AI): the web-ai subagent provider plus the
 * gateway-backed WebTurnRunner that leases a tab and drives one webpage
 * turn over the gateway. Depends one-way on transport/ (gateway, tab pool)
 * and compat/ host types; the plugin entry (index.ts) wires registration.
 * Direction A (bridge/index.ts) is untouched by this module.
 */

import { randomUUID } from 'node:crypto'
import type {
  SiteId,
  WebAbortTurnParams,
  WebRunTurnParams,
  WebRunTurnResult,
} from '@dsh-web-agent/protocol'
import type { LocalWsGateway } from '../transport/gateway.js'
import type { TabPool } from '../transport/tab-pool.js'
import { delegationDepthOf } from '../compat/agent.js'
import type {
  DshContentBlock,
  DshSubagentProvider,
  DshSubagentResult,
} from '../compat/types.js'

/** Runs one webpage turn (used by the provider; gateway-backed in prod). */
export interface WebTurnRunner {
  runWebTurn(
    params: Omit<WebRunTurnParams, 'tabId'>,
    signal: AbortSignal,
  ): Promise<WebRunTurnResult>
}

export interface WebSubagentOptions {
  readonly providerName?: string
  readonly defaultSite?: SiteId
  readonly newChatPerRun?: boolean
}

function promptBlocksToText(blocks: readonly DshContentBlock[]): string {
  return blocks
    .map((block) => {
      if (typeof block.text === 'string') return block.text
      return JSON.stringify(block)
    })
    .join('\n')
    .trim()
}

function mapStopReason(
  reason: WebRunTurnResult['stopReason'],
): DshSubagentResult['stopReason'] {
  if (reason === 'completed') return 'completed'
  if (reason === 'aborted') return 'aborted'
  return 'error'
}

export function createWebAiSubagentProvider(
  runner: WebTurnRunner,
  options: WebSubagentOptions = {},
): DshSubagentProvider {
  const defaultSite: SiteId = options.defaultSite ?? 'gemini'

  return {
    name: options.providerName ?? 'web-ai',
    capabilities: {
      agentOptions: false,
      agentPreset: true,
      outputSchema: false,
      depthLimit: true,
    },
    inheritsParentContext: false,

    async start(request) {
      if (request.signal.aborted) {
        throw new Error('Web AI subagent start aborted before publication')
      }

      // Enforce the absolute depth cap the way the host does for local
      // children: computed child depth (parent depth + 1) must not exceed
      // maxDepth. The host manager does not apply this on the external path,
      // so the provider must. Without it, a DSH -> web page -> DSH loop can
      // recurse until every tab lease is taken and the bridge deadlocks.
      const parentDepth = request.parent ? delegationDepthOf(request.parent) : 0
      if (request.maxDepth !== undefined && parentDepth + 1 > request.maxDepth) {
        throw new Error(
          'NO_DEPTH_BUDGET: delegation maxDepth exhausted; refusing to start web-ai subagent',
        )
      }

      const runId = `web-ai-${randomUUID()}`
      const siteId: SiteId = request.agentPreset || defaultSite
      const prompt = promptBlocksToText(request.prompt)
      const runController = new AbortController()

      const forwardAbort = () => {
        if (!runController.signal.aborted) {
          runController.abort(request.signal.reason ?? new Error('Parent signal aborted'))
        }
      }
      request.signal.addEventListener('abort', forwardAbort, { once: true })

      const resultPromise: Promise<DshSubagentResult> = runner
        .runWebTurn(
          {
            runId,
            siteId,
            prompt,
            newChat: options.newChatPerRun ?? false,
          },
          runController.signal,
        )
        .then(
          (res): DshSubagentResult => ({
            output: res.text ? [{ type: 'text', text: res.text }] : [],
            stopReason: mapStopReason(res.stopReason),
            diagnostic: res.diagnostic,
          }),
          (err): DshSubagentResult => ({
            output: [],
            stopReason: runController.signal.aborted ? 'aborted' : 'error',
            diagnostic: err instanceof Error ? err.message : String(err),
          }),
        )
        .finally(() => {
          request.signal.removeEventListener('abort', forwardAbort)
        })

      let disposed = false
      return {
        id: runId,
        result: resultPromise,
        async dispose() {
          if (disposed) return
          disposed = true
          if (!runController.signal.aborted) {
            runController.abort(new Error('Subagent run disposed'))
          }
          await resultPromise.catch(() => undefined)
        },
      }
    },
  }
}

export interface GatewayWebTurnRunnerOptions {
  readonly gateway: LocalWsGateway
  readonly tabs: TabPool
  readonly defaultTimeoutMs?: number
}

/**
 * WebTurnRunner over the live gateway: leases an idle tab for the site,
 * forwards abort as web.abort_turn, and always releases the lease.
 */
export function createGatewayWebTurnRunner(options: GatewayWebTurnRunnerOptions): WebTurnRunner {
  const { gateway, tabs } = options
  return {
    async runWebTurn(params, signal) {
      const lease = await tabs.acquire(params.siteId, signal)
      const timeoutMs = params.timeoutMs ?? options.defaultTimeoutMs ?? 180_000
      let abortSettled: Promise<void> | null = null
      const onAbort = () => {
        const abortPayload: WebAbortTurnParams = {
          runId: params.runId,
          tabId: lease.tab.tabId,
        }
        abortSettled = gateway
          .request('web.abort_turn', abortPayload, { clientId: lease.clientId, timeoutMs: 5_000 })
          .then(
            () => undefined,
            () => undefined,
          )
      }
      signal.addEventListener('abort', onAbort, { once: true })

      try {
        return await gateway.request<WebRunTurnParams, WebRunTurnResult>(
          'web.run_turn',
          { ...params, tabId: lease.tab.tabId, timeoutMs },
          { clientId: lease.clientId, timeoutMs: timeoutMs + 10_000, signal },
        )
      } finally {
        signal.removeEventListener('abort', onAbort)
        // Abort convergence: the run_turn request rejects locally as soon as
        // the signal fires, but the page may still be stopping. Wait for the
        // abort_turn RPC to settle (bounded by its 5s timeout) before
        // releasing the lease, so no new turn reuses a still-stopping tab.
        if (abortSettled) await abortSettled
        lease.release()
      }
    },
  }
}
