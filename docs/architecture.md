# 架构详解

## 系统架构

```
┌─────────────────────────────────────────────────────────┐
│  Browser                                                │
│  React 19 + Vite + Zustand                              │
│                                                         │
│  ┌──────────┐ ┌──────────┐ ┌──────────┐ ┌────────────┐ │
│  │ ReposPage│ │ RunPage  │ │ DevPage  │ │SettingsPage│ │
│  ├──────────┤ ├──────────┤ │(Issues+PR│ ├────────────┤ │
│  │  Agents  │ │Analytics │ │ tabs)    │ │AgentDetail │ │
│  └──────────┘ └──────────┘ └──────────┘ └────────────┘ │
│        │           │             │             │        │
│        └───────────┴──────┬──────┴─────────────┘        │
│                    SSE + REST                           │
└────────────────────────┬────────────────────────────────┘
                         │
                         ▼
┌────────────────────────────────────────────────────────────┐
│  Server (Bun + Hono :3000 / HTTPS :3443)                   │
│                                                            │
│  ┌─────────────────────────────────────────────────────┐   │
│  │  Routes (23 模块)                                    │   │
│  │  repos · sessions · events · agents · issues · pulls │   │
│  │  tags · milestones · models · settings · health      │   │
│  │  workspaces · transcribe · cloud · agent-memories    │   │
│  │  analytics · fs · custom-agents · prompt-fragments ..│   │
│  └──────────────────────┬──────────────────────────────┘   │
│                         │                                  │
│  ┌──────────────────────┴──────────────────────────────┐   │
│  │  Core Abstraction Layer (core/)                      │   │
│  │                                                      │   │
│  │  RuntimeManager ─── 注册 Provider、路由 repo 生命周期  │   │
│  │  RuntimeClient ──── 统一的会话操作接口 (routes 依赖)   │   │
│  │  RuntimeProvider ── 运行时插件接口 (初始化/销毁/健康)  │   │
│  │  PluginRegistry ─── 通知/MCP/Git平台/账号池 注册中心  │   │
│  └──────────────────────┬──────────────────────────────┘   │
│                         │                                  │
│  ┌──────────────────────┴──────────────────────────────┐   │
│  │  Service Modules (lib/)                              │   │
│  │                                                      │   │
│  │  SessionMonitor ─── 状态轮询、自动恢复、截断续写       │   │
│  │  SyncScheduler ──── 每小时全量同步 Issue/PR/Comment   │   │
│  │  AccountSwitcher ── Claude 多账号轮换、Token 刷新      │   │
│  │  SenseVoice ─────── 本地语音转文字 (离线 STT)         │   │
│  │  TLS Manager ────── 自签证书、LAN HTTPS               │   │
│  │  MemoryExtractor ── Agent 记忆提取与管理               │   │
│  │  MemoryConsolid. ── 记忆合并与归并                     │   │
│  │  GitProvider ────── GitHub/Gitea/GitLab 统一抽象       │   │
│  │  MCP Server ─────── 给 Agent 暴露 Git 平台工具 (13个) │   │
│  │  LogRotate ──────── 运行时进程日志轮转                 │   │
│  └──────────────────────┬──────────────────────────────┘   │
│                         │                                  │
│  ┌──────────────────────┴──────────────────────────────┐   │
│  │  Drizzle ORM → PostgreSQL (Docker :5432)             │   │
│  │  20 tables: repos, sessions, messages, parts, todos, │   │
│  │  issues, pulls, tags, milestones, agentMemories ...  │   │
│  └─────────────────────────────────────────────────────┘   │
│                                                            │
│  ┌─────────────────────────────────────────────────────┐   │
│  │  Agent 运行时 (runtimes/)                             │   │
│  │                                                      │   │
│  │  OpenCodeProvider (:8081–8199, HTTP)                  │   │
│  │    Repo A → opencode serve :8081 (cwd /path/a)       │   │
│  │    Repo B → opencode serve :8082 (cwd /path/b)       │   │
│  │                                                      │   │
│  │  ClaudeCodeProvider (stdio, 按需 spawn)               │   │
│  │    Session X → claude -p --session-id X (cwd /path/c)│   │
│  └─────────────────────────────────────────────────────┘   │
└────────────────────────────────────────────────────────────┘
```

## 核心数据流

### 用户发送消息

