/**
 * Vendor the shared protocol runtime into the extension bundle.
 *
 * Chromium service workers cannot resolve bare module specifiers
 * (no node_modules lookup, no import map), so the single runtime import of
 * '@dsh-web-agent/protocol' in dist/background/ws-client.js would kill the
 * service worker at startup. Copy the protocol's built entry next to the
 * SW bundle and rewrite that specifier to a relative path.
 */
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const scriptDir = dirname(fileURLToPath(import.meta.url))
const packageRoot = join(scriptDir, '..')
const protocolEntry = join(packageRoot, '..', 'protocol', 'dist', 'index.js')
if (!existsSync(protocolEntry)) {
  throw new Error(
    `vendoring failed: ${protocolEntry} not found — build @dsh-web-agent/protocol first (pnpm -r build)`,
  )
}
const sharedDir = join(packageRoot, 'dist', 'shared')
mkdirSync(sharedDir, { recursive: true })
cpSync(protocolEntry, join(sharedDir, 'protocol.js'))

const backgroundDir = join(packageRoot, 'dist', 'background')
let replacements = 0
for (const file of readdirSync(backgroundDir).filter((f) => f.endsWith('.js'))) {
  const path = join(backgroundDir, file)
  const source = readFileSync(path, 'utf8')
  const rewritten = source.replace(
    /from\s+(['"])@dsh-web-agent\/protocol\1/g,
    "from '../shared/protocol.js'",
  )
  if (rewritten !== source) replacements += 1
  if (rewritten.includes('@dsh-web-agent/protocol')) {
    throw new Error(`vendoring failed: unrewritten bare protocol import remains in ${file}`)
  }
  if (rewritten !== source) writeFileSync(path, rewritten)
}
console.log(`vendored protocol runtime into dist/shared/protocol.js (rewrote ${replacements} file(s))`)
