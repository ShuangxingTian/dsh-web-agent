import assert from 'node:assert/strict'
import test from 'node:test'
import { createDelegateManager, createResumableRegistry, executeMainAgentDelegation, inspectSessionStatus } from '../dist/bridge/delegate-manager.js'

const tick = () => new Promise((r) => setImmediate(r))
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const agent = { id: 'a', status: 'idle', session: { id: 'a', header: { cwd: 'D:/p' } } }

function fakeSubagents(behavior) {
  return {
    getProvider: (name) => (name === 'spawn' ? { name: 'spawn', inheritsParentContext: false } : undefined),
    startActivation: async () => ({
      childId: 'child',
      name: 'child',
      result: behavior.result(),
      dispose: behavior.dispose ?? (async () => {}),
    }),
  }
}
const okResult = () => Promise.resolve({ output: [{ type: 'text', text: 'done' }], stopReason: 'completed' })
const isolatedArgs = { task: 'do it', mode: 'isolated' }

test('finished jobs are pruned at the retention cap (#6)', async () => {
  const manager = createDelegateManager({
    subagents: fakeSubagents({ result: okResult }),
    maxFinishedJobs: 2,
  })
  const jobs = []
  for (let i = 0; i < 3; i += 1) {
    const job = manager.startJob(agent, 'isolated', isolatedArgs)
    jobs.push(job)
    await job.done
  }
  assert.equal(manager.getJob(jobs[0].id), undefined, 'oldest finished job pruned')
  assert.ok(manager.getJob(jobs[2].id), 'newest finished job retained')
  manager.dispose()
})

test('finished jobs are pruned after the grace TTL on next start (#6)', async () => {
  const manager = createDelegateManager({
    subagents: fakeSubagents({ result: okResult }),
    finishedJobTtlMs: 5,
  })
  const first = manager.startJob(agent, 'isolated', isolatedArgs)
  await first.done
  await sleep(15)
  const second = manager.startJob(agent, 'isolated', isolatedArgs)
  assert.equal(manager.getJob(first.id), undefined, 'expired job pruned at start')
  await second.done
  manager.dispose()
})

test('isolated cancel converges: abort settles the job and dispose runs (#6)', async () => {
  let disposed = false
  const manager = createDelegateManager({
    subagents: fakeSubagents({
      result: () => new Promise(() => {}),
      dispose: async () => { disposed = true },
    }),
    isolatedDisposeTimeoutMs: 200,
    cancelTimeoutMs: 2000,
  })
  const job = manager.startJob(agent, 'isolated', isolatedArgs)
  await tick(); await tick()
  const cancelled = await manager.cancelJob(job)
  assert.equal(cancelled.ok, true)
  assert.equal(disposed, true, 'child dispose executed')
  assert.equal(job.status, 'cancelled')
  manager.dispose()
})

test('isolated cancel reports CANCEL_TIMEOUT instead of faking success (#6)', async () => {
  const manager = createDelegateManager({
    subagents: fakeSubagents({
      result: () => new Promise(() => {}),
      dispose: () => new Promise(() => {}),
    }),
    isolatedDisposeTimeoutMs: 2000,
    cancelTimeoutMs: 100,
  })
  const job = manager.startJob(agent, 'isolated', isolatedArgs)
  await tick(); await tick()
  const cancelled = await manager.cancelJob(job)
  assert.equal(cancelled.ok, false)
  assert.match(cancelled.message ?? '', /CANCEL_TIMEOUT/)
  manager.dispose()
})

test('session cancel finishing after natural completion does not overwrite terminal state (#7)', async () => {
  const idleResolvers = []
  const sessionAgent = {
    id: 's',
    // Starts idle (entry busy-check passes); the delegation followup flips it running.
    status: 'idle',
    session: { id: 's', header: { cwd: 'D:/p' } },
    followup() { this.status = 'running' },
    whenIdle: () => new Promise((r) => idleResolvers.push(r)),
    cancel() {},
  }
  const manager = createDelegateManager({})
  const job = manager.startJob(sessionAgent, 'session', { task: 'do it', mode: 'session' })
  await tick(); await tick()
  const cancelPromise = manager.cancelJob(job)
  await tick(); await tick()
  // The job loop holds the first idle waiter; the cancel path holds another.
  assert.ok(idleResolvers.length >= 2)
  sessionAgent.status = 'idle'
  idleResolvers.shift()() // release only the job loop -> natural completion
  await job.done
  assert.equal(job.status, 'completed')
  for (const resolve of idleResolvers.splice(0)) resolve()
  const cancelled = await cancelPromise
  assert.equal(cancelled.ok, true)
  assert.equal(job.status, 'completed', 'terminal state not overwritten')
  assert.equal(job.cancelRequested, false)
  manager.dispose()
})

