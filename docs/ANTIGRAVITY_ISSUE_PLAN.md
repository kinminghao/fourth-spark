# Antigravity Runtime Issue 计划

> 状态：**已建单**（2026-11-29）
> 日期：2026-11-29
> 设计依据：`docs/ANTIGRAVITY_RUNTIME_DESIGN_V2.md`（分支 `docs/antigravity-runtime-design`，待合并）
> 用途：已按本文件建单，Issue 号见总览；已建单条目不重复创建。

## 建单规则

- 标题格式：`[阶段][领域] 动作`，阶段取 P1/P2/P3/P4，领域取 server/web/docs。
- 原则上 一个 Issue 对应一个可独立合并的 PR；P1 的 A1–A6 因强依赖由 PR #704 一并实现。PR 标题与主要 Issue 标题一致（squash 合并后即最终提交信息）。
- 每个 Issue 必须包含：背景、范围、不包含、验收标准、依赖。
- 未验证的 ACP 能力在代码与文档中标记 `BLOCKED`，不得写成已验证。
- P0（鉴权后人类驱动 ACP 验证）不是代码 Issue，前置条件见文末。

## 总览

| ID | 标题 | 阶段 | 依赖 | Issue |
|---|---|---|---|---|
| A1 | `[P1][server] Session Runtime 所有权与数据库字段` | P1 | 无 | #706 |
| A2 | `[P1][server] RuntimeManager 多 Runtime 实例与 Session 路由` | P1 | A1 | #707 |
| A3 | `[P1][server] Runtime-aware 启动依赖检查` | P1 | A1 | #708 |
| A4 | `[P1][server] Antigravity Provider 骨架与 per-session ACP 进程` | P1 | A2 | #709 |
| A5 | `[P1][server] 自动 Prompt 路径隔离 Guard` | P1 | A1 | #710 |
| A6 | `[P1][server] Antigravity Session 创建与消息边界` | P1 | A1, A4 | #711 |
| A7 | `[P2][server] ACP 事件映射、TurnOutcome 与持久化` | P2 | A4 | #712 |
| A8 | `[P3][server] Permission、Model/Mode、Cancel 与 Worktree cwd` | P3 | A7 | #713 |
| A9 | `[P3][web] Capability 驱动的 Runtime UI` | P3 | A1, A5, A8 | #714 |
| A10 | `[P4][server] 故障恢复、Session Load 与回归硬化` | P4 | A7, A8 | #715 |

## A1 `[P1][server] Session Runtime 所有权与数据库字段`

**背景**：`sessions` 没有 runtime 字段，所有 Session 级操作按 `repoId` 解析 client。切换仓库默认 Runtime 后，旧 Session 会被误路由到新 Runtime。

**范围**：

- `packages/server/src/db/schema.ts`：新增 `sessions.runtime_type`（text not null default `'opencode'`）、`sessions.runtime_session_id`（text null）。
- 迁移与回填：`runtime_type` 按 `sessions.repo_id -> repos.runtime_type` 回填，无 repo 的行用 `opencode`；`runtime_session_id` 历史行回填为 `sessions.id`。
- `packages/server/src/routes/sessions/crud.ts`：创建 Session 时把 `repo.runtimeType` 快照写入 `sessions.runtime_type`。
- Session 级路由（prompt、abort、messages、events、permission、delete）按 `session.runtimeType` 解析 client。
- Session API 返回 `runtimeType`。

**不包含**：RuntimeManager 多实例改造（A2）、前端 Runtime 选择（A9）。

**验收标准**：

- 旧行迁移后 `runtime_type = 'opencode'`、`runtime_session_id = id`。
- 切换 `repos.runtime_type` 不改变已有 Session 的 `runtime_type`。
- OpenCode / Claude Code 现有单测与集成测试全过。

**依赖**：无。

**Issue**：#706。

## A2 `[P1][server] RuntimeManager 多 Runtime 实例与 Session 路由`

