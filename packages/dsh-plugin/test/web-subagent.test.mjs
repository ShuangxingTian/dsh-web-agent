import assert from 'node:assert/strict'
import test from 'node:test'
import { createWebAiSubagentProvider, createGatewayWebTurnRunner } from '../dist/bridge/web-subagent.js'
import { getSubagents, registerSubagentProvider } from '../dist/compat/index.js'

function makeSignal() { return new AbortController().signal }
function makeRunner(impl) {
  const calls = []
  const signals = []
  return {
    calls,
    signals,
    async runWebTurn(params, signal) {
      calls.push(params)
      signals.push(signal)
      return impl(params, signal)
    },
  }
}
const okResult = (text) => ({ runId: 'x', tabId: 42, messageId: 'm1', text, stopReason: 'completed' })

test('provider flattens prompt blocks, maps site/newChat options and result', async () => {
  const runner = makeRunner(async () => okResult('done'))
  const provider = createWebAiSubagentProvider(runner, { defaultSite: 'deepseek', newChatPerRun: true })
  assert.equal(provider.name, 'web-ai')
  assert.equal(provider.capabilities.agentPreset, true)
  assert.equal(provider.inheritsParentContext, false)
  const run = await provider.start({
    cwd: 'D:/proj',
    agentPreset: 'chatgpt',
    prompt: [{ type: 'text', text: 'hello' }, { type: 'text', text: 'world' }],
    signal: makeSignal(),
  })
  assert.equal(runner.calls.length, 1)
  assert.equal(runner.calls[0].prompt, 'hello\nworld')
  assert.equal(runner.calls[0].siteId, 'chatgpt')
  assert.equal(runner.calls[0].newChat, true)
  assert.ok(runner.calls[0].runId.startsWith('web-ai-'))
  const res = await run.result
  assert.deepEqual(res.output, [{ type: 'text', text: 'done' }])
  assert.equal(res.stopReason, 'completed')
})

test('provider falls back to defaultSite and maps non-completed reasons to error', async () => {
  const runner = makeRunner(async () => ({ runId: 'x', tabId: 1, messageId: '', text: 'partial', stopReason: 'timeout' }))
  const provider = createWebAiSubagentProvider(runner, { defaultSite: 'deepseek' })
  const run = await provider.start({ cwd: 'D:/p', prompt: [{ type: 'text', text: 'q' }], signal: makeSignal() })
  assert.equal(runner.calls[0].siteId, 'deepseek')
  assert.equal(runner.calls[0].newChat, false)
  const res = await run.result
  assert.equal(res.stopReason, 'error')
})

test('provider rejects exhausted maxDepth and pre-aborted signals before calling the runner', async () => {
  const runner = makeRunner(async () => okResult('x'))
  const provider = createWebAiSubagentProvider(runner)
  await assert.rejects(
    () => provider.start({ cwd: 'D:/p', prompt: [{ type: 'text', text: 'q' }], signal: makeSignal(), maxDepth: 0 }),
    /NO_DEPTH_BUDGET/,
  )
  const ac = new AbortController()
  ac.abort(new Error('stop'))
  await assert.rejects(
    () => provider.start({ cwd: 'D:/p', prompt: [{ type: 'text', text: 'q' }], signal: ac.signal }),
    /aborted before publication/,
  )
  assert.equal(runner.calls.length, 0)
})

test('provider enforces absolute depth cap from parent depth (#3)', async () => {
  const runner = makeRunner(async () => okResult('x'))
  const provider = createWebAiSubagentProvider(runner)
  const parentAt = (depth) => ({ id: 'parent', session: { header: { delegationDepth: depth } } })
  // parent depth 2 + cap 2 -> child depth 3 exceeds cap: refuse before runner.
  await assert.rejects(
    () => provider.start({ cwd: 'D:/p', prompt: [{ type: 'text', text: 'q' }], signal: makeSignal(), maxDepth: 2, parent: parentAt(2) }),
    /NO_DEPTH_BUDGET/,
  )
  assert.equal(runner.calls.length, 0)
  // parent depth 1 + cap 2 -> child depth 2 allowed.
  const run = await provider.start({ cwd: 'D:/p', prompt: [{ type: 'text', text: 'q' }], signal: makeSignal(), maxDepth: 2, parent: parentAt(1) })
  assert.equal(runner.calls.length, 1)
  await run.dispose()
  // No parent supplied: depth counts as 0 (existing maxDepth<=0 guard still fires).
  await assert.rejects(
    () => provider.start({ cwd: 'D:/p', prompt: [{ type: 'text', text: 'q' }], signal: makeSignal(), maxDepth: 0 }),
    /NO_DEPTH_BUDGET/,
  )
})

