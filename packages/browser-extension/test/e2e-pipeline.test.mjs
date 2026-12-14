// End-to-end pipeline test: filterToolsByGroups -> buildToolsSystemPrompt ->
// ToolRunner closed loop, following the makeHarness/drivePoll pattern of
// tool-runner.test.mjs (fake adapter/rpc/ui, real PageLock injected into
// ToolRunner, sleep/now injected). Runs against dist/ like the sibling tests;
// no DOM or chrome.* access is involved.

import assert from 'node:assert/strict'
import test from 'node:test'
import { ToolRunner, isControlPlaneCall, isParallelSafeCall } from '../dist/content/tool-runner.js'
import { PageLock } from '../dist/content/page-lock.js'
import { filterToolsByGroups } from '../dist/content/tool-policy.js'
import { buildToolsSystemPrompt } from '../dist/content/prompt-builder.js'

const NL = String.fromCharCode(10)
const FENCE = String.fromCharCode(96, 96, 96)

const flush = async (times = 6) => { for (let i = 0; i < times; i++) await new Promise((r) => setImmediate(r)) }

function toolBlock(calls) {
  return calls
    .map((c) => FENCE + 'json' + NL + JSON.stringify({ dsh_action: 'call', name: c.name, purpose: c.purpose, arguments: c.arguments ?? {} }) + NL + FENCE)
    .join(NL)
}

function makeTool(name, description, properties, required = []) {
  return { name, description, parameters: { type: 'object', properties, required } }
}

const ptcTool = makeTool('dsh_ptc', 'Run a deterministic program inside DSH.', { code: { type: 'string' } }, ['code'])
const delegateTool = makeTool('dsh_delegate', 'Delegate a task to DSH.', { task: { type: 'string' }, mode: { type: 'string' } }, ['task'])
const delegateStatusTool = makeTool('dsh_delegate_status', 'Poll an async delegate job or query main-session status.', { job_id: { type: 'string' }, wait_ms: { type: 'number' } })
const delegateCancelTool = makeTool('dsh_delegate_cancel', 'Cancel a running async delegate job.', { job_id: { type: 'string' } }, ['job_id'])
const readTool = makeTool('read', 'Read a file from the workspace.', { path: { type: 'string' } }, ['path'])
const writeTool = makeTool('write', 'Write a file in the workspace.', { path: { type: 'string' }, content: { type: 'string' } }, ['path', 'content'])
const terminalSendTool = makeTool('terminal_send', 'Send text to a terminal session.', { text: { type: 'string' } }, ['text'])
const terminalExecTool = makeTool('terminal_exec', 'Execute a command in a terminal session.', { command: { type: 'string' } }, ['command'])
const mcpSearchTool = makeTool('mcp__search_files', 'Search files through an MCP server.', { query: { type: 'string' } }, ['query'])

// PTC-mode ToolsListResult: no native tools at top level; native surface is
// reachable only as tools.* signatures inside dsh_ptc programs.
const BASE_TOOLS_LIST = {
  tools: [ptcTool, delegateTool, delegateStatusTool, delegateCancelTool],
  ptcCallableTools: [readTool, writeTool, terminalSendTool, terminalExecTool, mcpSearchTool],
}

const GROUPS_ALL_ON = { file: true, terminal: true, lsp: true, mcp: true, ptc: true, delegate: true, attach: true }

// Mirror the content entry wiring: both lists obey the same group switches.
function filteredResult(groups) {
  return {
    ...BASE_TOOLS_LIST,
    tools: filterToolsByGroups(BASE_TOOLS_LIST.tools, groups),
    ptcCallableTools: filterToolsByGroups(BASE_TOOLS_LIST.ptcCallableTools, groups),
  }
}

function promptFor(groups) {
  return buildToolsSystemPrompt(filteredResult(groups))
}

// Only the ptcCallableTools signature area (heading up to the next section),
// so prose mentions elsewhere in the prompt cannot mask a leaked signature.
function ptcSignatureSection(prompt) {
  const start = prompt.indexOf('### dsh_ptc 内可调用的 tools.*')
  if (start === -1) return ''
  const rest = prompt.slice(start)
  const end = rest.indexOf(NL + '### ', 10)
  return end === -1 ? rest : rest.slice(0, end)
}

