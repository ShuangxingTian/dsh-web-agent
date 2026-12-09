/**
 * Builds the compact tool-injection prompt for webpage AIs. Instead of dumping
 * the full JSON Schema (verbose, token-hungry and hard for smaller models to
 * follow), it renders a single-line signature per tool:
 *
 *   - name(arg1*: string, arg2?: 'a'|'b') — short description
 *
 * where `*` marks a required argument, `?` an optional one, arrays render as
 * `type[]`, enums as `'a'|'b'`, and the description is the first sentence
 * truncated to 100 characters.
 */

import type {
  ExposedToolSchema,
  RuntimeContextInfo,
  SkillCatalogEntry,
  ToolsListResult,
} from '@dsh-web-agent/protocol'

const MAX_DESC_CHARS = 100

function quoteEnumValue(value: unknown): string {
  return `'${String(value)}'`
}

function compactType(schema: Record<string, unknown> | undefined): string {
  if (!schema || typeof schema !== 'object') return 'any'

  if (Array.isArray(schema.enum) && schema.enum.length > 0) {
    return schema.enum.map(quoteEnumValue).join('|')
  }

  const type = schema.type
  if (Array.isArray(type)) {
    const parts = type
      .filter((entry): entry is string => typeof entry === 'string')
      .map((entry) => primitiveType(entry, schema))
    return parts.length > 0 ? parts.join('|') : 'any'
  }
  if (typeof type === 'string') return primitiveType(type, schema)
  if (schema.properties && typeof schema.properties === 'object') return 'object'
  return 'any'
}

function primitiveType(type: string, schema: Record<string, unknown>): string {
  if (type === 'array') {
    const items = schema.items as Record<string, unknown> | undefined
    return `${compactType(items)}[]`
  }
  return type
}

/** First sentence of a description, whitespace-collapsed and capped at 100 chars. */
function firstSentence(text: string): string {
  if (!text) return ''
  const normalized = text.replace(/\s+/g, ' ').trim()
  if (!normalized) return ''
  const match = normalized.match(/^[\s\S]*?[。！？.!?]/)
  let sentence = (match ? match[0] : normalized).trim()
  if (!sentence) sentence = normalized
  if (sentence.length > MAX_DESC_CHARS) {
    sentence = `${sentence.slice(0, MAX_DESC_CHARS - 1)}…`
  }
  return sentence
}

/** Render a single tool as a compact one-line signature. */
export function formatCompactToolSignature(tool: ExposedToolSchema): string {
  const params =
    tool.parameters && typeof tool.parameters === 'object'
      ? (tool.parameters as Record<string, unknown>)
      : {}
  const properties =
    params.properties && typeof params.properties === 'object'
      ? (params.properties as Record<string, unknown>)
      : {}
  const required = new Set(
    Array.isArray(params.required)
      ? params.required.filter((entry): entry is string => typeof entry === 'string')
      : [],
  )

  const args = Object.keys(properties)
    .map((key) => {
      const propSchema = properties[key] as Record<string, unknown> | undefined
      const marker = required.has(key) ? '*' : '?'
      return `${key}${marker}: ${compactType(propSchema)}`
    })
    .join(', ')

  const head = `- ${tool.name}(${args})`
  const desc = firstSentence(tool.description)
  return desc ? `${head} — ${desc}` : head
}

function runtimeContextLines(context: RuntimeContextInfo | undefined): string[] {
  if (!context) return []
  const lines: string[] = []
  if (context.cwd) lines.push('- 工作目录 (cwd)：' + context.cwd)
  if (context.sandboxMode) lines.push('- 文件沙箱策略 (sandboxMode)：' + context.sandboxMode)
  if (context.approvalPolicy) lines.push('- 审批策略 (approvalPolicy)：' + context.approvalPolicy)
  if (context.presentationMode) lines.push('- 工具呈现模式 (presentationMode)：' + context.presentationMode)
  return lines
}

function skillLines(skills: readonly SkillCatalogEntry[] | undefined): string[] {
  if (!skills || skills.length === 0) return []
  return skills.map((skill) =>
    '- ' + skill.name + (skill.description ? '：' + firstSentence(skill.description) : ''),
  )
}

/**
 * Build the full model-facing system prompt from a complete ToolsListResult
 * (or, for backward compatibility, a bare ExposedToolSchema array).
 *
 * Sections: (1) bridge call protocol, (2) DSH runtime context,
 * (3) directly callable tools (+ PTC run_code guide when ptcTools exist),
 * (4) DSH skills catalog.
 */
