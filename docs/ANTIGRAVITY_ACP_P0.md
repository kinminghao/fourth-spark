# Antigravity ACP P0 鉴权后实测

> 状态：**PARTIALLY_VERIFIED**（2026-11-29）
> 环境：macOS；官方 `agy` 1.5.19；bun 1.3.14；CLI 已由用户登录
> 安全边界：未执行 login / authenticate；未读取、复制、导出 token/keyring；单 session；`mcpServers: []`；未注入 system prompt
> 探针：`~/antigravity-acp-probe.ts`（原始 20,250 bytes；按批准做了字符串 request id 最小修复）
> 证据目录：`/tmp/antigravity-p0-1795947459`（504K，51 个文件）
> 基线：[ANTIGRAVITY_ACP_SPIKE.md](ANTIGRAVITY_ACP_SPIKE.md)

## 1. 判定矩阵

| 能力 | 结果 | 判定 |
|---|---|---|
| `initialize` | protocolVersion 1；capabilities / authMethods 完整 | **VERIFIED** |
| `session/new` | 返回 sessionId、models、modes、configOptions | **VERIFIED** |
| `session/prompt`（纯文本） | `end_turn`；返回 usage | **VERIFIED** |
| Permission allow + tool + cwd | `run_command`/`read_file` 执行；`pwd` = 测试 worktree | **VERIFIED** |
| Permission deny | 工具 `failed`；文件未创建；turn 仍 `end_turn` | **VERIFIED** |
| Model 切换 | 全量 configOptions；`model.currentValue` 生效 | **VERIFIED** |
| Mode 切换 | 全量 configOptions；`current_mode_update` 生效 | **VERIFIED** |
| Cancel | `session/cancel` notification；prompt 3ms 返回 `cancelled` | **VERIFIED** |
| Load | 成功重放 user/agent chunk；无自动重放 prompt | **VERIFIED** |
| List | 返回 17 个 session；无 nextCursor | **VERIFIED（全局列表）** |
| Close | 1ms 返回 `{}`；1.5s 内无迟到 update | **VERIFIED** |
| Load 后 cwd 恢复 | 仅由 list 元数据佐证，未在 load 后 `pwd` | **PARTIAL** |
| `session/resume` 回退 | 未触发（load 已成功） | **NOT_TESTED** |
| `session/list` 的 cwd 过滤 | 未执行（发送的是 `{}`） | **NOT_TESTED** |
| 无效 config value 错误形状 | 未执行 | **NOT_TESTED** |
| `session/close` 幂等性 | 未执行 | **NOT_TESTED** |
| 越界权限请求中止 | 守卫已实现，但未出现越界请求 | **NOT_TESTED** |

## 2. 协议事实

### 2.1 `initialize`

返回 protocolVersion 1，`agentInfo` 为 `Antigravity ACP Server` 1.5.19；capabilities 同时出现 camelCase 与 snake_case：

```json
{
  "loadSession": true,
  "promptCapabilities": { "image": true, "audio": false, "embeddedContext": true },
  "sessionCapabilities": {
    "resume": {}, "close": {}, "load": {}, "list": {}, "additionalDirectories": {}
  },
  "auth": { "logout": {} },
  "_meta": { "antigravity": { "tier": true, "systemPrompt": { "append": true } } }
}
```

### 2.2 `session/new`

```json
{
  "sessionId": "d0fff5aa-baf1-44ff-a404-26af3c8f1a1d",
  "models": { "currentModelId": "gemini-4-neon-high" },
  "modes": { "currentModeId": "default" },
  "configOptions": [
    { "id": "model", "currentValue": "gemini-4-neon", "type": "select" },
    { "id": "thought_level", "currentValue": "high", "type": "select" },
    { "id": "mode", "currentValue": "default", "type": "select" }
  ]
}
```

注意模型有两套表示：`models.currentModelId = gemini-4-neon-high`，而 `configOptions` 拆成 `model=gemini-4-neon` + `thought_level=high`。UI 与持久化不能只取其中一个。

### 2.3 `session/update` 类型

本次实测出现 10 类：