test('provider forwards parent abort and dispose aborts the pending run', async () => {
  const hanging = () => new Promise((resolve) => {
    // resolved externally below via signal capture
  })
  const runner = {
    calls: [],
    signals: [],
    runWebTurn(params, signal) {
      this.calls.push(params)
      this.signals.push(signal)
      return new Promise((resolve) => {
        signal.addEventListener('abort', () => resolve({ runId: params.runId, tabId: 1, messageId: '', text: '', stopReason: 'aborted' }), { once: true })
      })
    },
  }
  void hanging
  const provider = createWebAiSubagentProvider(runner)
  const ac = new AbortController()
  const run = await provider.start({ cwd: 'D:/p', prompt: [{ type: 'text', text: 'q' }], signal: ac.signal })
  ac.abort(new Error('parent gone'))
  assert.equal(runner.signals[0].aborted, true, 'abort forwarded to runner signal')
  const res = await run.result
  assert.equal(res.stopReason, 'aborted')

  const run2 = await provider.start({ cwd: 'D:/p', prompt: [{ type: 'text', text: 'q2' }], signal: makeSignal() })
  const disposed = run2.dispose()
  assert.equal(runner.signals[1].aborted, true, 'dispose aborts the run signal')
  await disposed
  assert.equal((await run2.result).stopReason, 'aborted')
  await run2.dispose()
})

test('gateway runner leases a tab, applies timeouts, forwards abort and always releases', async () => {
  const requests = []
  let releaseCount = 0
  let acquiredSite = null
  const gateway = {
    request(method, params, opts) {
      requests.push({ method, params, opts })
      if (method === 'web.run_turn') return Promise.resolve(okResult('turn-text'))
      return Promise.resolve({ ok: true })
    },
  }
  const tabs = {
    async acquire(siteId) {
      acquiredSite = siteId
      return { tab: { tabId: 42 }, release() { releaseCount += 1 } }
    },
  }
  const runner = createGatewayWebTurnRunner({ gateway, tabs, defaultTimeoutMs: 180000 })
  const ac = new AbortController()
  const res = await runner.runWebTurn({ runId: 'r1', siteId: 'gemini', prompt: 'hi' }, ac.signal)
  assert.equal(res.text, 'turn-text')
  assert.equal(acquiredSite, 'gemini')
  assert.equal(requests[0].method, 'web.run_turn')
  assert.equal(requests[0].params.tabId, 42)
  assert.equal(requests[0].params.timeoutMs, 180000)
  assert.equal(requests[0].opts.timeoutMs, 190000)
  assert.equal(releaseCount, 1, 'lease released after success')

  const res2 = await runner.runWebTurn({ runId: 'r2', siteId: 'gemini', prompt: 'hi', timeoutMs: 5000 }, ac.signal)
  assert.equal(res2.text, 'turn-text')
  assert.equal(requests[1].params.timeoutMs, 5000)
  assert.equal(requests[1].opts.timeoutMs, 15000)
  assert.equal(releaseCount, 2)
})

test('gateway runner forwards abort as web.abort_turn and releases on gateway failure', async () => {
  const requests = []
  let releaseCount = 0
  const gateway = {
    request(method, params, opts) {
      requests.push({ method, params, opts })
      if (method === 'web.run_turn') return new Promise((_, reject) => setImmediate(() => reject(new Error('gateway boom'))))
      return Promise.resolve({ ok: true })
    },
  }
  const tabs = {
    async acquire() { return { tab: { tabId: 9 }, release() { releaseCount += 1 } } },
  }
  const runner = createGatewayWebTurnRunner({ gateway, tabs })
  const ac = new AbortController()
  const p = runner.runWebTurn({ runId: 'r9', siteId: 'gemini', prompt: 'hi' }, ac.signal)
  await new Promise((r) => setImmediate(r))
  ac.abort(new Error('user abort'))
  await assert.rejects(p, /gateway boom/)
  await new Promise((r) => setImmediate(r))
  const abortReq = requests.find((r) => r.method === 'web.abort_turn')
  assert.ok(abortReq, 'abort forwarded')
  assert.deepEqual(abortReq.params, { runId: 'r9', tabId: 9 })
  assert.equal(releaseCount, 1, 'lease released after failure')
})

test('registerSubagentProvider registers through the facade service and unregisters', () => {
  let registered = null
  const service = {
    registerProvider(provider) {
      registered = provider
      return () => { registered = null }
    },
  }
  const facade = getSubagents({ subagents: service })
  const provider = createWebAiSubagentProvider(makeRunner(async () => okResult('x')))
  const unregister = registerSubagentProvider(facade, provider)
  assert.equal(registered, provider)
  unregister()
  assert.equal(registered, null)
  const noop = registerSubagentProvider(getSubagents({}), provider)
  assert.equal(typeof noop, 'function')
  noop()
})