```
Browser InputBar
  → POST /api/repos/:repoId/sessions/:id/prompt
    → Server route (sessions.ts)
      → RuntimeManager.requireClient(repoId)
        → RuntimeClient.prompt(sessionId, content)
          ├── OpenCode: HTTP POST → opencode serve 子进程
          └── Claude Code: spawn `claude -p` → stdin 写入 prompt
          → SSE 事件流返回
            → GlobalEventDispatcher 分发
              → SessionWorker 更新 Store
                → React 渲染
```

### 会话状态监控

```
SessionMonitor (每 3 秒轮询)
  → RuntimeClient.getSessionStatus()
    ├── idle → 检测截断 → 自动续写
    ├── busy → 状态转换通知
    └── retry → 检测限额错误
                 → AccountSwitcher.autoSwitch()
                   → 刷新 Token → 切换账号 → 重新提交
```

### MCP Git 工具调用

```
Agent 工具调用 (运行时内部)
  → MCP request → http://127.0.0.1:3000/api/repos/:repoId/mcp
    → git-tools.ts 解析工具名 (13 个工具)
      → GitProvider → GitHub/Gitea/GitLab API
        → 结果写入 PostgreSQL + 返回 Agent
```

### 后台数据同步

```
SyncScheduler (每小时)
  → 遍历所有 repos
    → GitProvider.listIssues/listPullRequests/listMilestones (全量)
      → 并发同步 comments/tags/pr-issue-links
        → 写入 PostgreSQL (upsert)
```

## 项目结构

