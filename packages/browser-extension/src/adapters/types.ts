import type { SiteCapabilities, SiteId, WebAttachment } from '@dsh-web-agent/protocol'

export interface LatestResponseSnapshot {
  readonly messageId: string
  readonly text: string
  readonly isComplete: boolean
}

export interface SelectorCandidateResult<T extends Element = HTMLElement> {
  readonly element: T
  readonly matchedSelector: string
}

/**
 * Uniform contract implemented by each supported AI web site (Gemini, ChatGPT,
 * DeepSeek, Claude, etc.). Keeps DOM specifics isolated from the WS bridge.
 */
export interface SiteAdapter {
  readonly id: SiteId
  readonly displayName: string
  readonly urlPatterns: readonly RegExp[]
  readonly capabilities: SiteCapabilities

  matchesUrl(url: string): boolean
  isLoggedIn(): boolean
  isGenerating(): boolean
  fillPrompt(text: string): Promise<void>
  attachFiles?(files: readonly WebAttachment[]): Promise<void>
  submit(): Promise<void>
  stop(): Promise<void>
  startNewChat(): Promise<void>
  readLatestResponse(): LatestResponseSnapshot | null
}

/**
 * Ordered multi-selector lookup helper (prefer semantic role/aria/data-testid
 * selectors before fragile class names).
 */
export function queryFirst<T extends Element = HTMLElement>(
  selectors: readonly string[],
  root: ParentNode = document,
): SelectorCandidateResult<T> | null {
  for (const selector of selectors) {
    const el = root.querySelector<T>(selector)
    if (el) {
      return { element: el, matchedSelector: selector }
    }
  }
  return null
}

/** True when the element is rendered (non-zero box, not display:none/hidden). */
export function isElementVisible(el: Element | null | undefined): boolean {
  if (!el) return false
  const rect = el.getBoundingClientRect()
  if (rect.width <= 0 || rect.height <= 0) return false
  const style = getComputedStyle(el)
  if (style.display === 'none' || style.visibility === 'hidden') return false
  return true
}

/**
 * Write text into a prompt element. For rich/contenteditable editors prefer
 * execCommand('insertText') so the framework's own state stays in sync;
 * otherwise fall back to textContent + a synthetic InputEvent.
 */
export async function setPromptText(el: HTMLElement, text: string): Promise<void> {
  el.focus()
  if (el.isContentEditable) {
    try {
      const ok = document.execCommand('insertText', false, text)
      if (ok) {
        el.dispatchEvent(new InputEvent('input', { bubbles: true, data: text }))
        return
      }
    } catch {
      // fall through to the textContent fallback
    }
  }
  el.textContent = text
  el.dispatchEvent(new InputEvent('input', { bubbles: true, data: text }))
}

function hashString(value: string): string {
  let hash = 5381
  for (let i = 0; i < value.length; i += 1) {
    hash = ((hash << 5) + hash + value.charCodeAt(i)) >>> 0
  }
  return hash.toString(36)
}

/**
 * Stable message identifier: prefer a DOM-provided id (data-message-id / id) on
 * the node or its nearest container; otherwise derive a hash from the message
 * prefix (stable while streaming) plus its index.
 */
export function stableMessageId(el: HTMLElement, index: number, prefix: string): string {
  const own = el.dataset?.messageId ?? el.id
  if (own) return own
  const container = el.closest('[data-message-id], [id]') as HTMLElement | null
  if (container) {
    const containerId = container.dataset?.messageId ?? container.id
    if (containerId) return containerId
  }
  const prefixText = (el.innerText ?? el.textContent ?? '').slice(0, 40)
  return `${prefix}-${hashString(prefixText)}-${index}`
}
