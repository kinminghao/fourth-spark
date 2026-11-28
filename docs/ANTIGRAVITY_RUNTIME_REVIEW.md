# Antigravity Runtime 架构审查

> 状态：审查完成，实施未开始
> 日期：2026-11-28
> 审查对象：初版《Antigravity CLI (agy) 作为 Runtime 的设计方案》
> 结论：**继续推进交互式 Antigravity Runtime；交互式 ACP Client 受维护者指引支持，自动化后端 NO-GO，自定义 MCP/额外 System Prompt/多 Session 并发暂缓；实施计划准备中，等待确认后进入代码。**
> 证据级别：官方文档 `[OFFICIAL]`；本机 1.5.19 实测 `[REAL]`（见 ACP Spike）；仓库代码 `[CODE]`；推断 `[INFER]`；未验证/阻塞 `[BLOCKED]`。

## 1. Executive Summary

### 1.1 总体判断

Antigravity 在**技术上**可以作为 Fourth Spark 的一个 Runtime，但**不是“新增一个 Provider、路由和前端不用改”**的接入。首期定位为交互式 ACP Client：**SUPPORTED_BY_MAINTAINER_GUIDANCE**；自动化后端 **NO-GO**；自定义 MCP/额外 System Prompt/多 Session 并发 **DEFERRED**；生产实施 **AWAITING_CONFIRMATION**。

真实代码表明：

- `RuntimeClient`/`RuntimeProvider` 抽象足以承载 agy；
- Claude Code Provider 已经证明了“stdio 子进程 + 事件适配器 + DB 同步”的模式可复用；
- 但 **Session 所有权、进程隔离、OpenCode 启动依赖、事件语义** 四处需要架构级调整；
- `session/new` 之后的能力在本次环境全部 **BLOCKED**，不能用未鉴权路径批准实现。

### 1.2 P0 问题（必须先解决）

| # | 问题 | 影响 |
|---|---|---|
| P0-0 | 合规与首期范围：交互式 ACP Client 受维护者指引支持；自动化后端 NO-GO；自定义 MCP/额外 System Prompt/多 Session 并发暂缓 | 必须做服务端功能隔离；不能把维护者回复当正式合同或零封号保证 |
| P0-1 | Repository Runtime 与 Session Runtime 没有分离 | 切换 Runtime 后旧 Session 会被送到新 Runtime，旧会话无法继续 |
| P0-2 | 启动依赖检查强制要求 OpenCode | 只装 agy 的机器无法启动 Fourth Spark |
| P0-3 | Antigravity CLI 1.5.19 没有声明 `session/cancel`；CLI 提供 `--process-per-session`，但其隔离行为待鉴权验证 | 共享进程 + 杀进程取消会静默影响其他任务 |
| P0-4 | 鉴权后的 ACP 能力未验证 | `session/new`、prompt、update、permission、MCP、load 全部 BLOCKED |

### 1.3 P1 问题（实施前必须有设计）

- 事件语义与 Turn 结果映射（`step-finish`、Stop Reason、cancel/error）；
- Permission/Question 的 requestId/optionId 映射；
- `session/load` replay 与 SSE 重连的一致性；
- MCP `session/new` 注入与 Session 级绑定；
- Token/Cost 的“未知”表达；
- 前端 capability 判断，而不是 `runtimeType` 硬编码。

### 1.4 是否阻塞实施

**交互式路径不阻塞。** 交互式自研 ACP Client 为 **SUPPORTED_BY_MAINTAINER_GUIDANCE**；第三方自动化后端 **NO-GO**；自定义 MCP/额外 System Prompt/多 Session 并发 **DEFERRED**。生产实施在计划确认后进入；P0-1 到 P0-4 仍需按计划解决。

## 2. 当前 Runtime 架构与调用链

### 2.1 抽象边界

```text
RuntimeProvider  ── 生命周期/进程/MCP/凭证通道
      │
      └── RuntimeClient ── Session/Prompt/Message/Event/Question/Model
              │
              ├── OpenCodeProvider  (HTTP, 一个 repo 一个 opencode serve)
              └── ClaudeCodeProvider (stdio, 一个 session 一个 claude -p)
```

接口定义：

- `RuntimeProvider`：`packages/server/src/core/runtime-provider.ts:8-40`
- `RuntimeClient`：`packages/server/src/core/runtime-client.ts:12-35`
- 共享类型：`packages/server/src/core/runtime-types.ts:1-120`
- 凭证通道：`packages/server/src/core/runtime-types.ts:111-117`
- `needsCredentialPush`：`packages/server/src/core/runtime-provider.ts:42-47`

当前代码没有独立的 RuntimeInstance 实体：`repoProviders`（`core/runtime-manager.ts:103`）加上 Provider 内部的 `managed`/`repos` map 就是实例管理。OpenCode 是“一个 repo 一个 `opencode serve` 进程”；Claude Code 是“一个 repo 一个 client + 每 Session 一个 `claude -p` 子进程”。Antigravity V2 需要把实例粒度改成 per-session。