```
fourth-spark/
├── packages/
│   ├── server/                  # 后端 API
│   │   ├── src/
│   │   │   ├── index.ts         # Hono 应用入口、路由挂载、静态文件、启动序列
│   │   │   ├── cli.ts           # CLI 入口 (start/stop/status/account/upgrade/serve)
│   │   │   ├── cli/
│   │   │   │   ├── start.ts     # 后台启动 (拉起 PostgreSQL + fork server)
│   │   │   │   ├── stop.ts      # 停止所有服务
│   │   │   │   ├── status.ts    # 检查运行状态
│   │   │   │   ├── account.ts   # 账号池生命周期 (serve/start/stop/status)
│   │   │   │   ├── upgrade.ts   # 自动更新二进制
│   │   │   │   ├── log-path.ts  # 数据/日志/账号池锁路径
│   │   │   │   └── paths.ts     # 运行时路径 (PID/端口/日志文件)
│   │   │   ├── account/                 # pool-only 账号池 Master
│   │   │   │   ├── main.ts              # 独立监听器入口（无 DB/UI/runtime）
│   │   │   │   ├── routes.ts            # /v1/* 协议路由（v1/v2）
│   │   │   │   ├── service.ts           # Master 服务装配 + 用量快照
│   │   │   │   ├── scheduler.ts         # 选号/续租/容量/冷却/亲和
│   │   │   │   ├── refresh.ts           # 唯一刷新入口（withAuthLock 事务）
│   │   │   │   ├── state.ts             # account-pool-state.json 持久化
│   │   │   │   ├── providers.ts         # ACCOUNT_POOL_PROVIDERS 白名单
│   │   │   │   └── constants.ts         # 持有上限、租约参数、默认端口
│   │   │   ├── core/                    # 运行时抽象层
│   │   │   │   ├── runtime-manager.ts   # 顶层编排器，路由 repo 到 provider
│   │   │   │   ├── runtime-client.ts    # 统一会话操作接口 (routes 依赖)
│   │   │   │   ├── runtime-provider.ts  # 运行时插件接口 (初始化/销毁/健康)
│   │   │   │   ├── runtime-types.ts     # 共享数据类型 (Session/Message/Todo/...)
│   │   │   │   ├── registry.ts          # 插件注册中心 (通知/MCP/Git/账号池)
│   │   │   │   └── types.ts             # 插件接口定义 (4 Phase)
│   │   │   ├── runtimes/                # 运行时实现
│   │   │   │   ├── opencode/            # OpenCode 运行时 (HTTP, 一个进程/repo)
│   │   │   │   │   ├── provider.ts      # 进程生命周期、端口分配、孤儿收养
│   │   │   │   │   ├── client.ts        # HTTP REST API 客户端
│   │   │   │   │   ├── credential.ts    # 认证文件读写
│   │   │   │   │   └── mcp.ts           # opencode.json MCP 注入
│   │   │   │   └── claude-code/         # Claude Code 运行时 (stdio, 一个子进程/session)
│   │   │   │       ├── provider.ts      # .mcp.json 注入、binary 检测
│   │   │   │       ├── client.ts        # StdioRuntimeClient (spawn claude -p)
│   │   │   │       ├── event-adapter.ts # NDJSON → SSE 事件转换
│   │   │   │       ├── credential.ts    # Claude 认证文件读写
│   │   │   │       └── mcp.ts           # .mcp.json MCP 注入
│   │   │   ├── db/
│   │   │   │   ├── schema.ts    # Drizzle 表定义 (21 表)
│   │   │   │   ├── index.ts     # 数据库连接
│   │   │   │   ├── query.ts     # 通用查询辅助
│   │   │   │   ├── sync.ts      # Runtime → PostgreSQL 数据同步
│   │   │   │   └── migrate.ts   # 生产环境 migration 执行
│   │   │   ├── lib/                             # 服务模块 (34 个)
│   │   │   │   ├── process-manager.ts           # 薄包装：注册 Provider → 导出 runtimeManager
│   │   │   │   ├── session-monitor.ts           # 会话状态监控与自动恢复
│   │   │   │   ├── sync-scheduler.ts            # 每小时全量同步 Issue/PR/Comment/Tag
│   │   │   │   ├── account-switcher.ts          # 账号切换/冷却（按 provider 参数化）
│   │   │   │   ├── auth-files.ts                # 账号存储：auth.json 凭证条目 + claude-accounts.json
│   │   │   │   ├── account-providers/           # 账号 Provider 描述符注册表
│   │   │   │   │   ├── types.ts                 # 描述符与策略接口（oauth/oauth-callback/api-key）
│   │   │   │   │   ├── auth-json.ts             # v1 凭证适配器（auth.json oauth/api-key 条目）
│   │   │   │   │   ├── anthropic.ts             # Anthropic (Claude) 描述符
│   │   │   │   │   ├── opencode-go.ts           # OpenCode Go 描述符（API Key）
│   │   │   │   │   ├── openai.ts                # OpenAI (ChatGPT) 描述符（浏览器 OAuth + accountId）
│   │   │   │   │   └── index.ts                 # 注册表 + DEFAULT_ACCOUNT_PROVIDER
│   │   │   │   ├── credential-broadcast.ts      # 凭证广播（按 runtime 凭证通道路由）
│   │   │   │   ├── credential-refresh.ts        # 凭证变更后 dispose account-store 实例
│   │   │   │   ├── token-refresh.ts             # Anthropic OAuth Token 刷新
│   │   │   │   ├── claude-usage.ts              # 订阅用量采集（按 provider）
│   │   │   │   ├── usage-client.ts              # 用量 API 客户端
│   │   │   │   ├── local-account-pool.ts        # 本地多账号池
│   │   │   │   ├── lease-client.ts              # Cloud 账号池客户端
│   │   │   │   ├── lease-keeper.ts              # Lease 续约守护
│   │   │   │   ├── lease-writer.ts              # Lease 凭证写入
│   │   │   │   ├── lease-constants.ts           # Lease 常量
│   │   │   │   ├── sensevoice-manager.ts        # SenseVoice 语音转文字模型管理
│   │   │   │   ├── tls-manager.ts               # 自签 TLS 证书、LAN HTTPS
│   │   │   │   ├── memory-extractor.ts          # Agent 记忆提取与执行
│   │   │   │   ├── agent-validator.ts           # Agent 名称校验缓存
│   │   │   │   ├── workspace-manager.ts         # Git Worktree 管理
│   │   │   │   ├── git-provider.ts              # GitHub/Gitea/GitLab 统一抽象
│   │   │   │   ├── git-url.ts                   # Git URL 解析 (host/owner/repo)
│   │   │   │   ├── git-runner.ts                # Git 命令执行器
│   │   │   │   ├── git-utils.ts                 # Git 平台数据查询辅助
│   │   │   │   ├── system-agents.ts             # 内置 Agent 初始化
│   │   │   │   ├── memory-consolidation.ts      # Agent 记忆合并与归并
│   │   │   │   ├── log-rotate.ts                # 运行时进程日志轮转
│   │   │   │   ├── claude-onboard.ts            # Claude OAuth 登录引导 + 账号增删（单锁写入）
│   │   │   │   ├── api-key-onboard.ts           # API Key 账号添加（校验 → 单锁写入账号与凭证）
│   │   │   │   ├── child-env.ts                 # 子进程环境变量过滤（黑名单策略）
│   │   │   │   ├── pagination.ts                # 列表接口分页辅助
│   │   │   │   ├── validation.ts                # 请求体 Zod 校验辅助
│   │   │   │   ├── instance-lock.ts             # 心跳启动锁（server.lock / account-pool.lock）
│   │   │   │   ├── lockfile.ts                  # 进程锁文件
│   │   │   │   └── config.ts                    # 环境变量、端口、版本、Worker 配置
│   │   │   ├── mcp/
│   │   │   │   └── git-tools.ts         # MCP Server: 13 个 Git 平台工具
│   │   │   ├── routes/                  # Hono 路由 (23 模块)
│   │   │   │   ├── repos.ts             # 仓库 CRUD + 进程控制
│   │   │   │   ├── sessions.ts          # 会话管理 + prompt
│   │   │   │   ├── events.ts            # SSE 事件流代理
│   │   │   │   ├── agents.ts            # 运行时内置 Agent 列表
│   │   │   │   ├── custom-agents.ts     # 自定义 Agent CRUD (全局 + 仓库级)
│   │   │   │   ├── prompt-fragments.ts  # Prompt 片段 CRUD (全局 + 仓库级)
│   │   │   │   ├── agent-memories.ts    # Agent 记忆 CRUD + 提取
│   │   │   │   ├── issues.ts            # Issue 同步 + CRUD
│   │   │   │   ├── pulls.ts             # PR 同步 + 合并
│   │   │   │   ├── tags.ts              # 自定义标签管理
│   │   │   │   ├── milestones.ts        # 里程碑同步
│   │   │   │   ├── models.ts            # LLM 模型列表
│   │   │   │   ├── agents-md.ts         # AGENTS.md 读写 (全局 + 仓库级)
│   │   │   │   ├── settings.ts          # 全局设置 KV
│   │   │   │   ├── git-hosts.ts         # Git 平台凭证管理
│   │   │   │   ├── usage.ts             # 账号与用量 API（按 provider 参数化）
│   │   │   │   ├── cloud.ts             # Cloud 账号池管理
│   │   │   │   ├── transcribe.ts        # 语音转文字 (SenseVoice)
│   │   │   │   ├── workspaces.ts        # Workspace 管理
│   │   │   │   ├── analytics.ts          # 费用分析统计
│   │   │   │   ├── fs.ts                # 文件系统浏览
│   │   │   │   ├── health.ts            # 健康检查
│   │   │   │   └── mcp.ts              # MCP 协议路由
│   │   │   └── middleware/
│   │   │       ├── cors.ts
│   │   │       ├── logger.ts
│   │   │       └── errors.ts
│   │   └── drizzle/                     # SQL migration 文件
│   │
│   └── web/                             # 前端 SPA
│       └── src/
│           ├── App.tsx                  # 路由定义、全局初始化
│           ├── main.tsx                 # React 入口
│           ├── pages/
│           │   ├── ReposPage.tsx         # 仓库列表 + 注册
│           │   ├── RunPage.tsx           # Agent 对话主界面
│           │   ├── DevPage.tsx           # Issue/PR Tab 切换容器
│           │   ├── IssuesPage.tsx        # Issue 管理（DevPage 子视图）
│           │   ├── PullRequestsPage.tsx  # PR 管理（DevPage 子视图）
│           │   ├── AgentsPage.tsx        # 自定义 Agent 列表 + 管理
│           │   ├── AgentDetailPage.tsx   # Agent 详情编辑
│           │   ├── AnalyticsPage.tsx     # 费用分析仪表盘
│           │   └── SettingsPage.tsx      # 设置 (Git Host、AGENTS.md、账号、模型、诊断)
│           ├── components/              # 31 个 UI 组件
│           │   ├── Layout.tsx           # 全局布局 + 侧边栏导航
│           │   ├── RunView.tsx          # 消息列表渲染
│           │   ├── SessionSidebar.tsx   # 会话列表侧边栏
│           │   ├── InputBar.tsx         # 消息输入框
│           │   ├── VoiceButton.tsx      # 语音输入按钮 (SenseVoice)
│           │   ├── VoiceOverlay.tsx     # 语音录制浮层
│           │   ├── Attachments.tsx      # 文件附件选择
│           │   ├── SidePanel.tsx        # 文件预览侧边栏
│           │   ├── ToolCallPanel.tsx    # 工具调用展开面板
│           │   ├── TodoProgress.tsx     # Todo 进度条
│           │   ├── ExecutionBlock.tsx   # 执行块渲染
│           │   ├── QuestionPanel.tsx    # Agent 提问交互
│           │   ├── MarkdownTable.tsx    # Markdown 表格渲染
│           │   ├── SwipeDrawer.tsx      # 移动端侧滑抽屉
│           │   ├── GuideTour.tsx        # 新手引导浮层
│           │   ├── DirectoryBrowser.tsx # 文件系统浏览器
│           │   ├── AddRepoModal.tsx     # 添加仓库弹窗
│           │   ├── AgentsMdModal.tsx    # AGENTS.md 编辑弹窗
│           │   ├── CommentComposer.tsx  # Issue/PR 评论编辑器
│           │   ├── IssueTree.tsx        # Issue 层级树
│           │   ├── IssueFilters.tsx     # Issue 筛选器
│           │   ├── IssueRow.tsx         # Issue 列表行
│           │   ├── IssueDetailPanel.tsx # Issue 详情面板
│           │   ├── IssueDetailWithTabs.tsx # Issue 详情 Tab 视图
│           │   ├── IssueCreateForm.tsx  # Issue 创建表单
│           │   ├── PrRow.tsx            # PR 列表行
│           │   ├── PrDetailPanel.tsx    # PR 详情面板
│           │   ├── LinkedIssueList.tsx  # Session 关联 Issue 列表
│           │   ├── LinkedPrList.tsx     # Session 关联 PR 列表
│           │   ├── ErrorBoundary.tsx    # 错误边界 + 崩溃兜底
│           │   └── ToastContainer.tsx   # Toast 通知容器
│           ├── stores/                  # Zustand 状态管理 (11 个)
│           │   ├── repo-store.ts        # 仓库列表 + 活跃仓库
│           │   ├── session-store.ts     # 会话、消息、状态
│           │   ├── agent-store.ts       # 内置 Agent 列表
│           │   ├── custom-agent-store.ts # 自定义 Agent
│           │   ├── issue-store.ts       # Issue 数据
│           │   ├── pr-store.ts          # PR 数据
│           │   ├── analytics-store.ts   # 费用分析数据 + 轮询
│           │   ├── draft-store.ts       # 消息草稿自动保存
│           │   ├── layout-store.ts      # 布局状态（含引导状态）
│           │   ├── theme-store.ts       # 主题 (system/dark/light)
│           │   └── toast-store.ts       # Toast 通知
│           ├── lib/                     # 核心逻辑
│           │   ├── api-client.ts        # 后端 API 封装
│           │   ├── session-orchestrator.ts # Worker 池编排
│           │   ├── session-worker.ts    # 单会话事件处理
│           │   ├── session-supervisor.ts # 会话健康检查
│           │   ├── global-event-dispatcher.ts # SSE 事件分发
│           │   ├── sse-events.ts        # SSE 消息解析
│           │   ├── message-parts.ts     # 消息内容类型处理
│           │   ├── freeze-monitor.ts    # UI 卡顿检测
│           │   ├── date-utils.ts        # 日期格式化
│           │   ├── format.ts            # 文本格式化
│           │   ├── git-url.ts           # Git URL 解析
│           │   └── config.ts            # API 地址配置
│           └── hooks/
│
├── npm/                                 # npm 发布包模板（零 postinstall，通过 optionalDependencies 分发二进制）
│   ├── package.json                     # 主包配置（声明 5 平台 optionalDependencies）
│   ├── cli.js                           # bin wrapper → 解析平台子包二进制并注入 FOURTH_SPARK_ASSETS_DIR
│   └── README.md                        # npm 页面展示的精简 README
│
├── scripts/
│   ├── build.sh                         # 跨平台构建 + npm 主包组装
│   ├── assemble-npm-platforms.sh        # 从 Release 产物组装 5 个平台二进制 npm 子包
│   ├── start.sh                         # 生产环境启动脚本
│   └── stop.sh                          # 生产环境停止脚本
│
├── .github/workflows/
│   └── release.yml                      # CI: 5 平台构建 → GitHub Release → npm publish
│
├── docker-compose.yml                   # PostgreSQL 容器
├── Makefile                             # 开发命令集
├── AGENTS.md                            # Agent 上下文指令
└── README.md
```

