<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/brand/vianes-brand/marketing/github/readme-dark.svg">
  <img width="100%" src="docs/brand/vianes-brand/marketing/github/readme-light.svg" alt="Vianes — Where paths converge.">
</picture>

# Vianes

> **Where paths converge.**

自托管的多运行时 AI Agent 工程工作台 — 在一个浏览器界面中，跨仓库、跨运行时、跨设备调度你的 AI 编码团队。

## 它解决什么问题

当你同时维护多个代码仓库、混用多款 AI Coding CLI（OpenCode、Claude Code、Antigravity、Codex），甚至在多台开发机上并行推进任务时，传统终端很容易变成“满屏标签页 + 上下文割裂 + 反复盯盘”的体力活。

Vianes 把所有仓库、会话、Issue、PR 与多台设备收拢到同一个工作台：
- **先分诊，再决策**：统一收件箱汇集所有需要你拍板或出错的任务，决策视图直接展示结论与变更，像做 Code Review 一样对段落和表格批注反馈。
- **跨仓库、跨设备协作**：按仓库或自定义 Agent 混用 4 大运行时，每个任务可用 Git Worktree 做到分支级隔离；支持定时调度、跨仓库/跨机器任务委派与多设备双向资产同步。
- **少操心运维琐事**：自动处理高危命令拦截、截断续写、空响应重试与会话中断恢复，集中查看多供应商账号与额度，全量数据持久化在 PostgreSQL 中。

## 快速开始

### 方式一：桌面应用（macOS / Linux / Windows，推荐）

