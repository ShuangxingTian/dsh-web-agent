import assert from 'node:assert/strict'
import test from 'node:test'

// Minimal DOM stubs: the shared setPromptText runs against globals.
// `impl` is swapped per test; `onRangeCollapse` lets a fake editor observe
// caret restoration after a select-all delete.
let selectionCoversAll = false
let impl = null
let onRangeCollapse = () => {}
const el = {
  isContentEditable: true,
  textContent: 'my existing draft',
  innerText: undefined,
  focus() {},
  dispatchEvent() { return true },
}
globalThis.document = {
  execCommand(cmd, _ui, value) { return impl.execCommand(cmd, value) },
  createRange() {
    return {
      selectNodeContents() { selectionCoversAll = true },
      setStart() {},
      collapse() { onRangeCollapse() },
    }
  },
}
globalThis.window = {
  getSelection: () => ({ removeAllRanges() {}, addRange() {} }),
}
globalThis.InputEvent = class InputEvent {
  constructor(type, init) { this.type = type; Object.assign(this, init) }
}
globalThis.KeyboardEvent = class KeyboardEvent {
  constructor(type, init) { this.type = type; Object.assign(this, init) }
}
globalThis.HTMLTextAreaElement = class HTMLTextAreaElement {}
globalThis.HTMLInputElement = class HTMLInputElement {}

const { setPromptText, readInputText, normalizePromptText } = await import('../dist/adapters/types.js')

impl = {
  execCommand(cmd, value) {
    if (cmd === 'delete') {
      if (selectionCoversAll) el.textContent = ''
      return selectionCoversAll
    }
    if (cmd === 'insertText') {
      el.textContent += value
      return true
    }
    return false
  },
}

test('setPromptText clears the existing draft before inserting (atomic fill)', async () => {
  await setPromptText(el, 'brand new prompt')
  assert.equal(el.textContent, 'brand new prompt')
  assert.equal(readInputText(el), 'brand new prompt')
})

test('normalizePromptText ignores paragraph spacing differences', () => {
  const source = '```json\n{"a": 1}\n```'
  const quillRendered = '```json\n\n{"a": 1}  \n\n```\n'
  assert.equal(normalizePromptText(quillRendered), normalizePromptText(source))
  assert.notEqual(normalizePromptText('```json'), normalizePromptText(source), 'first-line-only fill still mismatches')
})

test('setPromptText preserves multi-line text in a Quill-like editor (regression)', async () => {
  // Quill-like fake: a select-all delete leaves the selection dangling
  // (caretBroken) and the next insertText only takes the first line, until
  // the caret is explicitly collapsed/restored. innerText renders
  // paragraphs separated by blank lines.
  const events = []
  const q = {
    isContentEditable: true,
    value: 'old draft',
    focus() {},
    dispatchEvent(ev) { events.push(ev.type); return true },
  }
  Object.defineProperty(q, 'innerText', {
    get() { return q.value.split('\n').join('\n\n') },
  })
  Object.defineProperty(q, 'textContent', {
    get() { return q.value },
    set(v) { q.value = v },
  })
  let caretBroken = false
  onRangeCollapse = () => { caretBroken = false }
  impl = {
    execCommand(cmd, value) {
      if (cmd === 'delete') {
        if (selectionCoversAll) { q.value = ''; caretBroken = true }
        return selectionCoversAll
      }
      if (cmd === 'insertText') {
        q.value += caretBroken ? String(value).split('\n')[0] : value
        return true
      }
      return false
    },
  }
  const text = '```json\n{"name": "read", "arguments": {"path": "a.txt"}}\n```'
  await setPromptText(q, text)
  onRangeCollapse = () => {}
  assert.equal(q.value, text, 'all lines survive, not just the first')
  assert.ok(!events.includes('keydown'), 'no bare Enter keydown dispatched')
})

test('setPromptText skips draft-clearing entirely when the editor is empty', async () => {
  const commands = []
  const q = {
    isContentEditable: true,
    value: '',
    focus() {},
    dispatchEvent() { return true },
  }
  Object.defineProperty(q, 'innerText', { get() { return q.value } })
  impl = {
    execCommand(cmd, value) {
      commands.push(cmd)
      if (cmd === 'insertText') { q.value += value; return true }
      return false
    },
  }
  const text = 'line one\nline two'
  await setPromptText(q, text)
  assert.equal(q.value, text)
  assert.ok(!commands.includes('delete'), 'no select-all delete on an empty editor')
})

test('setPromptText never falls back to textContent or Enter on a contenteditable', async () => {
  const events = []
  const q = {
    isContentEditable: true,
    value: '',
    focus() {},
    dispatchEvent(ev) { events.push(ev.type); return true },
  }
  Object.defineProperty(q, 'innerText', { get() { return q.value } })
  Object.defineProperty(q, 'textContent', {
    get() { return q.value },
    set(v) { q.value = v },
  })
  impl = { execCommand: () => false }
  await setPromptText(q, 'must not land via textContent')
  assert.equal(q.value, '', 'editor left untouched instead of a model-breaking overwrite')
  assert.ok(!events.includes('keydown'), 'no Enter keydown dispatched')
})
