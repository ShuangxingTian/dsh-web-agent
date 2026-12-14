import assert from 'node:assert/strict'
import test from 'node:test'
import {
  formatCompactToolSignature,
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

const nativeRead = {
  name: 'read',
  description: 'Read a file from the workspace. Returns text content.',
  parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
}

const delegate = { name: 'dsh_delegate', description: 'Delegate a task to DSH.', parameters: { type: 'object', properties: { task: { type: 'string' } }, required: ['task'] } }
const delegateStatus = { name: 'dsh_delegate_status', description: 'Poll an async dsh_delegate job.', parameters: { type: 'object', properties: { job_id: { type: 'string' } }, required: ['job_id'] } }
const delegateCancel = { name: 'dsh_delegate_cancel', description: 'Cancel a running async dsh_delegate job.', parameters: { type: 'object', properties: { job_id: { type: 'string' } }, required: ['job_id'] } }
const attach = { name: 'dsh_attach_file', description: 'Read a local image or document and attach it.', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } }
const getSkill = { name: 'dsh_get_skill', description: 'Load a DSH skill by name.', parameters: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] } }

function section1(prompt) {
  const idx = prompt.indexOf('## 3)')
  return idx === -1 ? prompt : prompt.slice(0, idx)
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

test('buildToolsSystemPrompt keeps only compact signatures and is far shorter than raw JSON Schema', () => {
  const tools = [makeVerboseTool('alpha'), makeVerboseTool('beta')]
  const prompt = buildToolsSystemPrompt(tools)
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

test('long words are truncated at a word boundary, never mid-word', () => {
  const words = 'alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigma tau upsilon phi chi psi omega '.repeat(3)
  const tool = { name: 'longwords', description: words.trim(), parameters: { type: 'object', properties: {} } }
  const sig = formatCompactToolSignature(tool)
  const desc = sig.split(' — ')[1] ?? ''
  assert.ok(desc.endsWith('…'), 'over-长 description should end with an ellipsis')
  const body = desc.slice(0, -1).trimEnd()
  const lastToken = body.split(' ').pop() ?? ''
  assert.ok(words.split(' ').includes(lastToken), `truncation ended mid-word: ${JSON.stringify(lastToken)}`)
})

test('dots inside filenames like SKILL.md do not split the first sentence', () => {
  const tool = {
    name: 'dsh_get_skill',
    description:
      'Load a DSH skill by name: returns its SKILL.md body, path, resource base, and references. Use dsh_delegate to have DSH read or act on them.',
    parameters: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] },
  }
  const sig = formatCompactToolSignature(tool)
  const desc = sig.split(' — ')[1] ?? ''
  assert.ok(desc.includes('SKILL.md body'), 'SKILL.md must stay intact')
  assert.ok(!/^Load a DSH skill by name: returns its SKILL\.?$/.test(desc), 'must not stop at the SKILL dot')
  assert.ok(desc.includes('references.'), 'first sentence should extend past the filename')
})

test('bridge-only tool list routes every local task through dsh_delegate and never claims direct native access', () => {
  const prompt = buildToolsSystemPrompt([delegate, delegateStatus, delegateCancel, attach])
  assert.ok(prompt.includes('当前仅注入桥内置工具'), 'bridge-only routing present')
  assert.ok(prompt.includes('统一通过 dsh_delegate 委派给 DSH 执行'), 'delegation routing present')
  assert.ok(prompt.includes('不要直接调用 read / write / edit / terminal_*'), 'explicit no-direct-access claim')
  assert.ok(!prompt.includes('单步操作可直接调用下方列出的原生工具'), 'must not claim direct native call access')
})

test('native tool list advertises direct single-step calls plus dsh_delegate for complex work', () => {
  const prompt = buildToolsSystemPrompt([nativeRead, delegate])
  assert.ok(prompt.includes('单步操作可直接调用下方列出的原生工具'), 'native direct-call routing present')
  assert.ok(prompt.includes('多步 / 复杂 / 长耗时任务用 dsh_delegate'), 'delegate routing present')
  assert.ok(prompt.includes('若某工具分组被禁用或调用被权限拦截，也可改走 dsh_delegate'), 'fallback routing present')
  assert.ok(!prompt.includes('当前仅注入桥内置工具'), 'must not use the bridge-only wording')
})

test('native tools without dsh_delegate only advertise direct calls (no delegation routing)', () => {
  const prompt = buildToolsSystemPrompt([nativeRead])
  assert.ok(prompt.includes('单步操作可直接调用下方列出的原生工具'))
  assert.ok(!prompt.includes('多步 / 复杂 / 长耗时任务用 dsh_delegate'))
  assert.ok(!prompt.includes('ISOLATED_UNAVAILABLE'))
  assert.ok(!prompt.includes('SESSION_BUSY'))
})

test('dsh_delegate capability notes describe isolated/session modes, SESSION_BUSY, context brief and async status', () => {
  const prompt = buildToolsSystemPrompt([delegate, delegateStatus, delegateCancel, attach])
  assert.ok(prompt.includes('### 工具能力说明'))
  assert.ok(prompt.includes('mode: "isolated"'), 'isolated mode guidance')
  assert.ok(prompt.includes('ISOLATED_UNAVAILABLE'), 'ISOLATED_UNAVAILABLE fallback note')
  assert.ok(prompt.includes('mode: "session"'), 'session mode guidance')
  assert.ok(prompt.includes('SESSION_BUSY:'), 'SESSION_BUSY note')
  assert.ok(prompt.includes('零污染'), 'zero-pollution wording')
  assert.ok(prompt.includes('context：传 2–5 行增量简报'), 'context delta brief wording')
  assert.ok(prompt.includes('async: true'), 'async note')
  assert.ok(prompt.includes('dsh_delegate_status(job_id, wait_ms≤300000)'), 'status polling note')
  assert.ok(prompt.includes('stepCount / lastTool / lastStep / inbox'), 'running progress fields note')
  assert.ok(prompt.includes('同轮多个 isolated 块真并行执行并按原序汇总'), 'parallel isolated note')
  assert.ok(prompt.includes('控制旁路：dsh_delegate_cancel、dsh_delegate_status 与 on_busy'), 'control bypass note')
  assert.ok(prompt.includes('清空未消费 inbox'), 'session cancel clears inbox note')
  assert.ok(prompt.includes('独立任务优先用 isolated'), 'isolated preference note')
  assert.ok(prompt.includes('running / completed / failed / cancelled'), 'status value list')
  assert.ok(prompt.includes('elapsedMs'), 'elapsedMs mention')
  assert.ok(prompt.includes('on_busy（仅 session 且会话正忙时）'), 'on_busy guidance')
  assert.ok(prompt.includes('"steer" 直接插话到当前运行轮次纠偏'), 'steer wording')
  assert.ok(prompt.includes('"queue" 排入下一轮自动接续'), 'queue wording')
})

test('dsh_delegate_cancel note describes real session abort / isolated dispose semantics', () => {
  const prompt = buildToolsSystemPrompt([delegate, delegateStatus, delegateCancel])
  assert.ok(prompt.includes('dsh_delegate_cancel(job_id)：仅取消 async: true 任务'))
  assert.ok(prompt.includes('session 模式会真正中止底层 DSH 当前轮并等待空闲'))
  assert.ok(prompt.includes('isolated 会中止并销毁子代理'))
  assert.ok(prompt.includes('CANCEL_FAILED / CANCEL_TIMEOUT'))
  assert.ok(prompt.includes('同步调用无 jobId，需通过悬浮栏中断'))
})

test('dsh_attach_file appears only via its tool-list signature (no duplicate capability note)', () => {
  const withAttach = buildToolsSystemPrompt([delegate, attach])
  assert.ok(withAttach.includes('- dsh_attach_file(path*: string)'), 'tool-list signature present')
  assert.ok(!withAttach.includes('可选 caption)：附加 ≤10MB'), 'duplicate capability note removed (signature carries the size note)')
  const withoutAttach = buildToolsSystemPrompt([delegate, delegateStatus])
  assert.ok(!withoutAttach.includes('dsh_attach_file'), 'attach must be absent when tool is not injected')
  assert.ok(!withoutAttach.includes('≤10MB'), 'attach wording must be absent when tool is not injected')
})

test('section 1 wording: json blocks only, one or more blocks per turn', () => {
  const prompt = buildToolsSystemPrompt([nativeRead, delegate])
  assert.ok(prompt.includes('调用本地工具时，只输出 ```json 块（同轮不要夹带问句或说明）：'))
  assert.ok(prompt.includes('- 一轮可包含一个或多个调用块；不要臆造未列出的工具。'))
  assert.ok(!prompt.includes('只输出一个'))
})

test('no async/status/cancel capability text leaks into section 1 (no duplicate paragraphs)', () => {
  const prompt = buildToolsSystemPrompt([nativeRead, delegate, delegateStatus, delegateCancel, attach])
  const s1 = section1(prompt)
  assert.ok(!s1.includes('async: true'), 'section 1 must not repeat async detail')
  assert.ok(!s1.includes('dsh_delegate_status'), 'section 1 must not repeat status tool detail')
  assert.ok(!s1.includes('dsh_delegate_cancel'), 'section 1 must not repeat cancel tool detail')
  assert.ok(!s1.includes('SESSION_BUSY'), 'section 1 must not repeat SESSION_BUSY')
  assert.equal(prompt.split('SESSION_BUSY').length - 1, 2, 'SESSION_BUSY appears in the session-mode bullet and the on_busy bullet only')
  assert.equal(prompt.split('CANCEL_FAILED').length - 1, 1, 'CANCEL_FAILED should appear exactly once')
  assert.equal(prompt.split('wait_ms≤300000').length - 1, 1, 'status polling wording should appear exactly once')
})

test('buildToolsSystemPrompt renders sections from a full ToolsListResult (no PTC / presentationMode noise)', () => {
  const result = {
    tools: [delegate, nativeRead],
    runtimeContext: { cwd: 'D:/proj', sandboxMode: 'workspace-write', approvalPolicy: 'ask', presentationMode: 'ptc' },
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
  assert.ok(prompt.includes('- read('))
  assert.ok(!prompt.includes('PTC 模式'), 'no PTC section')
  assert.ok(!prompt.includes('- grep('), 'unlisted tools must not leak into the tools list')
  assert.ok(prompt.includes('## 4) DSH Skills 目录'))
  assert.ok(prompt.includes('rtl-code'))
})

test('buildToolsSystemPrompt accepts a bare tool array and emits no PTC section', () => {
  const tool = { name: 'read', description: 'Read a file.', parameters: { type: 'object', properties: {} } }
  const fromArray = buildToolsSystemPrompt([tool])
  assert.equal(fromArray, buildToolsSystemPrompt({ tools: [tool] }), 'bare-array input should match the object form')
  assert.ok(fromArray.includes('- read('))
  assert.ok(!fromArray.includes('PTC 模式'), 'no PTC section')
  assert.ok(!fromArray.includes('## 2) DSH 运行时上下文'), 'no runtime section without runtimeContext')
  assert.ok(!fromArray.includes('dsh_attach_file'), 'no attach note when tool absent')
})

test('buildToolsSystemPrompt never emits a PTC section or run_code example for a bridge-only list', () => {
  const result = {
    tools: [delegate],
  }
  const prompt = buildToolsSystemPrompt(result)
  assert.ok(!/##[^\n]*PTC/.test(prompt), 'no PTC section heading')
  assert.ok(!prompt.includes('"name":"run_code"'), 'no run_code call example')
  assert.ok(!prompt.includes('- run_code('), 'run_code must not be a callable tool')
  assert.ok(!prompt.includes('- read('), 'unlisted tools must not leak into the tools list')
  assert.ok(prompt.includes('dsh_delegate'))
})

test('buildToolsSystemPrompt renders a project instructions section when present', () => {
  const result = {
    tools: [nativeRead],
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

test('buildToolsSystemPrompt never renders presentationMode in the runtime context', () => {
  const result = {
    tools: [delegate],
    runtimeContext: { cwd: '/w', sandboxMode: 'danger-full-access', approvalPolicy: 'never', presentationMode: 'both' },
  }
  const prompt = buildToolsSystemPrompt(result)
  assert.ok(prompt.includes('工作目录 (cwd)：/w'))
  assert.ok(prompt.includes('sandboxMode)：danger-full-access'))
  assert.ok(prompt.includes('approvalPolicy)：never'))
  assert.ok(!prompt.includes('presentationMode'), 'presentationMode must never appear')
  assert.ok(!prompt.includes('工具呈现模式'), 'presentationMode label must never appear')
})

test('skills catalog only advertises dsh_get_skill when that tool is present', () => {
  const base = { tools: [nativeRead], skills: [{ name: 'rtl-code', description: 'RTL coding.' }] }
  const withGetSkill = buildToolsSystemPrompt({ ...base, tools: [nativeRead, getSkill] })
  assert.ok(withGetSkill.includes('dsh_get_skill'), 'mentions dsh_get_skill when present')
  const withoutGetSkill = buildToolsSystemPrompt(base)
  assert.ok(!withoutGetSkill.includes('dsh_get_skill'), 'must not mention dsh_get_skill when absent')
})

test('buildHandoffPrompt produces structured cross-session handoff context', () => {
  const prompt = buildHandoffPrompt()
  assert.equal(typeof prompt, 'string')
  assert.ok(prompt.length > 100, 'handoff prompt should be substantial')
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
  assert.ok(!prompt.includes('"dsh_action"'), 'handoff prompt should not contain tool-call JSON')
  assert.ok(prompt.trim().length > 0)
})

const ptcTool = { name: 'dsh_ptc', description: 'Run a program inside DSH.', parameters: { type: 'object', properties: { code: { type: 'string' } }, required: ['code'] } }

test('PTC mode prompt: dsh_ptc ladder rung + tools.* signatures + preset/status context', () => {
  const result = {
    tools: [ptcTool, delegate, delegateStatus],
    ptcCallableTools: [nativeRead],
    runtimeContext: { cwd: 'D:/proj', agentPreset: 'ptc', sessionStatus: 'running', sessionLastTurn: 7 },
  }
  const prompt = buildToolsSystemPrompt(result)
  assert.ok(prompt.includes('### dsh_ptc 内可调用的 tools.*'), 'ptc callable section heading')
  assert.ok(prompt.includes('- read(path*: string)'), 'callable signature rendered')
  assert.ok(prompt.includes('Agent 预设 (agentPreset)：ptc'))
  assert.ok(prompt.includes('会话状态 (sessionStatus)：running'))
  assert.ok(prompt.includes('最近回合 (sessionLastTurn)：7'))
  assert.ok(prompt.includes('多步确定性批处理 → dsh_ptc（PTC 模式，0 DSH token、零污染历史）'), 'ladder rung 2')
  assert.ok(prompt.includes('dsh_delegate(mode: "session")（默认首选）'), 'ladder rung 3')
  assert.ok(prompt.includes('dsh_delegate(mode: "isolated")'), 'ladder rung 4')
  assert.ok(!prompt.includes('单步操作可直接调用下方列出的原生工具'), 'no native direct-call rung without top-level natives')
})

test('PTC signatures section requires both dsh_ptc and non-empty ptcCallableTools', () => {
  const noCallables = buildToolsSystemPrompt({ tools: [ptcTool], ptcCallableTools: [] })
  assert.ok(!noCallables.includes('### dsh_ptc 内可调用的 tools.*'))
  const noPtcTool = buildToolsSystemPrompt({ tools: [nativeRead], ptcCallableTools: [nativeRead] })
  assert.ok(!noPtcTool.includes('### dsh_ptc 内可调用的 tools.*'), 'orphan ptcCallableTools without dsh_ptc stay hidden')
})

test('capability notes: check live main-session status before session delegation', () => {
  const prompt = buildToolsSystemPrompt([nativeRead, delegate, delegateStatus])
  assert.ok(prompt.includes('主会话状态先行'))
  assert.ok(prompt.includes('dsh_delegate_status()（省略 job_id）查询绑定主会话状态'))
  assert.ok(prompt.includes('空闲直接发'))
  assert.ok(prompt.includes('wait_ms 等待空闲'))
  assert.ok(prompt.includes('on_busy: "steer" 纠偏'))
  assert.ok(prompt.includes('on_busy: "queue" 接续下轮'))
  assert.ok(prompt.includes('dsh_delegate_cancel 中止'))
})

test('routing ladder in native mode: delegate session is default, isolated is the side-task rung', () => {
  const prompt = buildToolsSystemPrompt([nativeRead, delegate])
  assert.ok(prompt.includes('- 单步操作可直接调用下方列出的原生工具'))
  assert.ok(prompt.includes('dsh_delegate(mode: "session")（默认首选）'))
  assert.ok(prompt.includes('复用主会话仓库上下文'))
  assert.ok(prompt.includes('单轨主任务（包括首次仓库审查 / 分析）必须默认用 mode: "session"'), 'single-track main tasks must default to session mode')
  assert.ok(prompt.includes('仅当主会话正忙、需要并行支线，或明确防污染的独立任务时，才用 dsh_delegate(mode: "isolated")'), 'isolated only for busy/parallel/anti-pollution')
  assert.ok(!prompt.includes('多步确定性批处理 → dsh_ptc'), 'no ptc rung without the ptc tool')
})

test('dsh_delegate tightening: session default for main tasks, resume_job_id, and aligned dsh_ptc wording', () => {
  const prompt = buildToolsSystemPrompt({ tools: [delegate, delegateStatus, ptcTool], ptcCallableTools: [nativeRead] })
  assert.ok(prompt.includes('单轨主任务（包括首次仓库审查 / 分析）必须默认用 mode: "session"'))
  assert.ok(prompt.includes('仅当主会话正忙'), 'isolated gated on busy session')
  assert.ok(prompt.includes('并行支线'), 'isolated gated on parallel branches')
  assert.ok(prompt.includes('明确防污染'), 'isolated gated on anti-pollution tasks')
  assert.ok(prompt.includes('resume_job_id'), 'resume_job_id documented')
  assert.ok(prompt.includes('isolated 任务失败或完成后'), 'resume applies to failed/completed isolated jobs')
  assert.ok(prompt.includes('console.log'), 'dsh_ptc instructions mention console.log')
  assert.ok(prompt.includes('return 返回值'), 'dsh_ptc instructions mention returned value')
  assert.ok(prompt.includes('tools.*'), 'dsh_ptc instructions mention tools.*')
})
