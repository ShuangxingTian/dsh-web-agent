/** DSH native subagents facade: dual-API isolated-run probing (startActivation + start). */

import type {
  DshAgent,
  DshSubagentActivationSpec,
  DshSubagentRunner,
  DshSubagentProvider,
  DshSubagentRunnerProvider,
  DshSubagentRunnerRun,
} from './types.js'
import { delegationDepthOf } from './agent.js'
import { resolveService } from './services.js'

export interface SubagentsFacade {
  readonly service: DshSubagentRunner | undefined
  hasStart(): boolean
  hasStartActivation(): boolean
  providerNames(exclude?: readonly string[]): string[]
  resolveProvider(exclude?: readonly string[]): string | undefined
}

export function getSubagents(ctx: unknown): SubagentsFacade {
  const service = resolveService<DshSubagentRunner>(ctx, 'subagents')
  const facade: SubagentsFacade = {
    service,
    hasStart: () => typeof service?.start === 'function',
    hasStartActivation: () => typeof service?.startActivation === 'function',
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

export function subagentsFacadeFromService(service: DshSubagentRunner | undefined): SubagentsFacade {
  const facade: SubagentsFacade = {
    service,
    hasStart: () => typeof service?.start === 'function',
    hasStartActivation: () => typeof service?.startActivation === 'function',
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

export interface IsolatedStartOptions {
  readonly agent: DshAgent
  readonly promptText: string
  readonly signal: AbortSignal
  readonly exclude?: readonly string[]
  readonly label?: string
  /** Absolute depth cap; defaults to parentDepth + 1 (one delegation level). */
  readonly maxDepth?: number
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
      return { ok: true, run }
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

export async function waitForTreeWork(
  facade: SubagentsFacade,
  agent: DshAgent,
): Promise<boolean> {
  try {
    if (typeof facade.service?.waitForTreeWork === 'function') {
      return Boolean(await facade.service.waitForTreeWork(agent))
    }
  } catch {
    // ignore
  }
  return false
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
