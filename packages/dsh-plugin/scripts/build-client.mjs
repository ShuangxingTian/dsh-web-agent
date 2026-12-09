// Assembles dist/client.js from src/client/ fragments (no bundler dependency).
// Fragments are plain script bodies concatenated, in order, inside the
// DSH __ModuleLoader__ factory wrapper; each line is indented to match the
// historical single-file layout so the output format is unchanged.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const fragments = ['state.js', 'api.js', 'panel.js', 'host.js'];

const head = [
  'window.__ModuleLoader__.load({',
  "  id: '@dsh-web-agent/dsh-plugin',",
  '  factory: (require) => {',
  '    var module = { exports: {} };',
  '    var exports = module.exports;',
  "    const React = require('react');",
  '    const h = React.createElement;',
  '    const { useCallback, useEffect, useState } = React;',
  '',
  "    const WEB_AI_ID = '@dsh-web-agent/dsh-plugin';",
  "    const WEB_AI_KIND = 'web-ai';",
  "    const COMMAND_ID = 'webAi.open';",
  '',
].join('\n');

const tail = ['', '    return module.exports;', '  },', '});', ''].join('\n');

function indent(text) {
  return text
    .split('\n')
    .map((line) => (line ? '    ' + line : line))
    .join('\n');
}

const body = fragments
  .map((name) =>
    indent(readFileSync(join(here, '..', 'src', 'client', name), 'utf8').replace(/\n+$/, '')),
  )
  .join('\n\n');

mkdirSync(join(here, '..', 'dist'), { recursive: true });
writeFileSync(join(here, '..', 'dist', 'client.js'), head + body + tail);
console.log('wrote dist/client.js from src/client/{' + fragments.join(', ') + '}');