`lib/process-manager.ts` 只是注册 Provider 的 wiring（`:23-27`）；真正的生命周期在 `core/runtime-manager.ts` 和各自 Provider。

### 2.2 调用链

```text
Web / API
  │
  ├─ POST /api/repos/:id/sessions
  │    └─ routes/sessions/crud.ts:121  runtimeManager.requireClient(repoId)
  │         └─ core/runtime-manager.ts:189-193
  │              └─ getClient(repoId):183-187
  │                   └─ providerFor(repoId):112-117
  │                        └─ repoProviders.get(repoId):103,114
  │                             └─ provider.getClient(repoId):165,183
  │
  ├─ POST /api/repos/:id/sessions/:sid/actions/prompt
  │    └─ routes/sessions/messages.ts:16-44  requireClient(repoId)
  │
  ├─ GET /api/repos/:id/sessions/:sid/events
  │    └─ routes/events.ts:97-140  requireClient(repoId) + withDirectory(...)
  │
  ├─ SessionMonitor
  │    └─ core/runtime-manager.ts:171  sessionMonitor.register(repoId, client)
  │         └─ lib/session-monitor.ts:645-735  getSessionStatus/getMessages/getTodos
  │
  └─ DB Sync
       └─ routes/events.ts:79-82  syncSseEvent(...)
            └─ db/sync.ts:251-320
```

### 2.3 真正 Runtime 无关的部分

| 模块 | 原因 |
|---|---|
| `RuntimeClient` 接口 | 路由/监控只依赖方法签名 |
| `RuntimeManager` 生命周期 | `registerProvider/start/stop` 不感知具体 runtime |
| Session CRUD 路由 | 通过 `requireClient(repoId)` 取 client |
| `StdioRuntimeClient` 模式 | Claude Code 已证明 stdio 子进程可复用 |
| `db/sync.ts` | 只要事件形状符合 OpenCode envelope 即可落库 |
| 前端 SSE 解析 | 只要事件名/字段符合现有 envelope 即可 |

### 2.4 仍然 OpenCode 耦合的部分

| 模块 | 证据 | 影响 |
|---|---|---|
| SSE 过滤 | `routes/events.ts:13-33` 依赖 `properties.sessionID` | ACP 事件必须被适配成同样的 envelope |
| DB 事件 switch | `db/sync.ts:265-315` 只认 `session.updated`/`message.updated`/`message.part.*`/`todo.updated` | ACP 事件不能直接落库 |
| Session Monitor | `lib/session-monitor.ts:299-344` 依赖 `step-finish`；`645-735` 依赖全局 `getSessionStatus` | ACP 没有这些形状 |
| MCP session 解析 | `mcp/git-tools/helpers.ts:29-56` 用 `getSessionStatus` 的 busy 数量猜 Session | 多 Session 并发时会拒绝自动关联 |
| Runtime 切换 UI | `web/src/pages/ReposPage.tsx:455-464` 只在 opencode/claude 间切换 | 新增 antigravity 需要 UI 改动 |
| Revert UI | `web/src/components/RunView.tsx:637` 只排除 claude-code | Antigravity 会错误显示 Revert |
| 指令文件 | `routes/agents-md.ts:34-44` 只有 opencode/claude-code | `antigravity` 会回退到 AGENTS.md |
| 启动依赖 | `cli/paths.ts:94-110` 无条件要求 `opencode --version` | agy-only 机器无法启动 |
| Provider 模型 | `routes/models.ts:19-65` 依赖 `/provider` 形状 | Antigravity 需要提供同样形状的目录 |

### 2.5 Task / Session / Worktree 关联

- Fourth Spark **没有独立的 runtime Task 实体**；任务单元就是 Session。
- Session ↔ Worktree：`sessions.workspaceId` → `workspaces.localPath`（`db/schema.ts:153-193`、`db/schema.ts:31`；worktree 创建见 `lib/workspace-manager.ts:57-90`）。
- Session ↔ Issue/PR：`sessions.issueId` + `sessionLinks`（`db/schema.ts:160`、`db/schema.ts:382`）。
- 父子 Session：`sessions.parentId`（`db/schema.ts:157`）；OpenCode 的 `parent_id/parentID` 同步到该字段（`db/sync.ts:66`）。
- 因此 **Task 的 runtime 归属就是 Session 的 runtime 归属**；不需要新增 Task runtime 字段，但必须给 Session 增加 runtime 绑定。

## 3. Claude Code Provider 已解决的兼容性问题

Claude Code 是最接近 Antigravity 的模板：

