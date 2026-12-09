/**
 * Draggable, collapsible Shadow-DOM floating control bar for the DSH Web Agent
 * content script. Collapsed it is a compact pill; expanded it shows a frosted
 * drawer with the current status, pending-approval list and a rolling log.
 *
 * The outer .wrap is the single width authority: the pill is a normal flex
 * item and the drawer is absolutely positioned with left:0 / width:100%, so the
 * collapsed pill and the expanded drawer always share exactly the same
 * left/right edges (no horizontal jump when toggling).
 *
 * The leftmost element is a clickable connection status dot (click = reconnect);
 * pulling any non-button blank area of the pill drags the bar. Position is
 * persisted per origin in localStorage, theme in chrome.storage.local.
 */

import {
  DEFAULT_ENABLED_GROUPS,
  GROUP_LABELS,
  PERMISSION_LABELS,
  TOOL_GROUPS,
  isPermissionMode,
  nextPermissionMode,
  normalizeEnabledGroups,
  type PermissionMode,
  type ToolGroup,
} from './tool-policy.js'
import type { SessionSummary } from '@dsh-web-agent/protocol'

export type BarStatusLevel = 'paused' | 'idle' | 'busy' | 'warn' | 'error'

export type FloatingBarTheme = 'light' | 'dark'

export interface PendingItem {
  readonly name: string
  readonly purpose?: string
}

export interface FloatingBarCallbacks {
  onCyclePermissionMode: (mode: PermissionMode) => void
  onGroupsChanged: (groups: Record<ToolGroup, boolean>) => void
  onFoldProcessChange: (enabled: boolean) => void
  onBindSession: (sessionId: string) => void
  onRefreshSessions: () => void
  onDrawerOpened?: () => void
  onInjectTools: () => void
  onHandoff: () => void
  onReconnect: () => void
  onInterrupt: () => void
  onApprovePending: () => void
  onDismissPending: () => void
}

export interface FloatingBarHandle {
  /** Update the current status text and append a log line. Never touches the connection dot. */
  setStatus(text: string, level?: BarStatusLevel, recordLog?: boolean): void
  /** Append a log line without changing the main status. */
  appendLog(text: string, level?: BarStatusLevel): void
  /** Drive the DSH connection dot: true = green (#2ea043), false = red (#f85149). */
  setConnected(connected: boolean): void
  /** Show/hide the dynamic red "中断" (interrupt) button while a tool call runs. */
  setExecuting(executing: boolean): void
  /** Current three-tier permission mode. */
  getPermissionMode(): PermissionMode
  /** Current enabled tool-group switches. */
  getEnabledGroups(): Record<ToolGroup, boolean>
  /** Whether auto-folding (CSS message compaction) is enabled. */
  getFoldProcess(): boolean
  /** Current UI theme. */
  getTheme(): FloatingBarTheme
  /** Update the bound-session label, selector options, and current selection. */
  setSessions(info: SessionSummary | undefined, available: readonly SessionSummary[], selectedId: string): void
  /** Show the pending tool list (with optional purpose), expand the drawer and show the count badge. */
  showPendingApproval(items: readonly PendingItem[]): void
  /** Hide the pending section and badge (also collapses the drawer). */
  hidePendingApproval(): void
}

const POS_KEY = 'dsh-web-agent-bar-pos'
const THEME_KEY = 'floatingBarTheme'
const LOGS_KEY_PREFIX = 'dsh-web-agent:logs:'
const PERMISSION_KEY = 'permissionMode'
const GROUPS_KEY = 'toolGroups'
const FOLD_KEY = 'foldProcess'
const OLD_AUTO_KEY = 'autoApprove'
const MAX_LOGS = 50
const MARGIN = 8
const DRAG_THRESHOLD = 4

const CONNECTED_COLOR = '#2ea043'
const DISCONNECTED_COLOR = '#f85149'

const STATUS_COLORS: Record<BarStatusLevel, string> = {
  paused: '#7d8590',
  idle: '#2ea043',
  busy: '#388bfd',
  warn: '#d29922',
  error: '#f85149',
}

interface LogEntry {
  readonly time: string
  readonly text: string
  readonly level: BarStatusLevel
}

function timeStamp(): string {
  const d = new Date()
  const pad = (n: number): string => String(n).padStart(2, '0')
  return pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds())
}

function persistTheme(theme: FloatingBarTheme): void {
  try {
    if (typeof chrome !== 'undefined' && chrome.storage?.local) {
      void chrome.storage.local.set({ [THEME_KEY]: theme }).catch(() => undefined)
    }
  } catch {
    // storage unavailable — non-fatal
  }
}

