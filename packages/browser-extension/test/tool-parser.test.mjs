import assert from 'node:assert/strict'
import test from 'node:test'
import {
  extractBalancedJsonObjects,
  parseToolCallsFromText,
  formatToolResultsForWeb,
} from '../dist/content/tool-parser.js'

test('extracts a fenced ```json tool call', () => {
  const text =
    'Sure, here you go:\n```json\n{"dsh_action":"call","name":"read","purpose":"read a file","arguments":{"path":"a.md"}}\n```\nDone.'
  const calls = parseToolCallsFromText(text)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].name, 'read')
  assert.equal(calls[0].purpose, 'read a file')
  assert.deepEqual(calls[0].arguments, { path: 'a.md' })
})

test('parses Gemini rendered text where backticks are stripped', () => {
  const text = [
    'Here is the call',
    '{',
    '  "dsh_action": "call",',
    '  "name": "grep",',
    '  "arguments": { "pattern": "needle", "path": "src" }',
    '}',
    'and that should do it.',
  ].join('\n')
  const calls = parseToolCallsFromText(text)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].name, 'grep')
  assert.deepEqual(calls[0].arguments, { pattern: 'needle', path: 'src' })
})

test('extractBalancedJsonObjects tracks nested braces and braces inside strings', () => {
  const objects = extractBalancedJsonObjects('a {"x":{"y":1}} b {"z":"a}b"} c')
  assert.equal(objects.length, 2)
  assert.equal(objects[0], '{"x":{"y":1}}')
  assert.equal(objects[1], '{"z":"a}b"}')
})

test('ignores json blocks that are not dsh_action/mcp_action calls', () => {
  const calls = parseToolCallsFromText('```json\n{"hello":"world"}\n```')
  assert.equal(calls.length, 0)
})

test('formatToolResultsForWeb emits status/success json blocks', () => {
  const out = formatToolResultsForWeb([
    { callId: 'c1', content: 'ok', isError: false },
    { callId: 'c2', content: 'boom', isError: true, truncated: true, spillPath: '/tmp/x.txt' },
  ])
  assert.match(out, /"status": "success"/)
  assert.match(out, /"status": "error"/)
  assert.match(out, /"spillPath": "\/tmp\/x.txt"/)
  assert.equal(out.split('```json').length - 1, 2)
})
