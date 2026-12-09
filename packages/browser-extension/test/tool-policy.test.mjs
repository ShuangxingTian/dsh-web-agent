import assert from 'node:assert/strict'
import test from 'node:test'
import {
  DEFAULT_ENABLED_GROUPS,
  GROUP_LABELS,
  TOP_LEVEL_READONLY_TOOLS,
  TOOL_GROUPS,
  filterToolsByGroups,
  groupBlockReason,
  isReadonlyRunCode,
  isReadonlyTool,
  nextPermissionMode,
  normalizeEnabledGroups,
  referencedRunCodeTools,
  shouldAutoApprove,
  toolGroupOf,
} from '../dist/content/tool-policy.js'

test('nextPermissionMode cycles ask -> readonly -> full -> ask', () => {
  assert.equal(nextPermissionMode('ask'), 'readonly')
  assert.equal(nextPermissionMode('readonly'), 'full')
  assert.equal(nextPermissionMode('full'), 'ask')
})

test('three-tier permissions: ask never auto, full always, readonly only read-only', () => {
  assert.equal(shouldAutoApprove('ask', 'read', {}), false)
  assert.equal(shouldAutoApprove('full', 'write', {}), true)
  assert.equal(shouldAutoApprove('readonly', 'read', {}), true)
  assert.equal(shouldAutoApprove('readonly', 'grep', {}), true)
  assert.equal(shouldAutoApprove('readonly', 'dsh_attach_file', {}), true)
  assert.equal(shouldAutoApprove('readonly', 'write', {}), false)
  assert.equal(shouldAutoApprove('readonly', 'terminal_send', {}), false)
  assert.equal(shouldAutoApprove('readonly', 'dsh_delegate', {}), false)
  assert.equal(shouldAutoApprove('readonly', 'mcp__fs__read', {}), false)
})

test('working_directory is read-only only without cd', () => {
  assert.equal(isReadonlyTool('working_directory', {}), true)
  assert.equal(isReadonlyTool('working_directory', { cd: '' }), true)
  assert.equal(isReadonlyTool('working_directory', { cd: 'D:/x' }), false)
})

test('run_code read-only vs write script detection', () => {
  assert.equal(isReadonlyRunCode('const r = await tools.read({ file_path: "a" }); return r'), true)
  assert.equal(isReadonlyRunCode('await tools.grep({ pattern: "x" }); await tools.glob({ pattern: "*" })'), true)
  assert.equal(isReadonlyRunCode('await tools.lsp({ operation: "hover" })'), true)
  assert.equal(isReadonlyRunCode('await tools.write({ file_path: "a", content: "b" })'), false)
  assert.equal(isReadonlyRunCode('await tools.edit({ file_path: "a" })'), false)
  assert.equal(isReadonlyRunCode('await tools.terminal_send({ text: "rm" })'), false)
  assert.equal(isReadonlyRunCode('await tools.job_kill({ id: "j" })'), false)
  assert.equal(isReadonlyRunCode('await tools.dsh_delegate({ task: "x" })'), false)
  assert.equal(isReadonlyRunCode('await tools["mcp__fs__write"]({})'), false)
  assert.equal(shouldAutoApprove('readonly', 'run_code', { code: 'await tools.read({})' }), true)
  assert.equal(shouldAutoApprove('readonly', 'run_code', { code: 'await tools.write({})' }), false)
})

test('referencedRunCodeTools extracts dot and bracket access', () => {
  const names = referencedRunCodeTools('await tools.read({}); await tools["grep"]({}); tools.lsp({})')
  assert.deepEqual(names.sort(), ['grep', 'lsp', 'read'])
})

test('tool groups: mapping, filtering and block reasons', () => {
  assert.equal(toolGroupOf('read'), 'file')
  assert.equal(toolGroupOf('terminal_send'), 'terminal')
  assert.equal(toolGroupOf('job_output'), 'terminal')
  assert.equal(toolGroupOf('lsp'), 'lsp')
  assert.equal(toolGroupOf('mcp__fs__read'), 'mcp')
  assert.equal(toolGroupOf('dsh_delegate'), 'delegate')
  assert.equal(toolGroupOf('dsh_attach_file'), 'attach')

  const groups = { ...DEFAULT_ENABLED_GROUPS, terminal: false }
  const tools = [{ name: 'read' }, { name: 'terminal_send' }, { name: 'run_code' }]
  assert.deepEqual(filterToolsByGroups(tools, groups).map((t) => t.name), ['read', 'run_code'])
  assert.equal(groupBlockReason('terminal_send', {}, groups), '工具分组「终端」已在悬浮栏禁用')
  assert.equal(groupBlockReason('read', {}, groups), null)
  assert.ok((groupBlockReason('run_code', { code: 'await tools.terminal_send({})' }, groups) || '').includes('终端'))
})

test('normalizeEnabledGroups fills defaults and ignores junk', () => {
  const groups = normalizeEnabledGroups({ file: false, bogus: 1 })
  assert.equal(groups.file, false)
  assert.equal(groups.terminal, true)
  assert.equal(Object.keys(groups).length, 6)
})

test('TOP_LEVEL_READONLY_TOOLS advertises the attach/skill bridge tools', () => {
  assert.ok(TOP_LEVEL_READONLY_TOOLS.includes('dsh_attach_file'))
  assert.ok(TOP_LEVEL_READONLY_TOOLS.includes('dsh_get_skill'))
  assert.ok(TOP_LEVEL_READONLY_TOOLS.includes('dsh_delegate_status'))
})

test('TOP_LEVEL_READONLY_TOOLS treats load_workspace_dependencies as read-only', () => {
  assert.ok(TOP_LEVEL_READONLY_TOOLS.includes('load_workspace_dependencies'))
  assert.equal(isReadonlyTool('load_workspace_dependencies', {}), true)
})

test('tool group labels: 6 pills in order with 图片 for attachment', () => {
  assert.deepEqual([...TOOL_GROUPS], ['file', 'terminal', 'lsp', 'mcp', 'delegate', 'attach'])
  assert.deepEqual(TOOL_GROUPS.map((g) => GROUP_LABELS[g]), ['文件', '终端', 'LSP', 'MCP', '委派', '图片'])
})
