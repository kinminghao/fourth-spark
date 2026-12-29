/*
 * Normalization helpers over MessagePart / Todo, isolating the frontend from
 * whether the backend speaks the spec dialect (content/toolName/input/output)
 * or the OpenCode dialect (text/tool/state{status,input,output}).
 */

import type { Message, MessagePart, Todo } from "./api-client"

type PartKind = "text" | "thinking" | "tool" | "file" | "other"

const TOOL_TYPES = new Set([
  "tool",
  "tool-use",
  "tool_use",
  "tool-call",
  "tool_call",
  "tool-invocation",
  "tool_invocation",
  "tool-result",
  "tool_result",
])

const THINKING_TYPES = new Set(["thinking", "reasoning", "reason"])

const TEXT_TYPES = new Set(["text", "output_text", "message"])

const FILE_TYPES = new Set(["file", "image"])

/** Classify a part into the five rendering buckets. */
export function classifyPart(part: MessagePart): PartKind {
  const type = part.type?.toLowerCase() ?? ""
  if (TOOL_TYPES.has(type) || part.toolName != null || part.tool != null) {
    return "tool"
  }
  if (FILE_TYPES.has(type)) {
    return "file"
  }
  if (THINKING_TYPES.has(type)) {
    return "thinking"
  }
  if (TEXT_TYPES.has(type) || part.content != null || part.text != null) {
    return "text"
  }
  return "other"
}

/** Text body of a text/thinking part; empty string when absent. */
export function getPartText(part: MessagePart): string {
  return part.content ?? part.text ?? ""
}

export function getToolName(part: MessagePart): string {
  return part.toolName ?? part.tool ?? "tool"
}

export function getToolInput(part: MessagePart): unknown {
  return part.input ?? part.state?.input
}

export function getToolOutput(part: MessagePart): unknown {
  return part.output ?? part.state?.output
}

export type ToolStatus = "pending" | "running" | "completed" | "error"

/**
 * Derive a tool's lifecycle state. Prefers an explicit state.status, then an
 * error signal, then presence of output, falling back to "running".
 */
export function getToolStatus(part: MessagePart): ToolStatus {
  const raw = part.state?.status?.toLowerCase()
  if (raw === "completed" || raw === "done" || raw === "success") {
    return "completed"
  }
  if (raw === "error" || raw === "failed" || part.state?.error != null) {
    return "error"
  }
  if (raw === "pending" || raw === "queued") {
    return "pending"
  }
  if (raw === "running" || raw === "in_progress") {
    return "running"
  }
  return getToolOutput(part) != null ? "completed" : "running"
}

/** Pretty-print a tool payload; strings pass through, objects become JSON. */
export function formatToolPayload(value: unknown): string {
  if (value == null) {
    return ""
  }
  if (typeof value === "string") {
    return value
  }
  try {
    return JSON.stringify(value, null, 2)
  } catch {
    return String(value)
  }
}

export type TodoStatus = "pending" | "in_progress" | "completed" | "cancelled"

export function normalizeTodoStatus(status: string): TodoStatus {
  const value = status?.toLowerCase()
  if (value === "in_progress" || value === "in-progress" || value === "active") {
    return "in_progress"
  }
  if (value === "completed" || value === "done" || value === "complete") {
    return "completed"
  }
  if (value === "cancelled" || value === "canceled") {
    return "cancelled"
  }
  return "pending"
}

export function countCompletedTodos(todos: readonly Todo[]): number {
  return todos.filter((todo) => normalizeTodoStatus(todo.status) === "completed").length
}

export interface QuestionOption {
  id?: string
  label: string
  description?: string
  kind?: string
}

export interface QuestionData {
  question: string
  header?: string
  options: QuestionOption[]
  multiple?: boolean
  blacklistRule?: string
}

export type PermissionResolutionStatus = "allowed" | "denied" | "timeout" | "cancelled" | "expired" | "error" | "ended"

export interface PermissionResolution {
  status: PermissionResolutionStatus
  label: string
  optionId?: string
  optionLabel?: string
}

export function isAskQuestionTool(part: MessagePart): boolean {
  return getToolName(part).toLowerCase() === "ask_question"
}