function loadStoredTheme(cb: (theme: FloatingBarTheme) => void): void {
  try {
    if (typeof chrome !== 'undefined' && chrome.storage?.local) {
      void chrome.storage.local
        .get(THEME_KEY)
        .then((stored) => {
          const value = (stored as Record<string, unknown> | undefined)?.[THEME_KEY]
          if (value === 'light' || value === 'dark') cb(value)
        })
        .catch(() => undefined)
    }
  } catch {
    // storage unavailable — keep default
  }
}

export function createFloatingBar(
  siteName: string,
  callbacks: FloatingBarCallbacks,
): FloatingBarHandle {
  const host = document.createElement('div')
  host.id = 'dsh-web-agent-root'
  host.style.cssText =
    'position:fixed; z-index:2147483647; left:16px; top:16px; display:inline-block;'

  const shadow = host.attachShadow({ mode: 'open' })
  shadow.innerHTML = `
    <style>
      :host { all: initial; }
      .wrap {
        position: relative;
        display: inline-flex; flex-direction: column; align-items: stretch;
        width: max-content; max-width: 96vw;
        --pill-bg: rgba(18, 20, 26, 0.92);
        --panel-bg: rgba(18, 20, 26, 0.96);
        --fg: #eef2f7;
        --muted: #b8c0cc;
        --log-text: #d7dde5;
        --log-time: #8b949e;
        --border: rgba(255,255,255,0.14);
        --btn-bg: rgba(255,255,255,0.08);
        --btn-fg: #ffffff;
        --btn-border: rgba(255,255,255,0.2);
        --btn-hover: rgba(255,255,255,0.16);
        --shadow: 0 10px 30px rgba(0,0,0,0.45);
        --pending-bg: rgba(210,153,34,0.12);
        --pending-border: rgba(210,153,34,0.35);
        --pending-title: #e3b341;
        --tag-bg: rgba(255,255,255,0.1);
        --tag-border: rgba(255,255,255,0.15);
        font: 12px/1.2 system-ui, -apple-system, "Segoe UI", sans-serif;
      }
      .wrap.theme-light {
        --pill-bg: #ffffff;
        --panel-bg: #ffffff;
        --fg: #1b1f24;
        --muted: #57606a;
        --log-text: #24292f;
        --log-time: #6e7781;
        --border: #d0d7de;
        --btn-bg: #f6f8fa;
        --btn-fg: #1b1f24;
        --btn-border: #d0d7de;
        --btn-hover: #eef1f4;
        --shadow: 0 10px 30px rgba(140,149,159,0.28);
        --pending-bg: #fff8e5;
        --pending-border: #e3c168;
        --pending-title: #9a6700;
        --tag-bg: #f6f8fa;
        --tag-border: #d0d7de;
      }
      .pill {
        box-sizing: border-box; width: 100%;
        display: flex; align-items: center; gap: 6px;
        padding: 6px 8px; border-radius: 999px;
        background: var(--pill-bg); color: var(--fg);
        box-shadow: var(--shadow);
        border: 1px solid var(--border);
        backdrop-filter: blur(10px); -webkit-backdrop-filter: blur(10px);
        user-select: none; white-space: nowrap;
        cursor: grab;
      }
      .pill.grabbing { cursor: grabbing; }
      .conn-dot {
        width: 10px; height: 10px; min-width: 10px; padding: 0; margin: 0;
        border: none; border-radius: 50%; flex: 0 0 auto;
        background: ${DISCONNECTED_COLOR};
        box-shadow: 0 0 0 1px rgba(255,255,255,0.25) inset;
        cursor: pointer;
      }
      .conn-dot.pulsing { animation: dsh-pulse 1s ease-out infinite; }
      @keyframes dsh-pulse {
        0% { box-shadow: 0 0 0 0 rgba(56,139,253,0.75), 0 0 0 1px rgba(255,255,255,0.25) inset; }
        70% { box-shadow: 0 0 0 6px rgba(56,139,253,0), 0 0 0 1px rgba(255,255,255,0.25) inset; }
        100% { box-shadow: 0 0 0 0 rgba(56,139,253,0), 0 0 0 1px rgba(255,255,255,0.25) inset; }
      }
      button {
        cursor: pointer; border: 1px solid var(--btn-border);
        border-radius: 999px; background: var(--btn-bg);
        color: var(--btn-fg); padding: 4px 9px; font-size: 12px; line-height: 1.1;
        font-family: inherit;
      }
      button:hover { background: var(--btn-hover); }
      button.on { background: #1d6f42; border-color: #2ea043; color: #fff; }
      button.perm-ask { background: rgba(210,153,34,0.18); border-color: #d29922; color: var(--fg); }
      button.perm-readonly { background: rgba(56,139,253,0.18); border-color: #388bfd; color: var(--fg); }
      button.perm-full { background: #1d6f42; border-color: #2ea043; color: #fff; }
      .perm-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-top: 8px; padding-top: 8px; border-top: 1px solid var(--border); }
      .groups { display: flex; flex-wrap: wrap; gap: 4px; margin-top: 6px; }
      .groups-title { font-size: 10px; color: var(--muted); }
      .group-pill { font-size: 10px; padding: 2px 7px; opacity: 0.5; }
      .group-pill.on { opacity: 1; background: #1d6f42; border-color: #2ea043; color: #fff; }
      button.danger { background: #da3633; border-color: #f85149; color: #fff; font-weight: 600; }
      button.danger:hover { background: #b62324; }
      .icon-btn { padding: 4px 7px; }
      .expand { position: relative; padding: 4px 8px; }
      .badge {
        position: absolute; top: -6px; right: -6px; min-width: 14px; height: 14px;
        padding: 0 3px; border-radius: 999px; background: #d29922; color: #1b1b1b;
        font-size: 10px; line-height: 14px; text-align: center; font-weight: 700;
      }
      .hidden { display: none !important; }

      .drawer {
        position: absolute; left: 0; width: 100%; display: none;
        box-sizing: border-box;
        padding: 10px; border-radius: 12px; color: var(--fg);
        background: var(--panel-bg);
        box-shadow: var(--shadow);
        border: 1px solid var(--border);
        backdrop-filter: blur(12px); -webkit-backdrop-filter: blur(12px);
        font: 12px/1.35 system-ui, -apple-system, "Segoe UI", sans-serif;
      }
      .drawer.up { bottom: calc(100% + 8px); }
      .drawer.down { top: calc(100% + 8px); }

      .drawer-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 8px; }
      .head-main { min-width: 0; }
      .site { font-weight: 600; font-size: 12px; opacity: 0.95; max-width: 260px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .drawer-status { margin-top: 2px; font-size: 11px; color: var(--muted); word-break: break-word; }
      #clear { flex: 0 0 auto; padding: 2px 8px; font-size: 11px; }
      .bind-row { display: flex; align-items: center; gap: 6px; margin-top: 8px; }
      .bind-label { font-size: 11px; color: var(--muted); flex: 0 0 auto; }
      #session-select { flex: 1 1 auto; min-width: 0; font: 11px/1.3 inherit; color: var(--fg); background: var(--btn-bg); border: 1px solid var(--btn-border); border-radius: 8px; padding: 3px 6px; max-width: 100%; }
      #session-refresh { flex: 0 0 auto; padding: 2px 7px; font-size: 12px; line-height: 1.1; border-radius: 8px; }

      .pending {
        margin-top: 8px; padding: 8px; border-radius: 8px;
        background: var(--pending-bg); border: 1px solid var(--pending-border);
      }
      .pending-title { font-size: 11px; color: var(--pending-title); margin-bottom: 6px; }
      .tags { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 8px; }
      .pending-item { display: flex; flex-direction: column; gap: 2px; align-items: flex-start; max-width: 100%; }
      .tag {
        padding: 1px 6px; border-radius: 6px; font-size: 11px;
        background: var(--tag-bg); border: 1px solid var(--tag-border);
      }
      .tag-purpose { font-size: 10px; color: var(--muted); max-width: 100%; word-break: break-word; }
      .pending-actions { display: flex; gap: 6px; }
      .pending-actions .primary { background: #1d6f42; border-color: #2ea043; color: #fff; }

      .logs { margin-top: 8px; max-height: 180px; overflow-y: auto; display: flex; flex-direction: column; gap: 3px; }
      .log-row { display: flex; align-items: baseline; gap: 6px; font-size: 11px; }
      .log-time { color: var(--log-time); flex: 0 0 auto; font-variant-numeric: tabular-nums; }
      .log-dot { width: 6px; height: 6px; border-radius: 50%; flex: 0 0 auto; margin-top: 4px; }
      .log-text { color: var(--log-text); word-break: break-word; }
    </style>
    <div class="wrap" id="wrap">
      <div class="pill" id="pill">
        <button class="conn-dot" id="conn-dot" title="未连接 DSH · 点击重连"></button>
        <button id="inject">注入工具</button>
        <button id="toggle-auto" class="perm-ask" title="权限模式：请求权限（点击切换）">请求权限</button>
        <button id="handoff" title="生成本会话的接力上下文，供新会话继续">跨会话接力</button>
        <button id="interrupt" class="danger hidden" title="中止当前正在执行的工具调用">中断</button>
        <button id="theme" class="icon-btn" title="当前暗色 · 点击切换亮色">☾</button>
        <button id="expand" class="expand">▴<span id="badge" class="badge hidden">0</span></button>
      </div>
      <div class="drawer" id="drawer">
        <div class="drawer-head">
          <div class="head-main">
            <div class="site" id="site-label">DSH · ${siteName}</div>
            <div class="drawer-status" id="drawer-status">空闲</div>
          </div>
          <button id="clear">清空</button>
        </div>
        <div class="bind-row">
          <span class="bind-label">绑定会话</span>
          <select id="session-select" title="选择要绑定的 DSH 会话；自动跟随 = 当前活跃会话"></select>
          <button id="session-refresh" title="刷新会话列表">↻</button>
        </div>
        <div class="perm-head">
          <span class="groups-title" id="groups-title">DSH 工具权限</span>
          <button id="fold-toggle" class="group-pill on" title="切换是否自动折叠工具调用/回填/注入过程">折叠: 开</button>
        </div>
        <div class="groups" id="groups"></div>
        <div class="pending hidden" id="pending">
          <div class="pending-title" id="pending-title">待执行 0 个工具</div>
          <div class="tags" id="pending-tags"></div>
          <div class="pending-actions">
            <button id="approve" class="primary">执行</button>
            <button id="dismiss">跳过</button>
          </div>
        </div>
        <div class="logs" id="logs"></div>
      </div>
    </div>
  `

  document.documentElement.appendChild(host)

  const q = <T extends HTMLElement>(id: string): T => shadow.getElementById(id) as T
  const wrap = q<HTMLDivElement>('wrap')
  const pill = q<HTMLDivElement>('pill')
  const connDot = q<HTMLButtonElement>('conn-dot')
  const autoBtn = q<HTMLButtonElement>('toggle-auto')
  const injectBtn = q<HTMLButtonElement>('inject')
  const handoffBtn = q<HTMLButtonElement>('handoff')
  const interruptBtn = q<HTMLButtonElement>('interrupt')
  const themeBtn = q<HTMLButtonElement>('theme')
  const expandBtn = q<HTMLButtonElement>('expand')
  const badge = q<HTMLSpanElement>('badge')
  const drawer = q<HTMLDivElement>('drawer')
  const drawerStatus = q<HTMLDivElement>('drawer-status')
  const clearBtn = q<HTMLButtonElement>('clear')
  const pendingEl = q<HTMLDivElement>('pending')
  const pendingTitle = q<HTMLDivElement>('pending-title')
  const pendingTags = q<HTMLDivElement>('pending-tags')
  const approveBtn = q<HTMLButtonElement>('approve')
  const dismissBtn = q<HTMLButtonElement>('dismiss')
  const logsEl = q<HTMLDivElement>('logs')
  const groupsEl = q<HTMLDivElement>('groups')
  const foldToggle = q<HTMLButtonElement>('fold-toggle')
  const siteLabel = q<HTMLDivElement>('site-label')
  const sessionSelect = q<HTMLSelectElement>('session-select')
  const sessionRefresh = q<HTMLButtonElement>('session-refresh')

  const logs: LogEntry[] = []
  let permissionMode: PermissionMode = 'ask'
  let groups: Record<ToolGroup, boolean> = { ...DEFAULT_ENABLED_GROUPS }
  let foldProcess = true
  let sessionInfo: SessionSummary | undefined
  let availableSessions: readonly SessionSummary[] = []
  let selectedSessionId = ''
  let connectedState = false
  let drawerOpen = false
  let pending: readonly PendingItem[] = []
  let currentLeft = MARGIN
  let currentTop = MARGIN
  let pulseTimer: ReturnType<typeof setTimeout> | null = null

  // Synchronise the default visual state with the (request-approval) default.
  autoBtn.textContent = '请求权限'
  autoBtn.classList.add('perm-ask')
  connDot.style.background = DISCONNECTED_COLOR

  // ---------------------------------------------------------------------
  // Theme (light / dark), persisted in chrome.storage.local
  // ---------------------------------------------------------------------
  let theme: FloatingBarTheme = 'dark'
  const applyTheme = (next: FloatingBarTheme): void => {
    theme = next
    wrap.classList.toggle('theme-light', next === 'light')
    themeBtn.textContent = next === 'light' ? '☀' : '☾'
    themeBtn.title = next === 'light' ? '当前亮色 · 点击切换暗色' : '当前暗色 · 点击切换亮色'
    themeBtn.setAttribute('aria-label', themeBtn.title)
  }
  applyTheme('dark')
  loadStoredTheme((stored) => applyTheme(stored))

  // ---------------------------------------------------------------------
  // Permission mode (ask / readonly / full), persisted in chrome.storage.local
  // ---------------------------------------------------------------------
  const applyPermission = (mode: PermissionMode): void => {
    permissionMode = mode
    autoBtn.textContent = PERMISSION_LABELS[mode]
    autoBtn.title = '权限模式：' + PERMISSION_LABELS[mode] + '（点击切换）'
    autoBtn.classList.remove('perm-ask', 'perm-readonly', 'perm-full')
    autoBtn.classList.add('perm-' + mode)
  }
  applyPermission('ask')
  try {
    if (typeof chrome !== 'undefined' && chrome.storage?.local) {
      void chrome.storage.local
        .get([PERMISSION_KEY, OLD_AUTO_KEY])
        .then((stored) => {
          const rec = (stored ?? {}) as Record<string, unknown>
          if (isPermissionMode(rec[PERMISSION_KEY])) applyPermission(rec[PERMISSION_KEY])
          else if (typeof rec[OLD_AUTO_KEY] === 'boolean') applyPermission(rec[OLD_AUTO_KEY] ? 'full' : 'ask')
        })
        .catch(() => undefined)
    }
  } catch {
    // storage unavailable
  }

  // ---------------------------------------------------------------------
  // Tool groups (drawer switches), persisted in chrome.storage.local
  // ---------------------------------------------------------------------
  const renderGroups = (): void => {
    groupsEl.replaceChildren()
    for (const group of TOOL_GROUPS) {
      const btn = document.createElement('button')
      btn.className = 'group-pill' + (groups[group] ? ' on' : '')
      btn.dataset.group = group
      btn.textContent = GROUP_LABELS[group]
      btn.title = group === 'attach'
        ? '允许附加本地图片或文件到对话'
        : '点击切换「' + GROUP_LABELS[group] + '」分组'
      btn.addEventListener('click', () => {
        groups = { ...groups, [group]: !groups[group] }
        renderGroups()
        try {
          if (typeof chrome !== 'undefined' && chrome.storage?.local) {
            void chrome.storage.local.set({ [GROUPS_KEY]: groups }).catch(() => undefined)
          }
        } catch {
          // ignore
        }
        callbacks.onGroupsChanged({ ...groups })
      })
      groupsEl.append(btn)
    }
  }
  renderGroups()
  try {
    if (typeof chrome !== 'undefined' && chrome.storage?.local) {
      void chrome.storage.local
        .get(GROUPS_KEY)
        .then((stored) => {
          const rec = (stored ?? {}) as Record<string, unknown>
          groups = normalizeEnabledGroups(rec[GROUPS_KEY])
          renderGroups()
        })
        .catch(() => undefined)
    }
  } catch {
    // ignore
  }

  // ---------------------------------------------------------------------
  // Auto-fold bridge messages toggle, persisted in chrome.storage.local
  // ---------------------------------------------------------------------
  const applyFold = (enabled: boolean): void => {
    foldProcess = enabled
    foldToggle.textContent = '折叠: ' + (enabled ? '开' : '关')
    foldToggle.classList.toggle('on', enabled)
    foldToggle.title = enabled ? '当前已开启自动折叠，点击关闭' : '当前已关闭自动折叠，点击开启'
    try {
      callbacks.onFoldProcessChange(enabled)
    } catch {
      // ignore
    }
  }
  applyFold(true)
  try {
    if (typeof chrome !== 'undefined' && chrome.storage?.local) {
      void chrome.storage.local
        .get(FOLD_KEY)
        .then((stored) => {
          const rec = (stored ?? {}) as Record<string, unknown>
          if (typeof rec[FOLD_KEY] === 'boolean') applyFold(rec[FOLD_KEY])
        })
        .catch(() => undefined)
    }
  } catch {
    // ignore
  }
  foldToggle.addEventListener('click', () => {
    applyFold(!foldProcess)
    try {
      if (typeof chrome !== 'undefined' && chrome.storage?.local) {
        void chrome.storage.local.set({ [FOLD_KEY]: foldProcess }).catch(() => undefined)
      }
    } catch {
      // ignore
    }
  })

  // ---------------------------------------------------------------------
  // Status + logs
  // ---------------------------------------------------------------------
  const renderLogs = (): void => {
    logsEl.replaceChildren()
    for (const entry of logs) {
      const row = document.createElement('div')
      row.className = 'log-row'
      const time = document.createElement('span')
      time.className = 'log-time'
      time.textContent = entry.time
      const md = document.createElement('span')
      md.className = 'log-dot'
      md.style.background = STATUS_COLORS[entry.level]
      const text = document.createElement('span')
      text.className = 'log-text'
      text.textContent = entry.text
      row.append(time, md, text)
      logsEl.append(row)
    }
    logsEl.scrollTop = 0
  }

  const logsKey = (): string => LOGS_KEY_PREFIX + location.pathname

  const persistLogs = (): void => {
    try {
      sessionStorage.setItem(logsKey(), JSON.stringify(logs))
    } catch {
      // sessionStorage unavailable (private mode / quota) — non-fatal
    }
  }

  const loadLogs = (): void => {
    try {
      const raw = sessionStorage.getItem(logsKey())
      if (!raw) return
      const parsed = JSON.parse(raw) as unknown
      if (!Array.isArray(parsed)) return
      const validLevels: readonly BarStatusLevel[] = ['paused', 'idle', 'busy', 'warn', 'error']
      const restored = parsed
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
      logs.length = 0
      logs.push(...restored)
      renderLogs()
    } catch {
      // ignore malformed / unavailable storage
    }
  }

  const appendLog = (text: string, level: BarStatusLevel = 'idle'): void => {
    logs.unshift({ time: timeStamp(), text, level })
    if (logs.length > MAX_LOGS) logs.pop()
    renderLogs()
    persistLogs()
  }

  const stopPulse = (): void => {
    connDot.classList.remove('pulsing')
    if (pulseTimer !== null) {
      clearTimeout(pulseTimer)
      pulseTimer = null
    }
  }

  function workspaceName(cwd: string | undefined): string {
    if (!cwd) return ''
    const parts = cwd.replace(/\\/g, '/').split('/').filter(Boolean)
    return parts.length > 0 ? parts[parts.length - 1] : ''
  }

  const sessionLabel = (): string => {
    const title = sessionInfo?.title?.trim()
    const ws = workspaceName(sessionInfo?.cwd)
    const base = title
      ? title + (ws ? '（' + ws + '）' : '')
      : (ws ? siteName + '（' + ws + '）' : siteName)
    return selectedSessionId ? base : '自动跟随 · ' + base
  }

  const setConnected = (connected: boolean): void => {
    connectedState = connected
    connDot.style.background = connected ? CONNECTED_COLOR : DISCONNECTED_COLOR
    connDot.title = (connected ? '已连接 DSH' : '未连接 DSH') + ' · ' + sessionLabel() + ' · 点击重连'
    connDot.setAttribute('aria-label', connDot.title)
    if (connected) stopPulse()
  }

  const setStatus = (text: string, level: BarStatusLevel = 'idle', recordLog = true): void => {
    drawerStatus.textContent = text
    if (recordLog) appendLog(text, level)
  }

  // ---------------------------------------------------------------------
  // Position / drag
  // ---------------------------------------------------------------------
  const clamp = (left: number, top: number): { left: number; top: number } => {
    const rect = pill.getBoundingClientRect()
    const w = rect.width || 160
    const h = rect.height || 28
    const maxLeft = Math.max(MARGIN, window.innerWidth - w - MARGIN)
    const maxTop = Math.max(MARGIN, window.innerHeight - h - MARGIN)
    return {
      left: Math.min(Math.max(MARGIN, left), maxLeft),
      top: Math.min(Math.max(MARGIN, top), maxTop),
    }
  }

  const applyPosition = (left: number, top: number): void => {
    const next = clamp(left, top)
    currentLeft = next.left
    currentTop = next.top
    host.style.left = Math.round(next.left) + 'px'
    host.style.top = Math.round(next.top) + 'px'
  }

  const persist = (): void => {
    try {
      localStorage.setItem(POS_KEY, JSON.stringify({ left: currentLeft, top: currentTop }))
    } catch {
      // storage unavailable (private mode / blocked) — non-fatal
    }
  }

  const positionDrawer = (): void => {
    if (!drawerOpen) return
    const rect = pill.getBoundingClientRect()
    const belowHalf = rect.top + rect.height / 2 >= window.innerHeight / 2
    drawer.classList.toggle('up', belowHalf)
    drawer.classList.toggle('down', !belowHalf)
  }

  const openDrawer = (open: boolean): void => {
    drawerOpen = open
    drawer.style.display = open ? 'block' : 'none'
    expandBtn.firstChild!.textContent = open ? '▾' : '▴'
    if (open) positionDrawer()
  }

  let dragging = false
  let dragMoved = false
  let startX = 0
  let startY = 0
  let startLeft = 0
  let startTop = 0

  const onPointerDown = (e: PointerEvent): void => {
    if (e.button !== 0) return
    const target = e.target as Element | null
    // Buttons keep their own click behaviour; everything else (any blank pill
    // area) is a drag surface.
    if (target?.closest('button')) return
    dragging = true
    dragMoved = false
    startX = e.clientX
    startY = e.clientY
    const rect = pill.getBoundingClientRect()
    startLeft = rect.left
    startTop = rect.top
    pill.classList.add('grabbing')
    try {
      pill.setPointerCapture(e.pointerId)
    } catch {
      // capture best-effort
    }
    e.preventDefault()
  }

  const onPointerMove = (e: PointerEvent): void => {
    if (!dragging) return
    const dx = e.clientX - startX
    const dy = e.clientY - startY
    if (!dragMoved && Math.hypot(dx, dy) < DRAG_THRESHOLD) return
    dragMoved = true
    applyPosition(startLeft + dx, startTop + dy)
    positionDrawer()
  }

  const onPointerUp = (e: PointerEvent): void => {
    if (!dragging) return
    dragging = false
    pill.classList.remove('grabbing')
    try {
      pill.releasePointerCapture(e.pointerId)
    } catch {
      // ignore
    }
    if (dragMoved) {
      persist()
      positionDrawer()
    }
  }

  pill.addEventListener('pointerdown', onPointerDown)
  pill.addEventListener('pointermove', onPointerMove)
  pill.addEventListener('pointerup', onPointerUp)
  pill.addEventListener('pointercancel', onPointerUp)

  // Keep the bar inside the viewport when the window is resized.
  window.addEventListener('resize', () => {
    applyPosition(currentLeft, currentTop)
    positionDrawer()
  })

  // ---------------------------------------------------------------------
  // Buttons
  // ---------------------------------------------------------------------
  connDot.addEventListener('click', () => {
    stopPulse()
    connDot.classList.add('pulsing')
    if (pulseTimer !== null) clearTimeout(pulseTimer)
    pulseTimer = setTimeout(stopPulse, 4000)
    callbacks.onReconnect()
  })

  autoBtn.addEventListener('click', () => {
    const next = nextPermissionMode(permissionMode)
    applyPermission(next)
    try {
      if (typeof chrome !== 'undefined' && chrome.storage?.local) {
        void chrome.storage.local.set({ [PERMISSION_KEY]: next }).catch(() => undefined)
      }
    } catch {
      // ignore
    }
    callbacks.onCyclePermissionMode(next)
  })

  injectBtn.addEventListener('click', () => callbacks.onInjectTools())
  handoffBtn.addEventListener('click', () => callbacks.onHandoff())
  interruptBtn.addEventListener('click', () => callbacks.onInterrupt())

  themeBtn.addEventListener('click', () => {
    const next: FloatingBarTheme = theme === 'light' ? 'dark' : 'light'
    applyTheme(next)
    persistTheme(next)
  })

  expandBtn.addEventListener('click', () => {
    const next = !drawerOpen
    openDrawer(next)
    if (next) {
      try {
        callbacks.onDrawerOpened?.()
      } catch {
        // ignore
      }
    }
  })

  clearBtn.addEventListener('click', () => {
    logs.length = 0
    renderLogs()
    try {
      sessionStorage.removeItem(logsKey())
    } catch {
      // ignore
    }
  })

  approveBtn.addEventListener('click', () => {
    hidePendingApproval()
    callbacks.onApprovePending()
  })

  dismissBtn.addEventListener('click', () => {
    hidePendingApproval()
    callbacks.onDismissPending()
  })

  // ---------------------------------------------------------------------
  // Dynamic interrupt button
  // ---------------------------------------------------------------------
  const setExecuting = (executing: boolean): void => {
    interruptBtn.classList.toggle('hidden', !executing)
  }

  // ---------------------------------------------------------------------
  // Pending approval
  // ---------------------------------------------------------------------
  const renderPending = (): void => {
    pendingTags.replaceChildren()
    for (const item of pending) {
      const wrapItem = document.createElement('div')
      wrapItem.className = 'pending-item'
      const tag = document.createElement('span')
      tag.className = 'tag'
      tag.textContent = item.name
      wrapItem.append(tag)
      if (item.purpose && item.purpose.trim()) {
        const purpose = document.createElement('span')
        purpose.className = 'tag-purpose'
        purpose.textContent = item.purpose
        wrapItem.append(purpose)
      }
      pendingTags.append(wrapItem)
    }
    pendingTitle.textContent = '待执行 ' + pending.length + ' 个工具'
  }

  const showPendingApproval = (items: readonly PendingItem[]): void => {
    pending = items.map((item) => ({ name: item.name, purpose: item.purpose }))
    renderPending()
    pendingEl.classList.remove('hidden')
    badge.textContent = String(pending.length)
    badge.classList.remove('hidden')
    openDrawer(true)
  }

  function hidePendingApproval(): void {
    pending = []
    pendingEl.classList.add('hidden')
    badge.classList.add('hidden')
    if (drawerOpen) openDrawer(false)
  }

  // ---------------------------------------------------------------------
  // Session binding (per-tab, persisted by the content script)
  // ---------------------------------------------------------------------
  function updateSiteLabel(): void {
    const title = sessionInfo?.title?.trim()
    const ws = workspaceName(sessionInfo?.cwd)
    if (title && ws) siteLabel.textContent = 'DSH · ' + title + '（' + ws + '）'
    else if (title) siteLabel.textContent = 'DSH · ' + title
    else if (ws) siteLabel.textContent = 'DSH · ' + siteName + '（' + ws + '）'
    else siteLabel.textContent = 'DSH · ' + siteName
    siteLabel.title = siteLabel.textContent
  }

  function renderSessionSelect(): void {
    sessionSelect.replaceChildren()
    const auto = document.createElement('option')
    auto.value = ''
    auto.textContent = '自动跟随'
    sessionSelect.append(auto)
    for (const s of availableSessions) {
      const opt = document.createElement('option')
      opt.value = s.sessionId
      const t = s.title?.trim()
      const ws = workspaceName(s.cwd)
      opt.textContent = (t || s.sessionId) + (ws ? '（' + ws + '）' : '')
      sessionSelect.append(opt)
    }
    if (selectedSessionId && !availableSessions.some((s) => s.sessionId === selectedSessionId)) {
      const opt = document.createElement('option')
      opt.value = selectedSessionId
      opt.textContent = selectedSessionId + '（未在列表）'
      sessionSelect.append(opt)
    }
    sessionSelect.value = selectedSessionId
  }

  const setSessions = (
    info: SessionSummary | undefined,
    available: readonly SessionSummary[],
    selectedId: string,
  ): void => {
    sessionInfo = info
    availableSessions = [...available]
    selectedSessionId = selectedId || ''
    updateSiteLabel()
    renderSessionSelect()
    setConnected(connectedState)
  }

  sessionSelect.addEventListener('change', () => {
    selectedSessionId = sessionSelect.value
    updateSiteLabel()
    setConnected(connectedState)
    try {
      callbacks.onBindSession(sessionSelect.value)
    } catch {
      // ignore
    }
  })
  sessionRefresh.addEventListener('click', () => {
    try {
      callbacks.onRefreshSessions()
    } catch {
      // ignore
    }
  })
  renderSessionSelect()

  // ---------------------------------------------------------------------
  // Initial placement
  // ---------------------------------------------------------------------
  let storedLeft: number | null = null
  let storedTop: number | null = null
  try {
    const raw = localStorage.getItem(POS_KEY)
    if (raw) {
      const parsed = JSON.parse(raw) as { left?: unknown; top?: unknown }
      if (typeof parsed.left === 'number' && typeof parsed.top === 'number') {
        storedLeft = parsed.left
        storedTop = parsed.top
      }
    }
  } catch {
    // ignore malformed / unavailable storage
  }

  if (storedLeft !== null && storedTop !== null) {
    applyPosition(storedLeft, storedTop)
  } else {
    const rect = pill.getBoundingClientRect()
    const w = rect.width || 160
    const h = rect.height || 28
    applyPosition(window.innerWidth - w - 16, window.innerHeight - h - 16)
  }

  loadLogs()
  setStatus('空闲', 'idle', false)

  return {
    setStatus,
    appendLog,
    setConnected,
    setExecuting,
    getPermissionMode: () => permissionMode,
    getEnabledGroups: () => ({ ...groups }),
    getFoldProcess: () => foldProcess,
    getTheme: () => theme,
    setSessions,
    showPendingApproval,
    hidePendingApproval,
  }
}
