import assert from 'node:assert/strict'
import test from 'node:test'
import { WebSocket } from 'ws'
import { LocalWsGateway } from '../dist/transport/gateway.js'
import { TabPool } from '../dist/transport/tab-pool.js'

const tab = { tabId: 1, siteId: 'gemini', url: 'https://gemini.example', status: 'idle', capabilities: { fileUpload: false, newChat: true } }
const signal = () => new AbortController().signal

test('TabPool lease exposes clientId and stale timer cannot kill a newer lease (#16)', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  try {
    const pool = new TabPool({ leaseTimeoutMs: 1000 })
    pool.register('c1', tab)
    const lease1 = await pool.acquire('gemini', signal())
    assert.equal(lease1.clientId, 'c1')
    assert.equal(lease1.tab.clientId, 'c1')
    assert.equal(pool.isLocked('c1', 1), true)

    // Tab drops and re-registers; a new lease is taken on the same key.
    // Advance part-way so lease2's own expiry (t=1600) is still ahead when
    // lease1's stale timer fires at t=1000.
    t.mock.timers.tick(600)
    pool.unregister('c1', 1)
    pool.register('c1', tab)
    const lease2 = await pool.acquire('gemini', signal())
    assert.notEqual(lease2.leaseId, lease1.leaseId)

    // lease1's expiry timer fires now: it must not free lease2.
    t.mock.timers.tick(500)
    assert.equal(pool.isLocked('c1', 1), true)
    lease1.release()
    assert.equal(pool.isLocked('c1', 1), true)

    lease2.release()
    assert.equal(pool.isLocked('c1', 1), false)
  } finally {
    t.mock.timers.reset()
  }
})

