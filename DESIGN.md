# dsh-web-agent 架构与协议设计

## 1. 目标与边界

`dsh-web-agent` 是一个标准的 DeepSeek Harness (`dsh`) 外部插件包 + 极薄 Manifest V3 浏览器扩展，用于在**不离开官方网页端、不做协议反代**的前提下，实现：

1. **方向 A（网页 AI → DSH 本体）**：让 Gemini、ChatGPT、DeepSeek 等网页端 AI 直接调用 `dsh` 当前会话的本地插件工具（`fs`、`shell`、`lsp`、`mcp`、`skill` 等）以及 `dsh` 本地子代理（`subagent`）。
2. **方向 B（DSH 本体 → 网页 AI）**：将网页端 AI 注册为 `dsh` 的外部 `SubagentProvider`（`start` 模式），让 `dsh` 主 Agent、Workflow 或 Team 可以把深度分析、架构审查或长文推理任务委派给网页端执行。
3. **零核心侵入**：通过 `dsh.bundle`（`cordis.patch.yml`）挂载，仅依赖 `dsh` 的 Service Definitions，自动随上游插件更新获得新能力。

## 2. 仓库结构

```text
dsh-web-agent/
├── package.json                     # pnpm monorepo 根配置
├── pnpm-workspace.yaml
├── tsconfig.base.json
├── DESIGN.md
└── packages/
    ├── protocol/                    # 共享双向 WS 协议类型与校验工具
    ├── dsh-plugin/                  # 可通过 dsh plugin 安装的 Cordis 插件包
    │   ├── cordis.patch.yml
    │   └── src/
    │       ├── index.ts             # Cordis 插件入口（注册网关、工具桥、外部 Subagent）
    │       ├── gateway.ts           # 127.0.0.1 WS Server + Token 握手 + 双向 RPC
    │       ├── tab-pool.ts          # Tab 注册表、独占锁、站点路由与并发控制
    │       ├── tool-bridge.ts       # 方向 A：ctx.tools 映射与 spill 截断（规划中）
    │       ├── subagent.ts          # 方向 B：外部 SubagentProvider（规划中）
    │       └── launcher.ts          # 独立 Edge/Chrome Profile 启动器（规划中）
    └── browser-extension/           # 极薄 MV3 扩展（WS 客户端 + 多站 DOM 适配器）
        └── src/
            ├── adapters/
            │   ├── types.ts         # 统一 SiteAdapter 接口与多选择器回退辅助
            │   └── registry.ts      # 多站点 URL 匹配与注册表
            ├── background/index.ts  # MV3 Service Worker：WS 客户端 + 连接状态广播
            └── content/
                ├── index.ts         # 内容脚本入口：桥接开关 / 方向 A 监听 / 轮次执行
                ├── floating-bar.ts  # 悬浮条：连接灯、拖拽、桥接与审批按钮
                ├── prompt-builder.ts# 紧凑工具签名提示词
                └── tool-parser.ts   # 工具调用块解析与结果回填格式化
```

## 3. 通信通道：本地 WebSocket 双向 RPC

- **监听地址**：严格绑定 `127.0.0.1`，固定端口 `18765`（见 `cordis.patch.yml`；若端口被占用则自动回退到临时端口）。
- **鉴权握手**：插件通过 `mintHandshakeToken()` 生成高熵、一次性的 `handshakeToken`（默认 120s TTL，可随时重新铸造以便重新配对）；浏览器扩展连接时校验 `Origin`（仅允许 `chrome-extension://` / `moz-extension://` 或本地握手页）与 `token`，握手成功后签发可复用的会话级 `sessionToken`（重连免配对）。
- **保活机制**：扩展每 20s 发送 `ping`，防止 MV3 Service Worker 休眠断连。
- **消息信封**：所有帧统一使用 `WsFrame`（`req` / `res` / `event`），支持双向主动发起请求与取消。

### 3.1 方向 A（`extension → dsh`）

| Method | 说明 |
|---|---|
| `tab.register` | 扩展上报已打开的 AI 站点标签页（`tabId`, `siteId`, `url`, `status`, `capabilities`） |
| `tab.unregister` | 标签页关闭或离开目标站点时注销 |
| `tools.list` | 拉取当前允许暴露给网页端的 DSH 工具清单（动态读取 `ctx.tools`） |
| `tools.call` | 网页端输出约定工具块后，转发到 `ctx.tools.execute()` 并应用长度/spill 截断 |
| `tools.abort` | 中止正在执行的本地工具或子代理调用 |

