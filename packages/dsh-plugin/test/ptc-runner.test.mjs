import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
import {
  collectPtcOutputText,
  executePtcTool,
  hasTopLevelReturn,
  isReturnStatementError,
  wrapPtcProgram,
} from '../dist/bridge/ptc-runner.js'

// Note: subcalls exercise compat executeNativeTools against a fake tools
// service. In this repo the host pipeline module is not installed, so the
// native (non-PTC preset) fallback to tools.execute is the exercised path.

function fakeTools() {
  const calls = []
  return {
    calls,
    definitions: () => [
      { name: 'read', description: 'Read', parameters: { type: 'object' } },
      { name: 'write', description: 'Write', parameters: { type: 'object' } },
      { name: 'run_code', description: 'Run code', parameters: { type: 'object' } },
      { name: 'dsh_delegate', description: 'Delegate', parameters: { type: 'object' } },
      { name: 'dsh_ptc', description: 'PTC self', parameters: { type: 'object' } },
    ],
    execute: async ({ calls: batch }) => {
      const call = batch[0]
      calls.push(call)
      return { results: [{ callId: call.id, content: [{ type: 'text', text: 'ok:' + call.name }], isError: false }] }
    },
  }
}

function fakeRuntime(behavior = {}) {
  const captured = {}
  return {
    captured,
    timeout: { defaultMs: 120000, maxMs: 600000 },
    resolve: (req) => {
      captured.request = req
      return { ...req, cwd: req.cwd ?? 'D:/proj', timeoutMs: req.timeoutMs ?? 60000 }
    },
    run: async (spec) => {
      captured.spec = spec
      if (behavior.run) return behavior.run(spec)
      return { logs: ['hello'], value: 'done' }
    },
  }
}

const agent = { id: 'a1', status: 'idle', session: { id: 'sess-1', header: { cwd: 'D:/proj' } } }
const ctx = { sandboxPolicy: { resolve: () => ({ mode: 'workspace-write', workspaceRoot: 'D:/proj', sessionId: 'sess-1' }) } }

test('executePtcTool: one-shot request without stateOwner, tools-only bindings, hard exclusions', async () => {
  const tools = fakeTools()
  const runtime = fakeRuntime()
  const out = await executePtcTool(
    { ctx, tools, ptcRuntime: runtime, isAllowed: () => true },
    { agent, code: 'return 1', signal: new AbortController().signal },
  )
  assert.equal(out.isError, false)
  assert.equal(out.text, 'hello\ndone')
  const req = runtime.captured.request
  // No programFormat on the fake (0.3.0-rc.1 default): a top-level return
  // is auto-wrapped so repl/script runtimes accept it.
  assert.equal(req.program, 'await (async () => {\nreturn 1\n})()')
  assert.equal('stateOwner' in req, false, 'one-shot runs must never pass the agent (or anything) as stateOwner')
  assert.equal(req.bindings.length, 1)
  assert.equal(req.bindings[0].global, 'tools')
  assert.deepEqual(Object.keys(req.bindings[0].functions).sort(), ['read', 'write'], 'run_code and dsh_* bridge tools are hard-excluded even when allowlisted')
  assert.equal(req.cwd, 'D:/proj')
  assert.deepEqual(req.sandboxPolicy, { mode: 'workspace-write', workspaceRoot: 'D:/proj', sessionId: 'sess-1' })
})

test('executePtcTool: subcalls reach native tools through the binding functions', async () => {
  const tools = fakeTools()
  const runtime = fakeRuntime({
    run: async (spec) => {
      const read = spec.bindings[0].functions.read
      const value = await read({ path: 'x.txt' })
      return { logs: [], value }
    },
  })
  const out = await executePtcTool(
    { ctx, tools, ptcRuntime: runtime, isAllowed: (n) => n === 'read' },
    { agent, code: 'return await tools.read({ path: "x.txt" })', signal: new AbortController().signal },
  )
  assert.equal(out.text, 'ok:read')
  assert.equal(tools.calls.length, 1)
  assert.equal(tools.calls[0].name, 'read')
  assert.deepEqual(JSON.parse(tools.calls[0].arguments), { path: 'x.txt' })
})

