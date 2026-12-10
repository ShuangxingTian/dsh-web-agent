import assert from 'node:assert/strict'
import test from 'node:test'
import { TurnExecutor } from '../dist/content/turn-executor.js'
import { PageLock } from '../dist/content/page-lock.js'

const flush = async (times = 6) => { for (let i = 0; i < times; i++) await new Promise((r) => setImmediate(r)) }

function makeExecutor(overrides = {}) {
  const nowRef = { value: 1000 }
  const calls = { fill: [], submit: 0, stop: 0, startNewChat: 0 }
  const adapter = {
    capabilities: { newChat: overrides.newChatCap ?? true },
    loggedIn: overrides.loggedIn ?? true,
    queue: [...(overrides.queue ?? [])],
    current: overrides.current ?? { messageId: 'm0', text: 'old', isComplete: true },
    fillError: overrides.fillError ?? null,
    async fillPrompt(text) { calls.fill.push(text); if (this.fillError) throw this.fillError },
    async submit() { calls.submit += 1 },
    async stop() { calls.stop += 1 },
    async startNewChat() { calls.startNewChat += 1 },
    readLatestResponse() { return this.queue.length > 0 ? this.queue.shift() : this.current },
    isLoggedIn() { return this.loggedIn },
  }
  const reported = []
  const statuses = []
  const executor = new TurnExecutor({
    adapter,
    reportState: (s, r) => reported.push([s, r]),
    setStatus: (t, l) => statuses.push([t, l]),
    sleep: overrides.sleep ?? (async (ms) => { nowRef.value += ms }),
    now: () => nowRef.value,
  })
  return { executor, adapter, calls, reported, statuses, nowRef }
}

const params = (extra = {}) => ({ runId: 'run-1', tabId: 7, siteId: 'gemini', prompt: 'do it', ...extra })
const happyQueue = () => [
  { messageId: 'm0', text: 'old', isComplete: true },
  { messageId: 'm1', text: 'partial', isComplete: false },
  { messageId: 'm1', text: 'final answer', isComplete: true },
]

test('runTurn completes when the response is complete and stable, then resets state', async () => {
  const h = makeExecutor({ queue: happyQueue() })
  h.adapter.current = { messageId: 'm1', text: 'final answer', isComplete: true }
  const res = await h.executor.runTurn(params())
  assert.equal(res.stopReason, 'completed')
  assert.equal(res.text, 'final answer')
  assert.equal(res.messageId, 'm1')
  assert.equal(res.runId, 'run-1')
  assert.equal(h.calls.fill.length, 1)
  assert.equal(h.calls.fill[0], 'do it')
  assert.equal(h.calls.submit, 1)
  assert.equal(h.executor.isRunning(), false)
  assert.equal(h.reported[0][0], 'busy')
  assert.equal(h.reported[h.reported.length - 1][0], 'idle')
})

test('runTurn reports LOGGED_OUT without touching the prompt when logged out', async () => {
  const h = makeExecutor({ loggedIn: false })
  const res = await h.executor.runTurn(params())
  assert.equal(res.stopReason, 'error')
  assert.match(res.diagnostic, /LOGGED_OUT/)
  assert.equal(h.calls.fill.length, 0)
  assert.equal(h.calls.submit, 0)
  assert.deepEqual(h.reported[1], ['logged_out', 'Not logged in'])
})

test('runTurn honours newChat only when the site capability allows it', async () => {
  const withCap = makeExecutor({ queue: happyQueue() })
  withCap.adapter.current = { messageId: 'm1', text: 'final answer', isComplete: true }
  await withCap.executor.runTurn(params({ newChat: true }))
  assert.equal(withCap.calls.startNewChat, 1)

  const noCap = makeExecutor({ queue: happyQueue(), newChatCap: false })
  noCap.adapter.current = { messageId: 'm1', text: 'final answer', isComplete: true }
  await noCap.executor.runTurn(params({ newChat: true }))
  assert.equal(noCap.calls.startNewChat, 0)

  const notRequested = makeExecutor({ queue: happyQueue() })
  notRequested.adapter.current = { messageId: 'm1', text: 'final answer', isComplete: true }
  await notRequested.executor.runTurn(params())
  assert.equal(notRequested.calls.startNewChat, 0)
})

test('runTurn times out with partial text when the response never stabilizes', async () => {
  const h = makeExecutor({
    queue: [
      { messageId: 'm0', text: 'old', isComplete: true },
      { messageId: 'm1', text: 'still typing', isComplete: false },
    ],
  })
  h.adapter.current = { messageId: 'm1', text: 'still typing', isComplete: false }
  const res = await h.executor.runTurn(params({ timeoutMs: 600 }))
  assert.equal(res.stopReason, 'timeout')
  assert.equal(res.text, 'still typing')
  assert.equal(res.messageId, 'timeout-partial')
  assert.match(res.diagnostic, /Timed out/)
})