function makeHarness(overrides = {}) {
  const nowRef = { value: 1000 }
  const adapter = {
    id: 'gemini',
    filled: [],
    submitted: 0,
    inputText: '',
    attached: [],
    response: null,
    loggedIn: true,
    async fillPrompt(text) { this.filled.push(text) },
    async submit() { this.submitted += 1 },
    getInputText() { return this.inputText },
    async attachFiles(files) { this.attached.push(...files); return true },
    readLatestResponse() { return this.response },
    isLoggedIn() { return this.loggedIn },
  }
  const rpc = {
    calls: [],
    aborts: [],
    handler: async (params) => ({ ok: true, result: { callId: params.callId, content: 'OK:' + params.name, isError: false } }),
    async callTool(params) { this.calls.push(params); return this.handler(params) },
    async abortTool(params) { this.aborts.push(params); return { ok: true } },
  }
  const ui = {
    mode: overrides.mode ?? 'ask',
    groups: { ...(overrides.groups ?? GROUPS_ALL_ON) },
    statuses: [],
    logs: [],
    executing: [],
    connected: [],
    pendingShown: null,
    pendingCounts: [],
    getPermissionMode() { return this.mode },
    getEnabledGroups() { return this.groups },
    setStatus(text, level) { this.statuses.push({ text, level }) },
    appendLog(text, level) { this.logs.push({ text, level }) },
    setExecuting(on) { this.executing.push(on) },
    setConnected(v) { this.connected.push(v) },
    setPendingReplyCount(n) { this.pendingCounts.push(n) },
    showPendingApproval(items) { this.pendingShown = items },
    hidePendingApproval() { this.pendingShown = null },
  }
  const reported = []
  const pageLock = new PageLock()
  const runner = new ToolRunner({
    adapter,
    rpc,
    ui,
    getTargetSessionId: () => 'sess-1',
    getPathname: () => '/',
    reportState: (s) => reported.push(s),
    sleep: async () => {},
    now: () => nowRef.value,
    pageLock,
  })
  return { runner, adapter, rpc, ui, reported, nowRef, pageLock }
}

async function drivePoll(h, calls, messageId = 'm1') {
  h.adapter.response = { messageId, text: toolBlock(calls), isComplete: true }
  h.runner.pollOnce()
  h.nowRef.value += 1000
  h.runner.pollOnce()
  await flush(8)
}

function filledText(h) {
  return h.adapter.filled.join(NL)
}

test('PTC prompt with terminal group off hides terminal_* callable signatures and runner intercepts tools.terminal_exec', async () => {
  const groupsTerminalOff = { ...GROUPS_ALL_ON, terminal: false }
  // Control: with every group on, the callable section advertises them.
  const controlSection = ptcSignatureSection(promptFor(GROUPS_ALL_ON))
  assert.ok(controlSection.includes('- terminal_send('), 'control: terminal_send signature present when terminal group is on')
  assert.ok(controlSection.includes('- terminal_exec('), 'control: terminal_exec signature present when terminal group is on')

  const h = makeHarness({ mode: 'full', groups: groupsTerminalOff })
  const prompt = promptFor(h.ui.getEnabledGroups())
  assert.ok(prompt.includes('- dsh_ptc(code*: string)'), 'dsh_ptc itself stays exposed')

  const section = ptcSignatureSection(prompt)
  assert.ok(section.length > 0, 'ptc callable section still rendered')
  assert.ok(section.includes('- read('), 'file callable remains advertised')
  assert.ok(!section.includes('terminal_'), 'no terminal_* signature in ptcCallableTools area when terminal group is off, got: ' + section)

  await drivePoll(h, [{
    name: 'dsh_ptc',
    purpose: 'run a terminal command through ptc',
    arguments: { code: 'await tools.terminal_exec({command:"ls"})' },
  }], 'm-ptc-terminal-off')
  assert.equal(h.rpc.calls.length, 0, 'disabled-group ptc script never reaches rpc')
  assert.equal(h.adapter.submitted, 1, 'block is still answered back into the chat')
  const filled = filledText(h)
  assert.ok(filled.includes('已禁用'), 'reply carries the disabled-group reason')
  assert.ok(filled.includes('terminal_exec'), 'reply names the blocked referenced tool')
  assert.ok(filled.includes('终端'), 'reply names the disabled group label')
})