test('executePtcTool: timeout defaults to 60000 and clamps to min(300000, runtime max)', async () => {
  const runtime = fakeRuntime()
  await executePtcTool({ ctx, tools: fakeTools(), ptcRuntime: runtime, isAllowed: () => true }, { agent, code: 'x', signal: new AbortController().signal })
  assert.equal(runtime.captured.request.timeoutMs, 60000)
  const capped = fakeRuntime()
  capped.timeout = { defaultMs: 1000, maxMs: 45000 }
  await executePtcTool({ ctx, tools: fakeTools(), ptcRuntime: capped, isAllowed: () => true }, { agent, code: 'x', timeoutMs: 999999, signal: new AbortController().signal })
  assert.equal(capped.captured.request.timeoutMs, 45000)
  const zeroed = fakeRuntime()
  await executePtcTool({ ctx, tools: fakeTools(), ptcRuntime: zeroed, isAllowed: () => true }, { agent, code: 'x', timeoutMs: 0, signal: new AbortController().signal })
  assert.equal(zeroed.captured.request.timeoutMs, 60000, 'zero must not disable the deadline')
})

test('executePtcTool: runtime failure result maps to isError with kind + message', async () => {
  const runtime = fakeRuntime({ run: async () => ({ logs: ['partial'], error: { kind: 'timeout', message: 'too slow' } }) })
  const out = await executePtcTool({ ctx, tools: fakeTools(), ptcRuntime: runtime, isAllowed: () => true }, { agent, code: 'x', signal: new AbortController().signal })
  assert.equal(out.isError, true)
  assert.ok(out.text.includes('partial'))
  assert.ok(out.text.includes('PTC_ERROR [timeout]: too slow'))
})

test('executePtcTool: missing runtime is an explicit unavailable error', async () => {
  const out = await executePtcTool({ ctx: {}, tools: fakeTools(), isAllowed: () => true }, { agent, code: 'x', signal: new AbortController().signal })
  assert.equal(out.isError, true)
  assert.ok(out.text.startsWith('PTC_RUNTIME_UNAVAILABLE'))
})

test('executePtcTool: subcall cap of 128 is enforced inside the program', async () => {
  const runtime = fakeRuntime({
    run: async (spec) => {
      const read = spec.bindings[0].functions.read
      try {
        for (let i = 0; i < 130; i += 1) await read({})
        return { logs: [], value: 'no-limit' }
      } catch (err) {
        return { logs: [], error: { kind: 'exception', message: err.message } }
      }
    },
  })
  const out = await executePtcTool({ ctx, tools: fakeTools(), ptcRuntime: runtime, isAllowed: () => true }, { agent, code: 'x', signal: new AbortController().signal })
  assert.equal(out.isError, true)
  assert.ok(out.text.includes('PTC_SUBCALL_LIMIT'), 'expected subcall limit, got: ' + out.text)
})

test('executePtcTool: native tool error surfaces as a binding rejection with toolName', async () => {
  const tools = fakeTools()
  tools.execute = async ({ calls: batch }) => ({ results: [{ callId: batch[0].id, content: [{ type: 'text', text: 'disk gone' }], isError: true }] })
  let bindingError
  const runtime = fakeRuntime({
    run: async (spec) => {
      try {
        await spec.bindings[0].functions.read({})
      } catch (err) {
        bindingError = err
      }
      return { logs: [], value: 'caught' }
    },
  })
  const out = await executePtcTool({ ctx, tools, ptcRuntime: runtime, isAllowed: () => true }, { agent, code: 'x', signal: new AbortController().signal })
  assert.equal(out.isError, false)
  assert.equal(bindingError.toolName, 'read')
  assert.equal(bindingError.message, 'disk gone')
})

