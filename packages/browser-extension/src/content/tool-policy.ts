/**
 * Pure permission / tool-group policy for the Web Agent floating bar.
 * No DOM, no chrome APIs - safe to unit test and reuse from content scripts.
 */

export type PermissionMode = 'ask' | 'readonly' | 'full'
export type ToolGroup = 'file' | 'terminal' | 'lsp' | 'mcp' | 'ptc' | 'delegate' | 'attach'

export const TOOL_GROUPS: readonly ToolGroup[] = ['file', 'terminal', 'lsp', 'mcp', 'ptc', 'delegate', 'attach']

export const GROUP_LABELS: Record<ToolGroup, string> = {
  file: '文件',
  terminal: '终端',
  lsp: 'LSP',
  mcp: 'MCP',
  ptc: 'PTC',
  delegate: '委派',
  attach: '图片',
}

export const PERMISSION_LABELS: Record<PermissionMode, string> = {
  ask: '请求权限',
  readonly: '只读自动',
  full: '完全权限',
}

export const DEFAULT_ENABLED_GROUPS: Record<ToolGroup, boolean> = {
  file: true,
  terminal: true,
  lsp: true,
  mcp: true,
  ptc: true,
  delegate: true,
  attach: true,
}

/** Cycle ask -> readonly -> full -> ask. */
export function nextPermissionMode(mode: PermissionMode): PermissionMode {
  return mode === 'ask' ? 'readonly' : mode === 'readonly' ? 'full' : 'ask'
}

export function isPermissionMode(value: unknown): value is PermissionMode {
  return value === 'ask' || value === 'readonly' || value === 'full'
}

/**
 * Read-only tool patterns. working_directory is conditional (see isReadonlyTool);
 * a trailing star means prefix match.
 */
export const TOP_LEVEL_READONLY_TOOLS: readonly string[] = [
  'read',
  'glob',
  'grep',
  'lsp',
  'dsh_get_skill',
  'dsh_attach_file',
  'dsh_delegate_status',
  'load_workspace_dependencies',
  'session_*',
  'terminal_list',
  'terminal_read',
  'user_terminal_list',
  'user_terminal_read',
  'job_list',
  'job_output',
  'working_directory',
]

function matchesPattern(name: string, pattern: string): boolean {
  if (pattern.endsWith('*')) return name.startsWith(pattern.slice(0, -1))
  return name === pattern
}

/** Tools that must NEVER appear as read-only inside a dsh_ptc program. */
const PTC_WRITE_MARKERS = [
  'tools.write',
  'tools.edit',
  'tools.apply_patch',
  'tools.terminal_send',
  'tools.terminal_open',
  'tools.terminal_close',
  'tools.terminal_signal',
  'tools.job_kill',
  'tools.dsh_delegate',
  'tools.dsh_delegate_cancel',
  'mcp__',
] as const

/** Extract every tool name referenced as tools.name(...) or tools["name"](...). */
export function referencedPtcTools(code: string): string[] {
  const names = new Set<string>()
  const re = /tools\s*(?:\.\s*([A-Za-z_$][\w$]*)|\[\s*['"]([^'"]+)['"]\s*\])/g
  let match: RegExpExecArray | null
  while ((match = re.exec(code)) !== null) {
    const name = match[1] ?? match[2]
    if (name) names.add(name)
  }
  return [...names]
}

/** Whether a dsh_ptc program only calls read-only tools. */
export function isReadonlyPtcCode(code: string): boolean {
  if (typeof code !== 'string') return false
  for (const marker of PTC_WRITE_MARKERS) {
    if (code.includes(marker)) return false
  }
  const refs = referencedPtcTools(code)
  if (refs.length === 0) return true
  return refs.every(
    (name) =>
      name !== 'run_code' &&
      name !== 'dsh_ptc' &&
      TOP_LEVEL_READONLY_TOOLS.some((pattern) => matchesPattern(name, pattern)),
  )
}

