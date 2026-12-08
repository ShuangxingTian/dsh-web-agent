import { randomUUID } from 'node:crypto'
import type { SiteId, WebRunTurnParams, WebRunTurnResult } from '@dsh-web-agent/protocol'
import type { DshContentBlock } from './tool-bridge.js'

export interface DshSubagentStartRequest {
  readonly cwd: string
  readonly agentPreset?: string
  readonly label?: string
  readonly prompt: readonly DshContentBlock[]
  readonly signal: AbortSignal
  readonly maxDepth?: number
}

export interface DshSubagentResult {
  readonly output: readonly DshContentBlock[]
  readonly diagnostic?: string
  readonly stopReason: 'completed' | 'aborted' | 'error' | 'max-tokens' | 'refusal'
}

export interface DshSubagentRun {
  readonly id: string
  readonly result: Promise<DshSubagentResult>
  dispose(): Promise<void>
}

export interface DshSubagentProvider {
  readonly name: string
  readonly capabilities: {
    readonly agentOptions: boolean
    readonly agentPreset: boolean
    readonly outputSchema: boolean
    readonly depthLimit: boolean
  }
  readonly inheritsParentContext: boolean
  start(request: DshSubagentStartRequest): Promise<DshSubagentRun>
}

export interface DshSubagentsService {
  registerProvider(provider: DshSubagentProvider): () => void
}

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
  readonly allowToolLoop?: boolean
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

    async start(request: DshSubagentStartRequest): Promise<DshSubagentRun> {
      if (request.signal.aborted) {
        throw new Error('Web AI subagent start aborted before publication')
      }

      // Reject exhausted delegation budgets up front. Without this, a
      // DSH → web page → DSH loop can recurse until every tab lease is taken
      // and the whole bridge deadlocks.
      if (request.maxDepth !== undefined && request.maxDepth <= 0) {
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
            allowToolLoop: options.allowToolLoop ?? true,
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
