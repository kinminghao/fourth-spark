# Antigravity Runtime 设计 V2

> 状态：设计完成；P1 已实施；P0 鉴权后实测完成（PARTIALLY_VERIFIED）
> 日期：2026-11-28（设计）；P0 实测：2026-11-29
> 依据：[架构审查](ANTIGRAVITY_RUNTIME_REVIEW.md)、[ACP Spike](ANTIGRAVITY_ACP_SPIKE.md)、[P0 实测](ANTIGRAVITY_ACP_P0.md)
> 结论：采用 **per-session ACP 进程 + Session 固定 Runtime + 内部/外部 Session ID 分离 + capability 驱动 UI**；P0 鉴权后验证已完成主要路径，剩余未验证项见 §19。
> 本文不把未验证的协议行为写成已实现；标记 BLOCKED 的能力在实施前必须复测。
> **P0 实测修订**：下文 §3.3、§5、§13、§17、§18 中仍写 BLOCKED 的项，以 §19 为准。
> **合规前置**：交互式自研 ACP Client 为 **SUPPORTED_BY_MAINTAINER_GUIDANCE**（非正式合同、非零封号保证）；第三方 Agent 自动化后端为 **NO-GO**；自定义 MCP/额外 System Prompt/多 Session 并发为 **DEFERRED**；鉴权验证 **DONE（PARTIALLY_VERIFIED）**；生产实施 **P1 IMPLEMENTED（PR #704，待评审）**。

## 1. 设计目标与非目标

### 目标

1. 新增 `antigravity` Runtime，可在仓库级切换或作为默认 Runtime；只使用官方未修改的 `agy acp` 二进制和标准 ACP over stdio，不 patch、不代理。
2. 复用现有 `RuntimeProvider`/`RuntimeClient`、SSE、DB Sync、Session Monitor、Worktree；MCP 首期不启用。
3. 保证任务隔离：取消/崩溃一个 Session 不影响其他 Session。
4. 保证 Session 所有权：切换仓库默认 Runtime 后，旧 Session 仍能按自己的 Runtime 访问。
5. 保证现有 OpenCode、Claude Code Runtime 行为不变。
6. 未知的 Token/Cost、Todo、Revert、Sub-session 不伪造。
7. 鉴权完全留在 `agy`，Runtime 不读取/写入/管理任何凭证。
8. Fourth Spark 不干预 ACP turn 内部执行循环；只负责交互、workspace 和事件展示。
9. 首期不实现 Headless fallback，不实现额外 Agent 执行循环。

### 非目标

- 消费者 Antigravity 登录态作为第三方自动化后端（NO-GO）。
- 首期注入自定义 MCP、额外 System Prompt、框架上下文（DEFERRED）。
- 首期多 Session 并发（DEFERRED；每 repo 只允许 1 个活跃 Antigravity prompt）。
- Headless 自动 fallback（首期不静默切换执行模式）。
- PTY 抓屏。
- 多账号、Token 管理、账号轮换。
- 未公开 API。
- 跨 Runtime Session 迁移。
- Revert / Todo / Sub-session 的模拟实现。
- 为统一而重构整个 Runtime 系统。

## 2. Runtime 所有权

### 2.1 两层所有权

| 层级 | 字段 | 语义 |
|---|---|---|
| Repository 默认 Runtime | `repos.runtimeType` | **只决定新 Session 使用哪个 Runtime** |
| Session 固定 Runtime | `sessions.runtimeType` | **决定该 Session 的所有操作路由到哪个 Runtime** |

规则：

- 创建 Session 时，把 `repos.runtimeType` 快照到 `sessions.runtimeType`。
- 所有 Session 级操作（prompt、abort、messages、events、revert、questions、todos、delete）必须按 `session.runtimeType` 解析 client。
- Repository 级操作（新建 Session、repo 状态、模型列表）使用 `repo.runtimeType`。
- 切换 `repos.runtimeType` 不改变已有 Session 的 `runtimeType`。

### 2.2 内部 Session ID 与外部 Runtime Session ID

| ID | 存储 | 用途 |
|---|---|---|
| 内部 Session ID | `sessions.id` | Fourth Spark API、DB、UI、MCP URL、Session 关联 |
| 外部 Runtime Session ID | `sessions.runtimeSessionId` | 调用 Runtime：OpenCode `ses_...`、ACP UUID |

原因：

- Session 级 Runtime 路由/所有权需要稳定内部 ID；MCP 首期不启用，但后续仍需要该 ID 做 Session 级绑定。
- ACP `session/new` 才生成 sessionId，无法反过来拼 URL。
- 内部 ID 避免不同 Runtime ID 命名空间冲突。
- 切换 Runtime 时，内部 ID 不变，外部 ID 可替换/恢复。

### 2.3 RuntimeManager 解析

V2 需要从“一个 repo 一个 provider”改为“provider 实例按 `(repoId, runtimeType)` 管理”：

- `repoProviders: Map<repoId, runtimeType>` 仅表示默认 Runtime。
- `runtimeClients: Map<"<repoId>:<runtimeType>", RuntimeClient>` 保存已启动的 Runtime 实例。
- `getClient(repoId, runtimeType?)`：Session 路由传 `session.runtimeType`；repo 路由不传，使用默认。
- 切换默认 Runtime 时：
  - 不立即 teardown 旧 Runtime；旧 Session 仍需要它。
  - 旧 Runtime 可以 lazy 启动；若已停止，首次访问旧 Session 时按需启动。
  - 若旧 Runtime 无法启动（CLI 被卸载），旧 Session 进入只读，并返回明确错误；不静默改路由。
