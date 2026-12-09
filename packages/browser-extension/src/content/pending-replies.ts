/**
 * Pure helpers for deferring tool-result autofill while the user is typing.
 * Kept free of DOM/chrome so they are unit-testable.
 */

import { stripZeroWidth } from '../adapters/types.js'

/** True when the prompt input has real content (ignoring zero-width chars). */
export function shouldDeferReply(inputText: string): boolean {
  return stripZeroWidth(inputText).length > 0
}

/** A parked reply keyed by the chat path it was produced in. */
export interface PendingReplyLike {
  readonly originPathname: string
}

/** Split parked replies into those still valid for the current chat vs dropped. */
export function splitFlushable<T extends PendingReplyLike>(
  items: readonly T[],
  currentPathname: string,
): { eligible: T[]; dropped: number } {
  const eligible = items.filter((item) => item.originPathname === currentPathname)
  return { eligible, dropped: items.length - eligible.length }
}

/** Merge several formatted replies into one message body. */
export function mergeReplyTexts(texts: readonly string[]): string {
  return texts.join('\n\n')
}
