# Antigravity ACP Spike

> 状态：**P0_PARTIALLY_VERIFIED（2026-11-29 鉴权后实测；未验证项仍为 BLOCKED）**
> 日期：2026-11-28（基线）；P0 实测：2026-11-29
> 范围：只验证 `agy` / Antigravity CLI 的 ACP 协议能力，不实现 Provider，不修改生产代码、数据库、用户配置或凭证。
> 结论：ACP 启动、stdio framing、`initialize` 已验证；`session/new` 及其后能力尚未执行。交互式自研 ACP Client 按维护者指引进入首期范围（**SUPPORTED_BY_MAINTAINER_GUIDANCE**，非正式合同、非零封号保证）；第三方自动化后端 **NO-GO**；自定义 MCP/额外 System Prompt/多 Session 并发 **DEFERRED**；鉴权验证 **PLANNED_AWAITING_USER_APPROVAL**；生产实施 **AWAITING_CONFIRMATION**。
> 证据标记：`OFFICIAL` 官方文档；`REAL` 本次 1.5.19 实测；`CODE` 仓库代码；`INFER` 推断；`BLOCKED` 未验证/政策未决。
> P0 鉴权后结果：[ANTIGRAVITY_ACP_P0.md](ANTIGRAVITY_ACP_P0.md)。本文保留 2026-11-28 未鉴权基线；冲突时以 P0 文档为准。

> **什么是 spike**：限时、可丢弃的技术探针，用来验证“文档没写清但设计必须知道”的协议行为；它不是产品功能，也不是生产实现。本轮没有登录、没有调用模型；鉴权验证等用户明确确认后再做最小规模测试。

## 0. 合规状态：交互式 ACP Client（SUPPORTED_BY_MAINTAINER_GUIDANCE）

本轮不再把消费者账号整体判为 NO-GO，而是区分接入场景。资料必须按类型区分：

| 来源 | 类型 | 原文要点 | 权重 |
|---|---|---|---|
| <https://antigravity.google/terms> | 正式条款 | Additional Terms §6：使用第三方软件、工具或服务访问 Service 属于违约，可能导致 Antigravity/Gemini CLI 账号暂停或终止 | 正式条款 |
| <https://antigravity.google/docs/faq> | 官方 FAQ | “Using third-party software, tools, or services to access Antigravity is a violation of our Terms of Service”；headless (`agy -p`) 面向直接脚本/CI；把 `agy` 包进第三方 coding agent/应用、自动化账号轮换在消费者计划下不受支持 | 官方文档 |
| <https://antigravity.google/docs/cli/acp> | 官方技术文档 | `agy acp` 启动 ACP stdio server；编辑器启动子进程，agent/tools/sign-in/settings 来自 Antigravity CLI | 官方文档 |
| <https://antigravity.google/docs/ide/extensions/acp> | 官方技术文档 | “Any ACP client can launch Antigravity CLI. Configure it to run this command with the project directory as the working directory: `agy acp`” | 官方文档 |
| <https://github.com/google-antigravity/antigravity-cli/issues/1493> | 官方仓库 collaborator 回复（`manirajc`，`author_association=COLLABORATOR`） | 交互式、非编辑器 ACP UI，只要人类直接驱动，可以启动未修改的 `agy acp`；per-turn 不要求逐次点批准；第三方 coding agent / autonomous harness / background orchestrator 不允许；个人单账号也没有 carve-out；直接确定性脚本/Git hooks/CI 单账号可用；API key/Cloud 是 harness 的合规路径 | 维护者说明，非正式条款 |
| <https://discuss.ai.google.dev/t/tos-clarification-is-opencode-antigravity-acp-official-agy-acp-in-opencode-permitted-under-the-antigravity-terms-of-service/202970> | 社区用户回复（`Rebbanpalli_Naveen`，非 staff/admin/moderator） | 只允许人类直接发原始 prompt 的 thin client；外层 harness 注入 system instructions、tool definitions、replayed context 或 automated loops 不允许；随后被其他用户质疑这些边界不在官方 Terms/FAQ/ACP 页面中 | 社区解释，非官方 |

