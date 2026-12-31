# 指挥官（Commander）多 Agent 编排体系

> 从「人直接管理 N 个执行 Agent」演进为「人 → 指挥官 AI → N 个执行者 AI」，让人类把注意力聚焦在目标定义、方案确认与高风险审批上。

---

## 1. 核心定位：三层角色边界

角色划分不按任务“难/易”，而按**工程组织的职责与验证权**：

| 角色 | 组织类比 | 核心职责 | 明确红线（禁止越界） |
|---|---|---|---|
| **人类（Owner）** | 业主 / 产品负责人 | 定义目标、品味与优先级取舍、签署方案与高风险/不可逆动作 | 不盯中间执行过程，不替 Worker 排错或反复重试 |
| **指挥官 AI（Commander）** | Tech Lead / Engineering Manager | 跨仓只读勘探、契约式拆解、路由调度、监控熔断、基于证据验货、压缩决策简报 | **不亲自写业务代码**；**不吞入 Worker 全量过程日志** |
| **执行者 AI（Worker）** | 一线工程师 | 在独立 Repo + Git Worktree 内编码、跑测试、修 Bug、提 PR | 不背负跨仓全局上下文，不擅自无限嵌套派单 |

---

## 2. 指挥官的 6 项核心职责

1. **只读勘探与“契约式”拆解**
   通过 `list_repos` / `get_repo_overview` / `search_repo_code` / `list_cluster_nodes` 摸清全局现状，将目标拆解为**边界清晰、可独立验证**的子任务。每个委派任务都携带结构化契约：修改范围、禁止触碰边界、跨仓协议、以及 `acceptance_criteria`（可执行的验证标准）。
2. **路由与并发编排**
   结合在线节点能力（平台/硬件标签/运行时负载）、仓库位置、Custom Agent 专长和依赖顺序，编排并行/串行执行拓扑。
3. **过程监控与异常熔断（Circuit Breaker）**
   跟踪委派任务的运行状态与轮次计数（`followupCount / maxRounds`）。可自行补上下文纠偏的直接 `followup_delegated_task`；触及重试上限、前置假设被推翻或遇高危操作时**立即熔断并升级给人类**。
4. **基于“硬证据”的初审（Maker-Checker 分离）**
   不轻信执行者的口头总结。优先检查客观产物（测试/Build 退出码、`git diff` 范围、PR 链接），必要时派**独立上下文的 Reviewer Agent** 按验收标准复核，不通过直接打回执行者重修。
5. **跨任务整合与状态同步**
   协调多 Worktree 合入顺序、冲突消解，维护 Issue / PR / 子任务关联状态。
6. **面向人类的“决策简报”压缩**
   将多个执行者产生的大量过程输出压缩成 1 分钟可读完的审批卡片：**改了什么、关键取舍、客观证据、残余风险、需要拍板的 1–3 个具体选项**。

---

## 3. 人机边界：3 把尺子 + 4 个闸门 + L0–L3 风险分级

### 3.1 判断是否需要人工介入的 3 把尺子

1. **意图是否闭合**：答案在代码库/规范中 → 指挥官闭环；答案在人类脑中（产品品味、业务优先级、取舍）→ **人工**。
2. **验证是否机械可证伪**：能靠编译器、单测、类型检查、集成测试证明对错 → 指挥官闭环；依赖主观感受（UI/交互/架构美感）→ **人工**。
3. **后果是否可逆（爆炸半径）**：Worktree 编码、Draft PR、测试分支 → 指挥官；主干合并、生产发布、DB 迁移、对外发消息、不可逆删除 → **人工**。

### 3.2 四个人工闸门（Human-in-the-Loop Checkpoints）

人类只需要守住 **「头 + 尾 + 异常」** 4 个检查点，中间执行由指挥官自治闭环：

| 阶段 | 指挥官自治闭环 | 人工闸门（Human Gate） |
|---|---|---|
| **1. 开干前（头）** | 代码调研、方案起草、拆解子任务与验收标准 | **闸门 ① `plan`（方案签字）**：大改动、架构变更、跨仓契约、需求存在歧义时先确认方向（明确小 Bug 可跳过） |
| **2. 执行中（中）** | 建 Worktree、派单、监控重试、打回返工、跑测试与独立 Review | 不打扰人类 |
| **3. 异常时（例外）** | 定位失败原因、补上下文或换策略纠偏 | **闸门 ② `escalation`（熔断升级）**：达到 `maxRounds` 熔断上限、前提假设失效、或必须触碰敏感区（鉴权/计费/破坏性迁移） |
| **4. 交付时（尾）** | 整理带证据链的 PR 和决策简报、确认 CI + Review 全绿 | **闸门 ③ `merge`（合入与体验验收）**：核心主干 Merge、UI/交互体验验收<br>**闸门 ④ `external`（外部世界副作用）**：生产部署、线上数据变更、对外通知 |

### 3.3 风险分级（L0–L3）

- **L0（只读分析）**：调研、复现、代码审查、汇总分析 → 完全自治
- **L1（隔离区变更）**：独立 Worktree 写代码、跑测试、开 Draft PR → 完全自治
- **L2（低风险变更）**：文档、单测补充、规范内小修补且验证全绿 → 指挥官打包汇总，人工低成本批量审批
- **L3（高风险/高主观变更）**：核心架构、UI 交互、DB Schema、安全鉴权、外部发布 → 强制停在人工闸门等待批准

