import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import {
  MAX_LOGS,
  appendLogEntry,
  computeSessionLabel,
  computeSiteLabelText,
  connDotTitle,
  formatIsolatedElapsed,
  formatSessionOptionLabel,
  isolatedRunningText,
  logsKeyFor,
  nextTheme,
  parseLogs,
  parseStoredPosition,
  parseStoredTheme,
  pendingRepliesButtonText,
  permissionButtonText,
  resolveStoredPermission,
  serializeLogs,
  serializePosition,
  shortenSessionId,
  timeStamp,
  toggleGroup,
  workspaceName,
} from '../dist/ui/floating-bar-state.js'
import { FLOATING_BAR_STYLES } from '../dist/ui/floating-bar-styles.js'

const entry = (text, level = 'idle', time = '10:00:00') => ({ time, text, level })

test('parseLogs validates entries, filters bad levels and tolerates corruption', () => {
  assert.deepEqual(parseLogs(null), [])
  assert.deepEqual(parseLogs(''), [])
  assert.deepEqual(parseLogs('not json'), [])
  assert.deepEqual(parseLogs('{"a":1}'), [])
  const raw = JSON.stringify([
    entry('ok'),
    { time: 't', text: 'bad level', level: 'loud' },
    { time: 5, text: 'bad time', level: 'idle' },
    null,
    'nope',
    entry('warned', 'warn'),
  ])
  const parsed = parseLogs(raw)
  assert.equal(parsed.length, 2)
  assert.equal(parsed[0].text, 'ok')
  assert.equal(parsed[1].level, 'warn')
})

test('parseLogs caps restored logs at MAX_LOGS keeping the head', () => {
  const many = Array.from({ length: 55 }, (_, i) => entry('log-' + i))
  const parsed = parseLogs(JSON.stringify(many))
  assert.equal(parsed.length, MAX_LOGS)
  assert.equal(parsed[0].text, 'log-0')
  assert.equal(MAX_LOGS, 50)
})

test('appendLogEntry prepends immutably and trims beyond the cap', () => {
  let list = []
  for (let i = 0; i < 55; i++) list = appendLogEntry(list, entry('m' + i))
  assert.equal(list.length, 50)
  assert.equal(list[0].text, 'm54')
  assert.equal(list[49].text, 'm5')
  const frozen = [entry('a')]
  const next = appendLogEntry(frozen, entry('b'))
  assert.equal(frozen.length, 1, 'input untouched')
  assert.equal(next[0].text, 'b')
})

test('serializeLogs round-trips through parseLogs; logsKeyFor prefixes the pathname', () => {
  const list = [entry('one'), entry('two', 'error')]
  assert.deepEqual(parseLogs(serializeLogs(list)), list)
  assert.equal(logsKeyFor('/app/chat'), 'dsh-web-agent:logs:/app/chat')
})

test('timeStamp zero-pads local time', () => {
  assert.equal(timeStamp(new Date(2026, 0, 2, 3, 4, 5)), '03:04:05')
  assert.equal(timeStamp(new Date(2026, 11, 31, 23, 59, 58)), '23:59:58')
})

test('theme parsing and toggling', () => {
  assert.equal(parseStoredTheme('light'), 'light')
  assert.equal(parseStoredTheme('dark'), 'dark')
  assert.equal(parseStoredTheme('blue'), null)
  assert.equal(parseStoredTheme(null), null)
  assert.equal(parseStoredTheme(undefined), null)
  assert.equal(nextTheme('light'), 'dark')
  assert.equal(nextTheme('dark'), 'light')
})

test('resolveStoredPermission honours mode first, then the legacy autoApprove migration', () => {
  assert.equal(resolveStoredPermission({ permissionMode: 'readonly' }), 'readonly')
  assert.equal(resolveStoredPermission({ permissionMode: 'full', autoApprove: false }), 'full')
  assert.equal(resolveStoredPermission({ autoApprove: true }), 'full')
  assert.equal(resolveStoredPermission({ autoApprove: false }), 'ask')
  assert.equal(resolveStoredPermission({ permissionMode: 'bogus', autoApprove: true }), 'full')
  assert.equal(resolveStoredPermission({}), null)
  assert.equal(resolveStoredPermission({ permissionMode: 'bogus' }), null)
})