### 3.2 方向 B（`dsh → extension`）

| Method | 说明 |
|---|---|
| `web.run_turn` | 向指定 `tabId` 下发单轮提示词（可选附件与新建对话），等待流式生成稳定后返回文本 |
| `web.abort_turn` | DSH `AbortSignal` 触发时，指示扩展点击网页端“停止生成”按钮并释放 Tab 锁 |
| `tab.open` | 按需打开指定站点的空闲标签页 |
| `tab.focus` | 遇到人机验证或需要人工操作时聚焦对应标签页 |

### 3.3 实时事件（`event`）

- `tab.state`：标签页状态变化（`idle` / `busy` / `waiting_human` / `selector_broken` / `logged_out`）。
- `web.progress`：方向 B 执行进度（`filling` / `submitted` / `generating` / `waiting_human`）。
- 扩展内部消息：`content:tab.register` 的响应携带 `connected`（真实 WS 鉴权状态）；WS 鉴权成功或断连时，background 向所有已注册标签页推送 `bg:connection_state { connected }`，驱动悬浮条连接灯。

## 4. 多站适配器与抗改版策略

浏览器端所有站点实现统一 `SiteAdapter` 接口：

- 每个关键 DOM 元素（输入框、发送按钮、停止按钮、回复列表）使用有序候选选择器数组（优先语义属性 `role` / `aria-label` / `data-testid`）。
- 全部选择器失效时不盲目点击，立即上报 `selector_broken` 状态给 `dsh`。
- 生成完成判定采用双保险：`isGenerating() === false` 且最新回复文本在防抖窗口（默认 800ms）内无变化。

### 4.1 页面悬浮条（floating-bar）

- Shadow DOM 渲染；最左侧是一颗 10px 的 DSH 连接状态圆点：已连接 `#2ea043`（绿），未连接 `#f85149`（红）。`setConnected(boolean)` 只驱动该圆点，`setStatus()` 不再改写连接灯（日志行内小点仍按级别着色）。
- 已彻底移除 `⋮⋮` 拖拽手柄：按住连接圆点或胶囊任意非按钮空白区域即可拖动（Pointer Events，4px 阈值，8px 视口夹紧，`localStorage` 持久化，`resize` 时防出界）。
- 默认开启桥接（按钮初始「桥接: 开」绿底）；审批按钮文案为「请求」/「自动」，默认「请求」，切到「自动」时绿底。

### 4.2 紧凑工具注入提示词（prompt-builder）

- 不再 `JSON.stringify` 完整 JSON Schema，改为每工具一行的紧凑签名：`- name(arg1*: string, arg2?: 'a'|'b') — 简短说明`（`*` 必填、`?` 可选、数组 `type[]`、枚举 `'a'|'b'`，说明取首句并截断到 100 字符内）。
- 头部只保留精简调用规则：单块 ```json 含 `dsh_action`/`name`/`purpose`/`arguments`、同轮不夹带问句、不猜测未列出工具、文件操作用 `read`/`write`/`edit`/`glob`/`grep`、命令用 `terminal_*`。

## 5. 复用 DSH 原生能力与安全护栏

- **工具管线**：方向 A 始终经过 DSH 原生 `tools/pre-execute → tools/execute → tools/post-execute`，继承 `sandbox` 与 `interaction` 审批。
- **上下文防爆**：大结果通过 `spill` 策略落盘截断，仅回传摘要与文件路径。
- **并发与回环保护**：`TabPool` 对每个 Tab 实施独占锁；方向 B 接入 DSH `SubagentStartRequest.maxDepth` 防止 `DSH → 网页端 → DSH` 无限递归。

## 6. 实施里程碑

1. **M1（当前）**：完成 `DESIGN.md`、`packages/protocol`、`packages/dsh-plugin` 网关与 Tab 池骨架、多站适配器抽象。
2. **M2（方向 A 闭环）**：接入 `ctx.tools` 枚举与执行、完善 Gemini 适配器与 MV3 扩展，跑通“Gemini 网页端调用 DSH 本地工具与子代理”。
3. **M3（方向 B 闭环）**：注册外部 `SubagentProvider`（`web-ai`），打通“DSH 主 Agent 委派任务给 Gemini 网页端”与 `AbortSignal` 中断。
4. **M4（多站扩展）**：补充 ChatGPT、DeepSeek 等 `SiteAdapter` 与独立浏览器 Profile 启动器。