export function isQuestionTool(part: MessagePart): boolean {
  const name = getToolName(part).toLowerCase()
  return name === "question" || name === "mcp_question" || name === "ask_question"
}

function normalizeQuestionOption(raw: unknown): QuestionOption | null {
  if (typeof raw === "string") {
    const label = raw.trim()
    return label ? { label } : null
  }
  const obj = asRecord(raw)
  if (!obj) return null
  const label = typeof obj.label === "string" ? obj.label : typeof obj.name === "string" ? obj.name : undefined
  if (!label) return null
  return {
    ...(typeof obj.id === "string" ? { id: obj.id } : {}),
    label,
    ...(typeof obj.description === "string" ? { description: obj.description } : {}),
    ...(typeof obj.kind === "string" ? { kind: obj.kind } : {}),
  }
}

export function getQuestions(part: MessagePart): QuestionData[] | null {
  const input = getToolInput(part)
  if (!input || typeof input !== "object") return null
  const record = input as Record<string, unknown>
  if (!Array.isArray(record.questions)) return null
  const normalized: QuestionData[] = []
  for (const raw of record.questions) {
    const item = asRecord(raw)
    if (!item || typeof item.question !== "string" || !item.question.trim()) continue
    const options = Array.isArray(item.options)
      ? item.options.map(normalizeQuestionOption).filter((opt): opt is QuestionOption => opt !== null)
      : []
    const multiple =
      typeof item.multiple === "boolean"
        ? item.multiple
        : typeof item.is_multi_select === "boolean"
          ? item.is_multi_select
          : false
    normalized.push({
      question: item.question,
      ...(typeof item.header === "string" && item.header.trim() ? { header: item.header } : {}),
      options,
      multiple,
      ...(typeof item.blacklistRule === "string" && item.blacklistRule.trim()
        ? { blacklistRule: item.blacklistRule }
        : {}),
    })
  }
  return normalized.length > 0 ? normalized : null
}

export function isQuestionPending(part: MessagePart): boolean {
  if (!isQuestionTool(part)) return false
  const status = getToolStatus(part)
  return status === "pending" || status === "running"
}

export function hasSubsequentUserMessage(messages: readonly Message[], messageIndex: number): boolean {
  if (messageIndex < 0) return false
  for (let i = messageIndex + 1; i < messages.length; i++) {
    if (messages[i].role === "user") return true
  }
  return false
}

/**
 * Determine whether a question tool part is still awaiting user input within
 * the full session transcript. Antigravity's `ask_question` tool stays in
 * `queued`/`pending` status after ending the turn, so any subsequent user
 * message marks it as already answered.
 */
export function isQuestionPendingInMessages(
  messages: readonly Message[],
  messageIndex: number,
  part: MessagePart,
): boolean {
  if (!isQuestionPending(part)) return false
  if (isAskQuestionTool(part) && hasSubsequentUserMessage(messages, messageIndex)) {
    return false
  }
  return true
}

export function formatAskQuestionReply(questions: readonly QuestionData[], answers: readonly string[][]): string {
  if (questions.length === 1) {
    return (answers[0] ?? []).join("、")
  }
  return questions.map((q, i) => `${i + 1}. ${q.question}\n答：${(answers[i] ?? []).join("、")}`).join("\n\n")
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : null
}