// --- on_busy matrix (session steer / queue, fail-closed reject) ---

const sig = () => new AbortController().signal

function busyAgent(calls, overrides = {}) {
  return {
    id: 'a',
    status: 'running',
    session: { id: 'a', seq: 3, header: { cwd: 'D:/p' } },
    steer: (m) => calls.steer.push(m),
    send: (m, t, w) => calls.send.push([m, t, w]),
    followup: (m) => calls.followup.push(m),
    whenIdle: async () => {},
    inbox: { nextStep: [{}], nextTurn: [{}, {}] },
    ...overrides,
  }
}
const mkCalls = () => ({ steer: [], send: [], followup: [] })

test('on_busy=steer on a busy session injects next-step and returns structured result', async () => {
  const calls = mkCalls()
  const res = await executeMainAgentDelegation(busyAgent(calls), undefined, { task: 'correct course', on_busy: 'steer' }, sig())
  assert.equal(res.isError, false)
  const parsed = JSON.parse(res.text)
  assert.equal(parsed.status, 'steered')
  assert.equal(parsed.target, 'next-step')
  assert.deepEqual(parsed.inbox, { nextStep: 1, nextTurn: 2 })
  assert.equal(calls.steer.length, 1)
  assert.ok(calls.steer[0].content[0].text.includes('correct course'))
  assert.equal(calls.followup.length, 0)
})

test('on_busy=steer falls back to send(next-step) on send-only agents', async () => {
  const calls = mkCalls()
  const agent = busyAgent(calls, { steer: undefined })
  const res = await executeMainAgentDelegation(agent, undefined, { task: 't', on_busy: 'steer' }, sig())
  assert.equal(JSON.parse(res.text).status, 'steered')
  assert.equal(calls.send.length, 1)
  assert.equal(calls.send[0][1], 'next-step')
  assert.equal(calls.send[0][2], true)
})

test('on_busy=steer without steer/send returns STEER_UNAVAILABLE', async () => {
  const calls = mkCalls()
  const agent = busyAgent(calls, { steer: undefined, send: undefined })
  const res = await executeMainAgentDelegation(agent, undefined, { task: 't', on_busy: 'steer' }, sig())
  assert.equal(res.isError, true)
  assert.match(res.text, /STEER_UNAVAILABLE:/)
})

test('on_busy=queue on a busy session queues next-turn and returns structured result', async () => {
  const calls = mkCalls()
  const res = await executeMainAgentDelegation(busyAgent(calls), undefined, { task: 'later please', on_busy: 'queue' }, sig())
  assert.equal(res.isError, false)
  const parsed = JSON.parse(res.text)
  assert.equal(parsed.status, 'queued')
  assert.equal(parsed.target, 'next-turn')
  assert.deepEqual(parsed.inbox, { nextStep: 1, nextTurn: 2 })
  assert.equal(calls.followup.length, 1)
  assert.equal(calls.steer.length, 0)
})

test('on_busy=queue without followup/send returns MAIN_AGENT_UNAVAILABLE', async () => {
  const calls = mkCalls()
  const agent = busyAgent(calls, { followup: undefined, send: undefined })
  const res = await executeMainAgentDelegation(agent, undefined, { task: 't', on_busy: 'queue' }, sig())
  assert.equal(res.isError, true)
  assert.match(res.text, /MAIN_AGENT_UNAVAILABLE:/)
  assert.equal(calls.steer.length, 0, 'queue must not steer as a fallback')
})

test('on_busy default (reject) on a busy session keeps SESSION_BUSY and delivers nothing', async () => {
  const calls = mkCalls()
  const res = await executeMainAgentDelegation(busyAgent(calls), undefined, { task: 't' }, sig())
  assert.equal(res.isError, true)
  assert.match(res.text, /SESSION_BUSY:/)
  assert.equal(calls.steer.length + calls.send.length + calls.followup.length, 0)
})

test('on_busy=steer on an idle session runs the normal session flow', async () => {
  const calls = mkCalls()
  const agent = busyAgent(calls, { status: 'idle' })
  const res = await executeMainAgentDelegation(agent, undefined, { task: 't', on_busy: 'steer' }, sig())
  assert.equal(res.isError, false)
  assert.equal(calls.followup.length, 1, 'normal followup flow')
  assert.equal(calls.steer.length, 0, 'steer not used when idle')
})

