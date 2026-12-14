import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import test from 'node:test'
import { WsClient, WsRpcError } from '../dist/background/ws-client.js'

const tick = () => new Promise((resolve) => setImmediate(resolve))
async function flush(times = 4) { for (let i = 0; i < times; i++) await tick() }

class FakeWebSocket {
  static instances = []
  static OPEN = 1
  static CONNECTING = 0
  static CLOSED = 3
  constructor(url) {
    this.url = url
    this.readyState = 0
    this.sent = []
    this.listeners = new Map()
    this.closeCode = null
    FakeWebSocket.instances.push(this)
  }
  addEventListener(type, fn) {
    const arr = this.listeners.get(type) ?? []
    arr.push(fn)
    this.listeners.set(type, arr)
  }
  emit(type, event) {
    for (const fn of this.listeners.get(type) ?? []) fn(event)
  }
  send(data) { this.sent.push(JSON.parse(String(data))) }
  close(code) {
    this.closeCode = code ?? 1000
    if (this.readyState === 3) return
    this.readyState = 3
    this.emit('close', { code: this.closeCode })
  }
  serverOpen() {
    this.readyState = 1
    this.emit('open', {})
  }
  serverSend(frame) {
    this.emit('message', { data: JSON.stringify(frame) })
  }
  serverClose(code = 1006) {
    this.readyState = 3
    this.emit('close', { code })
  }
  sentWith(method) { return this.sent.find((f) => f.kind === 'req' && f.method === method) }
}

function makeFakeTimers() {
  let seq = 0
  const timeouts = new Map()
  const intervals = new Map()
  const delays = []
  return {
    timeouts,
    intervals,
    delays,
    setTimeoutFn(fn, ms) { const id = ++seq; timeouts.set(id, { fn, ms }); delays.push(ms); return id },
    clearTimeoutFn(id) { timeouts.delete(id) },
    setIntervalFn(fn, ms) { const id = ++seq; intervals.set(id, { fn, ms }); return id },
    clearIntervalFn(id) { intervals.delete(id) },
    fireNextTimeout() {
      const entry = timeouts.entries().next().value
      if (!entry) throw new Error('no pending timeout')
      const [id, t] = entry
      timeouts.delete(id)
      t.fn()
      return t.ms
    },
  }
}

function makeStore(initial) {
  let current = initial
  const saves = []
  return {
    saves,
    async load() { return current },
    async save(config) { saves.push(config); current = config },
  }
}

function makeClient(overrides = {}) {
  FakeWebSocket.instances.length = 0
  const timers = makeFakeTimers()
  const states = []
  const store = overrides.store ?? makeStore({ url: 'ws://127.0.0.1:9999', token: 'tok-1' })
  const client = new WsClient({
    store,
    clientId: 'ext-test',
    webSocketCtor: FakeWebSocket,
    reconnectBaseMs: 1000,
    reconnectMaxMs: 8000,
    onStateChange: (v) => states.push(v),
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
    setIntervalFn: timers.setIntervalFn,
    clearIntervalFn: timers.clearIntervalFn,
    ...(overrides.options ?? {}),
  })
  return { client, timers, states, store }
}

async function connectOk(client) {
  const p = client.connect()
  await flush()
  const ws = FakeWebSocket.instances[FakeWebSocket.instances.length - 1]
  assert.ok(ws, 'socket created')
  ws.serverOpen()
  await flush()
  const hs = ws.sentWith('handshake')
  assert.ok(hs, 'handshake request sent')
  ws.serverSend({ kind: 'res', id: hs.id, ok: true, result: { sessionToken: 'sess-1', protocolVersion: '0.1.0', heartbeatIntervalMs: 60000 } })
  const ok = await p
  return { ws, ok }
}

test('handshake success: authenticated, state emitted, session token persisted, heartbeat armed', async () => {
  const { client, timers, states, store } = makeClient()
  const { ok } = await connectOk(client)
  assert.equal(ok, true)
  assert.equal(client.authenticated, true)
  assert.equal(client.connected, true)
  assert.deepEqual(states, [true])
  assert.equal(store.saves.length, 1)
  assert.equal(store.saves[0].sessionToken, 'sess-1')
  assert.equal(timers.intervals.size, 1, 'heartbeat interval scheduled')
  client.close()
})