- 资源策略：旧 Runtime 的空闲实例可以 TTL 回收；回收前必须确认无进行中的 Session。
- SessionMonitor 注册键必须从 `repoId` 改为 `(repoId, runtimeType)`；`unregister` 只移除对应 Runtime（现状按 repoId 去重：`session-monitor.ts:814-823`）。否则旧/新 Runtime 同时存在时只有一个 client 被监控。
- 最小替代：如果产品接受旧 Session 只读，可以不保留旧 Provider；但仍必须按 `session.runtimeType` 拒绝旧 Session 的 prompt，不能误路由。

## 3. Session 与 Instance 生命周期

### 3.1 创建

```text
POST /sessions
  → 生成内部 sessionId
  → 读取 repo.runtimeType（新 Session 的 runtimeType）
  → 解析 cwd：worktree.localPath 或 repo.localPath
  → provider.createSession({ internalSessionId, cwd })
      → 当前 RuntimeClient.createSession 只接受 { agent?, title? }（core/runtime-client.ts:22），
        V2 需要扩展为接受 internalSessionId/cwd 或等价 SessionContext
      → 启动该 Session 的 agy acp 进程（per-session）
      → ACP initialize
      → ACP session/new { cwd }（首期不传 mcpServers）
      → 得到 externalSessionId
  → DB insert: id=internalSessionId, runtimeType, runtimeSessionId=externalSessionId
  → 首个 prompt：只发送用户原始 message，不拼 systemPrompt/fragments/memory/issue/workspace 文本
```

失败处理：

- 如果 `session/new` 返回 `Authentication required`：返回明确的“agy 未登录”，不自动登录、不读取凭证。
- 如果 MCP 注入失败：中止创建，删除进程和 DB 草稿；不回退到 `.agents/mcp_config.json`。
- 如果 DB insert 失败：关闭 ACP Session/进程，避免孤儿。

### 3.2 Prompt

- 每个 Session 一个 ACP 进程；每 repo 只允许 1 个活跃 Antigravity prompt；第二个 prompt 返回 409/明确拒绝。
- `prompt` 通过 per-session mutex 串行化；首期只发送用户原始 message。
- 模型/模式变化：先 `session/set_config_option`，再 `session/prompt`；两步之间不允许并发 prompt。
- `session/prompt` 请求在后台等待；`RuntimeClient.prompt` 在请求写出后返回，UI 立即进入 busy。
- 事件通过 `session/update` 流式转发；turn 结束后发 `session.idle` + outcome。

### 3.3 Abort

- **kill 该 Session 的 ACP 进程**，不是共享进程。
- `sessionMonitor.markAborted(sessionId)` 必须调用，抑制自动续跑。
- 清理 pending JSON-RPC、permission、SSE buffer。
- 下次 prompt 可重新启动进程；历史通过 `session/load` 恢复（若鉴权 Spike 证明可用），否则该 Session 标记“不可恢复”。

### 3.4 Delete

- `session/close`（capabilities 已声明）。
- kill 进程，清理 MCP handler、SSE buffer、内部映射。
- 删除 DB Session 及其关联数据（沿用现有删除语义）。

### 3.5 进程崩溃

- 该 Session 标记 `interrupted`；其他 Session 不受影响。
- 拒绝所有 pending 请求；pending permission 自动 deny。
- 不自动重放有副作用的 Prompt。
- 下次访问：尝试 `session/load`；失败则只保留历史只读，要求用户新建 Session。

### 3.6 Provider teardown

- 只 kill 该 repo 的 Antigravity Session 进程。
- 不影响 OpenCode/Claude Code。

## 4. 进程隔离策略

### 4.1 对比

| 策略 | 隔离 | 取消单 Session | 共享状态 | 资源 | 结论 |
|---|---|---|---|---|---|
| Per Repo | 差 | 只能杀整个进程 | Model/Mode/MCP 可能共享 | 最省 | **不采用** |
| Per Worktree | 中 | 仍可能影响同 worktree 多 Session | 中 | 中 | 不满足取消隔离 |
| **Per Session** | **强** | **kill 自己的进程** | **不共享** | 较高 | **首期采用** |

### 4.2 首期决策

- **一个 Antigravity Session 一个 `agy acp` 进程**。
- cwd = 该 Session 的 worktree（`workspace.localPath`）或 repo 路径。
- Model/Mode/MCP/Permission 都是进程级/会话级，不共享。
- `--process-per-session` 可作为实现手段（CLI 已提供）；其 front/worker 行为需鉴权 Spike 验证。
- 并发上限：首期配置最大并发 Antigravity Session 数；超出排队并返回明确状态，不静默降级为共享进程。
- 资源数据：未鉴权 `initialize` 冷启动 0.102s、RSS ~173MB；完整 Session 需复测。268MB 二进制可共享 page cache。

### 4.3 不允许

- 不允许用“kill 共享 ACP 进程”来取消单个 Session。
- 不允许默认把 `cwd` 当成安全隔离；仍依赖 Antigravity 的 sandbox/permission 策略。
- 不允许在没有验证 `--process-per-session` 的情况下假设 worker 隔离。

## 5. 事件映射

### 5.1 映射分类

