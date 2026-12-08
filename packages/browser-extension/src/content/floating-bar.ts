/**
 * Draggable, collapsible Shadow-DOM floating control bar for the DSH Web Agent
 * content script. Collapsed it is a compact pill; expanded it shows a 300px
 * frosted drawer with the current status, pending-approval list and a rolling
 * log. The leftmost element is a single 10px connection status dot; pulling the
 * dot (or any non-button blank area of the pill) drags the bar. Position is
 * persisted per origin in localStorage.
 */

export type BarStatusLevel = 'paused' | 'idle' | 'busy' | 'warn' | 'error'

export interface FloatingBarCallbacks {
  onToggleBridge: (enabled: boolean) => void
  onToggleAutoApprove: (enabled: boolean) => void
  onInjectTools: () => void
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
  /** Show the pending tool list, expand the drawer and show the count badge. */
  showPendingApproval(toolNames: readonly string[]): void
  /** Hide the pending section and badge (also collapses the drawer). */
  hidePendingApproval(): void
}

const POS_KEY = 'dsh-web-agent-bar-pos'
const MAX_LOGS = 20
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
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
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
      .pill {
        display: inline-flex; align-items: center; gap: 6px;
        padding: 6px 8px; border-radius: 999px;
        background: rgba(18, 20, 26, 0.92); color: #eef2f7;
        font: 12px/1.2 system-ui, -apple-system, "Segoe UI", sans-serif;
        box-shadow: 0 6px 20px rgba(0,0,0,0.35);
        border: 1px solid rgba(255,255,255,0.12);
        backdrop-filter: blur(10px); -webkit-backdrop-filter: blur(10px);
        user-select: none; white-space: nowrap; cursor: grab;
      }
      .pill.grabbing { cursor: grabbing; }
      .conn-dot {
        width: 10px; height: 10px; border-radius: 50%;
        flex: 0 0 auto; background: ${DISCONNECTED_COLOR};
        box-shadow: 0 0 0 1px rgba(255,255,255,0.25) inset;
        cursor: grab;
      }
      .pill.grabbing .conn-dot { cursor: grabbing; }
      button {
        cursor: pointer; border: 1px solid rgba(255,255,255,0.2);
        border-radius: 999px; background: rgba(255,255,255,0.08);
        color: #fff; padding: 4px 9px; font-size: 12px; line-height: 1.1;
      }
      button:hover { background: rgba(255,255,255,0.16); }
      button.on { background: #1d6f42; border-color: #2ea043; }
      .expand { position: relative; padding: 4px 8px; }
      .badge {
        position: absolute; top: -6px; right: -6px; min-width: 14px; height: 14px;
        padding: 0 3px; border-radius: 999px; background: #d29922; color: #1b1b1b;
        font-size: 10px; line-height: 14px; text-align: center; font-weight: 700;
      }
      .hidden { display: none !important; }

      .drawer {
        position: absolute; width: 300px; display: none; box-sizing: border-box;
        padding: 10px; border-radius: 12px; color: #eef2f7;
        background: rgba(18, 20, 26, 0.96);
        box-shadow: 0 10px 30px rgba(0,0,0,0.45);
        border: 1px solid rgba(255,255,255,0.14);
        backdrop-filter: blur(12px); -webkit-backdrop-filter: blur(12px);
        font: 12px/1.35 system-ui, -apple-system, "Segoe UI", sans-serif;
      }
      .drawer.up { bottom: calc(100% + 8px); }
      .drawer.down { top: calc(100% + 8px); }
      .drawer.align-left { left: 0; }
      .drawer.align-right { right: 0; }

      .drawer-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 8px; }
      .head-main { min-width: 0; }
      .site { font-weight: 600; font-size: 12px; opacity: 0.95; }
      .drawer-status { margin-top: 2px; font-size: 11px; color: #b8c0cc; word-break: break-word; }
      #clear { flex: 0 0 auto; padding: 2px 8px; font-size: 11px; }

      .pending {
        margin-top: 8px; padding: 8px; border-radius: 8px;
        background: rgba(210,153,34,0.12); border: 1px solid rgba(210,153,34,0.35);
      }
      .pending-title { font-size: 11px; color: #e3b341; margin-bottom: 6px; }
      .tags { display: flex; flex-wrap: wrap; gap: 4px; margin-bottom: 8px; }
      .tag {
        padding: 1px 6px; border-radius: 6px; font-size: 11px;
        background: rgba(255,255,255,0.1); border: 1px solid rgba(255,255,255,0.15);
      }
      .pending-actions { display: flex; gap: 6px; }
      .pending-actions .primary { background: #1d6f42; border-color: #2ea043; }

      .logs { margin-top: 8px; max-height: 180px; overflow-y: auto; display: flex; flex-direction: column; gap: 3px; }
      .log-row { display: flex; align-items: baseline; gap: 6px; font-size: 11px; }
      .log-time { color: #8b949e; flex: 0 0 auto; font-variant-numeric: tabular-nums; }
      .log-dot { width: 6px; height: 6px; border-radius: 50%; flex: 0 0 auto; margin-top: 4px; }
      .log-text { color: #d7dde5; word-break: break-word; }
    </style>
    <div class="pill" id="pill">
      <span class="conn-dot" id="conn-dot" title="已连接 DSH / 未连接 DSH，按住可拖动"></span>
      <button id="toggle-bridge">桥接: 开</button>
      <button id="toggle-auto">请求</button>
      <button id="inject">注入工具</button>
      <button id="expand" class="expand">▴<span id="badge" class="badge hidden">0</span></button>
    </div>
    <div class="drawer" id="drawer">
      <div class="drawer-head">
        <div class="head-main">
          <div class="site">DSH · ${siteName}</div>
          <div class="drawer-status" id="drawer-status">空闲</div>
        </div>
        <button id="clear">清空</button>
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
  `

  document.documentElement.appendChild(host)

  const q = <T extends HTMLElement>(id: string): T => shadow.getElementById(id) as T
  const pill = q<HTMLDivElement>('pill')
  const connDot = q<HTMLSpanElement>('conn-dot')
  const bridgeBtn = q<HTMLButtonElement>('toggle-bridge')
  const autoBtn = q<HTMLButtonElement>('toggle-auto')
  const injectBtn = q<HTMLButtonElement>('inject')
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

  const logs: LogEntry[] = []
  let bridgeEnabled = true
  let autoApprove = false
  let drawerOpen = false
  let pendingNames: readonly string[] = []
  let currentLeft = MARGIN
  let currentTop = MARGIN

  // Synchronise the default visual state with the (bridge-on, request-approval)
  // defaults so the pill matches the initial logic in content/index.ts.
  bridgeBtn.textContent = '桥接: 开'
  bridgeBtn.classList.add('on')
  autoBtn.textContent = '请求'
  connDot.style.background = DISCONNECTED_COLOR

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

  const appendLog = (text: string, level: BarStatusLevel = 'idle'): void => {
    logs.unshift({ time: timeStamp(), text, level })
    if (logs.length > MAX_LOGS) logs.pop()
    renderLogs()
  }

  const setConnected = (connected: boolean): void => {
    connDot.style.background = connected ? CONNECTED_COLOR : DISCONNECTED_COLOR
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
    host.style.left = `${Math.round(next.left)}px`
    host.style.top = `${Math.round(next.top)}px`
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
    const leftHalf = rect.left + rect.width / 2 < window.innerWidth / 2
    drawer.classList.toggle('align-left', leftHalf)
    drawer.classList.toggle('align-right', !leftHalf)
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
    // Buttons keep their own click behaviour; everything else (the connection
    // dot and any blank pill area) is a drag surface.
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

  // Keep the bar inside the viewport when the window is resized (e.g. a phone
  // rotation could otherwise leave the persisted position out of bounds).
  window.addEventListener('resize', () => {
    applyPosition(currentLeft, currentTop)
    positionDrawer()
  })

  // ---------------------------------------------------------------------
  // Buttons
  // ---------------------------------------------------------------------
  bridgeBtn.addEventListener('click', () => {
    bridgeEnabled = !bridgeEnabled
    bridgeBtn.textContent = bridgeEnabled ? '桥接: 开' : '桥接: 关'
    bridgeBtn.classList.toggle('on', bridgeEnabled)
    callbacks.onToggleBridge(bridgeEnabled)
  })

  autoBtn.addEventListener('click', () => {
    autoApprove = !autoApprove
    autoBtn.textContent = autoApprove ? '自动' : '请求'
    autoBtn.classList.toggle('on', autoApprove)
    callbacks.onToggleAutoApprove(autoApprove)
  })

  injectBtn.addEventListener('click', () => callbacks.onInjectTools())

  expandBtn.addEventListener('click', () => openDrawer(!drawerOpen))

  clearBtn.addEventListener('click', () => {
    logs.length = 0
    renderLogs()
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
  // Pending approval
  // ---------------------------------------------------------------------
  const renderPending = (): void => {
    pendingTags.replaceChildren()
    for (const name of pendingNames) {
      const tag = document.createElement('span')
      tag.className = 'tag'
      tag.textContent = name
      pendingTags.append(tag)
    }
    pendingTitle.textContent = `待执行 ${pendingNames.length} 个工具`
  }

  const showPendingApproval = (toolNames: readonly string[]): void => {
    pendingNames = [...toolNames]
    renderPending()
    pendingEl.classList.remove('hidden')
    badge.textContent = String(pendingNames.length)
    badge.classList.remove('hidden')
    openDrawer(true)
  }

  function hidePendingApproval(): void {
    pendingNames = []
    pendingEl.classList.add('hidden')
    badge.classList.add('hidden')
    if (drawerOpen) openDrawer(false)
  }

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

  setStatus('空闲', 'idle', false)

  return {
    setStatus,
    appendLog,
    setConnected,
    showPendingApproval,
    hidePendingApproval,
  }
}