test('running session job statusResult exposes progress + inbox', async () => {
  let handler
  let resolveIdle
  const idlePromise = new Promise((r) => { resolveIdle = r })
  const progressAgent = {
    id: 'a',
    status: 'idle',
    session: { id: 'a', seq: 3, header: { cwd: 'D:/p' } },
    ctx: { on: (_ev, fn) => { handler = fn; return () => {} } },
    inbox: { nextStep: [{}], nextTurn: [{}, {}] },
    followup() { this.status = 'running' },
    whenIdle: () => idlePromise,
  }
  const manager = createDelegateManager({})
  const job = manager.startJob(progressAgent, 'session', { task: 'x', mode: 'session' })
  await tick(); await tick()
  assert.ok(handler, 'session-event subscription captured')
  handler(progressAgent.session, {
    type: 'assistant/message',
    seq: 5,
    data: { message: { content: [{ type: 'tool-call', name: 'read' }] } },
  })
  await tick()
  const parsed = JSON.parse(manager.statusResult(job).text)
  assert.equal(parsed.status, 'running')
  assert.ok(parsed.stepCount >= 1)
  assert.equal(parsed.lastTool, 'read')
  assert.equal(parsed.lastStep, 'assistant/message')
  assert.equal(typeof parsed.lastActivityAt, 'number')
  assert.deepEqual(parsed.inbox, { nextStep: 1, nextTurn: 2 })
  assert.equal(typeof parsed.elapsedMs, 'number')
  progressAgent.status = 'idle'
  resolveIdle()
  await job.done
  manager.dispose()
})

test('isolated mode rejects on_busy queue/steer outright', async () => {
  let activations = 0
  const svc = fakeSubagents({ result: okResult, dispose: async () => { activations += 1 } })
  for (const onBusy of ['queue', 'steer']) {
    const res = await executeMainAgentDelegation(agent, svc, { task: 't', mode: 'isolated', on_busy: onBusy }, sig())
    assert.equal(res.isError, true)
    assert.match(res.text, /ON_BUSY_UNSUPPORTED:/)
  }
  assert.equal(activations, 0, 'isolated child never started')
})

test('inspectSessionStatus: idle snapshot carries preset + turn boundary', async () => {
  const a = { id: 's1', status: 'idle', session: { id: 'sess-1', header: { cwd: 'D:/p' } } }
  const ctx = {
    agents: { turnBoundaryOf: () => ({ openTurnStartSeq: null, lastTurn: 4 }) },
    agentPresets: { presetForSession: () => 'ptc' },
  }
  const snap = await inspectSessionStatus(ctx, a, 0, new AbortController().signal)
  assert.equal(snap.status, 'idle')
  assert.equal(snap.sessionId, 'sess-1')
  assert.equal(snap.agentPreset, 'ptc')
  assert.equal(snap.lastTurn, 4)
  assert.equal(snap.openTurn, false)
  assert.equal(snap.activeJobId, undefined)
})

test('inspectSessionStatus: open turn + active job progress/inbox surfaced', async () => {
  const a = { id: 's1', status: 'running', session: { id: 'sess-1', header: {} }, inbox: { nextStep: [1], nextTurn: [] } }
  const ctx = { agents: { turnBoundaryOf: () => ({ openTurnStartSeq: 12, lastTurn: 2 }) } }
  const job = { id: 'job-1', stepCount: 3, lastTool: 'read', lastStep: 'assistant', lastActivityAt: 42 }
  const snap = await inspectSessionStatus(ctx, a, 0, new AbortController().signal, job)
  assert.equal(snap.status, 'running')
  assert.equal(snap.openTurn, true)
  assert.equal(snap.activeJobId, 'job-1')
  assert.deepEqual(snap.progress, { stepCount: 3, lastTool: 'read', lastStep: 'assistant', lastActivityAt: 42 })
  assert.deepEqual(snap.inbox, { nextStep: 1, nextTurn: 0 })
})

test('inspectSessionStatus: waitMs blocks until idle, budget returns running', async () => {
  const flipping = {
    id: 's1', status: 'running', session: { id: 'sess-1', header: {} },
    whenIdle: () => new Promise((r) => setTimeout(() => { flipping.status = 'idle'; r() }, 30)),
  }
  const waited = await inspectSessionStatus({}, flipping, 5000, new AbortController().signal)
  assert.equal(waited.status, 'idle')
  const stuck = { id: 's1', status: 'running', session: { id: 'sess-1', header: {} }, whenIdle: () => new Promise(() => {}) }
  const startedAt = Date.now()
  const timed = await inspectSessionStatus({}, stuck, 40, new AbortController().signal)
  assert.equal(timed.status, 'running')
  assert.ok(Date.now() - startedAt < 1000, 'wait budget must bound the inspection')
})

