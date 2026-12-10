// 架构纪律静态单测（纯 Node，无第三方依赖）。
//
// 静态解析全部 .ts 的 import / export...from / 副作用 import / 字面量动态
// import(...)（含 import type 与内联 type 说明符），断言：
//   1) protocol 包零外部/跨包导入（裸 specifier 一律失败，相对导入只能落在
//      protocol 包内）；
//   2) dsh-plugin 严格单向分层 index.ts -> bridge/ -> transport/+compat/
//      -> protocol（compat 不导入 bridge/transport/src-index，transport 不
//      导入 bridge/compat/src-index，bridge 对 transport 的导入必须全部为
//      type-only）；
//   3) dsh-plugin 与 browser-extension 两边都 0 循环依赖（含 type-only 边，
//      裸 @dsh-web-agent/protocol 解析到 packages/protocol/src/index.ts）；
//   4) dist/client.js 用 vm.Script 构造通过（语法合法）；
//   5) cordis.patch.yml 的 allowTools 列表项不含 run_code 且含 dsh_ptc
//      （只按列表项解析，注释里的 run_code 不算）。
//
// 本测试只做静态文本解析，不执行任何源码。变量形式的动态 import(specifier)
// 不是字面量，按任务约定不计入边；字面量动态 import('x') 计为运行时边。

import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import vm from 'node:vm';

// 测试文件位于 packages/dsh-plugin/test/，仓库根为上溯三级（../../..）。
// 用 import.meta.url 定位，并去掉 Windows 路径名前的多余斜杠（/D:/... -> D:/...）。
const TEST_DIR = path.dirname(
  decodeURIComponent(new URL(import.meta.url).pathname).replace(/^\/([A-Za-z]:)/, '$1'),
);
const REPO_ROOT = path.resolve(TEST_DIR, '..', '..', '..');
const PROTOCOL_DIR = path.join(REPO_ROOT, 'packages', 'protocol');
const PROTOCOL_SRC = path.join(PROTOCOL_DIR, 'src');
const PROTOCOL_INDEX = path.join(PROTOCOL_SRC, 'index.ts');
const DSH_PLUGIN_DIR = path.join(REPO_ROOT, 'packages', 'dsh-plugin');
const DSH_SRC = path.join(DSH_PLUGIN_DIR, 'src');
const EXT_SRC = path.join(REPO_ROOT, 'packages', 'browser-extension', 'src');
const CLIENT_JS = path.join(DSH_PLUGIN_DIR, 'dist', 'client.js');
const PATCH_YML = path.join(DSH_PLUGIN_DIR, 'cordis.patch.yml');
const PROTOCOL_SPEC = '@dsh-web-agent/protocol';

function toPosix(p) {
  return p.split(path.sep).join('/');
}

function relToRoot(p) {
  return toPosix(path.relative(REPO_ROOT, p));
}

function isInside(dir, p) {
  const r = path.relative(dir, p);
  return r === '' || (r !== '..' && !r.startsWith('..' + path.sep) && !path.isAbsolute(r));
}

function walkTs(dir) {
  const out = [];
  if (!existsSync(dir)) return out;
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  );
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkTs(full));
    else if (entry.isFile() && entry.name.endsWith('.ts')) out.push(full);
  }
  return out;
}

// 去注释（保留字符串），避免注释里的 import 字样被误解析为边。
function stripComments(src) {
  const BT = '\u0060';
  let out = '';
  let state = 'code';
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    const d = i + 1 < src.length ? src[i + 1] : '';
    if (state === 'code') {
      if (c === "'") { state = 'sq'; out += c; i += 1; }
      else if (c === '"') { state = 'dq'; out += c; i += 1; }
      else if (c === BT) { state = 'tpl'; out += c; i += 1; }
      else if (c === '/' && d === '/') { state = 'line'; out += ' '; i += 2; }
      else if (c === '/' && d === '*') { state = 'block'; out += ' '; i += 2; }
      else { out += c; i += 1; }
    } else if (state === 'line') {
      if (c === '\n') { state = 'code'; out += c; }
      i += 1;
    } else if (state === 'block') {
      if (c === '*' && d === '/') { state = 'code'; i += 2; }
      else { if (c === '\n') out += c; i += 1; }
    } else if (state === 'sq' || state === 'dq') {
      out += c; i += 1;
      if (c === '\\') { if (i < src.length) { out += src[i]; i += 1; } }
      else if ((state === 'sq' && c === "'") || (state === 'dq' && c === '"')) state = 'code';
    } else {
      // 模板字符串：内部原样保留（其插值表达式里的 import 字样极罕见，
      // 且下方解析只认 import ... from '...' 形态，不会被普通文本凑成边）。
      out += c; i += 1;
      if (c === '\\') { if (i < src.length) { out += src[i]; i += 1; } }
      else if (c === BT) state = 'code';
    }
  }
  return out;
}