**背景**：`runtime-manager.ts` 当前一个 repo 只保留一个 provider；多 Runtime 需要按 `(repoId, runtimeType)` 管理实例，并支持旧 Runtime 懒启动或明确只读。

**范围**：

- `packages/server/src/core/runtime-manager.ts`：`repoProviders` 改为默认 Runtime 映射；新增 `runtimeClients: Map<"<repoId>:<runtimeType>", RuntimeClient>`；`getClient(repoId, runtimeType?)`。
- 切换默认 Runtime 时不立即 teardown 旧实例；旧 Session 首次访问时按需启动；启动失败返回明确错误，不静默改路由。
- `packages/server/src/lib/session-monitor.ts`：注册/注销键从 `repoId` 改为 `(repoId, runtimeType)`。
- Provider teardown 只影响对应 Runtime，不影响其他 Runtime。

**不包含**：Antigravity provider 实现（A4）、空闲 TTL 回收策略。

**验收标准**：

- 同一 repo 可同时存在 OpenCode 与 Antigravity 实例，互不影响。
- 旧 Session 按 `session.runtimeType` 路由，不误路由。
- 默认 Runtime 切换后，旧 Runtime 未安装时返回明确只读/错误提示。
- OpenCode / Claude Code 行为不变。

**依赖**：A1。

**Issue**：#707。

## A3 `[P1][server] Runtime-aware 启动依赖检查`

**背景**：`cli/paths.ts` 无条件要求 `opencode --version`，仅安装 Antigravity 的实例无法启动。

**范围**：

- `packages/server/src/cli/paths.ts`、`packages/server/src/cli.ts`：按已配置仓库的 Runtime 聚合检查；存在 `opencode` 才检查 OpenCode，存在 `antigravity` 才检查 `agy --version`。
- `packages/server/src/routes/repos.ts`：Runtime 选项校验与切换前置检查。

**不包含**：自动安装 CLI、Windows 侧 Antigravity IDE 检测。

**验收标准**：

- 只注册 Antigravity 的实例在未安装 OpenCode 时可启动。
- 缺少实际使用的 CLI 时给出明确错误与安装提示。
- 现有 OpenCode / Claude Code 启动检查不回归。

**依赖**：A1。

**Issue**：#708。

## A4 `[P1][server] Antigravity Provider 骨架与 per-session ACP 进程`

**背景**：当前无 Antigravity Runtime。首期只做人类驱动的 ACP Client，不注入 MCP/System Prompt。

**范围**：

- 新增 `packages/server/src/runtimes/antigravity/`：`provider.ts`、`client.ts`、`acp-process.ts`、`capabilities.ts`、`credential.ts`、`event-adapter.ts`（占位）。
- `packages/server/src/core/runtime-types.ts`：`RuntimeCredentialChannel` 增加 `"external"`；`RuntimeProvider` 的 `needsCredentialPush` 处理 `external`。
- `packages/server/src/core/runtime-client.ts`：`createSession` 接受 `SessionContext { internalSessionId, cwd }`，保持 OpenCode / Claude Code 兼容。
- Provider 注册；每个 Session 一个 `agy acp` 进程；`initialize` + `session/new { cwd }`；`injectMcp` 为 no-op；不读取/写入任何凭证。
- `session/new` 返回鉴权错误时，向用户返回明确“agy 未登录”，不自动登录。

**不包含**：事件映射（A7）、Permission/Model/Cancel（A8）、MCP、额外 System Prompt、多 Session 并发、Headless fallback。

**验收标准**：

- Provider 可注册并被 RuntimeManager 解析。
- `initialize` 与 `session/new` 代码路径完整；未鉴权时错误可读。
- 代码中没有任何凭证读取/写入/管理。
- 未验证能力在代码注释与文档中标记 `BLOCKED`。

**依赖**：A2。

**Issue**：#709。

## A5 `[P1][server] 自动 Prompt 路径隔离 Guard`

**背景**：Session Monitor 截断续写、空响应重试、停滞检测、自动切号、记忆提取/合并、Issue 润色都会自动生成 Prompt。Antigravity 必须从服务端关闭这些路径。