### 最终决策

- 交互式自研 ACP Client：**SUPPORTED_BY_MAINTAINER_GUIDANCE**。依据是官方 ACP 文档的“Any ACP client” + 官方仓库 collaborator 对 human-driven interactive UI 的支持性回复。
- 消费者订阅下的外部自主 Agent 编排：**NO-GO**。
- 自定义 MCP、额外 System Prompt 注入、多 Session 并发：**DEFERRED**，等待进一步确认。
- 不将维护者回复描述为正式合同授权，也不承诺零封号风险；正式 ToS/FAQ 仍有效。
- 鉴权验证：**PLANNED_AWAITING_USER_APPROVAL**；生产实施：**AWAITING_CONFIRMATION**。

### 场景矩阵

| 场景 | 描述 | 结论 | 依据 |
|---|---|---|---|
| A. 官方 `agy acp` 作为用户主动操作的 ACP Client | 人类逐轮驱动，ACP UI 收发；未修改官方二进制 | **SUPPORTED_BY_MAINTAINER_GUIDANCE** | ACP 文档允许 any ACP client；maintainer 支持 human-driven custom UI；非正式条款/非零封号保证 |
| B1. ACP Permission 交互 | 客户端处理 `session/request_permission`，用户 allow/deny | **SUPPORTED_BY_MAINTAINER_GUIDANCE** | 标准 ACP Client 能力；维护者允许 human-driven 会话 |
| B2. 自定义 MCP / 额外 System Prompt / Workspace Prompt 注入 | 客户端向 ACP 注入 MCP server、system prompt、框架上下文 | **DEFERRED** | 维护者对 framework 注入 system prompt/context 的追问未回复；首期不启用 |
| C. `agy acp` 作为第三方 Agent Harness 的自动化后端 | 后台队列/autonomous loop/其他 agent 生成 prompt | **NO-GO（消费者计划）** | FAQ + maintainer 明确禁止；除非获得适用条款的明确授权 |
| D. `agy -p` 第三方 Agent 自动化调用 | 第三方 coding agent/自动化循环调用 headless | **PARTIAL / NO-GO** | 官方 FAQ：headless 面向直接脚本/CI；maintainer：确定性脚本/Git hooks/CI 单账号可用；第三方 agent/后台队列不允许 |
| E. 读取/转发/管理 OAuth Token | 提取、复制、代理、轮换 Antigravity OAuth | **NO-GO** | ToS/FAQ；maintainer 明确无 carve-out |

## 1. 测试环境

| 项 | 值 |
|---|---|
| 主机 | WSL2，Linux x86_64 |
| 预装 `agy` | 无（`command -v agy` 为空） |
| 预装 Antigravity IDE | Windows 侧 `antigravity` 1.107.0（不是 CLI，不能作为 ACP 证据） |
| 测试安装 | 官方 GitHub Release `1.5.19` 的 `agy_cli_linux_x64.tar.gz`，下载到 `/tmp/opencode/antigravity-spike` |
| 压缩包大小 | 103,658,205 bytes |
| 解压后二进制 | `antigravity`，281,375,456 bytes；`antigravity --version` = `1.5.19` |
| 隔离方式 | 独立 `HOME`、`XDG_CONFIG_HOME`、`XDG_DATA_HOME`、`XDG_CACHE_HOME`；`--app-data-dir antigravity-cli-spike`；`--gemini-dir .gemini-spike`；`--disable-telemetry` |
| 用户凭证 | **未读取、未复制、未导出、未使用**；隔离环境没有登录态 |
| 测试仓库 | `/tmp/opencode/antigravity-spike/testrepo*`，空目录（未执行任何 Prompt） |
| 生产工作区 | 未访问、未修改 |

### 官方来源

- ACP 文档：<https://antigravity.google/docs/cli/acp/>（2026-11-28 访问）
- Headless 文档：<https://antigravity.google/docs/cli/headless/>（2026-11-28 访问）
- CLI 参考：<https://antigravity.google/docs/cli/reference/>（2026-11-28 访问）
- MCP 文档：<https://antigravity.google/docs/mcp/>（2026-11-28 访问）
- 官方仓库：<https://github.com/google-antigravity/antigravity-cli>
- 本次使用的 Release：`1.5.19`，发布 `2026-11-28T08:03:00Z`

