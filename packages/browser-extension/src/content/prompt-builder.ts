/**
 * Builds the compact tool-injection prompt for webpage AIs. Instead of dumping
 * the full JSON Schema (verbose, token-hungry and hard for smaller models to
 * follow), it renders a single-line signature per tool:
 *
 *   - name(arg1*: string, arg2?: 'a'|'b') — short description
 *
 * where `*` marks a required argument, `?` an optional one, arrays render as
 * `type[]`, enums as `'a'|'b'`, and the description is the first sentence
 * truncated to 100 characters.
 */

import type { ExposedToolSchema } from '@dsh-web-agent/protocol'

const MAX_DESC_CHARS = 100

function quoteEnumValue(value: unknown): string {
  return `'${String(value)}'`
}

function compactType(schema: Record<string, unknown> | undefined): string {
  if (!schema || typeof schema !== 'object') return 'any'

  if (Array.isArray(schema.enum) && schema.enum.length > 0) {
    return schema.enum.map(quoteEnumValue).join('|')
  }

  const type = schema.type
  if (Array.isArray(type)) {
    const parts = type
      .filter((entry): entry is string => typeof entry === 'string')
      .map((entry) => primitiveType(entry, schema))
    return parts.length > 0 ? parts.join('|') : 'any'
  }
  if (typeof type === 'string') return primitiveType(type, schema)
  if (schema.properties && typeof schema.properties === 'object') return 'object'
  return 'any'
}

function primitiveType(type: string, schema: Record<string, unknown>): string {
  if (type === 'array') {
    const items = schema.items as Record<string, unknown> | undefined
    return `${compactType(items)}[]`
  }
  return type
}

/** First sentence of a description, whitespace-collapsed and capped at 100 chars. */
function firstSentence(text: string): string {
  if (!text) return ''
  const normalized = text.replace(/\s+/g, ' ').trim()
  if (!normalized) return ''
  const match = normalized.match(/^[\s\S]*?[。！？.!?]/)
  let sentence = (match ? match[0] : normalized).trim()
  if (!sentence) sentence = normalized
  if (sentence.length > MAX_DESC_CHARS) {
    sentence = `${sentence.slice(0, MAX_DESC_CHARS - 1)}…`
  }
  return sentence
}

/** Render a single tool as a compact one-line signature. */
export function formatCompactToolSignature(tool: ExposedToolSchema): string {
  const params =
    tool.parameters && typeof tool.parameters === 'object'
      ? (tool.parameters as Record<string, unknown>)
      : {}
  const properties =
    params.properties && typeof params.properties === 'object'
      ? (params.properties as Record<string, unknown>)
      : {}
  const required = new Set(
    Array.isArray(params.required)
      ? params.required.filter((entry): entry is string => typeof entry === 'string')
      : [],
  )

  const args = Object.keys(properties)
    .map((key) => {
      const propSchema = properties[key] as Record<string, unknown> | undefined
      const marker = required.has(key) ? '*' : '?'
      return `${key}${marker}: ${compactType(propSchema)}`
    })
    .join(', ')

  const head = `- ${tool.name}(${args})`
  const desc = firstSentence(tool.description)
  return desc ? `${head} — ${desc}` : head
}

/** Build the full compact initialization prompt for the provided tools. */
export function buildInitToolsPrompt(tools: readonly ExposedToolSchema[]): string {
  const signatures = tools.map(formatCompactToolSignature).join('\n')
  return [
    '# DSH Web Agent Tools',
    '',
    'Call a local tool with exactly one ```json block per call:',
    '```json',
    '{"dsh_action":"call","name":"tool_name","purpose":"short reason","arguments":{}}',
    '```',
    '',
    '- One block per tool call; do not put questions or prose in the same turn as a tool call.',
    '- Never invent or guess tools that are not listed below.',
    '- File operations: use read / write / edit / glob / grep.',
    '- Commands: use terminal_*.',
    '- Complex multi-step work or subagent delegation: call dsh_delegate so the DSH main model orchestrates (and spawns subagents if needed) and returns the final answer.',
    '',
    'Available tools:',
    signatures,
  ].join('\n')
}