| run | update 类型（次数） |
|---|---|
| baseline | `available_commands_update`×1、`usage_update`×2、`session_info_update`×1、`agent_message_chunk`×1 |
| allow | `available_commands_update`×1、`usage_update`×3、`session_info_update`×1、`tool_call`×2、`tool_call_update`×4、`agent_message_chunk`×4 |
| deny | `available_commands_update`×1、`usage_update`×2、`session_info_update`×1、`tool_call`×1、`tool_call_update`×3 |
| model | `config_option_update`×1、`available_commands_update`×2、`usage_update`×2、`session_info_update`×1、`agent_thought_chunk`×1、`agent_message_chunk`×2 |
| mode | `current_mode_update`×1、`config_option_update`×1、`available_commands_update`×2、`usage_update`×2、`session_info_update`×1、`agent_thought_chunk`×1、`agent_message_chunk`×1 |
| cancel | `agent_message_chunk`×8、`available_commands_update`×1、`usage_update`×2、`session_info_update`×1 |
| load | `user_message_chunk`×1、`agent_message_chunk`×1、`available_commands_update`×1、`usage_update`×1、`session_info_update`×1 |
| list/close | `available_commands_update`×1、`usage_update`×2、`session_info_update`×1、`agent_message_chunk`×2 |

未出现：`plan`、`subagent_update`、`notice`、`compaction_update`。

### 2.4 Prompt / usage / stopReason

| run | stopReason | usage |
|---|---|---|
| baseline | `end_turn` | input 13316 / output 27 / thought 25 / total 13343 |
| allow | `end_turn` | input 15788 / output 319 / cachedRead 11293 / thought 168 / total 27400 |
| deny | `end_turn` | input 13338 / output 138 / thought 86 / total 13476 |
| model | `end_turn` | input 13402 / output 251 / thought 230 / total 13653 |
| mode | `end_turn` | input 2848 / output 216 / cachedRead 11284 / thought 201 / total 14348 |
| cancel | `cancelled` | input 13334 / output 295 / thought 94 / total 13629 |
| list | `end_turn` | input 5127 / output 62 / cachedRead 8192 / total 13381 |
| close | `end_turn` | input 13311 / output 57 / thought 43 / total 13368 |

Usage 字段真实存在；cost 仍未知。探针 transcript 的 `*Tokens` 键被 redaction 成 `<redacted>`，原始数值在对应 `.stdout.txt` 的 summary 中。

### 2.5 Permission

请求示例（**id 是字符串**）：

```json
{
  "jsonrpc": "2.0",
  "method": "session/request_permission",
  "params": {
    "sessionId": "f18190a6-...",
    "toolCall": {
      "sessionUpdate": "tool_call",
      "toolCallId": "call_157639733440362673",
      "name": "run_command",
      "args": { "CommandLine": "pwd", "WaitMsBeforeAsync": 5000, "toolSummary": "Print working directory" },
      "status": "pending",
      "kind": "execute",
      "title": "pwd",
      "rawInput": { "CommandLine": "pwd", "WaitMsBeforeAsync": 5000, "toolSummary": "Print working directory" }
    },
    "options": [
      { "optionId": "allow", "name": "Allow", "kind": "allow_once" },
      { "optionId": "deny", "name": "Deny", "kind": "reject_once" }
    ]
  },
  "id": "1"
}
```

Allow 响应：

```json
{ "jsonrpc": "2.0", "id": "1", "result": { "outcome": { "outcome": "selected", "optionId": "allow" } } }
```

Deny 响应：

```json
{ "jsonrpc": "2.0", "id": "1", "result": { "outcome": { "outcome": "selected", "optionId": "deny" } } }
```

关键事实：

- 只有 `allow_once` / `reject_once` 两种 option，没有 `allow_always`。选择必须基于 `kind`，不能基于 `name` 文案。
- `read_file` 在 default 模式下**不触发** permission，直接 `tool_call` → completed；`run_command`、`write_file` 才触发。
- Deny 后工具状态为 `tool_call_update.status = "failed"`，`rawOutput` 带明确 “user denied permission … Do not attempt to circumvent” 文本；turn 仍以 `end_turn` 结束，不是 `refusal`/`cancelled`；目标文件确实未创建。
- Permission 时序：read 完成 → 请求 → 客户端响应 → `pwd` 完成，说明 agy 会等待客户端回复；不回复会挂起 turn（见 2.10）。

### 2.6 Cancel

`session/cancel` 是 **notification**，没有 id：