> 说明：官方文档写的是 `agy acp`；本次下载的二进制名为 `antigravity`，但 `antigravity acp` 行为与 `agy acp` 相同。安装脚本会把二进制落为 `agy`。社区另有 `agy_acp_server` 独立二进制的说法，本报告不把它当作官方 CLI 的证据。

### 1.1 本次实际使用的启动参数

```text
antigravity acp \
  --app-data-dir antigravity-cli-spike \
  --gemini-dir .gemini-spike \
  --disable-telemetry \
  --log-file /tmp/opencode/antigravity-spike/acp.log
```

### 1.2 `acp --help` 中与设计相关的参数

| 参数 | 说明 |
|---|---|
| `--stdio` | 使用 stdio JSON-RPC（默认） |
| `--process-per-session` | 每个 Session 使用隔离 worker 进程 |
| `--worker` | 为 ACP front 进程服务单个 Session（内部） |
| `--app-data-dir` | 应用数据目录（相对路径；绝对路径会报错） |
| `--gemini-dir` | Gemini 文件目录 |
| `--disable-telemetry` | 关闭遥测 |
| `--log-file` | ACP 日志文件 |
| `--login` | ACP 终端登录（本次未使用） |
| `--dangerously-skip-permissions` | 自动批准所有工具（本次未使用） |
| `--sandbox` | 启用终端 sandbox 限制（本次未使用） |
| `--agent` | 指定 ACP Session 的 Agent（本次未使用） |
| `--add-dir` | 添加工作区目录（本次未使用） |

> `--process-per-session` 的存在只能证明 CLI 提供该模式，**不能证明其隔离/并发行为**；需要鉴权后复测。

## 2. 真实协议记录（已脱敏）

### 2.1 启动与 framing

命令：

```text
antigravity acp --app-data-dir antigravity-cli-spike --gemini-dir .gemini-spike --disable-telemetry
```

- 传输：stdin/stdout 上的 newline-delimited JSON-RPC 2.0。
- stdout 只出现 JSON-RPC 对象；日志进入 `--log-file`。
- `--stdio` 是默认值；`--stdio` 在 help 中可见。

### 2.2 `initialize` — VERIFIED

请求（脱敏）：

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "initialize",
  "params": {
    "protocolVersion": 1,
    "clientCapabilities": {
      "fs": { "readTextFile": false, "writeTextFile": false },
      "terminal": false
    },
    "clientInfo": { "name": "fourth-spark-spike", "version": "0.0.1" }
  }
}
```

响应（真实返回，去掉无关字段）：

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "result": {
    "protocolVersion": 1,
    "agentCapabilities": {
      "loadSession": true,
      "promptCapabilities": {
        "image": true,
        "audio": false,
        "embeddedContext": true
      },
      "sessionCapabilities": {
        "resume": {},
        "close": {},
        "load": {},
        "list": {},
        "additionalDirectories": {}
      },
      "auth": { "logout": {} },
      "_meta": {
        "antigravity": {
          "tier": true,
          "systemPrompt": { "append": true }
        }
      }
    },
    "agentInfo": {
      "name": "Antigravity ACP Server",
      "version": "1.5.19"
    },
    "authMethods": [
      { "id": "oauth-personal", "name": "Log in with Google" },
      { "id": "oauth-business", "name": "Log in with Gemini Enterprise" },
      { "id": "gemini-api-key", "name": "Gemini API key" },
      { "id": "agent-platform", "name": "Gemini Enterprise Agent Platform" }
    ]
  }
}
```

已确认：

- ACP 协议版本：`1`。
- `loadSession` / `session/load` / `session/resume` / `session/close` / `session/list` / `additionalDirectories` 在 capabilities 中声明。
- **没有声明 `session/cancel`**。
- Prompt 能力：image 支持，audio 不支持，embeddedContext 支持。
- `initialize` 不需要鉴权即可完成。

