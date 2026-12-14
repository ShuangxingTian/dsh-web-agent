/**
 * Built-in bridge tool schemas, name constants and allow/deny filtering.
 * The cordis.patch.yml allowlist is the deployment source of truth; the
 * read-only default below only applies when no allowTools are configured.
 */

import type { ExposedToolSchema } from '@dsh-web-agent/protocol'
import { listToolDefinitions } from '../compat/services.js'
import type { DshAgent, DshToolDefinition, DshToolsService } from '../compat/types.js'

export const DSH_DELEGATE_TOOL_NAME = 'dsh_delegate'
export const DSH_DELEGATE_STATUS_TOOL_NAME = 'dsh_delegate_status'
export const DSH_DELEGATE_CANCEL_TOOL_NAME = 'dsh_delegate_cancel'
export const DSH_GET_SKILL_TOOL_NAME = 'dsh_get_skill'
export const DSH_ATTACH_FILE_TOOL_NAME = 'dsh_attach_file'
export const DSH_PTC_TOOL_NAME = 'dsh_ptc'
export const RUN_CODE_TOOL_NAME = 'run_code'

export const DSH_DELEGATE_SCHEMA: ExposedToolSchema = {
  name: DSH_DELEGATE_TOOL_NAME,
  description:
    'Delegate a task to DSH. mode="session" (default, preferred for continuous development) continues the bound session via followup and reuses its repository context, prior decisions and tool state across rounds; session is the default for single-track main tasks, including the initial repo review. mode="isolated" derives a clean one-shot child Agent from the bound session cwd/permissions/skills and returns its final text (a continuable child may be retained for resume_job_id follow-ups instead of being released immediately); use isolated only for parallel, independent or anti-pollution side tasks, not as the default.',
  parameters: {
    type: 'object',
    properties: {
      task: {
        type: 'string',
        description: 'Clear task description and expected deliverable for the DSH main model.',
      },
      context: {
        type: 'string',
        description:
          'Optional extra context, file paths, or constraints. For session mode, add a 2-5 line delta brief of decisions made after the previous dsh_delegate result.',
      },
      mode: {
        type: 'string',
        enum: ['session', 'isolated'],
        description:
          'session (default, preferred): continue the bound session with its repository context across rounds (continuous development); session is the default for single-track main tasks, including the initial repo review, and whenever prior decisions or tool state matter. isolated: clean one-shot child Agent with zero pollution to the main session; only for parallel / independent / anti-pollution side tasks.',
      },
      resume_job_id: {
        type: 'string',
        description:
          'Optional, mode="isolated" only: resume a previous isolated child by the resume_job_id returned when that run finished or failed (retained up to 15 minutes, at most 10 handles). The new task is steered into the same child instead of starting a fresh one; an expired or unknown id returns RESUME_UNAVAILABLE.',
      },
      async: {
        type: 'boolean',
        description:
          'Set true to run the delegation in the background and return a jobId immediately (for long compile/simulation/synthesis tasks). Poll with dsh_delegate_status. Works for both modes and supports concurrent isolated jobs.',
      },
      on_busy: {
        type: 'string',
        enum: ['reject', 'queue', 'steer'],
        description:
          'Only for mode="session" when the bound session is busy (default "reject" returns SESSION_BUSY). "steer" injects into the current running turn (next-step) and returns immediately; "queue" appends to the next turn (next-turn) and returns immediately.',
      },
    },
    required: ['task'],
  },
}

export const DSH_DELEGATE_STATUS_SCHEMA: ExposedToolSchema = {
  name: DSH_DELEGATE_STATUS_TOOL_NAME,
  description:
    'Poll an async dsh_delegate job by job_id; optional wait_ms (max 300000) blocks until it finishes. Returns status, elapsedMs, and the full result once completed. Omit job_id to inspect the bound DSH main session live status (idle/running, agentPreset, lastTurn) instead; wait_ms then blocks until the session goes idle.',
  parameters: {
    type: 'object',
    properties: {
      job_id: {
        type: 'string',
        description: 'Optional. The jobId returned by dsh_delegate({ async: true }). Omit to query the bound session live status.',
      },
      wait_ms: { type: 'number', description: 'Optional max wait in milliseconds (capped at 300000).' },
    },
  },
}