test('executePtcTool: tools.resolve toolSet is forwarded into the pipeline batch input', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-ptc-toolset-'))
  const pkgDir = join(root, 'node_modules', '@deepseek-ai', 'dsh-tools')
  mkdirSync(pkgDir, { recursive: true })
  writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-tools', exports: { './pipeline': './pipeline.js' } }))
  writeFileSync(join(pkgDir, 'pipeline.js'), 'export class ToolExecutionPipeline {}\nexport async function executeToolBatch(input) { globalThis.__dshCapturedToolSet = input.toolSet; return { results: input.calls.map((c) => ({ callId: c.id, content: [{ type: "text", text: "via-pipeline" }], isError: false })) } }\n')
  const resolveArgs = []
  const tools = fakeTools()
  tools.resolve = async (req) => { resolveArgs.push(req); return { sentinel: 'toolset-1' } }
  tools.execute = async () => { throw new Error('fallback execute must not run when the pipeline loads') }
  const runtime = fakeRuntime({
    run: async (spec) => ({ logs: [], value: await spec.bindings[0].functions.read({}) }),
  })
  try {
    const out = await executePtcTool(
      { ctx: { loader: { baseUrl: pathToFileURL(root).href } }, tools, ptcRuntime: runtime, isAllowed: () => true },
      { agent, code: 'return await tools.read({})', signal: new AbortController().signal },
    )
    assert.equal(out.isError, false, out.text)
    assert.equal(out.text, 'via-pipeline')
    assert.equal(resolveArgs.length, 1, 'tools.resolve called once per run')
    assert.equal(resolveArgs[0].agent, agent)
    assert.ok(resolveArgs[0].signal instanceof AbortSignal)
    assert.deepEqual(globalThis.__dshCapturedToolSet, { sentinel: 'toolset-1' }, 'toolSet forwarded to executeToolBatch input')
  } finally {
    delete globalThis.__dshCapturedToolSet
    rmSync(root, { recursive: true, force: true })
  }
})

test('executePtcTool: tools.resolve failure degrades to undefined toolSet and still runs', async () => {
  const tools = fakeTools()
  tools.resolve = async () => { throw new Error('resolve down') }
  const runtime = fakeRuntime({
    run: async (spec) => ({ logs: [], value: await spec.bindings[0].functions.read({}) }),
  })
  const out = await executePtcTool({ ctx: {}, tools, ptcRuntime: runtime, isAllowed: () => true }, { agent, code: 'x', signal: new AbortController().signal })
  assert.equal(out.isError, false, out.text)
  assert.equal(out.text, 'ok:read', 'fallback execute path unaffected by resolve failure')
})

test('executePtcTool: queued subcall rejects on abort and never reaches the underlying tool', async () => {
  let executions = 0
  const tools = fakeTools()
  tools.execute = async ({ calls: batch }) => {
    executions += 1
    await sleep(60)
    return { results: [{ callId: batch[0].id, content: [{ type: 'text', text: 'ok:read' }], isError: false }] }
  }
  const controller = new AbortController()
  let secondError = null
  let firstDone = false
  const runtime = fakeRuntime({
    run: async (spec) => {
      const read = spec.bindings[0].functions.read
      const first = read({}).then(() => { firstDone = true })
      const secondSettled = read({}).then(() => { secondError = null }, (err) => { secondError = err })
      await sleep(15)
      assert.equal(executions, 1, 'first subcall occupies the single slot, second is queued')
      controller.abort()
      await secondSettled
      await first
      return { logs: [], value: 'done' }
    },
  })
  const out = await executePtcTool(
    { ctx: {}, tools, ptcRuntime: runtime, isAllowed: () => true, maxParallelSubCalls: 1 },
    { agent, code: 'x', signal: controller.signal },
  )
  assert.equal(out.isError, false, out.text)
  assert.equal(firstDone, true)
  assert.equal(secondError?.name, 'AbortError', 'queued waiter rejects with AbortError, got: ' + String(secondError))
  assert.equal(executions, 1, 'aborted queued subcall never reached the underlying tool')
})