test('permissionButtonText uses the shared labels', () => {
  assert.equal(permissionButtonText('ask'), '请求权限')
  assert.equal(permissionButtonText('readonly'), '只读自动')
  assert.equal(permissionButtonText('full'), '完全权限')
})

test('toggleGroup flips immutably', () => {
  const groups = { file: true }
  const next = toggleGroup(groups, 'file')
  assert.equal(next.file, false)
  assert.equal(groups.file, true)
})

test('workspaceName extracts the last path segment for both separator styles', () => {
  assert.equal(workspaceName('D:\\Code\\dsh-web-agent'), 'dsh-web-agent')
  assert.equal(workspaceName('D:/Code/dsh-web-agent/'), 'dsh-web-agent')
  assert.equal(workspaceName('proj'), 'proj')
  assert.equal(workspaceName(''), '')
  assert.equal(workspaceName(undefined), '')
})

test('computeSiteLabelText fallbacks: title+ws, title, ws, site only', () => {
  const base = { siteName: 'Gemini' }
  assert.equal(computeSiteLabelText({ ...base, sessionInfo: { title: 'T', cwd: 'D:/w/ws' } }), 'DSH · T（ws）')
  assert.equal(computeSiteLabelText({ ...base, sessionInfo: { title: 'T' } }), 'DSH · T')
  assert.equal(computeSiteLabelText({ ...base, sessionInfo: { cwd: 'D:/w/ws' } }), 'DSH · Gemini（ws）')
  assert.equal(computeSiteLabelText(base), 'DSH · Gemini')
})

test('computeSessionLabel prefixes auto-follow only when nothing is selected', () => {
  const info = { title: 'T', cwd: 'D:/w/ws' }
  assert.equal(computeSessionLabel({ siteName: 'Gemini', sessionInfo: info, selectedSessionId: 's1' }), 'T（ws）')
  assert.equal(computeSessionLabel({ siteName: 'Gemini', sessionInfo: info, selectedSessionId: '' }), '自动跟随 · T（ws）')
  assert.equal(computeSessionLabel({ siteName: 'Gemini', selectedSessionId: '' }), '自动跟随 · Gemini')
})

test('connDotTitle and pendingRepliesButtonText wording', () => {
  assert.equal(connDotTitle(true, 'auto'), '已连接 DSH · auto · 点击重连')
  assert.equal(connDotTitle(false, 'auto'), '未连接 DSH · auto · 点击重连')
  assert.equal(pendingRepliesButtonText(0), '待回填')
  assert.equal(pendingRepliesButtonText(1), '待回填')
  assert.equal(pendingRepliesButtonText(3), '待回填 (3)')
})

test('position parse/serialize round-trip and rejection of malformed values', () => {
  assert.deepEqual(parseStoredPosition(serializePosition(12, 34)), { left: 12, top: 34 })
  assert.equal(parseStoredPosition(null), null)
  assert.equal(parseStoredPosition('not json'), null)
  assert.equal(parseStoredPosition('{"left":"12","top":34}'), null)
  assert.equal(parseStoredPosition('{"left":12}'), null)
})

test('floating bar template has a single .wrap and cleans stale hosts before mount (regression)', () => {
  const src = readFileSync(new URL('../dist/ui/floating-bar.js', import.meta.url), 'utf8')
  const count = (needle) => src.split(needle).length - 1
  assert.equal(count('class="wrap"'), 1, 'exactly one .wrap in template')
  assert.equal(count('id="wrap"'), 1)
  assert.equal(count('id="pill"'), 1)
  const cleanup = src.indexOf("querySelectorAll('#dsh-web-agent-root')")
  assert.ok(cleanup >= 0, 'stale host cleanup present')
  assert.ok(cleanup < src.indexOf('createElement('), 'cleanup runs before creating the new host')
})

test('floating bar: ptc group pill carries an explanatory tooltip', () => {
  const src = readFileSync(new URL('../dist/ui/floating-bar.js', import.meta.url), 'utf8')
  assert.ok(src.includes('PTC 程序通道'), 'ptc tooltip text present in the built floating bar')
  assert.ok(src.includes('tools.*'), 'tooltip explains the tools.* program transport')
})

