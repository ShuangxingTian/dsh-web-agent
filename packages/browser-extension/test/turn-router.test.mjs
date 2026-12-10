import assert from 'node:assert/strict'
import test from 'node:test'
import { TurnRouter } from '../dist/background/turn-router.js'
import { MSG } from '../dist/shared/messages.js'

function makeTimers() {
  let seq = 0
  const intervals = new Map()
  return {
    intervals,
    setIntervalFn(fn, ms) { const id = ++seq; intervals.set(id, { fn, ms }); return id },
    clearIntervalFn(id) { intervals.delete(id) },
  }
}

function makeRouter(sendImpl) {
  const sent = []
  let keepalives = 0
  const timers = makeTimers()
  const router = new TurnRouter({
    sendToTab: async (tabId, message) => {
      sent.push({ tabId, message })
      if (sendImpl) return sendImpl(tabId, message)
      return { accepted: true }
    },
    keepalive: () => { keepalives += 1 },
    setIntervalFn: timers.setIntervalFn,
    clearIntervalFn: timers.clearIntervalFn,
  })
  return { router, sent, timers, keepalives: () => keepalives }
}

const turnParams = (runId) => ({ runId, tabId: 7, siteId: 'gemini', prompt: 'hello' })
const turnResult = (runId) => ({ runId, tabId: 7, messageId: 'm1', text: 'answer', stopReason: 'completed' })

test('runTurn forwards MSG.WebRunTurn and resolves on complete', async () => {
  const { router, sent, timers } = makeRouter()
  const p = router.runTurn(turnParams('run-1'))
  assert.equal(router.pendingCount, 1)
  assert.equal(sent.length, 1)
  assert.equal(sent[0].tabId, 7)
  assert.equal(sent[0].message.type, MSG.WebRunTurn)
  assert.equal(sent[0].message.params.runId, 'run-1')
  assert.equal(timers.intervals.size, 1, 'keepalive armed while pending')
  assert.equal(router.complete('run-1', turnResult('run-1')), true)
  assert.deepEqual(await p, turnResult('run-1'))
  assert.equal(router.pendingCount, 0)
  assert.equal(timers.intervals.size, 0, 'keepalive cleared on completion')
})

test('complete for an unknown runId is ignored', async () => {
  const { router } = makeRouter()
  assert.equal(router.complete('nope', turnResult('nope')), false)
  const p = router.runTurn(turnParams('run-2'))
  assert.equal(router.complete('other', turnResult('other')), false)
  assert.equal(router.pendingCount, 1)
  router.complete('run-2', turnResult('run-2'))
  assert.deepEqual(await p, turnResult('run-2'))
})

test('sendToTab failure rejects the turn and cleans up pending state', async () => {
  const { router, timers } = makeRouter(async () => { throw new Error('tab gone') })
  await assert.rejects(router.runTurn(turnParams('run-3')), /tab gone/)
  assert.equal(router.pendingCount, 0)
  assert.equal(timers.intervals.size, 0)
})

test('keepalive pokes while a turn is pending', async () => {
  const { router, timers, keepalives } = makeRouter()
  const p = router.runTurn(turnParams('run-4'))
  const [entry] = [...timers.intervals.values()]
  assert.equal(entry.ms, 20000)
  entry.fn()
  entry.fn()
  assert.equal(keepalives(), 2)
  router.complete('run-4', turnResult('run-4'))
  await p
})

test('concurrent turns complete independently', async () => {
  const { router } = makeRouter()
  const p1 = router.runTurn(turnParams('a'))
  const p2 = router.runTurn(turnParams('b'))
  assert.equal(router.pendingCount, 2)
  router.complete('b', turnResult('b'))
  assert.deepEqual(await p2, turnResult('b'))
  assert.equal(router.pendingCount, 1)
  router.complete('a', turnResult('a'))
  assert.deepEqual(await p1, turnResult('a'))
})

