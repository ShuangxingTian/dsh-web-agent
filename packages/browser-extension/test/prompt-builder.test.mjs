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

test('buildToolsSystemPrompt renders sections from a full ToolsListResult (no PTC / presentationMode noise)', () => {
  const result = {
    tools: [{ name: 'dsh_delegate', description: 'Delegate a task to DSH', parameters: { type: 'object', properties: { task: { type: 'string' } } } }],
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
  assert.ok(prompt.includes('文件沙箱策略 (sandboxMode)：workspace-write'))
  assert.ok(prompt.includes('审批策略 (approvalPolicy)：ask'))
  assert.ok(!prompt.includes('presentationMode'), 'presentationMode must not be rendered')
  assert.ok(prompt.includes('## 3) 可直接调用的工具'))
  assert.ok(prompt.includes('- dsh_delegate('))
  assert.ok(!prompt.includes('PTC 模式'), 'no PTC section')
  assert.ok(!prompt.includes('ptcTools'), 'ptcTools list must not be rendered')
  assert.ok(!prompt.includes('- run_code('), 'run_code must not be a callable tool')
  assert.ok(!prompt.includes('- read('), 'ptcTools entries must not leak into the tools list')
  assert.ok(prompt.includes('本地任务统一通过'), 'delegation note present')
  assert.ok(prompt.includes('委派给 DSH 执行'), 'delegation note present')
  assert.ok(prompt.includes('async: true'))
  assert.ok(prompt.includes('dsh_delegate_status'))
  assert.ok(prompt.includes('## 4) DSH Skills 目录'))
  assert.ok(prompt.includes('rtl-code'))
  assert.ok(prompt.includes('dsh_get_skill'))
})

test('buildToolsSystemPrompt accepts a bare tool array and emits no PTC section', () => {
  const tool = { name: 'read', description: 'Read a file.', parameters: { type: 'object', properties: {} } }
  const fromArray = buildToolsSystemPrompt([tool])
  assert.equal(fromArray, buildInitToolsPrompt([tool]), 'array input should match the legacy builder')
  assert.ok(fromArray.includes('- read('))
  assert.ok(!fromArray.includes('PTC 模式'), 'no PTC section')
  assert.ok(!fromArray.includes('ptcTools'), 'no ptcTools list')
  assert.ok(!fromArray.includes('## 2) DSH 运行时上下文'), 'no runtime section without runtimeContext')
})

test('buildToolsSystemPrompt ignores legacy ptcTools and never emits a PTC section or run_code example', () => {
  const result = {
    tools: [{ name: 'dsh_delegate', description: 'Delegate', parameters: { type: 'object', properties: {} } }],
    ptcTools: [{ name: 'read', description: 'Read', parameters: { type: 'object', properties: {} } }],
  }
  const prompt = buildToolsSystemPrompt(result)
  assert.ok(!prompt.includes('PTC 模式'), 'no PTC section')
  assert.ok(!prompt.includes('ptcTools'), 'ptcTools must be ignored')
  assert.ok(!prompt.includes('"name":"run_code"'), 'no run_code call example')
  assert.ok(!prompt.includes('- run_code('), 'run_code must not be a callable tool')
  assert.ok(!prompt.includes('- read('), 'ptcTools must not leak into tools list')
  assert.ok(prompt.includes('dsh_delegate'))
  assert.ok(prompt.includes('async: true'))
  assert.ok(prompt.includes('dsh_delegate_status'))
})

test('buildToolsSystemPrompt renders a project instructions section when present', () => {
  const result = {
    tools: [{ name: 'read', description: 'Read a file', parameters: { type: 'object', properties: {} } }],
    projectInstructions: {
      sources: ['D:/proj/AGENTS.md'],
      content: 'PROJECT RULES BODY',
      truncated: true,
    },
  }
  const prompt = buildToolsSystemPrompt(result)
  assert.ok(prompt.includes('## 项目指令（AGENTS.md / CLAUDE.md）'))
  assert.ok(prompt.includes('PROJECT RULES BODY'))
  assert.ok(prompt.includes('D:/proj/AGENTS.md'))
  assert.ok(prompt.includes('已截断'))
})

test('buildToolsSystemPrompt hints async delegation for long tasks', () => {
  const prompt = buildToolsSystemPrompt([{ name: 'read', description: 'Read', parameters: { type: 'object', properties: {} } }])
  assert.ok(prompt.includes('async: true'))
  assert.ok(prompt.includes('dsh_delegate_status'))
})

test('buildToolsSystemPrompt mentions dsh_attach_file and the delegate context brief', () => {
  const prompt = buildToolsSystemPrompt([{ name: 'read', description: 'Read', parameters: { type: 'object', properties: {} } }])
  assert.ok(prompt.includes('dsh_attach_file'))
  assert.ok(prompt.includes('增量简报'))
})

test('buildToolsSystemPrompt never renders presentationMode in the runtime context', () => {
  const result = {
    tools: [{ name: 'dsh_delegate', description: 'Delegate', parameters: { type: 'object', properties: {} } }],
    runtimeContext: { cwd: '/w', sandboxMode: 'danger-full-access', approvalPolicy: 'never', presentationMode: 'both' },
  }
  const prompt = buildToolsSystemPrompt(result)
  assert.ok(prompt.includes('工作目录 (cwd)：/w'))
  assert.ok(prompt.includes('sandboxMode)：danger-full-access'))
  assert.ok(prompt.includes('approvalPolicy)：never'))
  assert.ok(!prompt.includes('presentationMode'), 'presentationMode must never appear')
  assert.ok(!prompt.includes('工具呈现模式'), 'presentationMode label must never appear')
})

test('buildToolsSystemPrompt explains dsh_delegate session vs isolated modes', () => {
  const prompt = buildToolsSystemPrompt([{ name: 'read', description: 'Read a file.', parameters: { type: 'object', properties: {} } }])
  assert.ok(prompt.includes('dsh_delegate'))
  assert.ok(prompt.includes('mode: "isolated"'), 'isolated mode guidance present')
  assert.ok(prompt.includes('mode: "session"'), 'session mode guidance present')
  assert.ok(prompt.includes('零污染'), 'isolated zero-pollution wording present')
  assert.ok(prompt.includes('新决策增量'), 'session delta-brief wording present')
  assert.ok(prompt.includes('async: true'))
  assert.ok(prompt.includes('dsh_delegate_status'))
})