test('PTC group off removes the dsh_ptc signature from the prompt and runner intercepts dsh_ptc', async () => {
  const groupsPtcOff = { ...GROUPS_ALL_ON, ptc: false }
  const h = makeHarness({ mode: 'full', groups: groupsPtcOff })
  const prompt = promptFor(h.ui.getEnabledGroups())
  assert.ok(!prompt.includes('- dsh_ptc('), 'no dsh_ptc signature after filtering')
  assert.ok(!prompt.includes('### dsh_ptc 内可调用的 tools.*'), 'no orphan ptc callable section without dsh_ptc')
  assert.ok(prompt.includes('- dsh_delegate('), 'delegate bridge tools remain advertised')

  await drivePoll(h, [{
    name: 'dsh_ptc',
    purpose: 'read through ptc while ptc group is off',
    arguments: { code: 'await tools.read({path:"a.txt"})' },
  }], 'm-ptc-off')
  assert.equal(h.rpc.calls.length, 0, 'ptc-off dsh_ptc never reaches rpc')
  assert.equal(h.adapter.submitted, 1, 'block is still answered back into the chat')
  const filled = filledText(h)
  assert.ok(filled.includes('PTC'), 'reply reason mentions PTC')
  assert.ok(filled.includes('已在悬浮栏禁用'), 'reply carries the disabled-group reason')
})

test('readonly mode auto-approves a read-only dsh_ptc script (tools.read)', async () => {
  const h = makeHarness({ mode: 'readonly' })
  const prompt = promptFor(h.ui.getEnabledGroups())
  assert.ok(prompt.includes('- dsh_ptc(code*: string)'))
  assert.ok(ptcSignatureSection(prompt).includes('- read('))

  await drivePoll(h, [{
    name: 'dsh_ptc',
    purpose: 'read a file through ptc',
    arguments: { code: 'await tools.read({path:"a.txt"})' },
  }], 'm-readonly-ptc-read')
  assert.equal(h.rpc.calls.length, 1)
  assert.equal(h.rpc.calls[0].name, 'dsh_ptc')
  assert.ok(String(h.rpc.calls[0].args.code).includes('tools.read'))
  assert.equal(h.ui.pendingShown, null, 'no approval was parked')
  assert.equal(h.adapter.submitted, 1)
  assert.ok(filledText(h).includes('OK:dsh_ptc'))
})

test('readonly mode auto-approves a no-argument dsh_delegate_status', async () => {
  const h = makeHarness({ mode: 'readonly' })
  const prompt = promptFor(h.ui.getEnabledGroups())
  assert.ok(prompt.includes('- dsh_delegate_status('))

  await drivePoll(h, [{ name: 'dsh_delegate_status', purpose: 'check main session', arguments: {} }], 'm-readonly-status')
  assert.equal(h.rpc.calls.length, 1)
  assert.equal(h.rpc.calls[0].name, 'dsh_delegate_status')
  assert.deepEqual(h.rpc.calls[0].args, {})
  assert.equal(h.ui.pendingShown, null, 'no approval was parked')
  assert.equal(h.adapter.submitted, 1)
  assert.ok(filledText(h).includes('OK:dsh_delegate_status'))
})

const READONLY_PARK_CASES = [
  { label: 'dsh_ptc tools.write script', call: { name: 'dsh_ptc', purpose: 'write through ptc', arguments: { code: 'await tools.write({path:"a.txt", content:"x"})' } } },
  { label: 'dsh_ptc tools.terminal_exec script', call: { name: 'dsh_ptc', purpose: 'exec through ptc', arguments: { code: 'await tools.terminal_exec({command:"ls"})' } } },
  { label: 'dsh_ptc tools.mcp__* script', call: { name: 'dsh_ptc', purpose: 'mcp through ptc', arguments: { code: 'await tools.mcp__search_files({query:"needle"})' } } },
  { label: 'dsh_delegate call', call: { name: 'dsh_delegate', purpose: 'delegate work', arguments: { task: 'do a delegated task', mode: 'isolated' } } },
]

for (const c of READONLY_PARK_CASES) {
  test('readonly parks ' + c.label + ' until approvePending executes it', async () => {
    const h = makeHarness({ mode: 'readonly' })
    const prompt = promptFor(h.ui.getEnabledGroups())
    assert.ok(prompt.includes('- dsh_ptc(code*: string)'), 'filter+prompt chain built before the runner sees the call')

    await drivePoll(h, [c.call], 'm-readonly-park')
    assert.equal(h.rpc.calls.length, 0, 'parked: rpc not called yet')
    assert.ok(h.ui.pendingShown && h.ui.pendingShown.length === 1, 'pending approval shown')
    assert.equal(h.ui.pendingShown[0].name, c.call.name)
    assert.equal(h.adapter.submitted, 0)

    h.runner.approvePending()
    await flush(8)
    assert.equal(h.rpc.calls.length, 1, 'approved call executes')
    assert.equal(h.rpc.calls[0].name, c.call.name)
    assert.equal(h.adapter.submitted, 1)
    assert.ok(filledText(h).includes('OK:' + c.call.name))
  })
}

