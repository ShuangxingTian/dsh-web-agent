import assert from 'node:assert/strict'
import test from 'node:test'
import {
  formatCompactToolSignature,
  buildInitToolsPrompt,
  buildToolsSystemPrompt,
  buildHandoffPrompt,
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

test('buildHandoffPrompt produces structured cross-session handoff context', () => {
  const prompt = buildHandoffPrompt()
  assert.equal(typeof prompt, 'string')
  assert.ok(prompt.length > 100, 'handoff prompt should be substantial')
  // Required structured sections for a pasteable handoff.
  for (const heading of [
    '跨会话接力',
    '会话目标',
    '已完成的工作',
    '关键文件与路径',
    '未完成事项',
    '关键约束',
    '下一步',
  ]) {
    assert.ok(prompt.includes(heading), `missing section: ${heading}`)
  }
  // It must be a handoff instruction, not a tool-call block.
  assert.ok(!prompt.includes('"dsh_action"'), 'handoff prompt should not contain tool-call JSON')
  assert.ok(prompt.trim().length > 0)
})

test('buildToolsSystemPrompt renders all four sections from a full ToolsListResult', () => {
  const result = {
    tools: [{ name: 'run_code', description: 'Run a TS program', parameters: { type: 'object', properties: {} } }],
    runtimeContext: { cwd: 'D:/proj', sandboxMode: 'workspace-write', approvalPolicy: 'ask', presentationMode: 'ptc' },
    ptcTools: [
      { name: 'read', description: 'Read a file', parameters: { type: 'object', properties: { file_path: { type: 'string' } } } },
      { name: 'grep', description: 'Search', parameters: { type: 'object', properties: {} } },
    ],
    skills: [{ name: 'rtl-code', description: 'RTL coding guidance. More detail here.' }],
  }
  const prompt = buildToolsSystemPrompt(result)
  assert.ok(prompt.includes('## 1) Web 桥接调用协议'))
  assert.ok(prompt.includes('"dsh_action":"call"'))
  assert.ok(prompt.includes('## 2) DSH 运行时上下文'))
  assert.ok(prompt.includes('工作目录 (cwd)：D:/proj'))
  assert.ok(prompt.includes('presentationMode)：ptc'))
  assert.ok(prompt.includes('## 3) 可直接调用的工具'))
  assert.ok(prompt.includes('- run_code('))
  assert.ok(prompt.includes('PTC 模式'))
  assert.ok(prompt.includes('await tools.'))
  assert.ok(prompt.includes('ptcTools'))
  assert.ok(prompt.includes('- read('))
  assert.ok(prompt.includes('## 4) DSH Skills 目录'))
  assert.ok(prompt.includes('rtl-code'))
  assert.ok(prompt.includes('dsh_get_skill'))
})

test('buildToolsSystemPrompt accepts a bare tool array and emits no PTC section', () => {
  const tool = { name: 'read', description: 'Read a file.', parameters: { type: 'object', properties: {} } }
  const fromArray = buildToolsSystemPrompt([tool])
  assert.equal(fromArray, buildInitToolsPrompt([tool]), 'array input should match the legacy builder')
  assert.ok(fromArray.includes('- read('))
  assert.ok(!fromArray.includes('PTC 模式'), 'no PTC section without ptcTools')
  assert.ok(!fromArray.includes('## 2) DSH 运行时上下文'), 'no runtime section without runtimeContext')
})

test('buildToolsSystemPrompt PTC example is valid JSON and uses the real tools.<name> API', () => {
  const result = {
    tools: [{ name: 'run_code', description: 'Run', parameters: { type: 'object', properties: {} } }],
    ptcTools: [{ name: 'read', description: 'Read', parameters: { type: 'object', properties: {} } }],
  }
  const prompt = buildToolsSystemPrompt(result)
  const marker = '调用示例：'
  const fenceStart = prompt.indexOf('```json', prompt.indexOf(marker))
  assert.ok(fenceStart >= 0, 'PTC example fence present')
  const bodyStart = prompt.indexOf('\n', fenceStart) + 1
  const fenceEnd = prompt.indexOf('```', bodyStart)
  const json = prompt.slice(bodyStart, fenceEnd).trim()
  const parsed = JSON.parse(json)
  assert.equal(parsed.dsh_action, 'call')
  assert.equal(parsed.name, 'run_code')
  assert.ok(parsed.arguments.code.includes('await tools.read('), parsed.arguments.code)
  assert.ok(typeof parsed.arguments.description === 'string' && parsed.arguments.description.length > 0)
})