/** Whether one tool call (with its parsed arguments) is read-only. */
export function isReadonlyTool(name: string, args?: Record<string, unknown>): boolean {
  if (name === 'working_directory') {
    const cd = args?.cd
    return cd === undefined || cd === null || cd === ''
  }
  if (name === 'dsh_ptc' || name === 'run_code') {
    const code = typeof args?.code === 'string' ? args.code : ''
    return isReadonlyPtcCode(code)
  }
  return TOP_LEVEL_READONLY_TOOLS.some((pattern) => matchesPattern(name, pattern))
}

/** Decide whether a call runs without approval under the given mode. */
export function shouldAutoApprove(
  mode: PermissionMode,
  name: string,
  args?: Record<string, unknown>,
): boolean {
  if (mode === 'full') return true
  if (mode === 'ask') return false
  return isReadonlyTool(name, args)
}

/** Map a tool name to its UI group. */
export function toolGroupOf(name: string): ToolGroup {
  if (name === 'dsh_attach_file') return 'attach'
  if (name === 'dsh_delegate' || name === 'dsh_delegate_status' || name === 'dsh_delegate_cancel') {
    return 'delegate'
  }
  // dsh_ptc is the program transport; run_code is its legacy alias name.
  if (name === 'dsh_ptc' || name === 'run_code') return 'ptc'
  if (name === 'lsp' || name.startsWith('lsp_')) return 'lsp'
  if (name.startsWith('mcp_')) return 'mcp'
  if (name.startsWith('terminal_') || name.startsWith('user_terminal_') || name.startsWith('job_')) {
    return 'terminal'
  }
  return 'file'
}

/** Whether a tool is enabled given the group switches (dsh_ptc gated by the ptc switch). */
function isToolAllowedByGroups(
  name: string,
  groups: Record<ToolGroup, boolean>,
): boolean {
  return groups[toolGroupOf(name)] !== false
}

/** Filter a tool list down to the enabled groups. */
export function filterToolsByGroups<T extends { readonly name: string }>(
  tools: readonly T[],
  groups: Record<ToolGroup, boolean>,
): T[] {
  return tools.filter((tool) => isToolAllowedByGroups(tool.name, groups))
}

/**
 * Reason a call must be blocked because its group is disabled, or null when it
 * may proceed. The program transport (dsh_ptc / legacy run_code) is checked
 * against the ptc switch itself plus the groups of the tools its script
 * references.
 */
export function groupBlockReason(
  name: string,
  args: Record<string, unknown> | undefined,
  groups: Record<ToolGroup, boolean>,
): string | null {
  if (name === 'dsh_ptc' || name === 'run_code') {
    if (!isToolAllowedByGroups(name, groups)) {
      return '工具分组「' + GROUP_LABELS[toolGroupOf(name)] + '」已在悬浮栏禁用'
    }
    const code = typeof args?.code === 'string' ? args.code : ''
    const blocked = referencedPtcTools(code).filter((ref) => !isToolAllowedByGroups(ref, groups))
    if (blocked.length > 0) {
      return '脚本调用了已禁用分组的工具：' + blocked.map((ref) => ref + '(' + GROUP_LABELS[toolGroupOf(ref)] + ')').join(', ')
    }
    return null
  }
  if (!isToolAllowedByGroups(name, groups)) {
    return '工具分组「' + GROUP_LABELS[toolGroupOf(name)] + '」已在悬浮栏禁用'
  }
  return null
}

/** Normalize a possibly-partial stored group record to a complete one. */
export function normalizeEnabledGroups(input: unknown): Record<ToolGroup, boolean> {
  const out: Record<ToolGroup, boolean> = { ...DEFAULT_ENABLED_GROUPS }
  if (input && typeof input === 'object') {
    const rec = input as Record<string, unknown>
    for (const group of TOOL_GROUPS) {
      if (typeof rec[group] === 'boolean') out[group] = rec[group]
    }
  }
  return out
}
