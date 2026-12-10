import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { WebSocket } from 'ws'
import { LocalWsGateway } from '../dist/transport/gateway.js'
import { registerToolBridge } from '../dist/bridge/index.js'
import { executePtcTool } from '../dist/bridge/ptc-runner.js'
import { executeNativeTools } from '../dist/compat/index.js'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function wsConnect(port) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket('ws://127.0.0.1:' + port, { headers: { origin: 'chrome-extension://e2e' } })
    ws.once('open', () => resolve(ws))
    ws.once('error', reject)
  })
}

async function connectClient(port, token, clientId) {
  const ws = await wsConnect(port)
  const pending = new Map()
  let seq = 0
  ws.on('message', (raw) => {
    let frame
    try { frame = JSON.parse(raw.toString()) } catch { return }
    if (frame.kind !== 'res') return
    const entry = pending.get(frame.id)
    if (!entry) return
    pending.delete(frame.id)
    if (frame.ok) entry.resolve(frame.result)
    else entry.reject(new Error((frame.error?.code ?? 'ERR') + ': ' + (frame.error?.message ?? '')))
  })
  const sendReq = (method, params) => new Promise((resolve, reject) => {
    const id = 'req-' + (++seq)
    pending.set(id, { resolve, reject })
    ws.send(JSON.stringify({ kind: 'req', id, method, params }))
  })
  const hs = await sendReq('handshake', { token, clientId, extensionVersion: 'e2e' })
  assert.ok(hs.sessionToken, 'handshake issues a session token')
  return { ws, sendReq, close: () => { try { ws.terminate() } catch {} } }
}

function presetDefinitions(agent) {
  const preset = agent?.session?.header?.agentPreset ?? 'standard'
  const defs = {
    standard: ['read', 'write', 'edit', 'glob'],
    ptc: ['read', 'terminal_send'],
    minimal: ['grep'],
    cordis: ['read', 'write'],
  }
  return (defs[preset] ?? defs.standard).map((name) => ({ name, description: name + ' tool', parameters: { type: 'object', properties: {} } }))
}

function makeTools() {
  const calls = []
  return {
    calls,
    definitions: (agent) => presetDefinitions(agent),
    execute: async ({ calls: batch, agent }) => {
      const call = batch[0]
      calls.push({ name: call.name, agentId: agent?.id })
      const args = JSON.parse(call.arguments || '{}')
      return { results: [{ callId: call.id, content: [{ type: 'text', text: 'ok:' + call.name + ':' + (args.path ?? '') }], isError: false }] }
    },
  }
}

function makeAgent(id, preset, extra = {}) {
  return {
    id,
    status: extra.status ?? 'idle',
    session: {
      id,
      seq: 10,
      __lastTurn: extra.lastTurn ?? 0,
      __open: extra.open ?? false,
      header: { cwd: 'D:/proj', agentPreset: preset },
    },
    ...(extra.methods ?? {}),
  }
}

async function startBridge({ agents, tools, ptcRuntime, allowTools, maxResultChars, spillDir, subagents }) {
  const gateway = new LocalWsGateway({ host: '127.0.0.1', port: 0 })
  const hostContext = {
    agents: { turnBoundaryOf: (s) => ({ openTurnStartSeq: s?.__open ? 3 : null, lastTurn: s?.__lastTurn ?? 0 }) },
    ...(ptcRuntime ? { ptcRuntime } : {}),
  }
  const unregister = registerToolBridge(gateway, tools, {
    allowTools,
    denyTools: [],
    getAgent: () => agents[0],
    getAgentById: (sessionId) => agents.find((a) => a.id === sessionId || a.session?.id === sessionId),
    listAgents: () => agents,
    hostContext,
    ...(subagents ? { subagents, getSubagents: () => subagents } : {}),
    ...(maxResultChars ? { maxResultChars } : {}),
    ...(spillDir ? { spillDir } : {}),
  })
  const { port, token } = await gateway.start()
  return { gateway, port, token, cleanup: async () => { unregister(); await gateway.stop() } }
}

const call = (sendReq, callId, name, args, targetSessionId, tabId = 1) =>
  sendReq('tools.call', { callId, name, args, siteId: 'gemini', tabId, ...(targetSessionId ? { targetSessionId } : {}) })