test('executePtcTool: sandbox denied without a run error is surfaced as an error result', async () => {
  const runtime = fakeRuntime({
    run: async () => ({ logs: ['partial'], value: 'should-not-pass', sandbox: { mode: 'workspace-write', denied: true } }),
  })
  const out = await executePtcTool({ ctx, tools: fakeTools(), ptcRuntime: runtime, isAllowed: () => true }, { agent, code: 'x', signal: new AbortController().signal })
  assert.equal(out.isError, true)
  assert.ok(out.text.includes('PTC_SANDBOX_DENIED'), 'denied marker present: ' + out.text)
  assert.ok(out.text.includes('partial'))
  assert.ok(!out.text.includes('should-not-pass'), 'denied run value must not be presented as success')
})

// --- 0.3.0-rc.1 output blocks, truncation, programFormat wrapping ---

test('collectPtcOutputText: output text blocks join without separators, logs are the fallback', () => {
  assert.equal(wrapPtcProgram('x'), 'await (async () => {\nx\n})()')
  assert.equal(isReturnStatementError(new Error('Return statement is not allowed here')), true)
  assert.equal(isReturnStatementError('SyntaxError: Return statement is not allowed here'), true)
  assert.equal(isReturnStatementError(new Error('boom')), false)
  assert.equal(
    collectPtcOutputText({ output: [{ type: 'text', text: 'hel' }, { type: 'text', text: 'lo' }, { type: 'image' }], logs: ['ignored'] }),
    'hello',
  )
  assert.equal(collectPtcOutputText({ output: [], logs: ['a', 'b'] }), 'a\nb')
  assert.equal(collectPtcOutputText({ logs: ['only'] }), 'only')
  assert.equal(collectPtcOutputText({}), '')
})

test('hasTopLevelReturn: nested/string/comment returns do not count, top-level blocks do', () => {

  assert.equal(hasTopLevelReturn('return 1'), true)
  assert.equal(hasTopLevelReturn('console.log(1)'), false)
  assert.equal(hasTopLevelReturn('const f = () => { return 1 }'), false)
  assert.equal(hasTopLevelReturn('async function f() { return 1 }'), false)
  assert.equal(hasTopLevelReturn('const o = { m() { return 1 } }'), false)
  assert.equal(hasTopLevelReturn('if (x) { return 1 }'), true)
  assert.equal(hasTopLevelReturn('const s = "return"'), false)
  assert.equal(hasTopLevelReturn('// return\nfoo()'), false)
  assert.equal(hasTopLevelReturn('obj.return(1)'), false)
  assert.equal(hasTopLevelReturn('await tools.read({}); return 2'), true)
  assert.equal(hasTopLevelReturn('const t = `return`'), false)
})

test('wrapPtcProgram: awaited wrapper evaluates to the resolved value, not a Promise', async () => {
  // scoped-repl completion semantics: a bare (async () => ...)() evaluates
  // to a Promise object (rejected by the host as invalid-output); the
  // awaited wrapper must resolve to the program's return value.
  const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor
  const evaluateProgram = (program) => new AsyncFunction('return (' + program + ')')()
  assert.equal(await evaluateProgram(wrapPtcProgram('return 41 + 1')), 42)
  assert.equal((await evaluateProgram(wrapPtcProgram('return { ok: true }'))).ok, true)
})

test('executePtcTool: 0.3 output blocks win over logs and keep value', async () => {
  const runtime = fakeRuntime({
    run: async () => ({
      output: [{ type: 'text', text: 'hel' }, { type: 'text', text: 'lo\n' }, { type: 'image' }],
      logs: ['ignored'],
      value: 'done',
    }),
  })
  const out = await executePtcTool({ ctx, tools: fakeTools(), ptcRuntime: runtime, isAllowed: () => true }, { agent, code: 'console.log(1)', signal: new AbortController().signal })
  assert.equal(out.isError, false)
  assert.equal(out.text, 'hello\n\ndone')
})

