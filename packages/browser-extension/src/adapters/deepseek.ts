import type { LatestResponseSnapshot, SiteAdapter } from './types.js'
import { attachFilesToSite, isElementVisible, queryFirst, setPromptText, stableMessageId } from './types.js'

const PROMPT_SELECTORS = [
  'textarea#chat-input',
  'textarea[placeholder]',
  '[role="textbox"][contenteditable="true"]',
] as const

const SUBMIT_SELECTORS = [
  'div[role="button"][aria-disabled="false"]',
  'button[aria-label*="Send"]',
  'button[aria-label*="发送"]',
] as const

const STOP_SELECTORS = [
  'button[aria-label*="Stop"]',
  'button[aria-label*="停止"]',
] as const

const NEW_CHAT_SELECTORS = [
  'a[href="/"]',
  'button[aria-label*="New chat"]',
  'button[aria-label*="开启新对话"]',
] as const

const RESPONSE_SELECTORS = [
  '.ds-markdown',
  '[class*="markdown"]',
] as const

export const deepseekAdapter: SiteAdapter = {
  id: 'deepseek',
  displayName: 'DeepSeek Web',
  urlPatterns: [/^https:\/\/chat\.deepseek\.com(\/|$)/],
  capabilities: {
    fileUpload: true,
    stopGeneration: true,
    newChat: true,
  },

  matchesUrl(url: string): boolean {
    return this.urlPatterns.some((p) => p.test(url))
  },

  isLoggedIn(): boolean {
    return queryFirst(PROMPT_SELECTORS) !== null
  },

  isGenerating(): boolean {
    const match = queryFirst<HTMLButtonElement>(STOP_SELECTORS)
    return match !== null && isElementVisible(match.element)
  },

  async fillPrompt(text: string): Promise<void> {
    const match = queryFirst<HTMLTextAreaElement | HTMLElement>(PROMPT_SELECTORS)
    if (!match) throw new Error('SELECTOR_BROKEN: DeepSeek prompt input not found')
    const el = match.element
    if (el instanceof HTMLTextAreaElement) {
      el.focus()
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set
      if (setter) setter.call(el, text)
      else el.value = text
      el.dispatchEvent(new Event('input', { bubbles: true }))
    } else {
      await setPromptText(el, text)
    }
  },

  async attachFiles(files: File[]): Promise<boolean> {
    return attachFilesToSite(files, PROMPT_SELECTORS)
  },

  async submit(): Promise<void> {
    const match = queryFirst<HTMLElement>(SUBMIT_SELECTORS)
    if (!match) throw new Error('SELECTOR_BROKEN: DeepSeek send button not found')
    match.element.click()
  },

  async stop(): Promise<void> {
    queryFirst<HTMLElement>(STOP_SELECTORS)?.element.click()
  },

  async startNewChat(): Promise<void> {
    const match = queryFirst<HTMLElement>(NEW_CHAT_SELECTORS)
    if (!match) throw new Error('SELECTOR_BROKEN: DeepSeek new chat button not found')
    match.element.click()
  },

  getMessageElements(): { element: HTMLElement; role: 'user' | 'assistant' }[] {
    const out: { element: HTMLElement; role: 'user' | 'assistant' }[] = []
    for (const el of document.querySelectorAll<HTMLElement>('.ds-markdown')) {
      out.push({ element: el, role: 'assistant' })
    }
    for (const el of document.querySelectorAll<HTMLElement>('.ds-user-message, [data-role="user"]')) {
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
        messageId: stableMessageId(last, nodes.length, 'deepseek-msg'),
        text: (last.innerText ?? last.textContent ?? '').trim(),
        isComplete: !this.isGenerating(),
      }
    }
    return null
  },
}