- **一 Session 一子进程**：`runtimes/claude-code/client.ts:2-10`；`abort` 直接 kill 该 Session 的进程（`:296-307`），不会影响其他 Session。
- **SSE 适配器**：`runtimes/claude-code/event-adapter.ts:1-12` 把 NDJSON 转成 OpenCode envelope；`buildSseBlock` 在 `:47-60`。
- **DB/历史回退**：`getMessages`（`:204-209`）先读内存投影，再读 DB；`getTodos`（`:211-216`）同理。
- **不支持能力显式降级**：`revert` 返回 501（`:394-396`）；`listQuestions` 返回空（`:378-380`）；`getProviders` 返回静态目录（`:398-410`）。
- **Session 状态**：`getSessionStatus` 用内存 `managed` + `sessionInfo` 生成（`:218-227`）。
- **MCP**：`runtimes/claude-code/mcp.ts` 写 `.mcp.json` 的 `mcpServers`。

### 可以直接复用

- `RuntimeClient` 的 session/prompt/abort/eventStream 结构；
- per-session 子进程 + 内存状态 + DB 回退；
- SSE block builder 的思路；
- `RuntimeProvider` 的 repo 级生命周期；
- `db/sync` 的事件 envelope（前提是适配器输出同样形状）。

### 不能直接复用

- Claude Code 的 NDJSON schema（ACP 是 JSON-RPC + session/update）；
- `abort` 只 kill 子进程（ACP 需要协议 cancel，或 per-session 进程）；
- `listQuestions` 空实现（Antigravity 有 permission request）；
- `revert` 501（Antigravity 也没有；但 UI 需要 capability）；
- `.mcp.json` 注入（ACP 应优先 `session/new` 的 `mcpServers`）。

## 4. 初版设计逐项审查

| 初版决策 | 真实代码/协议证据 | 是否成立 | 审查结论 |
|---|---|---|---|
| 一个 repo 一个 ACP 进程 | Antigravity CLI 1.5.19 未声明 cancel；`session/cancel` 无响应；CLI 提供 `--process-per-session` | **不成立** | 改为 per-session 进程，或使用 `--process-per-session` |
| 不需要修改路由层 | 所有 Session 路由都 `requireClient(repoId)`（`routes/sessions/crud.ts:121`、`messages.ts:16`、`events.ts:100`） | **不成立** | 需要按 Session 的 runtime 解析 client |
| 不需要修改前端主链路 | `RunView.tsx:637`、`ReposPage.tsx:455-464`、`AddRepoModal.tsx:324-344` 都是 runtimeType 硬编码 | **不成立** | 需要 runtime 选项 + capability |
| 新增 external credential channel 必要 | `RuntimeProvider` 强制 `credentialWriter` + `credentialChannel`；`account-store` + no-op 可运行 | **不是必要** | 可加 `external` 清洁化；不加也能用 no-op |
| MCP 通过 `session/new` 注入 | ACP capabilities 未验证；`session/new` 被鉴权阻塞；MCP 路由已有 session-specific URL | **未验证** | 需鉴权 Spike；需要 internal session ID 预生成 |
| 合成 `step-finish` 让 Monitor 继续工作 | Monitor 只判断 `parts` 里是否存在 `step-finish`（`session-monitor.ts:299-304`），不检查 finish reason | **部分成立但危险** | 需要 Turn outcome/Stop Reason 映射，不能只合成 |
| `session/load` 可恢复历史 | capabilities 声明 load；未鉴权阻塞；replay 形状未验证 | **未验证** | 需要验证重复入库和 SSE 一致性 |
| 鉴权完全留在 agy | `initialize` 返回 authMethods；`session/new` 要求鉴权 | **成立** | 不实现凭证层；但需要明确 BLOCKED 的测试边界 |
| 模型目录动态获取 | `session/new` 返回 model catalog 的说法未验证；CLI 有 `agy models` | **部分成立** | 不能硬编码；需要鉴权后复测 |
| Token/Cost 可以照常记录 | `sessions.cost/tokens` 是 `notNull default 0`（`db/schema.ts:166-171`） | **不成立** | 未知不能填 0；需要 nullable/known 标志 |
| 现有 Runtime 不受影响 | 新增 Provider 本身可并存；但 `RuntimeManager` 每 repo 只记一个 provider（`:103,170`） | **部分成立** | 需多 runtime 解析；否则切换会破坏旧 Session |
| OpenCode 仍是启动依赖 | `cli.ts:48` → `cli/paths.ts:94-110` | **不成立** | 需要 runtime-aware 依赖检查 |

## 5. 已确认的问题

### P0-0 合规最终决策：交互式 ACP Client（维护者指引支持）

必须区分正式条款、官方文档、官方仓库维护者回复和社区解释：