test('executePtcTool: captured output precedes the error and truncation is noted', async () => {
  const runtime = fakeRuntime({
    run: async () => ({
      output: [{ type: 'text', text: 'partial-out ' }],
      outputTruncated: true,
      error: { kind: 'exception', message: 'kaboom' },
    }),
  })
  const out = await executePtcTool({ ctx, tools: fakeTools(), ptcRuntime: runtime, isAllowed: () => true }, { agent, code: 'x', signal: new AbortController().signal })
  assert.equal(out.isError, true)
  assert.ok(out.text.indexOf('partial-out') >= 0 && out.text.indexOf('partial-out') < out.text.indexOf('PTC_ERROR'), out.text)
  assert.ok(out.text.includes('PTC_ERROR [exception]: kaboom'), out.text)
  assert.ok(out.text.includes('Output was truncated.'), out.text)
})

test('executePtcTool: repl format wraps top-level return, function-body and no-return code pass through', async () => {
  const scoped = fakeRuntime()
  scoped.programFormat = 'scoped-repl'
  await executePtcTool({ ctx, tools: fakeTools(), ptcRuntime: scoped, isAllowed: () => true }, { agent, code: 'console.log(1); return 2', signal: new AbortController().signal })
  assert.equal(scoped.captured.request.program, 'await (async () => {\nconsole.log(1); return 2\n})()')

  const body = fakeRuntime()
  body.programFormat = 'function-body'
  await executePtcTool({ ctx, tools: fakeTools(), ptcRuntime: body, isAllowed: () => true }, { agent, code: 'return 1', signal: new AbortController().signal })
  assert.equal(body.captured.request.program, 'return 1')

  const script = fakeRuntime()
  script.programFormat = 'script'
  await executePtcTool({ ctx, tools: fakeTools(), ptcRuntime: script, isAllowed: () => true }, { agent, code: 'console.log(1)', signal: new AbortController().signal })
  assert.equal(script.captured.request.program, 'console.log(1)')
})

test('executePtcTool: Return-statement syntax error retries once wrapped (result and throw forms)', async () => {
  let calls = 0
  const programs = []
  const runtime = {
    timeout: { defaultMs: 60000, maxMs: 300000 },
    programFormat: 'function-body',
    resolve: (req) => ({ ...req, cwd: 'D:/proj', timeoutMs: 60000 }),
    run: async (spec) => {
      calls += 1
      programs.push(spec.program)
      if (calls === 1) {
        return { output: [], error: { kind: 'exception', message: 'SyntaxError: Return statement is not allowed here' } }
      }
      return { output: [{ type: 'text', text: 'ok' }], value: 'done' }
    },
  }
  const out = await executePtcTool({ ctx, tools: fakeTools(), ptcRuntime: runtime, isAllowed: () => true }, { agent, code: 'return 1', signal: new AbortController().signal })
  assert.equal(out.isError, false, out.text)
  assert.equal(calls, 2)
  assert.equal(programs[0], 'return 1')
  assert.equal(programs[1], 'await (async () => {\nreturn 1\n})()')
  assert.equal(out.text, 'ok\ndone')

  let throwCalls = 0
  const throwing = {
    timeout: { defaultMs: 60000, maxMs: 300000 },
    programFormat: 'function-body',
    resolve: (req) => ({ ...req, cwd: 'D:/proj', timeoutMs: 60000 }),
    run: async () => {
      throwCalls += 1
      if (throwCalls === 1) throw new Error('Return statement is not allowed here')
      return { logs: ['second'], value: 'done2' }
    },
  }
  const out2 = await executePtcTool({ ctx, tools: fakeTools(), ptcRuntime: throwing, isAllowed: () => true }, { agent, code: 'return 2', signal: new AbortController().signal })
  assert.equal(out2.isError, false, out2.text)
  assert.equal(throwCalls, 2)
  assert.equal(out2.text, 'second\ndone2')
})
