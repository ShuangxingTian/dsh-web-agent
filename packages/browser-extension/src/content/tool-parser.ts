/**
 * Parses DSH tool-call blocks out of webpage AI output (markdown fences or the
 * rendered text where Gemini/ChatGPT strip the backticks) and formats tool
 * results back into a ```json block the web AI can read.
 */

import type { ToolCallResult } from '@dsh-web-agent/protocol'

export interface ParsedWebToolCall {
  readonly name: string
  readonly purpose?: string
  readonly arguments: Record<string, unknown>
}

const JSON_FENCE_RE = /```json\s*([\s\S]*?)```/g

/**
 * Scans text for balanced top-level `{ ... }` spans, tracking JSON strings and
 * escapes so braces inside string literals do not break the match.
 */
export function extractBalancedJsonObjects(text: string): string[] {
  const out: string[] = []
  let depth = 0
  let start = -1
  let inString = false
  let escaped = false

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (inString) {
      if (escaped) {
        escaped = false
      } else if (ch === '\\') {
        escaped = true
      } else if (ch === '"') {
        inString = false
      }
      continue
    }
    if (ch === '"') {
      inString = true
      continue
    }
    if (ch === '{') {
      if (depth === 0) start = i
      depth += 1
    } else if (ch === '}') {
      if (depth > 0) {
        depth -= 1
        if (depth === 0 && start >= 0) {
          out.push(text.slice(start, i + 1))
          start = -1
        }
      }
    }
  }
  return out
}

function tryParseToolCallCandidate(raw: string): ParsedWebToolCall | null {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>
    if (
      (parsed.dsh_action === 'call' || parsed.mcp_action === 'call') &&
      typeof parsed.name === 'string'
    ) {
      return {
        name: parsed.name,
        purpose: typeof parsed.purpose === 'string' ? parsed.purpose : undefined,
        arguments:
          parsed.arguments && typeof parsed.arguments === 'object' && !Array.isArray(parsed.arguments)
            ? (parsed.arguments as Record<string, unknown>)
            : {},
      }
    }
  } catch {
    // ignore non-JSON or malformed blocks
  }
  return null
}

/**
 * Extracts structured DSH tool calls from either raw markdown ```json fences
 * or rendered DOM innerText (where Gemini/ChatGPT strip backticks).
 */
export function parseToolCallsFromText(text: string): ParsedWebToolCall[] {
  const calls: ParsedWebToolCall[] = []
  let match: RegExpExecArray | null
  JSON_FENCE_RE.lastIndex = 0
  while ((match = JSON_FENCE_RE.exec(text)) !== null) {
    const parsed = tryParseToolCallCandidate(match[1])
    if (parsed) calls.push(parsed)
  }
  if (calls.length > 0) return calls

  for (const candidate of extractBalancedJsonObjects(text)) {
    if (!candidate.includes('"dsh_action"') && !candidate.includes('"mcp_action"')) continue
    const parsed = tryParseToolCallCandidate(candidate)
    if (parsed) calls.push(parsed)
  }
  return calls
}

/** Format one or more tool results as ```json result blocks for the web AI. */
export function formatToolResultsForWeb(results: readonly ToolCallResult[]): string {
  return results
    .map((r) =>
      [
        '```json',
        JSON.stringify(
          {
            dsh_action: 'result',
            callId: r.callId,
            status: r.isError ? 'error' : 'success',
            output: r.content,
            ...(r.truncated ? { truncated: true, spillPath: r.spillPath } : {}),
            ...(r.contextUpdate ? { contextUpdate: r.contextUpdate } : {}),
          },
          null,
          2,
        ),
        '```',
      ].join('\n'),
    )
    .join('\n\n')
}
