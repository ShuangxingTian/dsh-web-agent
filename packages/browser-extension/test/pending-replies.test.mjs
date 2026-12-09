import assert from 'node:assert/strict'
import test from 'node:test'
import { stripZeroWidth } from '../dist/adapters/types.js'
import {
  mergeReplyTexts,
  shouldDeferReply,
  splitFlushable,
} from '../dist/content/pending-replies.js'

test('stripZeroWidth removes zero-width chars and trims', () => {
  assert.equal(stripZeroWidth('  a\u200Bb\u200C\u200D\uFEFFc  '), 'abc')
  assert.equal(stripZeroWidth('\u200B\uFEFF'), '')
  assert.equal(stripZeroWidth('   '), '')
  assert.equal(stripZeroWidth(null), '')
})

test('shouldDeferReply is true only for real (non zero-width) input', () => {
  assert.equal(shouldDeferReply(''), false)
  assert.equal(shouldDeferReply('   '), false)
  assert.equal(shouldDeferReply('\u200B\u200C\u200D\uFEFF'), false)
  assert.equal(shouldDeferReply('用户正在输入'), true)
  assert.equal(shouldDeferReply('hello'), true)
})

test('splitFlushable keeps only replies from the current chat path', () => {
  const items = [
    { formattedText: 'a', originPathname: '/app/chat/1' },
    { formattedText: 'b', originPathname: '/app/chat/2' },
    { formattedText: 'c', originPathname: '/app/chat/1' },
  ]
  const { eligible, dropped } = splitFlushable(items, '/app/chat/1')
  assert.deepEqual(eligible.map((i) => i.formattedText), ['a', 'c'])
  assert.equal(dropped, 1)
})

test('splitFlushable drops everything when the chat switched away', () => {
  const items = [{ originPathname: '/app/chat/1' }]
  const { eligible, dropped } = splitFlushable(items, '/app/chat/9')
  assert.equal(eligible.length, 0)
  assert.equal(dropped, 1)
})

test('mergeReplyTexts joins parked replies with a blank line', () => {
  assert.equal(mergeReplyTexts(['one', 'two']), 'one\n\ntwo')
  assert.equal(mergeReplyTexts([]), '')
})