| 来源 | 类型 | 原文要点 | 权重 |
|---|---|---|---|
| <https://antigravity.google/terms> | 正式条款 | Additional Terms §6：使用第三方软件、工具或服务访问 Service 属于违约，可能导致 Antigravity/Gemini CLI 账号暂停或终止 | 正式条款 |
| <https://antigravity.google/docs/faq> | 官方 FAQ | 第三方软件访问 Antigravity 违反 ToS；headless `agy -p` 面向直接脚本/CI；把 `agy` 包进第三方 coding agent/应用、自动化账号轮换在消费者计划下不受支持 | 官方文档 |
| <https://antigravity.google/docs/cli/acp> | 官方技术文档 | `agy acp` 启动 ACP stdio server；编辑器启动子进程，agent/tools/sign-in/settings 来自 Antigravity CLI | 官方文档 |
| <https://antigravity.google/docs/ide/extensions/acp> | 官方技术文档 | “Any ACP client can launch Antigravity CLI. Configure it to run this command with the project directory as the working directory: `agy acp`” | 官方文档 |
| <https://github.com/google-antigravity/antigravity-cli/issues/1493> | 官方仓库 collaborator 回复（`manirajc`，`author_association=COLLABORATOR`） | 交互式、非编辑器 ACP UI，只要人类直接驱动，可以启动未修改的 `agy acp`；第三方 coding agent / autonomous harness / background orchestrator 不允许；个人单账号也没有 carve-out；直接确定性脚本/Git hooks/CI 单账号可用；API key/Cloud 是 harness 的合规路径 | 维护者说明，非正式条款 |
| <https://discuss.ai.google.dev/t/tos-clarification-is-opencode-antigravity-acp-official-agy-acp-in-opencode-permitted-under-the-antigravity-terms-of-service/202970> | 社区用户回复（`Rebbanpalli_Naveen`，非 staff/admin/moderator） | 只允许人类直接发原始 prompt 的 thin client；外层 harness 注入 system instructions、tool definitions、replayed context 或 automated loops 不允许；随后被其他用户质疑这些边界不在官方 Terms/FAQ/ACP 页面中 | 社区解释，非官方 |

**最终合规决策**：

- 交互式自研 ACP Client：**SUPPORTED_BY_MAINTAINER_GUIDANCE**。
- 消费者订阅下的外部自主 Agent 编排：**NO-GO**。
- 自定义 MCP、额外 System Prompt 注入、多 Session 并发：**DEFERRED**，等待进一步确认。
- 不将维护者回复描述为正式合同授权，也不承诺零封号风险；正式 ToS/FAQ 仍然有效，交互式路径仅按维护者指引推进。
- 不再因为扩展功能的政策不确定性整体阻塞交互式 ACP Client 的研发。

**场景矩阵**：

| 场景 | 描述 | 状态 | 依据 |
|---|---|---|---|
| A. 官方 `agy acp` 作为用户主动操作的 ACP Client | 人类逐轮驱动，官方未修改二进制，标准 ACP over stdio | **SUPPORTED_BY_MAINTAINER_GUIDANCE** | ACP 文档 + 维护者回复；非正式条款，不承诺零封号 |
| B1. ACP Permission 交互 | 客户端处理 `session/request_permission`，用户 allow/deny | **SUPPORTED_BY_MAINTAINER_GUIDANCE** | 标准 ACP Client 能力；维护者允许 human-driven 会话 |
| B2. 自定义 MCP / 额外 System Prompt / Workspace Prompt 注入 | 客户端向 ACP 注入 MCP server、system prompt、框架上下文 | **DEFERRED** | 维护者对 framework 注入 system prompt/context 的追问未回复；暂不启用 |
| C. `agy acp` 作为第三方 Agent Harness 的自动化后端 | 后台队列/autonomous loop/其他 agent 生成 prompt | **NO-GO（消费者计划）** | FAQ + maintainer 明确禁止；除非获得适用条款明确授权 |
| D. `agy -p` 第三方 Agent 自动化调用 | 第三方 coding agent/自动化循环调用 headless | **PARTIAL / NO-GO** | 官方 FAQ：headless 面向直接脚本/CI；第三方 agent/后台队列不允许 |
| E. 读取/转发/管理 OAuth Token | 提取、复制、代理、轮换 Antigravity OAuth | **NO-GO** | ToS/FAQ；maintainer 明确无 carve-out |

**Fourth Spark 实际行为分类（只读代码检查）**：