test('runningSessionJob exposes the owning session job', async () => {
  const manager = createDelegateManager({ subagents: fakeSubagents({ result: () => new Promise(() => {}) }), isolatedDisposeTimeoutMs: 50 })
  const job = manager.startJob(agent, 'session', { task: 'long' })
  assert.equal(manager.runningSessionJob('a')?.id, job.id)
  assert.equal(manager.runningSessionJob('other'), undefined)
  manager.dispose()
})

// --- 0.3.0-rc.1 isolated: progress watch, PI_AI_ERROR fast-fail, real
// --- cancel convergence, resume_job_id retention ---

async function within(promise, ms) {
  let timer
  const result = await Promise.race([
    promise.then(() => 'done'),
    new Promise((resolve) => { timer = setTimeout(() => resolve('timeout'), ms) }),
  ])
  clearTimeout(timer)
  return result
}

function fakeChildAgent() {
  const cancelCalls = []
  const idleResolvers = []
  const child = {
    id: 'child-1',
    status: 'running',
    session: { id: 'child-1', seq: 0, header: { cwd: 'D:/p' } },
    cancelCalls,
    cancel(cause, opts) {
      cancelCalls.push([cause, opts])
      child.setIdle()
    },
    setIdle() {
      child.status = 'idle'
      for (const resolve of idleResolvers.splice(0)) resolve()
    },
    whenIdle() {
      if (child.status !== 'running') return Promise.resolve()
      return new Promise((r) => idleResolvers.push(r))
    },
  }
  return child
}

function fakeIsolatedCtx(childAgent) {
  const handlers = {}
  const ctx = {
    on(event, fn) {
      handlers[event] ??= []
      handlers[event].push(fn)
      return () => { handlers[event] = (handlers[event] ?? []).filter((f) => f !== fn) }
    },
    agents: { get: (id) => (id === childAgent.id ? childAgent : undefined) },
  }
  const emit = (event, ...args) => { for (const fn of [...(handlers[event] ?? [])]) fn(...args) }
  return { ctx, handlers, emit }
}

function fakeEventedSubagents(childAgent, behavior) {
  return {
    getProvider: (name) => (name === 'spawn' ? { name: 'spawn', inheritsParentContext: false } : undefined),
    startActivation: async () => ({
      childId: childAgent.id,
      name: childAgent.id,
      messageId: 'msg-1',
      result: behavior.result(),
      dispose: behavior.dispose ?? (async () => {}),
    }),
    ...(behavior.sendMessage ? { sendMessage: behavior.sendMessage } : {}),
  }
}

test('isolated job progress folds child session events live and surfaced in session status', async () => {
  const child = fakeChildAgent()
  const { ctx, emit } = fakeIsolatedCtx(child)
  let resolveResult
  const resultPromise = new Promise((r) => { resolveResult = r })
  let disposed = false
  const service = fakeEventedSubagents(child, {
    result: () => resultPromise,
    dispose: async () => { disposed = true },
  })
  const manager = createDelegateManager({ subagents: service, ctx, isolatedDisposeTimeoutMs: 200 })
  const job = manager.startJob(agent, 'isolated', isolatedArgs)
  await tick(); await tick(); await tick()
  assert.equal(job.childId, 'child-1')
  emit('session/event', child.session, { type: 'assistant/message', seq: 5, data: { message: { content: [{ type: 'tool-call', name: 'read' }] } } })
  emit('session/event', child.session, { type: 'assistant/message', seq: 6, data: { message: { content: [{ type: 'text', text: 'working' }] } } })
  await tick()
  const running = JSON.parse(manager.statusResult(job).text)
  assert.equal(running.status, 'running')
  assert.ok(running.stepCount >= 2, 'stepCount folded: ' + JSON.stringify(running))
  assert.equal(running.lastTool, 'read')
  assert.equal(running.childId, 'child-1')
  assert.equal(running.lastStep, 'assistant/message')
  assert.equal(typeof running.lastActivityAt, 'number')
  assert.ok(manager.runningIsolatedJobs('a').some((j) => j.id === job.id))
  const snap = await inspectSessionStatus(ctx, agent, 0, sig(), undefined, manager.runningIsolatedJobs('a'))
  assert.equal(snap.isolatedJobs?.length, 1)
  assert.equal(snap.isolatedJobs?.[0]?.childId, 'child-1')
  assert.equal(snap.isolatedJobs?.[0]?.lastTool, 'read')
  resolveResult({ output: [{ type: 'text', text: 'done' }], stopReason: 'completed' })
  assert.equal(await within(job.done, 2000), 'done')
  assert.equal(job.text, 'done')
  assert.equal(disposed, true, 'non-continuable child disposed on finish')
  manager.dispose()
})