## 核心模块职责

### RuntimeManager (`core/runtime-manager.ts`)

顶层编排器，管理所有已注册的 RuntimeProvider 并路由 repo 生命周期调用：

- **Provider 注册** — `registerProvider()` 注册 OpenCode、Claude Code 等运行时
- **Repo 启动** — 按 `repos.runtimeType` 选择 Provider，调用 `initialize()`，返回 RuntimeClient
- **Cloud Lease 池** — 管理 LeaseKeeper 生命周期，cloud/local 模式切换
- **统一接口** — `getClient(repoId)` / `requireClient(repoId)` 让 routes 不关心底层运行时

### RuntimeClient (`core/runtime-client.ts`)

routes 依赖的统一会话操作接口，每个 repo 一个实例：

- Session CRUD、消息获取、prompt、abort、Todo、事件流
- 交互式 Question 应答、Agent 列表、Provider/Model 查询、revert
- 两种实现：`HttpRuntimeClient`（OpenCode）和 `StdioRuntimeClient`（Claude Code）

### OpenCodeProvider (`runtimes/opencode/provider.ts`)

管理 OpenCode 子进程（一个长驻 `opencode serve` 进程/repo）：

- **端口分配** — 8081–8199 范围内自动分配空闲端口
- **进程启动** — `Bun.spawn` 启动 `opencode serve`，等待就绪后注册
- **孤儿收养** — 启动时检查 PID 文件 (`pid-map.opencode.json`)，验证并收养存活的旧进程
- **MCP 注入** — 向仓库的 `opencode.json` 写入 MCP server 配置，停止时清理
- **初始同步** — 进程就绪后同步所有会话和消息到 PostgreSQL
- **并发安全** — 同一 repo 的 start() 调用通过 Promise 锁去重