const ASK_PARK_CASES = [
  { label: 'direct read', call: { name: 'read', purpose: 'read it', arguments: { path: 'a.txt' } } },
  { label: 'read-only dsh_ptc tools.read script', call: { name: 'dsh_ptc', purpose: 'read through ptc', arguments: { code: 'await tools.read({path:"a.txt"})' } } },
  // dsh_delegate_status is a control-plane call: it routes via the bypass
  // even when idle (never parks for approval, never takes the batch lock).
  { label: 'direct write', call: { name: 'write', purpose: 'write it', arguments: { path: 'a.txt', content: 'x' } } },
]

for (const c of ASK_PARK_CASES) {
  test('ask mode parks ' + c.label + ' until approvePending executes it', async () => {
    const h = makeHarness({ mode: 'ask' })
    const prompt = promptFor(h.ui.getEnabledGroups())
    assert.ok(prompt.includes('- dsh_ptc(code*: string)'))

    await drivePoll(h, [c.call], 'm-ask-park')
    assert.equal(h.rpc.calls.length, 0, 'ask mode parks even read-only calls')
    assert.ok(h.ui.pendingShown && h.ui.pendingShown.length === 1, 'pending approval shown')
    assert.equal(h.ui.pendingShown[0].name, c.call.name)
    assert.equal(h.adapter.submitted, 0)

    h.runner.approvePending()
    await flush(8)
    assert.equal(h.rpc.calls.length, 1, 'approved call executes')
    assert.equal(h.rpc.calls[0].name, c.call.name)
    assert.equal(h.adapter.submitted, 1)
  })
}

test('full mode auto-approves but a disabled group still blocks locally', async () => {
  const h1 = makeHarness({ mode: 'full' })
  assert.ok(promptFor(h1.ui.getEnabledGroups()).includes('- dsh_ptc(code*: string)'))
  await drivePoll(h1, [{
    name: 'dsh_ptc',
    purpose: 'write through ptc',
    arguments: { code: 'await tools.write({path:"a.txt", content:"x"})' },
  }], 'm-full-write')
  assert.equal(h1.rpc.calls.length, 1, 'full mode executes a write script')
  assert.equal(h1.adapter.submitted, 1)

  const h2 = makeHarness({ mode: 'full', groups: { ...GROUPS_ALL_ON, file: false } })
  const prompt2 = promptFor(h2.ui.getEnabledGroups())
  assert.ok(!ptcSignatureSection(prompt2).includes('- read('), 'file callable signatures filtered out of the prompt')
  await drivePoll(h2, [{ name: 'read', purpose: 'read it', arguments: { path: 'a.txt' } }], 'm-full-file-off')
  assert.equal(h2.rpc.calls.length, 0, 'full mode does not bypass a disabled group')
  assert.equal(h2.adapter.submitted, 1, 'block is still answered back into the chat')
  assert.ok(filledText(h2).includes('已在悬浮栏禁用'))
  assert.ok(filledText(h2).includes('文件'))
})

test('same-turn isolated delegates run in parallel and delegate_status completes alongside', async () => {
  assert.equal(isParallelSafeCall({ name: 'dsh_delegate', arguments: { mode: 'isolated' } }), true)
  assert.equal(isParallelSafeCall({ name: 'dsh_delegate_status', arguments: {} }), true)
  assert.equal(isControlPlaneCall({ name: 'dsh_delegate_status', arguments: {} }), true)
  assert.equal(isControlPlaneCall({ name: 'dsh_delegate', arguments: { mode: 'isolated' } }), false)

  const h = makeHarness({ mode: 'full' })
  const prompt = promptFor(h.ui.getEnabledGroups())
  assert.ok(prompt.includes('dsh_delegate(mode: "isolated")'), 'prompt chain advertises the isolated rung')

  let active = 0
  let maxActive = 0
  h.rpc.handler = async (params) => {
    active += 1
    maxActive = Math.max(maxActive, active)
    await new Promise((r) => setTimeout(r, 40))
    active -= 1
    const label = params.args && params.args.task ? params.args.task : params.name
    return { ok: true, result: { callId: params.callId, content: 'OK:' + label, isError: false } }
  }

  await h.runner.executeCalls([
    { name: 'dsh_delegate', arguments: { mode: 'isolated', task: 'first' } },
    { name: 'dsh_delegate', arguments: { mode: 'isolated', task: 'second' } },
    { name: 'dsh_delegate_status', arguments: {} },
  ])
  assert.ok(maxActive >= 2, 'rpc handlers overlapped, max concurrency was ' + maxActive)
  assert.equal(h.rpc.calls.length, 3)
  assert.equal(h.adapter.submitted, 1, 'one combined reply for the batch')
  const filled = filledText(h)
  const iFirst = filled.indexOf('OK:first')
  const iSecond = filled.indexOf('OK:second')
  const iStatus = filled.indexOf('OK:dsh_delegate_status')
  assert.ok(iFirst !== -1 && iSecond !== -1 && iStatus !== -1, 'all three results in reply')
  assert.ok(iFirst < iSecond && iSecond < iStatus, 'original order preserved')
  assert.equal(h.pageLock.state(), 'idle')
})

