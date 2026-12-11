# dsh-web-agent

面向 [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness) 的**双向网页 AI 桥接插件与 MV3 浏览器扩展**。

不反代、不离开官方网页端，通过真实 Chromium 浏览器独立 Profile（`isolated-edge`）与本地 `127.0.0.1` WebSocket 网关，在 **DSH 本地工作区** 与 **Gemini / ChatGPT / DeepSeek / Claude 网页端** 之间建立双向闭环。

## 核心能力

- **零侵入挂载**：以标准 `dsh.bundle`（`cordis.patch.yml`）方式通过 `link:` 挂载到 DSH Profile，无需修改 `deepseek-harness` 源码。
- **方向 A（网页 AI → DSH 本体）**：
  - 直接桥接 DSH 原生 `ctx.tools`（文件读写、检索、会话历史、Skill、终端等），自动截断超长输出并落盘 `spill`。
  - 内置 **`dsh_delegate`** 双模式委派：`mode: 'session'`（默认，在当前绑定会话内多轮连续修改；会话正忙时可通过 `on_busy: 'steer' | 'queue' | 'reject'`（默认）直接插话当前运行轮次、排入下一轮自动接续或拒绝）与 `mode: 'isolated'`（基于绑定会话 cwd/权限/skills 派生一次性干净子 Agent，零污染主会话）；两者均支持 `async: true` + `dsh_delegate_status` 轮询（`wait_ms≤300000`，running 时返回 `elapsedMs` 与进度字段 `stepCount`/`lastTool`/`lastStep`/`inbox`）、`dsh_delegate_cancel` 取消（清未消费 inbox）。同轮多个 `isolated` 块真并行执行并按原序汇总（session 串行）；`dsh_delegate_cancel`、`dsh_delegate_status` 与 on_busy steer/queue 走非阻塞控制面旁路且必回执，中断时 Web 侧必收到终态 `INTERRUPTED` 回包。
  - **多会话显式绑定与防串台**：每个网页标签页独立维护 `targetSessionId`（默认自动跟随活跃 DSH 会话，可手动锁定到指定会话，按 origin+pathname 持久化）；`tools.list` 返回 `sessionInfo` 与 `availableSessions`，切换会话自动触发 `contextUpdate` 并刷新 cwd / AGENTS.md / skills；结果回填前校验页面未切换对话，杜绝跨会话串台。
  - **模式感知与隔离 PTC**：工具暴露对齐宿主 `agentPreset`（`standard` / `ptc` / `minimal` / `cordis`），PTC 模式仅暴露隔离原生的 `dsh_ptc`（经 `ctx.ptcRuntime` one-shot 运行、子调用零会话日志写入，禁顶层直调原生工具）；无参 `dsh_delegate_status()` 即可查询绑定主会话实时状态（idle/running、`agentPreset`、lastTurn）。
  - 网页悬浮条支持实时红/绿连接灯、一键「注入工具」、`请求 / 只读 / 全权` 三档审批切换、文件/终端/LSP/MCP/PTC/委派/图片 7 个工具分组（含 `PTC`）切换、双主题自定义会话下拉（自动跟随 / 锁定指定会话）、自由拖拽与滚动日志抽屉。
- **方向 B（DSH 本体 → 网页 AI）**：
  - 将网页端注册为外部 `SubagentProvider`（`web-ai` / `web_ai_subagent`），DSH 主模型可按任务级委派网页端完成架构评审或长上下文分析，避开高频 step 风控与系统提示词冲突。
  - `web_ai_launch` 支持 `newTab` / `targetSessionId`：真新建返回 `status: 'opened'`，复用忙碌/异会话绑定标签页时返回 `warning`；TabPool 按会话归属隔离标签页（跨会话偷用以 `TAB_BOUND_TO_OTHER_SESSION:` 拒绝，无可用标签以 `TAB_BUSY:` fail-fast 拒绝）；`/api/status` 每标签透出 `clientId` / `boundSessionId` / `effectiveSessionId` / `pageStatus` / `leased` 及顶层 `waiters`。
- **DSH 桌面端原生右侧栏面板**：
  - 在 DSH 右侧栏起始页注册 **Web AI 桥接** 卡片（快捷键 `Ctrl+Shift+W`），点击即可查看本地网关连接状态、活跃 DSH 会话（标题 + 工作区目录）与已打开标签页，并一键启动/聚焦 Gemini、ChatGPT、DeepSeek、Claude（直连本地控制接口，不消耗模型 token）。
- **防冻结隔离浏览器**：
  - 默认启动独立 Edge/Chrome Profile，携带 `--disable-sync` 及防后台冻结/节流参数，避免标签页被系统休眠；重连或再次点击站点时优先聚焦已有标签页，保留当前对话与已选模型。