### ClaudeCodeProvider (`runtimes/claude-code/provider.ts`)

管理 Claude Code CLI 子进程（一个 `claude -p` 子进程/session，按需 spawn）：

- **Stdio 通信** — 每个 session 按需 spawn `claude -p --output-format stream-json`
- **NDJSON → SSE** — `event-adapter.ts` 将 Claude Code 的 NDJSON 输出转为 OpenCode 兼容的 SSE
- **进程管理** — 新 prompt 杀旧进程，后续 turn 使用 `--resume` 恢复
- **MCP 注入** — 向仓库的 `.mcp.json` 写入配置

### SessionMonitor (`lib/session-monitor.ts`)

每 3 秒轮询所有活跃会话状态：

- **状态转换通知** — idle/busy/retry 之间的转换触发桌面和推送通知
- **截断自动续写** — 检测 assistant 消息缺少 `step-finish` 且有未完成 Todo → 自动发送 continue
- **空响应重试** — 检测 assistant 回复无可见内容 → 自动重试
- **限额错误处理** — 检测 rate limit 类错误 → 触发 AccountSwitcher
- **防抖与限流** — 去重冷却、最大续写次数、停滞检测、空闲响应检测

### SyncScheduler (`lib/sync-scheduler.ts`)

每小时自动从 Git 平台全量同步数据：

