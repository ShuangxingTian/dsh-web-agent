import assert from 'node:assert/strict'
import test from 'node:test'
import { ToolRunner } from '../dist/content/tool-runner.js'

const flush = async (times = 6) => { for (let i = 0; i < times; i++) await new Promise((r) => setImmediate(r)) }

function toolBlock(calls) {
  return calls
    .map((c) => '```json\n' + JSON.stringify({ dsh_action: 'call', name: c.name, purpose: c.purpose, arguments: c.arguments ?? {} }) + '\n```')
    .join('\n')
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
    mode: 'ask',
    groups: { file: true, terminal: true, lsp: true, mcp: true, delegate: true, attach: true },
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
  const runner = new ToolRunner({
    adapter,
    rpc,
    ui,
    getTargetSessionId: () => 'sess-1',
    getPathname: () => overrides.pathname ?? '/',
    reportState: (s) => reported.push(s),
    sleep: async () => {},
    now: () => nowRef.value,
  })
  return { runner, adapter, rpc, ui, reported, nowRef }
}

async function drivePoll(h, calls, messageId = 'm1') {
  h.adapter.response = { messageId, text: toolBlock(calls), isComplete: true }
  h.runner.pollOnce()
  h.nowRef.value += 1000
  h.runner.pollOnce()
  await flush()
}

test('readonly mode auto-approves read calls and replies into the chat', async () => {
  const h = makeHarness()
  h.ui.mode = 'readonly'
  await drivePoll(h, [{ name: 'read', purpose: 'read it', arguments: { path: 'a.txt' } }])
  assert.equal(h.rpc.calls.length, 1)
  assert.equal(h.rpc.calls[0].name, 'read')
  assert.equal(h.rpc.calls[0].siteId, 'gemini')
  assert.equal(h.rpc.calls[0].targetSessionId, 'sess-1')
  assert.equal(h.adapter.submitted, 1)
  assert.ok(h.adapter.filled.some((t) => t.includes('OK:read')), 'result filled into prompt')
  assert.ok(h.reported.includes('busy') && h.reported.includes('idle'), 'busy/idle states reported')
})

test('disabled tool group blocks the call without RPC but still replies with the reason', async () => {
  const h = makeHarness()
  h.ui.mode = 'full'
  h.ui.groups = { ...h.ui.groups, file: false }
  await drivePoll(h, [{ name: 'read', arguments: { path: 'a.txt' } }])
  assert.equal(h.rpc.calls.length, 0)
  assert.equal(h.adapter.submitted, 1, 'blocked result still delivered as reply')
  assert.ok(h.adapter.filled.some((t) => t.includes('已在悬浮栏禁用')), 'block reason in reply')
})

test('ask mode parks calls for approval; approve executes, dismiss drops', async () => {
  const h = makeHarness()
  h.ui.mode = 'ask'
  await drivePoll(h, [{ name: 'write', arguments: { path: 'a.txt' } }])
  assert.equal(h.rpc.calls.length, 0)
  assert.equal(h.ui.pendingShown?.length, 1)
  h.runner.approvePending()
  await flush()
  assert.equal(h.rpc.calls.length, 1)
  assert.equal(h.adapter.submitted, 1)

  const h2 = makeHarness()
  h2.ui.mode = 'ask'
  await drivePoll(h2, [{ name: 'write', arguments: { path: 'a.txt' } }])
  h2.runner.dismissPending()
  await flush()
  assert.equal(h2.rpc.calls.length, 0)
  assert.equal(h2.adapter.submitted, 0)
  assert.equal(h2.ui.pendingShown, null)
})

test('non-empty input defers the reply; flush delivers it once the box is cleared', async () => {
  const h = makeHarness()
  h.ui.mode = 'full'
  h.adapter.inputText = 'draft being typed'
  await drivePoll(h, [{ name: 'read', arguments: { path: 'a.txt' } }])
  assert.equal(h.rpc.calls.length, 1)
  assert.equal(h.adapter.submitted, 0, 'input untouched while typing')
  assert.deepEqual(h.ui.pendingCounts, [1])
  await h.runner.flushPendingReplies()
  assert.equal(h.adapter.submitted, 0, 'still deferred while input non-empty')
  h.adapter.inputText = ''
  await h.runner.flushPendingReplies()
  assert.equal(h.adapter.submitted, 1)
  assert.ok(h.adapter.filled.some((t) => t.includes('OK:read')))
})

