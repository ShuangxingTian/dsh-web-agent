import assert from 'node:assert/strict'
import test from 'node:test'
import {
  formatCompactToolSignature,
  buildInitToolsPrompt,
} from '../dist/content/prompt-builder.js'

function makeVerboseTool(name) {
  const properties = {}
  const required = []
  for (let i = 0; i < 12; i++) {
    properties[`argument_number_${i}`] = {
      type: i % 3 === 0 ? 'array' : 'string',
      description: `A fairly verbose description for argument number ${i} that makes the raw JSON schema dump large and token hungry.`,
      ...(i % 3 === 0 ? { items: { type: 'string' } } : {}),
    }
    if (i % 2 === 0) required.push(`argument_number_${i}`)
  }
  return {
    name,
    description:
      'This is the first sentence describing the tool in detail. This second sentence must be dropped because only the first sentence is kept in the compact signature, and it is intentionally long enough to prove the point clearly.',
    parameters: { type: 'object', properties, required },
  }
}

test('formatCompactToolSignature renders required/optional/enum/array markers', () => {
  const tool = {
    name: 'read',
    description: 'Read a file from the workspace. Returns text content.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        mode: { type: 'string', enum: ['text', 'binary'] },
        tags: { type: 'array', items: { type: 'string' } },
      },
      required: ['path'],
    },
  }
  const sig = formatCompactToolSignature(tool)
  assert.match(sig, /^- read\(/)
  assert.match(sig, /path\*: string/)
  assert.match(sig, /mode\?: 'text'\|'binary'/)
  assert.match(sig, /tags\?: string\[\]/)
  assert.match(sig, / — /)
  assert.ok(!sig.includes('Returns text content'), 'only the first sentence should be kept')
  assert.ok(sig.length < 160, `signature should be compact, got ${sig.length}`)
})

test('buildInitToolsPrompt keeps only compact signatures and is far shorter than raw JSON Schema', () => {
  const tools = [makeVerboseTool('alpha'), makeVerboseTool('beta')]
  const prompt = buildInitToolsPrompt(tools)
  const raw = JSON.stringify(tools, null, 2)
  assert.match(prompt, /"dsh_action":"call"/)
  assert.match(prompt, /read \/ write \/ edit \/ glob \/ grep/)
  assert.match(prompt, /terminal_\*/)
  assert.match(prompt, /^- alpha\(/m)
  assert.match(prompt, /^- beta\(/m)
  assert.ok(
    prompt.length * 2 < raw.length,
    `prompt (${prompt.length}) should be far shorter than raw schema (${raw.length})`,
  )
})

test('description is truncated to at most 100 characters', () => {
  const tool = {
    name: 'long',
    description: 'x'.repeat(400),
    parameters: { type: 'object', properties: {} },
  }
  const sig = formatCompactToolSignature(tool)
  const desc = sig.split(' — ')[1] ?? ''
  assert.ok(desc.length <= 100, `desc length ${desc.length} should be <= 100`)
})
