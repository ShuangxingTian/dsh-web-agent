/**
 * Minimal, zero-flicker CSS-only message compaction.
 *
 * We NEVER insert child nodes into a message bubble and NEVER touch the
 * `display` of any descendant. The only mutations are attributes on the bubble
 * element itself, rendered entirely through a dedicated <style>:
 *
 *   data-dsh-compact="collapsed" | "expanded"
 *   data-dsh-role="user" | "assistant"
 *   data-dsh-summary="<native single-line summary>"
 *
 * For user (tool-result / injected-prompt) bubbles a ::before pseudo-element
 * renders the summary as a native single-line "摘要  ›" row, so the folded
 * bubble is never blank. Since ::before is CSS-generated it adds ZERO child
 * nodes.
 *
 * Hard rule (to defeat Angular/React re-render flicker): once a bubble already
 * carries a `data-dsh-compact` attribute, later scans NEVER change it again.
 *
 * getBridgeMessageSummary() / isBridgeProtocolMessage() are pure and unit-testable.
 */

import { extractBalancedJsonObjects } from './tool-parser.js'

export interface CompactMessageElement {
  readonly element: HTMLElement
  readonly role: 'user' | 'assistant'
}

export interface MessageCompactorAdapter {
  isGenerating(): boolean
  getMessageElements?(): readonly CompactMessageElement[]
}

export interface MessageCompactorOptions {
  readonly adapter: MessageCompactorAdapter
  readonly enabled?: boolean
}

export interface MessageCompactorHandle {
  setEnabled(enabled: boolean): void
  isEnabled(): boolean
  scan(): void
  dispose(): void
}

const ATTR = 'data-dsh-compact'
const ROLE_ATTR = 'data-dsh-role'
const SUMMARY_ATTR = 'data-dsh-summary'
const STYLE_ID = 'dsh-compact-style'
const COLLAPSED = 'collapsed'
const EXPANDED = 'expanded'

const STYLE_TEXT = [
  // --- user (tool result / injected prompt): native single-line summary row ---
  '[data-dsh-role="user"][data-dsh-compact="collapsed"],' +
    '[data-dsh-role="user"][data-dsh-compact="expanded"]{box-sizing:border-box !important;}',
  '[data-dsh-role="user"][data-dsh-compact="collapsed"]{height:36px !important;max-height:36px !important;' +
    'overflow:hidden !important;cursor:pointer !important;position:relative !important;}',
  '[data-dsh-role="user"][data-dsh-compact="collapsed"]::before{content:attr(data-dsh-summary) "  ›";' +
    'display:flex !important;align-items:center;height:36px;font-size:14px;line-height:36px;' +
    'color:currentColor;opacity:0.65;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}',
  '[data-dsh-role="user"][data-dsh-compact="expanded"]::before{content:attr(data-dsh-summary) "  ⌄";' +
    'display:flex !important;align-items:center;height:32px;font-size:14px;line-height:32px;' +
    'color:currentColor;opacity:0.65;cursor:pointer;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}',
  // --- assistant (tool call): native Gemini "执行了… >" single line, no badge ---
  '[data-dsh-role="assistant"][data-dsh-compact="collapsed"]{max-height:44px !important;overflow:hidden !important;' +
    'cursor:pointer !important;position:relative !important;box-sizing:border-box !important;opacity:0.9 !important;}',
].join('\n')

function parseObjects(text: string): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = []
  for (const raw of extractBalancedJsonObjects(text)) {
    try {
      const value = JSON.parse(raw) as unknown
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        out.push(value as Record<string, unknown>)
      }
    } catch {
      // ignore malformed blocks
    }
  }
  return out
}

function formatBytes(value: unknown): string {
  const text = typeof value === 'string' ? value : JSON.stringify(value ?? '')
  const bytes = new TextEncoder().encode(text).length
  if (bytes >= 1024) return (bytes / 1024).toFixed(1) + 'KB'
  return bytes + 'B'
}

/**
 * Summarize one bridge-protocol message as a native single-line label.
 *
 *   - injected prompt : "已注入 DSH 工具与上下文"
 *   - tool call       : "调用 <name>"   (fallback "调用 工具")
 *   - tool result     : "工具结果回填（成功 · 1.8KB）" / "工具结果回填（失败）"
 *   - anything else   : null
 */
export function getBridgeMessageSummary(text: string): string | null {
  const raw = typeof text === 'string' ? text : ''
  if (!raw) return null
  if (raw.trim().startsWith('# DSH Web Agent') && raw.includes('dsh_action')) {
    return '已注入 DSH 工具与上下文'
  }
  const objects = parseObjects(raw)
  const calls = objects.filter((obj) => obj.dsh_action === 'call')
  if (calls.length > 0) {
    const first = calls[0]
    const name = typeof first.name === 'string' && first.name ? first.name : '工具'
    return '调用 ' + name
  }
  const results = objects.filter((obj) => obj.dsh_action === 'result')
  if (results.length > 0) {
    const first = results[0]
    if (first.status === 'error') return '工具结果回填（失败）'
    return '工具结果回填（成功 · ' + formatBytes(first.output) + '）'
  }
  return null
}