| ACP / headless | 现有 SSE | 分类 | 说明 |
|---|---|---|---|
| `agent_message_chunk` | `message.part.delta`（text） | Stateful Mapping | 需要合成 message/part ID |
| `agent_thought_chunk` | `message.part.delta`（thinking） | Stateful Mapping | 同上 |
| `tool_call` | `message.part.updated`（tool） | Stateful Mapping | tool call ID → part ID |
| `tool_call_update` | `message.part.updated` | Stateful Mapping | 状态转换 |
| `plan` | `todo.updated` | **Semantic Mismatch** | 仅当 plan 条目语义等价 Todo；否则 Unsupported |
| `session/request_permission` | Question/Permission 事件 | Stateful Mapping | 保留 requestId/optionId |
| Prompt result `stopReason` | `session.idle` / `session.error` | **Semantic Mismatch** | 必须映射 Turn outcome |
| usage | `session.updated` tokens | Stateful Mapping | cost 未知要标 unknown |
| `session/load` replay | `message.updated`/parts | Stateful Mapping | 幂等，避免重复 |
| `available_commands_update` | 忽略/命令列表 | Unsupported（首期） | 不影响任务 |
| `current_mode_update` | session metadata | Direct/Stateful | mode 变化 |
| `session/cancel` | — | **Unsupported** | 1.5.19 未声明；abort 走进程 |

### 5.2 Turn Outcome

新增运行时内部的 `TurnOutcome`：

- `completed`
- `truncated`（stop reason 表示长度/token 上限）
- `cancelled`
- `failed`
- `permission_denied`
- `unknown`

规则：

- 只有 `completed` 发 `session.idle` 并允许 Monitor 走正常完成逻辑。
- `truncated` 发明确的 finish 信息，Monitor 才可自动续写。
- `cancelled`/`failed`/`permission_denied` 不得被当作正常完成；必须抑制自动续跑。
- 不伪造 `step-finish` 的 presence 来“骗过” Monitor；需要让 Monitor 读取 outcome，或让适配器发出带 reason 的 finish 事件。

### 5.3 Permission / Question

- ACP `session/request_permission` 是 server→client request；必须保留 `requestId`、option ID、原始 label/description。
- `PendingQuestion` 扩展为可携带 `requestId` 和 option `id`；`replyQuestion` 按 requestId 回传，不按 sessionID 猜。
- 超时默认 deny；进程退出时所有 pending permission 自动 deny。
- 不伪造 Question；如果 ACP 只有 permission，没有 question，则 UI 显示 Permission，而不是伪装成 Question。

### 5.4 SSE 一致性

- 每个 Session 有事件缓冲区和单调游标。
- 客户端重连从游标恢复；缓冲区不足时用 `session/load` 投影，但要做幂等去重。
- 所有 SSE block 必须带 `properties.sessionID`，否则现有 `routes/events.ts:29-33` 会丢事件。

## 6. 消息持久化

- 适配器生成稳定的 message/part ID：
  - 优先使用 ACP 提供的 turn/tool ID；
  - 没有时按 `sessionId + turnIndex + ordinal + kind` 生成确定性 ID；
  - 同一内容重复 replay 必须 upsert 到同一行。
- `db/sync.ts` 的 `message.part.updated` 需要 `part.id` 和 `messageID`（`db/sync.ts:297-306`）；适配器必须补齐。
- `session/load` 只在首次加载或重连缺口时执行；执行时先建立“load 模式”，抑制实时 update 的重复写入，结束后切换回实时。
- Session 标题：优先 ACP 返回的标题；否则使用首个用户消息或 DB 标题。
- Token/Cost：
  - 有 usage 时写 tokens；
  - 无 cost 时标记 unknown，不写 0；
  - UI/Analytics 显示“未知”；
  - 建议增加 `sessions.usage_known` 或 nullable 列（见 §11）。
- Todo：
  - 只有 plan 语义确实等价时才映射；否则 capability `todo=false`，不写 `todos` 表。
- Revert：
  - 不支持；`revert` 返回明确的 501/Unsupported，UI 隐藏。
- Sub-session：
  - Antigravity 的 subagent 作为工具活动展示，不创建 Fourth Spark 子 Session；capability `subSessions=false`。

## 7. MCP 与 Worktree

### 7.1 Session 级 MCP（首期 DEFERRED）

- **首期不注入 MCP**：Antigravity provider 的 `injectMcp` 为 no-op，不向 `session/new` 传 `mcpServers`。
- 不写 `.agents/mcp_config.json`，不修改用户工作区配置。
- 后续若需要 MCP：必须重新确认合规边界，并使用 `session/new` 的 `mcpServers` + 内部 session ID；传输兼容性需单独验证。
- 不把 Session ID 本身当授权凭证；MCP 访问仍需服务端鉴权。

### 7.2 Worktree

- Session 的 `cwd` = `workspace.localPath`（worktree）。
- Agent 工具的真实 cwd 必须与该 Session 一致；进程级隔离保证不会串到别的 worktree。
- `workspace-manager.ts:79-80` 的 `instructionFileName(runtimeType)` 需要增加 antigravity 映射；否则回退 AGENTS.md。
- **首期不注入 `[WORKSPACE]` Prompt 前缀**；worktree/cwd 通过 ACP `session/new` 的 `cwd` 传入。
- 不注入额外 System Prompt、AGENTS.md 内容、rules 或 skills；这些属于 DEFERRED。
- `.agents/` 规则写入属于修改用户工作区，首期禁止。

