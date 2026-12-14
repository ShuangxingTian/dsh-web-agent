import assert from 'node:assert/strict'
import test from 'node:test'
import { ToolRunner, isControlPlaneCall, isIsolatedDelegateCall, isParallelSafeCall } from '../dist/content/tool-runner.js'
import { PageLock } from '../dist/content/page-lock.js'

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
    isolatedRunning: [],
    getPermissionMode() { return this.mode },
    getEnabledGroups() { return this.groups },
    setStatus(text, level) { this.statuses.push({ text, level }) },
    appendLog(text, level) { this.logs.push({ text, level }) },
    setExecuting(on) { this.executing.push(on) },
    setIsolatedRunning(on) { this.isolatedRunning.push(on) },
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

test('interruptActive aborts the in-flight call and still replies a terminal INTERRUPTED result', async () => {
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
  assert.equal(h.adapter.submitted, 1, 'terminal INTERRUPTED reply delivered after interrupt')
  assert.ok(h.adapter.filled.some((t) => t.includes('INTERRUPTED')), 'reply carries INTERRUPTED result')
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

function makeLockedRunner(h, pageLock, extra = {}) {
  return new ToolRunner({
    adapter: h.adapter,
    rpc: h.rpc,
    ui: h.ui,
    getTargetSessionId: () => 'sess-1',
    getPathname: () => '/',
    reportState: () => {},
    sleep: async () => {},
    now: () => h.nowRef.value,
    pageLock,
    ...extra,
  })
}

test('executeCalls defers while a web turn holds the page lock', async () => {
  const h = makeHarness()
  const pageLock = new PageLock()
  const generation = pageLock.acquire('web-turn')
  const runner = makeLockedRunner(h, pageLock)
  await runner.executeCalls([{ name: 'read', arguments: { path: 'a.txt' } }])
  assert.equal(h.rpc.calls.length, 0)
  assert.equal(pageLock.owner(), 'web-turn')
  pageLock.release(generation)
  await runner.executeCalls([{ name: 'read', arguments: { path: 'a.txt' } }])
  assert.equal(h.rpc.calls.length, 1)
  assert.equal(pageLock.owner(), null, 'batch lock released after execution')
})

test('one call rejection is encapsulated and the batch continues', async () => {
  const h = makeHarness()
  h.rpc.handler = async (params) => {
    if (params.name === 'read') throw new Error('boom-read')
    return { ok: true, result: { callId: params.callId, content: 'OK:write', isError: false } }
  }
  const runner = makeLockedRunner(h, new PageLock())
  await runner.executeCalls([
    { name: 'read', arguments: {} },
    { name: 'write', arguments: {} },
  ])
  assert.equal(h.rpc.calls.length, 2)
  assert.equal(h.adapter.submitted, 1, 'batch reply still delivered')
  assert.ok(h.adapter.filled.some((t) => t.includes('boom-read')), 'error surfaced in reply')
  assert.ok(h.adapter.filled.some((t) => t.includes('OK:write')))
})

test('a wedged call times out into an error result instead of hanging forever', async () => {
  const h = makeHarness()
  h.rpc.handler = () => new Promise(() => {})
  const runner = makeLockedRunner(h, new PageLock(), { callTimeoutMs: 30 })
  await runner.executeCalls([{ name: 'read', arguments: {} }])
  assert.equal(h.adapter.submitted, 1)
  assert.ok(h.adapter.filled.some((t) => t.includes('TOOL_CALL_TIMEOUT')))
})

test('interrupt settles a hanging call immediately', async () => {
  const h = makeHarness()
  h.rpc.handler = () => new Promise(() => {})
  const runner = makeLockedRunner(h, new PageLock())
  const pending = runner.executeCalls([
    { name: 'read', arguments: {} },
    { name: 'write', arguments: {} },
  ])
  await flush(3)
  assert.equal(h.rpc.calls.length, 1)
  runner.interruptActive()
  await pending
  assert.equal(h.rpc.calls.length, 1, 'batch aborted after first call')
  assert.ok(h.ui.statuses.some((s) => s.text.includes('已中断')))
})

test('flushPendingReplies keeps the queue when delivery fails, clears on success', async () => {
  const h = makeHarness()
  h.ui.mode = 'readonly'
  h.adapter.inputText = 'still typing'
  await drivePoll(h, [{ name: 'read', arguments: { path: 'a.txt' } }])
  assert.equal(h.adapter.submitted, 0, 'reply parked while typing')
  h.adapter.inputText = ''
  h.adapter.fillPrompt = async () => { throw new Error('fill boom') }
  await h.runner.flushPendingReplies()
  assert.equal(h.ui.pendingCounts[h.ui.pendingCounts.length - 1], 1, 'queue retained after failed flush')
  h.adapter.fillPrompt = async (t) => { h.adapter.filled.push(t) }
  await h.runner.flushPendingReplies()
  assert.equal(h.ui.pendingCounts[h.ui.pendingCounts.length - 1], 0, 'queue cleared after successful flush')
  assert.equal(h.adapter.submitted, 1)
})

test('processedKeys is bounded: the oldest key is forgotten past the cap', async () => {
  const h = makeHarness()
  h.ui.mode = 'readonly'
  const first = { messageId: 'm-old', text: toolBlock([{ name: 'read', arguments: { path: 'x' } }]), isComplete: true }
  h.runner.primeInitial(first)
  for (let i = 1; i <= 501; i += 1) {
    h.runner.primeInitial({ messageId: 'm' + i, text: 't' + i, isComplete: true })
  }
  h.adapter.response = first
  h.runner.pollOnce()
  h.nowRef.value += 1000
  h.runner.pollOnce()
  await flush()
  assert.equal(h.rpc.calls.length, 1, 'evicted key is processed again')
})

test('isParallelSafeCall classification', () => {
  assert.equal(isParallelSafeCall({ name: 'dsh_delegate', arguments: { mode: 'isolated' } }), true)
  assert.equal(isParallelSafeCall({ name: 'dsh_delegate', arguments: { mode: 'session' } }), false)
  assert.equal(isParallelSafeCall({ name: 'dsh_delegate', arguments: {} }), false)
  assert.equal(isParallelSafeCall({ name: 'dsh_delegate_status', arguments: {} }), true)
  assert.equal(isParallelSafeCall({ name: 'dsh_get_skill', arguments: {} }), true)
  assert.equal(isParallelSafeCall({ name: 'dsh_delegate_cancel', arguments: {} }), true)
  assert.equal(isParallelSafeCall({ name: 'dsh_attach_file', arguments: {} }), false)
  assert.equal(isParallelSafeCall({ name: 'read', arguments: {} }), false)
})

test('two isolated delegates dispatch truly in parallel, results keep order', async () => {
  const h = makeHarness()
  let releaseFirst
  const gate = new Promise((r) => { releaseFirst = r })
  h.rpc.handler = async (params) => {
    if (params.args?.task === 'first') await gate
    return { ok: true, result: { callId: params.callId, content: 'OK:' + params.args.task, isError: false } }
  }
  const pending = h.runner.executeCalls([
    { name: 'dsh_delegate', arguments: { mode: 'isolated', task: 'first' } },
    { name: 'dsh_delegate', arguments: { mode: 'isolated', task: 'second' } },
  ])
  await flush(5)
  assert.equal(h.rpc.calls.length, 2, 'second dispatched before first resolved')
  releaseFirst()
  await pending
  const filled = h.adapter.filled.join('\n')
  assert.ok(filled.indexOf('OK:first') < filled.indexOf('OK:second'), 'original order preserved')
})

test('two session delegates stay serial', async () => {
  const h = makeHarness()
  let releaseFirst
  const gate = new Promise((r) => { releaseFirst = r })
  h.rpc.handler = async (params) => {
    if (params.args?.task === 'first') await gate
    return { ok: true, result: { callId: params.callId, content: 'OK:' + params.args.task, isError: false } }
  }
  const pending = h.runner.executeCalls([
    { name: 'dsh_delegate', arguments: { mode: 'session', task: 'first' } },
    { name: 'dsh_delegate', arguments: { mode: 'session', task: 'second' } },
  ])
  await flush(5)
  assert.equal(h.rpc.calls.length, 1, 'second waits for first')
  releaseFirst()
  await pending
  assert.equal(h.rpc.calls.length, 2)
})

test('dsh_delegate_cancel bypasses a blocking long-poll batch and unblocks it', async () => {
  const h = makeHarness()
  h.rpc.handler = async (params) => {
    if (params.name === 'dsh_delegate_status') await new Promise(() => {})
    return { ok: true, result: { callId: params.callId, content: 'JOB CANCELLED', isError: false } }
  }
  const batch = h.runner.executeCalls([
    { name: 'dsh_delegate_status', arguments: { job_id: 'j1', wait_ms: 300000 } },
  ])
  await flush(5)
  assert.equal(h.rpc.calls.length, 1, 'long poll in flight')
  h.adapter.response = {
    messageId: 'm-cancel',
    text: toolBlock([{ name: 'dsh_delegate_cancel', arguments: { job_id: 'j1' } }]),
    isComplete: true,
  }
  h.runner.pollOnce()
  h.nowRef.value += 1000
  h.runner.pollOnce()
  await flush(6)
  assert.ok(
    h.rpc.calls.some((c) => c.name === 'dsh_delegate_cancel'),
    'cancel dispatched via bypass while batch still running',
  )
  await batch
  assert.ok(h.ui.statuses.some((s) => s.text.includes('已中断')), 'blocking poll aborted by bypass')
})

test('markMessageProcessed prevents Direction A from picking up the message', async () => {
  const h = makeHarness()
  h.ui.mode = 'readonly'
  const text = toolBlock([{ name: 'read', arguments: { path: 'a.txt' } }])
  h.runner.markMessageProcessed('m1', text)
  await drivePoll(h, [{ name: 'read', arguments: { path: 'a.txt' } }])
  assert.equal(h.rpc.calls.length, 0)
})

test('markMessageProcessed by id alone also blocks pickup', async () => {
  const h = makeHarness()
  h.ui.mode = 'readonly'
  h.runner.markMessageProcessed('m2')
  await drivePoll(h, [{ name: 'read', arguments: { path: 'a.txt' } }], 'm2')
  assert.equal(h.rpc.calls.length, 0)
})

test('isControlPlaneCall classification', () => {
  assert.equal(isControlPlaneCall({ name: 'dsh_delegate_cancel', arguments: {} }), true)
  assert.equal(isControlPlaneCall({ name: 'dsh_delegate_status', arguments: {} }), true)
  assert.equal(isControlPlaneCall({ name: 'dsh_delegate', arguments: { on_busy: 'steer' } }), true)
  assert.equal(isControlPlaneCall({ name: 'dsh_delegate', arguments: { on_busy: 'queue' } }), true)
  assert.equal(isControlPlaneCall({ name: 'dsh_delegate', arguments: { on_busy: 'reject' } }), false)
  assert.equal(isControlPlaneCall({ name: 'dsh_delegate', arguments: { mode: 'isolated' } }), false)
  assert.equal(isControlPlaneCall({ name: 'read', arguments: {} }), false)
})

function makeBlockingBatch(h) {
  let releaseGate
  const gate = new Promise((r) => { releaseGate = r })
  h.rpc.handler = async (params) => {
    if (params.args?.on_busy === 'steer') {
      return { ok: true, result: { callId: params.callId, content: JSON.stringify({ status: 'steered', target: 'next-step' }), isError: false } }
    }
    if (params.args?.on_busy === 'queue') {
      return { ok: true, result: { callId: params.callId, content: JSON.stringify({ status: 'queued', target: 'next-turn' }), isError: false } }
    }
    if (params.name === 'dsh_delegate') await gate
    return { ok: true, result: { callId: params.callId, content: 'OK:' + params.name, isError: false } }
  }
  const batch = h.runner.executeCalls([{ name: 'dsh_delegate', arguments: { task: 'long sync delegate' } }])
  return { batch, releaseGate }
}

for (const onBusy of ['steer', 'queue']) {
  test(`on_busy=${onBusy} bypasses a running sync batch and replies to the web side`, async () => {
    const h = makeHarness()
    const { batch, releaseGate } = makeBlockingBatch(h)
    await flush(5)
    assert.equal(h.rpc.calls.length, 1, 'sync delegate occupies the batch')
    h.adapter.response = {
      messageId: 'm-' + onBusy,
      text: toolBlock([{ name: 'dsh_delegate', arguments: { task: 'correct course', on_busy: onBusy } }]),
      isComplete: true,
    }
    h.runner.pollOnce()
    h.nowRef.value += 1000
    h.runner.pollOnce()
    await flush(8)
    const bypassCall = h.rpc.calls.find((c) => c.args?.on_busy === onBusy)
    assert.ok(bypassCall, onBusy + ' dispatched via bypass while batch running')
    assert.equal(h.adapter.submitted, 1, 'control reply submitted to the web side')
    const filled = h.adapter.filled.join('\n')
    assert.ok(filled.includes(onBusy === 'steer' ? 'steered' : 'queued'), 'structured result in reply')
    assert.ok(filled.includes('OK:dsh_delegate') === false, 'batch result not delivered early')
    releaseGate()
    await batch
  })
}

test('interrupted batch still replies a terminal INTERRUPTED result to the web side', async () => {
  const h = makeHarness()
  let releaseFirst
  const gate = new Promise((r) => { releaseFirst = r })
  h.rpc.handler = async (params) => {
    if (params.name === 'read') await gate
    return { ok: true, result: { callId: params.callId, content: 'OK:' + params.name, isError: false } }
  }
  const batch = h.runner.executeCalls([
    { name: 'read', arguments: { path: 'a.txt' } },
    { name: 'write', arguments: { path: 'b.txt' } },
  ])
  await flush(5)
  assert.equal(h.rpc.calls.length, 1)
  h.runner.interruptActive()
  await batch
  releaseFirst()
  assert.equal(h.adapter.submitted, 1, 'terminal reply delivered despite interrupt')
  const filled = h.adapter.filled.join('\n')
  assert.ok(filled.includes('INTERRUPTED'), 'web side receives explicit INTERRUPTED results')
  assert.equal(h.rpc.calls.length, 1, 'second call never dispatched after interrupt')
})

test('idle dsh_delegate_status(wait_ms) takes the control bypass and never blocks a normal dsh_ptc', async () => {
  const h = makeHarness()
  h.ui.mode = 'full'
  const pageLock = new PageLock()
  const runner = makeLockedRunner(h, pageLock)
  let releaseStatus
  const statusGate = new Promise((r) => { releaseStatus = r })
  h.rpc.handler = async (params) => {
    if (params.name === 'dsh_delegate_status') await statusGate
    return { ok: true, result: { callId: params.callId, content: 'OK:' + params.name, isError: false } }
  }
  h.adapter.response = {
    messageId: 'm-idle-status',
    text: toolBlock([{ name: 'dsh_delegate_status', arguments: { wait_ms: 240000 } }]),
    isComplete: true,
  }
  runner.pollOnce()
  h.nowRef.value += 1000
  runner.pollOnce()
  await flush(5)
  assert.equal(h.rpc.calls.length, 1, 'status dispatched via bypass even while idle')
  assert.equal(h.rpc.calls[0].name, 'dsh_delegate_status')
  assert.equal(pageLock.owner(), null, 'control bypass never acquires the tool-batch lock')
  assert.equal(h.adapter.submitted, 0, 'long status wait still in flight')
  // A subsequent normal call must run to completion despite the pending status wait.
  h.adapter.response = {
    messageId: 'm-idle-ptc',
    text: toolBlock([{ name: 'dsh_ptc', arguments: { code: 'await tools.read({path:"a.txt"})' } }]),
    isComplete: true,
  }
  runner.pollOnce()
  h.nowRef.value += 1000
  runner.pollOnce()
  await flush(8)
  assert.ok(h.rpc.calls.some((c) => c.name === 'dsh_ptc'), 'normal dsh_ptc executed while status wait pending')
  assert.equal(h.adapter.submitted, 1, 'normal reply delivered without waiting for status')
  releaseStatus()
  await flush(8)
  assert.equal(h.adapter.submitted, 2, 'status bypass reply delivered after its wait resolves')
  assert.equal(pageLock.owner(), null)
})

test('mixed control + normal calls in one idle message execute together in ONE combined reply even after the latest message is replaced', async () => {
  const h = makeHarness()
  h.ui.mode = 'full'
  h.rpc.handler = async (params) => {
    if (params.name === 'dsh_delegate_status') {
      // Simulate the new AI turn triggered by the control reply: the
      // original mixed message is no longer the latest response.
      h.adapter.response = { messageId: 'm-next-turn', text: 'plain next turn, no tools', isComplete: true }
    }
    return { ok: true, result: { callId: params.callId, content: 'OK:' + params.name, isError: false } }
  }
  await drivePoll(h, [
    { name: 'dsh_delegate_status', arguments: { job_id: 'j9' } },
    { name: 'read', arguments: { path: 'a.txt' } },
  ], 'm-mixed-idle')
  await flush(10)
  assert.deepEqual(h.rpc.calls.map((c) => c.name), ['dsh_delegate_status', 'read'], 'both control and normal calls executed')
  const filled = h.adapter.filled.join('\n')
  assert.ok(filled.includes('OK:dsh_delegate_status'), 'control result delivered')
  assert.ok(filled.includes('OK:read'), 'normal remainder result delivered, not stranded')
  assert.equal(h.adapter.submitted, 1, 'single combined reply submitted (no early control-only split reply)')
  assert.equal(h.adapter.filled.length, 1, 'exactly one filled reply containing every result')
  const combined = h.adapter.filled[0]
  assert.ok(combined.indexOf('OK:dsh_delegate_status') < combined.indexOf('OK:read'), 'combined reply preserves original block order')
  // Re-polling (same or next message) must not re-execute either call.
  h.runner.pollOnce()
  h.nowRef.value += 1000
  h.runner.pollOnce()
  await flush(6)
  assert.equal(h.rpc.calls.length, 2, 'already-processed keys are deduplicated')
})

test('idle + mixed [dsh_delegate_status, dsh_ptc, dsh_delegate_status] executes all 3 together in one combined submission', async () => {
  const h = makeHarness()
  h.ui.mode = 'full'
  const pageLock = new PageLock()
  const runner = makeLockedRunner(h, pageLock)
  h.rpc.handler = async (params) => {
    if (params.name === 'dsh_delegate_status') {
      // A split control-only reply would trigger this new AI turn and
      // replace the mixed message as latest, stranding the dsh_ptc.
      h.adapter.response = { messageId: 'm-triple-next-turn', text: 'plain next turn, no tools', isComplete: true }
    }
    return {
      ok: true,
      result: { callId: params.callId, content: 'OK:' + params.name + ':' + (params.args?.job_id ?? 'ptc'), isError: false },
    }
  }
  h.adapter.response = {
    messageId: 'm-triple-idle',
    text: toolBlock([
      { name: 'dsh_delegate_status', arguments: { job_id: 'j1' } },
      { name: 'dsh_ptc', arguments: { code: 'await tools.read({path:"a.txt"})' } },
      { name: 'dsh_delegate_status', arguments: { job_id: 'j2' } },
    ]),
    isComplete: true,
  }
  runner.pollOnce()
  h.nowRef.value += 1000
  runner.pollOnce()
  await flush(10)
  assert.deepEqual(
    h.rpc.calls.map((c) => c.name),
    ['dsh_delegate_status', 'dsh_ptc', 'dsh_delegate_status'],
    'all 3 blocks executed in the same turn (dsh_ptc not split off or delayed)',
  )
  assert.equal(h.adapter.submitted, 1, 'exactly one combined submission')
  assert.equal(h.adapter.filled.length, 1, 'exactly one filled reply')
  const combined = h.adapter.filled[0]
  const i1 = combined.indexOf('OK:dsh_delegate_status:j1')
  const i2 = combined.indexOf('OK:dsh_ptc:ptc')
  const i3 = combined.indexOf('OK:dsh_delegate_status:j2')
  assert.ok(i1 !== -1 && i2 !== -1 && i3 !== -1, 'all 3 results present in the combined reply')
  assert.ok(i1 < i2 && i2 < i3, 'combined reply preserves original block order')
  assert.equal(pageLock.owner(), null, 'tool-batch lock released after the combined batch')
  assert.equal(runner.busy, false, 'runner idle after the combined batch')
})

test('idle + pure [dsh_delegate_status(wait_ms: 240000)] uses control bypass and does not block a subsequent dsh_ptc', async () => {
  const h = makeHarness()
  h.ui.mode = 'full'
  const pageLock = new PageLock()
  const runner = makeLockedRunner(h, pageLock)
  let releaseStatus
  const statusGate = new Promise((r) => { releaseStatus = r })
  h.rpc.handler = async (params) => {
    if (params.name === 'dsh_delegate_status') await statusGate
    return { ok: true, result: { callId: params.callId, content: 'OK:' + params.name, isError: false } }
  }
  h.adapter.response = {
    messageId: 'm-pure-status-240s',
    text: toolBlock([{ name: 'dsh_delegate_status', arguments: { wait_ms: 240000 } }]),
    isComplete: true,
  }
  runner.pollOnce()
  h.nowRef.value += 1000
  runner.pollOnce()
  await flush(5)
  assert.deepEqual(h.rpc.calls.map((c) => c.name), ['dsh_delegate_status'], 'pure status dispatched via control bypass while idle')
  assert.equal(pageLock.owner(), null, 'control bypass never acquires the tool-batch lock')
  assert.equal(runner.busy, false, 'long status wait does not mark the runner busy')
  assert.equal(h.adapter.submitted, 0, 'status reply still pending its long wait')
  h.adapter.response = {
    messageId: 'm-pure-ptc-after',
    text: toolBlock([{ name: 'dsh_ptc', arguments: { code: 'await tools.read({path:"a.txt"})' } }]),
    isComplete: true,
  }
  runner.pollOnce()
  h.nowRef.value += 1000
  runner.pollOnce()
  await flush(8)
  assert.ok(h.rpc.calls.some((c) => c.name === 'dsh_ptc'), 'subsequent dsh_ptc executed without waiting for the status wait')
  assert.equal(h.adapter.submitted, 1, 'dsh_ptc reply delivered while status wait still pending')
  assert.ok(h.adapter.filled.join('\n').includes('OK:dsh_ptc'), 'dsh_ptc result delivered')
  releaseStatus()
  await flush(8)
  assert.equal(h.adapter.submitted, 2, 'status bypass reply delivered once its wait resolves')
  assert.equal(pageLock.owner(), null)
})

test('mixed control + normal message arriving during a running batch queues the normal remainder until the batch finishes', async () => {
  const h = makeHarness()
  h.ui.mode = 'full'
  let releaseBatch
  const gate = new Promise((r) => { releaseBatch = r })
  h.rpc.handler = async (params) => {
    if (params.args?.task === 'blocking') await gate
    if (params.name === 'dsh_delegate_status') {
      h.adapter.response = { messageId: 'm-after-control', text: 'next plain turn', isComplete: true }
    }
    return { ok: true, result: { callId: params.callId, content: 'OK:' + params.name, isError: false } }
  }
  const batch = h.runner.executeCalls([{ name: 'dsh_delegate', arguments: { task: 'blocking', mode: 'session' } }])
  await flush(5)
  assert.equal(h.rpc.calls.length, 1, 'blocking batch in flight')
  h.adapter.response = {
    messageId: 'm-mixed-busy',
    text: toolBlock([
      { name: 'dsh_delegate_status', arguments: { job_id: 'j5' } },
      { name: 'read', arguments: { path: 'b.txt' } },
    ]),
    isComplete: true,
  }
  h.runner.pollOnce()
  h.nowRef.value += 1000
  h.runner.pollOnce()
  await flush(8)
  assert.ok(h.rpc.calls.some((c) => c.name === 'dsh_delegate_status'), 'control dispatched via bypass during batch')
  assert.ok(!h.rpc.calls.some((c) => c.name === 'read'), 'normal remainder queued, not run mid-batch')
  releaseBatch()
  await batch
  await flush(10)
  assert.ok(h.rpc.calls.some((c) => c.name === 'read'), 'queued normal remainder executed after batch finished')
  assert.ok(h.adapter.filled.join('\n').includes('OK:read'), 'remainder result delivered')
})

test('interrupting while idle/pending does not poison the next batch', async () => {
  const h = makeHarness()
  h.ui.mode = 'ask'
  await drivePoll(h, [{ name: 'write', arguments: { path: 'a.txt', content: 'x' } }], 'm-pending-write')
  assert.ok(h.ui.pendingShown, 'batch parked awaiting approval')
  h.runner.interruptActive()
  assert.equal(h.rpc.aborts.length, 0, 'no active call to abort while pending')
  h.runner.approvePending()
  await flush(8)
  assert.equal(h.rpc.calls.length, 1, 'approved batch still executes after idle interrupt')
  assert.equal(h.rpc.calls[0].name, 'write')
  assert.ok(!h.adapter.filled.join('\n').includes('INTERRUPTED'), 'next batch not poisoned by earlier interrupt')
})

test('idle dsh_delegate_cancel bypass does not poison the subsequent batch', async () => {
  const h = makeHarness()
  h.ui.mode = 'full'
  await drivePoll(h, [{ name: 'dsh_delegate_cancel', arguments: { job_id: 'j-cancel' } }], 'm-idle-cancel')
  await flush(8)
  assert.deepEqual(h.rpc.calls.map((c) => c.name), ['dsh_delegate_cancel'])
  await drivePoll(h, [{ name: 'read', arguments: { path: 'a.txt' } }], 'm-after-cancel')
  await flush(8)
  assert.ok(h.rpc.calls.some((c) => c.name === 'read'), 'next batch executes after idle cancel bypass')
  assert.ok(h.adapter.filled.join('\n').includes('OK:read'))
})

test('360s TOOL_CALL_TIMEOUT (scaled) triggers rpc.abortTool for the timed-out callId', async () => {
  const h = makeHarness()
  h.rpc.handler = () => new Promise(() => {})
  const runner = makeLockedRunner(h, new PageLock(), { callTimeoutMs: 30 })
  await runner.executeCalls([{ name: 'read', arguments: {} }])
  assert.ok(h.adapter.filled.some((t) => t.includes('TOOL_CALL_TIMEOUT')), 'timeout surfaced as error result')
  assert.equal(h.rpc.aborts.length, 1, 'timeout immediately aborts the underlying run')
  assert.equal(h.rpc.aborts[0].callId, h.rpc.calls[0].callId)
  assert.equal(h.rpc.aborts[0].targetSessionId, 'sess-1')
})

test('in-flight isolated delegate drives the live running indicator', async () => {
  assert.equal(isIsolatedDelegateCall({ name: 'dsh_delegate', arguments: { mode: 'isolated' } }), true)
  assert.equal(isIsolatedDelegateCall({ name: 'dsh_delegate', arguments: { mode: 'session' } }), false)
  assert.equal(isIsolatedDelegateCall({ name: 'read', arguments: {} }), false)
  const h = makeHarness()
  let release
  const gate = new Promise((r) => { release = r })
  h.rpc.handler = async (params) => {
    await gate
    return { ok: true, result: { callId: params.callId, content: 'OK:isolated', isError: false } }
  }
  const pending = h.runner.executeCalls([{ name: 'dsh_delegate', arguments: { mode: 'isolated', task: 'side' } }])
  await flush(5)
  assert.deepEqual(h.ui.isolatedRunning, [true], 'running indicator shown while isolated call in flight')
  assert.ok(h.ui.statuses.some((s) => s.text.includes('isolated 子代理运行中')), 'live isolated status text shown')
  release()
  await pending
  assert.deepEqual(h.ui.isolatedRunning, [true, false], 'running indicator cleared on completion')
})
