/**
 * Local file IO for the bridge: dsh_attach_file reads (10MB cap, MIME by
 * extension) and oversized-result spill-to-disk handling.
 */

import { mkdir, readFile, stat, unlink, writeFile } from 'node:fs/promises'
import { basename, extname, isAbsolute, join } from 'node:path'
import type { ToolAttachment, ToolCallResult } from '@dsh-web-agent/protocol'
import { sessionCwd } from '../compat/agent.js'
import type { DshAgent } from '../compat/types.js'

export const MAX_ATTACH_BYTES = 10 * 1024 * 1024

export const ATTACH_MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.json': 'application/json',
  '.csv': 'text/csv',
  '.log': 'text/plain',
  '.sv': 'text/plain',
  '.v': 'text/plain',
  '.ts': 'text/plain',
  '.js': 'text/plain',
  '.yaml': 'text/plain',
  '.yml': 'text/plain',
  '.py': 'text/plain',
  '.sh': 'text/plain',
}

export const DEFAULT_MAX_RESULT_CHARS = 12_000

/**
 * Finalizes tool results: passes short output through untouched and spills
 * oversized output to a temp file (head + truncation notice + spillPath).
 */
export class SpillWriter {
  readonly createdFiles = new Set<string>()

  constructor(
    private readonly maxResultChars: number,
    private readonly spillDir: string,
  ) {}

  async finalize(
    callId: string,
    rawText: string,
    isError: boolean,
    contextUpdate?: string,
  ): Promise<ToolCallResult> {
    const withContext = contextUpdate === undefined ? {} : { contextUpdate }
    if (rawText.length <= this.maxResultChars) {
      return {
        callId,
        content: rawText,
        isError,
        ...withContext,
      }
    }

    await mkdir(this.spillDir, { recursive: true, mode: 0o700 })
    const safeId = callId.replace(/[^a-zA-Z0-9_-]/g, '_')
    const spillPath = join(this.spillDir, safeId + '.txt')
    await writeFile(spillPath, rawText, { encoding: 'utf8', mode: 0o700 })
    this.createdFiles.add(spillPath)

    const head = rawText.slice(0, this.maxResultChars)
    const content =
      head + '\n\n[Output truncated at ' + this.maxResultChars + ' chars; full ' + rawText.length + ' chars saved to ' + spillPath + ']'

    return {
      callId,
      content,
      isError,
      truncated: true,
      spillPath,
      ...withContext,
    }
  }

  /** Remove spill files produced during this session (fire-and-forget). */
  cleanup(): void {
    for (const file of this.createdFiles) {
      void unlink(file).catch(() => undefined)
    }
    this.createdFiles.clear()
  }
}

export async function executeAttachFile(
  agent: DshAgent,
  args: Record<string, unknown> | undefined,
  signal: AbortSignal,
): Promise<{ text: string; isError: boolean; attachments?: ToolAttachment[] }> {
  const rawPath = typeof args?.path === 'string' ? args.path.trim() : ''
  if (!rawPath) {
    return { text: 'dsh_attach_file requires a non-empty "path" argument.', isError: true }
  }
  const cwd = sessionCwd(agent)
  const fullPath = isAbsolute(rawPath) ? rawPath : cwd ? join(cwd, rawPath) : rawPath
  let stats
  try {
    stats = await stat(fullPath)
  } catch {
    return { text: '文件不存在或无法读取: ' + fullPath, isError: true }
  }
  if (!stats.isFile()) {
    return { text: '不是普通文件: ' + fullPath, isError: true }
  }
  if (stats.size > MAX_ATTACH_BYTES) {
    return {
      text: '文件过大（' + stats.size + ' bytes），上限为 10MB',
      isError: true,
    }
  }
  let buffer
  try {
    buffer = await readFile(fullPath)
  } catch (err) {
    return { text: '读取文件失败: ' + (err instanceof Error ? err.message : String(err)), isError: true }
  }
  if (signal.aborted) {
    return { text: '已取消', isError: true }
  }
  const name = basename(fullPath)
  const mimeType = ATTACH_MIME_BY_EXT[extname(fullPath).toLowerCase()] ?? 'application/octet-stream'
  const caption = typeof args?.caption === 'string' ? args.caption.trim() : ''
  const lines = ['已附加文件：' + name, 'mimeType: ' + mimeType, 'size: ' + stats.size + ' bytes']
  if (caption) lines.push('caption: ' + caption)
  return {
    text: lines.join('\n'),
    isError: false,
    attachments: [{ name, mimeType, base64: buffer.toString('base64'), size: stats.size }],
  }
}