| 行为 | 代码证据 | 首期状态 | 服务端处理 |
|---|---|---|---|
| 用户主动 Prompt | `routes/sessions/messages.ts:16-44` | **SUPPORTED** | 保留；仅在用户请求时发送 |
| 创建 Session + 用户原始任务 + Worktree cwd | `routes/sessions/crud.ts:136-157`；`lib/workspace-manager.ts:57-80` | **SUPPORTED** | 使用 ACP `session/new` 的 cwd；不注入额外文本 |
| 自定义 Agent / System Prompt / fragments / memory / issue context | `routes/sessions/crud.ts:65-134` | **DEFERRED** | Antigravity 首期不注入；拒绝或清空这些字段 |
| Git MCP 注入 | `runtimes/*/mcp.ts`、`routes/mcp.ts:30-45` | **DEFERRED** | Antigravity provider `injectMcp` no-op；不写 `.agents/mcp_config.json` |
| Session Monitor 截断自动续写 | `lib/session-monitor.ts:299-364,645-735` | **NO-GO** | 服务端跳过 Antigravity client/session |
| 空响应自动重试/停滞检测 | `lib/session-monitor.ts:133-207,225-270` | **NO-GO** | 服务端跳过 |
| 自动切号 + 自动 reprompt | `lib/session-monitor.ts:719-755`；`lib/account-switcher.ts` | **NO-GO** | Antigravity 不使用账号池/轮换 |
| 记忆提取/合并（内部 Session） | `lib/session-monitor.ts:431-640`；`lib/memory-consolidation.ts:339-557` | **NO-GO** | 跳过 Antigravity；禁用手动入口 |
| Issue/评论 AI 润色 | `routes/issues/polish.ts:39-99,151-177` | **NO-GO** | Antigravity repo 返回 403/409 |
| 手动记忆提取 | `routes/agent-memories.ts:223-344` | **NO-GO** | Antigravity repo 返回 403/409 |
| 自主 Task Scheduler | 未发现独立 Agent 调度器；`lib/sync-scheduler.ts:1-20` 只同步 Git 数据 | 无 | 不新增 |
| 跨 Agent 自动循环 | 无平台级 agent-to-agent 循环 | **NO-GO** | 不新增 |
| 多 Session 并发 | 进程管理允许多 session | **DEFERRED** | 首期限每 repo 1 个活跃 Antigravity prompt；第二个返回 409 |
| OAuth 账号池/轮换 | `lib/auth-files.ts`、`lib/account-switcher.ts`、`lib/lease-writer.ts` | **NO-GO** | 不读取/不管理凭证 |

**首期服务端禁用点（必须代码检查，不能只靠前端隐藏）**：

| 自动 Prompt 入口 | 代码位置 | 服务端 Guard |
|---|---|---|
| 截断自动续写 | `session-monitor.ts:346-364`，调用 `:678/:706` | Antigravity client 不注册 SessionMonitor，或按 capability `automation=false` 跳过 |
| 空响应重试 | `session-monitor.ts:154-207` | 同上 |
| 自动切号 + reprompt | `session-monitor.ts:392-429,719-755` | Antigravity 禁用 account pool/rotation |
| 定时记忆提取 | `session-monitor.ts:431-640,762-792` | 不注册 Antigravity；`runExtractionScan` 跳过 |
| 手动记忆提取 | `routes/agent-memories.ts:223-344`、`session-monitor.ts:800-812` | 按 repo runtime 返回 403 |
| 记忆合并 | `memory-consolidation.ts:353,381,622-655` | Antigravity repo 跳过/拒绝 |
| Issue/评论润色 | `routes/issues/polish.ts:63,83,157,177` | 按 repo runtime 返回 403 |
| Session 创建的额外 Prompt | `routes/sessions/crud.ts:65-134` | Antigravity 只发用户原始 message；不拼 fragments/systemPrompt/memory/issue/workspace |
| 用户 Prompt | `routes/sessions/messages.ts:16-44` | 保留；单活跃 session guard |
| Git 同步调度 | `lib/sync-scheduler.ts:1-20` | 只同步 Git 数据，不调用 `.prompt()`；无需禁用 |

**结论**：

- 交互式 ACP Client：**SUPPORTED_BY_MAINTAINER_GUIDANCE**（非正式合同、非零封号保证）。
- 自动化后端：**NO-GO**。
- 自定义 MCP / 额外 System Prompt / 多 Session 并发：**DEFERRED**。
- 鉴权验证：**PLANNED_AWAITING_USER_APPROVAL**（用户通过官方 CLI 登录，最小规模）。
- 生产实施：**AWAITING_CONFIRMATION**。
- OAuth 提取、转发、账号轮换、配额绕过：**继续明确禁止**。

### P0-1 Session 所有权 / 路由

**证据**

- `repos.runtimeType` 是 repo 级：`db/schema.ts:14-21`。
- `sessions` 没有 runtime 字段：`db/schema.ts:153-193`。
- `sessions.id` 直接来自 runtime 返回的 `session.id`：`routes/sessions/crud.ts:136,142`。
- `RuntimeManager` 只维护 `repoProviders: Map<repoId, providerId>`：`core/runtime-manager.ts:103,170`。
- 切换 runtime 时先 `stop` 旧 provider，再 `start` 新 provider：`routes/repos.ts:351-368`。
- 所有 Session 路由都通过 repo 当前 client 取 Session：`routes/sessions/crud.ts:121,196`、`messages.ts:16,46,54,62`、`events.ts:100`。
- `stop` 会 `sessionMonitor.unregister(repoId)`：`core/runtime-manager.ts:175-180`。
- SessionMonitor 按 `repoId` 去重：`session-monitor.ts:814-823`；旧/新 Runtime 同时存在时，第二个 client 不会被注册，旧 Session 不会被监控。