test('abortRun stops generation and resolves the turn as aborted; foreign runIds are ignored', async () => {
  const nowRef = { value: 1000 }
  const h = makeExecutor({
    queue: [
      { messageId: 'm0', text: 'old', isComplete: true },
      { messageId: 'm1', text: 'streaming', isComplete: false },
    ],
    sleep: async (ms) => { nowRef.value += ms; await new Promise((r) => setImmediate(r)) },
  })
  h.adapter.current = { messageId: 'm1', text: 'streaming', isComplete: false }
  h.nowRef = nowRef
  const p = h.executor.runTurn(params())
  await flush(3)
  assert.equal(h.executor.isRunning(), true)
  h.executor.abortRun('someone-else')
  assert.equal(h.calls.stop, 0)
  h.executor.abortRun('run-1')
  const res = await p
  assert.equal(res.stopReason, 'aborted')
  assert.equal(res.runId, 'run-1')
  assert.ok(h.calls.stop >= 1, 'site.stop invoked')
  assert.equal(h.executor.isRunning(), false)
})

test('SELECTOR_BROKEN failures are reported and mapped to an error result', async () => {
  const h = makeExecutor({ fillError: new Error('SELECTOR_BROKEN: send button missing') })
  const res = await h.executor.runTurn(params())
  assert.equal(res.stopReason, 'error')
  assert.match(res.diagnostic, /SELECTOR_BROKEN/)
  assert.deepEqual(h.reported[1], ['selector_broken', 'SELECTOR_BROKEN: send button missing'])
  assert.equal(h.executor.isRunning(), false)
})

test('onTurnComplete fires with final snapshot before lock release', async () => {
  const h = makeExecutor({ queue: happyQueue() })
  h.adapter.current = { messageId: 'm1', text: 'final answer', isComplete: true }
  const pageLock = new PageLock()
  const seen = []
  const executor = new TurnExecutor({
    adapter: h.adapter,
    reportState: () => {},
    setStatus: () => {},
    sleep: async (ms) => { h.nowRef.value += ms },
    now: () => h.nowRef.value,
    pageLock,
    onTurnComplete: (s) => seen.push({ snap: s, locked: pageLock.isLocked() }),
  })
  const res = await executor.runTurn(params())
  assert.equal(res.stopReason, 'completed')
  assert.equal(seen.length, 1)
  assert.equal(seen[0].snap.messageId, 'm1')
  assert.equal(seen[0].snap.text, 'final answer')
  assert.equal(seen[0].locked, true, 'callback runs before web-turn lock release')
  assert.equal(pageLock.isLocked(), false)
})

test('abortRun on an idle executor is a no-op', async () => {
  const h = makeExecutor()
  h.executor.abortRun('run-1')
  assert.equal(h.calls.stop, 0)
  assert.equal(h.executor.isRunning(), false)
})

function makeLockedExecutor(h, pageLock) {
  return new TurnExecutor({
    adapter: h.adapter,
    reportState: (s, r) => h.reported.push([s, r]),
    setStatus: (t, l) => h.statuses.push([t, l]),
    sleep: async (ms) => { h.nowRef.value += ms },
    now: () => h.nowRef.value,
    pageLock,
  })
}

test('runTurn fails PAGE_BUSY without touching state when the page lock is held', async () => {
  const h = makeExecutor()
  const pageLock = new PageLock()
  const generation = pageLock.acquire('tool-batch')
  const executor = makeLockedExecutor(h, pageLock)
  const res = await executor.runTurn(params())
  assert.equal(res.stopReason, 'error')
  assert.match(res.diagnostic, /PAGE_BUSY/)
  assert.equal(h.calls.fill.length, 0)
  assert.equal(executor.isRunning(), false)
  assert.equal(pageLock.owner(), 'tool-batch', 'foreign lock untouched')
  pageLock.release(generation)
})

test('abort during fill bails before submit', async () => {
  const h = makeExecutor()
  const pageLock = new PageLock()
  const executor = makeLockedExecutor(h, pageLock)
  h.adapter.fillPrompt = async (text) => { h.calls.fill.push(text); executor.abortRun('run-1') }
  const res = await executor.runTurn(params())
  assert.equal(res.stopReason, 'aborted')
  assert.equal(h.calls.submit, 0, 'cancelled prompt is never submitted')
  assert.equal(pageLock.owner(), null, 'lock released after bail')
})

test('a second concurrent runTurn is PAGE_BUSY while the first completes', async () => {
  const h = makeExecutor()
  const pageLock = new PageLock()
  const executor = makeLockedExecutor(h, pageLock)
  let openFill
  const gate = new Promise((r) => { openFill = r })
  h.adapter.fillPrompt = async (text) => { h.calls.fill.push(text); await gate }
  const first = executor.runTurn(params())
  await flush(3)
  const second = await executor.runTurn(params({ runId: 'run-2' }))
  assert.match(second.diagnostic, /PAGE_BUSY/)
  h.adapter.current = { messageId: 'm1', text: 'final answer', isComplete: true }
  openFill()
  const firstRes = await first
  assert.equal(firstRes.stopReason, 'completed')
  assert.equal(h.calls.fill.length, 1, 'only the first turn filled the prompt')
  assert.equal(pageLock.owner(), null)
})
