import assert from 'node:assert/strict'
import test, { after } from 'node:test'
import WebSocket from 'ws'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join as joinPath } from 'node:path'
import { apply } from '../dist/index.js'

// Track every client socket so a test that forgot to close (or a rejected
// handshake) cannot keep the runner alive after all tests finish.
const openSockets = new Set()
after(() => {
  for (const ws of openSockets) {
    try {
      ws.terminate()
    } catch {
      // already gone
    }
  }
  openSockets.clear()
  // All tests have completed. Force the worker to exit so a library-level
  // ref'd handle cannot hang the run, while preserving a failing exit code.
  setTimeout(() => process.exit(process.exitCode ?? 0), 200)
})

// ---------------------------------------------------------------------------
// Test harness
// ---------------------------------------------------------------------------

function makeMockTools(definitions, options = {}) {
  return {
    // Real DSH contract: definitions(scope) returns tool definitions.
    definitions: (agent) => {
      if (options.requireAgent && !agent) throw new Error('definitions called without agent')
      return definitions
    },
    execute: async ({ calls, agent, signal }) => {
      if (!agent) throw new Error('execute called without agent')
      const call = calls[0]
      assert.equal(call.type, 'tool-call', 'tools.execute must receive type "tool-call"')
      assert.equal(typeof call.arguments, 'string', 'tools.execute arguments must be a JSON string')
      const args = JSON.parse(call.arguments)
      if (call.name === 'read') {
        return {
          results: [{ callId: call.id, content: [{ type: 'text', text: `read:${args.path ?? ''}` }], isError: false }],
        }
      }
      return {
        results: [{ callId: call.id, content: [{ type: 'text', text: `ok:${call.name}` }], isError: false }],
      }
    },
  }
}

function createHarness(config = {}, tools = makeMockTools([
  { name: 'read', description: 'Read a file', parameters: { type: 'object', properties: {} } },
  { name: 'grep', description: 'Search text', parameters: { type: 'object', properties: {} } },
  { name: 'write', description: 'Write a file', parameters: { type: 'object', properties: {} } },
  { name: 'terminal_send', description: 'Type into a terminal', parameters: { type: 'object', properties: {} } },
]), services = {}) {
  let cleanupEffect = null
  const baseAgent = services.agent ?? {
    id: 'agent-1',
    status: 'idle',
    session: { id: 'agent-1', header: { cwd: 'D:/proj' } },
  }
  const agentList = [...(services.agents ?? [baseAgent])]
  const defaultAgent = services.agent ?? agentList[0]
  const subagentsObj = {
    ...(services.subagentRunner ?? {}),
  }
  const service = apply(
    {
      tools,
      subagents: services.omitSubagentsProperty ? undefined : subagentsObj,
      agents: {
        currentInitiator: () => (services.initiator === null ? undefined : services.initiator ?? defaultAgent),
        list: () => agentList,
        roots: () => services.rootAgents ?? agentList,
        get: (id) => agentList.find((a) => a.id === id)
          ?? (services.getAgentById ? services.getAgentById(id) : undefined),
      },
      get: (name) => (name === 'subagents' && services.omitSubagentsProperty ? subagentsObj : services[name]),
      effect: (cb) => {
        cleanupEffect = cb()
      },
    },
    config,
  )
  return {
    service,
    async cleanup() {
      if (typeof cleanupEffect === 'function') await cleanupEffect()
    },
  }
}

function openWs(url, origin) {
  return new Promise((resolve, reject) => {
    const ws = origin ? new WebSocket(url, { origin }) : new WebSocket(url)
    openSockets.add(ws)
    ws.once('close', () => openSockets.delete(ws))
    const fail = (err) => {
      try {
        ws.terminate()
      } catch {
        // already closed
      }
      reject(err)
    }
    ws.once('open', () => resolve(ws))
    ws.once('error', fail)
    ws.once('unexpected-response', (_req, res) => fail(new Error(`unexpected-response ${res.statusCode}`)))
  })
}

function sendHandshake(ws, params, id = 'hs') {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.off('message', onMessage)
      reject(new Error('handshake response timeout'))
    }, 3000)
    const onMessage = (raw) => {
      let frame
      try {
        frame = JSON.parse(raw.toString())
      } catch {
        return
      }
      if (frame.kind !== 'res') return
      clearTimeout(timer)
      ws.off('message', onMessage)
      resolve(frame)
    }
    ws.on('message', onMessage)
    ws.send(JSON.stringify({ kind: 'req', id, method: 'handshake', params }))
  })
}

