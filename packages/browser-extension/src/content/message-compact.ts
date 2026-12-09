/**
 * Minimal, zero-flicker CSS-only message compaction.
 *
 * We NEVER insert child nodes into a message bubble and NEVER touch the
 * `display` of any descendant. The only mutation is a single attribute on the
 * bubble element itself: `data-dsh-compact="collapsed"`, which a dedicated
 * <style> flattens with pure CSS.
 *
 * Hard rule (to defeat Angular/React re-render flicker): once a bubble already
 * carries a `data-dsh-compact` attribute, later scans NEVER change it again.
 * This makes the collapsed/expanded state stable and idempotent.
 *
 * isBridgeProtocolMessage() is pure and unit-testable.
 */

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
const STYLE_ID = 'dsh-compact-style'
const COLLAPSED = 'collapsed'
const EXPANDED = 'expanded'

const STYLE_TEXT =
  '[data-dsh-compact="collapsed"]{max-height:44px !important;overflow:hidden !important;' +
  'box-sizing:border-box !important;opacity:0.65 !important;cursor:pointer !important;' +
  'position:relative !important;border-radius:10px !important;}'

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

/** Create a compactor bound to a site adapter. */
export function createMessageCompactor(options: MessageCompactorOptions): MessageCompactorHandle {
  const adapter = options.adapter
  let enabled = options.enabled !== false
  let observer: MutationObserver | null = null
  let timer: ReturnType<typeof setTimeout> | null = null
  let clickBound = false

  ensureStyle()

  const clearAll = (): void => {
    if (typeof document === 'undefined') return
    document.querySelectorAll('[' + ATTR + ']').forEach((node) => node.removeAttribute(ATTR))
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
      if (!isBridgeProtocolMessage(text)) continue
      // ONLY set an attribute on the bubble element itself.
      el.setAttribute(ATTR, COLLAPSED)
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

  const onClick = (event: Event): void => {
    if (!enabled) return
    const target = event.target as Element | null
    const bubble = target?.closest?.('[' + ATTR + ']') as HTMLElement | null
    if (!bubble) return
    // Do not toggle while the user is selecting text.
    if (window.getSelection?.()?.toString()) return
    const current = bubble.getAttribute(ATTR)
    bubble.setAttribute(ATTR, current === COLLAPSED ? EXPANDED : COLLAPSED)
  }

  const bindClick = (): void => {
    if (clickBound || typeof document === 'undefined') return
    document.addEventListener('click', onClick, true)
    clickBound = true
  }
  const unbindClick = (): void => {
    if (!clickBound || typeof document === 'undefined') return
    document.removeEventListener('click', onClick, true)
    clickBound = false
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
      unbindClick()
      clearAll()
      removeStyle()
      return
    }
    ensureStyle()
    bindClick()
    startObserver()
    scan()
  }

  if (enabled) {
    bindClick()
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
      unbindClick()
      clearAll()
      removeStyle()
    },
  }
}