**验证场景结果**

| 场景 | 当前行为 | 结果 |
|---|---|---|
| Repo 原本 OpenCode，有多个 Session | 正常 | OK |
| Repo 默认 Runtime 切到 Antigravity | `stop` 旧 provider，`start` 新 provider | 旧 Session 失去 client |
| 创建新 Antigravity Session | 新 client 创建 | OK（鉴权后） |
| 重新打开旧 OpenCode Session | `getSession/getMessages` 走 Antigravity client | **错误/404（或 DB 回退）** |
| 继续向旧 OpenCode Session 发 Prompt | `requireClient(repoId)` 返回 Antigravity client | **错误** |
| 切回 OpenCode | `stop` Antigravity，`start` OpenCode | 旧 Antigravity Session 失去 client |
| 已存在 Antigravity Session 仍访问 | 当前 runtime 可能已不是 Antigravity | **错误** |

**结论**：必须把 Repository 默认 Runtime 与 Session 固定 Runtime 分离。

**现有字段检查**：`sessions` 已有 `id/title/agent/model/directory/workspaceId/parentId/issueId`（`db/schema.ts:153-193`），但没有 runtime 或 runtimeSessionId；`model` JSON 是模型配置，`directory` 是路径，都不适合承载 runtime 归属。因此新增字段是必要变更，不是预设结论。

**最小 Schema 变更建议（V2 设计，不在本阶段实施）**

- `sessions.runtime_type`：text，默认 `opencode`，历史行按 `repos.runtime_type` 回填。
- `sessions.runtime_session_id`：text nullable；历史 OpenCode 行回填为 `sessions.id`；Antigravity 行存 ACP `sessionId`。
- 内部 `sessions.id` 由 Fourth Spark 生成或继续使用现有 runtime id；Antigravity 的 ACP UUID 存外部 ID。
- `RuntimeManager.getClient(repoId, runtimeType)`；Session 路由按 `session.runtimeType` 取 client。
- 旧 runtime 的 provider 需要保留运行（lazy start）或明确标记旧会话只读；不能只保留一个 `repoProviders`。

### P0-2 启动依赖检查强制 OpenCode

**证据**

- `cli.ts:48` 调用 `ensureDependencies()`。
- `cli/paths.ts:94-110` 无条件执行 `opencode --version`，失败直接 `process.exit(1)`。
- `process-manager.ts:23-25` 同时注册 OpenCode/Claude Code；注册本身不 spawn，但依赖检查先退出。

**影响**：在只安装 agy 的机器上，Fourth Spark 无法启动，即使所有 repo 都使用 Antigravity。

**建议**：依赖检查按数据库中的 `repos.runtimeType` 聚合：有 opencode 才要求 OpenCode；有 antigravity 才要求 `agy --version`；Claude Code 同理。或者改为启动后按 repo 报错，而不是全局退出。

### P0-3 进程隔离与取消

**证据**

- `initialize` capabilities 只声明 `resume/close/load/list/additionalDirectories`，没有 `cancel`。
- 实测 `session/cancel` 无响应（15s timeout）。
- CLI help 存在 `--process-per-session` 和 `--worker`。
- 初版方案“一个 repo 一个 ACP 进程”无法在不影响其他 Session 的情况下取消单个任务；`claude-code` 的 `abort` 是 kill 当前 Session 的子进程（`runtimes/claude-code/client.ts:296-307`），这才是可借鉴的隔离模型。

**建议**：首期采用 **per-session ACP 进程**（或 `--process-per-session`），abort = kill 该 Session 的进程；不要用共享进程 + kill 代替 cancel。

### P0-4 鉴权后的 ACP 能力未验证

**证据**：`ANTIGRAVITY_ACP_SPIKE.md` 第 2-3 节。`session/new`、`session/prompt`、`session/update`、`session/load`、permission、MCP、token、stop reason 全部 BLOCKED。

**建议**：在独立测试账号/测试工作区完成鉴权 Spike 之前，不进入实现。

### P1-1 事件语义与 Turn Result

**证据**

- `routes/events.ts:13-33` 依赖 `properties.sessionID`。
- `db/sync.ts:265-315` 只处理 OpenCode envelope 的几种事件。
- `session-monitor.ts:299-304` 只检查 `step-finish` 是否存在。
- `session-monitor.ts:645-735` 把 `busy/retry -> idle` 当作完成，并触发截断/空响应处理。

