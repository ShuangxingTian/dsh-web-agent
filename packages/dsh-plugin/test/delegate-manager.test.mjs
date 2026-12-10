import assert from 'node:assert/strict'
import test from 'node:test'
import { createDelegateManager, executeMainAgentDelegation, inspectSessionStatus } from '../dist/bridge/delegate-manager.js'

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

