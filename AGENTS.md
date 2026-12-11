# DSH Web Agent — 仓库说明

pnpm monorepo：DSH（DeepSeek Harness）与浏览器网页 AI 的双向桥接。

## 三包结构

- `packages/protocol`：跨包共享的 WS 帧/类型常量与 `TabInfo` 等线协议类型，叶子包零导入。
- `packages/dsh-plugin`：Cordis 宿主插件（网关、工具桥、方向 B 子代理）+ 右侧栏 UI（`dist/client.js`）。
- `packages/browser-extension`：MV3 扩展（background SW、content、站点 adapters、悬浮栏 UI）。

## 分层纪律（硬性）

- `dsh-plugin`：`index.ts → bridge/ → transport/ + compat/ → protocol` 严格单向，**0 循环依赖**（含 type-only 边）。
- `browser-extension`：跨上下文消息常量统一走 `shared/messages.ts` 的 `MSG`；页面执行权统一走 `content/page-lock.ts`。
- `client.js` 由 `scripts/build-client.mjs` 按 `state→api→panel→host` 片段拼接生成，**禁止引入外部 bundler**。

## 核心不变量

- **compat 防腐层**：一切宿主访问只经 `compat/`；字段名/签名以本机 `@deepseek-ai/* 0.2.2-rc.5` 源码为准，不猜测。
- **单一页面执行权**：`PageLock` 三态（`idle|tool-batch|web-turn`）+ generation token 互斥，方向 A/B 绝不同时写输入框。
- **结构化并发与有界资源**：超时/取消处处收敛（竞速+清理），jobs/lease/processedKeys/session token 均有界，取消永不假成功。
- **端到端寻址**：网关 RPC 显式携带 `clientId` 路由到目标浏览器实例，pending 按 client 归属、断线即拒。
- **Fail-Closed**：工具 deny 优先、技能 `modelInvocable=false` 双门禁滤除、子代理结果只转发可见文本（reasoning 永不外发）。
- **超时阶梯**：`dsh_delegate_status` wait ≤300s（5分钟） < ToolRunner call 360s < background RPC 420s，外层必须大于内层。
- **模式对齐与隔离 PTC**：工具暴露对齐宿主 `agentPreset`（`standard` / `ptc` / `minimal` / `cordis`）；`dsh_ptc` 经 `ctx.ptcRuntime` one-shot 运行（不传 `stateOwner`）且子调用走无 `log` 原生管线，零会话日志写入。

## 硬性禁令

- **永久硬禁顶层 `run_code`** 暴露给网页 AI（插件 `denyTools` 与工具过滤双重拦截）。
- **PTC 模式禁顶层直调原生工具**：须经 `dsh_ptc` 内部 `tools.*` 调用，不得在顶层直调原生工具。
- **严禁循环依赖**，严禁越层导入（bridge 不得直连 transport 内部细节绕过既有接口）。
- **严禁外部 bundler 打包 `client.js`**；protocol 已删的死字段不得无证据回流。

## 构建与测试门禁（提交前全绿）

```
# 提交前优先运行（任一环节失败即停）
pnpm verify
```

优先运行 `pnpm verify`（涵盖 `typecheck`、`build`、`node --check`、两包全量测试及 `architecture.test.mjs` 静态 0 环检查），
手动等价展开为 `pnpm -r typecheck && pnpm -r build && node --check packages/dsh-plugin/dist/client.js` 后分别跑两包 `node --test test/*.test.mjs`。
另需确认：全仓 0 循环依赖、两包测试全过、`git status` 干净后方可提交。
任一环节失败须修复后重跑 `pnpm verify` 至全绿，不得以局部通过替代全量门禁。

新逻辑优先纯 Node 单测：宿主交互经 compat 以 fake 注入，DOM 逻辑经 DI 注入，不依赖真实页面。