### 2.3 `session/new` — PARTIAL / BLOCKED

> P0 鉴权后：已 **VERIFIED**，返回 `sessionId`、`models`、`modes`、`configOptions`；详见 `ACP_P0.md` 2.2。

请求：

```json
{
  "jsonrpc": "2.0",
  "id": 2,
  "method": "session/new",
  "params": { "cwd": "/tmp/opencode/antigravity-spike/testrepo", "mcpServers": [] }
}
```

真实响应：

```json
{
  "jsonrpc": "2.0",
  "id": 2,
  "error": {
    "code": -32000,
    "message": "Authentication required"
  }
}
```

日志（脱敏）：

```text
Silent sign-in failed; session requests fail with auth_required until the client signs in.
```

结论：

- 方法存在；请求/响应 framing 正确。
- 隔离环境没有登录态，`session/new` 被拒绝，**不能验证** model catalog、mode、MCP、prompt、update、permission 等后续能力。
- 未执行 `authenticate`，因为本次约束禁止读取/管理凭证，也不应触发用户登录。

### 2.4 方法探测（未鉴权）

> P0 后：`session/prompt`、`session/update`、permission、`session/load`、`session/set_config_option` 均已实测；`session/cancel` 是 notification。详见 `ACP_P0.md` 2.4–2.10。

对每个方法发送一个最小请求，记录真实返回：

| 方法 | 未鉴权返回 | 结论 |
|---|---|---|
| `session/list` | `-32000 Authentication required` | 方法存在；鉴权后未验证 |
| `session/load` | `-32000 Authentication required` | 方法存在；鉴权后未验证 |
| `session/resume` | `-32000 Authentication required` | capabilities 声明；鉴权后未验证 |
| `session/close` | `{"result":{}}` | 方法存在，随机 sessionId 也返回成功；幂等行为未验证 |
| `session/cancel` | **无响应，15s 超时** | 未在 capabilities 声明；设计按不可用处理；**UNVERIFIED** |
| `session/set_config_option` | `-32000 Authentication required` | 方法存在；鉴权后未验证 |
| `session/prompt` | `-32000 Authentication required` | 方法存在；鉴权后未验证 |

> `session/cancel` 没有返回 JSON-RPC error，也没有 result。不能据此断言“已支持”，只能标记为未实现/未验证。它是进程模型设计的关键证据。

## 3. Capability 验证矩阵

> 下表是 2026-11-28 未鉴权基线；P0 更新见 `ACP_P0.md` 第 1 节。

| 能力 | 官方定义 | 当前版本（1.5.19）表现 | 真实协议样例 | 验证结论 | 对设计的影响 |
|---|---|---|---|---|---|
| ACP 启动 | `agy acp` stdio server | 启动成功 | JSON-RPC 行 | **VERIFIED** | 可以用 stdio |
| stdio framing | JSON-RPC over stdin/stdout | 正常 | 请求/响应行 | **VERIFIED** | 不需要 PTY |
| `initialize` | 协议握手 | 返回 protocolVersion 1 + capabilities | 见 2.2 | **VERIFIED** | 可以按 capabilities 做能力判断 |
| `authenticate` | 鉴权 | 未调用 | — | **BLOCKED** | 鉴权保留在 agy；不实现客户端登录 |
| `session/new` | 创建会话 | 鉴权错误 | 见 2.3 | **BLOCKED** | 政策禁止用第三方访问消费者登录态；未鉴权探测只证明方法存在 |
| `session/prompt` | 发送 Prompt | 鉴权错误 | `-32000` | **BLOCKED** | 维护者指引支持交互式；未执行（待用户授权登录） |
| `session/update` | 流式事件 | 未创建会话 | — | **BLOCKED** | 事件映射不能宣称已验证 |
| `session/load` | 加载会话 | 鉴权错误 | `-32000` | **BLOCKED** | 维护者指引支持交互式；未执行（待用户授权登录） |
| `session/resume` | 恢复会话 | capabilities 声明 + 鉴权错误 | `-32000` | **BLOCKED** | 维护者指引支持交互式；未执行（待用户授权登录） |
| `session/list` | 列出会话 | 鉴权错误 | `-32000` | **BLOCKED** | 维护者指引支持交互式；未执行（待用户授权登录） |
| `session/close` | 关闭会话 | 返回 `{}` | `{"result":{}}` | **VERIFIED（空操作）** | 可用于清理，但真实会话行为未验证 |
| `session/cancel` | 取消执行 | 无响应，未声明 | 15s timeout | **UNVERIFIED** | 不能依赖它做单会话取消 |
| `session/request_permission` | 权限请求 | 未创建会话 | — | **BLOCKED** | Question/Permission 映射不能宣称已验证 |
| `session/set_config_option` | 切换 model/mode | 鉴权错误 | `-32000` | **BLOCKED** | 维护者指引支持交互式；未执行（待用户授权登录） |
| Model Catalog | `session/new` 返回模型 | 未创建会话 | — | **BLOCKED** | 不能硬编码模型 |
| Mode Catalog | `session/new` 返回模式 | 未创建会话 | — | **BLOCKED** | 不能用 OpenCode 的 agent 概念替代 |
| MCP Server 注入 | `session/new` 的 `mcpServers` | 未创建会话 | — | **BLOCKED** | Session 级 MCP 不能宣称已验证 |
| Token Usage | Prompt/结果事件 | 未执行 Prompt | — | **BLOCKED** | 不能填 0 冒充已知 |
| Stop Reason | Prompt 结果 | 未执行 Prompt | — | **BLOCKED** | 不能把 cancel/error 当完成 |