**范围**：

- `packages/server/src/lib/session-monitor.ts`：Antigravity Session 跳过截断续写、空响应重试、停滞检测、自动切号、记忆提取。
- `packages/server/src/lib/memory-consolidation.ts`：Antigravity repo 跳过/拒绝合并。
- `packages/server/src/routes/agent-memories.ts`：`/extract`、`/consolidate` 返回 403/409。
- `packages/server/src/routes/issues/polish.ts`：Antigravity repo 返回 403/409。
- 新增服务端 guard 谓词，集中判断 `runtimeType === 'antigravity'`，禁止只靠前端隐藏。

**不包含**：Session 创建/消息边界（A6）、其他 Runtime 的自动化行为调整。

**验收标准**：

- 服务端测试证明 Antigravity 不会触发任何自动 Prompt。
- OpenCode / Claude Code 的续写、重试、切号、记忆提取行为不变。
- 所有 guard 在服务端入口生效，前端隐藏不构成验收证据。

**依赖**：A1。

**Issue**：#710。

## A6 `[P1][server] Antigravity Session 创建与消息边界`

**背景**：创建 Session 时会注入 custom agent / systemPrompt / fragments / memory / issue / workspace；消息接口接受 files 与额外 Prompt。Antigravity 首期只允许用户原始 message。

**范围**：

- `packages/server/src/routes/sessions/crud.ts`：Antigravity 不拼 fragments/systemPrompt/memory/issue/workspace，不注入 `[WORKSPACE]` 前缀；cwd 走 ACP `session/new`。
- `packages/server/src/routes/sessions/messages.ts`：只发送用户原始 message；拒绝 files/attachments 与额外 Prompt；每 repo 只允许 1 个活跃 Antigravity Prompt，第二个返回 409。
- 错误码与提示文案统一。

**不包含**：事件映射（A7）、Permission/Cancel（A8）、MCP。

**验收标准**：

- Antigravity Session 创建后，首个 Prompt 只包含用户输入。
- files/额外 Prompt 被明确拒绝。
- 单活跃 Prompt 限制在服务端生效。

**依赖**：A1、A4。

**Issue**：#711。

## A7 `[P2][server] ACP 事件映射、TurnOutcome 与持久化`

**背景**：ACP `session/update` 尚未映射到现有 SSE / DB / Session 状态。

**范围**：

- `packages/server/src/runtimes/antigravity/event-adapter.ts`：文本、Thinking、工具调用、错误映射到现有 envelope。
- `packages/server/src/core/runtime-types.ts`：新增 Session 级 `TurnOutcome`（completed / truncated / cancelled / failed / permission_denied / unknown）。
- `packages/server/src/routes/events.ts`：Session 级 SSE 使用 `session.runtimeType`。
- DB sync：消息与工具调用持久化、去重、游标；未知 token/cost 不填 0。

**不包含**：Permission/Model/Cancel（A8）、Todo/Revert/Sub-session 伪造。

**验收标准**：

- 文本、Thinking、工具事件可流式显示。
- Turn 结束后 outcome 正确，不把未知状态写成完成。
- 重开 Session 不重复入库。
- OpenCode / Claude Code SSE 与 DB sync 不回归。

**依赖**：A4。

**Issue**：#712。

**实现**：PR #704 `9480de0`（事件映射/DB 持久化/幂等 replay 测试）+ `548a775`（避免 create 阶段过早 emit session.updated）。309 unit + 11 integration pass；cost 仍落 DB 默认 0，待 A9/A10 处理。

## A8 `[P3][server] Permission、Model/Mode、Cancel 与 Worktree cwd`

**背景**：ACP 交互能力尚未接入；取消需要只影响目标 Session。

**范围**：