test('handshake UNAUTHORIZED clears session token, closes 4001 and schedules a backoff reconnect (#14)', async () => {
  const store = makeStore({ url: 'ws://127.0.0.1:9999', token: 'tok-1', sessionToken: 'stale' })
  const { client, timers } = makeClient({ store })
  const p = client.connect()
  await flush()
  const ws = FakeWebSocket.instances[0]
  ws.serverOpen()
  await flush()
  const hs = ws.sentWith('handshake')
  assert.equal(hs.params.sessionToken, 'stale')
  ws.serverSend({ kind: 'res', id: hs.id, ok: false, error: { code: 'UNAUTHORIZED', message: 'bad token' } })
  assert.equal(await p, false)
  assert.equal(ws.closeCode, 4001)
  assert.equal(store.saves.length, 1)
  assert.equal(store.saves[0].sessionToken, undefined, 'session token cleared')
  assert.equal(timers.timeouts.size, 1, 'backoff reconnect scheduled after 4001 (retries with pairing token)')
  assert.deepEqual(timers.delays, [10000, 1000], 'handshake timeout, then first backoff delay')
  client.close()
})

test('request/response correlation tolerates out-of-order and unknown ids', async () => {
  const { client } = makeClient()
  const { ws } = await connectOk(client)
  const p1 = client.request('tools.list', { siteId: 'gemini', tabId: 1 })
  const p2 = client.request('tools.call', { callId: 'c1' })
  const f1 = ws.sentWith('tools.list')
  const f2 = ws.sentWith('tools.call')
  ws.serverSend({ kind: 'res', id: 'bg-999', ok: true, result: 'ignored' })
  ws.serverSend({ kind: 'res', id: f2.id, ok: true, result: { content: 'second' } })
  ws.serverSend({ kind: 'res', id: f1.id, ok: true, result: { tools: [] } })
  assert.deepEqual(await p1, { tools: [] })
  assert.deepEqual(await p2, { content: 'second' })
  client.close()
})

test('request rejects with gateway error code preserved in message', async () => {
  const { client } = makeClient()
  const { ws } = await connectOk(client)
  const p = client.request('tools.call', {})
  const f = ws.sentWith('tools.call')
  ws.serverSend({ kind: 'res', id: f.id, ok: false, error: { code: 'TOOL_FAILED', message: 'boom' } })
  await assert.rejects(p, (err) => err instanceof WsRpcError && err.code === 'TOOL_FAILED' && err.message.includes('boom'))
  client.close()
})

test('request timeout rejects with TIMEOUT and ignores the late response', async () => {
  const { client, timers } = makeClient()
  const { ws } = await connectOk(client)
  const p = client.request('tools.call', {}, { timeoutMs: 5000 })
  const f = ws.sentWith('tools.call')
  assert.equal(timers.timeouts.size, 1)
  timers.fireNextTimeout()
  await assert.rejects(p, (err) => err instanceof WsRpcError && err.code === 'TIMEOUT')
  ws.serverSend({ kind: 'res', id: f.id, ok: true, result: 'late' })
  await flush()
  assert.equal(client.pendingCount ?? 0, 0)
  client.close()
})

test('request while disconnected rejects immediately', async () => {
  const { client } = makeClient()
  await assert.rejects(client.request('ping'), /not connected/)
})

test('pending requests reject when the socket closes', async () => {
  const { client } = makeClient()
  const { ws } = await connectOk(client)
  const p = client.request('tools.call', {})
  ws.serverClose(1006)
  await assert.rejects(p, /WebSocket closed/)
  client.close()
})

test('reconnect uses exponential backoff and resets after a successful handshake', async () => {
  const { client, timers } = makeClient()
  const first = await connectOk(client)
  first.ws.serverClose(1006)
  await flush()
  assert.deepEqual(timers.delays, [10000, 1000], 'handshake timeout, then first backoff')
  timers.fireNextTimeout()
  await flush()
  let ws = FakeWebSocket.instances[FakeWebSocket.instances.length - 1]
  assert.notEqual(ws, first.ws, 'a fresh socket is created on retry')
  ws.serverClose(1006)
  await flush()
  assert.deepEqual(timers.delays, [10000, 1000, 2000])
  timers.fireNextTimeout()
  await flush()
  ws = FakeWebSocket.instances[FakeWebSocket.instances.length - 1]
  ws.serverClose(1006)
  await flush()
  assert.deepEqual(timers.delays, [10000, 1000, 2000, 4000])
  timers.fireNextTimeout()
  await flush()
  ws = FakeWebSocket.instances[FakeWebSocket.instances.length - 1]
  ws.serverOpen()
  await flush()
  const hs = ws.sentWith('handshake')
  ws.serverSend({ kind: 'res', id: hs.id, ok: true, result: { sessionToken: 's2', protocolVersion: '0.1.0', heartbeatIntervalMs: 60000 } })
  await flush()
  assert.equal(client.connected, true)
  ws.serverClose(1006)
  await flush()
  assert.deepEqual(timers.delays, [10000, 1000, 2000, 4000, 10000, 1000], 'backoff resets after success (second 10000 is the successful handshake timeout)')
  client.close()
})