- **全量同步** — Issue、PR、Milestone、Comment、Tag 全部 upsert
- **并发控制** — 最多 3 个 repo 并发同步，每个 repo 内 5 并发拉取评论/PR 详情
- **PR-Issue 关联** — 解析 PR body 中的 `Closes #N` / `Fixes #N` 自动创建 prIssueLinks

### AccountSwitcher (`lib/account-switcher.ts`)

账号自动轮换（按 provider 参数化，当前主要服务 Claude 订阅账号）：

- **Token 刷新** — 通过 provider 描述的刷新策略续期 access_token
- **冷却机制** — 触发限额的账号进入冷却期，避免反复切换
- **轮换策略** — 按注册顺序环形选择下一个可用账号
- **文件同步** — 切换后经 provider 凭证适配器更新认证文件

### AccountProviders (`lib/account-providers/`)

多 provider 账号基础层——每个 provider 注册一个描述符：

- **描述符** — `{ id, label, 凭证适配器, 登录方式, alternateLogins?, 刷新策略, 用量源?, 身份提取?, refreshRuntimesOnSwitch?, removableWhenActive? }`，接口见 `types.ts`；登录方式按 `kind` 判别（`oauth` 粘贴授权码 / `oauth-callback` 浏览器回调 / `oauth-device` 设备码 / `api-key`），`alternateLogins` 承载同一 provider 的额外登录方式，凭证适配器为 `oauth` / `api-key`
- **已注册 provider** — `anthropic`（Claude，OAuth PKCE）；`opencode-go`（OpenCode Go 订阅，粘贴 API Key，经 models 端点校验、zen usage 采集用量，密钥不轮换）；`openai`（ChatGPT 浏览器 OAuth + 设备码无头登录，凭证带 `accountId`，无公开用量端点）
- **凭证适配器** — v1 实现读写 OpenCode auth.json 条目（`auth-json.ts`：OAuth 条目 `{type:"oauth",access,refresh,expires,accountId?}`、API Key 条目 `{type:"api",key}`）；v2（SQLite 凭证库）以同一接口替换
- **注册表** — `index.ts` 的 `getAccountProvider(id)` / `registerAccountProvider`；新增 provider 只需新增描述符模块并注册
- **凭证路由** — `lib/credential-broadcast.ts` 按 runtime 声明的 `credentialChannel`（`account-store` / `runtime-push`）与 `accountProvider` 绑定做 provider 限定的推送；account-store（opencode runtime）直读 auth.json，runtime-push（claude-code）只接收其绑定 provider 的凭证
- **账号存储** — `claude-accounts.json` 的 `activeIds: Record<providerId, accountId>` 记录各 provider 的激活账号；旧 `activeId` / `openaiActiveId` 字段在加载时自动迁移；OAuth 账号持久化 refresh/access/expires 与 `accountId`，API Key 账号以 key 作为持久凭证
- **HTTP 面** — `/api/usage`（`?provider=`）、`/api/usage/switch`（`provider` 可选）、`/api/usage/accounts`（POST 添加 API Key 账号 / DELETE 删除）、`/api/usage/oauth/authorize`（body 的 `method` 可选 `callback` / `device`，默认回调式）、`/api/usage/oauth/:provider/logins/:pendingId`（GET 轮询 / DELETE 取消，设备码追加 `?method=device`）；不带 provider 参数时保持 Anthropic 原契约；worker 模式只改变默认 provider 的账号来源，本地型 provider（opencode-go、openai）照常走本地路径
- **凭证生效** — opencode 在实例创建时解析 auth.json 并缓存 SDK/语言模型；凭证变更（添加/切换/删除活跃账号）后经 `lib/credential-refresh.ts` 对运行中的 account-store runtime 调用 `POST /instance/dispose` 重建实例状态，新凭证无需重启进程即用于后续会话（进行中的回合可能被中断）。API Key 与声明 `refreshRuntimesOnSwitch` 的 provider（openai）在切换时同样重建；Anthropic 保持原有实时 token 路径