test('shortenSessionId collapses UUID-shaped session ids to the first segment', () => {
  assert.equal(shortenSessionId('session-ae262cb2-b0f6-4665-9abc-0123456789ab'), 'session-ae262cb2')
  assert.equal(shortenSessionId('ae262cb2-b0f6-4665-9abc-0123456789ab'), 'ae262cb2')
  assert.equal(shortenSessionId('sess-1'), 'sess-1')
  assert.equal(shortenSessionId(''), '')
  assert.equal(shortenSessionId('  session-ae262cb2-b0f6-4665-9abc-0123456789ab  '), 'session-ae262cb2')
})

test('shortenSessionId truncates over-long non-UUID ids with an ellipsis', () => {
  const long = 'session-' + 'x'.repeat(40)
  const shortened = shortenSessionId(long)
  assert.ok(shortened.length <= 24, 'capped length: ' + shortened.length)
  assert.ok(shortened.endsWith('…'), 'ellipsis terminator')
  assert.ok(long.startsWith(shortened.slice(0, -1)), 'prefix preserved')
})

test('formatSessionOptionLabel: compact text + full hover title', () => {
  const full = formatSessionOptionLabel({
    sessionId: 'session-ae262cb2-b0f6-4665-9abc-0123456789ab',
    title: '  My Long Session Title  ',
    cwd: 'D:/code/some-project',
  })
  assert.equal(full.text, 'My Long Session Title（some-project）')
  assert.ok(full.title.includes('My Long Session Title'), 'title keeps the full session title')
  assert.ok(full.title.includes('session-ae262cb2-b0f6-4665-9abc-0123456789ab'), 'title keeps the full session id')
  assert.ok(full.title.includes('D:/code/some-project'), 'title keeps the workspace path')

  const untitled = formatSessionOptionLabel({ sessionId: 'session-ae262cb2-b0f6-4665-9abc-0123456789ab', cwd: 'D:/code/proj' })
  assert.equal(untitled.text, 'session-ae262cb2（proj）', 'untitled sessions fall back to the shortened id')

  const bare = formatSessionOptionLabel({ sessionId: 'sess-9' })
  assert.equal(bare.text, 'sess-9')
  assert.equal(bare.title, 'sess-9')
})

test('floating bar styles: color-scheme per theme + session menu width/ellipsis constraints', () => {
  assert.ok(FLOATING_BAR_STYLES.includes('color-scheme: dark'), 'dark color-scheme present')
  assert.ok(FLOATING_BAR_STYLES.includes('color-scheme: light'), 'light color-scheme present')
  assert.ok(FLOATING_BAR_STYLES.includes('.session-menu'), 'custom session menu styled')
  assert.ok(FLOATING_BAR_STYLES.includes('left: 0; right: 0'), 'menu spans the picker width only')
  assert.ok(FLOATING_BAR_STYLES.includes('max-width: 100%'), 'menu width capped at drawer width')
  assert.ok(FLOATING_BAR_STYLES.includes('text-overflow: ellipsis'), 'item ellipsis present')
  assert.ok(FLOATING_BAR_STYLES.includes('white-space: nowrap'), 'item single-line present')
  assert.ok(FLOATING_BAR_STYLES.includes('overflow: hidden'), 'item overflow hidden present')
  assert.ok(FLOATING_BAR_STYLES.includes('max-height: 220px'), 'menu scroll cap present')
  assert.ok(FLOATING_BAR_STYLES.includes('overflow-y: auto'), 'menu scrolls internally')
  assert.ok(!FLOATING_BAR_STYLES.includes('#session-select'), 'native select styles removed')
})

test('isolatedRunningText formats live elapsed time (fresh session, sessionLastTurn===0 safe)', () => {
  assert.equal(isolatedRunningText(0), 'isolated 子代理运行中 · 0s')
  assert.equal(isolatedRunningText(12_400), 'isolated 子代理运行中 · 12s')
  assert.equal(formatIsolatedElapsed(59_999), '59s')
  assert.equal(formatIsolatedElapsed(65_000), '1m05s')
  assert.equal(formatIsolatedElapsed(-5), '0s')
  assert.ok(FLOATING_BAR_STYLES.includes('.running-indicator'), 'running indicator styled in pill')
})
