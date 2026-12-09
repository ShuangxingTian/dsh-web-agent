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
 * renders "‹ <summary>" as a native single-line row, so a folded bubble is never
 * blank. Being CSS-generated it adds ZERO child nodes.
 *
 * Hard rule (to defeat Angular/React re-render flicker): once a bubble already
 * carries a `data-dsh-compact` attribute, later scans NEVER change it again.
 *
 * getBridgeMessageSummary() / classifyBridgeMessage() / isBridgeProtocolMessage()
 * are pure and unit-testable. The classifier uses a regex fallback so it still
 * recognizes Gemini-truncated user-query bubbles (no closing "}").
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

export type BridgeMessageKind = 'call' | 'result' | 'inject'

export interface BridgeMessageClassification {
  readonly kind: BridgeMessageKind
  readonly name?: string
  readonly status?: 'success' | 'error'
  /** Pre-formatted size of a tool result, e.g. "1.8KB" (absent when unknown/truncated). */
  readonly size?: string
  /** Non-empty user prose preceding the fenced json block (>2 chars). */
  readonly userPrefix?: string
}

export interface BridgeSummaryContext {
  /** Short title of the immediately preceding assistant bubble. */
  readonly previousAssistantTitle?: string
  /** When true, pure tool-result bubbles associate the previous assistant title. */
  readonly association?: boolean
}

const ATTR = 'data-dsh-compact'
const ROLE_ATTR = 'data-dsh-role'
const SUMMARY_ATTR = 'data-dsh-summary'
const STYLE_ID = 'dsh-compact-style'
const COLLAPSED = 'collapsed'
const EXPANDED = 'expanded'
const MAX_TEXT = 26

