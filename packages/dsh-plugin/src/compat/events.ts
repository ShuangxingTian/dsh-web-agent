/** Session-event subscription and assistant-content extraction helpers. */

import type {
  DshAgent,
  DshContentBlock,
  DshSessionEventLike,
} from './types.js'

export function subscribeSessionEvents(
  agent: DshAgent,
  listener: (event: DshSessionEventLike) => void,
): () => void {
  const on = agent.ctx?.on
  if (typeof on !== 'function') return () => {}
  try {
    const unsubscribe = on('session/event', (session: unknown, event: unknown) => {
      if (agent.session && session !== agent.session) return
      listener(event as DshSessionEventLike)
    })
    return typeof unsubscribe === 'function' ? unsubscribe : () => {}
  } catch {
    return () => {}
  }
}

export function isAssistantEvent(event: DshSessionEventLike): boolean {
  return event.type === 'assistant/message' || event.type === 'assistant/attempt'
}

export function assistantMessageBlocks(
  event: DshSessionEventLike,
): readonly DshContentBlock[] | undefined {
  const blocks = event.data?.message?.content
  return Array.isArray(blocks) && blocks.length > 0 ? blocks : undefined
}

/**
 * Extract assistant stream text, excluding reasoning/thinking chunks.
 * Mirrors host `joinAssistantStreamText` (rc.5): `text-chunks` records join
 * their `texts[]`, `chunk` records contribute only `text-delta` payloads.
 * Legacy flat `{ type, text | delta }` chunks from older hosts are tolerated.
 */
export function assistantStreamText(event: DshSessionEventLike): string {
  const stream = event.data?.stream
  if (!Array.isArray(stream)) return ''
  const parts: string[] = []
  for (const record of stream) {
    if (record.type === 'text-chunks') {
      if (Array.isArray(record.texts)) parts.push(record.texts.join(''))
      continue
    }
    if (record.type === 'chunk') {
      if (record.chunk?.type === 'text-delta' && typeof record.chunk.text === 'string') {
        parts.push(record.chunk.text)
      }
      continue
    }
    // Legacy flat chunks (pre-rc.5).
    if (record.type === 'reasoning' || record.type === 'thinking' || record.type === 'reasoning-chunks') continue
    if (typeof record.text === 'string') parts.push(record.text)
    else if (typeof record.delta === 'string') parts.push(record.delta)
  }
  return parts.join('')
}

/** Flatten content blocks; unknown / spilled blocks are JSON-stringified. */
export function flattenBlocks(blocks: readonly DshContentBlock[]): string {
  return blocks
    .map((block) => (typeof block.text === 'string' ? block.text : JSON.stringify(block)))
    .join('\n')
}

/**
 * Unified visible-text extraction for assistant content blocks (the single
 * projection used by both session and isolated delegation paths):
 * reasoning/thinking blocks are strictly excluded; `type === 'text'` blocks
 * win when present; otherwise other non-reasoning blocks are flattened;
 * reasoning-only output yields '' (never leaked downstream).
 */
/** Internal, non-user-visible block types that must never be projected as answer text. */
const INTERNAL_BLOCK_TYPES = new Set(['reasoning', 'thinking', 'tool-call', 'tool_use', 'tool-result', 'tool_result'])

export function extractVisibleAssistantText(blocks: readonly DshContentBlock[]): string {
  const textBlocks = blocks.filter((b) => b.type === 'text' && typeof b.text === 'string')
  if (textBlocks.length > 0) return flattenBlocks(textBlocks).trim()
  const visible = blocks.filter((b) => !INTERNAL_BLOCK_TYPES.has(b.type) && typeof b.text === 'string')
  if (visible.length === 0) return ''
  return flattenBlocks(visible).trim()
}