### 7.3 Git MCP 职责（首期 DEFERRED）

- Git MCP 负责任务交付：Issue/PR 读取、创建、评论、分支重命名等。
- **首期不注入 Git MCP**；Antigravity Agent 只使用自身工具完成编码。
- 后续启用时必须使用 Session 级 URL/授权，不得依赖 busy-session 启发式。
- MCP 工具不会自动改变 Session 状态；任务完成由 Agent 的 turn outcome 决定。

## 8. Capability 与 UI

### 8.1 能力层级

| 层级 | 内容 | 来源 |
|---|---|---|
| Provider 静态 | runtime id、模型目录、MCP 支持、鉴权外部 | Provider |
| Instance | ACP 版本、process-per-session、load/resume/list | `initialize` capabilities |
| Session 动态 | 当前 model/mode、permission 能力、cancel 可用性 | `session/new` / runtime event |

### 8.2 首期能力表

| 能力 | Antigravity 首期 | 前端行为 |
|---|---|---|
| Session Resume | 仅 `session/load` 验证通过后 | 否则隐藏“恢复” |
| Session Cancel | 通过 kill per-session 进程 | 显示 Abort，不影响其他 Session |
| Permission Request | 支持（鉴权后验证） | Permission/Question 面板 |
| Model Selection | ACP 模型目录 | 动态 Model Picker |
| Mode Selection | ACP modes | 动态 Mode 选择 |
| Todo | Unsupported（除非 plan 等价） | 隐藏 Todo |
| Revert | Unsupported | 隐藏 Revert（`RunView.tsx:637` 需改 capability） |
| Sub-sessions | Unsupported | 隐藏子会话 |
| MCP | **DEFERRED；首期不注入** | 不显示 MCP 状态 |
| 多 Session 并发 | **DEFERRED；每 repo 1 个活跃 prompt** | 第二个 prompt 显示不可用 |
| 额外 System Prompt / 自定义 Agent / Issue Context | **DEFERRED；首期不注入** | 相关入口隐藏/拒绝 |
| Attachments / 文件输入 | **DEFERRED；首期不接受 files** | 隐藏附件入口 |
| Token Usage | 有则显示，无则 unknown | 不显示 0 |
| Cost Reporting | 订阅可能未知 | 显示“未知” |

### 8.3 UI 改造点

- `AddRepoModal.tsx:324-344` 增加 Antigravity 选项。
- `ReposPage.tsx:455-464` 不再只在 opencode/claude 间 toggle；改为 runtime 选择菜单。
- `RunView.tsx:637` 改为 `capabilities.revert`，不再判断 runtimeType。
- 新增 capability 获取：Provider/Instance/Session；前端按能力隐藏功能。
- Model Picker 使用 runtime 返回的模型目录，不硬编码 model ID/effort/variant。
- 未知 token/cost 显示“未知”，不填 0。
- Todo/Revert/Sub-session 在 Antigravity 下不渲染，不伪造。

## 9. 鉴权边界

- **合规决策**：交互式自研 ACP Client 按维护者指引进入首期（**SUPPORTED_BY_MAINTAINER_GUIDANCE**，非正式合同、非零封号保证）；第三方 Agent 自动化后端 **NO-GO**；自定义 MCP/额外 System Prompt/多 Session 并发 **DEFERRED**；OAuth 提取/转发/轮换 **NO-GO**。

### 9.1 消费者交互式模式的功能门控

首期既然按“人类驱动的自研 ACP Client”推进，Fourth Spark 必须关闭所有**自动生成 prompt**的能力，否则会从 A 滑到 C：

| 功能 | 代码证据 | 消费者交互式模式 |
|---|---|---|
| 用户主动 Prompt | `routes/sessions/messages.ts:16-44` | 保留（A） |
| Worktree cwd | `routes/sessions/crud.ts:124-132`、`lib/workspace-manager.ts:57-90` | 保留：通过 ACP `session/new` cwd 传入，不拼 Prompt 前缀 |
| Permission 交互 | `routes/sessions/messages.ts:62-86` | 保留（B1） |
| 额外 System Prompt / custom agent / fragments / memory / issue context | `routes/sessions/crud.ts:65-134` | **禁止注入**（DEFERRED） |
| Attachments / files | `routes/sessions/messages.ts:21-26` | **首期不接受**（DEFERRED） |
| 自定义 MCP | `runtimes/*/mcp.ts`、`routes/mcp.ts:30-45` | **首期不注入**（DEFERRED） |
| Session Monitor 截断自动续写 | `lib/session-monitor.ts:299-364,645-735` | **必须关闭**（C） |
| Session Monitor 空响应重试/停滞检测 | `lib/session-monitor.ts:133-207,225-270` | **必须关闭**（C） |
| 账号限额自动切号 + 自动 reprompt | `lib/session-monitor.ts:719-755` | **必须关闭**（C+E） |
| Agent 记忆提取/合并 | `lib/session-monitor.ts:431-640`、`lib/memory-consolidation.ts:339-557` | **必须关闭**（C） |
| Issue/评论 AI 润色 | `routes/issues/polish.ts:39-99,151-177` | **必须关闭**（C） |
| 自主 Task Scheduler | 当前未发现 Agent 任务调度器；`lib/sync-scheduler.ts` 仅 Git 数据同步 | 不新增（C） |
| 跨 Agent 自动循环 | 当前无平台级 agent-to-agent 循环 | 不新增（C） |
| OAuth 账号池/轮换 | `lib/auth-files.ts`、`lib/account-switcher.ts`、`lib/lease-writer.ts` | **禁止**（E） |