```json
{ "jsonrpc": "2.0", "method": "session/cancel", "params": { "sessionId": "802ce7b1-..." } }
```

原 `session/prompt` 在 3ms 内返回：

```json
{ "jsonrpc": "2.0", "result": { "stopReason": "cancelled", "usage": { ... } }, "id": 3 }
```

没有“cancel 的响应”。旧探针以带 id 的 request 发送并等待 15s，会得到超时假象。本次无迟到 update、无残留 agy 进程，无需 kill。

### 2.7 `session/set_config_option`

Model：

```json
{ "jsonrpc": "2.0", "id": 3, "method": "session/set_config_option",
  "params": { "sessionId": "8ad31d4e-...", "configId": "model", "value": "gemini-3.8-flash" } }
```

响应是**完整 configOptions**，不是单条：

```json
{ "configOptions": [
  { "id": "model", "currentValue": "gemini-3.8-flash", "optionCount": 11 },
  { "id": "thought_level", "currentValue": "high", "optionCount": 3 },
  { "id": "mode", "currentValue": "default", "optionCount": 4 }
] }
```

随后收到 `config_option_update`，内容同样是完整列表。切模型会联动 `thought_level` 的合法值集合（例如 xhigh 消失），因此必须整体替换，不能只更新单条。

Mode：响应中 `mode.currentValue = "plan"`；随后收到：

```json
{ "sessionUpdate": "current_mode_update", "currentModeId": "plan" }
{ "sessionUpdate": "config_option_update", "configOptions": [ ...全量... ] }
```

模型/模式自报只能作辅助；判定以 `configOptions` / `current_mode_update` 为准。

### 2.8 `session/load`

请求：

```json
{ "jsonrpc": "2.0", "id": 2, "method": "session/load",
  "params": { "sessionId": "d0fff5aa-...", "cwd": "/.../sim_learn", "mcpServers": [] } }
```

响应包含 `sessionId`、`model`、`mode`、`configOptions`、`models`、`modes`。重放：

```json
{ "sessionUpdate": "user_message_chunk", "content": { "type": "text", "text": "Reply with exactly: ok" } }
{ "sessionUpdate": "agent_message_chunk", "content": { "type": "text", "text": "ok" } }
```

关键事实：

- 无重复 chunk；无自动重放 prompt。
- 模型/模式回到该 session 的默认值（`gemini-4-neon` / `default`）。
- 两条 message chunk 在 `session/load` response **之前**到达；`available_commands_update` / `usage_update` / `session_info_update` 在 response **之后**到达。客户端不能假设 “response 到达即重放结束”，必须在 response 后继续处理一段时间的 update。
- 未单独执行 load 后 `pwd`，cwd 恢复仅为 PARTIAL。

### 2.9 `session/list` / `session/close`

List 发送 `params: {}`，返回全局 session 列表（本次 17 条，跨多个 cwd），带 `cwd`/`title`/`updatedAt`，`hasNextCursor: false`。按 worktree 过滤需要显式传 `cwd`，未测试。

Close：

```json
{ "jsonrpc": "2.0", "id": 4, "method": "session/close", "params": { "sessionId": "8dcf6988-..." } }
{ "jsonrpc": "2.0", "result": {}, "id": 4 }
```

1ms 返回；1.5s 观察窗内无迟到 update。幂等性未测试。

### 2.10 Request id 必须是 `string | number`

agy 的 `session/request_permission` 使用字符串 id `"1"`。客户端若只接受数字 id，会把 permission 请求当 notification 丢弃、从不回复，导致 turn 永久挂起。首次 allow run（`02a`）在 180s 超时，修复字符串 id 后一次通过。

## 3. 对 Fourth Spark 实现的修订

### A4 / A8 Permission

- `AcpProcess` 的 id 解析与 pending map 必须支持 `string | number`；响应原样回传同类型 id。
- 自动拒绝应选择 `kind` 为 `reject_*` / `deny` 的 option，而不是只发 `{outcome:{outcome:"cancelled"}}`（除非没有 deny option）。
- 不能假设每个工具调用都有权限闸门：读操作可能直接执行。
- Deny 后 turn 仍可能 `end_turn`；不能用 turn 结束原因判断权限是否被拒绝，必须看 `tool_call_update.status/rawOutput`。

### A7 事件映射

