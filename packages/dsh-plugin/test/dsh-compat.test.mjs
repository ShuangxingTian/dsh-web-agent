import assert from 'node:assert/strict'
import test from 'node:test'
import {
  cancelAgent,
  detectPresentationMode,
  executeTools,
  inspectHostCapabilities,
  listSkills,
  listToolDefinitions,
  registerTool,
  resolveActiveAgent,
  resolveApprovalPolicy,
  resolveSandboxMode,
  resolveService,
  startIsolatedRun,
  subagentsFacadeFromService,
  getSubagents,
  assembleToolNames,
} from '../dist/compat/index.js'

test('resolveService prefers direct property then ctx.get fallback', () => {
  assert.equal(resolveService({ tools: { tag: 'direct' } }, 'tools').tag, 'direct')
  assert.equal(resolveService({ get: (n) => (n === 'skills' ? { tag: 'via-get' } : undefined) }, 'skills').tag, 'via-get')
  assert.equal(resolveService({}, 'missing'), undefined)
  assert.equal(resolveService(null, 'x'), undefined)
})

test('resolveActiveAgent prefers target, then running/newest root', () => {
  const old = { id: 'old', status: 'idle', session: { id: 'old', header: { cwd: 'D:/old', createdAt: 1 } } }
  const newest = { id: 'new', status: 'idle', session: { id: 'new', header: { cwd: 'D:/new', createdAt: 9 } } }
  const running = { id: 'run', status: 'running', session: { id: 'run', header: { cwd: 'D:/run', createdAt: 2 } } }
  const ctx = { agents: { list: () => [old, newest, running], roots: () => [old, newest, running], get: (id) => [old, newest, running].find((a) => a.id === id) } }
  assert.equal(resolveActiveAgent(ctx).id, 'run')
  assert.equal(resolveActiveAgent(ctx, 'old').id, 'old')
})

test('subagents facade: startActivation + getProvider (0.2.2-rc.5 shape)', async () => {
  let spec = null
  let disposed = 0
  const service = {
    getProvider: (name) => (name === 'spawn' ? { name: 'spawn', inheritsParentContext: false } : undefined),
    startActivation: async (s) => {
      spec = s
      return {
        childId: 'child-1',
        name: 'child-1',
        result: Promise.resolve({ output: [{ type: 'text', text: 'OK' }], stopReason: 'completed' }),
        dispose: async () => { disposed += 1 },
      }
    },
  }
  const facade = subagentsFacadeFromService(service)
  assert.equal(facade.resolveProvider(), 'spawn')
  const started = await startIsolatedRun(facade, {
    agent: { id: 'a', status: 'idle' },
    promptText: 'do it',
    signal: new AbortController().signal,
  })
  assert.equal(started.ok, true)
  assert.equal(spec.provider, 'spawn')
  assert.equal(spec.delivery, 'caller')
  assert.equal(spec.label, 'web-ai isolated')
  const res = await started.run.result
  assert.equal(res.stopReason, 'completed')
  await started.run.dispose()
  assert.equal(disposed, 1)
})

test('subagents facade: start + list (newer shape)', async () => {
  let captured = null
  const service = {
    list: () => ['web-ai', 'spawn'],
    start: async (name, request) => {
      captured = { name, request }
      return { id: 'run-1', result: Promise.resolve({ output: [{ type: 'text', text: 'NEW' }], stopReason: 'completed' }), dispose: async () => {} }
    },
  }
  const facade = subagentsFacadeFromService(service)
  assert.equal(facade.resolveProvider(), 'spawn')
  const started = await startIsolatedRun(facade, { agent: { id: 'a' }, promptText: 'x', signal: new AbortController().signal })
  assert.equal(started.ok, true)
  assert.equal(captured.name, 'spawn')
  assert.equal((await started.run.result).output[0].text, 'NEW')
})

test('subagents facade: missing service / only web-ai provider degrade', async () => {
  const none = await startIsolatedRun(subagentsFacadeFromService(undefined), { agent: { id: 'a' }, promptText: 'x', signal: new AbortController().signal })
  assert.equal(none.ok, false)
  assert.match(none.text, /ISOLATED_UNAVAILABLE/)
  const onlyWebAi = { list: () => ['web-ai'] }
  const second = await startIsolatedRun(subagentsFacadeFromService(onlyWebAi), { agent: { id: 'a' }, promptText: 'x', signal: new AbortController().signal })
  assert.equal(second.ok, false)
  assert.match(second.text, /ISOLATED_UNAVAILABLE/)
})

test('cancelAgent: agent.cancel path, abort fallback, NO_ABORT_API, ABORT_TIMEOUT', async () => {
  let cancelled = 0
  const cancelAgentObj = {
    id: 'c1', status: 'running',
    cancel: () => { cancelled += 1; cancelAgentObj.status = 'idle' },
    whenIdle: () => Promise.resolve(),
  }
  assert.deepEqual(await cancelAgent(cancelAgentObj, 200), { ok: true })
  assert.equal(cancelled, 1)

  const abortAgent = {
    id: 'c2', status: 'running',
    abort: () => { abortAgent.status = 'idle' },
    whenIdle: () => Promise.resolve(),
  }
  assert.equal((await cancelAgent(abortAgent, 200)).ok, true)

  const noApi = { id: 'c3', status: 'running' }
  const noApiRes = await cancelAgent(noApi, 100)
  assert.equal(noApiRes.ok, false)
  assert.equal(noApiRes.code, 'NO_ABORT_API')

  const stuck = {
    id: 'c4', status: 'running',
    cancel: () => {},
    whenIdle: () => new Promise(() => {}),
  }
  const timeoutRes = await cancelAgent(stuck, 40)
  assert.equal(timeoutRes.ok, false)
  assert.equal(timeoutRes.code, 'ABORT_TIMEOUT')
})

test('tools helpers: definitions fallback chain, execute missing, register missing', async () => {
  const defs = [{ name: 'read', description: 'r', parameters: {} }]
  assert.deepEqual(listToolDefinitions({ schemas: () => defs }, undefined), defs)
  assert.throws(() => listToolDefinitions({}, undefined), /Unsupported ctx.tools listing API/)
  await assert.rejects(() => executeTools({}, { calls: [], signal: new AbortController().signal }), /Unsupported ctx.tools.execute/)
  assert.equal(typeof registerTool({}, { name: 'x' }), 'function')
})

test('auxiliary services degrade safely when missing', async () => {
  assert.deepEqual(await listSkills(undefined), [])
  assert.equal(await assembleToolNames(undefined, undefined), undefined)
  assert.equal(resolveSandboxMode(undefined, {}), undefined)
  assert.equal(resolveApprovalPolicy(undefined, {}), 'ask')
  const tools = { definitions: () => [] }
  assert.equal(await detectPresentationMode(undefined, tools, undefined), 'native')
})

test('inspectHostCapabilities reports service/method presence', () => {
  const ctx = {
    tools: { definitions: () => [], execute: async () => ({ results: [] }) },
    agents: { roots: () => [], list: () => [], get: () => undefined },
    subagents: { startActivation: async () => ({}), getProvider: () => undefined },
    get: (n) => (n === 'skills' ? { list: async () => [], get: async () => undefined } : undefined),
  }
  const caps = inspectHostCapabilities(ctx)
  assert.equal(caps.services.tools, true)
  assert.equal(caps.services.skills, true)
  assert.equal(caps.subagents.startActivation, true)
  assert.equal(caps.subagents.start, false)
  assert.equal(caps.tools.execute, true)
  assert.equal(caps.agents.roots, true)
})
