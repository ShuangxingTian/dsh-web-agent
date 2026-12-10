import assert from 'node:assert/strict'
import test from 'node:test'
import { createDelegateManager } from '../dist/bridge/delegate-manager.js'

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
    status: 'running',
    session: { id: 's', header: { cwd: 'D:/p' } },
    followup() {},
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
