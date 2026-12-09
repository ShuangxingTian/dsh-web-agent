import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { createContext, runInNewContext } from 'node:vm'

const plain = (v) => JSON.parse(JSON.stringify(v))

function loadState() {
  const code = readFileSync(new URL('../src/client/state.js', import.meta.url), 'utf8')
  const store = new Map()
  const localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => { store.set(k, String(v)) },
    removeItem: (k) => { store.delete(k) },
  }
  const sandbox = { localStorage, console }
  createContext(sandbox)
  const state = runInNewContext(code + '\nDshClientState', sandbox)
  return { state, store, localStorage }
}

test('parseDismissed tolerates absent/corrupt/non-object payloads', () => {
  const { state } = loadState()
  assert.deepEqual(plain(state.parseDismissed(null)), {})
  assert.deepEqual(plain(state.parseDismissed('')), {})
  assert.deepEqual(plain(state.parseDismissed('not json')), {})
  assert.deepEqual(plain(state.parseDismissed('"str"')), {})
  assert.deepEqual(plain(state.parseDismissed('5')), {})
  assert.deepEqual(plain(state.parseDismissed('{"a":3}')), { a: 3 })
})

test('load/saveDismissed round-trip through localStorage key', () => {
  const { state, store } = loadState()
  assert.deepEqual(plain(state.loadDismissed()), {})
  state.saveDismissed({ s1: 7 })
  assert.equal(store.get('dsh_web_agent_dismissed_sessions'), '{"s1":7}')
  assert.deepEqual(plain(state.loadDismissed()), { s1: 7 })
  store.set('dsh_web_agent_dismissed_sessions', 'corrupt{')
  assert.deepEqual(plain(state.loadDismissed()), {})
})

test('reconcileDismissed reappears sessions on running status or seq growth only', () => {
  const { state } = loadState()
  const prev = { a: 5, b: 5, c: 5, d: 0 }
  const sessions = [
    { sessionId: 'a', seq: 5, status: 'idle' },
    { sessionId: 'b', seq: 6, status: 'idle' },
    { sessionId: 'c', seq: 5, status: 'running' },
    { sessionId: 'd', status: 'idle' },
    { sessionId: 'e', seq: 99, status: 'running' },
  ]
  const { next, changed } = state.reconcileDismissed(prev, sessions)
  assert.equal(changed, true)
  assert.deepEqual(plain(next), { a: 5, d: 0 })
  assert.deepEqual(prev, { a: 5, b: 5, c: 5, d: 0 }, 'prev untouched')
  const calm = state.reconcileDismissed({ a: 5 }, [{ sessionId: 'a', seq: 5, status: 'idle' }])
  assert.equal(calm.changed, false)
  assert.deepEqual(plain(calm.next), { a: 5 })
})

test('dismissSessionValue records seq (0 when absent) immutably', () => {
  const { state } = loadState()
  const prev = { x: 1 }
  const next = state.dismissSessionValue(prev, { sessionId: 's', seq: 9 })
  assert.deepEqual(plain(next), { x: 1, s: 9 })
  assert.deepEqual(prev, { x: 1 })
  assert.deepEqual(plain(state.dismissSessionValue({}, { sessionId: 's' })), { s: 0 })
})

test('visibleSessions filters dismissed sessions preserving order', () => {
  const { state } = loadState()
  const all = [{ sessionId: 'a' }, { sessionId: 'b' }, { sessionId: 'c' }]
  assert.deepEqual(plain(state.visibleSessions(all, { b: 0 }).map((s) => s.sessionId)), ['a', 'c'])
  assert.deepEqual(plain(state.visibleSessions(all, {}).map((s) => s.sessionId)), ['a', 'b', 'c'])
})

test('platformName and workspaceName label helpers', () => {
  const { state } = loadState()
  assert.equal(state.platformName('gemini'), 'Gemini')
  assert.equal(state.platformName('chatgpt'), 'ChatGPT')
  assert.equal(state.platformName('deepseek'), 'DeepSeek')
  assert.equal(state.platformName('foo'), 'Foo')
  assert.equal(state.platformName(''), '')
  assert.equal(state.workspaceName('D:\\Code\\dsh-web-agent'), 'dsh-web-agent')
  assert.equal(state.workspaceName(''), '')
})

test('sessionLabelFor composes title/workspace with fallbacks', () => {
  const { state } = loadState()
  const byId = new Map([['s1', { title: 'T', cwd: 'D:/w/ws' }], ['s2', { cwd: 'D:/w/ws' }]])
  assert.equal(state.sessionLabelFor(byId, 's1'), 'T（ws）')
  assert.equal(state.sessionLabelFor(byId, 's2'), 's2（ws）')
  assert.equal(state.sessionLabelFor(byId, 'missing'), 'missing')
  assert.equal(state.sessionLabelFor(byId, ''), '(未绑定)')
})

test('assembled dist/client.js loads through __ModuleLoader__ and registers safely', () => {
  const code = readFileSync(new URL('../dist/client.js', import.meta.url), 'utf8')
  let captured = null
  const sandbox = { console }
  sandbox.window = { __ModuleLoader__: { load: (cfg) => { captured = cfg } } }
  createContext(sandbox)
  runInNewContext(code, sandbox)
  assert.ok(captured, 'loader config captured')
  assert.equal(captured.id, '@dsh-web-agent/dsh-plugin')
  const fakeReact = {
    createElement: () => null,
    Fragment: 'Fragment',
    useCallback: (fn) => fn,
    useEffect: () => {},
    useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
  }
  const fakeRequire = (name) => {
    assert.equal(name, 'react')
    return fakeReact
  }
  const exportsObj = captured.factory(fakeRequire)
  assert.deepEqual(plain(exportsObj.inject), ['slots', 'sidebarRightTabs', 'sidebarRight'])
  assert.equal(typeof exportsObj.apply, 'function')
  exportsObj.apply({})
  exportsObj.apply(null)
})
