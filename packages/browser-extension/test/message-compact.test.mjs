import assert from 'node:assert/strict'
import test from 'node:test'
import { isBridgeProtocolMessage } from '../dist/content/message-compact.js'

function fenced(obj) {
  return '前置说明\n\n```json\n' + JSON.stringify(obj) + '\n```\n后置说明'
}

test('isBridge: recognizes a dsh_action call block', () => {
  assert.equal(isBridgeProtocolMessage(fenced({ dsh_action: 'call', name: 'dsh_delegate', arguments: {} })), true)
})

test('isBridge: recognizes a dsh_action result block', () => {
  assert.equal(
    isBridgeProtocolMessage(fenced({ dsh_action: 'result', callId: 'c1', status: 'success', output: 'ok' })),
    true,
  )
})

test('isBridge: recognizes the injected DSH Web Agent prompt', () => {
  const text = '# DSH Web Agent\n\n## 1) Web 桥接调用协议\n{"dsh_action":"call","name":"tool_name"}'
  assert.equal(isBridgeProtocolMessage(text), true)
  // Leading whitespace before the heading is tolerated.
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
  assert.equal(isBridgeProtocolMessage('{"action":"call","name":"read"}'), false, 'missing dsh_action')
  assert.equal(isBridgeProtocolMessage('{"dsh_action":"other","name":"x"}'), false, 'neither call nor result')
  assert.equal(isBridgeProtocolMessage('{"dsh_action":"call"}'), true, 'bare call is still a protocol message')
})

test('isBridge: dsh_action unquoted is not a JSON protocol key', () => {
  assert.equal(isBridgeProtocolMessage('a message mentioning dsh_action and a call'), false)
})
