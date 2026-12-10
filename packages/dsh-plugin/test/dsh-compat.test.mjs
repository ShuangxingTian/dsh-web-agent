import assert from 'node:assert/strict'
import test from 'node:test'
import {
  assistantStreamText,
  cancelAgent,
  canFollowup,
  canSteer,
  delegationDepthOf,
  detectPresentationMode,
  executeTools,
  extractVisibleAssistantText,
  followupAgent,
  getAgentInboxCounts,
  getSkillDefinition,
  inspectHostCapabilities,
  isModelInvocableSkill,
  isRootAgent,
  listSkills,
  listToolDefinitions,
  registerTool,
  resolveActiveAgent,
  resolveApprovalPolicy,
  resolveSandboxMode,
  resolveService,
  startIsolatedRun,
  steerAgent,
  tryCancelAgentSync,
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

test('extractVisibleAssistantText (#1): text wins, reasoning never leaks', () => {
  assert.equal(
    extractVisibleAssistantText([
      { type: 'reasoning', text: 'secret thinking' },
      { type: 'text', text: 'visible answer' },
    ]),
    'visible answer',
  )
  assert.equal(extractVisibleAssistantText([{ type: 'reasoning', text: 'only thinking' }]), '')
  assert.equal(extractVisibleAssistantText([{ type: 'thinking', text: 'legacy thinking' }]), '')
  // Internal tool blocks never surface as text (defect 7): cancelled runs
  // whose output is only tool-call/tool-result blocks yield ''.
  assert.equal(
    extractVisibleAssistantText([
      { type: 'reasoning', text: 'hidden' },
      { type: 'tool-call', name: 'x' },
    ]),
    '',
  )
  assert.equal(extractVisibleAssistantText([{ type: 'tool_use', text: 'call json' }]), '')
  assert.equal(extractVisibleAssistantText([{ type: 'tool_result', text: 'result json' }]), '')
  assert.equal(extractVisibleAssistantText([{ type: 'tool-result', text: 'result json' }]), '')
  // Other visible text-bearing blocks still surface via the fallback.
  assert.equal(extractVisibleAssistantText([{ type: 'custom-text', text: 'shown' }]), 'shown')
  assert.equal(extractVisibleAssistantText([]), '')
})

test('assistantStreamText (#17): rc.5 records plus legacy flat chunks', () => {
  const event = (stream) => ({ type: 'assistant/attempt', data: { stream } })
  assert.equal(
    assistantStreamText(event([
      { type: 'text-chunks', texts: ['hel', 'lo'] },
      { type: 'reasoning-chunks', texts: ['hidden'] },
      { type: 'chunk', chunk: { type: 'text-delta', text: ' world' } },
      { type: 'chunk', chunk: { type: 'reasoning-delta', text: 'secret' } },
      { type: 'tool-call-chunks', args: ['{}'] },
    ])),
    'hello world',
  )
  // Legacy flat chunks still tolerated; legacy reasoning excluded.
  assert.equal(
    assistantStreamText(event([
      { type: 'text', text: 'old ' },
      { type: 'reasoning', text: 'hidden' },
      { type: 'text', delta: 'shape' },
    ])),
    'old shape',
  )
  assert.equal(assistantStreamText({ type: 'assistant/attempt' }), '')
})

test('isRootAgent (#2): rc.5 header fields first, legacy probes as fallback', () => {
  const root = { id: 'r', session: { header: { cwd: 'D:/p' } } }
  const childByOrigin = { id: 'c1', session: { header: { origin: 'subagent' } } }
  const childByDepth = { id: 'c2', session: { header: { delegationDepth: 2 } } }
  const legacyChild = { id: 'c3', parentId: 'r', session: { header: { cwd: 'D:/p' } } }
  assert.equal(isRootAgent(root), true)
  assert.equal(isRootAgent(childByOrigin), false)
  assert.equal(isRootAgent(childByDepth), false)
  assert.equal(isRootAgent(legacyChild), false)
})

test('delegationDepthOf (#2/#3): max of header and runtime depths, invalid counts as 0', () => {
  assert.equal(delegationDepthOf({ id: 'a' }), 0)
  assert.equal(delegationDepthOf({ id: 'a', session: { header: { delegationDepth: 2 } } }), 2)
  assert.equal(delegationDepthOf({ id: 'a', options: { subagentDepth: 3 }, session: { header: { delegationDepth: 1 } } }), 3)
  assert.equal(delegationDepthOf({ id: 'a', session: { header: { delegationDepth: -1 } } }), 0)
})

test('skill model-invocation gate (#4): list and get both fail closed on disable-model-invocation', async () => {
  const skills = [
    { name: 'open', description: 'd', invocation: { modelInvocable: true, userInvocable: true } },
    { name: 'user-only', description: 'd', invocation: { modelInvocable: false, userInvocable: true } },
    { name: 'legacy', description: 'd' },
  ]
  const service = {
    list: async () => skills,
    get: async (name) => {
      const found = skills.find((s) => s.name === name)
      return found ? { ...found, content: 'body:' + name } : undefined
    },
  }
  assert.deepEqual((await listSkills(service)).map((s) => s.name), ['open', 'legacy'])
  assert.equal((await getSkillDefinition(service, 'open'))?.content, 'body:open')
  assert.equal(await getSkillDefinition(service, 'user-only'), undefined)
  assert.equal(isModelInvocableSkill({ name: 'x', description: 'd', invocation: { modelInvocable: false } }), false)
})

test('startIsolatedRun (#3): passes maxDepth = parentDepth + 1 on both APIs', async () => {
  let spec = null
  const activationService = {
    getProvider: (name) => (name === 'spawn' ? { name: 'spawn', inheritsParentContext: false } : undefined),
    startActivation: async (s) => {
      spec = s
      return { childId: 'c', name: 'c', result: Promise.resolve({ output: [], stopReason: 'completed' }), dispose: async () => {} }
    },
  }
  const agent = { id: 'a', session: { header: { delegationDepth: 1 } } }
  const started = await startIsolatedRun(subagentsFacadeFromService(activationService), {
    agent,
    promptText: 'p',
    signal: new AbortController().signal,
  })
  assert.equal(started.ok, true)
  assert.equal(spec.maxDepth, 2)

  let legacyReq = null
  const legacyService = {
    getProvider: (name) => (name === 'spawn' ? { name: 'spawn', inheritsParentContext: false } : undefined),
    start: async (name, req) => {
      legacyReq = req
      return { id: 'c2', result: Promise.resolve({ output: [], stopReason: 'completed' }), dispose: async () => {} }
    },
  }
  const started2 = await startIsolatedRun(subagentsFacadeFromService(legacyService), {
    agent: { id: 'a' },
    promptText: 'p',
    signal: new AbortController().signal,
  })
  assert.equal(started2.ok, true)
  assert.equal(legacyReq.maxDepth, 1)
})

const steerMsg = { id: 'm1', role: 'user', content: [{ type: 'text', text: 'hi' }], source: { kind: 'web-ai' } }

test('canSteer/steerAgent: native steer preferred, send(next-step) fallback, else false', () => {
  const calls = []
  const both = {
    steer: (m) => calls.push(['steer', m]),
    send: (m, t, w) => calls.push(['send', m, t, w]),
  }
  assert.equal(canSteer(both), true)
  assert.equal(steerAgent(both, steerMsg), true)
  assert.deepEqual(calls, [['steer', steerMsg]])

  const sendCalls = []
  const sendOnly = { send: (m, t, w) => sendCalls.push([m, t, w]) }
  assert.equal(canSteer(sendOnly), true)
  assert.equal(steerAgent(sendOnly, steerMsg), true)
  assert.deepEqual(sendCalls, [[steerMsg, 'next-step', true]])

  assert.equal(canSteer({}), false)
  assert.equal(steerAgent({}, steerMsg), false)
  assert.equal(steerAgent({ steer: () => { throw new Error('host boom') } }, steerMsg), false)
})

test('followupAgent falls back to send(next-turn); canFollowup covers send-only agents', () => {
  const sendCalls = []
  const sendOnly = { send: (m, t, w) => sendCalls.push([m, t, w]) }
  assert.equal(canFollowup(sendOnly), true)
  assert.equal(followupAgent(sendOnly, steerMsg), true)
  assert.deepEqual(sendCalls, [[steerMsg, 'next-turn', true]])
  assert.equal(canFollowup({}), false)
  assert.equal(followupAgent({}, steerMsg), false)
  const followups = []
  assert.equal(followupAgent({ followup: (m) => followups.push(m) }, steerMsg), true)
  assert.equal(followups.length, 1)
})

test('getAgentInboxCounts counts buckets and tolerates missing/non-array inbox', () => {
  assert.deepEqual(getAgentInboxCounts({}), { nextStep: 0, nextTurn: 0 })
  assert.deepEqual(getAgentInboxCounts({ inbox: { nextStep: [1, 2], nextTurn: [1] } }), { nextStep: 2, nextTurn: 1 })
  assert.deepEqual(getAgentInboxCounts({ inbox: { nextStep: 'nope' } }), { nextStep: 0, nextTurn: 0 })
})

function fakeCancellable() {
  const agent = {
    id: 'a',
    status: 'running',
    cancelCalls: [],
    cancel(cause, opts) { agent.cancelCalls.push([cause, opts]); agent.status = 'idle' },
    whenIdle: async () => {},
  }
  return agent
}

test('cancelAgent defaults keepInbox=false (clears queued messages), explicit true overrides', async () => {
  const def = fakeCancellable()
  const res = await cancelAgent(def)
  assert.equal(res.ok, true)
  assert.deepEqual(def.cancelCalls[0][1], { keepInbox: false })
  const keep = fakeCancellable()
  await cancelAgent(keep, 8000, { keepInbox: true })
  assert.deepEqual(keep.cancelCalls[0][1], { keepInbox: true })
})

test('tryCancelAgentSync defaults keepInbox=false, explicit true overrides', () => {
  const def = fakeCancellable()
  assert.equal(tryCancelAgentSync(def), true)
  assert.deepEqual(def.cancelCalls[0][1], { keepInbox: false })
  const keep = fakeCancellable()
  assert.equal(tryCancelAgentSync(keep, { keepInbox: true }), true)
  assert.deepEqual(keep.cancelCalls[0][1], { keepInbox: true })
})