function wsConnect(port) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`, { headers: { origin: 'chrome-extension://test' } })
    ws.once('open', () => resolve(ws))
    ws.once('error', reject)
  })
}

function handshake(ws, params) {
  return new Promise((resolve) => {
    const onMessage = (raw) => {
      const frame = JSON.parse(raw.toString('utf8'))
      if (frame.kind === 'res' && frame.id === 'hs1') {
        ws.off('message', onMessage)
        resolve(frame)
      }
    }
    ws.on('message', onMessage)
    ws.send(JSON.stringify({ kind: 'req', id: 'hs1', method: 'handshake', params }))
  })
}

test('gateway rejects in-flight RPCs immediately when their client disconnects (#5)', async () => {
  const gateway = new LocalWsGateway({ requestTimeoutMs: 60_000 })
  const { port, token } = await gateway.start()
  try {
    const ws = await wsConnect(port)
    const hs = await handshake(ws, { clientId: 'c1', token })
    assert.equal(hs.ok, true)
    const startedAt = Date.now()
    const pending = gateway.request('tools.call', {}, { clientId: 'c1', timeoutMs: 60_000 })
    await new Promise((r) => setImmediate(r))
    ws.close()
    await assert.rejects(pending, /Client disconnected/)
    assert.ok(Date.now() - startedAt < 5000, 'rejected promptly, not at the 60s timeout')
  } finally {
    await gateway.stop()
  }
})

test('gateway session tokens expire after sessionTtlMs (#5)', async () => {
  const gateway = new LocalWsGateway({ sessionTtlMs: 40 })
  const { port, token } = await gateway.start()
  try {
    const ws1 = await wsConnect(port)
    const hs1 = await handshake(ws1, { clientId: 'c2', token })
    assert.equal(hs1.ok, true)
    const sessionToken = hs1.result.sessionToken
    ws1.close()
    await new Promise((r) => setTimeout(r, 70))
    const ws2 = await wsConnect(port)
    const hs2 = await handshake(ws2, { clientId: 'c2', sessionToken })
    assert.equal(hs2.ok, false)
    ws2.close()
  } finally {
    await gateway.stop()
  }
})

test('gateway stop() racing start() leaves no zombie server and can restart (#5)', async () => {
  const gateway = new LocalWsGateway({})
  const startPromise = gateway.start()
  const stopPromise = gateway.stop()
  await startPromise
  await stopPromise
  assert.equal(gateway.address, null)
  const again = await gateway.start()
  assert.ok(again.port > 0)
  await gateway.stop()
})

test('TabPool session isolation: own bound tab first, unbound fallback, never steal (#0)', async () => {
  const pool = new TabPool({ maxConcurrentPerSite: 4 })
  pool.register('c1', tab)
  pool.register('c2', { ...tab, tabId: 2 })
  pool.setTabBoundSession('c1', 1, 'sess-A')
  const own = await pool.acquire('gemini', signal(), { sessionId: 'sess-A' })
  assert.equal(own.clientId, 'c1', 'bound-to-same-session tab preferred')
  own.release()
  const other = await pool.acquire('gemini', signal(), { sessionId: 'sess-B' })
  assert.equal(other.clientId, 'c2', 'unbound tab used instead of stealing sess-A tab')
  other.release()
})

test('TabPool rejects acquire when all idle tabs are bound to other sessions (#0)', async () => {
  const pool = new TabPool({})
  pool.register('c1', tab)
  pool.setTabBoundSession('c1', 1, 'sess-A')
  await assert.rejects(pool.acquire('gemini', signal(), { sessionId: 'sess-B' }), /TAB_BOUND_TO_OTHER_SESSION:/)
  const avail = pool.inspectAvailability('gemini', 'sess-B')
  assert.equal(avail.ok, false)
  assert.equal(avail.boundToOther, true)
})

test('TabPool failFast rejects TAB_BUSY immediately with counts (#2)', async () => {
  const pool = new TabPool({})
  pool.register('c1', tab)
  const lease = await pool.acquire('gemini', signal())
  await assert.rejects(pool.acquire('gemini', signal(), { failFast: true }), /TAB_BUSY:.*leased=1.*waiters=0/)
  lease.release()
})

test('TabPool queueTimeoutMs bounds the wait instead of queueing forever (#2)', async () => {
  const pool = new TabPool({})
  pool.register('c1', tab)
  const lease = await pool.acquire('gemini', signal())
  await assert.rejects(pool.acquire('gemini', signal(), { queueTimeoutMs: 30 }), /TAB_BUSY:/)
  assert.equal(pool.getWaiterSummary().count, 0, 'timed-out waiter removed')
  lease.release()
})

test('TabPool snapshot/waiter summary expose lease and binding state (#2/#3)', async () => {
  const pool = new TabPool({})
  pool.register('c1', tab)
  pool.setTabBoundSession('c1', 1, 'sess-A')
  const lease = await pool.acquire('gemini', signal(), { sessionId: 'sess-A' })
  const snap = pool.getSnapshot()
  assert.equal(snap.length, 1)
  assert.equal(snap[0].boundSessionId, 'sess-A')
  assert.equal(snap[0].leased, true)
  assert.equal(snap[0].clientId, 'c1')
  const queued = pool.acquire('gemini', signal(), { sessionId: 'sess-A' })
  const summary = pool.getWaiterSummary()
  assert.equal(summary.count, 1)
  assert.equal(summary.bySite.gemini, 1)
  assert.equal(summary.waiters[0].sessionId, 'sess-A')
  lease.release()
  const lease2 = await queued
  assert.equal(lease2.tab.tabId, 1)
  lease2.release()
  assert.equal(pool.getSnapshot()[0].leased, false)
})

test('TabPool binding cleanup on unregister and client disconnect (#3)', async () => {
  const pool = new TabPool({})
  pool.register('c1', tab)
  pool.setTabBoundSession('c1', 1, 'sess-A')
  pool.unregister('c1', 1)
  assert.equal(pool.getBoundSessionId('c1', 1), undefined)
  pool.register('c1', tab)
  pool.setTabBoundSession('c1', 1, 'sess-A')
  pool.unregisterClient('c1')
  assert.equal(pool.getBoundSessionId('c1', 1), undefined)
  pool.register('c1', tab)
  assert.equal(pool.getSnapshot()[0].boundSessionId, null, 're-registered tab starts unbound')
})