**风险**：ACP 没有 `step-finish` 原语；Stop Reason（end_turn/max_tokens/cancelled/refusal）如果被映射成 `session.idle`，Monitor 可能把 truncation/cancel 当作正常完成，或者把正常完成当作截断。

**建议**：适配器必须携带 Turn outcome；Monitor 需要按 runtime capability 读取 outcome，而不是只看 `step-finish` 存在性。

### P1-2 Permission/Question 映射

**证据**

- `PendingQuestion` 没有 option ID：`core/runtime-types.ts:76-86`。
- `replyQuestion` 路由按 sessionID 找 pending：`routes/sessions/messages.ts:62-86`。
- 前端 QuestionPanel 用 label/answers：`web/src/components/QuestionPanel.tsx:130-229`。
- ACP permission request 是 server→client request，带 requestId/optionId；未鉴权无法抓取真实形状。

**风险**：按 label 回传可能选错 option；多个 pending request 会混淆；拒绝/取消语义丢失。

**建议**：新增 requestId/optionId 映射；保留原始 option；超时默认 deny；不要伪造 Question。

### P1-3 Session Load / SSE 一致性

**证据**

- `eventStream` 是内存流：`runtimes/claude-code/client.ts:315-369`（可复用模式）。
- `db/sync` 用 part ID 做 upsert：`db/sync.ts:112-137`。
- ACP `session/load` 会 replay 历史（官方 capabilities 声明，未鉴权验证）。

**风险**：`session/load` replay + 实时 update 可能重复入库；SSE 断线后丢失事件；重连无法保证顺序。

**建议**：稳定 message/part ID；load 只做一次投影；事件缓冲 + 游标；幂等 upsert。

### P1-4 MCP 注入与 Session 绑定（首期 DEFERRED）

**证据**

- Session-specific MCP 路由需要 URL 里的 sessionId：`routes/mcp.ts:30-39`。
- `RuntimeClient.createSession` 不接受 sessionId：`core/runtime-client.ts:20-22`。
- ACP `session/new` 才生成 ACP sessionId；鉴权后未验证 `mcpServers` 形状。
- MCP handler 是 `createMcpHandler(...).fetch()`：`routes/mcp.ts:1-45`，通常是 Streamable HTTP。

**风险**：无法在创建 ACP Session 前把 Fourth Spark 的 session-specific MCP URL 传进去；repo-level 的 busy 启发式（`mcp/git-tools/helpers.ts:29-56`）在多 Session 并发时不可靠。

**首期处理**：不注入 MCP，不写 `.agents/mcp_config.json`；MCP 属于 **DEFERRED**。预生成内部 session ID 仍用于 Session 所有权/路由；后续若启用 MCP，再用内部 ID 拼 Session 级 URL，并单独验证传输。

### P1-5 Token/Cost 未知

**证据**：`sessions.cost/tokens` 是 `notNull default 0`（`db/schema.ts:166-171`）；`db/sync.ts` 从 session.updated 提取；Analytics 直接聚合。

**风险**：Antigravity 订阅可能没有逐 token 成本；填 0 会把“未知”显示成“免费”，违反任务要求。

**建议**：nullable 或 `usageKnown` 标志；前端显示“未知”；不要伪造 0。

### P1-6 前端 capability 硬编码

**证据**

- `RunView.tsx:637` `canRevert = activeRepo?.runtimeType !== "claude-code"`。
- `ReposPage.tsx:455-464` 只在 opencode/claude 间 toggle。
- `AddRepoModal.tsx:324-344` 只有两个 runtime 选项。
- 没有统一的 capability API；`runtimeType` 直接出现在 UI。

**建议**：新增 `RuntimeCapabilities`（provider/instance/session 三级），前端按能力隐藏 Todo/Revert/Sub-sessions/Question；不要继续加 `runtimeType` 分支。

### 官方支持与合规边界（审查任务 I）

| 项 | 官方/代码证据 | 结论 |
|---|---|---|
| 第三方 ACP 客户端 | 官方 ACP 文档列出 Zed、JetBrains、Android Studio、Xcode 通过 `agy acp` 接入 | **协议层支持**；但“自托管多用户平台”不是编辑器场景，未明确 |
| 订阅/配额 | 官方 README 说明使用你的 Google 登录/订阅；ACP `initialize` 返回 `oauth-personal` / `oauth-business` / `gemini-api-key` / `agent-platform` | 个人订阅可用；**是否允许多人共享/后台服务未明确** |
| 本地后台任务 | 官方 Headless 文档支持脚本/CI；ACP 是编辑器后台进程 | 协议支持；**长期后台/多 Session 并发限制未明确** |
| 自动化限制 | 官方文档没有给出明确的并发/自动化配额规则；`--process-per-session` 是 CLI 能力 | **未明确**，不能推断合规 |
| 商业/对外服务 | 官方文档/README 有数据采集说明；`auto` 模式不支持 business/enterprise（`docs/cli/modes`） | **未找到明确允许**；对外发布前必须法务/ToS 审查，**阻塞项** |
| CLI 版本/协议兼容 | 本次 1.5.19 返回 `protocolVersion 1`；capabilities 随版本变化 | 必须做版本 gate；不支持时明确报错，不静默降级 |
| 社区项目 | `agy_acp_server`、社区 bridge 等 | 只能作为参考，不能作为官方支持证据 |

