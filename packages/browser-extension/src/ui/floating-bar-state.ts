/**
 * Pure state + persistence helpers for the floating bar: rolling-log
 * storage (50-entry cap), theme/permission/group persistence parsing,
 * session label and status-text computation. Zero DOM/chrome access —
 * storage is injected by the view, so everything here is Node-testable.
 */

import type { SessionSummary } from '@dsh-web-agent/protocol'
import {
  PERMISSION_LABELS,
  isPermissionMode,
  type PermissionMode,
  type ToolGroup,
} from '../content/tool-policy.js'

export const POS_KEY = 'dsh-web-agent-bar-pos'
export const THEME_KEY = 'floatingBarTheme'
const LOGS_KEY_PREFIX = 'dsh-web-agent:logs:'
export const PERMISSION_KEY = 'permissionMode'
export const GROUPS_KEY = 'toolGroups'
export const OLD_AUTO_KEY = 'autoApprove'
export const MAX_LOGS = 50
export const MARGIN = 8
export const DRAG_THRESHOLD = 4

export type BarStatusLevel = 'paused' | 'idle' | 'busy' | 'warn' | 'error'

export type FloatingBarTheme = 'light' | 'dark'

export interface LogEntry {
  readonly time: string
  readonly text: string
  readonly level: BarStatusLevel
}

export function timeStamp(when: Date = new Date()): string {
  const d = when
  const pad = (n: number): string => String(n).padStart(2, '0')
  return pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds())
}

/** Parse a stored theme value; null when absent/invalid (caller keeps default). */
export function parseStoredTheme(value: unknown): FloatingBarTheme | null {
  return value === 'light' || value === 'dark' ? value : null
}

export function nextTheme(theme: FloatingBarTheme): FloatingBarTheme {
  return theme === 'light' ? 'dark' : 'light'
}

/**
 * Resolve the persisted permission mode, honouring the legacy autoApprove
 * boolean migration (true -> full, false -> ask). Null means keep default.
 */
export function resolveStoredPermission(rec: Record<string, unknown>): PermissionMode | null {
  if (isPermissionMode(rec[PERMISSION_KEY])) return rec[PERMISSION_KEY]
  const legacy = rec[OLD_AUTO_KEY]
  if (typeof legacy === 'boolean') return legacy ? 'full' : 'ask'
  return null
}

/** Button caption for a permission mode. */
export function permissionButtonText(mode: PermissionMode): string {
  return PERMISSION_LABELS[mode]
}

/** Toggle one tool group immutably. */
export function toggleGroup(
  groups: Record<ToolGroup, boolean>,
  group: ToolGroup,
): Record<ToolGroup, boolean> {
  return { ...groups, [group]: !groups[group] }
}

/** Storage key for the per-chat rolling log. */
export function logsKeyFor(pathname: string): string {
  return LOGS_KEY_PREFIX + pathname
}

/**
 * Parse persisted logs: validates entry shape/levels and keeps at most
 * MAX_LOGS entries (stored newest-first, so the head is retained).
 */
export function parseLogs(raw: string | null): LogEntry[] {
  if (!raw) return []
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return []
  }
  if (!Array.isArray(parsed)) return []
  const validLevels: readonly BarStatusLevel[] = ['paused', 'idle', 'busy', 'warn', 'error']
  return parsed
    .filter((entry): entry is LogEntry => {
      if (typeof entry !== 'object' || entry === null) return false
      const rec = entry as Record<string, unknown>
      return (
        typeof rec.time === 'string' &&
        typeof rec.text === 'string' &&
        typeof rec.level === 'string' &&
        validLevels.includes(rec.level as BarStatusLevel)
      )
    })
    .slice(0, MAX_LOGS)
}

/** Prepend an entry (newest first), trimming the tail beyond MAX_LOGS. */
export function appendLogEntry(
  list: readonly LogEntry[],
  entry: LogEntry,
): LogEntry[] {
  const next = [entry, ...list]
  if (next.length > MAX_LOGS) next.pop()
  return next
}

export function serializeLogs(list: readonly LogEntry[]): string {
  return JSON.stringify(list)
}

/** Last path segment of a workspace cwd (either separator style). */
export function workspaceName(cwd: string | undefined): string {
  if (!cwd) return ''
  const parts = cwd.replace(/\\/g, '/').split('/').filter(Boolean)
  return parts.length > 0 ? parts[parts.length - 1] : ''
}