export function buildToolsSystemPrompt(
  input: ToolsListResult | readonly ExposedToolSchema[],
): string {
  const result: ToolsListResult = Array.isArray(input)
    ? { tools: input }
    : (input as ToolsListResult)
  const tools = result.tools ?? []
  const ptcTools = result.ptcTools ?? []
  const lines: string[] = []

  lines.push('# DSH Web Agent')
  lines.push('')
  lines.push('## 1) Web 桥接调用协议')
  lines.push('每次调用本地工具，只输出一个 ```json 块（同轮不要夹带问句或说明）：')
  lines.push('{"dsh_action":"call","name":"tool_name","purpose":"简短原因","arguments":{}}')
  lines.push('- 一轮可包含多个调用块；不要臆造未列出的工具。')
  lines.push('- 文件操作用 read / write / edit / glob / grep；命令用 terminal_*；多步子任务用 dsh_delegate。')
  lines.push('')

  const runtimeLines = runtimeContextLines(result.runtimeContext)
  if (runtimeLines.length > 0) {
    lines.push('## 2) DSH 运行时上下文')
    lines.push(...runtimeLines)
    lines.push('')
  }

  lines.push('## 3) 可直接调用的工具')
  if (tools.length > 0) {
    for (const tool of tools) lines.push(formatCompactToolSignature(tool))
  } else {
    lines.push('（无）')
  }

  if (ptcTools.length > 0) {
    lines.push('')
    lines.push('### PTC 模式：用 run_code 批量调用')
    lines.push(
      '本会话处于 PTC 模式：顶层只能直接调用 `run_code`（其余原生工具已折叠进脚本内）。'
        + '在同一个 run_code 脚本里批量读写/搜索可显著减少往返。',
    )
    lines.push(
      '脚本内调用方式：`await tools.<tool>({ 参数 })`，参数名以对应工具 schema 为准；'
        + '返回值为该工具的结构化结果；失败抛出 `ToolCallError`（含 toolName/message，可 try/catch）；'
        + '用 `console.log(...)` / `return` 输出；相互独立的只读调用可用 `Promise.all` 并行。',
    )
    lines.push('调用示例：')
    lines.push('```json')
    lines.push(
      JSON.stringify(
        {
          dsh_action: 'call',
          name: 'run_code',
          arguments: {
            description: '读取 README 并搜索 TODO',
            code:
              'const r = await tools.read({ file_path: "D:/proj/README.md" })\n'
              + 'const hits = await tools.grep({ pattern: "TODO", path: "D:/proj" })\n'
              + 'console.log(r)\n'
              + 'return hits',
          },
        },
        null,
        2,
      ),
    )
    lines.push('```')
    lines.push('脚本内可用的工具（ptcTools）：')
    for (const tool of ptcTools) lines.push(formatCompactToolSignature(tool))
  }

  const skills = skillLines(result.skills)
  if (skills.length > 0) {
    lines.push('')
    lines.push('## 4) DSH Skills 目录')
    lines.push(...skills)
    lines.push('')
    lines.push(
      '需要某个 skill 的完整说明时，调用 `dsh_get_skill`（参数 {name}）读取其 SKILL.md、path 与 references/示例清单'
        + '（再用 run_code 读取具体文件）；也可用 `dsh_delegate` 委派 DSH 主模型按该 skill 执行。',
    )
  }

  return lines.join('\n')
}

/** Backward-compatible alias: build the prompt from a bare tool array. */
export function buildInitToolsPrompt(tools: readonly ExposedToolSchema[]): string {
  return buildToolsSystemPrompt(tools)
}

/**
 * Build the "cross-session handoff" prompt. It asks the current webpage AI to
 * produce a structured, self-contained context blob that can be pasted into a
 * brand-new conversation so the next session can continue without the history.
 */
export function buildHandoffPrompt(): string {
  return [
    '# 跨会话接力 · 请生成接力上下文',
    '',
    '你所在的会话即将结束。请为「新会话」生成一份可直接粘贴的接力上下文，',
    '让接手的新会话无需翻看历史记录即可无缝继续工作。',
    '',
    '请严格按以下小标题输出（中文、结构化、可直接复制）：',
    '',
    '## 1. 会话目标',
    '用 1-3 句话说明本次会话要达成的最终目标。',
    '',
    '## 2. 已完成的工作',
    '逐条列出已完成的改动，说明「改了什么、为什么改」。',
    '',
    '## 3. 关键文件与路径',
    '列出涉及的主要文件/目录的完整路径并注明作用；如有构建产物、报告等也一并列出。',
    '',
    '## 4. 未完成事项',
    '列出尚未完成或待验证的事项，标明当前进度与已知风险。',
    '',
    '## 5. 关键约束与约定',
    '列出必须遵守的约束（技术栈、风格、禁止操作、环境限制、命名约定等）。',
    '',
    '## 6. 下一步建议',
    '给出接手者应优先执行的 1-3 个具体下一步动作。',
    '',
    '要求：',
    '- 只输出上述接力上下文本身，不要寒暄，也不要额外提问。',
    '- 涉及文件请写完整路径；涉及代码请点名关键函数/符号。',
    '- 保持精炼，便于直接粘贴到新会话继续工作。',
  ].join('\n')
}
