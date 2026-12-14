import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import {
  assistantStreamText,
  cancelAgent,
  canFollowup,
  canSteer,
  delegationDepthOf,
  detectAgentPreset,
  detectPresentationMode,
  executeNativeTools,
  executeTools,
  getAgentPresets,
  getPtcRuntime,
  resolveSandboxExecutionPolicy,
  sessionTurnBoundary,
  extractVisibleAssistantText,
  followupAgent,
  getAgentInboxCounts,
  getSkillDefinition,
  inspectHostCapabilities,
  isModelInvocableSkill,
  isRootAgent,
  listSkills,
  listToolDefinitions,
  loadToolsPipelineModule,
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
  lookupLiveChildAgent,
  cancelChildAgent,
  cancelLiveChildAgent,
  describeChildError,
  subscribeChildEvents,
  sendSubagentMessage,
  hasSendMessage,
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
  assert.equal(await detectPresentationMode({ tools }, undefined), 'native')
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


test('detectAgentPreset: composedPreset > presetForSession > header fallback', () => {
  const agent = { id: 'a', ctx: { tag: 'agent-ctx' }, session: { id: 'a', header: { agentPreset: 'header-preset' } } }
  const full = { agentPresets: { composedPreset: (c) => (c?.tag === 'agent-ctx' ? 'ptc' : undefined), presetForSession: () => 'session-preset', defaultId: 'native' } }
  assert.equal(getAgentPresets(full).defaultId, 'native')
  assert.equal(detectAgentPreset(full, agent), 'ptc')
  const sessionOnly = { agentPresets: { composedPreset: () => undefined, presetForSession: () => 'session-preset' } }
  assert.equal(detectAgentPreset(sessionOnly, agent), 'session-preset')
  const throwing = { agentPresets: { composedPreset: () => { throw new Error('boom') }, presetForSession: () => 'session-preset' } }
  assert.equal(detectAgentPreset(throwing, agent), 'session-preset')
  assert.equal(detectAgentPreset({}, agent), 'header-preset')
  assert.equal(detectAgentPreset({}, { id: 'x' }), undefined)
  assert.equal(detectAgentPreset(full, undefined), undefined)
  assert.equal(getAgentPresets({ get: (n) => (n === 'agentPresets' ? { defaultId: 'via-get' } : undefined) }).defaultId, 'via-get')
})

test('detectPresentationMode: ptc preset shortcut wins over assemble', async () => {
  const agent = { id: 'a' }
  const ptcCtx = {
    agentPresets: { composedPreset: () => 'ptc' },
    systemPrompt: { assemble: async () => ({ tools: [{ name: 'read' }] }) },
    tools: { definitions: () => [{ name: 'read' }] },
  }
  assert.equal(await detectPresentationMode(ptcCtx, agent), 'ptc')
  const assemblePtc = { systemPrompt: { assemble: async () => ({ tools: [{ name: 'run_code' }] }) } }
  assert.equal(await detectPresentationMode(assemblePtc, agent), 'ptc')
  const assembleBoth = { systemPrompt: { assemble: async () => ({ tools: [{ name: 'run_code' }, { name: 'read' }] }) } }
  assert.equal(await detectPresentationMode(assembleBoth, agent), 'both')
  const assembleNative = { systemPrompt: { assemble: async () => ({ tools: [{ name: 'read' }] }) } }
  assert.equal(await detectPresentationMode(assembleNative, agent), 'native')
})

test('sessionTurnBoundary: sanitized projection or {} without fabrication', () => {
  const agent = { id: 'a', session: { id: 'a' } }
  const ctx = { agents: { turnBoundaryOf: () => ({ openTurnStartSeq: 7, lastStepStartSeq: null, lastStepBoundary: { kind: 'start', seq: 5 }, lastTurn: 3 }) } }
  assert.deepEqual(sessionTurnBoundary(ctx, agent), { openTurnStartSeq: 7, lastStepStartSeq: null, lastStepBoundary: { kind: 'start', seq: 5 }, lastTurn: 3 })
  assert.deepEqual(sessionTurnBoundary({}, agent), {})
  assert.deepEqual(sessionTurnBoundary({ agents: { turnBoundaryOf: () => { throw new Error('nope') } } }, agent), {})
  const dirty = sessionTurnBoundary({ agents: { turnBoundaryOf: () => ({ openTurnStartSeq: 'x', lastTurn: Number.NaN }) } }, agent)
  assert.deepEqual(dirty, {}, 'invalid fields are omitted, never coerced to 0')
  assert.deepEqual(sessionTurnBoundary(ctx, { id: 'no-session' }), {})
})

test('resolveSandboxExecutionPolicy: host resolver passthrough + minimal fallback', () => {
  const agent = { id: 'a', session: { id: 'a', header: { cwd: 'D:/proj' } } }
  const full = { sandboxPolicy: { resolve: (req) => ({ mode: 'workspace-write', workspaceRoot: 'D:/proj', sessionId: req.session.id }) } }
  assert.deepEqual(resolveSandboxExecutionPolicy(full, agent), { mode: 'workspace-write', workspaceRoot: 'D:/proj', sessionId: 'a' })
  const broken = { sandboxPolicy: { resolve: () => { throw new Error('down') } } }
  assert.deepEqual(resolveSandboxExecutionPolicy(broken, agent), { workspaceRoot: 'D:/proj' })
  assert.deepEqual(resolveSandboxExecutionPolicy({}, agent), { workspaceRoot: 'D:/proj' })
  assert.deepEqual(resolveSandboxExecutionPolicy({}, { id: 'x' }), {})
  const runtime = { resolve: () => null, run: async () => ({ logs: [] }) }
  assert.equal(getPtcRuntime({ ptcRuntime: runtime }), runtime)
  assert.equal(getPtcRuntime({ get: (n) => (n === 'ptcRuntime' ? runtime : undefined) }), runtime)
  assert.equal(getPtcRuntime({}), undefined)
})

test('executeNativeTools: pipeline path never passes log and honors maxParallel', async () => {
  const seen = {}
  const fakeModule = {
    ToolExecutionPipeline: class { constructor(ctx) { seen.ctorCtx = ctx } },
    executeToolBatch: async (input, pipeline, maxParallel) => {
      seen.input = input
      seen.pipeline = pipeline
      seen.maxParallel = maxParallel()
      return { results: [{ callId: input.calls[0].id, content: [{ type: 'text', text: 'ok' }], isError: false }], additionalContexts: [], concluded: false }
    },
  }
  const ctx = { tag: 'host-ctx' }
  const agent = { id: 'a' }
  const out = await executeNativeTools(ctx, { calls: [{ type: 'tool-call', id: 'c1', name: 'read', arguments: '{}' }], agent, signal: new AbortController().signal }, { importPipeline: async () => fakeModule })
  assert.equal(seen.ctorCtx, ctx)
  assert.ok(seen.pipeline instanceof fakeModule.ToolExecutionPipeline)
  assert.equal('log' in seen.input, false, 'pipeline batch input must never carry a log step')
  assert.equal(seen.input.agent, agent)
  assert.equal(seen.maxParallel, 10)
  assert.equal(out.results[0].content[0].text, 'ok')
  await executeNativeTools(ctx, { calls: [{ type: 'tool-call', id: 'c2', name: 'read', arguments: '{}' }], agent, signal: new AbortController().signal }, { importPipeline: async () => fakeModule, maxParallel: 3 })
  assert.equal(seen.maxParallel, 3)
})

test('executeNativeTools: import failure falls back only outside PTC; batch errors never retry', async () => {
  const missing = async () => { throw new Error('Cannot find module') }
  let executions = 0
  const tools = { execute: async () => { executions += 1; return { results: [{ callId: 'c1', content: [{ type: 'text', text: 'via-execute' }], isError: false }] } } }
  const input = { calls: [{ type: 'tool-call', id: 'c1', name: 'read', arguments: '{}' }], agent: { id: 'a' }, signal: new AbortController().signal }
  const native = await executeNativeTools({}, input, { tools, importPipeline: missing })
  assert.equal(native.results[0].content[0].text, 'via-execute')
  assert.equal(executions, 1)
  await assert.rejects(
    executeNativeTools({}, { ...input, agent: { id: 'a', session: { header: { agentPreset: 'ptc' } } } }, { tools, importPipeline: missing }),
    /NATIVE_PIPELINE_UNAVAILABLE/,
  )
  assert.equal(executions, 1, 'PTC import failure must not fall back to executeTools')
  await assert.rejects(
    executeNativeTools({}, input, { tools, presentationMode: 'ptc', importPipeline: missing }),
    /NATIVE_PIPELINE_UNAVAILABLE/,
  )
  const exploding = {
    ToolExecutionPipeline: class {},
    executeToolBatch: async () => { throw new Error('batch blew up') },
  }
  await assert.rejects(executeNativeTools({}, input, { tools, importPipeline: async () => exploding }), /batch blew up/)
  assert.equal(executions, 1, 'a thrown batch must never be retried through executeTools')
})
test('tryCancelAgentSync defaults keepInbox=false, explicit true overrides', () => {
  const def = fakeCancellable()
  assert.equal(tryCancelAgentSync(def), true)
  assert.deepEqual(def.cancelCalls[0][1], { keepInbox: false })
  const keep = fakeCancellable()
  assert.equal(tryCancelAgentSync(keep, { keepInbox: true }), true)
  assert.deepEqual(keep.cancelCalls[0][1], { keepInbox: true })
})

function makeHostPipeline(baseDir) {
  const pkgDir = join(baseDir, 'node_modules', '@deepseek-ai', 'dsh-tools')
  mkdirSync(pkgDir, { recursive: true })
  writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-tools', version: '0.2.2-rc.5', exports: { './pipeline': './pipeline.js' } }))
  writeFileSync(join(pkgDir, 'pipeline.js'), 'export class ToolExecutionPipeline { constructor(ctx) { this.ctx = ctx } }\nexport async function executeToolBatch(input) { return { results: input.calls.map((c) => ({ callId: c.id, content: [{ type: "text", text: "via-host-pipeline" }], isError: false })), additionalContexts: [], concluded: false } }\n')
}

test('loadToolsPipelineModule: bare import fails here, host ctx anchors resolve the bundled pipeline', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-host-layout-'))
  makeHostPipeline(root)
  try {
    // ctx.loader.baseUrl as a file URL anchor.
    const viaLoader = await loadToolsPipelineModule({ loader: { baseUrl: pathToFileURL(root).href } })
    assert.equal(typeof viaLoader.ToolExecutionPipeline, 'function')
    const batch = await viaLoader.executeToolBatch(
      { calls: [{ type: 'tool-call', id: 'x', name: 'read', arguments: '{}' }], signal: new AbortController().signal },
      new viaLoader.ToolExecutionPipeline({}),
      () => 10,
    )
    assert.equal(batch.results[0].content[0].text, 'via-host-pipeline')
    // ctx.baseDir as a plain filesystem path anchor (directory).
    const viaBaseDir = await loadToolsPipelineModule({ baseDir: root })
    assert.equal(typeof viaBaseDir.executeToolBatch, 'function')
    // executeNativeTools with the default importer resolves through the host ctx.
    const out = await executeNativeTools(
      { loader: { baseUrl: pathToFileURL(root).href } },
      { calls: [{ type: 'tool-call', id: 'y', name: 'read', arguments: '{}' }], agent: { id: 'a' }, signal: new AbortController().signal },
    )
    assert.equal(out.results[0].content[0].text, 'via-host-pipeline')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('loadToolsPipelineModule: Electron resourcesPath app.asar anchor resolves as last resort', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-host-asar-'))
  const appRoot = join(root, 'app.asar', 'dsh')
  mkdirSync(appRoot, { recursive: true })
  writeFileSync(join(appRoot, 'package.json'), '{}')
  makeHostPipeline(appRoot)
  const hadResources = 'resourcesPath' in process
  const previous = process.resourcesPath
  try {
    try { process.resourcesPath = root } catch { Object.defineProperty(process, 'resourcesPath', { value: root, configurable: true }) }
    const mod = await loadToolsPipelineModule({})
    assert.equal(typeof mod.ToolExecutionPipeline, 'function', 'pipeline loaded via resourcesPath/app.asar/dsh anchor')
  } finally {
    try {
      if (hadResources) process.resourcesPath = previous
      else delete process.resourcesPath
    } catch {
      Object.defineProperty(process, 'resourcesPath', { value: previous, configurable: true })
    }
    rmSync(root, { recursive: true, force: true })
  }
})

test('loadToolsPipelineModule: fails closed with a specifier error when no anchor resolves', async () => {
  await assert.rejects(loadToolsPipelineModule({}), (err) => {
    assert.ok(String(err?.message ?? err).includes('@deepseek-ai/dsh-tools/pipeline'), 'error names the missing specifier: ' + String(err?.message ?? err))
    return true
  })
})

// --- 0.3.0-rc.1 isolated compat: identity preservation, live lookup,
// --- child events, real cancel, sendMessage ---

test('startIsolatedRun preserves childId/name/messageId and resolves the live child agent', async () => {
  const child = { id: 'child-9', status: 'running', session: { id: 'child-9', header: {} } }
  const service = {
    getProvider: (name) => (name === 'spawn' ? { name: 'spawn', inheritsParentContext: false } : undefined),
    startActivation: async () => ({
      childId: 'child-9',
      name: 'lead/worker',
      messageId: 'msg-9',
      result: Promise.resolve({ output: [{ type: 'text', text: 'OK' }], stopReason: 'completed' }),
      dispose: async () => {},
    }),
  }
  const started = await startIsolatedRun(subagentsFacadeFromService(service), {
    agent: { id: 'a', status: 'idle' },
    promptText: 'x',
    signal: new AbortController().signal,
    ctx: { agents: { get: (id) => (id === 'child-9' ? child : undefined) } },
  })
  assert.equal(started.ok, true)
  assert.equal(started.run.childId, 'child-9')
  assert.equal(started.run.name, 'lead/worker')
  assert.equal(started.run.messageId, 'msg-9')
  assert.equal(started.run.localAgent, child)
})

test('lookupLiveChildAgent: registry get first, then list scan by id/session id', () => {
  const byGet = { id: 'c1', session: { id: 'c1' } }
  const byList = { id: 'agent-x', session: { id: 'c2' } }
  const ctx = {
    agents: {
      get: (id) => (id === 'c1' ? byGet : undefined),
      list: () => [byList],
    },
  }
  assert.equal(lookupLiveChildAgent(ctx, 'c1'), byGet)
  assert.equal(lookupLiveChildAgent(ctx, 'c2'), byList)
  assert.equal(lookupLiveChildAgent(ctx, 'missing'), undefined)
  assert.equal(lookupLiveChildAgent(undefined, 'c1'), undefined)
  assert.equal(lookupLiveChildAgent(ctx, undefined), undefined)
})

test('cancelChildAgent: abort cause with keepInbox=false, user-cause fallback on rejection', () => {
  const calls = []
  const child = { id: 'c', cancel(cause, opts) { calls.push([cause, opts]) } }
  assert.equal(cancelChildAgent(child), true)
  assert.deepEqual(calls, [[{ kind: 'abort' }, { keepInbox: false }]])

  const kinds = []
  const picky = {
    id: 'c2',
    cancel(cause) {
      kinds.push(cause.kind)
      if (cause.kind === 'abort') throw new Error('unknown cause')
    },
  }
  assert.equal(cancelChildAgent(picky), true)
  assert.deepEqual(kinds, ['abort', 'user'])
  assert.equal(cancelChildAgent(undefined), false)
  assert.equal(cancelLiveChildAgent({ agents: { get: () => child } }, 'c'), true)
})

test('describeChildError preserves structured codes such as PI_AI_ERROR', () => {
  assert.equal(describeChildError(Object.assign(new Error('route down'), { code: 'PI_AI_ERROR' })), 'PI_AI_ERROR: route down')
  assert.equal(describeChildError({ code: 'PI_AI_ERROR', message: 'boom' }), 'PI_AI_ERROR: boom')
  assert.equal(describeChildError('plain string'), 'plain string')
  assert.equal(describeChildError(new Error('plain')), 'plain')
})

test('subscribeChildEvents filters by child identity and cleanup is idempotent', () => {
  const handlers = {}
  const unsubCounts = {}
  const childSession = { id: 'child-1' }
  const child = { id: 'child-1', session: childSession }
  const other = { id: 'other', session: { id: 'other' } }
  const ctx = {
    on(event, fn) {
      handlers[event] = fn
      return () => { unsubCounts[event] = (unsubCounts[event] ?? 0) + 1 }
    },
  }
  const seen = []
  const cleanup = subscribeChildEvents({
    ctx,
    childId: 'child-1',
    childAgent: child,
    handlers: {
      onSessionEvent: (ev) => seen.push(['session', ev.type]),
      onError: (err) => seen.push(['error', describeChildError(err)]),
      onStatus: (status) => seen.push(['status', status]),
    },
  })
  handlers['session/event'](other.session, { type: 'assistant/message' })
  handlers['session/event'](childSession, { type: 'assistant/message' })
  handlers['agent/error']({ agent: other, error: new Error('nope') })
  handlers['agent/error']({ agent: child, error: Object.assign(new Error('down'), { code: 'PI_AI_ERROR' }) })
  handlers['agent/status']({ agent: child, status: 'running' })
  handlers['agent/status']({ agent: other, status: 'idle' })
  assert.deepEqual(seen, [
    ['session', 'assistant/message'],
    ['error', 'PI_AI_ERROR: down'],
    ['status', 'running'],
  ])
  cleanup()
  cleanup()
  assert.deepEqual(unsubCounts, { 'session/event': 1, 'agent/error': 1, 'agent/status': 1 })
})

test('subscribeChildEvents: {global:true} reaches restored instances and exposes the live agent (0.3.0-rc.2 restoreTarget)', () => {
  // Faithful host fake: only listeners registered with { global: true }
  // receive events published from a restored/child scope; scoped
  // registrations are never emitted to (manager.ts parity gate).
  const globalHandlers = {}
  const scopedHandlers = {}
  const subOpts = []
  const ctx = {
    on(event, fn, opts) {
      subOpts.push([event, opts])
      const bucket = opts?.global === true ? globalHandlers : scopedHandlers
      bucket[event] ??= []
      bucket[event].push(fn)
      return () => { bucket[event] = (bucket[event] ?? []).filter((f) => f !== fn) }
    },
  }
  const emitGlobal = (event, ...args) => { for (const fn of [...(globalHandlers[event] ?? [])]) fn(...args) }
  const emitScoped = (event, ...args) => { for (const fn of [...(scopedHandlers[event] ?? [])]) fn(...args) }

  const oldChild = { id: 'child-1', status: 'idle', session: { id: 'child-1', seq: 5 } }
  const seen = []
  const liveAgents = []
  const cleanup = subscribeChildEvents({
    ctx,
    childId: 'child-1',
    childAgent: oldChild,
    handlers: {
      onSessionEvent: (ev, session) => seen.push(['session', ev.type, ev.seq, session]),
      onStatus: (status, _payload, agent) => seen.push(['status', status, agent]),
      onInbox: (kind, _payload, agent) => seen.push(['inbox', kind, agent]),
      onLiveAgent: (agent) => liveAgents.push(agent),
    },
  })
  assert.ok(subOpts.length >= 3, 'session/status/inbox listeners registered')
  assert.ok(subOpts.every(([, opts]) => opts?.global === true), 'every registration passes {global:true}: ' + JSON.stringify(subOpts))

  // restoreTarget: a brand-new Agent instance with the same childId.
  const restored = { id: 'child-1', status: 'running', session: { id: 'child-1', seq: 0 } }
  emitGlobal('agent/status', { agent: restored, status: 'running' })
  emitGlobal('agent/inbox/claimed', { agent: restored })
  emitGlobal('session/event', restored.session, { type: 'assistant/message', seq: 2 })
  // Scoped (non-global) delivery must not reach the plugin at all.
  emitScoped('agent/status', { agent: restored, status: 'idle' })
  assert.deepEqual(liveAgents, [restored, restored], 'live restored agent exposed from status+inbox payloads')
  assert.equal(seen[0][2], restored, 'onStatus receives the live agent as third arg')
  assert.equal(seen[1][2], restored, 'onInbox receives the live agent as third arg')
  const sessionSeen = seen.find((row) => row[0] === 'session')
  assert.ok(sessionSeen, 'global session/event from the restored session delivered')
  assert.equal(sessionSeen[3], restored.session, 'emitting session passed through as second arg')
  assert.ok(!seen.some((row) => row[0] === 'status' && row[1] === 'idle'), 'scoped-only events never delivered')
  cleanup()
  emitGlobal('agent/status', { agent: restored, status: 'idle' })
  assert.equal(liveAgents.length, 2, 'cleanup removes every global listener')

  // Fallback: a host `on` that rejects the options argument still works.
  const strictHandlers = {}
  const strictCtx = {
    on(event, fn, opts) {
      if (opts !== undefined) throw new Error('options unsupported')
      strictHandlers[event] = fn
      return () => { delete strictHandlers[event] }
    },
  }
  const strictSeen = []
  const strictCleanup = subscribeChildEvents({
    ctx: strictCtx,
    childId: 'child-1',
    childAgent: oldChild,
    handlers: { onStatus: (status) => strictSeen.push(status) },
  })
  strictHandlers['agent/status']({ agent: restored, status: 'running' })
  assert.deepEqual(strictSeen, ['running'], 'plain-subscription fallback when host on() rejects options')
  strictCleanup()
})

test('sendSubagentMessage: real 4-arg signature, 2-arg tolerance, unavailable and failure closure', async () => {
  const sender = { id: 'parent' }
  const signal = new AbortController().signal
  const content = [{ type: 'text', text: 'continue' }]
  const calls = []
  const service = {
    sendMessage: async (s, targetId, c, opts) => {
      calls.push([s, targetId, c, opts])
      return 'mid-1'
    },
  }
  assert.equal(hasSendMessage(service), true)
  const ok = await sendSubagentMessage(service, { sender, targetId: 'child-1', content, signal })
  assert.equal(ok.ok, true)
  assert.equal(ok.messageId, 'mid-1')
  assert.equal(calls[0][0], sender)
  assert.equal(calls[0][1], 'child-1')
  assert.equal(calls[0][2], content)
  assert.equal(calls[0][3].signal, signal)

  const twoArg = { sendMessage: async (targetId, c) => { calls.push(['two', targetId, c]); return 'mid-2' } }
  const ok2 = await sendSubagentMessage(twoArg, { sender, targetId: 'child-2', content, signal })
  assert.equal(ok2.ok, true)
  assert.deepEqual(calls[1], ['two', 'child-2', content])

  const missing = await sendSubagentMessage(undefined, { sender, targetId: 'c', content, signal })
  assert.equal(missing.ok, false)
  assert.match(missing.text ?? '', /SEND_MESSAGE_UNAVAILABLE/)
  const failing = await sendSubagentMessage({ sendMessage: async () => { throw new Error('no such child') } }, { sender, targetId: 'c', content, signal })
  assert.equal(failing.ok, false)
  assert.match(failing.text ?? '', /SEND_MESSAGE_FAILED: no such child/)

  const facade = subagentsFacadeFromService(service)
  assert.equal(facade.hasSendMessage(), true)
  const viaFacade = await facade.sendMessage(sender, 'child-1', content, signal)
  assert.equal(viaFacade.ok, true)
})