如果这些自动化功能无法关闭，则 Fourth Spark 在消费者订阅下应按 **C（自动化后端）→ NO-GO** 处理。

- `agy` 负责登录、keyring、OAuth、配额、企业账号。
- Runtime 不读取、不导出、不复制、不管理任何 Token/Keyring。
- `RuntimeProvider` 的 `credentialWriter` 使用 no-op。
- `credentialChannel` 推荐新增 `"external"`：
  - `needsCredentialPush` 对 `external` 返回 false；
  - `refreshAccountStoreRuntimes` 不包含 external；
  - 不改动现有 account-store/runtime-push 语义。
- 如果不想改核心 union：可用 `"account-store"` + no-op writer/refresh 表达，但语义不准确；V2 推荐 `"external"`，改动极小。
- `initialize` 的 `authMethods` 只用于能力展示；不调用 `authenticate`，除非 agy 已有缓存登录且不需要交互。`session/new` 返回 `Authentication required` 时，直接报错给用户。
- 启动依赖检查：
  - `cli/paths.ts:94-110` 当前无条件要求 `opencode --version`；
  - V2 改为按 `repos.runtimeType` 聚合：有 opencode 才检查 OpenCode，有 antigravity 才检查 `agy --version`；
  - 不能因为未安装 OpenCode 阻塞 agy-only 安装。

## 10. 故障恢复

| 场景 | 处理 |
|---|---|
| ACP 正常退出 | 标记 idle；下次 prompt 重新 spawn |
| ACP 异常退出 | 标记 interrupted；拒绝 pending；不自动重放 |
| Prompt 中断 | kill 该 Session 进程；`markAborted`；不自动续跑 |
| Permission 等待中退出 | 所有 pending permission 自动 deny；清理请求 |
| Fourth Spark Server 重启 | Provider lazy；Session 只读，首次访问尝试 `session/load`；不自动执行 |
| Session Load 失败 | 保留 DB 历史只读；提示用户新建 Session |
| SSE 客户端断开 | 事件缓冲区 + 游标；重连 replay；必要时 load 投影 |
| 用户 Abort | kill per-session 进程；标记 cancelled；不影响其他 Session |
| 配额耗尽 | `session.error`，不可重试；不自动续跑 |
| 登录失效 | `session/new`/prompt 报 auth required；不自动登录 |

### 状态模型

现有 `SessionStatus` 只有 `idle|busy|retry`。V2 不强行扩展全局状态，而是增加 Session 级 `turnOutcome`：

- `completed`
- `truncated`
- `cancelled`
- `failed`
- `permission_denied`
- `unknown`

Monitor 根据 `turnOutcome` 决定是否自动续写/重试；`cancelled`/`failed` 必须走 `markAborted` 或等价抑制。

### 并发与原子性

- 每个 Session 一个 prompt mutex。
- 模型切换与 prompt 原子：先 `set_config_option`，再 `prompt`，中间不允许第二个 prompt。
- 进程 generation：每次 spawn 递增；旧进程的迟到 stdout/事件丢弃。
- Turn correlation：每个 prompt 有 request ID/turn ID；事件只归属当前 turn。

## 11. 最小代码变更清单

| 文件/模块 | 变更 | 类型 |
|---|---|---|
| `core/runtime-types.ts` | `RuntimeCredentialChannel` 增加 `"external"`；`PendingQuestion` 增加 requestId/optionId；`TurnOutcome`；Capability 增加 `automation/mcp/systemPrompt/multiSession` | 接口 |
| `core/runtime-provider.ts` | `needsCredentialPush` 处理 external；capability 声明 | 接口 |
| `core/runtime-client.ts` | `createSession` 接受 internalSessionId/cwd 或 SessionContext；保持现有 OpenCode/Claude Code 兼容 | 接口 |
| `core/runtime-manager.ts` | provider 实例按 `(repoId, runtimeType)`；`getClient(repoId, runtimeType)`；旧 Runtime lazy/保留；Antigravity 不注册 SessionMonitor；依赖检查 | 核心 |
| `lib/session-monitor.ts` | 注册/注销键改为 `(repoId, runtimeType)`；Antigravity 跳过自动续写/空响应/切号/记忆提取 | 核心 |
| `lib/memory-consolidation.ts` | Antigravity repo 跳过/拒绝 | 小 |
| `routes/agent-memories.ts` | Antigravity repo 的 `/extract`、`/consolidate` 返回 403/409 | 路由 |
| `routes/issues/polish.ts` | Antigravity repo 的润色入口返回 403/409 | 路由 |
| `routes/sessions/crud.ts` | Antigravity 只发用户原始 message；不拼 fragments/systemPrompt/memory/issue/workspace；cwd 走 ACP | 路由 |
| `routes/sessions/messages.ts` | 用户 prompt 保留；每 repo 1 个活跃 Antigravity prompt；额外 System Prompt/MCP 不接受 | 路由 |
| `routes/events.ts` | Session 级 SSE 使用 session runtime；适配器输出现有 envelope | 路由 |
| `routes/repos.ts` | runtime 选项校验；切换语义；依赖检查 | 路由 |
| `routes/agents-md.ts` / `lib/workspace-manager.ts` | antigravity 指令文件映射（首期不注入，仅避免回退错误） | 小 |
| `cli/paths.ts` / `cli.ts` | runtime-aware 依赖检查 | 核心 |
| `db/schema.ts` | `sessions.runtime_type`、`sessions.runtime_session_id`；可选 `usage_known` | DB |
| `runtimes/antigravity/` | provider/client/acp/event-adapter/capabilities/credential(no-op)；`injectMcp` no-op | 新增 |
| Web | runtime 选择、capability、隐藏 Todo/Revert/Sub-session/custom agent/MCP/并发入口、动态模型 | 前端 |
| Docs | 本文档 + Review + Spike | 文档 |