## 4. 并发与隔离测试

**结论：BLOCKED。** 没有鉴权，无法创建 Session，因此无法验证：

- 同一 ACP 进程多 Session；
- 多 Session 并发 Prompt；
- 不同 Session 不同 `cwd`；
- 工具真实 `cwd`；
- Session 间 Mode/Model/MCP/Rules 共享；
- 取消 Session A 是否影响 B；
- Session A 异常是否影响 B；
- 进程崩溃影响范围；
- 重启后 `session/load`；
- 关闭后的子进程/MCP 清理。

可以确认的间接证据：

- `agy acp --help` 存在 `--process-per-session` 和 `--worker` 标志；只能证明 CLI 提供该模式，实际隔离/并发行为待鉴权验证。
- `initialize` 没有声明 `session/cancel`；实测 `session/cancel` 无响应。
- 因此，**首期不能假设“一个共享 ACP 进程可以安全地取消单个 Session”**。如果采用共享进程，abort 只能杀进程，必然影响同进程其他 Session，违反任务隔离原则。

## 5. MCP 验证

**结论：BLOCKED。**

- 未创建 Session，无法向 `session/new` 传真实 `mcpServers` 并观察连接/工具调用。
- 官方 MCP 文档说明 Antigravity CLI 支持 stdio 和远程 Streamable HTTP；但这是 CLI 配置层，不等于 ACP `session/new` 的 `mcpServers` 字段已验证。
- Fourth Spark 的 MCP 路由使用 `createMcpHandler(...).fetch()`（`packages/server/src/routes/mcp.ts:1-45`），是 Web Standard handler，通常对应 Streamable HTTP。ACP 侧是否接受同样的 `serverUrl`/headers 形状未验证。
- 本次未修改 `.agents/mcp_config.json`，也未使用文件 fallback。

## 6. 生命周期测试

| 场景 | 结果 | 结论 |
|---|---|---|
| 启动 ACP | 成功 | VERIFIED |
| `initialize` | 成功 | VERIFIED |
| 未鉴权 `session/new` | `Authentication required` | BLOCKED |
| `session/close`（随机 ID） | `{}` | VERIFIED（空操作） |
| `session/cancel` | 无响应 | UNVERIFIED |
| 进程终止 | 正常退出 | VERIFIED（基础） |
| Prompt 中断 | 未执行 | BLOCKED |
| Permission 等待中退出 | 未执行 | BLOCKED |
| Server 重启 + `session/load` | 未执行 | BLOCKED |
| 配额耗尽 | 未执行 | BLOCKED |
| 登录失效 | 隔离环境未登录 | BLOCKED |