test('isolated PI_AI_ERROR fails fast (no result wait) and retains the resumable handle', async () => {
  const child = fakeChildAgent()
  const { ctx, emit } = fakeIsolatedCtx(child)
  let disposed = false
  const service = fakeEventedSubagents(child, {
    result: () => new Promise(() => {}),
    dispose: async () => { disposed = true },
    sendMessage: async () => 'msg-2',
  })
  const manager = createDelegateManager({ subagents: service, ctx, isolatedDisposeTimeoutMs: 200 })
  const job = manager.startJob(agent, 'isolated', isolatedArgs)
  await tick(); await tick(); await tick()
  emit('agent/error', { agent: child, turn: 1, step: 1, error: Object.assign(new Error('model route down'), { code: 'PI_AI_ERROR' }) })
  assert.equal(await within(job.done, 1000), 'done', 'job must settle fast on agent/error, not hang for the result')
  assert.equal(job.isError, true)
  assert.match(job.text ?? '', /PI_AI_ERROR/)
  assert.match(job.text ?? '', /model route down/)
  assert.equal(disposed, false, 'continuable child retained for resume instead of disposed on failure')
  assert.ok(job.resumeJobId, 'resume handle surfaced')
  assert.ok((job.text ?? '').includes('resume_job_id: ' + job.resumeJobId))
  assert.equal(manager.resumableRegistry.get(job.id)?.childId, 'child-1', 'job id aliases the resumable handle')
  manager.dispose()
  await tick()
  assert.equal(disposed, true, 'manager dispose releases retained handles')
})

test('sync isolated abort cancels the live child (abort cause) and disposes the run', async () => {
  const child = fakeChildAgent()
  const { ctx } = fakeIsolatedCtx(child)
  let disposed = false
  const service = fakeEventedSubagents(child, {
    result: () => new Promise(() => {}),
    dispose: async () => { disposed = true },
  })
  const controller = new AbortController()
  const promise = executeMainAgentDelegation(agent, service, isolatedArgs, controller.signal, {
    ctx,
    resumableRegistry: createResumableRegistry(),
  })
  await tick(); await tick(); await tick()
  controller.abort(new Error('Aborted by browser extension'))
  const res = await promise
  assert.equal(res.isError, true)
  assert.match(res.text, /ISOLATED_DELEGATE_FAILED/)
  assert.equal(child.cancelCalls.length, 1)
  assert.deepEqual(child.cancelCalls[0], [{ kind: 'abort' }, { keepInbox: false }])
  assert.equal(disposed, true)
})

test('async isolated cancel converges on real child cancel + dispose (job cancelled, never faked)', async () => {
  const child = fakeChildAgent()
  const { ctx } = fakeIsolatedCtx(child)
  let disposed = false
  const service = fakeEventedSubagents(child, {
    result: () => new Promise(() => {}),
    dispose: async () => { disposed = true },
  })
  const manager = createDelegateManager({ subagents: service, ctx, isolatedDisposeTimeoutMs: 200, cancelTimeoutMs: 2000 })
  const job = manager.startJob(agent, 'isolated', isolatedArgs)
  await tick(); await tick(); await tick()
  const cancelled = await manager.cancelJob(job)
  assert.equal(cancelled.ok, true)
  assert.equal(child.cancelCalls.length, 1)
  assert.deepEqual(child.cancelCalls[0], [{ kind: 'abort' }, { keepInbox: false }])
  assert.equal(disposed, true)
  assert.equal(job.status, 'cancelled')
  manager.dispose()
})

test('resume_job_id continues a retained child via sendMessage(sender, childId, content, {signal})', async () => {
  const child = fakeChildAgent()
  const { ctx, emit } = fakeIsolatedCtx(child)
  let disposed = false
  const sent = []
  const service = fakeEventedSubagents(child, {
    result: () => new Promise(() => {}),
    dispose: async () => { disposed = true },
    sendMessage: async (sender, targetId, content, opts) => {
      sent.push([sender, targetId, content, opts])
      child.status = 'running'
      queueMicrotask(() => {
        emit('session/event', child.session, { type: 'assistant/message', seq: 10, data: { message: { content: [{ type: 'text', text: 'resumed done' }] } } })
        child.setIdle()
      })
      return 'msg-2'
    },
  })
  const manager = createDelegateManager({ subagents: service, ctx, isolatedDisposeTimeoutMs: 200 })
  const first = manager.startJob(agent, 'isolated', isolatedArgs)
  await tick(); await tick(); await tick()
  emit('agent/error', { agent: child, turn: 1, step: 1, error: Object.assign(new Error('route down'), { code: 'PI_AI_ERROR' }) })
  assert.equal(await within(first.done, 1000), 'done')
  assert.ok(first.resumeJobId)
  child.setIdle()
  const second = manager.startJob(agent, 'isolated', { task: 'continue please', mode: 'isolated', resume_job_id: first.resumeJobId })
  assert.equal(await within(second.done, 2000), 'done')
  assert.equal(sent.length, 1)
  assert.equal(sent[0][0], agent, 'sender is the exact parent agent')
  assert.equal(sent[0][1], 'child-1')
  assert.ok(sent[0][2][0].text.includes('continue please'))
  assert.ok(sent[0][3]?.signal instanceof AbortSignal)
  assert.equal(second.isError, false)
  assert.ok((second.text ?? '').includes('resumed done'), second.text)
  assert.equal(disposed, false, 'child re-retained after resume')
  manager.dispose()
  await tick()
  assert.equal(disposed, true)
})