前往 [GitHub Releases](https://github.com/kinminghao/fourth-spark/releases) 下载对应平台安装包（**零 Node.js / npm、零 Docker**，内置嵌入式 PostgreSQL 16）：
- **macOS**：`Fourth-Spark-<version>-darwin-arm64.dmg`（Apple Silicon）或 `darwin-x64.dmg`（Intel）
- **Linux**：`Fourth-Spark-<version>-linux-x64.deb` / `.AppImage`（支持 `x64` / `arm64`）
- **Windows**：`Fourth-Spark-<version>-win-x64-setup.exe`（原生 Electron 桌面壳 + WSL2 自动桥接，内置 Linux x64 引擎；若暂未安装 WSL2，启动向导支持一键安装 WSL2 或直接切换至**远程服务器模式**）

打开应用即自动拉起本地/WSL2 引擎与嵌入式 PostgreSQL 16（首次约 1–3 分钟，后续秒启）；也支持从托盘菜单一键**切换 WSL 发行版**、**切换到远程服务器**或**安装 CLI 到 PATH**。

> **首次打开未签名提示**：当前阶段桌面安装包尚未签名公证——macOS 若 Gatekeeper 提示“无法验证开发者”，可执行 `xattr -dr com.apple.quarantine "/Applications/Vianes.app"` 或在「系统设置 → 隐私与安全性」中点击「仍要打开」；Windows 若出现 Windows Defender SmartScreen 拦截提示，点击「更多信息 → 仍要运行」即可（详见 [部署运维](docs/deployment.md)）。

### 方式二：命令行一键安装（macOS / Linux / Windows WSL）

**零 Node.js / npm、零 Docker** 一键安装：

```bash
curl -fsSL https://raw.githubusercontent.com/kinminghao/fourth-spark/main/scripts/install.sh | bash

fourth-spark start
```

访问 **http://localhost:3000**，注册你的第一个仓库即可开始（首次进入会启动交互式新手引导）。

- **全自包含单二进制**：前端页面与数据库迁移均已内嵌至单个 `fourth-spark` 二进制；首次启动自动下载校验并托管 **嵌入式 PostgreSQL 16**（数据目录 `~/.fourth-spark/pg/data/16`），无需安装 Docker。
- **Linux / Windows WSL 命令行体验**：在 WSL 中执行 `fourth-spark start` 后，Windows 浏览器直接访问 `http://localhost:3000` 即可使用。
- **老版本 Docker 数据迁移**：如果此前通过 Docker 运行过 Vianes（原 Fourth Spark），执行 `fourth-spark db migrate-from-docker` 即可无损迁移旧数据到嵌入式 PostgreSQL 16。
- **可选外置数据库 / npm 安装**：如需连接外部 PostgreSQL，设置 `DATABASE_URL` 即可自动切换外置模式；也可以通过 `npm install -g fourth-spark` 安装（详见 [部署运维](docs/deployment.md)）。

> 唯一强依赖：`git`；以及按需安装至少一个 Agent CLI：[OpenCode](https://opencode.ai/)、[Claude Code](https://docs.anthropic.com/en/docs/claude-code)、Antigravity (`agy`) 或 [Codex](https://github.com/openai/codex) (`codex`)（未安装时服务仍可正常启动，可在「系统设置 → 执行引擎」中查看引导）。

## 核心能力

### 1. 跨仓库统一工作台

- **工作台与收件箱（`/inbox`）** — 跨仓库汇总所有需要关注的会话、Issue 与 PR；支持收件箱分诊（收件箱 / 稍后处理 / 归档）、来源筛选与未读状态；侧边栏内置智能视图（运行中 / 待关注 / Issues / PRs / 最近）及可拖拽排序的项目列表。
- **跨仓库运行面板（`/run`）** — 顶部提供可排序的横向仓库标签栏，无需来回切页面即可在多个仓库的实时对话间切换；[Session 管理](docs/features/session-management.md)支持会话与 Issue / PR 双向关联、置顶、子会话与关联历史回溯。
- **跨仓库研发中心（`/dev`）** — 统一管理 GitHub / Gitea / GitLab 的 Issue、PR、Milestone 与标签；支持 Issue Epic 子任务树、PR-Issue 关联、评论管理以及内置“评论助手”AI 润色（详见 [Git 平台集成](docs/features/git-integration.md)）。
- **事件驱动看板（`/board`）** — 跨仓库自动流转的研发看板（`Backlog / In Progress / In Review / Done`），实时聚合关联会话的运行状态、待输入/异常提醒与 PR 进度。
- **全局命令面板（`Cmd/Ctrl + K`）** — 基于 PostgreSQL `pg_trgm` 的跨仓库全文检索，一键搜索会话、消息正文、Issue、PR、定时任务、Agent 记忆、Prompt 片段与仓库文件，并支持常用快捷操作。

### 2. 多运行时与任务隔离

- **四大运行时共存与按需启动** — 统一接入 **OpenCode**、**Claude Code**、**Antigravity (ACP)** 与 **Codex (`codex app-server`)**；同一仓库可多运行时共存，支持按自定义 Agent 自动路由运行时、按需懒启动，以及单会话 FIFO 队列排队发送。
- **[Workspace 隔离](docs/features/workspace-isolation.md)** — 按仓库开启 Git Worktree，为每个任务自动创建独立分支与工作目录，自动软链指令文件；支持状态追踪（`active / idle / merged / stale`）、磁盘用量监控与已合并分支批量清理。
- **[多仓库与指令管理](docs/features/repo-management.md)** — 统一管理多个本地 Git 仓库的启停、拉取、分支切换与在线文件浏览；内置全局及仓库级指令文件编辑器（`AGENTS.md` / `CLAUDE.md`）。

### 3. 对话、审阅与表达体验

- **[Agent 实时对话](docs/features/agent-conversation.md)** — 基于 WebSocket 多路复用的低延迟流式渲染，支持工具调用可视化、Thinking 折叠展开、交互式 Question 面板应答、Todo 进度追踪、Token/Cost 实时统计、图片粘贴/附件上传与草稿自动保存。
- **决策视图与精细审阅批注** — 按 `V` 一键在 **决策视图（Decision View）** 与 **完整记录（Full Transcript）** 间切换；决策视图提炼核心结果与可折叠执行轨迹，支持直接对 **段落** 或 **表格单元格** 添加审阅批注，汇总后一键发回 Agent 修改。
- **富媒体与独立预览** — 原生支持 Markdown 与 Mermaid 图表渲染，报告中的本地文件与图片链接可直接点击查看，并支持在独立标签页（`/preview`）全屏阅读 Markdown 文档。
- **语音朗读** — Assistant 回复支持浏览器原生 TTS 朗读，支持音色、1.0–3.0x 倍速与跨会话全局朗读浮窗。
- **顺手的桌面交互** — 支持 `Option/Alt + ↑/↓` 回溯输入历史、自定义快捷输入模板、Mac Dock 风格侧边栏、浅色 / 深色 / 跟随系统主题切换，并提供 Capacitor 封装的 iOS 移动端体验。

### 4. AI 协作者与自动化调度

- **[全局协作者与跨会话记忆](docs/features/custom-agents.md)** — 创建全局可复用的自定义 Agent，独立指定运行时、模型、模式与 System Prompt，支持拖拽拼接 Prompt 片段与 JSON 导入导出；内置 **Agent 记忆系统**，自动从会话中提取、更新、强化并归并（Consolidation）跨会话记忆。
- **定时任务引擎（`/schedules`）** — 支持 Cron 周期任务与一次性定时任务，既可在页面配置，也可让 AI 在对话中直接创建与触发；支持防重叠策略（`skip / allow`）、连续失败自动熔断、Inbox 通知策略（总是 / 仅失败 / 静默）及完整执行历史。
- **内置 MCP 工具中枢** — 自动向 Agent 注入 **32 个内置 MCP 工具**（动态附带当前仓库目录与集群拓扑），涵盖跨仓库只读代码检索、Issue/PR 全流程管理、定时任务编排与集群子任务委派。

### 5. 多设备联邦与集群委派

- **多设备 Peer 联邦** — 将家里、公司或云主机上的多个 Vianes 实例通过握手鉴权互联；支持心跳与延迟监控、跨机实时事件桥接、**远程仓库透明代理与远程执行**，以及基于 Tombstone 的 **双向资产同步**（同步自定义 Agent、Prompt 片段、Agent 记忆、指令文件、通用设置与 Git 源站，自动隔离本机账号凭证）。
- **跨仓库与跨设备集群委派（`/delegations`）** — 支持由用户或主 Agent 向其他仓库或远程 Peer 节点派发子任务，完整覆盖派发、阻塞等待、多轮追问、取消、嵌套深度保护与子任务完成后自动唤醒父会话；在运行面板顶部弹窗、对话内联卡片与专属委派页均可实时追踪。

### 6. 账号额度、安全边界与自托管运维

- **多供应商账号与额度管理** — 在设置页面及侧边栏左下角「套餐额度」浮窗中查看各本机 CLI 额度与订阅账号：
  - **Claude Code / Antigravity / Codex 额度面板**（只读采集本机 `claude`、`agy`、`codex` CLI 当前已登录单账号的窗口配额余量，不修改或刷新 CLI 凭证）
  - **[OpenCode Go 账号](docs/features/opencode-go-accounts.md)**（API Key 接入、切换/删除与 5 小时 / 周 / 月用量窗口）
- **安全边界控制** — 支持 Antigravity Bypass 自动审批模式，并为 Antigravity / Codex 提供可配置的 **高危命令黑名单**（支持字符串与正则规则，防止误执行危险命令）。
- **[智能运维](docs/features/smart-ops.md)** — 会话中断自动恢复、输出截断自动续写（带停滞检测）、空响应自动重试、每小时自动同步 Git 平台数据，以及桌面通知提醒。
- **费用分析与基础设施** — Analytics 仪表盘按时间、仓库、Agent 维度统计 Token 与费用趋势；内置 `/api/doc` Scalar 交互式 OpenAPI 文档；全量业务数据存入 PostgreSQL（**26 张表**，详见 [数据持久化](docs/features/data-persistence.md)）。

## 系统架构

```
Browser (React + Vite)  ·  iOS App (Capacitor)
    │  HTTP / WebSocket 多路复用 (/api/ws)
    ▼
Server (Bun + Hono :3000)
    │
    ├── RuntimeManager ────── 4 大可插拔运行时：OpenCode · Claude Code · Antigravity (ACP) · Codex
    ├── PeerFederation ────── 多设备互联、远程透明代理、WS 事件桥接、双向资产同步
    ├── DelegationEngine ──── 跨仓库 / 跨节点子任务委派、追问、监控与自动唤醒
    ├── ScheduledTasks ────── Cron / 一次性定时调度、防重叠、失败熔断与执行历史
    ├── SessionMonitor ────── 状态监控 / 截断续写 / 空响应重试 / 停滞检测
    ├── WorkspaceManager ──── Git Worktree 分支级隔离与生命周期管理
    ├── MCP Server ────────── 32 个内置工具（跨仓库检索 · Issue · PR · 定时任务 · 集群委派）
    ├── AccountUsage ──────── 本地 CLI 额度只读采集（Claude Code · Antigravity · Codex）与 OpenCode Go 账号管理
    ├── SyncScheduler ─────── 每小时自动同步 GitHub / Gitea / GitLab 数据
    └── PostgreSQL ────────── 26 张表全量持久化 + pg_trgm 跨仓库全文索引
```

## CLI

```
fourth-spark [serve]            前台启动（含嵌入式 PG 16，Ctrl-C 优雅停机）
  --port PORT                   指定监听端口（支持 0 自动分配空闲端口）
  --host HOST                   指定绑定地址（如 127.0.0.1）
  --data-dir DIR                指定数据目录（默认 ~/.fourth-spark）
  --no-update-check             跳过更新检查
  --managed-by-desktop          桌面壳受管模式（NDJSON 握手协议 + stdin 生命周期管理）
fourth-spark start [options]    后台启动（托管嵌入式 PG 16，支持 --port/--host/--data-dir）
fourth-spark stop               优雅停止后台服务与嵌入式 PG 16
fourth-spark status             查看服务、API 真实端口、数据库与日志状态
fourth-spark upgrade [--canary] [--force]  SHA-256 校验并升级到最新版本
fourth-spark db migrate-from-docker        从旧 Docker 容器无损迁移数据到嵌入式 PG 16
```

## 技术栈

| 层 | 技术 |
|----|------|
| Server | Bun, Hono, Drizzle ORM, PostgreSQL (`pg_trgm`), Zod, Pino, MCP SDK, Scalar OpenAPI |
| Web | React 19, Vite, Tailwind CSS 4, Zustand, React Router, Recharts, Mermaid, dnd-kit |
| Mobile | Capacitor (iOS) |
| Infra | Docker Compose, GitHub Actions, npm 跨平台二进制分发 |

## 从源码开发

```bash
git clone https://github.com/kinminghao/fourth-spark.git && cd fourth-spark
make setup    # 安装依赖 + 启动 DB + 同步 schema
make dev      # 启动 Server (:3000) + Web (:5173)
```

开发模式访问 http://localhost:5173。详见 [开发指南](docs/development.md)。

## 文档

| 文档 | 内容 |
|------|------|
| [架构详解](docs/architecture.md) | 系统架构、项目结构、数据流、核心模块职责 |
| [开发指南](docs/development.md) | 环境搭建、Makefile 命令、Schema 变更、调试 |
| [数据库设计](docs/database.md) | 完整 Schema、表关系、设计说明 |
| [部署运维](docs/deployment.md) | 环境准备、npm 安装、CLI、环境变量、CI/CD |
| [OpenCode V1 → V2 差异评估](docs/opencode-v2-gap.md) | 版本现状、硬阻塞、端点/事件/凭证差异、代码影响面与迁移路径 |

### 功能详解

| 文档 | 内容 |
|------|------|
| [Agent 对话](docs/features/agent-conversation.md) | 流式渲染、工具可视化、Thinking/Question、Todo 追踪、Token 统计 |
| [Workspace 隔离](docs/features/workspace-isolation.md) | Git Worktree 创建/状态/清理、PR 分支重命名、按仓库开关 |
| [多仓库管理](docs/features/repo-management.md) | 注册/启停、进程管理、孤儿回收、分支切换、代码拉取 |
| [Git 平台集成](docs/features/git-integration.md) | MCP 工具、Issue/PR/Milestone 同步、子任务 Epic、评论润色 |
| [自定义 Agent](docs/features/custom-agents.md) | Prompt 片段、Agent 组合与排序、导入导出、系统 Agent |
| [指挥官编排](docs/features/commander.md) | 角色边界、人工审批闸门（L0–L3）、全局控制室、委派契约与熔断 |
| [Session 管理](docs/features/session-management.md) | 生命周期、Issue/PR 关联、Workspace 绑定、数据同步 |
| [智能运维](docs/features/smart-ops.md) | 截断续写、空响应重试、账号轮换、通知系统、参数配置 |
| [OpenCode Go 账号](docs/features/opencode-go-accounts.md) | API Key 接入、切号/删除、用量窗口、运行时感知 |
| [数据持久化](docs/features/data-persistence.md) | PostgreSQL Schema、同步机制、迁移流程、索引策略 |
