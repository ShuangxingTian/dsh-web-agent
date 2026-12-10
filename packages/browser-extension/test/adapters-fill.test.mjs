import assert from 'node:assert/strict'
import test from 'node:test'

// Minimal DOM stubs: the shared setPromptText runs against globals.
let selectionCoversAll = false
const el = {
  isContentEditable: true,
  textContent: 'my existing draft',
  innerText: undefined,
  focus() {},
  dispatchEvent() { return true },
}
globalThis.document = {
  execCommand(cmd, _ui, value) {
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
  createRange() {
    return { selectNodeContents() { selectionCoversAll = true } }
  },
}
globalThis.window = {
  getSelection: () => ({ removeAllRanges() {}, addRange() {} }),
}
globalThis.InputEvent = class InputEvent {
  constructor(type, init) { this.type = type; Object.assign(this, init) }
}
globalThis.HTMLTextAreaElement = class HTMLTextAreaElement {}
globalThis.HTMLInputElement = class HTMLInputElement {}

const { setPromptText, readInputText } = await import('../dist/adapters/types.js')

test('setPromptText clears the existing draft before inserting (atomic fill)', async () => {
  await setPromptText(el, 'brand new prompt')
  assert.equal(el.textContent, 'brand new prompt')
  assert.equal(readInputText(el), 'brand new prompt')
})