## 仓库结构

```text
dsh-web-agent/
├── packages/
│   ├── protocol/           # 本地 WS 帧协议、工具与标签页类型定义
│   ├── dsh-plugin/         # DSH Host 插件（WS 网关、TabPool、ToolBridge、WebSubagentProvider、Launcher）与桌面端右侧栏 UI
│   └── browser-extension/  # 极薄 MV3 扩展（Service Worker、站点适配器、悬浮条、紧凑提示词与工具解析器）
├── AGENTS.md               # 仓库结构、分层纪律与工程不变量说明
└── pnpm-workspace.yaml
```

## 环境要求

- Node.js `>= 24.0.0`
- pnpm
- Microsoft Edge 或 Google Chrome
- DeepSeek Harness (DSH) 桌面端或 CLI

## 快速开始

### 1. 安装依赖并构建

```bash
pnpm install
pnpm run build
```

### 2. 挂载到 DSH Profile（本地 `link:` 示例）

编辑 DSH 桌面端 Profile 的 `package.json`（Windows 默认路径：`C:\Users\<用户名>\.dsh\profiles\desktop\package.json`；macOS/Linux：`~/.dsh/profiles/desktop/package.json`），在 `dsh.profile.bundles` 和 `dependencies` 中加入本插件（将路径替换为你的实际克隆目录）：

```json
{
  "name": "dsh-profile-desktop",
  "private": true,
  "dsh": {
    "profile": {
      "bundles": [
        "@deepseek-ai/dsh-base",
        "@deepseek-ai/dsh-web-app",
        "@dsh-web-agent/dsh-plugin"
      ]
    }
  },
  "dependencies": {
    "@dsh-web-agent/dsh-plugin": "link:/path/to/dsh-web-agent/packages/dsh-plugin"
  }
}
```

> Windows 路径示例：`"link:D:/Code/dsh-web-agent/packages/dsh-plugin"`（使用正斜杠 `/`）。

在 Profile 目录执行一次安装并重启 DSH 桌面端：

```bash
cd ~/.dsh/profiles/desktop
pnpm install
```

默认配置见 `packages/dsh-plugin/cordis.patch.yml`（如果克隆路径与默认不同，可同步修改或删除其中的 `extensionDir`，留空时会自动解析同仓库下的 `packages/browser-extension`）：

- 本地监听地址：`127.0.0.1:18765`（端口占用时自动回退至随机端口）
- 默认工具白名单：文件读写/检索、会话查询、终端、Skill、LSP/MCP 及 `dsh_delegate`、`dsh_ptc`（默认屏蔽 `run_code` 与原始 `subagent*` / `wait_agent` 防会话损坏与游离回调）
- 注册外部子代理工具：`web_ai_subagent`（`provider: web-ai`，支持 `gemini` / `chatgpt` / `deepseek` / `claude`）

### 3. 启动并配对浏览器

- **推荐方式**：打开 DSH 右侧栏「开始」页，点击 **Web AI 桥接**（或按 `Ctrl+Shift+W`），直接点击目标站点卡片（如 **Google Gemini**）一键启动隔离浏览器并自动完成配对。

- **对话触发**：也可在 DSH 对话中调用 `web_ai_launch` / `web_ai_status`。

配对完成后，网页右下角悬浮条左侧状态灯变绿；点击「注入工具」即可让网页 AI 使用本地 DSH 工具。

## 安全模型

- **仅绑定本地回环**：网关仅监听 `127.0.0.1`，拒绝无 `Origin` 请求，仅放行扩展与 DSH 桌面端受信任来源（`chrome-extension://`、`moz-extension://`、`dsh-app://`、`http://127.0.0.1:*`、`http://localhost:*`）。
- **一次性握手 + 会话续约**：每次启动/配对签发带 TTL 的一次性 `handshakeToken`；首次握手消费后换发 `sessionToken` 供重连使用；DSH 重启导致 `4001 Unauthorized` 时自动清理失效 session token 并退避重试重新配对。
- **默认只读与双向防环**：`attachToolBridge` 默认只暴露只读工具，`dsh_delegate` 与写/终端工具均受 `allowTools` / `denyTools` 显式门控；`web_ai_subagent` 通过 `maxDepth` 防止递归委派死锁。

## 开发与测试

```bash
# 提交前全绿门禁（涵盖 typecheck、build、node --check、两包全量测试及 architecture.test.mjs 静态 0 环检查）
pnpm verify
```

单测基线（2026-12-10）：dsh-plugin 143 项 + browser-extension 151 项 = 294 项全绿；另需确认全仓 0 循环依赖。架构与工程不变量见 [AGENTS.md](./AGENTS.md)。

## License

MIT