test('incoming gateway requests dispatch to the handler; unknown method and handler errors map to error frames', async () => {
  const { client } = makeClient()
  const { ws } = await connectOk(client)
  client.onRequest(async (method, params) => {
    if (method === 'tab.open') return { tabId: params.tabId ?? 7 }
    if (method === 'tab.explode') throw new Error('kaput')
    throw { code: 'UNKNOWN_METHOD', message: 'Unknown extension method: ' + method }
  })
  ws.serverSend({ kind: 'req', id: 'srv-1', method: 'tab.open', params: { tabId: 7 } })
  await flush()
  const ok = ws.sent.find((f) => f.kind === 'res' && f.id === 'srv-1')
  assert.deepEqual(ok, { kind: 'res', id: 'srv-1', ok: true, result: { tabId: 7 } })
  ws.serverSend({ kind: 'req', id: 'srv-2', method: 'tab.nope', params: {} })
  await flush()
  const unk = ws.sent.find((f) => f.kind === 'res' && f.id === 'srv-2')
  assert.equal(unk.ok, false)
  assert.equal(unk.error.code, 'UNKNOWN_METHOD')
  ws.serverSend({ kind: 'req', id: 'srv-3', method: 'tab.explode', params: {} })
  await flush()
  const boom = ws.sent.find((f) => f.kind === 'res' && f.id === 'srv-3')
  assert.equal(boom.error.code, 'INTERNAL_ERROR')
  assert.match(boom.error.message, /kaput/)
  client.close()
})

test('reconnectNow tears down the old socket and re-handshakes', async () => {
  const { client, states } = makeClient()
  const first = await connectOk(client)
  const p = client.reconnectNow()
  await flush()
  assert.equal(first.ws.closeCode !== null, true, 'old socket closed')
  const ws2 = FakeWebSocket.instances[FakeWebSocket.instances.length - 1]
  assert.notEqual(ws2, first.ws)
  ws2.serverOpen()
  await flush()
  const hs = ws2.sentWith('handshake')
  assert.equal(hs.params.sessionToken, 'sess-1', 'persisted session token reused')
  ws2.serverSend({ kind: 'res', id: hs.id, ok: true, result: { sessionToken: 'sess-2', protocolVersion: '0.1.0', heartbeatIntervalMs: 60000 } })
  assert.equal(await p, true)
  assert.equal(client.connected, true)
  assert.ok(states.includes(false), 'disconnect emitted')
  assert.equal(states[states.length - 1], true)
  client.close()
})

test('connect without stored config resolves false and never opens a socket', async () => {
  const store = makeStore(null)
  const { client } = makeClient({ store })
  assert.equal(await client.connect(), false)
  assert.equal(FakeWebSocket.instances.length, 0)
})

test('heartbeat ping timeout closes the socket to drive reconnect', async () => {
  const { client, timers } = makeClient()
  const p = client.connect()
  await flush()
  const ws = FakeWebSocket.instances[0]
  ws.serverOpen()
  await flush()
  const hs = ws.sentWith('handshake')
  ws.serverSend({ kind: 'res', id: hs.id, ok: true, result: { sessionToken: 's', protocolVersion: '0.1.0', heartbeatIntervalMs: 1000 } })
  assert.equal(await p, true)
  const [interval] = [...timers.intervals.values()]
  interval.fn()
  await flush()
  assert.ok(ws.sentWith('ping'), 'ping sent')
  const pingTimeout = [...timers.timeouts.values()].find((t) => t.ms === 1000)
  assert.ok(pingTimeout, 'ping armed with a bounded timeout')
  timers.fireNextTimeout()
  await flush()
  assert.equal(ws.readyState, 3, 'socket closed after ping timeout')
  client.close()
})