test('interruptActive aborts the in-flight call and suppresses the reply', async () => {
  const h = makeHarness()
  h.ui.mode = 'full'
  let release
  h.rpc.handler = (params) => new Promise((resolve) => {
    release = () => resolve({ ok: true, result: { callId: params.callId, content: 'late', isError: false } })
  })
  const p = h.runner.executeCalls([{ name: 'read', arguments: { path: 'a.txt' } }])
  await flush()
  assert.equal(h.rpc.calls.length, 1)
  h.runner.interruptActive()
  assert.equal(h.rpc.aborts.length, 1)
  assert.equal(h.rpc.aborts[0].callId, h.rpc.calls[0].callId)
  assert.equal(h.rpc.aborts[0].targetSessionId, 'sess-1')
  release()
  await p
  assert.equal(h.adapter.submitted, 0, 'no reply after interrupt')
  assert.ok(h.ui.statuses.some((s) => s.text === '已中断'))
})

test('interruptActive with no active call only warns', async () => {
  const h = makeHarness()
  h.runner.interruptActive()
  assert.equal(h.rpc.aborts.length, 0)
  assert.ok(h.ui.statuses.some((s) => s.text.includes('没有可中断')))
})

test('attachments from tool results are converted to Files and attached with the reply', async () => {
  const h = makeHarness()
  h.ui.mode = 'full'
  const b64 = Buffer.from([1, 2, 3]).toString('base64')
  h.rpc.handler = async (params) => ({
    ok: true,
    result: {
      callId: params.callId,
      content: 'shot ready',
      isError: false,
      attachments: [{ name: 'pic.png', mimeType: 'image/png', base64: b64, size: 3 }],
    },
  })
  await drivePoll(h, [{ name: 'dsh_attach_file', arguments: { path: 'pic.png' } }])
  assert.equal(h.adapter.attached.length, 1)
  assert.equal(h.adapter.attached[0].name, 'pic.png')
  assert.equal(h.adapter.attached[0].type, 'image/png')
  assert.equal(h.adapter.submitted, 1)
})

test('primeInitial prevents replaying tool blocks already on screen', async () => {
  const h = makeHarness()
  h.ui.mode = 'full'
  const snap = { messageId: 'm0', text: toolBlock([{ name: 'read', arguments: {} }]), isComplete: true }
  h.adapter.response = snap
  h.runner.primeInitial(snap)
  h.runner.pollOnce()
  h.nowRef.value += 1000
  h.runner.pollOnce()
  await flush()
  assert.equal(h.rpc.calls.length, 0)
})

test('failed bridge responses are reported as error results and connection drops', async () => {
  const h = makeHarness()
  h.ui.mode = 'full'
  h.rpc.handler = async () => ({ ok: false, error: 'WebSocket not connected to DSH gateway' })
  await drivePoll(h, [{ name: 'read', arguments: { path: 'a.txt' } }])
  assert.equal(h.adapter.submitted, 1)
  assert.ok(h.adapter.filled.some((t) => t.includes('WebSocket not connected')))
  assert.ok(h.ui.connected.includes(false), 'connected=false surfaced')
})

test('chat switch mid-flight suppresses the reply (anti-crosstalk)', async () => {
  let path = '/chat-a'
  const h = makeHarness({ pathname: undefined })
  // rebuild runner bound to a mutable pathname
  const runner2 = new ToolRunner({
    adapter: h.adapter,
    rpc: h.rpc,
    ui: h.ui,
    getTargetSessionId: () => 'sess-1',
    getPathname: () => path,
    reportState: () => {},
    sleep: async () => {},
    now: () => h.nowRef.value,
  })
  h.ui.mode = 'full'
  h.rpc.handler = async (params) => {
    path = '/chat-b'
    return { ok: true, result: { callId: params.callId, content: 'OK', isError: false } }
  }
  await runner2.executeCalls([{ name: 'read', arguments: { path: 'a.txt' } }])
  assert.equal(h.adapter.submitted, 0)
})
