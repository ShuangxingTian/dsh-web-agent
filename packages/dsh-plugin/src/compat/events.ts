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

/** Extract assistant stream text, excluding reasoning/thinking chunks. */
export function assistantStreamText(event: DshSessionEventLike): string {
  const stream = event.data?.stream
  if (!Array.isArray(stream)) return ''
  const parts: string[] = []
  for (const chunk of stream) {
    if (typeof chunk?.text === 'string' && chunk.type !== 'reasoning' && chunk.type !== 'thinking') {
      parts.push(chunk.text)
    } else if (typeof chunk?.delta === 'string' && chunk.type !== 'reasoning' && chunk.type !== 'thinking') {
      parts.push(chunk.delta)
    }
  }
  return parts.join('')
}

/** Flatten content blocks; unknown / spilled blocks are JSON-stringified. */
export function flattenBlocks(blocks: readonly DshContentBlock[]): string {
  return blocks
    .map((block) => (typeof block.text === 'string' ? block.text : JSON.stringify(block)))
    .join('\n')
}

// ---------------------------------------------------------------------------
// Tools service
// ---------------------------------------------------------------------------