export function getPermissionResolution(part: MessagePart): PermissionResolution | null {
  const questions = getQuestions(part)
  if (!questions?.some((question) => question.header === "Permission")) return null

  const status = getToolStatus(part)
  if (status === "pending" || status === "running") return null
  if (status === "error" || part.state?.error) {
    return { status: "error", label: "失败" }
  }

  const outputRecord = asRecord(getToolOutput(part))
  const outcome = asRecord(outputRecord?.outcome)
  const result = typeof outcome?.outcome === "string" ? outcome.outcome : undefined
  const decision = typeof outputRecord?.decision === "string" ? outputRecord.decision : undefined
  const reason = part.state?.resolution

  if (reason === "aborted") return { status: "cancelled", label: "已取消" }
  if (reason === "deleted") return { status: "expired", label: "会话已删除" }
  if (reason === "restored") return { status: "expired", label: "会话已重启，权限请求已失效" }
  if (reason === "process_exit") return { status: "expired", label: "会话进程已退出" }

  if (result === "cancelled" || result === "canceled") {
    return { status: "cancelled", label: "已取消" }
  }

  const optionId = typeof outcome?.optionId === "string" ? outcome.optionId : decision
  const option = optionId ? questions[0]?.options.find((item) => item.id === optionId) : undefined
  const optionLabel = option?.label ?? optionId
  const persistedToSettings = outputRecord?.persistedToSettings === true
  const persistedTarget = typeof outputRecord?.persistedTarget === "string" ? outputRecord.persistedTarget : undefined
  const autoApprovedByBypass = outputRecord?.autoApprovedByBypass === true
  const execpolicyAmendment = Array.isArray(outputRecord?.execpolicyAmendment)
    ? outputRecord.execpolicyAmendment.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
    : undefined

  if (reason === "timeout") {
    return {
      status: "timeout",
      label: `已超时（自动拒绝${optionLabel ? `：${optionLabel}` : ""}）`,
      optionId,
      optionLabel,
    }
  }

  if (result === "selected" || decision) {
    if (autoApprovedByBypass) {
      return {
        status: "allowed",
        label: "已由 Bypass 自动放行",
        optionId,
        optionLabel,
      }
    }
    if (persistedToSettings) {
      return {
        status: "allowed",
        label: persistedTarget ? `已允许并写入 settings.json（${persistedTarget}）` : "已允许并写入 settings.json",
        optionId,
        optionLabel,
      }
    }
    if (execpolicyAmendment && execpolicyAmendment.length > 0) {
      return {
        status: "allowed",
        label: `已允许并写入 Codex execpolicy（${execpolicyAmendment.join(" ")}）`,
        optionId,
        optionLabel,
      }
    }
    const kind = option?.kind ?? ""
    const denied =
      kind.includes("reject") ||
      kind.includes("deny") ||
      decision === "decline" ||
      decision === "cancel" ||
      decision === "denied" ||
      decision === "abort"
    const allowed =
      kind.includes("allow") ||
      decision === "accept" ||
      decision === "acceptForSession" ||
      decision === "acceptWithExecpolicyAmendment" ||
      decision === "approved" ||
      decision === "approved_for_session"
    const prefix = denied ? "已拒绝" : allowed ? "已允许" : "已回复"
    return {
      status: denied ? "denied" : allowed ? "allowed" : "ended",
      label: optionLabel ? `${prefix}：${optionLabel}` : prefix,
      optionId,
      optionLabel,
    }
  }

  return { status: "ended", label: "已结束" }
}

const SESSION_ID_RE = /\bses_[a-zA-Z0-9]+/

/**
 * Extract the sub-session ID spawned by a task/agent tool call.
 * Checks three sources in priority order:
 *   1. input.task_id — continuation session
 *   2. state.metadata.session_id — opencode metadata
 *   3. output text — regex match for ses_xxx pattern
 */
export function extractTaskSessionId(part: MessagePart): string | null {
  // 1. input.task_id (continuation)
  const input = getToolInput(part)
  if (input && typeof input === "object") {
    const record = input as Record<string, unknown>
    if (typeof record.task_id === "string" && record.task_id.startsWith("ses_")) {
      return record.task_id
    }
  }

  // 2. state.metadata.session_id
  const meta = part.state?.metadata
  if (meta) {
    const sid = meta.session_id ?? meta.sessionId
    if (typeof sid === "string" && sid.startsWith("ses_")) {
      return sid
    }
  }

  // 3. output text — regex fallback
  const output = getToolOutput(part)
  if (typeof output === "string") {
    const match = SESSION_ID_RE.exec(output)
    if (match) return match[0]
  }
  if (output && typeof output === "object") {
    const rec = output as Record<string, unknown>
    const sid = rec.session_id ?? rec.sessionId ?? rec.task_id
    if (typeof sid === "string" && sid.startsWith("ses_")) {
      return sid
    }
  }

  return null
}