test('resume_job_id also continues a child retained after a successful run', async () => {
  const child = fakeChildAgent()
  const { ctx, emit } = fakeIsolatedCtx(child)
  let disposed = false
  const service = fakeEventedSubagents(child, {
    result: okResult,
    dispose: async () => { disposed = true },
    sendMessage: async () => {
      child.status = 'running'
      queueMicrotask(() => {
        emit('session/event', child.session, { type: 'assistant/message', seq: 10, data: { message: { content: [{ type: 'text', text: 'second leg' }] } } })
        child.setIdle()
      })
      return 'msg-2'
    },
  })
  const manager = createDelegateManager({ subagents: service, ctx, isolatedDisposeTimeoutMs: 200 })
  const first = manager.startJob(agent, 'isolated', isolatedArgs)
  assert.equal(await within(first.done, 2000), 'done')
  assert.equal(first.isError, false)
  assert.ok(first.resumeJobId, 'successful continuable run retained')
  assert.equal(disposed, false)
  child.setIdle()
  const second = manager.startJob(agent, 'isolated', { task: 'one more leg', mode: 'isolated', resume_job_id: first.id })
  assert.equal(await within(second.done, 2000), 'done')
  assert.ok((second.text ?? '').includes('second leg'), second.text)
  manager.dispose()
})

// DSH 0.3.0-rc.1 sendMessage resolves at inbox admission (steer delivery
// returns the message id while the child is still idle with the follow-up
// merely queued); the resumed text only appears once the admitted turn
// actually runs idle -> running -> idle. Resume must wait for that turn.
test('resume_job_id waits for the admitted turn to run and settle (0.3 admission race)', async () => {
  const child = fakeChildAgent()
  const { ctx, emit, handlers } = fakeIsolatedCtx(child)
  let disposed = false
  let subscribedBeforeSend = false
  const service = fakeEventedSubagents(child, {
    result: okResult,
    dispose: async () => { disposed = true },
    sendMessage: async () => {
      subscribedBeforeSend = (handlers['session/event']?.length ?? 0) > 0
        && (handlers['agent/status']?.length ?? 0) > 0
        && (handlers['agent/error']?.length ?? 0) > 0
      // Inbox admission while still idle: queued, resolves immediately.
      child.status = 'idle'
      child.inbox.nextStep.push({ id: 'msg-2' })
      setTimeout(() => {
        child.inbox.nextStep.length = 0 // claimed by the agent loop
        emit('agent/inbox/claimed', { agent: child })
        child.status = 'running'
        emit('agent/status', { agent: child, status: 'running' })
        child.session.seq = 8
        emit('session/event', child.session, { type: 'turn/start', seq: 8, data: {} })
        child.session.seq = 9
        emit('session/event', child.session, {
          type: 'assistant/message', seq: 9,
          data: { message: { content: [{ type: 'reasoning', text: 'secret-reasoning' }, { type: 'text', text: 'resumed after admission' }] } },
        })
        child.session.seq = 10
        emit('session/event', child.session, { type: 'turn/end', seq: 10, data: {} })
        child.setIdle()
        emit('agent/status', { agent: child, status: 'idle' })
      }, 20)
      return 'msg-2'
    },
  })
  const manager = createDelegateManager({ subagents: service, ctx, isolatedDisposeTimeoutMs: 200 })
  const first = manager.startJob(agent, 'isolated', isolatedArgs)
  assert.equal(await within(first.done, 2000), 'done')
  assert.ok(first.resumeJobId, 'successful continuable run retained')
  child.inbox = { nextStep: [], nextTurn: [] }
  child.session.seq = 7
  child.setIdle()
  const second = manager.startJob(agent, 'isolated', { task: 'continue please', mode: 'isolated', resume_job_id: first.resumeJobId })
  await sleep(10)
  assert.equal(second.status, 'running', 'resume must not settle on admission while the turn is still queued')
  assert.equal(await within(second.done, 2000), 'done')
  assert.equal(subscribedBeforeSend, true, 'session/status/error listeners subscribed BEFORE sendMessage')
  assert.equal(second.isError, false)
  assert.ok((second.text ?? '').includes('resumed after admission'), second.text)
  assert.ok(!(second.text ?? '').includes('secret-reasoning'), 'reasoning must never leak: ' + second.text)
  assert.equal(disposed, false, 'child re-retained after resume')
  manager.dispose()
})