const list = (sendReq, targetSessionId, tabId = 1) =>
  sendReq('tools.list', { siteId: 'gemini', tabId, ...(targetSessionId ? { targetSessionId } : {}) })

test('four preset modes over one connection: exposure matrix + contextUpdate on switch', async () => {
  const std = makeAgent('sess-standard', 'standard')
  const ptcA = makeAgent('sess-ptc', 'ptc')
  const minA = makeAgent('sess-minimal', 'minimal')
  const corA = makeAgent('sess-cordis', 'cordis', { status: 'running', lastTurn: 9 })
  const ptcRuntime = {
    timeout: { defaultMs: 60000, maxMs: 300000 },
    resolve: (req) => ({ ...req, cwd: req.cwd ?? 'D:/proj', timeoutMs: req.timeoutMs ?? 60000 }),
    run: async () => ({ logs: [], value: 'ptc-ok' }),
  }
  const bridge = await startBridge({
    agents: [std, ptcA, minA, corA],
    tools: makeTools(),
    ptcRuntime,
    allowTools: ['read', 'write', 'edit', 'glob', 'grep', 'terminal_*', 'dsh_ptc', 'dsh_delegate', 'dsh_delegate_status', 'dsh_delegate_cancel', 'dsh_attach_file', 'run_code'],
  })
  const client = await connectClient(bridge.port, bridge.token, 'e2e-modes')
  try {
    const stdList = await list(client.sendReq, std.id)
    const stdNames = stdList.tools.map((t) => t.name)
    assert.ok(stdNames.includes('read') && stdNames.includes('write') && stdNames.includes('edit'), 'standard exposes its preset tools')
    assert.ok(stdNames.includes('dsh_delegate'), 'standard exposes bridge builtins')
    assert.ok(!stdNames.includes('dsh_ptc'), 'standard must not expose dsh_ptc')
    assert.ok(!stdNames.includes('run_code'))
    assert.equal(stdList.ptcCallableTools, undefined)
    assert.equal(stdList.runtimeContext.agentPreset, 'standard')
    assert.equal(stdList.runtimeContext.sessionStatus, 'idle')

    const ptcList = await list(client.sendReq, ptcA.id)
    const ptcNames = ptcList.tools.map((t) => t.name)
    assert.ok(ptcNames.includes('dsh_ptc'), 'ptc exposes dsh_ptc top-level')
    assert.ok(!ptcNames.includes('read') && !ptcNames.includes('terminal_send'), 'ptc hides native tools top-level')
    assert.deepEqual((ptcList.ptcCallableTools ?? []).map((t) => t.name).sort(), ['read', 'terminal_send'])
    assert.equal(ptcList.runtimeContext.agentPreset, 'ptc')

    const nativeInPtc = await call(client.sendReq, 'm-ptc-read', 'read', { path: 'x' }, ptcA.id)
    assert.equal(nativeInPtc.isError, true, 'top-level native call is rejected in PTC mode')
    const ptcRun = await call(client.sendReq, 'm-ptc-run', 'dsh_ptc', { code: 'return 1' }, ptcA.id)
    assert.equal(ptcRun.isError, false)
    assert.ok(ptcRun.content.includes('ptc-ok'))

    const runCode = await call(client.sendReq, 'm-run-code', 'run_code', { code: 'return 1' }, std.id)
    assert.equal(runCode.isError, true, 'run_code is hard-rejected even with run_code in allowTools')
    assert.ok(runCode.content.includes('cannot be called directly'))

    const minList = await list(client.sendReq, minA.id)
    const minNames = minList.tools.map((t) => t.name)
    assert.ok(minNames.includes('grep'), 'minimal exposes its preset view tools')
    assert.ok(!minNames.includes('read') && !minNames.includes('write') && !minNames.includes('edit'), 'minimal hides read/write/edit')
    assert.ok(!minNames.includes('dsh_ptc'), 'minimal must not expose dsh_ptc')

    const corList = await list(client.sendReq, corA.id)
    const corNames = corList.tools.map((t) => t.name)
    assert.ok(corNames.includes('read') && corNames.includes('write'), 'cordis exposes its preset tools')
    assert.ok(!corNames.includes('dsh_ptc'))

    // Same connection, switch session: contextUpdate must report preset + status change.
    await list(client.sendReq, std.id)
    const switched = await call(client.sendReq, 'm-switch', 'read', { path: 'a.txt' }, corA.id)
    assert.equal(switched.isError, false)
    assert.ok(switched.contextUpdate?.includes('agentPreset: standard -> cordis'), 'contextUpdate reports agentPreset switch: ' + switched.contextUpdate)
    assert.ok(switched.contextUpdate?.includes('sessionStatus: idle -> running'), 'contextUpdate reports sessionStatus switch: ' + switched.contextUpdate)
  } finally {
    client.close()
    await bridge.cleanup()
  }
})
test('dsh_ptc pressure: concurrency capped at 10, 129th subcall capped, zero session append, log undefined, stateOwner never the agent', async () => {
  let appends = 0
  const agent = {
    id: 'press-1', status: 'idle',
    session: { id: 'press-1', header: { cwd: 'D:/proj' }, append: () => { appends += 1 } },
  }
  // executeToolBatch receives log === undefined (compat pipeline path).
  let seenLog = 'unset'
  const fakeModule = {
    ToolExecutionPipeline: class {},
    executeToolBatch: async (input) => {
      seenLog = input.log
      return { results: input.calls.map((c) => ({ callId: c.id, content: [{ type: 'text', text: 'ok' }], isError: false })) }
    },
  }
  await executeNativeTools({}, { calls: [{ type: 'tool-call', id: 'p1', name: 'read', arguments: '{}' }], agent, signal: new AbortController().signal }, { importPipeline: async () => fakeModule })
  assert.equal(seenLog, undefined, 'pipeline batch input must carry log === undefined')

  let inFlight = 0
  let maxInFlight = 0
  const tools = {
    definitions: () => [{ name: 'read', description: 'Read', parameters: { type: 'object' } }, { name: 'run_code', description: 'x', parameters: {} }, { name: 'dsh_delegate', description: 'x', parameters: {} }],
    execute: async ({ calls: batch }) => {
      inFlight += 1
      maxInFlight = Math.max(maxInFlight, inFlight)
      await sleep(15)
      inFlight -= 1
      return { results: [{ callId: batch[0].id, content: [{ type: 'text', text: 'ok' }], isError: false }] }
    },
  }
  let capturedRequest
  const runtime = {
    timeout: { defaultMs: 60000, maxMs: 300000 },
    resolve: (req) => { capturedRequest = req; return { ...req, cwd: req.cwd ?? 'D:/proj', timeoutMs: req.timeoutMs ?? 60000 } },
    run: async (spec) => {
      const read = spec.bindings[0].functions.read
      assert.equal('run_code' in spec.bindings[0].functions, false, 'run_code hard-excluded from bindings')
      assert.equal('dsh_delegate' in spec.bindings[0].functions, false, 'dsh_* hard-excluded from bindings')
      await Promise.all(Array.from({ length: 20 }, () => read({})))
      return { logs: [], value: 'done' }
    },
  }
  const out = await executePtcTool({ ctx: {}, tools, ptcRuntime: runtime, isAllowed: () => true }, { agent, code: 'await Promise.all(20 x tools.read)', signal: new AbortController().signal })
  assert.equal(out.isError, false, out.text)
  assert.ok(maxInFlight <= 10, 'concurrent subcalls throttled to 10, observed max=' + maxInFlight)
  assert.ok(maxInFlight > 1, 'subcalls actually ran in parallel, observed max=' + maxInFlight)
  assert.equal(appends, 0, 'session.append must never be called')
  assert.notEqual(capturedRequest.stateOwner, agent, 'stateOwner must never be the agent')

  const limitedRuntime = {
    timeout: { defaultMs: 60000, maxMs: 300000 },
    resolve: (req) => ({ ...req, cwd: req.cwd ?? 'D:/proj', timeoutMs: req.timeoutMs ?? 60000 }),
    run: async (spec) => {
      const read = spec.bindings[0].functions.read
      try {
        for (let i = 0; i < 130; i += 1) await read({})
        return { logs: [], value: 'unbounded' }
      } catch (err) {
        return { logs: [], error: { kind: 'exception', message: err.message } }
      }
    },
  }
  const limited = await executePtcTool({ ctx: {}, tools, ptcRuntime: limitedRuntime, isAllowed: () => true }, { agent, code: 'loop', signal: new AbortController().signal })
  assert.equal(limited.isError, true)
  assert.ok(limited.text.includes('PTC_SUBCALL_LIMIT'), '129th subcall hits the budget cap without crashing: ' + limited.text)
})