// 判断一条 import/export...from 的子句是否为纯 type-only：
// - 'import type ...' / 'export type ...' 直接为 type-only；
// - 否则须为纯具名导入且每个说明符都带内联 type 前缀、且无默认/命名空间绑定。
function clauseIsTypeOnly(clause) {
  const t = clause.trim();
  if (/^type(\s|\{|\*|$)/.test(t)) return true;
  const open = t.indexOf('{');
  const close = t.lastIndexOf('}');
  if (open === -1 || close === -1 || close < open) return false;
  if (t.slice(0, open).trim() !== '') return false;
  const inner = t
    .slice(open + 1, close)
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  return inner.length > 0 && inner.every((s) => /^type\s+/.test(s));
}

// 静态解析一条边：{ kind, spec, typeOnly }
// kind: 'import' | 'export' | 'side-effect' | 'dynamic'
function parseEdges(sourceText) {
  const src = stripComments(sourceText);
  const edges = [];
  let m;
  const reFrom = /\b(import|export)\b([^;]*?)\bfrom\s*(['"])([^'"]+)\3/g;
  while ((m = reFrom.exec(src)) !== null) {
    const clause = m[2];
    // 子句里出现 '(' 或 '=' 说明匹配跨越了普通语句（如 export const x = ...），不是导入子句。
    if (/[=()]/.test(clause)) continue;
    if (!/^\s*(type(\s|\{|\*)|\{|\*|[A-Za-z_$])/.test(clause)) continue;
    edges.push({ kind: m[1], spec: m[4], typeOnly: clauseIsTypeOnly(clause) });
  }
  const reSide = /\bimport\s*(['"])([^'"]+)\1/g;
  while ((m = reSide.exec(src)) !== null) {
    edges.push({ kind: 'side-effect', spec: m[2], typeOnly: false });
  }
  const reDyn = /\bimport\s*\(\s*(['"])([^'"]+)\1\s*\)/g;
  while ((m = reDyn.exec(src)) !== null) {
    edges.push({ kind: 'dynamic', spec: m[2], typeOnly: false });
  }
  return edges;
}

// 把相对 specifier 按 TS 源码约定解析到实际 .ts 文件（.js -> .ts 等）。
function tryResolveAsTs(base) {
  const candidates = [];
  if (base.endsWith('.d.ts') || base.endsWith('.ts')) {
    candidates.push(base);
  } else if (base.endsWith('.js')) {
    candidates.push(base.slice(0, -3) + '.ts', base.slice(0, -3) + '.d.ts', base);
  } else if (base.endsWith('.mjs') || base.endsWith('.cjs')) {
    candidates.push(base);
  } else {
    candidates.push(
      base + '.ts',
      base + '.d.ts',
      base + '.js',
      path.join(base, 'index.ts'),
      path.join(base, 'index.d.ts'),
    );
  }
  for (const c of candidates) {
    if (existsSync(c) && statSync(c).isFile()) return c;
  }
  return null;
}

// 解析边的目标：裸 @dsh-web-agent/protocol 映射到 protocol 入口；
// 相对导入解析到 .ts 文件；其余裸 specifier 记为 external。
function resolveEdgeTarget(fromFile, spec) {
  if (spec === PROTOCOL_SPEC) return { external: false, kind: 'protocol', file: PROTOCOL_INDEX };
  if (spec.startsWith(PROTOCOL_SPEC + '/')) {
    const rest = spec.slice(PROTOCOL_SPEC.length + 1);
    const file =
      tryResolveAsTs(path.join(PROTOCOL_SRC, rest)) ||
      tryResolveAsTs(path.join(PROTOCOL_DIR, rest));
    return { external: false, kind: 'protocol', file };
  }
  if (spec.startsWith('.') || spec.startsWith('/')) {
    const lexical = path.resolve(path.dirname(fromFile), spec);
    return { external: false, kind: 'relative', file: tryResolveAsTs(lexical), lexical };
  }
  return { external: true, kind: 'bare', file: null };
}

function collectEdges(srcDir) {
  const files = walkTs(srcDir);
  const edges = [];
  for (const file of files) {
    for (const e of parseEdges(readFileSync(file, 'utf8'))) {
      edges.push({
        fromFile: file,
        fromRel: relToRoot(file),
        kind: e.kind,
        spec: e.spec,
        typeOnly: e.typeOnly,
        target: resolveEdgeTarget(file, e.spec),
      });
    }
  }
  return { files, edges };
}

// 建图（含 type-only 边）：节点为源文件，protocol 入口作为被映射节点加入。
function buildGraph(srcDir) {
  const { files, edges } = collectEdges(srcDir);
  const adjacency = new Map(files.map((f) => [f, new Set()]));
  const unresolved = [];
  for (const e of edges) {
    if (e.target.external) continue;
    if (!e.target.file) {
      if (e.target.kind === 'relative') unresolved.push(e.fromRel + ' -> ' + e.spec);
      continue;
    }
    if (!adjacency.has(e.target.file)) adjacency.set(e.target.file, new Set());
    adjacency.get(e.fromFile).add(e.target.file);
  }
  return { files, edges, adjacency, unresolved };
}

// Tarjan 强连通分量：找出所有环（分量大小 > 1 或自环）。
function findCycles(adjacency) {
  const index = new Map();
  const low = new Map();
  const onStack = new Set();
  const stack = [];
  const cycles = [];
  let counter = 0;
  function visit(v) {
    index.set(v, counter);
    low.set(v, counter);
    counter += 1;
    stack.push(v);
    onStack.add(v);
    for (const w of adjacency.get(v) || []) {
      if (!adjacency.has(w)) adjacency.set(w, new Set());
      if (!index.has(w)) {
        visit(w);
        low.set(v, Math.min(low.get(v), low.get(w)));
      } else if (onStack.has(w)) {
        low.set(v, Math.min(low.get(v), index.get(w)));
      }
    }
    if (low.get(v) === index.get(v)) {
      const scc = [];
      let w;
      do {
        w = stack.pop();
        onStack.delete(w);
        scc.push(w);
      } while (w !== v);
      const selfLoop = (adjacency.get(v) || new Set()).has(v);
      if (scc.length > 1 || selfLoop) cycles.push(scc);
    }
  }
  for (const v of adjacency.keys()) {
    if (!index.has(v)) visit(v);
  }
  return cycles;
}

function formatCycles(cycles) {
  return cycles.map((scc) => scc.map(relToRoot).sort().join(' <-> '));
}

function dshLayer(relToSrc) {
  const posix = toPosix(relToSrc);
  if (posix === 'index.ts') return 'index';
  const head = posix.split('/')[0];
  if (head === 'bridge' || head === 'transport' || head === 'compat') return head;
  return 'other';
}

function parseAllowTools(ymlText) {
  const lines = ymlText.split(/\r?\n/);
  let start = -1;
  let keyIndent = 0;
  let inlineItems = null;
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (trimmed === '' || trimmed.startsWith('#')) continue;
    const m = lines[i].match(/^(\s*)allowTools\s*:\s*(.*)$/);
    if (m) {
      start = i;
      keyIndent = m[1].length;
      const rest = m[2].trim();
      if (rest.startsWith('[')) {
        inlineItems = rest
          .replace(/^\[/, '')
          .replace(/\].*$/, '')
          .split(',')
          .map((s) => s.trim().replace(/^['"]|['"]$/g, ''))
          .filter((s) => s.length > 0);
      }
      break;
    }
  }
  if (start === -1) return null;
  if (inlineItems) return inlineItems;
  const items = [];
  for (let i = start + 1; i < lines.length; i += 1) {
    const raw = lines[i];
    const trimmed = raw.trim();
    if (trimmed === '' || trimmed.startsWith('#')) continue;
    const m = raw.match(/^(\s*)-\s+(.*)$/);
    if (!m) break;
    if (m[1].length <= keyIndent) break;
    const value = m[2]
      .replace(/\s+#.*$/, '')
      .trim()
      .replace(/^['"]|['"]$/g, '')
      .split(/\s+/)[0];
    if (value) items.push(value);
  }
  return items;
}

test('protocol 包零外部/跨包导入', () => {
  assert.ok(existsSync(PROTOCOL_INDEX), 'protocol 入口应存在: ' + relToRoot(PROTOCOL_INDEX));
  const { files, edges } = collectEdges(PROTOCOL_SRC);
  assert.ok(files.length >= 1, 'protocol/src 应至少包含 index.ts');
  assert.ok(files.includes(PROTOCOL_INDEX), 'protocol/src/index.ts 应被扫描到');
  const violations = [];
  for (const e of edges) {
    const where = e.fromRel + ' [' + e.kind + '] ' + e.spec;
    if (e.spec.startsWith('.')) {
      const lexical = path.resolve(path.dirname(e.fromFile), e.spec);
      if (!isInside(PROTOCOL_DIR, lexical)) {
        violations.push(where + ' 相对导入落到 protocol 包之外');
      }
    } else {
      violations.push(where + ' 裸 specifier（protocol 叶子包不允许任何外部/跨包导入）');
    }
  }
  assert.deepEqual(violations, [], 'protocol 存在外部/跨包导入:\n' + violations.join('\n'));
});

test('dsh-plugin 分层：compat 不导入 bridge/transport/src-index', () => {
  assert.ok(existsSync(DSH_SRC), 'dsh-plugin/src 应存在');
  const { files, edges } = collectEdges(DSH_SRC);
  assert.ok(files.length > 0, 'dsh-plugin/src 应有 .ts 文件');
  const violations = [];
  for (const e of edges) {
    const fromLayer = dshLayer(path.relative(DSH_SRC, e.fromFile));
    if (fromLayer !== 'compat') continue;
    if (!e.target.file || !isInside(DSH_SRC, e.target.file)) continue;
    const toLayer = dshLayer(path.relative(DSH_SRC, e.target.file));
    if (toLayer === 'bridge' || toLayer === 'transport' || toLayer === 'index') {
      violations.push(
        e.fromRel + ' (compat) -> ' + relToRoot(e.target.file) + ' (' + toLayer + ') spec=' + e.spec,
      );
    }
  }
  assert.deepEqual(violations, [], 'compat 越层导入:\n' + violations.join('\n'));
});

test('dsh-plugin 分层：transport 不导入 bridge/compat/src-index', () => {
  const { edges } = collectEdges(DSH_SRC);
  const violations = [];
  for (const e of edges) {
    const fromLayer = dshLayer(path.relative(DSH_SRC, e.fromFile));
    if (fromLayer !== 'transport') continue;
    if (!e.target.file || !isInside(DSH_SRC, e.target.file)) continue;
    const toLayer = dshLayer(path.relative(DSH_SRC, e.target.file));
    if (toLayer === 'bridge' || toLayer === 'compat' || toLayer === 'index') {
      violations.push(
        e.fromRel + ' (transport) -> ' + relToRoot(e.target.file) + ' (' + toLayer + ') spec=' + e.spec,
      );
    }
  }
  assert.deepEqual(violations, [], 'transport 越层导入:\n' + violations.join('\n'));
});

test('dsh-plugin 分层：bridge 对 transport 的导入必须全部为 type-only', () => {
  const { files, edges } = collectEdges(DSH_SRC);
  for (const f of files) {
    const layer = dshLayer(path.relative(DSH_SRC, f));
    assert.ok(
      layer === 'index' || layer === 'bridge' || layer === 'transport' || layer === 'compat',
      'dsh-plugin/src 下出现未归类文件（分层检查盲区）: ' + relToRoot(f),
    );
  }
  const bridgeToTransport = [];
  const violations = [];
  for (const e of edges) {
    const fromLayer = dshLayer(path.relative(DSH_SRC, e.fromFile));
    if (fromLayer !== 'bridge') continue;
    if (!e.target.file || !isInside(DSH_SRC, e.target.file)) continue;
    const toLayer = dshLayer(path.relative(DSH_SRC, e.target.file));
    if (toLayer === 'index') {
      violations.push(e.fromRel + ' (bridge) -> src/index.ts spec=' + e.spec + ' 禁止反向导入入口');
    }
    if (toLayer === 'transport') {
      bridgeToTransport.push(e);
      if (!e.typeOnly) {
        violations.push(
          e.fromRel +
            ' -> ' +
            relToRoot(e.target.file) +
            ' [' +
            e.kind +
            '] spec=' +
            e.spec +
            ' bridge 对 transport 必须是 type-only（import type 或内联 type）',
        );
      }
    }
  }
  // 现状 bridge/index.ts 与 bridge/web-subagent.ts 对 transport 有 type 边，
  // 以此确保上面的 type-only 检查不是空过。
  assert.ok(
    bridgeToTransport.length > 0,
    '应存在 bridge -> transport 的 type 边（现状：bridge/index.ts、bridge/web-subagent.ts）',
  );
  assert.deepEqual(violations, [], 'bridge 分层违规:\n' + violations.join('\n'));
});

test('dsh-plugin 0 循环依赖（含 type-only 边）', () => {
  assert.ok(existsSync(PROTOCOL_INDEX), 'protocol 入口应存在以便映射裸 specifier');
  const { files, edges, adjacency, unresolved } = buildGraph(DSH_SRC);
  assert.ok(files.length > 0, 'dsh-plugin/src 应有 .ts 文件');
  assert.ok(edges.length > 0, '应解析到导入边，避免空过');
  assert.deepEqual(unresolved, [], '存在未解析相对导入（图不完整）:\n' + unresolved.join('\n'));
  const cycles = findCycles(adjacency);
  assert.deepEqual(formatCycles(cycles), [], 'dsh-plugin 存在循环依赖:\n' + formatCycles(cycles).join('\n'));
});

test('browser-extension 0 循环依赖（含 type-only 边）', () => {
  assert.ok(existsSync(EXT_SRC), 'browser-extension/src 应存在');
  assert.ok(existsSync(PROTOCOL_INDEX), 'protocol 入口应存在以便映射裸 specifier');
  const { files, edges, adjacency, unresolved } = buildGraph(EXT_SRC);
  assert.ok(files.length > 0, 'browser-extension/src 应有 .ts 文件');
  assert.ok(edges.length > 0, '应解析到导入边，避免空过');
  assert.deepEqual(unresolved, [], '存在未解析相对导入（图不完整）:\n' + unresolved.join('\n'));
  const cycles = findCycles(adjacency);
  assert.deepEqual(
    formatCycles(cycles),
    [],
    'browser-extension 存在循环依赖:\n' + formatCycles(cycles).join('\n'),
  );
});

test('dist/client.js 语法合法（vm.Script 构造通过）', () => {
  assert.ok(existsSync(CLIENT_JS), 'dist/client.js 应已构建存在: ' + relToRoot(CLIENT_JS));
  const code = readFileSync(CLIENT_JS, 'utf8');
  assert.ok(code.length > 0, 'dist/client.js 不应为空');
  assert.doesNotThrow(() => {
    new vm.Script(code, { filename: CLIENT_JS });
  }, 'dist/client.js 应能被 vm.Script 解析');
});

test('cordis.patch.yml allowTools 不含 run_code 且含 dsh_ptc', () => {
  assert.ok(existsSync(PATCH_YML), 'cordis.patch.yml 应存在: ' + relToRoot(PATCH_YML));
  const items = parseAllowTools(readFileSync(PATCH_YML, 'utf8'));
  assert.ok(items !== null, '应找到 allowTools 列表');
  assert.ok(items.length > 0, 'allowTools 列表不应为空（解析应命中列表项而非注释）');
  assert.ok(!items.includes('run_code'), 'allowTools 不应包含 run_code，实际为: ' + items.join(', '));
  assert.ok(items.includes('dsh_ptc'), 'allowTools 应包含 dsh_ptc，实际为: ' + items.join(', '));
});