## 7. 性能数据

在未鉴权、仅 `initialize` 的条件下：

| 指标 | 值 |
|---|---|
| `initialize` 冷启动到响应 | **0.102s** |
| ACP 进程 RSS | **176,896 KB（约 173 MB）** |
| 二进制大小 | **281,375,456 bytes（约 268 MB）** |
| 完整 Session（语言服务器/模型/工具） | 未验证，预计显著高于 173 MB |

说明：这是 WSL2 隔离环境、无语言服务器会话的数值；不能代表完整 Session 的内存。`--process-per-session` 会增加 worker 数量，必须用真实 Session 复测。

## 8. 未验证项与阻塞项

> P0 后多数已实测；剩余未验证项见 `ACP_P0.md` 第 4 节。

### PLANNED_AWAITING_USER_APPROVAL（未执行）

以下能力没有真实鉴权证据，且当前不做消费者账号鉴权 Spike：

1. `session/new` 真实返回的 model catalog、mode catalog、sessionId 形状。
2. `session/prompt` 的请求/响应、`session/update` 通知、Stop Reason。
3. `session/request_permission` 的请求/响应和 option 形状。
4. `session/load` / `session/resume` 的历史 replay 和重复事件。
5. `session/set_config_option` 的 model/mode 切换语义。
6. （DEFERRED）ACP `mcpServers` 的真实注入、传输、工具调用、清理；首期不启用。
7. Token usage、cost、错误/配额语义。
8. `--process-per-session` 的实际进程行为、内存；首期不做多 Session 并发。
9. 并发 Session、不同 `cwd`、共享状态、崩溃隔离。
10. 登录失效、配额耗尽、权限 soft-deny 的真实表现。

### 约束导致的阻塞

- 本轮不登录 Google 账号，不读取/导出/复制/管理 Token/Keyring，不修改用户配置。
- `session/new` 之后全部没有真实证据；不能用 Mock 或未鉴权路径宣称通过。
- **合规状态**：交互式自研 ACP Client 为 SUPPORTED_BY_MAINTAINER_GUIDANCE；自动化后端 NO-GO；MCP/System Prompt/多 Session 并发 DEFERRED；鉴权验证等用户明确确认。

## 9. 结论

> P0 后修订：`session/new`、`prompt`、`update`、permission、`load`、config、cancel 已实测；cancel 是 notification，原 prompt 返回 `stopReason: "cancelled"`。详见 `ACP_P0.md`。

- ACP 启动、stdio framing、`initialize` 已真实通过；ACP 技术选型保留。
- `session/new` 之后的能力全部没有真实证据；不能写“已验证”。
- `session/cancel` 未声明且无响应；共享进程 + 杀进程取消的方案仍不满足任务隔离要求（技术结论不变）。
- 合规上：交互式自研 ACP Client 按维护者指引进入首期；自动化后端 NO-GO；自定义 MCP/额外 System Prompt/多 Session 并发 DEFERRED。
- 鉴权验证 **PLANNED_AWAITING_USER_APPROVAL**；生产实施 **AWAITING_CONFIRMATION**；不进入代码阶段。

## 10. 决策表

| V2 设计假设 | 实验结果 | 是否成立 | 是否需要修改设计 |
|---|---|---|---|
| Antigravity 可作为 Fourth Spark Runtime | 技术接入面存在；维护者指引支持交互式 human-driven client | 是（交互式） | 保留 ACP 技术选型；首期只做交互式 |
| 必须 per-session ACP 进程 | 未鉴权；cancel 未声明/无响应；`--process-per-session` 存在但行为未验证 | 未验证 | 暂不决策；技术设计保留 |
| 可靠 Session 级 Cancel | `session/cancel` 未声明，15s 无响应 | 未验证/不支持 | 不能依赖；未来复测 |
| Lazy Start + Idle Eviction | 完整 Session 未执行 | 未验证 | 暂不决策 |
| Fourth Spark 所需 MCP | `session/new` 未执行；MCP 传输未验证 | 未验证 | 首期 DEFERRED；不注入 MCP |
| 可靠 Session 上下文恢复 | `session/load` 未执行 | 未验证 | 暂不决策 |
| 消费者订阅下自研 ACP Client | 官方 ACP 文档允许 any client；maintainer 支持 human-driven custom UI | 是（指引支持，非正式合同） | **SUPPORTED_BY_MAINTAINER_GUIDANCE** |
| 第三方自动化执行后端 | FAQ/maintainer 明确禁止消费者 OAuth | 否 | **NO-GO**，除非明确授权 |
| 生产实施 | 交互式指引支持；技术未验证 | 待确认 | **AWAITING_CONFIRMATION** |
| 自定义 MCP/额外 System Prompt/多 Session 并发 | 维护者未确认；社区解释冲突 | 未决 | **DEFERRED**；首期不启用 |
| OAuth 提取/转发/轮换/配额绕过 | ToS/FAQ 明确禁止 | 否 | **继续禁止** |