test('handshake timeout fails the connect attempt and closes the socket', async () => {
  const { client, timers } = makeClient({ options: { handshakeTimeoutMs: 500 } })
  const p = client.connect()
  await flush()
  const ws = FakeWebSocket.instances[0]
  ws.serverOpen()
  await flush()
  const hsTimeout = [...timers.timeouts.values()].find((t) => t.ms === 500)
  assert.ok(hsTimeout, 'handshake armed with timeout')
  timers.fireNextTimeout()
  assert.equal(await p, false)
  assert.equal(ws.readyState, 3)
  client.close()
})

test('close() during in-flight connect prevents any socket creation', async () => {
  let resolveClientId
  const timers = makeFakeTimers()
  const store = makeStore({ url: 'ws://127.0.0.1:9999', token: 'tok-1' })
  FakeWebSocket.instances.length = 0
  const client = new WsClient({
    store,
    clientId: () => new Promise((r) => { resolveClientId = r }),
    webSocketCtor: FakeWebSocket,
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
    setIntervalFn: timers.setIntervalFn,
    clearIntervalFn: timers.clearIntervalFn,
  })
  const p = client.connect()
  client.close()
  resolveClientId('ext-late')
  assert.equal(await p, false)
  await flush()
  assert.equal(FakeWebSocket.instances.length, 0, 'close() vetoed the in-flight connect')
})

test('connectPromise identity survives a superseded attempt settling', async () => {
  const { client } = makeClient()
  const p1 = client.connect()
  await flush()
  const ws1 = FakeWebSocket.instances[0]
  ws1.serverOpen()
  await flush()
  const p2 = client.reconnectNow()
  await flush()
  assert.equal(await p1, false, 'superseded attempt settles false')
  const p3 = client.connect()
  const p4 = client.connect()
  assert.equal(p3, p4, 'newer connect promise not clobbered by the old finally')
  assert.equal(p2 !== undefined, true)
  assert.equal(FakeWebSocket.instances.length, 2, 'no parallel socket spawned')
  client.close()
})

test('tools.call timeout sends best-effort tools.abort for the timed-out callId (420s background layer)', async () => {
  const { client, timers } = makeClient()
  const { ws } = await connectOk(client)
  const p = client.request('tools.call', { callId: 'c-420', targetSessionId: 'sess-9' }, {
    timeoutMs: 420000,
    abortOnTimeout: { method: 'tools.abort', params: { callId: 'c-420', targetSessionId: 'sess-9' } },
  })
  assert.ok(ws.sentWith('tools.call'), 'tools.call sent')
  timers.fireNextTimeout()
  await assert.rejects(p, (err) => err instanceof WsRpcError && err.code === 'TIMEOUT')
  const abort = ws.sentWith('tools.abort')
  assert.ok(abort, 'tools.abort frame sent immediately on timeout')
  assert.equal(abort.kind, 'req')
  assert.deepEqual(abort.params, { callId: 'c-420', targetSessionId: 'sess-9' })
  client.close()
})

test('request timeout without abortOnTimeout sends no tools.abort frame', async () => {
  const { client, timers } = makeClient()
  const { ws } = await connectOk(client)
  const p = client.request('tools.call', { callId: 'c-plain' }, { timeoutMs: 5000 })
  timers.fireNextTimeout()
  await assert.rejects(p, (err) => err instanceof WsRpcError && err.code === 'TIMEOUT')
  assert.equal(ws.sentWith('tools.abort'), undefined, 'no abort frame without opt-in')
  client.close()
})

test('built background bundle wires the 420s tools.call timeout to tools.abort', () => {
  const bg = readFileSync(new URL('../dist/background/index.js', import.meta.url), 'utf8')
  assert.ok(bg.includes('420000') || bg.includes('420_000'), '420s background timeout present')
  assert.ok(bg.includes('abortOnTimeout'), 'timeout abort wired in background layer')
  assert.ok(bg.includes('tools.abort'), 'tools.abort method wired')
  assert.ok(bg.includes('callId'), 'abort carries the timed-out callId')
})
test('built SW bundle has no bare protocol specifier (Chromium cannot resolve it)', () => {
  const sw = readFileSync(new URL('../dist/background/ws-client.js', import.meta.url), 'utf8')
  assert.ok(!sw.includes("from '@dsh-web-agent/protocol'"), 'bare specifier must be vendored away')
  assert.ok(sw.includes("from '../shared/protocol.js'"), 'rewritten to the vendored relative import')
  assert.ok(existsSync(new URL('../dist/shared/protocol.js', import.meta.url)), 'vendored protocol runtime exists')
})