/** Drawer site-label text: title/workspace fallbacks around the site name. */
export function computeSiteLabelText(input: {
  readonly siteName: string
  readonly sessionInfo?: SessionSummary
}): string {
  const title = input.sessionInfo?.title?.trim()
  const ws = workspaceName(input.sessionInfo?.cwd)
  if (title && ws) return 'DSH · ' + title + '（' + ws + '）'
  if (title) return 'DSH · ' + title
  if (ws) return 'DSH · ' + input.siteName + '（' + ws + '）'
  return 'DSH · ' + input.siteName
}

/** Connection-dot session label, prefixed when following the active session. */
export function computeSessionLabel(input: {
  readonly siteName: string
  readonly sessionInfo?: SessionSummary
  readonly selectedSessionId: string
}): string {
  const title = input.sessionInfo?.title?.trim()
  const ws = workspaceName(input.sessionInfo?.cwd)
  const base = title
    ? title + (ws ? '（' + ws + '）' : '')
    : ws
      ? input.siteName + '（' + ws + '）'
      : input.siteName
  return input.selectedSessionId ? base : '自动跟随 · ' + base
}

const UUID_SESSION_SHORT_MAX = 24

/**
 * Compact session id for tight UI surfaces: a UUID-shaped id
 * ('session-ae262cb2-b0f6-4665-...' or a bare UUID) collapses to its first
 * segment ('session-ae262cb2'); any other over-long id is truncated with an
 * ellipsis. Short ids pass through unchanged.
 */
export function shortenSessionId(sessionId: string): string {
  const trimmed = (sessionId ?? '').trim()
  if (!trimmed) return ''
  const uuid = /^((?:session-)?[0-9a-f]{8})-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.exec(trimmed)
  if (uuid) return uuid[1]
  if (trimmed.length <= UUID_SESSION_SHORT_MAX) return trimmed
  return trimmed.slice(0, UUID_SESSION_SHORT_MAX - 1) + '…'
}

/**
 * Compact display label + full hover title for one bindable session:
 * text prefers the title (or shortened id) plus workspace name; title keeps
 * the complete title, full session id and workspace path for tooltips.
 */
export function formatSessionOptionLabel(session: SessionSummary): { text: string; title: string } {
  const title = session.title?.trim() ?? ''
  const ws = workspaceName(session.cwd)
  const base = title || shortenSessionId(session.sessionId)
  const text = ws ? base + '（' + ws + '）' : base
  const fullTitle = [title, session.sessionId, session.cwd?.trim() ?? '']
    .filter((part) => part.length > 0)
    .join(' · ')
  return { text, title: fullTitle || text }
}

/** Connection-dot tooltip/aria text. */
export function connDotTitle(connected: boolean, sessionLabel: string): string {
  return (connected ? '已连接 DSH' : '未连接 DSH') + ' · ' + sessionLabel + ' · 点击重连'
}

/** Elapsed seconds for the isolated-running indicator: `12s`, or `1m05s` past a minute. */
export function formatIsolatedElapsed(elapsedMs: number): string {
  const totalSeconds = Math.max(0, Math.floor(elapsedMs / 1000))
  if (totalSeconds < 60) return String(totalSeconds) + 's'
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  return String(minutes) + 'm' + String(seconds).padStart(2, '0') + 's'
}

/** Live status text shown while an isolated delegate subagent is in flight. */
export function isolatedRunningText(elapsedMs: number): string {
  return 'isolated 子代理运行中 · ' + formatIsolatedElapsed(elapsedMs)
}
/** Caption for the deferred-replies button at a given parked-reply count. */
export function pendingRepliesButtonText(count: number): string {
  return count === 1 ? '待回填' : count > 1 ? '待回填 (' + count + ')' : '待回填'
}

/** Parse a persisted bar position; null when absent/malformed. */
export function parseStoredPosition(
  raw: string | null,
): { readonly left: number; readonly top: number } | null {
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw) as { left?: unknown; top?: unknown }
    if (typeof parsed.left === 'number' && typeof parsed.top === 'number') {
      return { left: parsed.left, top: parsed.top }
    }
  } catch {
    // malformed storage
  }
  return null
}

export function serializePosition(left: number, top: number): string {
  return JSON.stringify({ left, top })
}