const STYLE_TEXT = [
  // --- user (tool result / injected prompt): native "summary  ›" single line ---
  '[data-dsh-role="user"][data-dsh-compact="collapsed"]{display:block !important;box-sizing:border-box !important;' +
    'height:36px !important;max-height:36px !important;overflow:hidden !important;cursor:pointer !important;position:relative !important;}',
  '[data-dsh-role="user"][data-dsh-compact="collapsed"]::before{content:attr(data-dsh-summary) "  ›";' +
    'display:block !important;height:36px;padding:0 4px;font-size:14px;line-height:36px;text-align:left;' +
    'color:currentColor;opacity:0.65;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}',
  // --- user expanded: summary row + fully visible original bubble ---
  '[data-dsh-role="user"][data-dsh-compact="expanded"]{max-height:none !important;overflow:visible !important;box-sizing:border-box !important;}',
  '[data-dsh-role="user"][data-dsh-compact="expanded"]::before{content:attr(data-dsh-summary) "  ⌄";' +
    'display:block !important;height:32px;padding:0 4px;font-size:14px;line-height:32px;text-align:left;' +
    'color:currentColor;opacity:0.65;cursor:pointer;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}',
  // --- assistant (tool call): native Gemini single line, no badge ---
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

function collapseWhitespace(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

function truncate(text: string, max = MAX_TEXT): string {
  const normalized = collapseWhitespace(text)
  return normalized.length > max ? normalized.slice(0, max - 1) + '…' : normalized
}

/** Non-empty user prose (>2 chars) before the first fenced json / '{'. */
function extractUserPrefix(raw: string): string | undefined {
  const fence = raw.indexOf('```')
  const brace = raw.indexOf('{')
  const candidates = [fence, brace].filter((i) => i >= 0)
  if (candidates.length === 0) return undefined
  const cut = Math.min(...candidates)
  const prefix = collapseWhitespace(raw.slice(0, cut))
  return prefix.length > 2 ? prefix : undefined
}

/**
 * Classify one bridge-protocol message. Uses parsed JSON when available and a
 * regex fallback for Gemini-truncated bubbles (which omit the closing "}").
 */
export function classifyBridgeMessage(text: string): BridgeMessageClassification | null {
  const raw = typeof text === 'string' ? text : ''
  if (!raw) return null
  if (raw.trim().startsWith('# DSH Web Agent') && raw.includes('dsh_action')) {
    return { kind: 'inject' }
  }

  const objects = parseObjects(raw)
  const callObj = objects.find((obj) => obj.dsh_action === 'call')
  const resultObj = objects.find((obj) => obj.dsh_action === 'result')
  const hasResult = resultObj !== undefined || /"dsh_action"\s*:\s*"result"/.test(raw)
  const hasCall = callObj !== undefined || /"dsh_action"\s*:\s*"call"/.test(raw)

  const prefix = extractUserPrefix(raw)

  if (hasResult) {
    const isError = resultObj?.status === 'error' || /"status"\s*:\s*"error"/.test(raw)
    const classification: { kind: BridgeMessageKind; status: 'success' | 'error'; size?: string; userPrefix?: string } = {
      kind: 'result',
      status: isError ? 'error' : 'success',
    }
    if (!isError && resultObj !== undefined && resultObj.output !== undefined) {
      classification.size = formatBytes(resultObj.output)
    }
    if (prefix !== undefined) classification.userPrefix = prefix
    return classification
  }
  if (hasCall) {
    const name = callObj && typeof callObj.name === 'string' && callObj.name ? callObj.name : '工具'
    return prefix !== undefined ? { kind: 'call', name, userPrefix: prefix } : { kind: 'call', name }
  }
  return null
}

/**
 * Summarize one bridge-protocol message as a native single-line label.
 *
 *   - injected prompt : "已注入 DSH 工具与上下文"
 *   - tool call       : "调用 <name>" (fallback "调用 工具")
 *   - tool result     : mix-suffix "你问：…（含回填）"; associated "「<prev>」结果";
 *                       otherwise "工具结果回填（成功 · 1.8KB）" / "（失败）"
 *   - anything else   : null
 */
export function getBridgeMessageSummary(text: string, context?: BridgeSummaryContext): string | null {
  const c = classifyBridgeMessage(text)
  if (!c) return null
  if (c.kind === 'inject') return '已注入 DSH 工具与上下文'
  if (c.kind === 'call') return '调用 ' + (c.name ?? '工具')
  // result
  if (c.userPrefix !== undefined) return '你问：' + truncate(c.userPrefix) + '（含回填）'
  if (context?.association === true) {
    if (context.previousAssistantTitle) return '「' + truncate(context.previousAssistantTitle) + '」结果'
    return '工具结果回填'
  }
  if (c.status === 'error') return '工具结果回填（失败）'
  if (c.size !== undefined) return '工具结果回填（成功 · ' + c.size + '）'
  return '工具结果回填（成功）'
}

/** Backwards-compatible predicate. */
export function isBridgeProtocolMessage(text: string): boolean {
  return classifyBridgeMessage(text) !== null
}

/** Short title of an assistant bubble: purpose > task > tool name > first line. */
export function assistantTitleFromText(text: string): string | undefined {
  const objects = parseObjects(text)
  for (const obj of objects) {
    if (obj.dsh_action !== 'call') continue
    if (typeof obj.purpose === 'string' && obj.purpose.trim()) return truncate(obj.purpose)
    const args = obj.arguments as Record<string, unknown> | undefined
    if (args && typeof args.task === 'string' && args.task.trim()) return truncate(args.task)
    if (typeof obj.name === 'string' && obj.name.trim()) return truncate(obj.name)
  }
  const cls = classifyBridgeMessage(text)
  if (cls?.kind === 'call' && cls.name) return truncate(cls.name)
  const firstLine = text.split('\n').map((line) => line.trim()).find((line) => line.length > 0 && !line.startsWith('```'))
  if (firstLine) return truncate(firstLine)
  return undefined
}

/** Minimal DOM node shape used for pure unit tests of nesting/order. */
export interface DomElementLike {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  contains(other: any): boolean
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  compareDocumentPosition(other: any): number
}

/** Keep only outermost elements (drop nested children) and return DOM order. */
export function orderOutermostElements<T extends { readonly element: DomElementLike }>(
  input: readonly T[],
): T[] {
  const items = [...input]
  const outermost = items.filter(
    (item) => !items.some((other) => other !== item && other.element.contains(item.element)),
  )
  outermost.sort((a, b) => {
    const pos = a.element.compareDocumentPosition(b.element)
    if ((pos & 4) !== 0) return -1 // DOCUMENT_POSITION_FOLLOWING
    if ((pos & 2) !== 0) return 1 // DOCUMENT_POSITION_PRECEDING
    return 0
  })
  return outermost
}

export interface SequenceItem {
  readonly role: 'user' | 'assistant'
  readonly text: string
}

export interface CompactionPlanEntry {
  readonly role: 'user' | 'assistant'
  readonly summary: string
}

/**
 * Pure compaction plan over a DOM-ordered message sequence. User result bubbles
 * associate the assistant title that is nearest ABOVE them (never below), and
 * assistant tool-call bubbles get a call summary. Ordinary bubbles plan null.
 */
export function planCompactionSummaries(
  items: readonly SequenceItem[],
): (CompactionPlanEntry | null)[] {
  let lastAssistantTitle: string | undefined
  return items.map((item) => {
    if (item.role === 'assistant') {
      const title = assistantTitleFromText(item.text)
      if (title) lastAssistantTitle = title
      const cls = classifyBridgeMessage(item.text)
      if (!cls || cls.kind !== 'call') return null
      return { role: 'assistant', summary: getBridgeMessageSummary(item.text) ?? '调用 工具' }
    }
    const summary = getBridgeMessageSummary(item.text, {
      association: true,
      ...(lastAssistantTitle ? { previousAssistantTitle: lastAssistantTitle } : {}),
    })
    return summary === null ? null : { role: 'user', summary }
  })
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

/** Pixels from the top of an expanded bubble that count as the summary row. */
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
      if (offsetY <= EXPANDED_TOP_ROW_PX) bubble.setAttribute(ATTR, COLLAPSED)
    }
  }

  const bindElement = (el: HTMLElement): void => {
    if (boundElements.has(el)) return
    el.addEventListener('click', onClick, { capture: true })
    boundElements.add(el)
  }

  const unbindAll = (): void => {
    for (const el of boundElements) el.removeEventListener('click', onClick, { capture: true })
    boundElements.clear()
  }

  const mark = (el: HTMLElement, role: 'user' | 'assistant', summary: string): void => {
    el.setAttribute(ROLE_ATTR, role)
    el.setAttribute(SUMMARY_ATTR, summary)
    el.setAttribute(ATTR, COLLAPSED)
    bindElement(el)
  }

  const scan = (): void => {
    if (!enabled) return
    const list = orderOutermostElements(adapter.getMessageElements?.() ?? [])
    let lastAssistant: HTMLElement | null = null
    for (const item of list) {
      if (item.role === 'assistant') lastAssistant = item.element
    }
    const generating = adapter.isGenerating()
    const plans = planCompactionSummaries(
      list.map((item) => ({
        role: item.role,
        text: item.element.innerText ?? item.element.textContent ?? '',
      })),
    )
    for (let i = 0; i < list.length; i += 1) {
      const el = list[i].element
      const plan = plans[i]
      if (!plan) continue
      if (el.hasAttribute(ATTR)) continue
      if (plan.role === 'assistant' && generating && el === lastAssistant) continue
      mark(el, plan.role, plan.summary)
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