> 结论：**协议可调用不等于商业使用合规。** 对外发布前，把“商业/多用户使用边界”列为阻塞项；首期只在内部/个人测试环境验证。

### P2-1 指令文件映射

`routes/agents-md.ts:34-44` 只有 opencode/claude-code；`workspace-manager.ts:79-80` 用 `instructionFileName(runtimeType)`。新增 antigravity 需要决定它读 AGENTS.md 还是 `.agents/` rules；否则会回退到 AGENTS.md。

### P2-2 自定义 Agent / Mode / Sub-session

ACP 的 mode 不是 OpenCode 的 agent；`listAgents` 不能直接复用自定义 Agent 的 `baseAgent` 语义。Sub-session 也没有 ACP 对应；不要把 subagent 事件伪造成 Fourth Spark 子会话。

## 6. 风险等级汇总

| 等级 | 项目 | 处理 |
|---|---|---|
| **P0** | 合规/范围约束（交互式受维护者指引支持；自动化 NO-GO；MCP/System Prompt/并发暂缓） | 服务端功能隔离；自动化后端禁用；扩展能力待确认 |
| **P0** | Session 所有权/路由 | V2 设计必须解决；需要 Schema + Manager + 路由改动 |
| **P0** | OpenCode 启动依赖 | 改为 runtime-aware 依赖检查 |
| **P0** | 进程隔离/取消 | 首期 per-session 进程或 `--process-per-session` |
| **P0** | 鉴权后 ACP 能力待验证 | 用户授权登录后做人类驱动的最小验证；未验证项不进入验收 |
| **P1** | 事件/Turn outcome | 适配器 + Monitor 改造 |
| **P1** | Permission/Question | requestId/optionId 映射 |
| **P1** | Session load/SSE | 幂等投影 + 缓冲/游标 |
| **P1/DEFERRED** | MCP 注入 | 首期不启用；后续重新确认合规与传输后再设计 |
| **P1** | Token/Cost 未知 | nullable/known 标志 |
| **P1** | 前端 capability | capability API，移除 runtimeType 硬编码 |
| **P2** | 指令文件 | 新增 antigravity 映射 |
| **P2** | Agent/Mode/Sub-session | 明确不支持或独立设计 |

## 7. 建议处理方案

0. **确认首期范围**：交互式 ACP Client 按维护者指引推进；自动化后端 NO-GO；自定义 MCP/额外 System Prompt/多 Session 并发暂缓。
1. **准备人类驱动的 ACP 验证计划**：用户通过官方 CLI 完成登录后，最小规模验证 initialize/session/new/prompt/update/permission/model/mode/cancel/load/cwd；不做 MCP、不做额外 System Prompt、不做多 Session 并发、不做压力测试。
2. **先定 Session 所有权**：接受 `sessions.runtimeType` + `runtimeSessionId` 的最小 Schema 变更；设计 `RuntimeManager` 的 per-session runtime 解析；旧 runtime 保留或旧 Session 只读，二选一。
3. **首期进程模型用 per-session**：复用 Claude Code 的 per-session 子进程 + `abort` kill 模式；每 repo 只允许 1 个活跃 Antigravity prompt。
4. **事件适配器只做“可证明的映射”**：先做 Direct/Stateful 映射；Stop Reason 需要映射；Permission 支持；Todo/Revert 明确标记 Unsupported，不伪造。
5. **MCP 首期不启用**：不注入 `mcpServers`，不写 `.agents/mcp_config.json`；后续另立设计并重新确认合规。
6. **UI 先加 capability**：隐藏 Todo/Revert/Sub-sessions/custom agent/MCP/多 Session 入口；runtime 选项增加 antigravity；不要继续用 `runtimeType` 判断。
7. **依赖检查按 repo runtime 聚合**：没有 OpenCode 不应阻塞 agy-only 安装。

## 8. 是否阻塞实施

**交互式路径不阻塞；生产实施等待确认。** 原因：

- P0-0 已决策：交互式 ACP Client 受维护者指引支持；自动化后端 NO-GO；MCP/System Prompt/多 Session 并发暂缓；
- P0-1、P0-2、P0-3 是代码/协议事实，不是实现细节；
- P0-4 是验证缺口，不能用 Mock 或未鉴权路径替代；
- 先准备人类驱动的验证计划和最小代码改造清单，等待确认后进入代码；自动化功能全部服务端禁用。

本轮准备到此停止；等待确认后再进入生产代码实施。