test('abortTurn forwards MSG.WebAbortTurn with params and returns the send result', async () => {
  const { router, sent } = makeRouter(async () => ({ ok: true }))
  const res = await router.abortTurn({ runId: 'run-9', tabId: 7 })
  assert.deepEqual(res, { ok: true })
  assert.equal(sent.length, 1)
  assert.equal(sent[0].message.type, MSG.WebAbortTurn)
  assert.deepEqual(sent[0].message.params, { runId: 'run-9', tabId: 7 })
})

function makeRouterTimed(sendImpl) {
  const sent = []
  const intervals = new Map()
  const timeouts = new Map()
  let seq = 0
  const router = new TurnRouter({
    sendToTab: async (tabId, message) => { sent.push({ tabId, message }); if (sendImpl) return sendImpl(tabId, message); return { accepted: true } },
    setIntervalFn: (fn, ms) => { const id = ++seq; intervals.set(id, { fn, ms }); return id },
    clearIntervalFn: (id) => intervals.delete(id),
    setTimeoutFn: (fn, ms) => { const id = ++seq; timeouts.set(id, { fn, ms }); return id },
    clearTimeoutFn: (id) => timeouts.delete(id),
  })
  return { router, sent, intervals, timeouts }
}

test('pending turn deadline fails the turn and clears keepalive', async () => {
  const { router, intervals, timeouts } = makeRouterTimed()
  const p = router.runTurn({ ...turnParams('run-d'), timeoutMs: 1000 })
  assert.equal(timeouts.size, 1)
  const [entry] = [...timeouts.values()]
  assert.equal(entry.ms, 16000, 'deadline = timeoutMs + grace')
  entry.fn()
  await assert.rejects(p, /timed out/)
  assert.equal(router.pendingCount, 0)
  assert.equal(intervals.size, 0)
})

test('handleTabRemoved fails only that tab\'s pending turns', async () => {
  const { router } = makeRouterTimed()
  const p1 = router.runTurn(turnParams('run-t7'))
  const p2 = router.runTurn({ ...turnParams('run-t8'), tabId: 8 })
  router.handleTabRemoved(7)
  await assert.rejects(p1, /Tab closed/)
  assert.equal(router.pendingCount, 1)
  router.complete('run-t8', { ...turnResult('run-t8'), tabId: 8 })
  assert.equal((await p2).tabId, 8)
})

test('abortTurn settles the pending turn as aborted', async () => {
  const { router, intervals, timeouts } = makeRouterTimed()
  const p = router.runTurn(turnParams('run-a'))
  await router.abortTurn({ runId: 'run-a', tabId: 7 })
  const res = await p
  assert.equal(res.stopReason, 'aborted')
  assert.equal(router.pendingCount, 0)
  assert.equal(intervals.size, 0)
  assert.equal(timeouts.size, 0)
})

test('abortTurn settles the pending turn even when forwarding fails', async () => {
  const { router } = makeRouterTimed(async () => { throw new Error('tab gone') })
  // sendToTab failing on runTurn already fails it; use a fresh router whose
  // first send succeeds and the abort send fails.
  let sends = 0
  const r2 = makeRouterTimed(async () => { sends += 1; if (sends > 1) throw new Error('tab gone'); return { accepted: true } })
  void router
  const p = r2.router.runTurn(turnParams('run-b'))
  const res = await r2.router.abortTurn({ runId: 'run-b', tabId: 7 })
  assert.equal((await p).stopReason, 'aborted')
  assert.deepEqual(res, { ok: false, error: 'tab gone' })
})

test('duplicate runId supersedes the stale pending entry', async () => {
  const { router } = makeRouterTimed()
  const p1 = router.runTurn(turnParams('run-dup'))
  const p2 = router.runTurn(turnParams('run-dup'))
  await assert.rejects(p1, /Duplicate/)
  assert.equal(router.pendingCount, 1)
  router.complete('run-dup', turnResult('run-dup'))
  assert.deepEqual(await p2, turnResult('run-dup'))
})