### AccountPool Master (`account/`)

pool-only 账号池服务端——`fourth-spark account serve` 只启动 `/v1/*` 监听器，不加载 DB、Web UI、agent runtime、TLS、migration 或 sync scheduler，因此可与主 server 同机并存：

- **入口** — `account/main.ts` 创建独立 Hono app，挂载池路由与根诊断路由；不使用 `src/index.ts` 的全量启动序列。
- **模式隔离** — 进程设置 `ACCOUNT_POOL_MASTER=1`，强制 `isWorkerMode()=false`，不会递归连接远端 Master。
- **路由** — `/v1/health`、`/v1/lease`、`/v1/ratelimit`、`/v1/usage`、`/v1/usage/refresh`；provider 白名单由 `ACCOUNT_POOL_PROVIDERS` 控制（`account/providers.ts`）。
- **协议** — v1 保持 anthropic 旧契约；v2 增加显式 `provider`、`credential` 凭据包与 `leaseExpiresAt`，仅 v2 返回 `at-capacity`。
- **调度** — 按 provider 维护租约簿、持有上限、冷却、亲和；`currentAccountId` 幂等续租，`preferredAccountIdPrefix` 点名；sentinel / needsReauth 账号不参与选号。
- **刷新** — `refresh.ts` 是唯一 lease 刷新入口，`withAuthLock` 覆盖「读取 → 刷新 → 写回」；master 的用量采集跳过刷新；主 server 的用量刷新也走同一把锁并回写旋转后的 token。
- **状态** — `~/.fourth-spark/account-pool-state.json` 持久化租约/冷却/亲和/Worker 名册；停止时 flush。
- **生命周期** — `account start` 后台 spawn 并等待 `/v1/health` 就绪；`account stop` 校验进程身份后 SIGTERM/SIGKILL；`account status` 输出池健康与各 provider 账号/租用/需重认证数量。
- **锁** — pool master 使用独立的 `~/.fourth-spark/account-pool.lock`；主 server 继续使用 `server.lock`，两者互不阻塞。

### SenseVoice (`lib/sensevoice-manager.ts`)

本地离线语音转文字：

