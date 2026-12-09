import type { LatestResponseSnapshot, SiteAdapter } from './types.js'
import { attachFilesToSite, isElementVisible, queryFirst, readInputText, setPromptText, stableMessageId } from './types.js'

const PROMPT_SELECTORS = [
  '#prompt-textarea',
  'div[contenteditable="true"][data-id="root"]',
  '[role="textbox"][contenteditable="true"]',
] as const

const SUBMIT_SELECTORS = [
  'button[data-testid="send-button"]',
  'button[aria-label*="Send"]',
] as const

const STOP_SELECTORS = [
  'button[data-testid="stop-button"]',
  'button[aria-label*="Stop"]',
] as const

const NEW_CHAT_SELECTORS = [
  'a[data-testid="create-new-chat-button"]',
  'button[aria-label*="New chat"]',
] as const

const RESPONSE_SELECTORS = [
  '[data-message-author-role="assistant"] .markdown',
  'article[data-testid^="conversation-turn-"] .markdown',
] as const

export const chatgptAdapter: SiteAdapter = {
  id: 'chatgpt',
  displayName: 'ChatGPT',
  urlPatterns: [/^https:\/\/chatgpt\.com(\/|$)/],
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
    const match = queryFirst<HTMLElement>(PROMPT_SELECTORS)
    if (!match) throw new Error('SELECTOR_BROKEN: ChatGPT prompt input not found')
    await setPromptText(match.element, text)
  },

  getInputText(): string {
    const match = queryFirst<HTMLElement>(PROMPT_SELECTORS)
    return match ? readInputText(match.element) : ''
  },

  async attachFiles(files: File[]): Promise<boolean> {
    return attachFilesToSite(files, PROMPT_SELECTORS)
  },

  async submit(): Promise<void> {
    const match = queryFirst<HTMLButtonElement>(SUBMIT_SELECTORS)
    if (!match) throw new Error('SELECTOR_BROKEN: ChatGPT send button not found')
    match.element.click()
  },

  async stop(): Promise<void> {
    queryFirst<HTMLButtonElement>(STOP_SELECTORS)?.element.click()
  },

  async startNewChat(): Promise<void> {
    const match = queryFirst<HTMLElement>(NEW_CHAT_SELECTORS)
    if (!match) throw new Error('SELECTOR_BROKEN: ChatGPT new chat button not found')
    match.element.click()
  },


  readLatestResponse(): LatestResponseSnapshot | null {
    for (const selector of RESPONSE_SELECTORS) {
      const nodes = document.querySelectorAll<HTMLElement>(selector)
      if (nodes.length === 0) continue
      const last = nodes[nodes.length - 1]
      return {
        messageId: stableMessageId(last, nodes.length, 'chatgpt-msg'),
        text: (last.innerText ?? last.textContent ?? '').trim(),
        isComplete: !this.isGenerating(),
      }
    }
    return null
  },
}