test('dsh_delegate_status bypass completes while a blocking batch still holds the page lock', async () => {
  assert.equal(isControlPlaneCall({ name: 'dsh_delegate_status', arguments: {} }), true)

  const h = makeHarness({ mode: 'full' })
  const prompt = promptFor(h.ui.getEnabledGroups())
  assert.ok(prompt.includes('控制旁路'), 'prompt chain advertises the control-plane bypass')

  let releaseGate
  const gate = new Promise((r) => { releaseGate = r })
  let batchSettled = false
  h.rpc.handler = async (params) => {
    if (params.name === 'dsh_delegate' && params.args && params.args.task === 'blocking') {
      await gate
      return { ok: true, result: { callId: params.callId, content: 'OK:blocking', isError: false } }
    }
    if (params.name === 'dsh_delegate_status') {
      const job = params.args && params.args.job_id ? params.args.job_id : 'none'
      return { ok: true, result: { callId: params.callId, content: 'STATUS_OK:' + job, isError: false } }
    }
    return { ok: true, result: { callId: params.callId, content: 'OK:' + params.name, isError: false } }
  }

  const batch = h.runner.executeCalls([
    { name: 'dsh_delegate', arguments: { task: 'blocking', mode: 'session' } },
  ]).then(() => { batchSettled = true })
  await flush(5)
  assert.equal(h.rpc.calls.length, 1, 'blocking delegate in flight')
  assert.equal(h.pageLock.state(), 'tool-batch')
  assert.equal(h.pageLock.owner(), 'tool-batch')

  h.adapter.response = {
    messageId: 'm-bypass-status',
    text: toolBlock([{ name: 'dsh_delegate_status', purpose: 'poll bypass', arguments: { job_id: 'bypass-job' } }]),
    isComplete: true,
  }
  h.runner.pollOnce()
  h.nowRef.value += 1000
  h.runner.pollOnce()
  await flush(10)

  assert.equal(batchSettled, false, 'blocking batch still running')
  assert.ok(
    h.rpc.calls.some((c) => c.name === 'dsh_delegate_status' && c.args && c.args.job_id === 'bypass-job'),
    'status dispatched via bypass while batch still running',
  )
  assert.equal(h.adapter.submitted, 1, 'bypass reply delivered before the batch finishes')
  assert.ok(filledText(h).includes('STATUS_OK:bypass-job'), 'bypass result in reply')
  assert.equal(h.pageLock.state(), 'tool-batch', 'batch still holds the lock')

  releaseGate()
  await batch
  assert.equal(batchSettled, true)
  assert.equal(h.adapter.submitted, 2, 'batch reply delivered after release')
  assert.ok(filledText(h).includes('OK:blocking'))
  assert.equal(h.pageLock.state(), 'idle')
  assert.equal(h.pageLock.owner(), null)
})

test('interruptActive during a long call returns PageLock to idle and replies INTERRUPTED', async () => {
  const h = makeHarness({ mode: 'full' })
  h.rpc.handler = () => new Promise(() => {})
  const batch = h.runner.executeCalls([{ name: 'read', arguments: { path: 'a.txt' } }])
  await flush(5)
  assert.equal(h.rpc.calls.length, 1, 'long call in flight')
  assert.equal(h.pageLock.state(), 'tool-batch')
  assert.equal(h.pageLock.owner(), 'tool-batch')
  assert.equal(h.pageLock.isLocked(), true)

  h.runner.interruptActive()
  await batch

  assert.equal(h.pageLock.state(), 'idle', 'lock returns to idle after interrupt settles')
  assert.equal(h.pageLock.owner(), null)
  assert.equal(h.pageLock.isLocked(), false)
  assert.equal(h.rpc.aborts.length, 1)
  assert.equal(h.rpc.aborts[0].callId, h.rpc.calls[0].callId)
  assert.equal(h.adapter.submitted, 1, 'terminal reply delivered despite interrupt')
  assert.ok(filledText(h).includes('INTERRUPTED'))
  assert.ok(h.ui.statuses.some((s) => s.text === '已中断'))
})
