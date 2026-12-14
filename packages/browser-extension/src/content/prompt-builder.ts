/**
 * Builds the compact tool-injection prompt for webpage AIs. Instead of dumping
 * the full JSON Schema (verbose, token-hungry and hard for smaller models to
 * follow), it renders a single-line signature per tool:
 *
 *   - name(arg1*: string, arg2?: 'a'|'b') — short description
 *
 * where `*` marks a required argument, `?` an optional one, arrays render as
 * `type[]`, enums as `'a'|'b'`, and the description is the first sentence
 * truncated at a word boundary to 100 characters.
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

/** Cut a too-long string at a word boundary so it never ends mid-word. */
function truncateAtWord(text: string, max: number): string {
  if (text.length <= max) return text
  const budget = Math.max(1, max - 1)
  const slice = text.slice(0, budget)
  const lastSpace = slice.lastIndexOf(' ')
  const cut = lastSpace > max * 0.5 ? slice.slice(0, lastSpace) : slice
  return cut.trimEnd() + '…'
}

/**
 * First sentence of a description, whitespace-collapsed. ASCII terminators
 * (. ! ?) only end a sentence at a whitespace/EOL boundary, so dots inside
 * filenames such as "SKILL.md" do not split the sentence. Long sentences are
 * truncated at a word boundary instead of mid-word.
 */