async function connectMockExtension(url, token, options = {}) {
  const ws = await openWs(url, options.origin ?? 'chrome-extension://mock-ext-id')
  const pending = new Map()
  let seq = 0
  ws.on('message', (raw) => {
    let frame
    try {
      frame = JSON.parse(raw.toString())
    } catch {
      return
    }
    if (frame.kind === 'req') {
      if (typeof options.onRequest === 'function') {
        const result = options.onRequest(frame)
        ws.send(JSON.stringify({ kind: 'res', id: frame.id, ok: true, result: result ?? { ok: true } }))
      }
      return
    }
    if (frame.kind !== 'res') return
    const entry = pending.get(frame.id)
    if (!entry) return
    pending.delete(frame.id)
    if (frame.ok) entry.resolve(frame.result)
    else entry.reject(new Error(`${frame.error.code}: ${frame.error.message}`))
  })
  const sendReq = (method, params) =>
    new Promise((resolve, reject) => {
      const id = `req-${++seq}`
      pending.set(id, { resolve, reject })
      ws.send(JSON.stringify({ kind: 'req', id, method, params }))
    })
  const handshake = await sendHandshake(ws, {
    token,
    extensionVersion: '0.1.0',
    clientId: options.clientId ?? 'test-ext',
  })
  if (!handshake.ok) throw new Error(`handshake failed: ${handshake.error?.code}`)
  return { ws, sessionToken: handshake.result.sessionToken, sendReq, close: () => ws.terminate() }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function tabInfo(tabId, siteId = 'gemini') {
  return {
    tabId,
    siteId,
    url: 'https://gemini.google.com/app',
    status: 'idle',
    capabilities: { fileUpload: true, newChat: true },
  }
}

// ---------------------------------------------------------------------------
// 1. Reject no-Origin connections and one-time handshake token reuse
// ---------------------------------------------------------------------------

test('rejects connections without Origin and rejects a reused handshake token', async () => {
  const harness = createHarness()
  const { host, port, token } = await harness.service.gateway.start()
  const url = `ws://${host}:${port}`

  try {
    // No Origin header -> verifyClient must reject.
    let rejectedWithoutOrigin = false
    try {
      const ws = await openWs(url)
      // If the connection unexpectedly opened, drive a handshake and expect a close.
      await new Promise((resolve) => {
        ws.once('close', resolve)
        ws.send(JSON.stringify({ kind: 'req', id: 'x', method: 'handshake', params: { token, clientId: 'c0', extensionVersion: '0.1.0' } }))
        setTimeout(resolve, 800)
      })
    } catch {
      rejectedWithoutOrigin = true
    }
    assert.equal(rejectedWithoutOrigin, true, 'a connection without Origin must be rejected')

    // First valid handshake consumes the one-time token.
    const first = await connectMockExtension(url, token, { clientId: 'client-1' })
    assert.ok(first.sessionToken)

    // A second client presenting the same pairing token must be rejected.
    const secondWs = await openWs(url, 'chrome-extension://mock-ext-id')
    const second = await sendHandshake(secondWs, {
      token,
      extensionVersion: '0.1.0',
      clientId: 'client-2',
    })
    assert.equal(second.ok, false)
    assert.equal(second.error.code, 'UNAUTHORIZED')
    secondWs.terminate()
    first.close()
  } finally {
    await harness.cleanup()
  }
})

// ---------------------------------------------------------------------------
// 2. Default read-only allowlist blocks write / terminal_send
// ---------------------------------------------------------------------------

test('default read-only allowlist exposes only read tools and blocks write/terminal_send', async () => {
  const harness = createHarness()
  const { host, port, token } = await harness.service.gateway.start()
  const url = `ws://${host}:${port}`

  try {
    const ext = await connectMockExtension(url, token, { clientId: 'client-ro' })
    await ext.sendReq('tab.register', {
      tab: {
        tabId: 42,
        siteId: 'gemini',
        url: 'https://gemini.google.com/app',
        status: 'idle',
        capabilities: { fileUpload: true, newChat: true },
      },
    })

    const listed = await ext.sendReq('tools.list', { siteId: 'gemini', tabId: 42 })
    const names = listed.tools.map((t) => t.name).sort()
    assert.deepEqual(names, ['dsh_attach_file', 'grep', 'read'], 'only read-only/bridge tools should be exposed by default')

    const readRes = await ext.sendReq('tools.call', {
      callId: 'call-read',
      name: 'read',
      args: { path: 'README.md' },
      siteId: 'gemini',
      tabId: 42,
    })
    assert.equal(readRes.isError, false)
    assert.match(readRes.content, /read:README\.md/)

    const writeRes = await ext.sendReq('tools.call', {
      callId: 'call-write',
      name: 'write',
      args: { path: 'x', content: 'y' },
      siteId: 'gemini',
      tabId: 42,
    })
    assert.equal(writeRes.isError, true)
    assert.match(writeRes.content, /not permitted/)

    const termRes = await ext.sendReq('tools.call', {
      callId: 'call-term',
      name: 'terminal_send',
      args: { text: 'rm -rf' },
      siteId: 'gemini',
      tabId: 42,
    })
    assert.equal(termRes.isError, true)
    assert.match(termRes.content, /not permitted/)

    ext.close()
  } finally {
    await harness.cleanup()
  }
})

// ---------------------------------------------------------------------------
// 3. Disconnect cascades: TabPool unregisters that client's tabs and releases locks
// ---------------------------------------------------------------------------

test('a socket disconnect removes that client\u2019s tabs and releases their locks', async () => {
  const harness = createHarness()
  const { host, port, token } = await harness.service.gateway.start()
  const url = `ws://${host}:${port}`

  try {
    const ext = await connectMockExtension(url, token, { clientId: 'client-dc' })
    await ext.sendReq('tab.register', {
      tab: {
        tabId: 7,
        siteId: 'gemini',
        url: 'https://gemini.google.com/app',
        status: 'idle',
        capabilities: { fileUpload: true, newChat: true },
      },
    })
    assert.equal(harness.service.tabs.list().length, 1)

    const ac = new AbortController()
    const lease = await harness.service.tabs.acquire('gemini', ac.signal)
    assert.equal(harness.service.tabs.isLocked('client-dc', 7), true)

    ext.close()
    await sleep(200)

    assert.equal(harness.service.tabs.list().length, 0, 'disconnected client tabs must be removed')
    assert.equal(harness.service.tabs.isLocked('client-dc', 7), false, 'disconnected client locks must be released')
    lease.release()
  } finally {
    await harness.cleanup()
  }
})

// ---------------------------------------------------------------------------
// 5. Wildcard allowTools + deny precedence
// ---------------------------------------------------------------------------

test('wildcard allowTools admits write/edit/skill* while denyTools blocks subagent', async () => {
  const tools = makeMockTools([
    { name: 'read', description: 'Read', parameters: { type: 'object', properties: {} } },
    { name: 'write', description: 'Write', parameters: { type: 'object', properties: {} } },
    { name: 'edit', description: 'Edit', parameters: { type: 'object', properties: {} } },
    { name: 'skill_run', description: 'Run a skill', parameters: { type: 'object', properties: {} } },
    { name: 'subagent', description: 'Loop risk', parameters: { type: 'object', properties: {} } },
  ])
  const harness = createHarness(
    { allowTools: ['skill*', 'edit', 'write'], denyTools: ['subagent'] },
    tools,
  )
  const { host, port, token } = await harness.service.gateway.start()
  const url = `ws://${host}:${port}`
  try {
    const ext = await connectMockExtension(url, token, { clientId: 'client-wild' })
    await ext.sendReq('tab.register', { tab: tabInfo(42) })
    const listed = await ext.sendReq('tools.list', { siteId: 'gemini', tabId: 42 })
    const names = listed.tools.map((t) => t.name).sort()
    assert.deepEqual(names, ['dsh_attach_file', 'edit', 'skill_run', 'write'])

    const skill = await ext.sendReq('tools.call', {
      callId: 'c-skill',
      name: 'skill_run',
      args: { skill: 'x' },
      siteId: 'gemini',
      tabId: 42,
    })
    assert.equal(skill.isError, false)

    const denied = await ext.sendReq('tools.call', {
      callId: 'c-denied',
      name: 'subagent',
      args: {},
      siteId: 'gemini',
      tabId: 42,
    })
    assert.equal(denied.isError, true)
    assert.match(denied.content, /not permitted/)

    const readBlocked = await ext.sendReq('tools.call', {
      callId: 'c-read',
      name: 'read',
      args: { path: 'x' },
      siteId: 'gemini',
      tabId: 42,
    })
    assert.equal(readBlocked.isError, true)
    assert.match(readBlocked.content, /not permitted/)

    ext.close()
  } finally {
    await harness.cleanup()
  }
})

// ---------------------------------------------------------------------------
// 6. Disconnect frees the per-site concurrency slot immediately
// ---------------------------------------------------------------------------

test('disconnect releases the per-site slot so a new client can acquire without waiting for lease timeout', async () => {
  const harness = createHarness()
  const { host, port, token } = await harness.service.gateway.start()
  const url = `ws://${host}:${port}`
  try {
    const a = await connectMockExtension(url, token, { clientId: 'client-a' })
    await a.sendReq('tab.register', { tab: tabInfo(7) })
    const ac = new AbortController()
    const leaseA = await harness.service.tabs.acquire('gemini', ac.signal)
    assert.equal(harness.service.tabs.isLocked('client-a', 7), true)

    a.close()
    await sleep(200)
    assert.equal(harness.service.tabs.isLocked('client-a', 7), false)

    const token2 = harness.service.gateway.mintHandshakeToken()
    const b = await connectMockExtension(url, token2, { clientId: 'client-b' })
    await b.sendReq('tab.register', { tab: tabInfo(8) })

    const ac2 = new AbortController()
    const leaseB = await Promise.race([
      harness.service.tabs.acquire('gemini', ac2.signal),
      sleep(1000).then(() => {
        throw new Error('acquire did not resolve immediately (slot leaked)')
      }),
    ])
    assert.ok(leaseB)
    leaseB.release()
    leaseA.release()
    b.close()
  } finally {
    await harness.cleanup()
  }
})

// ---------------------------------------------------------------------------
// 7. mintHandshakeToken allows a second pairing on the same gateway instance
// ---------------------------------------------------------------------------

test('mintHandshakeToken issues a fresh token for a second pairing on the same gateway', async () => {
  const harness = createHarness()
  const { host, port, token } = await harness.service.gateway.start()
  const url = `ws://${host}:${port}`
  try {
    const first = await connectMockExtension(url, token, { clientId: 'pair-1' })
    assert.ok(first.sessionToken)
    first.close()

    const token2 = harness.service.gateway.mintHandshakeToken()
    const second = await connectMockExtension(url, token2, { clientId: 'pair-2' })
    assert.ok(second.sessionToken)
    second.close()
  } finally {
    await harness.cleanup()
  }
})

// ---------------------------------------------------------------------------
// 9. dsh_get_skill loads a skill body, path and resource base
// ---------------------------------------------------------------------------
test('dsh_get_skill returns skill body, path and unknown-name error', async () => {
  const skills = {
    list: async () => [{ name: 'rtl-code', description: 'RTL coding' }],
    get: async (name) => name === 'rtl-code'
      ? {
          name: 'rtl-code',
          description: 'RTL coding',
          content: '# RTL\nDo RTL things',
          path: 'C:/skills/rtl-code',
          provider: 'fs',
          resourceBase: { kind: 'directory', path: 'C:/definitely-not-a-real-dir' },
        }
      : undefined,
  }
  const tools = makeMockTools([{ name: 'read', description: 'Read', parameters: { type: 'object', properties: {} } }])
  const harness = createHarness({ allowTools: ['read'] }, tools, { skills })
  const { host, port, token } = await harness.service.gateway.start()
  const url = 'ws://' + host + ':' + port
  try {
    const ext = await connectMockExtension(url, token, { clientId: 'client-skill' })
    await ext.sendReq('tab.register', { tab: tabInfo(42) })
    const listed = await ext.sendReq('tools.list', { siteId: 'gemini', tabId: 42 })
    assert.ok(listed.tools.some((t) => t.name === 'dsh_get_skill'), 'dsh_get_skill should be listed')
    assert.ok(Array.isArray(listed.skills) && listed.skills.some((s) => s.name === 'rtl-code'))

    const res = await ext.sendReq('tools.call', {
      callId: 'c-skill',
      name: 'dsh_get_skill',
      args: { name: 'rtl-code' },
      siteId: 'gemini',
      tabId: 42,
    })
    assert.equal(res.isError, false)
    assert.ok(res.content.includes('# Skill: rtl-code'), res.content)
    assert.ok(res.content.includes('path: C:/skills/rtl-code'), res.content)
    assert.ok(res.content.includes('Do RTL things'), res.content)

    const unknown = await ext.sendReq('tools.call', {
      callId: 'c-skill-2',
      name: 'dsh_get_skill',
      args: { name: 'nope' },
      siteId: 'gemini',
      tabId: 42,
    })
    assert.equal(unknown.isError, true)
    assert.ok(unknown.content.includes('未知 skill'), unknown.content)
    ext.close()
  } finally {
    await harness.cleanup()
  }
})

// ---------------------------------------------------------------------------
// 10. PTC mode exposes only the safe bridge tools
// ---------------------------------------------------------------------------
test('PTC mode exposes only safe bridge tools at top level (never run_code)', async () => {
  const tools = makeMockTools([
    { name: 'read', description: 'Read', parameters: { type: 'object', properties: {} } },
    { name: 'write', description: 'Write', parameters: { type: 'object', properties: {} } },
    { name: 'run_code', description: 'Run code', parameters: { type: 'object', properties: {} } },
  ])
  const systemPrompt = { assemble: async () => ({ tools: [{ name: 'run_code' }] }) }
  const sandboxPolicy = { resolve: () => ({ mode: 'workspace-write', workspaceRoot: 'D:/proj' }) }
  const approval = { config: { policy: 'ask' }, overrideOf: () => undefined }
  const skills = { list: async () => [], get: async () => undefined }
  const harness = createHarness(
    { allowTools: ['read', 'write', 'run_code', 'dsh_delegate'] },
    tools,
    { systemPrompt, sandboxPolicy, approval, skills },
  )
  const { host, port, token } = await harness.service.gateway.start()
  const url = 'ws://' + host + ':' + port
  try {
    const ext = await connectMockExtension(url, token, { clientId: 'client-ptc' })
    await ext.sendReq('tab.register', { tab: tabInfo(42) })
    const listed = await ext.sendReq('tools.list', { siteId: 'gemini', tabId: 42 })

    const topNames = listed.tools.map((t) => t.name).sort()
    assert.deepEqual(topNames, ['dsh_attach_file', 'dsh_delegate', 'dsh_delegate_cancel', 'dsh_delegate_status', 'dsh_get_skill'], 'PTC top level must expose ONLY the safe bridge tools')
    assert.ok(!topNames.includes('run_code'), 'run_code must never appear in tools.list.tools')

    // Even when configured in allowTools, a direct top-level run_code call is rejected.
    const direct = await ext.sendReq('tools.call', {
      callId: 'c-run-code',
      name: 'run_code',
      args: { code: 'return 1' },
      siteId: 'gemini',
      tabId: 42,
    })
    assert.equal(direct.isError, true, 'direct run_code call must be rejected')
    assert.match(direct.content, /run_code/, String(direct.content))

    assert.equal(listed.runtimeContext.presentationMode, 'ptc')
    assert.equal(listed.runtimeContext.sandboxMode, 'workspace-write')
    assert.equal(listed.runtimeContext.approvalPolicy, 'ask')
    assert.equal(listed.runtimeContext.cwd, 'D:/proj')
    ext.close()
  } finally {
    await harness.cleanup()
  }
})

// ---------------------------------------------------------------------------
// 11. contextUpdate diffing: only changes are reported
// ---------------------------------------------------------------------------
test('tools.call emits contextUpdate only when runtime context or skills change', async () => {
  let currentSkills = [{ name: 'alpha', description: 'A' }]
  const skills = { list: async () => currentSkills, get: async () => undefined }
  const tools = makeMockTools([{ name: 'read', description: 'Read', parameters: { type: 'object', properties: {} } }])
  const harness = createHarness({ allowTools: ['read'] }, tools, { skills })
  const { host, port, token } = await harness.service.gateway.start()
  const url = 'ws://' + host + ':' + port
  try {
    const ext = await connectMockExtension(url, token, { clientId: 'client-ctx' })
    await ext.sendReq('tab.register', { tab: tabInfo(42) })
    await ext.sendReq('tools.list', { siteId: 'gemini', tabId: 42 })

    const first = await ext.sendReq('tools.call', { callId: 'c1', name: 'read', args: { path: 'x' }, siteId: 'gemini', tabId: 42 })
    assert.equal(first.contextUpdate, undefined, 'no change -> no contextUpdate')

    currentSkills = [{ name: 'alpha', description: 'A' }, { name: 'beta', description: 'B' }]
    const second = await ext.sendReq('tools.call', { callId: 'c2', name: 'read', args: { path: 'x' }, siteId: 'gemini', tabId: 42 })
    assert.ok(typeof second.contextUpdate === 'string' && second.contextUpdate.includes('skills added: beta'), String(second.contextUpdate))

    const third = await ext.sendReq('tools.call', { callId: 'c3', name: 'read', args: { path: 'x' }, siteId: 'gemini', tabId: 42 })
    assert.equal(third.contextUpdate, undefined, 'stable after sync -> no contextUpdate')
    ext.close()
  } finally {
    await harness.cleanup()
  }
})

// ---------------------------------------------------------------------------
// 12. Project instructions (AGENTS.md) loading, truncation and diffing
// ---------------------------------------------------------------------------
test('projectInstructions loads AGENTS.md from cwd, truncates and reports changes', async () => {
  const root = await mkdtemp(joinPath(tmpdir(), 'dsh-pi-'))
  await mkdir(joinPath(root, '.git'))
  await writeFile(joinPath(root, 'AGENTS.md'), 'PROJECT RULES ' + 'A'.repeat(4000), 'utf8')
  const agent = { id: 'agent-pi', status: 'idle', session: { header: { cwd: root } } }
  const tools = makeMockTools([{ name: 'read', description: 'Read', parameters: { type: 'object', properties: {} } }])
  const harness = createHarness({ allowTools: ['read'] }, tools, { agent })
  const { host, port, token } = await harness.service.gateway.start()
  const url = 'ws://' + host + ':' + port
  try {
    const ext = await connectMockExtension(url, token, { clientId: 'client-pi' })
    await ext.sendReq('tab.register', { tab: tabInfo(42) })
    const listed = await ext.sendReq('tools.list', { siteId: 'gemini', tabId: 42 })
    assert.ok(listed.projectInstructions, 'projectInstructions should be present')
    assert.ok(listed.projectInstructions.sources.some((s) => s.endsWith('AGENTS.md')))
    assert.equal(listed.projectInstructions.truncated, true)
    assert.ok(listed.projectInstructions.content.length <= 3200)
    assert.ok(listed.projectInstructions.content.includes('PROJECT RULES'))

    await writeFile(joinPath(root, 'AGENTS.md'), 'CHANGED RULES', 'utf8')
    const res = await ext.sendReq('tools.call', { callId: 'c-pi', name: 'read', args: { path: 'x' }, siteId: 'gemini', tabId: 42 })
    assert.ok(typeof res.contextUpdate === 'string' && res.contextUpdate.includes('projectInstructions'), String(res.contextUpdate))
    ext.close()
  } finally {
    await harness.cleanup()
    await rm(root, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// 13. LSP/MCP patterns stay allowlisted, but PTC exposes only bridge tools
// ---------------------------------------------------------------------------
test('PTC exposes only bridge tools (lsp/mcp stay internal)', async () => {
  const tools = makeMockTools([
    { name: 'run_code', description: 'Run', parameters: { type: 'object', properties: {} } },
    { name: 'lsp', description: 'Language server', parameters: { type: 'object', properties: {} } },
    { name: 'mcp__fs__read_file', description: 'MCP fs read', parameters: { type: 'object', properties: {} } },
    { name: 'read', description: 'Read', parameters: { type: 'object', properties: {} } },
  ])
  const systemPrompt = { assemble: async () => ({ tools: [{ name: 'run_code' }] }) }
  const harness = createHarness(
    { allowTools: ['run_code', 'lsp*', 'mcp__*', 'dsh_delegate'] },
    tools,
    { systemPrompt, skills: { list: async () => [], get: async () => undefined } },
  )
  const { host, port, token } = await harness.service.gateway.start()
  const url = 'ws://' + host + ':' + port
  try {
    const ext = await connectMockExtension(url, token, { clientId: 'client-lsp' })
    await ext.sendReq('tab.register', { tab: tabInfo(42) })
    const listed = await ext.sendReq('tools.list', { siteId: 'gemini', tabId: 42 })
    assert.ok(!listed.tools.some((t) => t.name === 'lsp'), 'lsp must not be exposed directly in PTC mode')
    assert.ok(!listed.tools.some((t) => t.name === 'mcp__fs__read_file'), 'mcp tools must not be exposed directly in PTC mode')
    assert.ok(!listed.tools.some((t) => t.name === 'run_code'), 'run_code must never be exposed at top level')
    const directRun = await ext.sendReq('tools.call', { callId: 'c-run', name: 'run_code', args: { code: 'x' }, siteId: 'gemini', tabId: 42 })
    assert.equal(directRun.isError, true, 'direct run_code call must be rejected')
    ext.close()
  } finally {
    await harness.cleanup()
  }
})

// ---------------------------------------------------------------------------
// 14. Async dsh_delegate → status (running/wait/complete) → cancel
// ---------------------------------------------------------------------------
function makeDelegateAgent(delayMs, text) {
  return {
    id: 'agent-del',
    status: 'idle',
    session: {
      seq: 0,
      header: { cwd: 'D:/proj' },
      snapshotEvents: () => [
        { type: 'assistant/message', data: { message: { content: [{ type: 'text', text }] } } },
      ],
    },
    followup: () => {},
    whenIdle: () => new Promise((resolve) => setTimeout(resolve, delayMs)),
  }
}

test('async dsh_delegate returns a jobId, supports status wait, and cancel', async () => {
  const tools = makeMockTools([{ name: 'read', description: 'Read', parameters: { type: 'object', properties: {} } }])

  // Running -> wait -> completed
  const h1 = createHarness({ allowTools: ['dsh_delegate'] }, tools, { agent: makeDelegateAgent(150, 'DELEGATE-DONE') })
  const s1 = await h1.service.gateway.start()
  const u1 = 'ws://' + s1.host + ':' + s1.port
  try {
    const ext = await connectMockExtension(u1, s1.token, { clientId: 'client-del1' })
    await ext.sendReq('tab.register', { tab: tabInfo(42) })
    const start = await ext.sendReq('tools.call', { callId: 'd1', name: 'dsh_delegate', args: { task: 'do it', async: true }, siteId: 'gemini', tabId: 42 })
    const started = JSON.parse(start.content)
    assert.equal(started.status, 'running')
    assert.ok(started.jobId)

    const running = await ext.sendReq('tools.call', { callId: 'g1', name: 'dsh_delegate_status', args: { job_id: started.jobId }, siteId: 'gemini', tabId: 42 })
    assert.equal(JSON.parse(running.content).status, 'running')

    const done = await ext.sendReq('tools.call', { callId: 'g2', name: 'dsh_delegate_status', args: { job_id: started.jobId, wait_ms: 3000 }, siteId: 'gemini', tabId: 42 })
    assert.ok(done.content.includes('DELEGATE-DONE'), done.content)

    const unknown = await ext.sendReq('tools.call', { callId: 'g3', name: 'dsh_delegate_status', args: { job_id: 'nope' }, siteId: 'gemini', tabId: 42 })
    assert.equal(unknown.isError, true)
    assert.ok(unknown.content.includes('未知 job_id'))
    ext.close()
  } finally {
    await h1.cleanup()
  }

  // Cancel a long-running job
  const h2 = createHarness({ allowTools: ['dsh_delegate'] }, tools, { agent: makeDelegateAgent(5000, 'LATE') })
  const s2 = await h2.service.gateway.start()
  const u2 = 'ws://' + s2.host + ':' + s2.port
  try {
    const ext = await connectMockExtension(u2, s2.token, { clientId: 'client-del2' })
    await ext.sendReq('tab.register', { tab: tabInfo(42) })
    const start = await ext.sendReq('tools.call', { callId: 'd2', name: 'dsh_delegate', args: { task: 'long', async: true }, siteId: 'gemini', tabId: 42 })
    const started = JSON.parse(start.content)
    const cancelled = await ext.sendReq('tools.call', { callId: 'c1', name: 'dsh_delegate_cancel', args: { job_id: started.jobId }, siteId: 'gemini', tabId: 42 })
    assert.equal(JSON.parse(cancelled.content).status, 'cancelled')
    const after = await ext.sendReq('tools.call', { callId: 'g4', name: 'dsh_delegate_status', args: { job_id: started.jobId }, siteId: 'gemini', tabId: 42 })
    assert.equal(JSON.parse(after.content).status, 'cancelled')
    ext.close()
  } finally {
    await h2.cleanup()
  }
})

// ---------------------------------------------------------------------------
// 15. dsh_attach_file: image metadata + base64 out of band, missing/oversize
// ---------------------------------------------------------------------------
test('dsh_attach_file returns attachment metadata and rejects missing/oversize', async () => {
  const root = await mkdtemp(joinPath(tmpdir(), 'dsh-at-'))
  const imagePath = joinPath(root, 'pic.png')
  await writeFile(imagePath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]))
  const tools = makeMockTools([{ name: 'read', description: 'Read', parameters: { type: 'object', properties: {} } }])
  const harness = createHarness({ allowTools: ['read'] }, tools)
  const { host, port, token } = await harness.service.gateway.start()
  const url = 'ws://' + host + ':' + port
  try {
    const ext = await connectMockExtension(url, token, { clientId: 'client-at' })
    await ext.sendReq('tab.register', { tab: tabInfo(42) })
    const listed = await ext.sendReq('tools.list', { siteId: 'gemini', tabId: 42 })
    assert.ok(listed.tools.some((t) => t.name === 'dsh_attach_file'))

    const res = await ext.sendReq('tools.call', {
      callId: 'a1',
      name: 'dsh_attach_file',
      args: { path: imagePath, caption: '波形图' },
      siteId: 'gemini',
      tabId: 42,
    })
    assert.equal(res.isError, false)
    assert.ok(Array.isArray(res.attachments) && res.attachments.length === 1)
    const att = res.attachments[0]
    assert.equal(att.name, 'pic.png')
    assert.equal(att.mimeType, 'image/png')
    assert.ok(att.base64.length > 0)
    assert.ok(res.content.includes('pic.png'))
    assert.ok(!res.content.includes(att.base64), 'base64 must not be embedded in content')

    const missing = await ext.sendReq('tools.call', {
      callId: 'a2',
      name: 'dsh_attach_file',
      args: { path: joinPath(root, 'nope.png') },
      siteId: 'gemini',
      tabId: 42,
    })
    assert.equal(missing.isError, true)
    assert.ok(missing.content.includes('不存在') || missing.content.includes('无法读取'))

    const bigPath = joinPath(root, 'big.bin')
    await writeFile(bigPath, Buffer.alloc(10 * 1024 * 1024 + 16))
    const over = await ext.sendReq('tools.call', {
      callId: 'a3',
      name: 'dsh_attach_file',
      args: { path: bigPath },
      siteId: 'gemini',
      tabId: 42,
    })
    assert.equal(over.isError, true)
    assert.ok(over.content.includes('过大'))
    ext.close()
  } finally {
    await harness.cleanup()
    await rm(root, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// 16. Multi-session routing: targetSessionId, sessionInfo, availableSessions,
//     and a session switch produces a contextUpdate diff for that tab.
// ---------------------------------------------------------------------------
test('tools.list routes by targetSessionId and switching sessions triggers contextUpdate', async () => {
  const agentA = { id: 'sess-A', status: 'idle', session: { id: 'sess-A', header: { cwd: 'D:/alpha' } } }
  const agentB = { id: 'sess-B', status: 'running', session: { id: 'sess-B', header: { cwd: 'D:/beta' } } }
  const sessionTitle = {
    get: (session) => session?.id === 'sess-A'
      ? { title: 'Alpha 会话' }
      : session?.id === 'sess-B' ? { title: 'Beta 会话' } : undefined,
  }
  const tools = makeMockTools([{ name: 'read', description: 'Read', parameters: { type: 'object', properties: {} } }])
  const harness = createHarness({ allowTools: ['read'] }, tools, { agents: [agentA, agentB], agent: agentA, sessionTitle })
  const { host, port, token } = await harness.service.gateway.start()
  const url = 'ws://' + host + ':' + port
  try {
    const ext = await connectMockExtension(url, token, { clientId: 'client-route' })
    await ext.sendReq('tab.register', { tab: tabInfo(42) })

    const def = await ext.sendReq('tools.list', { siteId: 'gemini', tabId: 42 })
    assert.equal(def.sessionInfo.sessionId, 'sess-A')
    assert.equal(def.sessionInfo.title, 'Alpha 会话')
    assert.equal(def.runtimeContext.sessionId, 'sess-A')
    assert.equal(def.runtimeContext.cwd, 'D:/alpha')
    assert.ok(Array.isArray(def.availableSessions) && def.availableSessions.length === 2)
    const b = def.availableSessions.find((s) => s.sessionId === 'sess-B')
    assert.ok(b)
    assert.equal(b.cwd, 'D:/beta')
    assert.equal(b.status, 'running')

    // Switching the bound session on this tab must surface a contextUpdate diff.
    const callB = await ext.sendReq('tools.call', {
      callId: 'c-switch',
      name: 'read',
      args: { path: 'x' },
      siteId: 'gemini',
      tabId: 42,
      targetSessionId: 'sess-B',
    })
    assert.equal(callB.isError, false)
    assert.ok(typeof callB.contextUpdate === 'string', 'expected contextUpdate on session switch')
    assert.ok(callB.contextUpdate.includes('sess-B'), String(callB.contextUpdate))
    assert.ok(callB.contextUpdate.includes('D:/beta'), String(callB.contextUpdate))

    const listB = await ext.sendReq('tools.list', { siteId: 'gemini', tabId: 42, targetSessionId: 'sess-B' })
    assert.equal(listB.sessionInfo.sessionId, 'sess-B')
    assert.equal(listB.runtimeContext.cwd, 'D:/beta')
    ext.close()
  } finally {
    await harness.cleanup()
  }
})

// ---------------------------------------------------------------------------
// 17. dsh_delegate mode='isolated' derives a clean one-shot child and disposes.
// ---------------------------------------------------------------------------
test('dsh_delegate mode isolated derives a clean one-shot child and returns its text', async () => {
  let disposed = 0
  let started = null
  const subagentRunner = {
    list: () => ['web-ai', 'spawn'],
    getProvider: (name) => ({ name, inheritsParentContext: name !== 'spawn' }),
    start: async (name, request) => {
      started = { name, request }
      return {
        id: 'child-1',
        localAgent: { id: 'child-1' },
        result: Promise.resolve({ output: [{ type: 'text', text: 'ISOLATED-OK' }], stopReason: 'completed' }),
        dispose: async () => { disposed += 1 },
      }
    },
  }
  const agent = { id: 'sess-A', status: 'idle', session: { id: 'sess-A', header: { cwd: 'D:/alpha' } } }
  const tools = makeMockTools([{ name: 'read', description: 'Read', parameters: { type: 'object', properties: {} } }])
  const harness = createHarness({ allowTools: ['dsh_delegate'] }, tools, { agent, subagentRunner })
  const { host, port, token } = await harness.service.gateway.start()
  const url = 'ws://' + host + ':' + port
  try {
    const ext = await connectMockExtension(url, token, { clientId: 'client-iso' })
    await ext.sendReq('tab.register', { tab: tabInfo(42) })
    const res = await ext.sendReq('tools.call', {
      callId: 'd-iso',
      name: 'dsh_delegate',
      args: { task: 'research something', mode: 'isolated' },
      siteId: 'gemini',
      tabId: 42,
    })
    assert.equal(res.isError, false)
    assert.match(String(res.content), /ISOLATED-OK/)
    assert.ok(started, 'subagents.start should have been called')
    assert.equal(started.name, 'spawn')
    assert.equal(started.request.parent.id, 'sess-A')
    assert.equal(disposed, 1, 'isolated run must be disposed exactly once')
    ext.close()
  } finally {
    await harness.cleanup()
  }
})

// ---------------------------------------------------------------------------
// 18. dsh_delegate mode='isolated' async job supports cancel and disposal.
// ---------------------------------------------------------------------------
test('dsh_delegate isolated async job can be cancelled and releases its run', async () => {
  let disposed = 0
  const subagentRunner = {
    list: () => ['spawn'],
    getProvider: () => ({ name: 'spawn', inheritsParentContext: false }),
    start: async (name, request) => ({
      id: 'child-x',
      result: new Promise((resolve) => {
        const timer = setTimeout(() => resolve({ output: [{ type: 'text', text: 'LATE' }], stopReason: 'completed' }), 5000)
        request.signal.addEventListener('abort', () => {
          clearTimeout(timer)
          resolve({ output: [], stopReason: 'aborted' })
        }, { once: true })
      }),
      dispose: async () => { disposed += 1 },
    }),
  }
  const agent = { id: 'sess-A', status: 'idle', session: { id: 'sess-A', header: { cwd: 'D:/alpha' } } }
  const tools = makeMockTools([{ name: 'read', description: 'Read', parameters: { type: 'object', properties: {} } }])
  const harness = createHarness({ allowTools: ['dsh_delegate'] }, tools, { agent, subagentRunner })
  const { host, port, token } = await harness.service.gateway.start()
  const url = 'ws://' + host + ':' + port
  try {
    const ext = await connectMockExtension(url, token, { clientId: 'client-iso-async' })
    await ext.sendReq('tab.register', { tab: tabInfo(42) })
    const start = await ext.sendReq('tools.call', {
      callId: 'a1',
      name: 'dsh_delegate',
      args: { task: 'long isolated', mode: 'isolated', async: true },
      siteId: 'gemini',
      tabId: 42,
    })
    const jobId = JSON.parse(start.content).jobId
    assert.ok(jobId)
    const cancelled = await ext.sendReq('tools.call', {
      callId: 'a2',
      name: 'dsh_delegate_cancel',
      args: { job_id: jobId },
      siteId: 'gemini',
      tabId: 42,
    })
    assert.equal(JSON.parse(cancelled.content).status, 'cancelled')
    await sleep(120)
    assert.ok(disposed >= 1, 'cancelled isolated run must be disposed')
    ext.close()
  } finally {
    await harness.cleanup()
  }
})

// ---------------------------------------------------------------------------
// 19. Default session resolves to the most recently created root (not oldest).
// ---------------------------------------------------------------------------
test('default session picks the most recently created root session', async () => {
  const oldAgent = { id: 'sess-old', status: 'idle', session: { id: 'sess-old', seq: 900, header: { cwd: 'D:/old', createdAt: 1_700_000_000_000 } } }
  const newAgent = { id: 'sess-new', status: 'idle', session: { id: 'sess-new', seq: 10, header: { cwd: 'D:/new', createdAt: 1_760_000_000_000 } } }
  const sessionTitle = { get: (s) => (s?.id === 'sess-new' ? { title: '你好问候' } : { title: '旧会话' }) }
  const tools = makeMockTools([{ name: 'read', description: 'Read', parameters: { type: 'object', properties: {} } }])
  // roots deliberately oldest-first (reproduces the old roots[last] bug).
  const harness = createHarness({ allowTools: ['read'] }, tools, { agents: [oldAgent, newAgent], initiator: null, sessionTitle })
  const { host, port, token } = await harness.service.gateway.start()
  const url = 'ws://' + host + ':' + port
  try {
    const ext = await connectMockExtension(url, token, { clientId: 'client-default' })
    await ext.sendReq('tab.register', { tab: tabInfo(42) })
    const listed = await ext.sendReq('tools.list', { siteId: 'gemini', tabId: 42 })
    assert.equal(listed.sessionInfo.sessionId, 'sess-new', 'must pick the newest session, not the oldest')
    assert.equal(listed.runtimeContext.cwd, 'D:/new')
    ext.close()
  } finally {
    await harness.cleanup()
  }
})

// ---------------------------------------------------------------------------
// 20. /api/status exposes defaultSessionId and per-tab boundSessionId.
// ---------------------------------------------------------------------------
test('/api/status exposes defaultSessionId and per-tab boundSessionId', async () => {
  const a1 = { id: 'sess-1', status: 'idle', session: { id: 'sess-1', seq: 5, header: { cwd: 'D:/one', createdAt: 1000 } } }
  const a2 = { id: 'sess-2', status: 'idle', session: { id: 'sess-2', seq: 6, header: { cwd: 'D:/two', createdAt: 2000 } } }
  const tools = makeMockTools([{ name: 'read', description: 'Read', parameters: { type: 'object', properties: {} } }])
  const harness = createHarness({ allowTools: ['read'] }, tools, { agents: [a1, a2], initiator: null })
  const { host, port, token } = await harness.service.gateway.start()
  const url = 'ws://' + host + ':' + port
  try {
    const ext = await connectMockExtension(url, token, { clientId: 'client-status' })
    await ext.sendReq('tab.register', { tab: tabInfo(42) })
    await ext.sendReq('tools.list', { siteId: 'gemini', tabId: 42, targetSessionId: 'sess-2' })
    const res = await fetch('http://' + host + ':' + port + '/api/status')
    const status = await res.json()
    assert.equal(status.defaultSessionId, 'sess-2', 'default is the newest-created session')
    const tab = (status.tabs || []).find((t) => t.tabId === 42)
    assert.ok(tab)
    assert.equal(tab.boundSessionId, 'sess-2', 'tab records the last bound targetSessionId')
    assert.equal(tab.clientId, 'client-status', 'status exposes the owning clientId')
    assert.equal(tab.effectiveSessionId, 'sess-2', 'effective session is the real binding')
    assert.equal(tab.pageStatus, 'idle', 'page-reported status exposed separately')
    assert.equal(tab.leased, false, 'no gateway lease held')
    assert.equal(status.waiters.count, 0, 'waiter queue summarized at top level')
    assert.ok((status.sessions || []).some((s) => s.sessionId === 'sess-2' && s.cwd === 'D:/two'))
    const sess2 = (status.sessions || []).find((s) => s.sessionId === 'sess-2')
    assert.equal(sess2.seq, 6, 'sessions[] must include the durable session seq')
    ext.close()
  } finally {
    await harness.cleanup()
  }
})

// ---------------------------------------------------------------------------
// 21. Isolated delegate resolves the subagents service via ctx.get('subagents').
// ---------------------------------------------------------------------------
test('dsh_delegate isolated resolves subagents through ctx.get fallback', async () => {
  let started = null
  const subagentRunner = {
    list: () => ['spawn'],
    getProvider: () => ({ name: 'spawn', inheritsParentContext: false }),
    start: async (name, request) => {
      started = { name, request }
      return {
        id: 'child-get',
        result: Promise.resolve({ output: [{ type: 'text', text: 'VIA-GET-OK' }], stopReason: 'completed' }),
        dispose: async () => undefined,
      }
    },
  }
  const agent = { id: 'sess-A', status: 'idle', session: { id: 'sess-A', header: { cwd: 'D:/alpha' } } }
  const tools = makeMockTools([{ name: 'read', description: 'Read', parameters: { type: 'object', properties: {} } }])
  const harness = createHarness(
    { allowTools: ['dsh_delegate'] },
    tools,
    { agent, subagentRunner, omitSubagentsProperty: true },
  )
  const { host, port, token } = await harness.service.gateway.start()
  const url = 'ws://' + host + ':' + port
  try {
    const ext = await connectMockExtension(url, token, { clientId: 'client-iso-get' })
    await ext.sendReq('tab.register', { tab: tabInfo(42) })
    const res = await ext.sendReq('tools.call', {
      callId: 'd-get',
      name: 'dsh_delegate',
      args: { task: 'research', mode: 'isolated' },
      siteId: 'gemini',
      tabId: 42,
    })
    assert.equal(res.isError, false)
    assert.match(String(res.content), /VIA-GET-OK/)
    assert.ok(started && started.name === 'spawn')
    ext.close()
  } finally {
    await harness.cleanup()
  }
})

// ---------------------------------------------------------------------------
// 22. Status distinguishes default vs tab-bound session (single current badge).
// ---------------------------------------------------------------------------
test('status keeps defaultSessionId distinct from the tab-bound session', async () => {
  const def = { id: 'sess-default', status: 'idle', session: { id: 'sess-default', seq: 5, header: { cwd: 'D:/def', createdAt: 2000 } } }
  const bound = { id: 'sess-bound', status: 'idle', session: { id: 'sess-bound', seq: 6, header: { cwd: 'D:/bound', createdAt: 1000 } } }
  const tools = makeMockTools([{ name: 'read', description: 'Read', parameters: { type: 'object', properties: {} } }])
  const harness = createHarness({ allowTools: ['read'] }, tools, { agents: [def, bound], initiator: null })
  const { host, port, token } = await harness.service.gateway.start()
  const url = 'ws://' + host + ':' + port
  try {
    const ext = await connectMockExtension(url, token, { clientId: 'client-badge' })
    await ext.sendReq('tab.register', { tab: tabInfo(42) })
    await ext.sendReq('tools.list', { siteId: 'gemini', tabId: 42, targetSessionId: 'sess-bound' })
    const status = await (await fetch('http://' + host + ':' + port + '/api/status')).json()
    assert.equal(status.defaultSessionId, 'sess-default')
    const tab = (status.tabs || []).find((t) => t.tabId === 42)
    assert.equal(tab.boundSessionId, 'sess-bound')
    // Client rule: tabs>0 -> 当前绑定 only for tab-bound sessions (sess-bound only),
    // so exactly one badge is rendered even though default differs.
    const boundIds = new Set((status.tabs || []).map((t) => t.boundSessionId).filter(Boolean))
    const badgeSessions = (status.sessions || []).filter((s) => boundIds.has(s.sessionId)).map((s) => s.sessionId)
    assert.deepEqual(badgeSessions, ['sess-bound'])
    ext.close()
  } finally {
    await harness.cleanup()
  }
})

// ---------------------------------------------------------------------------
// 23. /api/launch with newTab + targetSessionId forces a new tab via tab.focus.
// ---------------------------------------------------------------------------
test('/api/launch newTab=true requests a new tab and forwards targetSessionId', async () => {
  const tools = makeMockTools([{ name: 'read', description: 'Read', parameters: { type: 'object', properties: {} } }])
  const harness = createHarness({ allowTools: ['read'] }, tools, {})
  const { host, port, token } = await harness.service.gateway.start()
  const url = 'ws://' + host + ':' + port
  const requests = []
  try {
    const ext = await connectMockExtension(url, token, {
      clientId: 'client-newtab',
      onRequest: (frame) => {
        requests.push(frame)
        return { ok: true, tabId: 987 }
      },
    })
    await ext.sendReq('tab.register', { tab: tabInfo(1) })
    const res = await fetch('http://' + host + ':' + port + '/api/launch', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ site: 'gemini', newTab: true, targetSessionId: 'sess-z' }),
    })
    const body = await res.json()
    assert.equal(body.status, 'opened', 'newTab=true really opens a new tab (not a plain reuse)')
    const focus = requests.find((r) => r.method === 'tab.focus')
    assert.ok(focus, 'tab.focus must be sent to the extension')
    assert.equal(focus.params.newTab, true)
    assert.equal(focus.params.siteId, 'gemini')
    assert.equal(focus.params.targetSessionId, 'sess-z')
    ext.close()
  } finally {
    await harness.cleanup()
  }
})

// ---------------------------------------------------------------------------
// 24. dsh_delegate_cancel really aborts the host Agent (agent.cancel) for
//     session mode and waits until it leaves 'running'.
// ---------------------------------------------------------------------------
test('dsh_delegate_cancel aborts the real session Agent via agent.cancel', async () => {
  const cancelCalls = []
  let idleResolve
  const idlePromise = new Promise((resolve) => { idleResolve = resolve })
  const agent = {
    id: 'sess-cancel',
    status: 'idle',
    session: { id: 'sess-cancel', header: { cwd: 'D:/c' } },
    followup() { agent.status = 'running' },
    whenIdle() { return idlePromise },
    cancel(cause, options) {
      cancelCalls.push({ cause, options })
      agent.status = 'idle'
      idleResolve()
    },
  }
  const tools = makeMockTools([{ name: 'read', description: 'Read', parameters: { type: 'object', properties: {} } }])
  const harness = createHarness({ allowTools: ['dsh_delegate'] }, tools, { agent })
  const { host, port, token } = await harness.service.gateway.start()
  const url = 'ws://' + host + ':' + port
  try {
    const ext = await connectMockExtension(url, token, { clientId: 'client-cancel' })
    await ext.sendReq('tab.register', { tab: tabInfo(42) })
    const start = await ext.sendReq('tools.call', { callId: 's1', name: 'dsh_delegate', args: { task: 'long session', async: true }, siteId: 'gemini', tabId: 42 })
    const jobId = JSON.parse(start.content).jobId
    await sleep(50)
    assert.equal(agent.status, 'running')
    const cancelled = await ext.sendReq('tools.call', { callId: 'c1', name: 'dsh_delegate_cancel', args: { job_id: jobId }, siteId: 'gemini', tabId: 42 })
    assert.equal(cancelled.isError, false, String(cancelled.content))
    assert.equal(JSON.parse(cancelled.content).status, 'cancelled')
    assert.equal(cancelCalls.length, 1)
    assert.equal(cancelCalls[0].cause.kind, 'user')
    assert.equal(cancelCalls[0].options.keepInbox, false, 'cancel clears queued inbox by default (no ghost resume)')
    assert.equal(agent.status, 'idle')
    ext.close()
  } finally {
    await harness.cleanup()
  }
})

// ---------------------------------------------------------------------------
// 25. No host abort API => cancel must NOT fake success.
// ---------------------------------------------------------------------------
test('dsh_delegate_cancel reports CANCEL_FAILED when the Agent has no abort API', async () => {
  const agent = {
    id: 'sess-nocancel',
    status: 'idle',
    session: { id: 'sess-nocancel', header: { cwd: 'D:/c' } },
    followup() { agent.status = 'running' },
    whenIdle() { return new Promise(() => {}) },
  }
  const tools = makeMockTools([{ name: 'read', description: 'Read', parameters: { type: 'object', properties: {} } }])
  const harness = createHarness({ allowTools: ['dsh_delegate'] }, tools, { agent })
  const { host, port, token } = await harness.service.gateway.start()
  const url = 'ws://' + host + ':' + port
  try {
    const ext = await connectMockExtension(url, token, { clientId: 'client-nocancel' })
    await ext.sendReq('tab.register', { tab: tabInfo(42) })
    const start = await ext.sendReq('tools.call', { callId: 's1', name: 'dsh_delegate', args: { task: 'x', async: true }, siteId: 'gemini', tabId: 42 })
    const jobId = JSON.parse(start.content).jobId
    await sleep(30)
    const res = await ext.sendReq('tools.call', { callId: 'c1', name: 'dsh_delegate_cancel', args: { job_id: jobId }, siteId: 'gemini', tabId: 42 })
    assert.equal(res.isError, true)
    assert.match(String(res.content), /CANCEL_FAILED|NO_ABORT_API/)
    ext.close()
  } finally {
    await harness.cleanup()
  }
})

// ---------------------------------------------------------------------------
// 26. Session mode on a running agent returns SESSION_BUSY immediately.
// ---------------------------------------------------------------------------
test('dsh_delegate session mode returns SESSION_BUSY when the agent is running', async () => {
  const agent = {
    id: 'sess-busy',
    status: 'running',
    session: { id: 'sess-busy', header: { cwd: 'D:/busy' } },
    followup() {},
    whenIdle() { return Promise.resolve() },
  }
  const tools = makeMockTools([{ name: 'read', description: 'Read', parameters: { type: 'object', properties: {} } }])
  const harness = createHarness({ allowTools: ['dsh_delegate'] }, tools, { agent })
  const { host, port, token } = await harness.service.gateway.start()
  const url = 'ws://' + host + ':' + port
  try {
    const ext = await connectMockExtension(url, token, { clientId: 'client-busy' })
    await ext.sendReq('tab.register', { tab: tabInfo(42) })
    const res = await ext.sendReq('tools.call', { callId: 's1', name: 'dsh_delegate', args: { task: 'do', mode: 'session' }, siteId: 'gemini', tabId: 42 })
    assert.equal(res.isError, true)
    assert.match(String(res.content), /^SESSION_BUSY:/)
    ext.close()
  } finally {
    await harness.cleanup()
  }
})

// ---------------------------------------------------------------------------
// 27. isolated mode via installed startActivation API (delivery:'caller', dispose).
// ---------------------------------------------------------------------------
test('dsh_delegate isolated uses startActivation with delivery caller and disposes', async () => {
  let spec = null
  let disposed = 0
  const subagentRunner = {
    getProvider: (name) => (name === 'spawn' ? { name: 'spawn', inheritsParentContext: false } : undefined),
    startActivation: async (s) => {
      spec = s
      return {
        childId: 'child-act',
        name: 'child-act',
        result: Promise.resolve({ output: [{ type: 'text', text: 'ACT-OK' }], stopReason: 'completed' }),
        dispose: async () => { disposed += 1 },
      }
    },
  }
  const agent = { id: 'sess-act', status: 'idle', session: { id: 'sess-act', header: { cwd: 'D:/a' } } }
  const tools = makeMockTools([{ name: 'read', description: 'Read', parameters: { type: 'object', properties: {} } }])
  const harness = createHarness({ allowTools: ['dsh_delegate'] }, tools, { agent, subagentRunner })
  const { host, port, token } = await harness.service.gateway.start()
  const url = 'ws://' + host + ':' + port
  try {
    const ext = await connectMockExtension(url, token, { clientId: 'client-act' })
    await ext.sendReq('tab.register', { tab: tabInfo(42) })
    const res = await ext.sendReq('tools.call', { callId: 'd1', name: 'dsh_delegate', args: { task: 'research', mode: 'isolated' }, siteId: 'gemini', tabId: 42 })
    assert.equal(res.isError, false, String(res.content))
    assert.match(String(res.content), /ACT-OK/)
    assert.ok(spec)
    assert.equal(spec.provider, 'spawn')
    assert.equal(spec.delivery, 'caller')
    assert.equal(spec.label, 'web-ai isolated')
    assert.equal(disposed, 1)
    ext.close()
  } finally {
    await harness.cleanup()
  }
})

// ---------------------------------------------------------------------------
// 28. isolated startActivation async job cancels and disposes.
// ---------------------------------------------------------------------------
test('dsh_delegate isolated startActivation async cancel disposes the activation', async () => {
  let disposed = 0
  const subagentRunner = {
    getProvider: (name) => (name === 'spawn' ? { name: 'spawn', inheritsParentContext: false } : undefined),
    startActivation: async (s) => ({
      childId: 'child-act2',
      name: 'child-act2',
      result: new Promise((resolve) => {
        const timer = setTimeout(() => resolve({ output: [{ type: 'text', text: 'LATE' }], stopReason: 'completed' }), 5000)
        s.signal.addEventListener('abort', () => { clearTimeout(timer); resolve({ output: [], stopReason: 'aborted' }) }, { once: true })
      }),
      dispose: async () => { disposed += 1 },
    }),
  }
  const agent = { id: 'sess-act2', status: 'idle', session: { id: 'sess-act2', header: { cwd: 'D:/a2' } } }
  const tools = makeMockTools([{ name: 'read', description: 'Read', parameters: { type: 'object', properties: {} } }])
  const harness = createHarness({ allowTools: ['dsh_delegate'] }, tools, { agent, subagentRunner })
  const { host, port, token } = await harness.service.gateway.start()
  const url = 'ws://' + host + ':' + port
  try {
    const ext = await connectMockExtension(url, token, { clientId: 'client-act2' })
    await ext.sendReq('tab.register', { tab: tabInfo(42) })
    const start = await ext.sendReq('tools.call', { callId: 'a1', name: 'dsh_delegate', args: { task: 'long isolated', mode: 'isolated', async: true }, siteId: 'gemini', tabId: 42 })
    const jobId = JSON.parse(start.content).jobId
    const cancelled = await ext.sendReq('tools.call', { callId: 'c1', name: 'dsh_delegate_cancel', args: { job_id: jobId }, siteId: 'gemini', tabId: 42 })
    assert.equal(JSON.parse(cancelled.content).status, 'cancelled')
    await sleep(150)
    assert.ok(disposed >= 1, 'activation must be disposed on cancel')
    ext.close()
  } finally {
    await harness.cleanup()
  }
})

// ---------------------------------------------------------------------------
// 25. WS disconnect and bridge dispose really abort in-flight sync delegates
//     (cancelDelegate), with keepInbox=false clearing queued messages.
// ---------------------------------------------------------------------------
function makeBlockingDelegateAgent(counter) {
  let idleResolve
  const idlePromise = new Promise((r) => { idleResolve = r })
  const agent = {
    id: 'sess-blocking',
    status: 'idle',
    session: { id: 'sess-blocking', seq: 1, header: { cwd: 'D:/blk' } },
    followup() { agent.status = 'running' },
    whenIdle: () => idlePromise,
    cancel(cause, opts) {
      counter.push([cause, opts])
      agent.status = 'idle'
      idleResolve()
    },
  }
  return agent
}

test('WS disconnect triggers cancelDelegate for in-flight sync delegate (keepInbox=false)', async () => {
  const cancelCalls = []
  const agent = makeBlockingDelegateAgent(cancelCalls)
  const tools = makeMockTools([{ name: 'read', description: 'Read', parameters: { type: 'object', properties: {} } }])
  const harness = createHarness({ allowTools: ['dsh_delegate'] }, tools, { agent })
  const { host, port, token } = await harness.service.gateway.start()
  const url = 'ws://' + host + ':' + port
  try {
    const ext = await connectMockExtension(url, token, { clientId: 'client-disc' })
    await ext.sendReq('tab.register', { tab: tabInfo(42) })
    const pending = ext.sendReq('tools.call', { callId: 'sync1', name: 'dsh_delegate', args: { task: 'long sync' }, siteId: 'gemini', tabId: 42 })
    pending.catch(() => undefined)
    await sleep(120)
    assert.equal(agent.status, 'running', 'delegate turn in flight')
    ext.close()
    await sleep(200)
    assert.ok(cancelCalls.length >= 1, 'host agent cancel invoked on disconnect')
    assert.deepEqual(cancelCalls[0][1], { keepInbox: false }, 'queued inbox cleared on abort')
  } finally {
    await harness.cleanup()
  }
})

test('bridge dispose triggers cancelDelegate for in-flight sync delegate', async () => {
  const cancelCalls = []
  const agent = makeBlockingDelegateAgent(cancelCalls)
  const tools = makeMockTools([{ name: 'read', description: 'Read', parameters: { type: 'object', properties: {} } }])
  const harness = createHarness({ allowTools: ['dsh_delegate'] }, tools, { agent })
  const { host, port, token } = await harness.service.gateway.start()
  const url = 'ws://' + host + ':' + port
  try {
    const ext = await connectMockExtension(url, token, { clientId: 'client-dispose' })
    await ext.sendReq('tab.register', { tab: tabInfo(42) })
    const pending = ext.sendReq('tools.call', { callId: 'sync2', name: 'dsh_delegate', args: { task: 'long sync' }, siteId: 'gemini', tabId: 42 })
    pending.catch(() => undefined)
    await sleep(120)
    assert.equal(agent.status, 'running', 'delegate turn in flight')
    await harness.cleanup()
    await sleep(100)
    assert.ok(cancelCalls.length >= 1, 'host agent cancel invoked on dispose')
    assert.deepEqual(cancelCalls[0][1], { keepInbox: false })
  } finally {
    await harness.cleanup()
  }
})

test('tools.abort on a sync isolated delegate cancels the live child and disposes its run', async () => {
  const cancelCalls = []
  let disposed = false
  const parent = {
    id: 'agent-1',
    status: 'idle',
    session: { id: 'agent-1', header: { cwd: 'D:/proj' } },
  }
  const child = {
    id: 'child-1',
    status: 'running',
    session: { id: 'child-1', seq: 0, header: { cwd: 'D:/proj', origin: 'subagent' } },
    cancel(cause, opts) {
      cancelCalls.push([cause, opts])
      child.status = 'idle'
    },
  }
  const tools = makeMockTools([{ name: 'read', description: 'Read', parameters: { type: 'object', properties: {} } }])
  const harness = createHarness({ allowTools: ['dsh_delegate'] }, tools, {
    agent: parent,
    agents: [parent, child],
    subagentRunner: {
      getProvider: (name) => ({ name, inheritsParentContext: false }),
      startActivation: async () => ({
        childId: 'child-1',
        name: 'child-1',
        result: new Promise(() => {}),
        dispose: async () => { disposed = true },
      }),
    },
  })
  const { host, port, token } = await harness.service.gateway.start()
  try {
    const ext = await connectMockExtension('ws://' + host + ':' + port, token, { clientId: 'client-sync-iso' })
    await ext.sendReq('tab.register', { tab: tabInfo(42) })
    const pending = ext.sendReq('tools.call', { callId: 'sync-iso-1', name: 'dsh_delegate', args: { task: 'long isolated task', mode: 'isolated' }, siteId: 'gemini', tabId: 42 })
    pending.catch(() => undefined)
    await sleep(200)
    const abortRes = await ext.sendReq('tools.abort', { callId: 'sync-iso-1', siteId: 'gemini', tabId: 42 })
    assert.equal(abortRes.aborted, true)
    const settled = await pending
    assert.equal(settled.isError, true, 'aborted sync isolated call settles as error: ' + settled.content)
    assert.ok(cancelCalls.length >= 1, 'real child cancel invoked via tools.abort')
    assert.deepEqual(cancelCalls[0], [{ kind: 'abort' }, { keepInbox: false }])
    assert.equal(disposed, true, 'child run disposed after sync abort')
    ext.close()
  } finally {
    await harness.cleanup()
  }
})

// ---------------------------------------------------------------------------
// PTC mode: dsh_ptc transport, ptcCallableTools, live session status
// ---------------------------------------------------------------------------

function fakePtcRuntime() {
  return {
    timeout: { defaultMs: 60000, maxMs: 300000 },
    resolve: (req) => ({ ...req, cwd: req.cwd ?? 'D:/proj', timeoutMs: req.timeoutMs ?? 60000 }),
    run: async () => ({ logs: ['ran'], value: 'ptc-ok' }),
  }
}

async function registerAndList(ext, tabId) {
  await ext.sendReq('tab.register', { tab: tabInfo(tabId) })
  return ext.sendReq('tools.list', { siteId: 'gemini', tabId })
}

test('PTC mode: tools.list exposes only dsh_ptc + builtins and returns ptcCallableTools', async () => {
  const harness = createHarness(
    { allowTools: ['read', 'grep', 'dsh_ptc'] },
    undefined,
    { agentPresets: { composedPreset: () => 'ptc' }, ptcRuntime: fakePtcRuntime() },
  )
  const { host, port, token } = await harness.service.gateway.start()
  try {
    const ext = await connectMockExtension('ws://' + host + ':' + port, token, { clientId: 'client-ptc' })
    const listed = await registerAndList(ext, 51)
    const names = listed.tools.map((t) => t.name)
    assert.ok(names.includes('dsh_ptc'), 'dsh_ptc must be exposed top-level in PTC mode')
    assert.ok(!names.includes('read'), 'native tools must not be exposed top-level in PTC mode')
    assert.ok(!names.includes('run_code'))
    assert.deepEqual((listed.ptcCallableTools ?? []).map((t) => t.name).sort(), ['grep', 'read'])
    assert.equal(listed.runtimeContext.agentPreset, 'ptc')
    assert.equal(listed.runtimeContext.sessionStatus, 'idle')
    const ran = await ext.sendReq('tools.call', { callId: 'ptc-1', name: 'dsh_ptc', args: { code: 'return 1' }, siteId: 'gemini', tabId: 51 })
    assert.equal(ran.isError, false)
    assert.ok(ran.content.includes('ptc-ok'))
    const evil = await ext.sendReq('tools.call', { callId: 'ptc-2', name: 'run_code', args: { code: 'return 1' }, siteId: 'gemini', tabId: 51 })
    assert.equal(evil.isError, true, 'run_code stays hard-rejected in PTC mode')
    assert.ok(evil.content.includes('cannot be called directly'))
    ext.close()
  } finally {
    await harness.cleanup()
  }
})

test('native mode: no dsh_ptc / ptcCallableTools; runtimeContext carries live sessionStatus', async () => {
  const harness = createHarness({ allowTools: ['read', 'dsh_ptc'] })
  const { host, port, token } = await harness.service.gateway.start()
  try {
    const ext = await connectMockExtension('ws://' + host + ':' + port, token, { clientId: 'client-native' })
    const listed = await registerAndList(ext, 52)
    const names = listed.tools.map((t) => t.name)
    assert.ok(names.includes('read'))
    assert.ok(!names.includes('dsh_ptc'), 'dsh_ptc must stay hidden without a PTC runtime/preset')
    assert.equal(listed.ptcCallableTools, undefined)
    assert.equal(listed.runtimeContext.sessionStatus, 'idle')
    assert.equal(listed.runtimeContext.agentPreset, undefined)
    ext.close()
  } finally {
    await harness.cleanup()
  }
})

test('dsh_delegate_status without job_id inspects the bound session live status', async () => {
  const harness = createHarness({ allowTools: ['read', 'dsh_delegate', 'dsh_delegate_status'] })
  const { host, port, token } = await harness.service.gateway.start()
  try {
    const ext = await connectMockExtension('ws://' + host + ':' + port, token, { clientId: 'client-live' })
    await ext.sendReq('tab.register', { tab: tabInfo(53) })
    const res = await ext.sendReq('tools.call', { callId: 'live-1', name: 'dsh_delegate_status', args: {}, siteId: 'gemini', tabId: 53 })
    assert.equal(res.isError, false)
    const snap = JSON.parse(res.content)
    assert.equal(snap.status, 'idle')
    assert.equal(snap.sessionId, 'agent-1')
    assert.equal(snap.openTurn, false)
    const unknown = await ext.sendReq('tools.call', { callId: 'live-2', name: 'dsh_delegate_status', args: { job_id: 'job-nope' }, siteId: 'gemini', tabId: 53 })
    assert.equal(unknown.isError, true, 'an explicit unknown job_id still errors')
    ext.close()
  } finally {
    await harness.cleanup()
  }
})

test('dsh_delegate_status without job_id waits for the bound session to go idle', async () => {
  const busyAgent = {
    id: 'agent-1',
    status: 'running',
    session: { id: 'agent-1', header: { cwd: 'D:/proj' } },
    whenIdle: () => new Promise((r) => setTimeout(() => { busyAgent.status = 'idle'; r() }, 60)),
  }
  const harness = createHarness(
    { allowTools: ['read', 'dsh_delegate', 'dsh_delegate_status'] },
    undefined,
    { agent: busyAgent },
  )
  const { host, port, token } = await harness.service.gateway.start()
  try {
    const ext = await connectMockExtension('ws://' + host + ':' + port, token, { clientId: 'client-wait' })
    await ext.sendReq('tab.register', { tab: tabInfo(54) })
    const startedAt = Date.now()
    const res = await ext.sendReq('tools.call', { callId: 'wait-1', name: 'dsh_delegate_status', args: { wait_ms: 5000 }, siteId: 'gemini', tabId: 54 })
    assert.equal(res.isError, false)
    const snap = JSON.parse(res.content)
    assert.equal(snap.status, 'idle', 'wait_ms must block until the session goes idle')
    assert.ok(Date.now() - startedAt >= 40, 'the call actually waited for the running turn')
    ext.close()
  } finally {
    await harness.cleanup()
  }
})

test('dsh_ptc rejects empty code and honors abort signal', async () => {
  let runCount = 0
  const runtime = {
    timeout: { defaultMs: 60000, maxMs: 300000 },
    resolve: (req) => ({ ...req, cwd: req.cwd ?? 'D:/proj', timeoutMs: req.timeoutMs ?? 60000 }),
    run: async (spec) => {
      runCount += 1
      await new Promise((r) => setTimeout(r, 10))
      if (spec.signal?.aborted) return { logs: [], error: { kind: 'abort', message: 'aborted by caller' } }
      return { logs: [], value: 'ptc-ok' }
    },
  }
  const harness = createHarness(
    { allowTools: ['read', 'dsh_ptc'] },
    undefined,
    { agentPresets: { composedPreset: () => 'ptc' }, ptcRuntime: runtime },
  )
  const { host, port, token } = await harness.service.gateway.start()
  try {
    const ext = await connectMockExtension('ws://' + host + ':' + port, token, { clientId: 'client-ptc-edge' })
    await ext.sendReq('tab.register', { tab: tabInfo(55) })
    const empty = await ext.sendReq('tools.call', { callId: 'ptc-empty', name: 'dsh_ptc', args: { code: '   ' }, siteId: 'gemini', tabId: 55 })
    assert.equal(empty.isError, true)
    assert.ok(empty.content.includes('non-empty string "code"'), 'empty code rejected before any runtime call: ' + empty.content)
    assert.equal(runCount, 0, 'runtime must not run for empty code')
    const missing = await ext.sendReq('tools.call', { callId: 'ptc-missing', name: 'dsh_ptc', args: {}, siteId: 'gemini', tabId: 55 })
    assert.equal(missing.isError, true)
    assert.equal(runCount, 0)
    const running = ext.sendReq('tools.call', { callId: 'ptc-abort', name: 'dsh_ptc', args: { code: 'return 1' }, siteId: 'gemini', tabId: 55 })
    await sleep(2)
    // Abort via tools.abort while the program is in flight.
    const abortRes = await ext.sendReq('tools.abort', { callId: 'ptc-abort', siteId: 'gemini', tabId: 55 })
    assert.equal(abortRes.aborted, true)
    const ran = await running
    assert.ok(runCount >= 1, 'runtime started before abort')
    assert.ok(ran.isError === true || ran.content.includes('abort') || ran.content.includes('ptc-ok'), 'aborted call settles as error or aborted program result, never hangs: ' + ran.content)
    ext.close()
  } finally {
    await harness.cleanup()
  }
})
