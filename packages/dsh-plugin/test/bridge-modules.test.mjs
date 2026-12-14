import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SpillWriter, DEFAULT_MAX_RESULT_CHARS, executeAttachFile } from '../dist/bridge/file-io.js'
import {
  makeToolFilter,
  DEFAULT_READONLY_ALLOW_TOOLS,
  DSH_DELEGATE_SCHEMA,
  DSH_DELEGATE_STATUS_SCHEMA,
  DSH_DELEGATE_STATUS_TOOL_NAME,
  DSH_PTC_SCHEMA,
  DSH_PTC_TOOL_NAME,
} from '../dist/bridge/schemas.js'
import { onBusyUnsupportedText, parseDelegateOptions, sessionBusyText } from '../dist/bridge/delegate-manager.js'

test('makeToolFilter: deny always wins over allow, prefix patterns work', () => {
  const { isAllowed } = makeToolFilter(['read', 'write*', 'session_*'], ['session_search', 'run_code'])
  assert.equal(isAllowed('read'), true)
  assert.equal(isAllowed('write_file'), true)
  assert.equal(isAllowed('session_trace'), true)
  assert.equal(isAllowed('session_search'), false, 'deny wins over allow')
  assert.equal(isAllowed('run_code'), false)
  assert.equal(isAllowed('edit'), false, 'not in allowlist')
  assert.equal(DEFAULT_READONLY_ALLOW_TOOLS.includes('read'), true)
  assert.equal(DEFAULT_READONLY_ALLOW_TOOLS.includes('run_code'), false)
})

test('SpillWriter passes short output through untouched', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-spill-test-'))
  try {
    const spill = new SpillWriter(100, dir)
    const res = await spill.finalize('c1', 'short text', false, 'ctx-update')
    assert.equal(res.content, 'short text')
    assert.equal(res.isError, false)
    assert.equal(res.truncated, undefined)
    assert.equal(res.contextUpdate, 'ctx-update')
    assert.equal(spill.createdFiles.size, 0)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('SpillWriter spills oversized output to disk and cleans up', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-spill-test-'))
  try {
    const spill = new SpillWriter(10, dir)
    const body = 'x'.repeat(5000)
    const res = await spill.finalize('call/with:colons', body, true)
    assert.equal(res.truncated, true)
    assert.equal(res.isError, true)
    assert.ok(res.content.startsWith('x'.repeat(10)))
    assert.ok(res.content.includes('Output truncated at 10 chars; full 5000 chars'))
    assert.ok(res.spillPath && res.spillPath.endsWith('call_with_colons.txt'), res.spillPath)
    const onDisk = await readFile(res.spillPath, 'utf8')
    assert.equal(onDisk, body)
    spill.cleanup()
    await new Promise((r) => setTimeout(r, 50))
    await assert.rejects(() => stat(res.spillPath))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('executeAttachFile validates path, size cap and returns attachment metadata', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-attach-test-'))
  try {
    const agent = { id: 'a1', session: { id: 'a1', header: { cwd: dir } } }
    const missing = await executeAttachFile(agent, { path: 'nope.png' }, new AbortController().signal)
    assert.equal(missing.isError, true)
    assert.match(missing.text, /不存在|无法读取/)

    const { writeFile } = await import('node:fs/promises')
    await writeFile(join(dir, 'pic.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]))
    const ok = await executeAttachFile(agent, { path: 'pic.png', caption: 'shot' }, new AbortController().signal)
    assert.equal(ok.isError, false)
    assert.equal(ok.attachments.length, 1)
    assert.equal(ok.attachments[0].name, 'pic.png')
    assert.equal(ok.attachments[0].mimeType, 'image/png')
    assert.ok(ok.text.includes('已附加文件：pic.png'))
    assert.ok(ok.text.includes('caption: shot'))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('DEFAULT_MAX_RESULT_CHARS is the historical 12000 default', () => {
  assert.equal(DEFAULT_MAX_RESULT_CHARS, 12000)
})

test('dsh_delegate_status wait_ms cap is 300000 (5 minutes)', () => {
  assert.match(DSH_DELEGATE_STATUS_SCHEMA.description, /wait_ms \(max 300000\)/)
  assert.match(DSH_DELEGATE_STATUS_SCHEMA.parameters.properties.wait_ms.description, /capped at 300000/)
})

test('dsh_ptc schema: function-body code transport, code required', () => {
  assert.equal(DSH_PTC_TOOL_NAME, 'dsh_ptc')
  assert.equal(DSH_PTC_SCHEMA.name, 'dsh_ptc')
  assert.deepEqual(DSH_PTC_SCHEMA.parameters.required, ['code'])
  assert.equal(typeof DSH_PTC_SCHEMA.parameters.properties.code, 'object')
  assert.equal(typeof DSH_PTC_SCHEMA.parameters.properties.timeout_ms, 'object')
  assert.ok(DSH_PTC_SCHEMA.description.includes('tools.*'))
})

test('dsh_delegate_status schema: job_id optional, name via constant', () => {
  assert.equal(DSH_DELEGATE_STATUS_SCHEMA.name, DSH_DELEGATE_STATUS_TOOL_NAME)
  assert.equal(DSH_DELEGATE_STATUS_SCHEMA.parameters.required, undefined)
  assert.ok(DSH_DELEGATE_STATUS_SCHEMA.description.includes('Omit job_id'))
})

test('dsh_delegate schema: session mode is the continuous-development default', () => {
  assert.ok(DSH_DELEGATE_SCHEMA.description.includes('preferred for continuous development'))
  assert.ok(DSH_DELEGATE_SCHEMA.parameters.properties.mode.description.includes('preferred'))
  assert.ok(DSH_DELEGATE_SCHEMA.parameters.properties.mode.description.includes('anti-pollution'))
  assert.ok(DSH_DELEGATE_SCHEMA.parameters.properties.mode.description.includes('initial repo review'))
  assert.ok(!DSH_DELEGATE_SCHEMA.parameters.properties.mode.description.includes('read-only research'), 'misleading read-only label removed')
  assert.equal(typeof DSH_DELEGATE_SCHEMA.parameters.properties.resume_job_id, 'object')
  assert.ok(DSH_DELEGATE_SCHEMA.parameters.properties.resume_job_id.description.includes('RESUME_UNAVAILABLE'))
  assert.ok(DSH_PTC_SCHEMA.description.includes('auto-wrapped'))
})

test('parseDelegateOptions + shared busy texts', () => {
  assert.deepEqual(parseDelegateOptions(undefined), { task: '', context: '', mode: 'session', onBusy: 'reject', async: false, resumeJobId: '' })
  assert.deepEqual(parseDelegateOptions({ task: '  ship it ', mode: 'isolated', on_busy: 'steer', async: true }), { task: 'ship it', context: '', mode: 'isolated', onBusy: 'steer', async: true, resumeJobId: '' })
  assert.equal(parseDelegateOptions({ resume_job_id: '  resume-1 ' }).resumeJobId, 'resume-1')
  assert.equal(parseDelegateOptions({ resumeJobId: 'resume-2' }).resumeJobId, 'resume-2')
  assert.equal(parseDelegateOptions({ on_busy: 'nonsense' }).onBusy, 'reject')
  assert.ok(onBusyUnsupportedText('queue').startsWith('ON_BUSY_UNSUPPORTED'))
  assert.ok(sessionBusyText().startsWith('SESSION_BUSY'))
})