test('dsh_ptc via gateway: timeout clamp captured, oversized output spills to disk, pipeline failure surfaces', async () => {
  const spillDir = await mkdtemp(join(tmpdir(), 'dsh-e2e-spill-'))
  let capturedTimeout
  let mode = 'ok'
  const runtime = {
    timeout: { defaultMs: 60000, maxMs: 45000 },
    resolve: (req) => { capturedTimeout = req.timeoutMs; return { ...req, cwd: req.cwd ?? 'D:/proj', timeoutMs: req.timeoutMs ?? 60000 } },
    run: async (spec) => {
      if (mode === 'bindfail') {
        try { await spec.bindings[0].functions.read({}) } catch (err) { return { logs: [], error: { kind: 'exception', message: err.message } } }
        return { logs: [], value: 'unexpected-ok' }
      }
      return { logs: [], value: 'x'.repeat(50_000) }
    },
  }
  const ptcAgent = makeAgent('sess-ptc2', 'ptc')
  const bridge = await startBridge({
    agents: [ptcAgent],
    tools: makeTools(),
    ptcRuntime: runtime,
    allowTools: ['read', 'dsh_ptc'],
    maxResultChars: 1000,
    spillDir,
  })
  const client = await connectClient(bridge.port, bridge.token, 'e2e-spill')
  try {
    const spilled = await call(client.sendReq, 'spill-1', 'dsh_ptc', { code: 'return big', timeout_ms: 999999 }, ptcAgent.id)
    assert.equal(capturedTimeout, 45000, 'timeout_ms clamped to runtime maxMs')
    assert.equal(spilled.truncated, true, 'oversized output must spill')
    assert.ok(spilled.spillPath && existsSync(spilled.spillPath), 'spill file written: ' + spilled.spillPath)

    mode = 'bindfail'
    const failed = await call(client.sendReq, 'spill-2', 'dsh_ptc', { code: 'await tools.read({})' }, ptcAgent.id)
    assert.equal(failed.isError, true)
    assert.ok(failed.content.includes('NATIVE_PIPELINE_UNAVAILABLE'), 'pipeline load failure in PTC mode is explicit, not a silent fallback: ' + failed.content)
  } finally {
    client.close()
    await bridge.cleanup()
    await rm(spillDir, { recursive: true, force: true })
  }
})
function makeControllableSessionAgent() {
  let releaseIdle = () => {}
  let idlePromise = new Promise((r) => { releaseIdle = r })
  return {
    id: 'sess-main',
    status: 'idle',
    session: { id: 'sess-main', seq: 10, __lastTurn: 5, __open: false, header: { cwd: 'D:/proj', agentPreset: 'standard' } },
    inbox: { nextStep: [], nextTurn: [] },
    followupCalls: [],
    steerCalls: [],
    cancelArgs: null,
    followup(msg) { this.followupCalls.push(msg); this.status = 'running' },
    steer(msg) { this.steerCalls.push(msg) },
    cancel(cause, opts) {
      this.cancelArgs = { cause, opts }
      this.status = 'idle'
      this.inbox.nextStep = []
      this.inbox.nextTurn = []
      releaseIdle()
    },
    whenIdle() { return idlePromise },
    __releaseIdle() { this.status = 'idle'; releaseIdle() },
    __resetIdle() { idlePromise = new Promise((r) => { releaseIdle = r }) },
  }
}