export const DSH_PTC_SCHEMA: ExposedToolSchema = {
  name: DSH_PTC_TOOL_NAME,
  description:
    'Run a program inside DSH (PTC mode): the code uses top-level await/return — an async function body on function-body runtimes, auto-wrapped in an async IIFE on repl/script runtimes — emitting output via console.log(...) or a returned/trailing JSON value. Native DSH tools are callable as async functions under the tools.* namespace (signatures in toolsList.ptcCallableTools). dsh_* bridge tools and run_code are not callable from the program.',
  parameters: {
    type: 'object',
    properties: {
      code: {
        type: 'string',
        description: 'Program source using await tools.<name>(args) for native tools; top-level return, console.log(...) and a trailing expression all work (top-level return is auto-wrapped on repl/script runtimes).',
      },
      description: {
        type: 'string',
        description: 'Optional short human-readable summary of what the program does.',
      },
      timeout_ms: {
        type: 'number',
        description: 'Optional execution budget in milliseconds (default 60000, capped by the PTC runtime max and 300000).',
      },
    },
    required: ['code'],
  },
}

export const DSH_DELEGATE_CANCEL_SCHEMA: ExposedToolSchema = {
  name: 'dsh_delegate_cancel',
  description:
    'Cancel a running async dsh_delegate job by job_id; aborts or disposes the underlying run.',
  parameters: {
    type: 'object',
    properties: {
      job_id: { type: 'string', description: 'The jobId to cancel.' },
    },
    required: ['job_id'],
  },
}

export const DSH_GET_SKILL_SCHEMA: ExposedToolSchema = {
  name: DSH_GET_SKILL_TOOL_NAME,
  description:
    'Load a DSH skill by name: returns its SKILL.md body, path, resource base, and references. Use dsh_delegate to have DSH read or act on them.',
  parameters: {
    type: 'object',
    properties: {
      name: {
        type: 'string',
        description: 'Exact kebab-case skill name from the DSH skills catalog.',
      },
    },
    required: ['name'],
  },
}

export const DSH_ATTACH_FILE_SCHEMA: ExposedToolSchema = {
  name: DSH_ATTACH_FILE_TOOL_NAME,
  description:
    'Read a local image or document (<=10MB) and attach it to the current web AI conversation. Returns only metadata; the bytes travel out-of-band.',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Absolute or workspace-relative path to the file.' },
      caption: { type: 'string', description: 'Optional short caption shown with the file.' },
    },
    required: ['path'],
  },
}

/**
 * Read-only tools exposed to web AI sessions by default. Any write, terminal
 * write, or delegation tool must be opted in explicitly via `allowTools`.
 */
export const DEFAULT_READONLY_ALLOW_TOOLS: readonly string[] = [
  'read',
  'grep',
  'glob',
  'working_directory',
  'session_search',
  'session_event_search',
  'session_trace',
  'session_event_read',
  'load_workspace_dependencies',
  'user_terminal_list',
  'user_terminal_read',
]

/** Whether a tool name matches an allow/deny pattern (trailing `*` = prefix match). */
export function matchesPattern(name: string, pattern: string): boolean {
  if (pattern.endsWith('*')) return name.startsWith(pattern.slice(0, -1))
  return name === pattern
}

export function listRegisteredTools(
  tools: DshToolsService,
  agent: DshAgent | undefined,
): readonly DshToolDefinition[] {
  return listToolDefinitions(tools, agent)
}

export function toExposed(tool: DshToolDefinition): ExposedToolSchema {
  return { name: tool.name, description: tool.description, parameters: tool.parameters }
}

export function dedupeByName(tools: readonly ExposedToolSchema[]): ExposedToolSchema[] {
  const seen = new Set<string>()
  const out: ExposedToolSchema[] = []
  for (const tool of tools) {
    if (seen.has(tool.name)) continue
    seen.add(tool.name)
    out.push(tool)
  }
  return out
}

/** Build the allow/deny predicate pair (deny always wins over allow). */
export function makeToolFilter(
  allowPatterns: readonly string[],
  denyPatterns: readonly string[],
): { readonly isAllowed: (name: string) => boolean; readonly isDenied: (name: string) => boolean } {
  const isDenied = (name: string): boolean =>
    denyPatterns.some((pattern) => matchesPattern(name, pattern))
  const isAllowed = (name: string): boolean => {
    // deny always wins over allow (prevents delegation loops)
    if (isDenied(name)) return false
    return allowPatterns.some((pattern) => matchesPattern(name, pattern))
  }
  return { isAllowed, isDenied }
}
