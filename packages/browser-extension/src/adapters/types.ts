import type { SiteCapabilities, SiteId } from '@dsh-web-agent/protocol'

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
  /** Current text in the site prompt input (zero-width chars stripped, trimmed). */
  getInputText?(): string
  attachFiles?(files: File[]): Promise<boolean>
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
 * First element matching any selector (in order) that is actually visible.
 * Hidden/stale template buttons earlier in DOM order are skipped.
 */
export function queryFirstVisible<T extends Element = HTMLElement>(
  selectors: readonly string[],
  root: ParentNode = document,
): SelectorCandidateResult<T> | null {
  for (const selector of selectors) {
    for (const el of root.querySelectorAll<T>(selector)) {
      if (isElementVisible(el)) return { element: el, matchedSelector: selector }
    }
  }
  return null
}

/**
 * Normalize prompt text for read-back comparison: unify line endings, trim
 * trailing whitespace per line, and drop blank lines. Rich editors (Quill)
 * re-render paragraphs with different blank-line spacing than the source
 * text, so an exact string comparison would falsely reject a perfect fill
 * and fall through to a model-breaking textContent overwrite.
 */
export function normalizePromptText(value: string): string {
  return stripZeroWidth(value)
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.trimEnd())
    .filter((line) => line.length > 0)
    .join('\n')
    .trim()
}

/** Select all editor contents and delete them (best effort draft clearing). */
function clearEditorContents(el: HTMLElement): void {
  const selection = typeof window !== 'undefined' ? window.getSelection() : null
  if (!selection) return
  const range = document.createRange()
  range.selectNodeContents(el)
  selection.removeAllRanges()
  selection.addRange(range)
  document.execCommand('delete', false, undefined)
}

function editorMatches(el: HTMLElement, text: string): boolean {
  return normalizePromptText(readInputText(el)) === normalizePromptText(text)
}

/**
 * Restore a collapsed caret at the very start of the editor. Deleting a
 * full-contents selection leaves Quill's selection module dangling at a dead
 * range; without this the following insertText is mangled (multi-line fills
 * truncate to the first line).
 */
function restoreCaretToStart(el: HTMLElement): void {
  try {
    el.focus()
    const selection = typeof window !== 'undefined' ? window.getSelection() : null
    if (!selection) return
    const range = document.createRange()
    range.setStart(el, 0)
    range.collapse(true)
    selection.removeAllRanges()
    selection.addRange(range)
  } catch {
    // ignore: insertText will land wherever the selection is
  }
}

/**
 * Write text into a prompt element, keeping the editor's own document model
 * in sync. Mirrors the proven pre-R3 mechanism: focus + one whole-text
 * insertText. Draft clearing (select-all + delete) runs ONLY when the
 * editor is non-empty, and the caret is restored to the start afterwards —
 * an unconditional clear leaves Quill's selection broken and truncates
 * multi-line fills. Never dispatch bare Enter keydowns (Gemini sends on
 * Enter) and never overwrite a contenteditable via textContent (that
 * desyncs Quill's Delta model); textContent remains only for plain inputs.
 * A normalized read-back guards the result with one clear+retry.
 */
export async function setPromptText(el: HTMLElement, text: string): Promise<void> {
  el.focus()
  if (!el.isContentEditable) {
    el.textContent = text
    el.dispatchEvent(new InputEvent('input', { bubbles: true, data: text }))
    return
  }
  try {
    if (readInputText(el)) {
      clearEditorContents(el)
      restoreCaretToStart(el)
    }
    const ok = document.execCommand('insertText', false, text)
    if (ok) {
      el.dispatchEvent(new InputEvent('input', { bubbles: true, data: text }))
      if (editorMatches(el, text)) return
    }
    // One retry: clear whatever partial content landed, restore the caret,
    // and insert the whole text again.
    if (readInputText(el)) {
      clearEditorContents(el)
      restoreCaretToStart(el)
    }
    const retryOk = document.execCommand('insertText', false, text)
    if (retryOk) {
      el.dispatchEvent(new InputEvent('input', { bubbles: true, data: text }))
    }
  } catch {
    // Leave the editor as-is rather than breaking its internal model.
  }
}

/**
 * Attach local files to a site by writing them into the page's file input and
 * dispatching change, falling back to pasting/dropping a DataTransfer onto the
 * editor. Returns whether a delivery path was attempted.
 */
export async function attachFilesToSite(
  files: File[],
  promptSelectors: readonly string[],
): Promise<boolean> {
  if (files.length === 0) return true
  const dataTransfer = new DataTransfer()
  for (const file of files) dataTransfer.items.add(file)

  const input = document.querySelector<HTMLInputElement>('input[type="file"]')
  if (input) {
    try {
      input.files = dataTransfer.files
    } catch {
      // some sites wrap files in a read-only FileList; change still reaches listeners
    }
    input.dispatchEvent(new Event('change', { bubbles: true }))
    return true
  }

  const editor = queryFirst<HTMLElement>(promptSelectors)?.element
  if (!editor) return false
  editor.focus()
  let delivered = false
  try {
    const paste = new ClipboardEvent('paste', { bubbles: true, cancelable: true })
    Object.defineProperty(paste, 'clipboardData', { value: dataTransfer })
    editor.dispatchEvent(paste)
    delivered = true
  } catch {
    // ignore
  }
  try {
    const drop = new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer })
    editor.dispatchEvent(drop)
    delivered = true
  } catch {
    // ignore
  }
  return delivered
}

/** Remove zero-width characters and trim (pure; used by getInputText). */
export function stripZeroWidth(text: string): string {
  const raw = typeof text === 'string' ? text : ''
  return raw.replace(/[\u200B-\u200D\uFEFF]/g, '').trim()
}

/** Read the current prompt text from a textarea/input or contenteditable. */
export function readInputText(el: HTMLElement): string {
  let raw = ''
  if (el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement) {
    raw = el.value
  } else {
    raw = el.innerText ?? el.textContent ?? ''
  }
  return stripZeroWidth(raw)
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