/**
 * True only for the three classes of bridge-protocol messages:
 *   1. a tool call      — contains "dsh_action" and "call"
 *   2. a tool result    — contains "dsh_action" and "result"
 *   3. the injected prompt — starts with "# DSH Web Agent" and contains dsh_action
 *
 * Ordinary prose and unrelated JSON are never misclassified.
 */
export function isBridgeProtocolMessage(text: string): boolean {
  const raw = typeof text === 'string' ? text : ''
  if (!raw) return false
  const hasAction = raw.includes('"dsh_action"')
  if (hasAction && (raw.includes('"call"') || raw.includes('"result"'))) return true
  if (raw.trim().startsWith('# DSH Web Agent') && raw.includes('dsh_action')) return true
  return false
}

function ensureStyle(): void {
  if (typeof document === 'undefined') return
  if (document.getElementById(STYLE_ID)) return
  const style = document.createElement('style')
  style.id = STYLE_ID
  style.textContent = STYLE_TEXT
  ;(document.head ?? document.documentElement).appendChild(style)
}

function removeStyle(): void {
  if (typeof document === 'undefined') return
  document.getElementById(STYLE_ID)?.remove()
}

/** How many pixels from the top of an expanded bubble count as the "summary row". */
const EXPANDED_TOP_ROW_PX = 44

/** Create a compactor bound to a site adapter. */
export function createMessageCompactor(options: MessageCompactorOptions): MessageCompactorHandle {
  const adapter = options.adapter
  let enabled = options.enabled !== false
  let observer: MutationObserver | null = null
  let timer: ReturnType<typeof setTimeout> | null = null
  const boundElements = new Set<HTMLElement>()

  ensureStyle()

  const clearAll = (): void => {
    if (typeof document === 'undefined') return
    document.querySelectorAll('[' + ATTR + ']').forEach((node) => {
      node.removeAttribute(ATTR)
      node.removeAttribute(ROLE_ATTR)
      node.removeAttribute(SUMMARY_ATTR)
    })
  }

  const onClick = (event: Event): void => {
    if (!enabled) return
    const bubble = event.currentTarget as HTMLElement | null
    if (!bubble) return
    // Never toggle while the user is selecting text.
    if (window.getSelection?.()?.toString()) return
    const state = bubble.getAttribute(ATTR)
    if (state === COLLAPSED) {
      bubble.setAttribute(ATTR, EXPANDED)
      return
    }
    if (state === EXPANDED) {
      const rect = bubble.getBoundingClientRect()
      const mouse = event as MouseEvent
      const offsetY = typeof mouse.clientY === 'number' ? mouse.clientY - rect.top : 0
      // Clicking the top summary/thinking row collapses; clicking the body keeps it open for copying.
      if (offsetY <= EXPANDED_TOP_ROW_PX) bubble.setAttribute(ATTR, COLLAPSED)
    }
  }

  const bindElement = (el: HTMLElement): void => {
    if (boundElements.has(el)) return
    el.addEventListener('click', onClick, { capture: true })
    boundElements.add(el)
  }

  const unbindAll = (): void => {
    for (const el of boundElements) {
      el.removeEventListener('click', onClick, { capture: true })
    }
    boundElements.clear()
  }

  const scan = (): void => {
    if (!enabled) return
    const list = adapter.getMessageElements?.() ?? []
    let lastAssistant: HTMLElement | null = null
    for (const item of list) {
      if (item.role === 'assistant') lastAssistant = item.element
    }
    const generating = adapter.isGenerating()
    for (const item of list) {
      const el = item.element
      // Already marked (collapsed OR user-expanded): never touch it again.
      if (el.hasAttribute(ATTR)) continue
      // Streaming protection: skip the newest assistant bubble mid-stream.
      if (generating && item.role === 'assistant' && el === lastAssistant) continue
      const text = el.innerText ?? el.textContent ?? ''
      const summary = getBridgeMessageSummary(text)
      if (summary === null) continue
      // ONLY set attributes on the bubble element itself — no child insertion.
      el.setAttribute(ROLE_ATTR, item.role)
      el.setAttribute(SUMMARY_ATTR, summary)
      el.setAttribute(ATTR, COLLAPSED)
      bindElement(el)
    }
  }

  const schedule = (): void => {
    if (timer !== null) return
    timer = setTimeout(() => {
      timer = null
      scan()
    }, 180)
  }

  const startObserver = (): void => {
    if (observer || typeof MutationObserver === 'undefined' || typeof document === 'undefined') return
    observer = new MutationObserver(() => schedule())
    observer.observe(document.body ?? document.documentElement, {
      childList: true,
      subtree: true,
      characterData: true,
    })
  }

  const setEnabled = (next: boolean): void => {
    enabled = next
    if (!enabled) {
      if (observer) {
        observer.disconnect()
        observer = null
      }
      if (timer !== null) {
        clearTimeout(timer)
        timer = null
      }
      unbindAll()
      clearAll()
      removeStyle()
      return
    }
    ensureStyle()
    startObserver()
    scan()
  }

  if (enabled) {
    startObserver()
    scan()
  }

  return {
    setEnabled,
    isEnabled: () => enabled,
    scan,
    dispose: () => {
      if (observer) {
        observer.disconnect()
        observer = null
      }
      if (timer !== null) {
        clearTimeout(timer)
        timer = null
      }
      unbindAll()
      clearAll()
      removeStyle()
    },
  }
}
