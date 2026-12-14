/**
 * Draggable, collapsible Shadow-DOM floating control bar for the DSH Web Agent
 * content script (view layer). Styles live in ./floating-bar-styles.js and
 * pure state/persistence logic in ./floating-bar-state.js; this module owns
 * DOM rendering, drag/collapse events and the FloatingBarHandle surface.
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

import type { SessionSummary } from '@dsh-web-agent/protocol'
import {
  DEFAULT_ENABLED_GROUPS,
  GROUP_LABELS,
  TOOL_GROUPS,
  nextPermissionMode,
  normalizeEnabledGroups,
  type PermissionMode,
  type ToolGroup,
} from '../content/tool-policy.js'
import {
  CONNECTED_COLOR,
  DISCONNECTED_COLOR,
  FLOATING_BAR_STYLES,
  STATUS_COLORS,
} from './floating-bar-styles.js'
import {
  DRAG_THRESHOLD,
  GROUPS_KEY,
  MARGIN,
  OLD_AUTO_KEY,
  PERMISSION_KEY,
  POS_KEY,
  THEME_KEY,
  appendLogEntry,
  computeSessionLabel,
  computeSiteLabelText,
  connDotTitle,
  formatSessionOptionLabel,
  isolatedRunningText,
  logsKeyFor,
  nextTheme,
  parseLogs,
  parseStoredPosition,
  parseStoredTheme,
  pendingRepliesButtonText,
  permissionButtonText,
  resolveStoredPermission,
  serializeLogs,
  serializePosition,
  shortenSessionId,
  timeStamp,
  toggleGroup,
  type BarStatusLevel,
  type FloatingBarTheme,
  type LogEntry,
} from './floating-bar-state.js'

interface PendingItem {
  readonly name: string
  readonly purpose?: string
}

interface FloatingBarCallbacks {
  onCyclePermissionMode: (mode: PermissionMode) => void
  onGroupsChanged: (groups: Record<ToolGroup, boolean>) => void
  onBindSession: (sessionId: string) => void
  onRefreshSessions: () => void
  onDrawerOpened?: () => void
  onInjectTools: () => void
  onFlushPendingReplies: () => void
  onHandoff: () => void
  onReconnect: () => void
  onInterrupt: () => void
  onApprovePending: () => void
  onDismissPending: () => void
}

interface FloatingBarHandle {
  /** Update the current status text and append a log line. Never touches the connection dot. */
  setStatus(text: string, level?: BarStatusLevel, recordLog?: boolean): void
  /** Append a log line without changing the main status. */
  appendLog(text: string, level?: BarStatusLevel): void
  /** Drive the DSH connection dot: true = green (#2ea043), false = red (#f85149). */
  setConnected(connected: boolean): void
  /** Show/hide the dynamic red "中断" (interrupt) button while a tool call runs. */
  setExecuting(executing: boolean): void
  /** Show/hide the live isolated-subagent running indicator with elapsed time. */
  setIsolatedRunning(running: boolean): void
  /** Current three-tier permission mode. */
  getPermissionMode(): PermissionMode
  /** Current enabled tool-group switches. */
  getEnabledGroups(): Record<ToolGroup, boolean>
  /** Show/hide the dynamic 待回填 button and set its count. */
  setPendingReplyCount(count: number): void
  /** Current UI theme. */
  getTheme(): FloatingBarTheme
  /** Update the bound-session label, selector options, and current selection. */
  setSessions(info: SessionSummary | undefined, available: readonly SessionSummary[], selectedId: string): void
  /** Show the pending tool list (with optional purpose), expand the drawer and show the count badge. */
  showPendingApproval(items: readonly PendingItem[]): void
  /** Hide the pending section and badge (also collapses the drawer). */
  hidePendingApproval(): void
  /** Tear down: remove window listeners, clear timers, detach the host. */
  destroy(): void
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
          const parsedTheme = parseStoredTheme(value)
          if (parsedTheme) cb(parsedTheme)
        })
        .catch(() => undefined)
    }
  } catch {
    // storage unavailable — keep default
  }
}

let activeFloatingBarDestroy: (() => void) | null = null

