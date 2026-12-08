import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import type { SiteId } from '@dsh-web-agent/protocol'

export interface LaunchBrowserOptions {
  readonly gatewayPort: number
  readonly handshakeToken: string
  readonly extensionDir: string
  readonly site?: SiteId
  readonly targetUrl?: string
  readonly profileDir?: string
  readonly executablePath?: string
}

const WINDOWS_BROWSER_CANDIDATES = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
] as const

const MACOS_BROWSER_CANDIDATES = [
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
] as const

const LINUX_BROWSER_CANDIDATES = [
  '/usr/bin/microsoft-edge',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
] as const

export function detectBrowserExecutable(explicitPath?: string): string {
  if (explicitPath) return explicitPath
  const candidates =
    process.platform === 'win32'
      ? WINDOWS_BROWSER_CANDIDATES
      : process.platform === 'darwin'
        ? MACOS_BROWSER_CANDIDATES
        : LINUX_BROWSER_CANDIDATES

  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  throw new Error('Could not locate Microsoft Edge or Google Chrome executable; pass executablePath explicitly.')
}

export function buildHandshakeUrl(options: {
  readonly gatewayPort: number
  readonly handshakeToken: string
  readonly site?: SiteId
  readonly targetUrl?: string
}): string {
  const url = new URL(`http://127.0.0.1:${options.gatewayPort}/dsh-handshake`)
  url.searchParams.set('token', options.handshakeToken)
  url.searchParams.set('site', options.site ?? 'gemini')
  if (options.targetUrl) {
    url.searchParams.set('target', options.targetUrl)
  }
  return url.toString()
}

/**
 * Launches an isolated Edge/Chrome profile with the unpacked extension loaded
 * and opens the local handshake URL so the extension automatically pairs with
 * the running DSH gateway without touching the user's daily browser profile.
 */
export function launchIsolatedBrowser(options: LaunchBrowserOptions): ChildProcess {
  const executable = detectBrowserExecutable(options.executablePath)
  const profileDir = resolve(options.profileDir ?? join(homedir(), '.dsh-web-agent', 'browser-profile'))
  const extensionDir = resolve(options.extensionDir)
  const startUrl = buildHandshakeUrl(options)

  const args = [
    `--user-data-dir=${profileDir}`,
    `--disable-extensions-except=${extensionDir}`,
    `--load-extension=${extensionDir}`,
    // Match webcode isolated-edge flags: keep profile independent and prevent
    // Windows Edge from freezing/throttling background or occluded tabs.
    '--disable-sync',
    '--disable-background-mode',
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows',
    '--disable-features=CalculateNativeWinOcclusion,IntensiveWakeUpThrottling',
    '--no-first-run',
    '--no-default-browser-check',
    startUrl,
  ]

  const child = spawn(executable, args, {
    detached: true,
    stdio: 'ignore',
  })
  child.unref()
  return child
}