function firstSentence(text: string): string {
  if (!text) return ''
  const normalized = text.replace(/\s+/g, ' ').trim()
  if (!normalized) return ''

  let end = normalized.length
  for (let i = 0; i < normalized.length; i += 1) {
    const ch = normalized[i]
    if (ch === '。' || ch === '！' || ch === '？') {
      end = i + 1
      break
    }
    if (ch === '.' || ch === '!' || ch === '?') {
      const next = normalized[i + 1]
      if (next === undefined || /\s/.test(next)) {
        end = i + 1
        break
      }
    }
  }

  let sentence = normalized.slice(0, end).trim()
  if (!sentence) sentence = normalized
  if (sentence.length > MAX_DESC_CHARS) sentence = truncateAtWord(sentence, MAX_DESC_CHARS)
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
  if (context.agentPreset) lines.push('- Agent 预设 (agentPreset)：' + context.agentPreset)
  if (context.sessionStatus) lines.push('- 会话状态 (sessionStatus)：' + context.sessionStatus)
  if (context.sessionLastTurn !== undefined) lines.push('- 最近回合 (sessionLastTurn)：' + context.sessionLastTurn)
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
 * Sections: (1) bridge call protocol with routing rules derived from the
 * actual (group-filtered) tool list, (2) DSH runtime context,
 * (3) directly callable tools + capability notes for present bridge tools,
 * (4) DSH skills catalog. presentationMode is never rendered.
 */
export function buildToolsSystemPrompt(
  input: ToolsListResult | readonly ExposedToolSchema[],
): string {
  const result: ToolsListResult = Array.isArray(input)
    ? { tools: input }
    : (input as ToolsListResult)
  const tools = result.tools ?? []

  const hasTool = (name: string): boolean => tools.some((tool) => tool.name === name)
  // "Native" = any directly exposed DSH tool that is not a bridge builtin.
  const hasNative = tools.some((tool) => !tool.name.startsWith('dsh_'))
  const hasDelegate = hasTool('dsh_delegate')
  const hasDelegateStatus = hasTool('dsh_delegate_status')
  const hasDelegateCancel = hasTool('dsh_delegate_cancel')
  const hasAttach = hasTool('dsh_attach_file')
  const hasGetSkill = hasTool('dsh_get_skill')
  const hasPtc = hasTool('dsh_ptc')
  const ptcCallableTools = result.ptcCallableTools ?? []

  const lines: string[] = []

  lines.push('# DSH Web Agent')
  lines.push('')
  lines.push('## 1) Web 桥接调用协议')
  lines.push('调用本地工具时，只输出 ```json 块（同轮不要夹带问句或说明）：')
  lines.push('{"dsh_action":"call","name":"tool_name","purpose":"简短原因","arguments":{}}')
  lines.push('- 一轮可包含一个或多个调用块；不要臆造未列出的工具。')
  if (!hasNative && hasPtc) {
    lines.push('- PTC 模式：原生工具不在顶层暴露；多步确定性批处理用 dsh_ptc 编写程序、经 tools.* 在 DSH 内一次完成（console.log 输出进展、return 返回值即结果；0 DSH token、零污染历史），不要在顶层直接调用 read / write / edit / terminal_*。')
  } else if (!hasNative && hasDelegate) {
    lines.push('- 当前仅注入桥内置工具（PTC 模式或原生工具分组关闭）：本地文件 / 终端 / LSP / MCP 等任务统一通过 dsh_delegate 委派给 DSH 执行，不要直接调用 read / write / edit / terminal_*。')
  } else if (!hasNative) {
    lines.push('- 当前仅注入桥内置工具，没有可直接执行文件 / 终端任务的工具。')
  }
  // Routing ladder: single-step native -> deterministic batch via dsh_ptc ->
  // reasoning / continuous work via session delegate -> parallel side tasks
  // via isolated delegate. Each rung renders only when its tool is injected.
  if (hasNative) {
    lines.push('- 单步操作可直接调用下方列出的原生工具（如 read / write / edit / glob / grep、terminal_* 等）。')
  }
  if (hasPtc) {
    lines.push('- 多步确定性批处理 → dsh_ptc（PTC 模式，0 DSH token、零污染历史）：按下方 tools.* 签名在 DSH 内编写一段程序，用 console.log 输出进展、以 return 返回值作为结果，内部经 tools.* 一次完成多步确定性调用（不要在顶层直调原生工具）。')
  }
  if (hasDelegate) {
    lines.push('- 多步 / 复杂 / 长耗时任务用 dsh_delegate(mode: "session")（默认首选）：需要推理或连续开发且复用主会话仓库上下文时走它。单轨主任务（包括首次仓库审查 / 分析）必须默认用 mode: "session"，不要用 isolated。')
    lines.push('- 仅当主会话正忙、需要并行支线，或明确防污染的独立任务时，才用 dsh_delegate(mode: "isolated")：并行、独立或防污染任务专用。')
  }
  if (hasNative && hasDelegate) {
    lines.push('- 若某工具分组被禁用或调用被权限拦截，也可改走 dsh_delegate。')
  }
  if (hasAttach) {
    lines.push('- 要让网页端查看本地图片/截图，用 dsh_attach_file 直接附加到当前对话。')
  }
  lines.push('')

  const runtimeLines = runtimeContextLines(result.runtimeContext)
  if (runtimeLines.length > 0) {
    lines.push('## 2) DSH 运行时上下文')
    lines.push(...runtimeLines)
    lines.push('')
  }

  const instructions = result.projectInstructions
  if (instructions && instructions.content) {
    lines.push('## 项目指令（AGENTS.md / CLAUDE.md）')
    if (instructions.sources.length > 0) lines.push('- 来源：' + instructions.sources.join('、'))
    lines.push('')
    lines.push(instructions.content)
    if (instructions.truncated) {
      lines.push('')
      lines.push('（项目指令较长，已截断；完整内容请通过 dsh_delegate 让 DSH 读取上述来源文件。）')
    }
    lines.push('')
  }

  lines.push('## 3) 可直接调用的工具')
  if (tools.length > 0) {
    for (const tool of tools) lines.push(formatCompactToolSignature(tool))
  } else {
    lines.push('（无）')
  }

  if (hasPtc && ptcCallableTools.length > 0) {
    lines.push('')
    lines.push('### dsh_ptc 内可调用的 tools.*')
    for (const tool of ptcCallableTools) lines.push(formatCompactToolSignature(tool))
  }

  const capabilityNotes: string[] = []
  if (hasDelegate) {
    capabilityNotes.push('- dsh_delegate：委派任务给 DSH 主模型执行。')
    capabilityNotes.push('  · mode: "isolated"：仅当主会话正忙、并行支线或明确防污染的独立任务时才用；派生一次性干净子代理（零污染主会话、支持多路并发 async: true）；同轮多个 isolated 块真并行执行并按原序汇总（session 为串行）；若返回 ISOLATED_UNAVAILABLE 则改用 mode: "session"。')
    capabilityNotes.push('  · resume_job_id：isolated 任务失败或完成后，可传 resume_job_id 恢复/续接该 job，沿用其隔离上下文继续未完工作。')
    capabilityNotes.push('  · mode: "session"（默认）：单轨主任务（包括首次仓库审查 / 分析）必须默认用它；共享绑定会话上下文、串行执行；会话正忙会立即返回 SESSION_BUSY:（请等待、先取消，或改用 mode: "isolated"）。')
    capabilityNotes.push('  · on_busy（仅 session 且会话正忙时）：默认 "reject" 返回 SESSION_BUSY；"steer" 直接插话到当前运行轮次纠偏；"queue" 排入下一轮自动接续（二者立即返回结构化结果，无独立 jobId）。')
    capabilityNotes.push('  · context：传 2–5 行增量简报（两次委派之间新增的决策、观察或文件改动），避免信息断层。')
    if (hasDelegateStatus) {
      capabilityNotes.push('  · 主会话状态先行：调用 dsh_delegate(mode: "session") 前可先用 dsh_delegate_status()（省略 job_id）查询绑定主会话状态；空闲直接发，忙碌时用 wait_ms 等待空闲、on_busy: "steer" 纠偏、on_busy: "queue" 接续下轮、dsh_delegate_cancel 中止，或改用 mode: "isolated"。')
      capabilityNotes.push('  · async: true：后台执行并立即返回 jobId；用 dsh_delegate_status(job_id, wait_ms≤300000) 轮询，running 时含 elapsedMs 与进度字段（stepCount / lastTool / lastStep / inbox），完成时返回 running / completed / failed / cancelled 及结果。')
    }
  }
  if (hasDelegateCancel) {
    capabilityNotes.push('- dsh_delegate_cancel(job_id)：仅取消 async: true 任务；session 模式会真正中止底层 DSH 当前轮并等待空闲、清空未消费 inbox（独立任务优先用 isolated，避免历史上下文串扰），isolated 会中止并销毁子代理（失败返回 CANCEL_FAILED / CANCEL_TIMEOUT）；同步调用无 jobId，需通过悬浮栏中断。')
    capabilityNotes.push('  · 控制旁路：dsh_delegate_cancel、dsh_delegate_status 与 on_busy: "steer" | "queue" 不被在途调用阻塞，直发网关且必回执。')
  }
  if (capabilityNotes.length > 0) {
    lines.push('')
    lines.push('### 工具能力说明')
    lines.push(...capabilityNotes)
  }

  const skills = skillLines(result.skills)
  if (skills.length > 0) {
    lines.push('')
    lines.push('## 4) DSH Skills 目录')
    lines.push(...skills)
    const skillHints: string[] = []
    if (hasGetSkill) {
      skillHints.push('调用 `dsh_get_skill`（参数 {name}）读取其 SKILL.md、path 与 references/示例清单')
    }
    if (hasDelegate) {
      skillHints.push('也可用 `dsh_delegate` 委派 DSH 主模型按该 skill 读取具体文件并执行')
    }
    if (skillHints.length > 0) {
      lines.push('')
      lines.push('需要某个 skill 的完整说明时：' + skillHints.join('；') + '。')
    }
  }

  return lines.join('\n')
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