test('busy matrix: status-first, reject/steer/queue/isolated, wait wake-up, cancel clears inbox', async () => {
  const agent = makeControllableSessionAgent()
  const subagents = {
    list: () => ['spawn'],
    getProvider: (name) => ({ name, inheritsParentContext: false }),
    startActivation: async () => ({
      childId: 'child-1',
      result: Promise.resolve({ output: [{ type: 'text', text: 'iso done' }], stopReason: 'completed' }),
      dispose: async () => {},
    }),
  }
  const bridge = await startBridge({
    agents: [agent],
    tools: makeTools(),
    allowTools: ['read', 'dsh_delegate', 'dsh_delegate_status', 'dsh_delegate_cancel'],
    subagents,
  })
  const client = await connectClient(bridge.port, bridge.token, 'e2e-busy')
  const statusOf = async (args, callId) => JSON.parse((await call(client.sendReq, callId, 'dsh_delegate_status', args, agent.id)).content)
  try {
    const idleSnap = await statusOf({}, 'busy-idle')
    assert.equal(idleSnap.status, 'idle')
    assert.equal(idleSnap.agentPreset, 'standard')
    assert.equal(idleSnap.lastTurn, 5)
    assert.equal(idleSnap.openTurn, false)
    assert.equal(idleSnap.sessionId, 'sess-main')

    const started = await call(client.sendReq, 'busy-start', 'dsh_delegate', { task: 'long task', mode: 'session', async: true }, agent.id)
    const { jobId } = JSON.parse(started.content)
    assert.ok(jobId, 'async job id issued: ' + started.content)
    for (let i = 0; i < 100 && agent.followupCalls.length === 0; i += 1) await sleep(5)
    assert.equal(agent.followupCalls.length, 1, 'session job reached the agent')
    assert.equal(agent.status, 'running')

    const runningSnap = await statusOf({}, 'busy-running')
    assert.equal(runningSnap.status, 'running')
    assert.equal(runningSnap.activeJobId, jobId)
    assert.equal(typeof runningSnap.progress?.stepCount, 'number')

    const rejected = await call(client.sendReq, 'busy-reject', 'dsh_delegate', { task: 'second' }, agent.id)
    assert.equal(rejected.isError, true)
    assert.ok(rejected.content.includes('SESSION_BUSY'), 'default reject on busy session: ' + rejected.content)

    const steered = await call(client.sendReq, 'busy-steer', 'dsh_delegate', { task: 'correct course', on_busy: 'steer' }, agent.id)
    assert.equal(steered.isError, false)
    assert.ok(steered.content.includes('steered'), 'steer acknowledged: ' + steered.content)
    assert.equal(agent.steerCalls.length, 1)

    const queued = await call(client.sendReq, 'busy-queue', 'dsh_delegate', { task: 'after this', on_busy: 'queue' }, agent.id)
    assert.equal(queued.isError, false)
    assert.ok(queued.content.includes('queued'), 'queue acknowledged: ' + queued.content)
    assert.equal(agent.followupCalls.length, 2)

    const isolated = await call(client.sendReq, 'busy-iso', 'dsh_delegate', { task: 'side task', mode: 'isolated' }, agent.id)
    assert.equal(isolated.isError, false, 'isolated runs alongside the busy session: ' + isolated.content)
    assert.ok(isolated.content.includes('iso done'))

    const waiting = call(client.sendReq, 'busy-wait', 'dsh_delegate_status', { job_id: jobId, wait_ms: 5000 }, agent.id)
    await sleep(30)
    agent.__releaseIdle()
    const waited = await waiting
    assert.equal(waited.isError, false, 'wait_ms wakes on completion instead of timing out')

    agent.__resetIdle()
    agent.inbox.nextStep = [{ text: 'stale' }]
    const started2 = await call(client.sendReq, 'busy-start2', 'dsh_delegate', { task: 'to cancel', mode: 'session', async: true }, agent.id)
    const job2 = JSON.parse(started2.content).jobId
    for (let i = 0; i < 100 && agent.status !== 'running'; i += 1) await sleep(5)
    assert.equal(agent.status, 'running')
    const cancelled = await call(client.sendReq, 'busy-cancel', 'dsh_delegate_cancel', { job_id: job2 }, agent.id)
    assert.equal(cancelled.isError, false, 'cancel content: ' + cancelled.content)
    assert.ok(cancelled.content.includes('cancelled'), 'job settles cancelled: ' + cancelled.content)
    assert.equal(agent.cancelArgs?.opts?.keepInbox, false, 'cancel clears queued inbox (keepInbox=false)')
    assert.deepEqual(agent.inbox, { nextStep: [], nextTurn: [] })
  } finally {
    client.close()
    await bridge.cleanup()
  }
})