test('gateway runner waits for abort_turn convergence before releasing the lease (#8)', async () => {
  const order = []
  const requests = []
  const gateway = {
    request(method, params, opts) {
      requests.push({ method, opts })
      if (method === 'web.run_turn') {
        return new Promise((_, reject) => {
          opts.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
        })
      }
      if (method === 'web.abort_turn') {
        return new Promise((resolve) => setTimeout(() => { order.push('abort_settled'); resolve({ ok: true }) }, 30))
      }
      return Promise.resolve({ ok: true })
    },
  }
  const tabs = {
    async acquire() {
      return { tab: { tabId: 7 }, clientId: 'client-1', leaseId: 1, release() { order.push('lease_released') } }
    },
  }
  const runner = createGatewayWebTurnRunner({ gateway, tabs })
  const ac = new AbortController()
  const pending = runner.runWebTurn({ runId: 'r8', siteId: 'gemini', prompt: 'hi' }, ac.signal)
  void pending
  await new Promise((r) => setImmediate(r))
  ac.abort(new Error('user abort'))
  await assert.rejects(pending, /aborted/)
  assert.deepEqual(order, ['abort_settled', 'lease_released'])
  assert.equal(requests.find((r) => r.method === 'web.run_turn').opts.clientId, 'client-1')
  assert.equal(requests.find((r) => r.method === 'web.abort_turn').opts.clientId, 'client-1')
})

test('provider fail-fast precheck throws TAB_BUSY / TAB_BOUND_TO_OTHER_SESSION before running (#2)', async () => {
  const runner = makeRunner(async () => okResult('x'))
  const busyTabs = { inspectAvailability: () => ({ ok: false, boundToOther: false, idleCount: 0, leasedCount: 1, waiters: 2, totalTabs: 1 }) }
  const busyProvider = createWebAiSubagentProvider(runner, { tabs: busyTabs })
  await assert.rejects(
    () => busyProvider.start({ cwd: 'D:/p', prompt: [{ type: 'text', text: 'q' }], signal: makeSignal(), parent: { id: 'sess-1' } }),
    /TAB_BUSY:.*leased=1.*waiters=2/,
  )
  const boundTabs = { inspectAvailability: () => ({ ok: false, boundToOther: true, idleCount: 1, leasedCount: 0, waiters: 0, totalTabs: 1 }) }
  const boundProvider = createWebAiSubagentProvider(runner, { tabs: boundTabs })
  await assert.rejects(
    () => boundProvider.start({ cwd: 'D:/p', prompt: [{ type: 'text', text: 'q' }], signal: makeSignal(), parent: { id: 'sess-2' } }),
    /TAB_BOUND_TO_OTHER_SESSION:/,
  )
  assert.equal(runner.calls.length, 0, 'runner never invoked when precheck fails')
})

test('provider result carries tab landing metadata (tabId/clientId/boundSessionId) (#2)', async () => {
  const runner = makeRunner(async () => ({ ...okResult('done'), clientId: 'c1', boundSessionId: 'sess-9' }))
  const provider = createWebAiSubagentProvider(runner)
  const run = await provider.start({ cwd: 'D:/p', prompt: [{ type: 'text', text: 'q' }], signal: makeSignal(), parent: { id: 'sess-9' } })
  const res = await run.result
  assert.equal(res.tabId, 42)
  assert.equal(res.clientId, 'c1')
  assert.equal(res.boundSessionId, 'sess-9')
  assert.equal(runner.calls[0].boundSessionId, 'sess-9', 'parent session forwarded to runner')
})

test('gateway runner leases with session isolation and strips boundSessionId from wire params (#2)', async () => {
  const acquireArgs = []
  const sent = []
  const gateway = {
    request(method, params, opts) {
      sent.push({ method, params, opts })
      return Promise.resolve({ ...okResult('turn'), tabId: 5 })
    },
  }
  const tabs = {
    async acquire(siteId, signal, opts) {
      acquireArgs.push({ siteId, opts })
      return { tab: { tabId: 5 }, clientId: 'cX', leaseId: 1, release() {} }
    },
    getBoundSessionId: () => 'sess-1',
  }
  const runner = createGatewayWebTurnRunner({ gateway, tabs })
  const res = await runner.runWebTurn({ runId: 'r9', siteId: 'gemini', prompt: 'hi', boundSessionId: 'sess-1' }, makeSignal())
  assert.deepEqual(acquireArgs[0].opts, { sessionId: 'sess-1', failFast: true })
  assert.equal(res.clientId, 'cX')
  assert.equal(res.boundSessionId, 'sess-1')
  assert.equal(sent[0].params.boundSessionId, undefined, 'boundSessionId stays gateway-side')
  assert.equal(sent[0].opts.clientId, 'cX')
})