export function createFloatingBar(
  siteName: string,
  callbacks: FloatingBarCallbacks,
): FloatingBarHandle {
  // Tear down the previous instance (listeners + timers) before replacing
  // its host, so re-creation/hot-reload never stacks window listeners.
  activeFloatingBarDestroy?.()
  activeFloatingBarDestroy = null
  document.querySelectorAll('#dsh-web-agent-root').forEach((h) => h.remove())
  const host = document.createElement('div')
  host.id = 'dsh-web-agent-root'
  host.style.cssText =
    'position:fixed; z-index:2147483647; left:16px; top:16px; display:inline-block;'

  const shadow = host.attachShadow({ mode: 'open' })
  shadow.innerHTML = `
    <style>${FLOATING_BAR_STYLES}</style>
    <div class="wrap" id="wrap">
      <div class="pill" id="pill">
        <button class="conn-dot" id="conn-dot" title="未连接 DSH · 点击重连"></button>
        <button id="inject">注入工具</button>
        <button id="pending-replies" class="pending-replies hidden" title="已暂存工具结果以免打断输入；发送或清空输入框后点击回填">待回填</button>
        <button id="toggle-auto" class="perm-ask" title="权限模式：请求权限（点击切换）">请求权限</button>
        <button id="handoff" title="生成本会话的接力上下文，供新会话继续">跨会话接力</button>
        <span id="running-indicator" class="running-indicator hidden" role="status"></span>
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
          <div class="session-picker" id="session-picker">
            <button type="button" id="session-trigger" class="session-trigger" aria-label="选择要绑定的 DSH 会话；自动跟随 = 当前活跃会话"><span class="session-trigger-label" id="session-trigger-label">自动跟随</span><span class="session-caret">▾</span></button>
            <div class="session-menu hidden" id="session-menu" role="listbox"></div>
          </div>
          <button id="session-refresh" title="刷新会话列表">↻</button>
        </div>
        <div class="perm-row">
          <span class="groups-title" id="groups-title">工具权限</span>
          <div class="groups" id="groups"></div>
        </div>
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
  const pendingRepliesBtn = q<HTMLButtonElement>('pending-replies')
  const handoffBtn = q<HTMLButtonElement>('handoff')
  const interruptBtn = q<HTMLButtonElement>('interrupt')
  const runningIndicator = q<HTMLSpanElement>('running-indicator')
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
  const siteLabel = q<HTMLDivElement>('site-label')
  const sessionPicker = q<HTMLDivElement>('session-picker')
  const sessionTrigger = q<HTMLButtonElement>('session-trigger')
  const sessionTriggerLabel = q<HTMLSpanElement>('session-trigger-label')
  const sessionMenu = q<HTMLDivElement>('session-menu')
  const sessionRefresh = q<HTMLButtonElement>('session-refresh')

  const logs: LogEntry[] = []
  let permissionMode: PermissionMode = 'ask'
  let groups: Record<ToolGroup, boolean> = { ...DEFAULT_ENABLED_GROUPS }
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
    autoBtn.textContent = permissionButtonText(mode)
    autoBtn.title = '权限模式：' + permissionButtonText(mode) + '（点击切换）'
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
          const resolved = resolveStoredPermission(rec)
          if (resolved) applyPermission(resolved)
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
        : group === 'ptc'
          ? 'PTC 程序通道：允许网页 AI 在 DSH 内用一段程序批量调用原生 tools.*（关闭后 dsh_ptc 不注入、其可调用签名一并隐藏）'
          : '点击切换「' + GROUP_LABELS[group] + '」分组'
      btn.addEventListener('click', () => {
        groups = toggleGroup(groups, group)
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

  const logsKey = (): string => logsKeyFor(location.pathname)

  const persistLogs = (): void => {
    try {
      sessionStorage.setItem(logsKey(), serializeLogs(logs))
    } catch {
      // sessionStorage unavailable (private mode / quota) — non-fatal
    }
  }

  const loadLogs = (): void => {
    try {
      const restored = parseLogs(sessionStorage.getItem(logsKey()))
      if (restored.length === 0) return
      logs.length = 0
      logs.push(...restored)
      renderLogs()
    } catch {
      // ignore malformed / unavailable storage
    }
  }

  const appendLog = (text: string, level: BarStatusLevel = 'idle'): void => {
    const next = appendLogEntry(logs, { time: timeStamp(), text, level })
    logs.length = 0
    logs.push(...next)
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

  const sessionLabel = (): string =>
    computeSessionLabel({ siteName, sessionInfo, selectedSessionId })

  const setConnected = (connected: boolean): void => {
    connectedState = connected
    connDot.style.background = connected ? CONNECTED_COLOR : DISCONNECTED_COLOR
    connDot.title = connDotTitle(connected, sessionLabel())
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
      localStorage.setItem(POS_KEY, serializePosition(currentLeft, currentTop))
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
    if (!open) closeSessionMenu()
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
  const onWindowResize = (): void => {
    applyPosition(currentLeft, currentTop)
    positionDrawer()
  }
  window.addEventListener('resize', onWindowResize)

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
  pendingRepliesBtn.addEventListener('click', () => callbacks.onFlushPendingReplies())
  handoffBtn.addEventListener('click', () => callbacks.onHandoff())
  interruptBtn.addEventListener('click', () => callbacks.onInterrupt())

  themeBtn.addEventListener('click', () => {
    const next: FloatingBarTheme = nextTheme(theme)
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

  // Live indicator for in-flight isolated delegates: visible in the pill
  // (not only the drawer) with elapsed seconds ticking every second, so a
  // long isolated run on a fresh session never looks like it did not fire.
  let isolatedTimer: ReturnType<typeof setInterval> | null = null
  let isolatedStartedAt = 0
  const renderIsolatedRunning = (): void => {
    const text = isolatedRunningText(Date.now() - isolatedStartedAt)
    runningIndicator.textContent = text
    drawerStatus.textContent = text
  }
  const setIsolatedRunning = (running: boolean): void => {
    if (running) {
      if (isolatedTimer !== null) return
      isolatedStartedAt = Date.now()
      runningIndicator.classList.remove('hidden')
      renderIsolatedRunning()
      isolatedTimer = setInterval(renderIsolatedRunning, 1000)
      return
    }
    if (isolatedTimer !== null) {
      clearInterval(isolatedTimer)
      isolatedTimer = null
    }
    runningIndicator.classList.add('hidden')
    runningIndicator.textContent = ''
  }

  const setPendingReplyCount = (count: number): void => {
    pendingRepliesBtn.textContent = pendingRepliesButtonText(count)
    pendingRepliesBtn.classList.toggle('hidden', count === 0)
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
    siteLabel.textContent = computeSiteLabelText({ siteName, sessionInfo })
    siteLabel.title = siteLabel.textContent
  }

  let sessionMenuOpen = false

  function closeSessionMenu(): void {
    sessionMenuOpen = false
    sessionMenu.classList.add('hidden')
  }

  function currentSessionLabel(): { text: string; title: string } {
    if (!selectedSessionId) return { text: '自动跟随', title: '自动跟随当前活跃会话' }
    const found = availableSessions.find((s) => s.sessionId === selectedSessionId)
    if (found) return formatSessionOptionLabel(found)
    return {
      text: shortenSessionId(selectedSessionId) + '（未在列表）',
      title: selectedSessionId + '（未在列表）',
    }
  }

  function renderSessionTrigger(): void {
    const label = currentSessionLabel()
    sessionTriggerLabel.textContent = label.text
    sessionTrigger.title = label.title
  }

  function selectSession(sessionId: string): void {
    selectedSessionId = sessionId
    closeSessionMenu()
    updateSiteLabel()
    setConnected(connectedState)
    renderSessionMenu()
    try {
      callbacks.onBindSession(sessionId)
    } catch {
      // ignore
    }
  }

  function renderSessionMenu(): void {
    sessionMenu.replaceChildren()
    const addItem = (sessionId: string, label: { text: string; title: string }): void => {
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = 'session-item' + (sessionId === selectedSessionId ? ' selected' : '')
      btn.dataset.sessionId = sessionId
      btn.setAttribute('role', 'option')
      btn.setAttribute('aria-selected', sessionId === selectedSessionId ? 'true' : 'false')
      btn.textContent = label.text
      btn.title = label.title
      btn.addEventListener('click', () => selectSession(sessionId))
      sessionMenu.append(btn)
    }
    addItem('', { text: '自动跟随', title: '自动跟随当前活跃会话' })
    for (const s of availableSessions) addItem(s.sessionId, formatSessionOptionLabel(s))
    if (selectedSessionId && !availableSessions.some((s) => s.sessionId === selectedSessionId)) {
      addItem(selectedSessionId, currentSessionLabel())
    }
    renderSessionTrigger()
  }

  function toggleSessionMenu(): void {
    if (sessionMenuOpen) {
      closeSessionMenu()
      return
    }
    renderSessionMenu()
    sessionMenuOpen = true
    sessionMenu.classList.remove('hidden')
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
    renderSessionMenu()
    setConnected(connectedState)
  }

  sessionTrigger.addEventListener('click', () => toggleSessionMenu())
  // Close on outside press / Escape (listeners live on the shadow wrap and
  // die with the host element on teardown).
  wrap.addEventListener('pointerdown', (e: PointerEvent) => {
    if (sessionMenuOpen && !sessionPicker.contains(e.target as Node)) closeSessionMenu()
  })
  wrap.addEventListener('keydown', (e: KeyboardEvent) => {
    if (e.key === 'Escape') closeSessionMenu()
  })
  sessionRefresh.addEventListener('click', () => {
    try {
      callbacks.onRefreshSessions()
    } catch {
      // ignore
    }
  })
  renderSessionMenu()

  // ---------------------------------------------------------------------
  // Initial placement
  // ---------------------------------------------------------------------
  const storedPosition = ((): { left: number; top: number } | null => {
    try {
      return parseStoredPosition(localStorage.getItem(POS_KEY))
    } catch {
      // ignore malformed / unavailable storage
      return null
    }
  })()

  if (storedPosition) {
    applyPosition(storedPosition.left, storedPosition.top)
  } else {
    const rect = pill.getBoundingClientRect()
    const w = rect.width || 160
    const h = rect.height || 28
    applyPosition(window.innerWidth - w - 16, window.innerHeight - h - 16)
  }

  loadLogs()
  setStatus('空闲', 'idle', false)

  const destroy = (): void => {
    window.removeEventListener('resize', onWindowResize)
    stopPulse()
    if (isolatedTimer !== null) { clearInterval(isolatedTimer); isolatedTimer = null }
    host.remove()
    if (activeFloatingBarDestroy === destroy) activeFloatingBarDestroy = null
  }
  activeFloatingBarDestroy = destroy

  return {
    setStatus,
    appendLog,
    setConnected,
    setExecuting,
    setIsolatedRunning,
    setPendingReplyCount,
    getPermissionMode: () => permissionMode,
    getEnabledGroups: () => ({ ...groups }),
    getTheme: () => theme,
    setSessions,
    showPendingApproval,
    hidePendingApproval,
    destroy,
  }
}