- **模型管理** — 首次启动自动下载 SenseVoice 二进制 + GGUF 模型 (~240 MB)
- **跨平台** — 支持 linux-x64、linux-arm64、darwin-arm64
- **转写** — `transcribe(audioPath)` 调用本地二进制，返回文本

### MemoryExtractor (`lib/memory-extractor.ts`)

自定义 Agent 的会话记忆提取与管理，采用「尝试水位线」状态机避免空结果与失败被无限重试：

- **提取** — 从会话历史构建 prompt，提取 add/update/merge/reinforce/skip 操作
- **分类** — general/decision/lesson/preference/pattern 五种记忆分类
- **重要度** — 0–1 浮点评分，reinforce 操作自动提升 20%
- **合并** — 多条旧记忆可合并为一条新记忆，旧记忆标记 supersededBy
- **认领与水位线** — `claimExtractionAttempt()` 用原子条件 UPDATE 认领一次尝试，把 `sessions.lastExtractionAt` 置为认领时刻的 `timeUpdated` 快照作为内容水位线，并写入带 `EXTRACTION_CLAIM_LEASE_MS` 租约的 `sessions.extractionRetryAt`（兼作在途锁与崩溃恢复上限）；调度扫描与手动提取（`POST /extract`）共用同一状态
- **结算与有界退避** — `processExtractionOutput()` 给出结果后，成功调用 `settleExtractionSuccess()` 归零尝试计数并清空重试，失败调用 `settleExtractionFailure()` 按 `EXTRACTION_RETRY_BACKOFF_MS` 安排下次重试；结算按认领租约条件更新，过期认领不会覆盖新认领的状态；尝试达到 `EXTRACTION_MAX_ATTEMPTS` 后进入休眠，直到会话产生新活动
- **结果判定口径** — 输出文件缺失、为空、无法解析，或解析出的动作落库失败，记为失败；合法 JSON 数组（含显式 `[]` 或条目全部被拒）记为完成，因此空结果同样推进水位线、不再重试
- **扫描策略** — `session-monitor.ts` 按 `EXTRACTION_SCAN_INTERVAL_MS` 周期触发：到期会话按 `lastExtractionAt` 最久未提取者优先排序，单次最多入队 `EXTRACTION_MAX_PER_SCAN` 个，跳过从未提取、无记忆且陈旧超过 `EXTRACTION_SKIP_STALE_DAYS` 的积压，并用互斥标志防止扫描重叠
- **审计日志** — `lib/memory-logs.ts` 以 JSONL 追加提取与扫描记录到 `~/.fourth-spark/memory-logs/`（每 Agent `extraction-<date>.jsonl`，扫描汇总 `extraction-scan-<date>.jsonl`）

### MemoryConsolidation (`lib/memory-consolidation.ts`)

Agent 记忆合并与归并：

- **合并** — 多条语义重叠的旧记忆合并为一条新记忆，旧记忆标记 `supersededBy`
- **归并策略** — 按 Agent 分组，计算重叠度，超阈值自动合并
- **与 MemoryExtractor 配合** — Extractor 提取新记忆，Consolidation 归并冗余

### MCP Server (`mcp/git-tools.ts`)

暴露给 Agent 的 Git 平台工具集（13 个工具）：

- 仓库信息查询 (`get_repo_info`)
- Issue CRUD (`list_issues`, `get_issue`, `create_issue`, `update_issue`)
- 评论管理 (`create_comment`, `list_comments`)
- PR 管理 (`list_pull_requests`, `get_pull_request`, `create_pull_request`, `list_pr_comments`, `create_pr_comment`, `merge_pull_request`)
- **自动关联** — 创建 Issue/PR 时自动关联当前 busy session
- **分支重命名** — 创建 PR 时自动将 `ws/` 前缀 workspace 分支重命名为 PR head 分支

凭证从 PostgreSQL `git_hosts` 表按 host 自动匹配，支持 GitHub / Gitea / GitLab。

### 前端事件架构

```
GlobalEventDispatcher
  │  (SSE 连接到 /api/repos/:repoId/events)
  │
  ├── SessionWorker (per session)
  │     处理消息增量更新、状态变化
  │
  └── SessionSupervisor
        定期检查 Worker 健康、按需重建
```

- **SessionOrchestrator** — 管理 Worker 池，按需创建/销毁
- **SessionWorker** — 单会话的事件处理器，维护消息和 Todo 的实时更新
- **GlobalEventDispatcher** — 维护 SSE 长连接，按 sessionId 分发事件
- **SessionSupervisor** — 监控 Worker 健康，页面可见性变化时暂停/恢复