## 12. 数据库变更与迁移

### 12.1 最小变更

```text
sessions
  + runtime_type        text not null default 'opencode'
  + runtime_session_id  text null
  + usage_known         boolean not null default true   (可选，P1)
```

### 12.2 回填

- `runtime_type`：按 `sessions.repo_id -> repos.runtime_type` 回填；没有 repo 的行用 `opencode`。
- `runtime_session_id`：历史行回填为 `sessions.id`。
- `usage_known`：历史行 true；Antigravity 新 Session 在没有 usage 时 false。

### 12.3 兼容

- 旧代码忽略新列；新代码对 null 做默认。
- 回滚：删除新列即可；没有破坏性变更。
- 不在本阶段执行迁移；由实施阶段单独 migration。

## 13. 分阶段实施计划

| 阶段 | 内容 | 前置条件 |
|---|---|---|
| **P0 人类驱动 ACP 验证** | 用户通过官方 CLI 登录后，最小规模验证 initialize/session/new/prompt/update/permission/model/mode/cancel/load/cwd；不做 MCP、不做额外 System Prompt、不做多 Session 并发 | **DONE（PARTIALLY_VERIFIED，2026-11-29）** |
| **P1 所有权与骨架** | Session runtime 字段/解析、依赖检查、Provider 注册、per-session ACP 进程、initialize/session/new | P0 + Schema 变更批准 |
| **P2 事件与持久化** | ACP client、event adapter、turn outcome、DB sync、SSE 缓冲 | P1 |
| **P3 权限/模型/取消/Worktree** | permission 映射、模型/模式、用户 cancel、cwd/worktree、capability API、UI | P2 |
| **P4 硬化** | 崩溃恢复、单活跃 session、回归、文档 | P3 |

估算：P1-P4 约 3–5 周（一名熟悉仓库的工程师）；P0 取决于测试环境，未完成前不给总体承诺。

## 14. 回归测试方案

### 必须保持

- OpenCode Runtime：创建/发送/流式/工具/Question/Todo/Revert/状态/Analytics 全部不变。
- Claude Code Runtime：stdio、事件、MCP、abort、revert 501 不变。
- Runtime 切换：旧 Session 仍能按 `runtimeType` 打开；不能误路由。
- SSE：事件过滤、DB sync、前端渲染不变。
- Session Monitor：截断/空响应/停滞/中断恢复不被 Antigravity 影响。
- MCP：repo/session 级工具、worktree 绑定、跨 repo 隔离。
- Analytics：未知 token/cost 不显示 0。
- 启动：没有 OpenCode 时，agy-only 仍能启动。

### Antigravity 专项

- 创建 Session → 流式文本/Thinking/工具。
- Permission 请求 → 选择/拒绝/超时。
- Abort Session A → Session B 不受影响。
- 进程崩溃 A → B 不受影响。
- `session/load` 恢复历史；无重复入库。
- 模型/模式切换原子性。
- Quota/login 错误不自动续跑。
- 单活跃 session：第二个 prompt 被拒绝，不并发。
- 服务端确认没有自动续写/空响应/自动切号/记忆提取/Issue 润色触发 Antigravity prompt。
- 首期不注入 MCP、不注入额外 System Prompt、不拼 Workspace Prompt。

### 不允许

- 用 Mock 替代 ACP 能力验证。
- 用未鉴权路径宣称通过。
- 首期用 `.agents/mcp_config.json` 或任何 MCP fallback 绕过“首期不注入 MCP”的限制。

## 15. 验收标准

1. Antigravity Session 能创建、Prompt、流式文本/Thinking/工具。
2. Permission 请求能显示、选择、拒绝、超时 deny；不影响其他 Session。
3. Abort 只影响目标 Session。
4. 进程崩溃只影响目标 Session。
5. `session/load` 历史恢复且不重复入库。
6. 首期不注入 MCP；Git MCP/自定义 MCP 入口明确不可用。
7. 模型/模式切换按 Session 生效。
8. Session 重开后按 `sessions.runtimeType` 正确路由。
9. 切换 repo 默认 Runtime 后，旧 Session 仍可访问（或明确只读），不误路由。
10. 未知 token/cost 显示 unknown，不填 0。
11. Todo/Revert/Sub-session 在 Antigravity 下隐藏，不伪造。
12. OpenCode/Claude Code 全量回归通过。
13. agy-only 安装可启动，不要求 OpenCode。
14. 每 repo 只允许 1 个活跃 Antigravity prompt；第二个被拒绝。
15. 服务端确认自动续写/空响应/自动切号/记忆提取/Issue 润色/后台任务不会触发 Antigravity prompt。
16. 首期不注入额外 System Prompt、不注入 MCP、不做多 Session 并发。
17. 代码中没有任何凭证读取/写入/管理。
18. 鉴权后的 ACP 能力有真实 Spike 证据；未验证项不进入验收。