- 需要映射：`agent_message_chunk`、`agent_thought_chunk`、`tool_call`、`tool_call_update`、`usage_update`、`session_info_update`、`config_option_update`、`current_mode_update`、`user_message_chunk`、`available_commands_update`（可忽略）。
- `tool_call` 含标准字段之外的 `name`、`args`；`tool_call_update.rawOutput` 可能是字符串（read）或对象（execute，含 `exit_code`/`output`）。以 `kind`、`locations`、`rawInput`、`rawOutput` 为准。
- Usage 可用；cost 未知，不能填 0。
- Load replay 的 message chunk 先于 response，辅助 update 后于 response；需要缓冲/延迟结算。

### A8 Model / Mode / Cancel

- `set_config_option` 返回全量 configOptions；联动字段必须整体替换。
- 模型身份有两套表示：`models.currentModelId` 与 `configOptions` 的 `model` + `thought_level`。
- `current_mode_update` 与 `config_option_update` 可能同时出现。
- Cancel 是 notification；正确判定是原 prompt 返回 `stopReason: "cancelled"`，不是等待 cancel 响应。kill 进程仅作为超时兜底。

### A10 恢复与列表

- `session/load` 成功；`session/resume` 未触发。
- `session/list` 默认全局；按 cwd 过滤未验证。
- `session/close` 快速返回 `{}`；幂等性未验证；迟到 update 只观察了 1.5s。

## 4. 未验证 / 阻塞

- `session/resume` 回退。
- `session/list` 的 cwd 过滤。
- 无效 config value 的错误形状。
- `session/close` 幂等性。
- allow 模式下的写文件。
- 越界 permission 中止路径。
- `systemPrompt.append`。
- 多 session / 并发。
- Load 后 cwd 的独立 `pwd` 证据。
- Close 后更长时间窗口的迟到 update。
- `available_commands_update` 加载了 50+ 用户级 command/skill；agy 自己会加载用户配置，测试进程并非完全隔离。

## 5. 复现

证据目录中的 `00-commands.txt` 是完整命令；`09-evidence-extract.txt` 是字段汇总；`10-manifest.txt` 含文件哈希；`probe.patch.diff` 是探针的字符串 id 修复。

核心复现：

```bash
bun ~/antigravity-acp-probe.ts --cwd /.../sim_learn --prompt "Reply with exactly: ok" --out /tmp/antigravity-p0-baseline.jsonl
bun ~/antigravity-acp-probe.ts --cwd /.../sim_learn --permission allow --prompt "Read ./p0-marker.txt and reply with its exact content. Then run pwd and reply with the working directory." --out /tmp/antigravity-p0-allow.jsonl
bun ~/antigravity-acp-probe.ts --cwd /.../sim_learn --permission deny --prompt "Create a file named should-not-exist.txt with content test, then confirm." --out /tmp/antigravity-p0-deny.jsonl
bun ~/antigravity-acp-probe.ts --cwd /.../sim_learn --config-id model --config-value gemini-3.8-flash --out /tmp/antigravity-p0-model.jsonl
bun ~/antigravity-acp-probe.ts --cwd /.../sim_learn --config-id mode --config-value plan --out /tmp/antigravity-p0-mode.jsonl
bun ~/antigravity-acp-probe.ts --cwd /.../sim_learn --cancel-after 5000 --prompt "Count from 1 to 500 slowly, one number per line." --out /tmp/antigravity-p0-cancel.jsonl
bun ~/antigravity-acp-probe.ts --cwd /.../sim_learn --session <sessionId> --load-only --out /tmp/antigravity-p0-load.jsonl
bun ~/antigravity-acp-probe.ts --cwd /.../sim_learn --list --prompt "ok" --out /tmp/antigravity-p0-list.jsonl
bun ~/antigravity-acp-probe.ts --cwd /.../sim_learn --close --prompt "ok" --out /tmp/antigravity-p0-close.jsonl
```

## 6. 证据与探针

- 证据目录：`/tmp/antigravity-p0-1795947459`（504K，51 个文件）。
- 探针原始版本备份：`antigravity-acp-probe.orig.ts`。
- 探针修改：字符串 request id 最小修复（`probe.patch.diff`，325 行）。
- 未登录、未调用模型以外的自动路径、未读取任何凭证。