---

## 4. 与现有 `Agent` 体系的概念关系

**设计原则：不另造平行的 `Commander` 表，统一建模在现有 `custom_agents` 体系内。**

### 4.1 四个正交实体

| 实体 | 数据表 / 模块 | 语义 |
|---|---|---|
| **CustomAgent** | `custom_agents` + `prompt_fragments` + `agent_memories` | AI 员工画像、提示词组合、按引擎独立保存的参数预设（`runtime_configs`）与跨会话长期记忆 |
| **Role** | `custom_agents.role` (`worker` \| `commander`) | 角色定位与权限边界 |
| **Session** | `sessions` | 具体一次运行实例与上下文线程 |
| **Delegation** | `task_delegations` | 运行时的动态父子委派与契约追踪 |

> **多 Runtime 参数解耦（`runtime_configs`）**：同一个 Agent 共享一份灵魂（角色、System Prompt、片段、长期记忆），同时按引擎（OpenCode / Claude Code / Codex / Antigravity）独立保存各自的模型、Thinking 与权限模式。指挥官会话与委派后台子任务在 Codex / Claude Code / Antigravity 下默认启用受高危命令黑名单保护的 **`bypass`（免审）**模式，避免底层工具审批频繁打断编排流，同时可在 `/commander` 界面随时覆盖或切换。

复用 `custom_agents` 的直接收益：指挥官自动继承 Prompt 片段拼接、模型/Runtime 切换、`agent_memories` 自动提炼与合并、以及 Peer 双向资产同步，且 100% 向后兼容现有单 Agent 直聊模式。

### 4.2 `commander` 与 `worker` 的 4 个结构性差异

| 维度 | `role = "worker"`（默认执行者） | `role = "commander"`（指挥官） |
|---|---|---|
| **挂载作用域** | 绑定具体业务 `Repo` + 独立 `Worktree` | **每指挥官独立无仓控制室**（虚拟系统工作区 `__commander__` → `<DATA_DIR>/commander/<commanderId>/`，内置 `AGENTS.md`/`CLAUDE.md`/`scratch/`/`reports/` 与 `.git` 边界，不碰业务代码也不碰服务端数据） |
| **工具权限面** | 本地代码读写 + Shell/测试 + Git/PR；常规委派 | 跨仓只读探测 + 集群/Agent 查询 + 契约式 `dispatch_task` + `request_human_approval` / `list_pending_approvals` 审批工具 |
| **事件与 Inbox 归口** | 人类直聊时直接写入人类 `inbox_states` | 指挥官派出的子任务默认静默（`inboxNotifyPolicy = "never"`），结果经 `autoWakeParent` 先回流指挥官验收消化；仅当指挥官调用 `request_human_approval` 撞到人工闸门时，才推高信噪比审批卡到人类 Inbox |
| **会话形态** | 任务级短会话（绑定 Issue / Worktree） | 长期协同线程（异步唤醒，通过 `agent_memories` 持续沉淀人类偏好与打回规则） |

---

## 5. 三层解耦与分阶段演进路线

为了在未来拆分为多个领域指挥官时不陷入“交互割裂、资源抢占、记忆孤岛”，从 Phase 1 开始坚持**三层解耦**：

1. **统一入口层**：人类永远面对一个统一前门（指挥官对话 + 统一审批收件箱），心智复杂度维持 O(1)。
2. **指挥官大脑层**：轻状态角色视图，按需拉取上下文，只负责编排与验收。
3. **确定性控制面（Fourth Spark Server）**：统一负责设备/Peer 调度、工作区隔离、熔断计数、审批状态持久化、以及后续三层记忆作用域（`User / Domain / Repo`）。

### 分阶段演进

- **Phase 1（当前 MVP：1 个全局指挥官闭环）**
  - `custom_agents.role`（`worker` / `commander`）+ 内置系统 Agent `总指挥官`（`system-commander`）
  - 全局虚拟控制室（`repos.kind = "commander"`，`id = "__commander__"`，基于 `getDataDir()` 按指挥官隔离到 `<DATA_DIR>/commander/<commanderId>/`，默认 `~/.fourth-spark/commander/system-commander/`，从常规仓库列表与 Git 同步中自动隔离）
  - 委派契约与熔断增强（`task_delegations` 新增 `riskLevel`、`acceptanceCriteria`、`maxRounds`、`followupCount`、`artifacts`；超过 `maxRounds` 触发熔断阻止无限追问）
  - 人工审批闸门闭环（`commander_approvals` 表 + MCP 工具 `request_human_approval` / `list_pending_approvals` + REST API `/api/commander/*` + 审批决定自动回推唤醒指挥官）
  - 前端指挥官工作台（`/commander` 页面：直接对话 + 实时审批卡片 + 委派任务追踪 + `/agents` 角色配置）
- **Phase 2（多领域指挥官）**
  - 当多条业务线并行导致上下文串台时，按高内聚业务域（如 CloudSystem / 数据仿真 / 个人项目）配置多个 `role = "commander"` Agent 并绑定领域作用域，人类侧依然保持统一审批收件箱。
- **Phase 3（跨领域常态化协作）**
  - 强制单一主责制（Single DRI）+ 结构化协办任务单，杜绝平级指挥官无边界群聊扯皮。
