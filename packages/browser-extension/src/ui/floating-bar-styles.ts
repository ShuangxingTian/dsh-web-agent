/**
 * Shadow-DOM styles for the floating bar (dark/light themes, pill + drawer
 * pixel alignment). Extracted verbatim from the original innerHTML style
 * block — rendered CSS is byte-equivalent in behavior.
 */

import type { BarStatusLevel } from './floating-bar-state.js'

export const CONNECTED_COLOR = '#2ea043'
export const DISCONNECTED_COLOR = '#f85149'

export const STATUS_COLORS: Record<BarStatusLevel, string> = {
  paused: '#7d8590',
  idle: '#2ea043',
  busy: '#388bfd',
  warn: '#d29922',
  error: '#f85149',
}

export const FLOATING_BAR_STYLES = `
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
  --menu-bg: #14171f;
  --menu-fg: #eef2f7;
  --menu-hover: rgba(255,255,255,0.12);
  --menu-selected-bg: #1d6f42;
  --menu-selected-fg: #ffffff;
  color-scheme: dark;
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
  --menu-bg: #ffffff;
  --menu-fg: #1b1f24;
  --menu-hover: #eef1f4;
  --menu-selected-bg: #1d6f42;
  --menu-selected-fg: #ffffff;
  color-scheme: light;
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
.perm-row { display: flex; align-items: flex-start; gap: 6px; flex-wrap: nowrap; margin-top: 8px; padding-top: 8px; border-top: 1px solid var(--border); }
.groups { display: flex; align-items: center; gap: 4px; flex-wrap: wrap; flex: 1 1 auto; min-width: 0; }
.groups-title { font-size: 10px; color: var(--muted); flex: 0 0 auto; white-space: nowrap; }
.group-pill { font-size: 10px; padding: 2px 7px; opacity: 0.5; white-space: nowrap; flex: 0 0 auto; }
.group-pill.on { opacity: 1; background: #1d6f42; border-color: #2ea043; color: #fff; }
.pending-replies { background: rgba(210,153,34,0.20); border-color: #d29922; color: var(--fg); font-weight: 600; }
.running-indicator { color: var(--pending-title); font-weight: 600; white-space: nowrap; }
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
.session-picker { position: relative; flex: 1 1 auto; min-width: 0; max-width: 100%; }
.session-trigger {
  width: 100%; box-sizing: border-box; display: flex; align-items: center; justify-content: space-between; gap: 6px;
  font: 11px/1.3 inherit; color: var(--fg); background: var(--btn-bg); border: 1px solid var(--btn-border);
  border-radius: 8px; padding: 3px 6px; max-width: 100%; text-align: left;
}
.session-trigger-label { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.session-caret { flex: 0 0 auto; font-size: 9px; color: var(--muted); }
.session-menu {
  position: absolute; left: 0; right: 0; top: calc(100% + 4px); max-width: 100%;
  max-height: 220px; overflow-y: auto; box-sizing: border-box; z-index: 30;
  background: var(--menu-bg); color: var(--menu-fg);
  border: 1px solid var(--border); border-radius: 8px; box-shadow: var(--shadow); padding: 4px;
}
.session-item {
  display: block; width: 100%; box-sizing: border-box; text-align: left;
  border: none; border-radius: 6px; background: transparent; color: var(--menu-fg);
  font-size: 11px; line-height: 1.3; padding: 5px 8px;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.session-item:hover { background: var(--menu-hover); }
.session-item.selected { background: var(--menu-selected-bg); color: var(--menu-selected-fg); font-weight: 600; }
.session-item.selected::before { content: '✓ '; }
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
`