## 16. 最小业务闭环验收用例（待实施）

以下步骤尚未执行；状态是“待实施 / PLANNED_AWAITING_USER / DEFERRED”，不是已验证。

| # | 闭环步骤 | 状态 | 验证方式 |
|---|---|---|---|
| 1 | Fourth Spark 创建任务 | 待实施 | 现有 Session 创建路径 |
| 2 | 创建/绑定独立 Worktree | 待实施 | `workspace-manager.ts:57-90` |
| 3 | 创建 Antigravity Session | PLANNED_AWAITING_USER | ACP `session/new` |
| 4 | 设置 Worktree cwd（不注入 MCP/System Prompt） | PLANNED_AWAITING_USER | ACP `session/new` cwd |
| 5 | 发送 Prompt | PLANNED_AWAITING_USER | `session/prompt` |
| 6 | 接收文本/Thinking/工具事件 | PLANNED_AWAITING_USER | `session/update` |
| 7 | 处理 Permission | PLANNED_AWAITING_USER | `session/request_permission` |
| 8 | Agent 实际修改文件 | 待实施 | worktree diff |
| 9 | Git MCP 执行交付操作 | DEFERRED | 首期不注入 MCP |
| 10 | Fourth Spark 感知任务结果 | 待实施 | `TurnOutcome` + Session 状态 |
| 11 | 历史消息持久化 | 待实施 | `db/sync` + 重开 |
| 12 | Session 重新打开 | 待实施 | `session/load` + DB |
| 13 | Abort 不影响其他任务 | 待实施 | 单活跃 Session；kill 本 session 进程 |
| 14 | OpenCode/Claude Code 不受影响 | 待实施 | 全量回归 |

## 17. 决策汇总表

| 原设计决策 | 真实代码或协议证据 | 是否成立 | V2 决策 | 修改原因 |
|---|---|---|---|---|
| 一个 repo 一个 ACP 进程 | Antigravity CLI 1.5.19 未声明 `session/cancel`；实测无响应；CLI 有 `--process-per-session`（隔离行为待验证） | 否 | **per-session 进程**（或经验证的 `--process-per-session`） | 取消/崩溃隔离 |
| 不需要修改路由层 | `routes/sessions/*` 全部 `requireClient(repoId)`；`runtime-manager.ts:103,170` 一个 repo 一个 provider | 否 | **按 session.runtimeType 解析 client** | 旧 Session 所有权 |
| 不需要修改前端主链路 | `RunView.tsx:637`、`ReposPage.tsx:455-464`、`AddRepoModal.tsx:324-344` | 否 | **runtime 选项 + capability** | 避免 runtimeType 硬编码 |
| 新增 external credential channel 必要 | `RuntimeProvider` 强制 writer/channel；`account-store` + no-op 可运行 | 部分 | **推荐 external，非阻塞** | 语义清晰，改动小 |
| MCP 通过 ACP `session/new` 注入 | 首期合规范围决定暂缓；`routes/mcp.ts:30-39` 需要 sessionId | 否（首期） | **DEFERRED；首期不注入 MCP** | 首期只做交互式编码 |
| 合成 `step-finish` 即可 | Monitor 只判断存在性（`session-monitor.ts:299-304`） | 部分/危险 | **TurnOutcome + Stop Reason 映射** | 避免误判截断/完成 |
| `session/load` 可恢复历史 | capabilities 声明；未鉴权 BLOCKED | 未验证 | **幂等投影 + 游标/去重；验证后启用** | 避免重复入库 |
| 鉴权留在 agy | `initialize` authMethods；`session/new` 要求鉴权 | 是 | **保持 external；不实现凭证层** | 合规/安全 |
| 消费者 Antigravity 登录态可作为第三方 Runtime | ACP 文档 + 维护者支持 human-driven interactive ACP client | 是（交互式） | **交互式 SUPPORTED_BY_MAINTAINER_GUIDANCE；自动化 NO-GO** | 按维护者指引推进交互式 |
| 模型目录动态 | ACP `session/new`/`agy models`；未鉴权 BLOCKED | 部分 | **动态目录，不硬编码** | 版本漂移 |
| Token/Cost 照常记录 | `sessions.cost/tokens` notNull default 0（`db/schema.ts:166-171`） | 否 | **未知不填 0；usage_known/nullable** | 数据真实性 |
| 现有 Runtime 不受影响 | Provider 可并存；但 Manager 单 provider/repo | 部分 | **多 runtime 实例 + lazy 旧 runtime** | 切换兼容 |
| 自定义 MCP / 额外 System Prompt / 多 Session 并发 | 维护者未确认；首期范围决定暂缓 | 否（首期） | **DEFERRED；服务端禁用** | 只做人类驱动交互 |
| 自动化 Agent 后端 | FAQ/maintainer 明确禁止消费者 OAuth | 否 | **NO-GO** | 合规 |
| OpenCode 仍是启动依赖 | `cli.ts:48` → `cli/paths.ts:94-110` | 否 | **runtime-aware 依赖检查** | agy-only 启动 |

## 18. 未决问题与阻塞

### 已完成（2026-11-29 P0）

- **用户授权验证**：已由用户通过官方 CLI 完成交互式登录；未读取/复制凭证。
- 已实测：`session/new`、`prompt`、`session/update`（10 类）、permission allow/deny、model/mode 切换、cancel、`session/load`、`session/list`、`session/close`、usage。
- 详见 [ANTIGRAVITY_ACP_P0.md](ANTIGRAVITY_ACP_P0.md)。

