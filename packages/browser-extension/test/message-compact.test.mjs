import assert from 'node:assert/strict'
import test from 'node:test'
import {
  assistantTitleFromText,
  classifyBridgeMessage,
  getBridgeMessageSummary,
  isBridgeProtocolMessage,
  orderOutermostElements,
  planCompactionSummaries,
} from '../dist/content/message-compact.js'

function block(obj) {
  return '```json\n' + JSON.stringify(obj) + '\n```'
}

function mixed(prefix, obj) {
  return prefix + '\n\n```json\n' + JSON.stringify(obj) + '\n```'
}

test('isBridge: recognizes a dsh_action call block', () => {
  assert.equal(isBridgeProtocolMessage(block({ dsh_action: 'call', name: 'dsh_delegate', arguments: {} })), true)
})

test('isBridge: recognizes a dsh_action result block', () => {
  assert.equal(isBridgeProtocolMessage(block({ dsh_action: 'result', callId: 'c1', status: 'success', output: 'ok' })), true)
})

test('isBridge: recognizes a truncated (no closing brace) result block', () => {
  const truncated = '```json\n{"dsh_action":"result","callId":"c1","status":"success","output":"xxxxxxxx'
  assert.equal(isBridgeProtocolMessage(truncated), true)
  assert.equal(getBridgeMessageSummary(truncated, { association: true }), '工具结果回填')
})

test('isBridge: recognizes the injected DSH Web Agent prompt', () => {
  const text = '# DSH Web Agent\n\n## 1) Web 桥接调用协议\n{"dsh_action":"call","name":"tool_name"}'
  assert.equal(isBridgeProtocolMessage(text), true)
  assert.equal(isBridgeProtocolMessage('\n\n# DSH Web Agent ...dsh_action here'), true)
})

test('isBridge: never misclassifies ordinary prose', () => {
  assert.equal(isBridgeProtocolMessage('你好，请帮我看看这段代码。'), false)
  assert.equal(isBridgeProtocolMessage('Please call me later.'), false)
  assert.equal(isBridgeProtocolMessage(''), false)
  assert.equal(isBridgeProtocolMessage(null), false)
})

test('isBridge: never misclassifies unrelated JSON', () => {
  assert.equal(isBridgeProtocolMessage('示例 JSON：\n```json\n{"foo":1,"bar":[2,3]}\n```'), false)
  assert.equal(isBridgeProtocolMessage('{"action":"call","name":"read"}'), false)
  assert.equal(isBridgeProtocolMessage('{"dsh_action":"other","name":"x"}'), false)
  assert.equal(isBridgeProtocolMessage('{"dsh_action":"call"}'), true)
})

test('summary: tool result success reports size', () => {
  assert.equal(
    getBridgeMessageSummary(block({ dsh_action: 'result', callId: 'c1', status: 'success', output: 'x'.repeat(1800) })),
    '工具结果回填（成功 · 1.8KB）',
  )
})

test('summary: tool result failure', () => {
  assert.equal(
    getBridgeMessageSummary(block({ dsh_action: 'result', callId: 'c1', status: 'error', output: 'boom' })),
    '工具结果回填（失败）',
  )
})

test('summary: injected prompt', () => {
  const text = '# DSH Web Agent\n\n## 1) Web 桥接调用协议\n{"dsh_action":"call","name":"tool_name"}'
  assert.equal(getBridgeMessageSummary(text), '已注入 DSH 工具与上下文')
})

test('summary: tool call names the tool', () => {
  assert.equal(getBridgeMessageSummary(block({ dsh_action: 'call', name: 'dsh_delegate', arguments: {} })), '调用 dsh_delegate')
})

test('summary: bare call falls back to 工具', () => {
  assert.equal(getBridgeMessageSummary('{"dsh_action":"call"}'), '调用 工具')
})

test('summary: truncated result associates the previous assistant title', () => {
  const truncated = '```json\n{"dsh_action":"result","status":"success","output":"xxxx'
  assert.equal(
    getBridgeMessageSummary(truncated, { association: true, previousAssistantTitle: 'dsh_delegate' }),
    '「dsh_delegate」结果',
  )
})

