/**
 * Runtime-context snapshots (cwd/sandbox/approval/presentation + skills +
 * AGENTS.md/CLAUDE.md project instructions), contextUpdate diffing, and
 * dsh_get_skill reads.
 */

import { readFile, readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import type {
  ProjectInstructions,
  RuntimeContextInfo,
  SkillCatalogEntry,
} from '@dsh-web-agent/protocol'
import { agentStatus, sessionCwd, sessionIdOf, sessionTurnBoundary } from '../compat/agent.js'
import {
  detectAgentPreset,
  detectPresentationMode as compatDetectPresentationMode,
  getSkillDefinition,
  listSkills,
  resolveApprovalPolicy,
  resolveSandboxMode,
} from '../compat/services.js'
import type {
  AgentRegistryLike,
  DshAgent,
  DshAgentPresetsService,
  DshApprovalService,
  DshSandboxPolicyService,
  DshSkillDefinition,
  DshSkillLookupOptions,
  DshSkillResourceBase,
  DshSkillsService,
  DshSystemPromptService,
  DshToolsService,
} from '../compat/types.js'

function serializeResourceBase(base: DshSkillResourceBase | undefined): string | undefined {
  if (base === undefined) return undefined
  if (base.kind === 'directory') return base.path ? 'directory: ' + base.path : 'directory'
  if (base.kind === 'url') return base.url ? 'url: ' + base.url : 'url'
  if (base.kind === 'opaque') return base.description ? 'opaque: ' + base.description : 'opaque'
  return String((base as { kind?: unknown }).kind ?? 'unknown')
}

export interface ContextSnapshot {
  readonly runtimeContext: RuntimeContextInfo
  readonly skills: readonly SkillCatalogEntry[]
  readonly presentationMode: 'native' | 'ptc' | 'both'
  readonly projectInstructions?: ProjectInstructions
  readonly fingerprint: string
}

async function listSkillDirectory(root: string): Promise<string> {
  const lines: string[] = []
  const walk = async (rel: string, depth: number): Promise<void> => {
    if (lines.length > 80) return
    let entries
    try {
      entries = await readdir(rel ? join(root, rel) : root, { withFileTypes: true })
    } catch {
      return
    }
    const sorted = entries.slice().sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    for (const entry of sorted) {
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue
      const path = rel ? rel + '/' + entry.name : entry.name
      lines.push(depth === 0 ? path : '  ' + path)
      if (entry.isDirectory() && depth < 1) await walk(path, depth + 1)
      if (lines.length > 80) return
    }
  }
  await walk('', 0)
  return lines.join('\n')
}

const PROJECT_INSTRUCTION_FILES = ['AGENTS.md', 'CLAUDE.md'] as const
const PROJECT_INSTRUCTIONS_MAX_CHARS = 3000

async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile()
  } catch {
    return false
  }
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory()
  } catch {
    return false
  }
}

/**
 * Collect AGENTS.md / CLAUDE.md from the session cwd upward to the project root
 * (nearest ancestor containing .git), ancestors first, capped in length.
 */
async function collectProjectInstructions(
  cwd: string | undefined,
): Promise<ProjectInstructions | undefined> {
  if (!cwd) return undefined
  const dirs: string[] = []
  let current = cwd
  for (let depth = 0; depth < 64; depth += 1) {
    dirs.push(current)
    const parent = join(current, '..')
    if (parent === current) break
    if (await isDirectory(join(current, '.git'))) break
    current = parent
  }
  const ordered = dirs.slice().reverse()
  const sources: string[] = []
  const chunks: string[] = []
  for (const dir of ordered) {
    for (const fileName of PROJECT_INSTRUCTION_FILES) {
      const path = join(dir, fileName)
      if (!(await isFile(path))) continue
      let text = ''
      try {
        text = await readFile(path, 'utf8')
      } catch {
        continue
      }
      const trimmed = text.trim()
      if (!trimmed) continue
      sources.push(path)
      chunks.push('<!-- ' + path + ' -->\n' + trimmed)
    }
  }
  if (chunks.length === 0) return undefined
  const joined = chunks.join('\n\n')
  if (joined.length <= PROJECT_INSTRUCTIONS_MAX_CHARS) {
    return { sources, content: joined }
  }
  return {
    sources,
    content:
      joined.slice(0, PROJECT_INSTRUCTIONS_MAX_CHARS)
      + '\n\n[已截断，完整内容请通过 dsh_delegate 让 DSH 读取上述来源文件]',
    truncated: true,
  }
}