- `packages/server/src/runtimes/antigravity/`：`session/request_permission` 映射、`session/set_config_option`、模型/模式目录、用户 Cancel。
- `packages/server/src/routes/sessions/messages.ts`：Permission 响应、Cancel 路由。
- Cancel：kill 该 Session 的 ACP 进程，调用 `sessionMonitor.markAborted`，清理 pending JSON-RPC / permission / SSE buffer。
- `packages/server/src/lib/workspace-manager.ts`：Worktree cwd 通过 `session/new` 传入。

**不包含**：`session/cancel` 未声明时的协议补丁；多 Session 并发。

**验收标准**：

- Permission 可允许/拒绝/超时 deny，不影响其他 Session。
- Cancel 只终止目标 Session，其他 Session 继续运行。
- 模型/模式切换先 `set_config_option` 再 `prompt`，两步之间无并发 Prompt。
- Worktree cwd 生效。

**依赖**：A7。

**Issue**：#713。

**实现**：PR #704 `22455a1`（permission → Question part、reply/reject/timeout、cancel notification + kill 兜底、config GET/POST、busy 409）；314 unit + 11 integration pass。UI/OpenAPI 留待 A9。

## A9 `[P3][web] Capability 驱动的 Runtime UI`

**背景**：前端存在 Runtime 类型与功能硬编码；Antigravity 不支持的能力必须隐藏，且不能伪造数据。

**范围**：

- `packages/web/src/pages/ReposPage.tsx`、`packages/web/src/components/AddRepoModal.tsx`：Runtime 选择与校验。
- `packages/web/src/pages/RunView.tsx`：按 capability 隐藏 Todo / Revert / Sub-session / custom agent / MCP / 并发入口。
- `packages/web/src/lib/api-client.ts`：Runtime/capability 类型与接口。
- 模型目录改为动态读取，不硬编码。

**不包含**：iOS 专项适配。

**验收标准**：

- OpenCode / Claude Code UI 行为不变。
- Antigravity 下不支持的能力不可见，且不显示伪造的 Todo/cost/token。
- 切换仓库默认 Runtime 后，新 Session 使用新默认值。

**依赖**：A1、A5、A8。

**Issue**：#714。

**实现**：PR #704 `4bf2b44`（runtime 选择、capability gating、Antigravity session config、permission UI）+ `22f08b6`（`GET /api/runtimes` 与 repo capabilities）。web 145 pass、server 317 pass、typecheck/web build 通过；真实浏览器截图 QA 未执行。

## A10 `[P4][server] 故障恢复、Session Load 与回归硬化`

**背景**：进程崩溃、Server 重启、`session/load` 失败等边界尚未实现与验证。

**范围**：

- `packages/server/src/runtimes/antigravity/`：进程退出处理、generation 递增、迟到事件丢弃、pending 请求拒绝、pending permission 自动 deny。
- `session/load`：幂等投影、历史去重；失败时只读并提示新建 Session。
- 回归测试：OpenCode / Claude Code 全量、Antigravity 专项、单活跃限制、无自动 Prompt。
- 文档：更新验收记录与未验证能力清单。

**不包含**：跨 Runtime Session 迁移、自动重放有副作用的 Prompt。

**验收标准**：

- 单 Session 崩溃不影响其他 Session。
- Server 重启后不自动执行；首次访问尝试 `session/load` 或只读。
- 全量回归通过；未验证项标记 `BLOCKED`。

**依赖**：A7、A8。

**Issue**：#715。

**实现**：PR #704 `2b7c906`（`loadSession` + resume fallback、DB runtimeSessionId/cwd 懒恢复、generation 守卫、pending permission deny、close 幂等）+ 321 unit / 14 integration pass。ACP `session/list` 的 cwd 过滤与应用无关，仍未验证。

## P0 前置（已完成）

P0 已于 2026-11-29 完成（macOS，agy 1.5.19）：`initialize`、`session/new`、prompt、`session/update`、permission、model/mode、cancel、`session/load`、list、close、usage 已实测；结果见 [ANTIGRAVITY_ACP_P0.md](ANTIGRAVITY_ACP_P0.md)。未做 MCP、额外 System Prompt、多 Session 并发。

## 变更记录

- 2026-11-29：已建单 #706–#715。