### WAITING / BLOCKED

- `session/resume` 回退。
- `session/list` 的 cwd 过滤。
- 无效 config value 的错误形状。
- `session/close` 幂等性。
- allow 模式下的写文件；越界 permission 中止路径。
- `systemPrompt.append`。
- 多 Session 并发与 `--process-per-session` 的真实进程/内存行为。
- Load 后 cwd 的独立 `pwd` 证据；Close 后更长时间窗口的迟到 update。
- 自定义 MCP / 额外 System Prompt / 多 Session 并发：**DEFERRED**，等待进一步确认。
- 商业/对外服务的使用条款边界；未确认前不得对外发布。
- Google 账号/配额/自动化限制的合规确认；维护者回复不是正式合同/零封号保证。

### 需要产品决策

- 切换默认 Runtime 后，旧 Session 继续运行（保留旧 Provider）还是只读？
- Antigravity 并发上限与资源预算。
- 是否接受 `session/load` 失败时旧 Session 只读。
- 是否需要在首期接入 Antigravity 的 mode/plan/artifact，还是只做基础编码任务。

## 19. P0 实测后的设计修订（2026-11-29）

> 本节以 [ANTIGRAVITY_ACP_P0.md](ANTIGRAVITY_ACP_P0.md) 为准；与前文冲突时，本节优先。

### 19.1 JSON-RPC request id

- agy 的 `session/request_permission` 使用 **字符串 id**（如 `"1"`）；客户端必须接受 `string | number`，并原样回传同类型 id。
- 只接受数字 id 会把 permission 请求当 notification 丢弃，导致 turn 永久挂起（P0 首次 allow run 的 180s 超时）。
- P1 已修复：`AcpProcess` 的 pending map 与响应路径支持 `string | number`；新增回归测试。

### 19.2 Cancel

- `session/cancel` 是 **notification**，不是 request；没有“cancel 的响应”。
- 正确判定是原 `session/prompt` 返回 `stopReason: "cancelled"`（本次 3ms），不是等待 cancel 响应。
- 首期仍保留 kill 进程作为超时兜底；正常路径优先发 `session/cancel` notification。
- 不应把 cancel 当作 `session.idle` 的普通完成；必须映射为 `cancelled` TurnOutcome。

### 19.3 Permission

- Options 只有 `allow_once` / `reject_once`（`allow` / `deny`），没有 `allow_always`；选择基于 `kind`，不基于 `name` 文案。
- 读操作可能不触发 permission（`read_file` 直接执行）；`run_command`、`write_file` 才触发。A8 不能假设每个工具调用都有权限闸门。
- Deny 后工具 `status = "failed"`，`rawOutput` 带明确拒绝文本；turn 仍可能 `end_turn`。不能仅用 turn 结束原因判断权限是否被拒绝。
- 自动拒绝应选择 reject/deny option；没有该 option 时才回 `{outcome:{outcome:"cancelled"}}`。
- P1 已修复自动拒绝选择 deny option。

### 19.4 Config / Model / Mode

- `set_config_option` 返回 **完整 configOptions**，不是单条；必须整体替换。
- 切模型会联动 `thought_level` 的合法值集合；不能只更新 `model`。
- 模型身份有两套表示：`models.currentModelId`（base+level）与 `configOptions` 的 `model` + `thought_level`。
- Mode 切换同时产生 `current_mode_update` 与 `config_option_update`；A7/A8 必须都处理。
- UI/DB 的模型显示以 `configOptions` / `current_mode_update` 为准；模型自报只作辅助。

### 19.5 事件映射

P0 实际出现的 `session/update` 类型：

- `agent_message_chunk`、`agent_thought_chunk`
- `tool_call`、`tool_call_update`
- `usage_update`
- `session_info_update`
- `config_option_update`、`current_mode_update`
- `user_message_chunk`（load replay）
- `available_commands_update`（可忽略）

未出现：`plan`、`subagent_update`、`notice`、`compaction_update`。

`tool_call` 含标准字段之外的 `name`、`args`；`tool_call_update.rawOutput` 可能是字符串（read）或对象（execute，含 `exit_code`/`output`）。映射以 `kind`、`locations`、`rawInput`、`rawOutput` 为准，`name`/`args` 做可选兼容。

### 19.6 Load / List / Close

- `session/load` 成功；`session/resume` 未触发。
- Message chunk 在 load response **之前**到达；辅助 update 在 response **之后**到达。客户端必须在 response 后继续处理一段时间的 update，不能立刻认为重放结束。
- 无重复 chunk；无自动重放 prompt；model/mode 回到该 session 默认值。
- `session/list` 默认返回全局列表；按 cwd 过滤未验证。
- `session/close` 1ms 返回 `{}`；1.5s 内无迟到 update；幂等性未验证。

### 19.7 Usage / Cost

- `session/prompt` 结果与 `usage_update` 均携带真实 usage（input/output/thought/total，部分含 cachedRead）。
- cost 仍未知；不得填 0。
- 探针 transcript 的 `*Tokens` 被 redaction；原始数值在 `.stdout.txt` summary。

### 19.8 仍未验证

`session/resume`、list cwd 过滤、无效 config value、close 幂等性、allow 写文件、越界 permission、`systemPrompt.append`、多 session/并发、load 后 cwd 独立 `pwd`、close 后更长观察窗。