export interface ContextCollectorOptions {
  readonly tools: DshToolsService
  readonly skills?: DshSkillsService
  readonly sandboxPolicy?: DshSandboxPolicyService
  readonly approval?: DshApprovalService
  readonly systemPrompt?: DshSystemPromptService
  /** Host context for preset / turn-boundary / presentation detection (ctx.agentPresets, ctx.agents, ...). */
  readonly hostContext?: unknown
  /** Explicit agent-preset service override when no host context is supplied. */
  readonly agentPresets?: DshAgentPresetsService
  /** Explicit agents registry override (turn-boundary projection source). */
  readonly agents?: AgentRegistryLike
}

export function createContextCollector(options: ContextCollectorOptions) {
  const tools = options.tools
  const snapshots = new Map<string, ContextSnapshot>()
  // Compat detection context: the live host ctx when supplied; otherwise a
  // synthesized plain record from the explicit service options (same
  // direct-property | ctx.get resolution semantics).
  const compatCtx: unknown = options.hostContext ?? {
    ...(options.systemPrompt === undefined ? {} : { systemPrompt: options.systemPrompt }),
    tools,
    ...(options.agentPresets === undefined ? {} : { agentPresets: options.agentPresets }),
    ...(options.agents === undefined ? {} : { agents: options.agents }),
  }
  const detectPresentationMode = async (
    agent: DshAgent | undefined,
  ): Promise<'native' | 'ptc' | 'both'> => {
    return await compatDetectPresentationMode(compatCtx, agent)
  }

  const collectSnapshot = async (agent: DshAgent | undefined): Promise<ContextSnapshot> => {
    const cwd = agent ? sessionCwd(agent) : undefined
    const sandboxMode = resolveSandboxMode(options.sandboxPolicy, agent?.session)
    const approvalPolicy: string | undefined = resolveApprovalPolicy(options.approval, agent?.session)
    const presentationMode = await detectPresentationMode(agent)
    let skills: SkillCatalogEntry[] = []
    try {
      const listed = await listSkills(options.skills, { cwd, scope: agent })
      skills = (listed ?? []).map((skill) => {
        const resourceBase = serializeResourceBase(skill.resourceBase)
        return {
          name: skill.name,
          description: skill.description,
          ...(skill.whenToUse === undefined ? {} : { whenToUse: skill.whenToUse }),
          ...(resourceBase === undefined ? {} : { resourceBase }),
        }
      })
      skills.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    } catch {
      skills = []
    }
    let projectInstructions: ProjectInstructions | undefined
    try {
      projectInstructions = await collectProjectInstructions(cwd)
    } catch {
      projectInstructions = undefined
    }
    const sessionId = agent ? sessionIdOf(agent) : undefined
    const agentPreset = agent ? detectAgentPreset(compatCtx, agent) : undefined
    const liveStatus = agent ? agentStatus(agent) : undefined
    const boundary = agent ? sessionTurnBoundary(compatCtx, agent) : {}
    const runtimeContext: RuntimeContextInfo = {
      ...(sessionId === undefined ? {} : { sessionId }),
      ...(cwd === undefined ? {} : { cwd }),
      ...(sandboxMode === undefined ? {} : { sandboxMode }),
      ...(approvalPolicy === undefined ? {} : { approvalPolicy }),
      presentationMode,
      ...(agentPreset === undefined ? {} : { agentPreset }),
      ...(liveStatus === undefined ? {} : { sessionStatus: liveStatus }),
      ...(boundary.lastTurn === undefined ? {} : { sessionLastTurn: boundary.lastTurn }),
    }
    const fingerprint = JSON.stringify({
      runtimeContext,
      skills: skills.map((skill) => [skill.name, skill.description]),
      projectInstructions:
        projectInstructions === undefined
          ? null
          : { sources: projectInstructions.sources, content: projectInstructions.content },
    })
    return {
      runtimeContext,
      skills,
      presentationMode,
      ...(projectInstructions === undefined ? {} : { projectInstructions }),
      fingerprint,
    }
  }

  const describeContextDiff = (
    prev: ContextSnapshot,
    next: ContextSnapshot,
  ): string | undefined => {
    const lines: string[] = []
    const p = prev.runtimeContext
    const n = next.runtimeContext
    if (p.sessionId !== n.sessionId) lines.push('sessionId: ' + String(p.sessionId ?? '(none)') + ' -> ' + String(n.sessionId ?? '(none)'))
    if (p.cwd !== n.cwd) lines.push('cwd: ' + String(p.cwd ?? '(none)') + ' -> ' + String(n.cwd ?? '(none)'))
    if (p.sandboxMode !== n.sandboxMode) lines.push('sandboxMode: ' + String(p.sandboxMode ?? '-') + ' -> ' + String(n.sandboxMode ?? '-'))
    if (p.approvalPolicy !== n.approvalPolicy) lines.push('approvalPolicy: ' + String(p.approvalPolicy ?? '-') + ' -> ' + String(n.approvalPolicy ?? '-'))
    if (p.presentationMode !== n.presentationMode) lines.push('presentationMode: ' + String(p.presentationMode ?? '-') + ' -> ' + String(n.presentationMode ?? '-'))
    if (p.agentPreset !== n.agentPreset) lines.push('agentPreset: ' + String(p.agentPreset ?? '-') + ' -> ' + String(n.agentPreset ?? '-'))
    if (p.sessionStatus !== n.sessionStatus) lines.push('sessionStatus: ' + String(p.sessionStatus ?? '-') + ' -> ' + String(n.sessionStatus ?? '-'))
    const prevNames = new Set(prev.skills.map((skill) => skill.name))
    const nextNames = new Set(next.skills.map((skill) => skill.name))
    const added = [...nextNames].filter((name) => !prevNames.has(name))
    const removed = [...prevNames].filter((name) => !nextNames.has(name))
    if (added.length > 0) lines.push('skills added: ' + added.join(', '))
    if (removed.length > 0) lines.push('skills removed: ' + removed.join(', '))
    const prevPi = prev.projectInstructions === undefined ? '' : JSON.stringify(prev.projectInstructions)
    const nextPi = next.projectInstructions === undefined ? '' : JSON.stringify(next.projectInstructions)
    if (prevPi !== nextPi) {
      lines.push('projectInstructions 已更新：' + (next.projectInstructions ? next.projectInstructions.sources.join(', ') : '(无)'))
    }
    if (lines.length === 0) return undefined
    return 'DSH 上下文已更新：' + lines.join('；')
  }

  const computeContextUpdate = async (
    key: string,
    agent: DshAgent | undefined,
  ): Promise<string | undefined> => {
    const current = await collectSnapshot(agent)
    const previous = snapshots.get(key)
    if (previous === undefined) {
      snapshots.set(key, current)
      return undefined
    }
    const diff = describeContextDiff(previous, current)
    snapshots.set(key, current)
    return diff
  }

  const executeGetSkill = async (
    agent: DshAgent,
    args: Record<string, unknown> | undefined,
    signal: AbortSignal,
  ): Promise<{ text: string; isError: boolean }> => {
    const rawName = typeof args?.name === 'string' ? args.name.trim() : ''
    if (!rawName) {
      return { text: 'dsh_get_skill requires a non-empty string "name" argument.', isError: true }
    }
    if (!options.skills) {
      return { text: 'SKILL_SERVICE_UNAVAILABLE: no DSH skills service is mounted.', isError: true }
    }
    const lookup: DshSkillLookupOptions = {
      cwd: sessionCwd(agent),
      signal,
      scope: agent,
    }
    let definition: DshSkillDefinition | undefined
    try {
      definition = await getSkillDefinition(options.skills, rawName, lookup)
    } catch (err) {
      return { text: '读取 skill 失败：' + (err instanceof Error ? err.message : String(err)), isError: true }
    }
    if (!definition) {
      const listed = await listSkills(options.skills, lookup)
      const available = listed.map((skill) => skill.name).join(', ')
      return {
        text: '未知 skill "' + rawName + '"。可用 skills：' + (available || '(无)'),
        isError: true,
      }
    }
    const parts: string[] = []
    parts.push('# Skill: ' + definition.name)
    parts.push('')
    if (definition.provider) parts.push('provider: ' + definition.provider)
    if (definition.path) parts.push('path: ' + definition.path)
    parts.push('resourceBase: ' + (serializeResourceBase(definition.resourceBase) ?? '-'))
    if (definition.whenToUse) parts.push('whenToUse: ' + definition.whenToUse)
    parts.push('')
    parts.push(definition.content)
    if (definition.resourceBase?.kind === 'directory' && definition.resourceBase.path) {
      try {
        const listing = await listSkillDirectory(definition.resourceBase.path)
        if (listing) {
          parts.push('')
          parts.push('## References / 示例文件（可通过 dsh_delegate 让 DSH 读取）')
          parts.push(listing)
        }
      } catch {
        // listing is best-effort
      }
    }
    return { text: parts.join('\n'), isError: false }
  }

  return {
    collectSnapshot,
    computeContextUpdate,
    describeContextDiff,
    executeGetSkill,
    setSnapshot(key: string, snapshot: ContextSnapshot): void {
      snapshots.set(key, snapshot)
    },
    clearClient(clientId: string): void {
      for (const key of [...snapshots.keys()]) {
        if (key === clientId || key.startsWith(clientId + '|')) snapshots.delete(key)
      }
    },
    clearAll(): void {
      snapshots.clear()
    },
  }
}