test('resume_job_id settles when the resumed turn finishes before sendMessage returns', async () => {
  const child = fakeChildAgent()
  const { ctx, emit, handlers } = fakeIsolatedCtx(child)
  let subscribedBeforeSend = false
  const service = fakeEventedSubagents(child, {
    result: okResult,
    sendMessage: async () => {
      subscribedBeforeSend = (handlers['session/event']?.length ?? 0) > 0
      // Fast completion: the whole turn runs synchronously during the
      // send call, before its promise resolves to the caller.
      child.status = 'running'
      emit('agent/status', { agent: child, status: 'running' })
      child.session.seq = 10
      emit('session/event', child.session, {
        type: 'assistant/message', seq: 10,
        data: { message: { content: [{ type: 'text', text: 'fast resumed text' }] } },
      })
      child.session.seq = 11
      emit('session/event', child.session, { type: 'turn/end', seq: 11, data: {} })
      child.setIdle()
      emit('agent/status', { agent: child, status: 'idle' })
      return 'msg-fast'
    },
  })
  const manager = createDelegateManager({ subagents: service, ctx, isolatedDisposeTimeoutMs: 200 })
  const first = manager.startJob(agent, 'isolated', isolatedArgs)
  assert.equal(await within(first.done, 2000), 'done')
  assert.ok(first.resumeJobId)
  child.inbox = { nextStep: [], nextTurn: [] }
  child.session.seq = 5
  child.setIdle()
  const second = manager.startJob(agent, 'isolated', { task: 'continue please', mode: 'isolated', resume_job_id: first.resumeJobId })
  assert.equal(await within(second.done, 2000), 'done')
  assert.equal(subscribedBeforeSend, true, 'listeners subscribed BEFORE sendMessage')
  assert.equal(second.isError, false)
  assert.ok((second.text ?? '').includes('fast resumed text'), second.text)
  manager.dispose()
})

