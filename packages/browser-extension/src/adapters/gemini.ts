import type { LatestResponseSnapshot, SiteAdapter } from './types.js'
import { attachFilesToSite, isElementVisible, queryFirst, setPromptText, stableMessageId } from './types.js'

const PROMPT_SELECTORS = [
  'div.ql-editor[contenteditable="true"]',
  'rich-textarea [contenteditable="true"]',
  '[role="textbox"][contenteditable="true"]',
] as const

const SUBMIT_SELECTORS = [
  'button[aria-label*="Send"]',
  'button[aria-label*="发送"]',
  'button.send-button',
] as const

const STOP_SELECTORS = [
  'button[aria-label*="Stop"]',
  'button[aria-label*="停止"]',
  'button.stop-button',
] as const

const NEW_CHAT_SELECTORS = [
  'a[aria-label*="New chat"]',
  'a[aria-label*="发起新对话"]',
  'button[aria-label*="New chat"]',
] as const

const RESPONSE_SELECTORS = [
  'model-response .markdown',
  'message-content .markdown',
] as const

export const geminiAdapter: SiteAdapter = {
  id: 'gemini',
  displayName: 'Google Gemini',
  urlPatterns: [/^https:\/\/gemini\.google\.com(\/|$)/],
  capabilities: {
    fileUpload: true,
    stopGeneration: true,
    newChat: true,
  },

  matchesUrl(url: string): boolean {
    return this.urlPatterns.some((pattern) => pattern.test(url))
  },

  isLoggedIn(): boolean {
    return queryFirst(PROMPT_SELECTORS) !== null
  },

  isGenerating(): boolean {
    const match = queryFirst<HTMLButtonElement>(STOP_SELECTORS)
    return match !== null && isElementVisible(match.element)
  },

  async fillPrompt(text: string): Promise<void> {
    const match = queryFirst<HTMLElement>(PROMPT_SELECTORS)
    if (!match) {
      throw new Error('SELECTOR_BROKEN: Gemini prompt input not found')
    }
    await setPromptText(match.element, text)
  },

  async attachFiles(files: File[]): Promise<boolean> {
    return attachFilesToSite(files, PROMPT_SELECTORS)
  },

  async submit(): Promise<void> {
    const match = queryFirst<HTMLButtonElement>(SUBMIT_SELECTORS)
    if (!match) {
      throw new Error('SELECTOR_BROKEN: Gemini send button not found')
    }
    match.element.click()
  },

  async stop(): Promise<void> {
    const match = queryFirst<HTMLButtonElement>(STOP_SELECTORS)
    match?.element.click()
  },

  async startNewChat(): Promise<void> {
    const match = queryFirst<HTMLElement>(NEW_CHAT_SELECTORS)
    if (!match) {
      throw new Error('SELECTOR_BROKEN: Gemini new chat button not found')
    }
    match.element.click()
  },

  getMessageElements(): { element: HTMLElement; role: 'user' | 'assistant' }[] {
    const out: { element: HTMLElement; role: 'user' | 'assistant' }[] = []
    for (const el of document.querySelectorAll<HTMLElement>('model-response')) {
      out.push({ element: el, role: 'assistant' })
    }
    for (const el of document.querySelectorAll<HTMLElement>('user-query, .user-query-container')) {
      out.push({ element: el, role: 'user' })
    }
    return out
  },

  readLatestResponse(): LatestResponseSnapshot | null {
    for (const selector of RESPONSE_SELECTORS) {
      const nodes = document.querySelectorAll<HTMLElement>(selector)
      if (nodes.length === 0) continue
      const last = nodes[nodes.length - 1]
      return {
        messageId: stableMessageId(last, nodes.length, 'gemini-msg'),
        text: (last.innerText ?? last.textContent ?? '').trim(),
        isComplete: !this.isGenerating(),
      }
    }
    return null
  },
}