## 11. 必须明确的回答

1. **Antigravity 是否可以作为 Fourth Spark Runtime？** 可以，首期限定为交互式 ACP Client，**SUPPORTED_BY_MAINTAINER_GUIDANCE**；自动化后端 NO-GO；生产实施等待确认。
2. **是否必须使用 per-session ACP 进程？** 技术未验证；设计上仍推荐，首期按单活跃 session 验证。
3. **是否支持可靠的 Session 级 Cancel？** 未验证；1.5.19 未声明 `session/cancel`，实测无响应。
4. **是否支持 Lazy Start + Idle Eviction？** 未验证；完整 Session 未执行。
5. **是否支持 Fourth Spark 所需的 MCP？** 未验证；`session/new` 未执行，传输兼容性未知。
6. **是否支持可靠的 Session 上下文恢复？** 未验证；`session/load/resume` 未执行。
7. **是否还有阻塞生产实施的技术问题？** 有：鉴权后能力未验证；但交互式合规路径已按维护者指引解锁，待用户授权验证。
8. **V2 设计需要进行哪些最小调整？** 首期只做交互式；服务端禁用所有自动 Prompt；不注入 MCP/额外 System Prompt；限制单活跃 session；保留技术设计。


## 12. Human-driven ACP 验证计划（等待用户确认）

> 状态：已执行（2026-11-29）；结果见 [ANTIGRAVITY_ACP_P0.md](ANTIGRAVITY_ACP_P0.md)。

### 前置

- 由用户通过官方 CLI 完成登录；Fourth Spark 不读取/导出/复制 Token/Keyring。
- 独立测试 worktree；无敏感数据；最小调用次数。
- 不使用 MCP、不注入额外 System Prompt、不做多 Session 并发、不做压力测试、不使用账号池。

### 验证步骤

1. `initialize`：记录 protocolVersion、capabilities、authMethods。
2. `session/new`：单 session，cwd = 测试 worktree；确认 sessionId、model catalog、mode catalog。
3. `session/prompt`：发送一个无害测试任务；记录 `session/update` 的文本/Thinking/Tool 顺序。
4. Permission：触发一次工具权限；验证 requestId/optionId、allow/deny、等待期间状态。
5. Model/Mode：通过 `session/set_config_option` 切换并验证生效。
6. Cancel：用户主动 cancel；验证 Stop Reason、工具停止、session 是否可继续；确认不影响其他 session（若存在）。
7. 历史/恢复：关闭进程 → 新进程 → `session/load`/`resume`；确认历史、上下文、cwd、model/mode；不自动重放 prompt。
8. Worktree：确认工具真实 cwd 与文件修改落在测试 worktree。
9. 服务端隔离：确认没有自动续写、空响应重试、自动切号、记忆提取、Issue 润色、后台任务触发 Antigravity prompt。
10. 单活跃 session：第二个 Antigravity prompt 返回 409/明确拒绝，不并发执行。
11. 结束：关闭 session/进程；清理测试文件。

### 验收

- 以上均为人类主动驱动；无自动 prompt；无 MCP/额外 System Prompt；无多 Session 并发。
- 不把维护者回复当作正式合同或零封号保证；如遇官方条款/账号风险，立即停止。