test('resume_job_id survives restoreTarget swapping in a brand-new Agent instance (0.3.0-rc.2 empty-text regression)', async () => {
  // Faithful 0.3.0-rc.2 restoreTarget simulation: the retained child is
  // disposed/frozen (old instance status idle, old session seq=5 with
  // only pre-turn history); sendMessage materializes a NEW Agent
  // instance (same childId, fresh session seq restarting at 0), swaps
  // ctx.agents.get(childId) to it, and the new turn's events are only
  // delivered to { global: true } listeners (child-scope gate).
  const oldChild = fakeChildAgent()
  oldChild.session.seq = 5
  oldChild.session.snapshotEvents = () => [
    { type: 'assistant/message', seq: 5, data: { message: { content: [{ type: 'text', text: 'first leg old text' }] } } },
  ]
  let liveChild = oldChild
  let restoredChild = null
  const globalHandlers = {}
  const scopedHandlers = {}
  const subOpts = []
  const ctx = {
    on(event, fn, opts) {
      subOpts.push([event, opts])
      const bucket = opts?.global === true ? globalHandlers : scopedHandlers
      bucket[event] ??= []
      bucket[event].push(fn)
      return () => { bucket[event] = (bucket[event] ?? []).filter((f) => f !== fn) }
    },
    agents: { get: (id) => (id === liveChild.id ? liveChild : undefined) },
  }
  const emit = (event, ...args) => { for (const fn of [...(globalHandlers[event] ?? [])]) fn(...args) }
  let disposed = false
  const service = fakeEventedSubagents(oldChild, {
    result: okResult,
    dispose: async () => { disposed = true },
    sendMessage: async () => {
      // restoreTarget: brand-new Agent instance, same childId.
      restoredChild = fakeChildAgent()
      restoredChild.session = {
        id: 'child-1',
        seq: 0,
        header: { cwd: 'D:/p' },
        snapshotEvents: () => [
          { type: 'turn/start', seq: 1, data: {} },
          { type: 'assistant/message', seq: 2, data: { message: { content: [{ type: 'text', text: 'restored resumed text' }] } } },
          { type: 'turn/end', seq: 3, data: {} },
        ],
      }
      restoredChild.inbox = { nextStep: [], nextTurn: [] }
      liveChild = restoredChild // registry swap happens before the turn runs
      restoredChild.status = 'running'
      emit('agent/status', { agent: restoredChild, status: 'running' })
      restoredChild.session.seq = 1
      emit('session/event', restoredChild.session, { type: 'turn/start', seq: 1, data: {} })
      restoredChild.session.seq = 2
      emit('session/event', restoredChild.session, {
        type: 'assistant/message', seq: 2,
        data: { message: { content: [{ type: 'text', text: 'restored resumed text' }] } },
      })
      restoredChild.session.seq = 3
      emit('session/event', restoredChild.session, { type: 'turn/end', seq: 3, data: {} })
      restoredChild.setIdle()
      emit('agent/status', { agent: restoredChild, status: 'idle' })
      return 'msg-restored'
    },
  })
  const manager = createDelegateManager({ subagents: service, ctx, isolatedDisposeTimeoutMs: 200 })
  const first = manager.startJob(agent, 'isolated', isolatedArgs)
  assert.equal(await within(first.done, 2000), 'done')
  assert.ok(first.resumeJobId, 'first run retained for resume')
  assert.equal(disposed, false)
  oldChild.setIdle() // frozen old instance: idle forever, seq stuck at 5
  subOpts.length = 0 // only registrations from the resume phase matter below
  const second = manager.startJob(agent, 'isolated', { task: 'continue please', mode: 'isolated', resume_job_id: first.resumeJobId })
  assert.equal(await within(second.done, 3000), 'done', 'resume must settle (not hang on the restored turn)')
  assert.ok(restoredChild, 'sendMessage restored a new Agent instance')
  assert.equal(second.isError, false)
  assert.ok((second.text ?? '').includes('restored resumed text'), 'exact restored-turn text returned, got: ' + second.text)
  assert.ok(!(second.text ?? '').includes('first leg old text'), 'stale pre-restore text must not leak: ' + second.text)
  assert.equal(oldChild.status, 'idle', 'old instance stayed frozen throughout')
  const resumeEvents = subOpts.map(([e]) => e)
  assert.ok(resumeEvents.includes('session/event') && resumeEvents.includes('agent/status'), 'resume subscribed session/status')
  assert.ok(subOpts.every(([, opts]) => opts?.global === true), 'every resume-phase registration passes {global:true}: ' + JSON.stringify(subOpts))
  assert.equal(disposed, false, 'restored child re-retained after resume')
  const retained = manager.resumableRegistry.get(second.resumeJobId ?? second.id)
  assert.equal(retained?.childAgent, restoredChild, 'handle updated to the restored live Agent for subsequent resumes')
  manager.dispose()
})

test('resume_job_id unknown/expired returns RESUME_UNAVAILABLE', async () => {
  const child = fakeChildAgent()
  const res = await executeMainAgentDelegation(agent, fakeEventedSubagents(child, { result: okResult }), { task: 'x', mode: 'isolated', resume_job_id: 'resume-nope' }, sig(), { resumableRegistry: createResumableRegistry() })
  assert.equal(res.isError, true)
  assert.match(res.text, /RESUME_UNAVAILABLE/)
})

test('resumable registry: alias lookup, cap eviction disposal, TTL expiry disposal', async () => {
  const disposedIds = []
  const mkHandle = (resumeId, childId) => ({
    resumeId,
    childId,
    parentAgent: agent,
    run: { dispose: async () => { disposedIds.push(resumeId) } },
    createdAt: 0,
    expiresAt: 0,
  })
  const registry = createResumableRegistry({ maxEntries: 2, ttlMs: 30, disposeTimeoutMs: 100 })
  const h1 = mkHandle('resume-1', 'child-1')
  registry.put(h1, ['job-1'])
  assert.equal(registry.get('resume-1'), h1)
  assert.equal(registry.get('job-1'), h1)
  assert.equal(registry.get('child-1'), h1)
  registry.put(mkHandle('resume-2', 'child-2'))
  registry.put(mkHandle('resume-3', 'child-3'))
  await tick()
  assert.deepEqual(disposedIds, ['resume-1'], 'oldest evicted and disposed at the cap')
  assert.equal(registry.get('resume-1'), undefined)
  await sleep(60)
  assert.equal(registry.get('resume-2'), undefined, 'expired handle is gone')
  await tick()
  assert.ok(disposedIds.includes('resume-2') && disposedIds.includes('resume-3'), disposedIds.join(','))
  registry.disposeAll()
})
