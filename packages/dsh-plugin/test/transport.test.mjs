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
  assert.equal(gateway.address, null)
})