test('summary: mixed user question keeps a prefix and marks 含回填', () => {
  const text = mixed('请把右下角工具分组改为两行显示', { dsh_action: 'result', status: 'success', output: 'ok' })
  const summary = getBridgeMessageSummary(text, { association: true, previousAssistantTitle: 'dsh_delegate' })
  assert.ok(summary.startsWith('你问：'), String(summary))
  assert.ok(summary.includes('工具分组'), String(summary))
  assert.ok(summary.endsWith('（含回填）'), String(summary))
})

test('classify: distinguishes call / result / inject / null', () => {
  assert.equal(classifyBridgeMessage(block({ dsh_action: 'call', name: 'read' })).kind, 'call')
  assert.equal(classifyBridgeMessage(block({ dsh_action: 'result', status: 'success', output: 'ok' })).kind, 'result')
  assert.equal(classifyBridgeMessage('# DSH Web Agent dsh_action').kind, 'inject')
  assert.equal(classifyBridgeMessage('普通消息'), null)
})

test('assistantTitle: purpose > task > name > first line', () => {
  assert.equal(assistantTitleFromText(block({ dsh_action: 'call', purpose: '整理仓库结构', name: 'dsh_delegate' })), '整理仓库结构')
  assert.equal(assistantTitleFromText(block({ dsh_action: 'call', name: 'grep', arguments: { task: '搜索 TODO' } })), '搜索 TODO')
  assert.equal(assistantTitleFromText(block({ dsh_action: 'call', name: 'read', arguments: {} })), 'read')
  assert.equal(assistantTitleFromText('这是思考摘要首行\n第二行'), '这是思考摘要首行')
})

test('summary: ordinary prose and unrelated JSON return null', () => {
  assert.equal(getBridgeMessageSummary('你好，请帮我看看这段代码。'), null)
  assert.equal(getBridgeMessageSummary('示例 JSON：\n```json\n{"foo":1,"bar":[2,3]}\n```'), null)
  assert.equal(getBridgeMessageSummary('{"action":"call","name":"read"}'), null)
  assert.equal(getBridgeMessageSummary('{"dsh_action":"other","name":"x"}'), null)
  assert.equal(getBridgeMessageSummary(''), null)
  assert.equal(getBridgeMessageSummary(null), null)
})

test('orderOutermostElements: drops nested children and keeps DOM order (no double mark)', () => {
  const order = { asst: 1, outer: 2, inner: 2.5 }
  const cmp = (self, other) => (order[self.id] < order[other.id] ? 4 : 2)
  const make = (id, contains = []) => ({ element: { id, contains: (o) => contains.includes(o.id), compareDocumentPosition: (o) => cmp({ id }, o) } })
  const inner = make('inner')
  const outer = make('outer', ['inner'])
  const asst = make('asst')
  const out = orderOutermostElements([inner, outer, asst])
  assert.deepEqual(out.map((i) => i.element.id), ['asst', 'outer'], 'nested inner dropped, DOM order kept')
})

test('planCompactionSummaries: result associates the assistant title nearest ABOVE, not below', () => {
  const call = (purpose) => block({ dsh_action: 'call', purpose, name: 'dsh_delegate', arguments: {} })
  const res = block({ dsh_action: 'result', status: 'success', output: 'ok' })
  const plans = planCompactionSummaries([
    { role: 'assistant', text: call('上一条调用') },
    { role: 'user', text: res },
    { role: 'assistant', text: call('后一条调用') },
    { role: 'user', text: res },
  ])
  assert.equal(plans[0].role, 'assistant')
  assert.equal(plans[1].summary, '「上一条调用」结果', 'must use the assistant ABOVE')
  assert.equal(plans[3].summary, '「后一条调用」结果', 'second result uses its own preceding call')
})

test('planCompactionSummaries: ordinary assistant/user bubbles plan null (single render only)', () => {
  const plans = planCompactionSummaries([
    { role: 'assistant', text: '这是普通回答，不是工具调用。' },
    { role: 'user', text: '这是普通用户提问。' },
  ])
  assert.deepEqual(plans, [null, null])
})
