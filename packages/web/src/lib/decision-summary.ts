/*
 * Pure derivation layer for Session Decision View.
 * Distills raw session messages / tool calls / links / todos into high-signal
 * decision blocks (pending actions, latest delivery, changed files, command
 * outcomes, and per-turn execution trails) without any extra backend calls.
 */

import type { Message, MessagePart, SessionLinks, Todo } from "./api-client"
import {
  classifyPart,
  countCompletedTodos,
  getPartText,
  getPermissionResolution,
  getQuestions,
  getToolInput,
  getToolName,
  getToolStatus,
  hasSubsequentUserMessage,
  isAskQuestionTool,
  isQuestionTool,
} from "./message-parts"

export interface PendingQuestionItem {
  key: string
  messageId: string
  part: MessagePart
  isPermission: boolean
}

export interface ChangedFileItem {
  rawPath: string
  displayPath: string
  edits: number
  lastAction: "edit" | "write" | "patch"
  touchedInLatestTurn: boolean
}

export interface CommandSummaryItem {
  key: string
  messageId: string
  command: string
  status: "pending" | "running" | "completed" | "error"
  part: MessagePart
}

export interface ActiveToolInfo {
  label: string
  arg: string | null
  stepIndex: number
}

export interface ExecutionTurn {
  index: number
  userMessageId: string | null
  anchorMessageId: string
  userPrompt: string
  assistantText: string
  assistantMessageId: string | null
  timestamp?: number
  toolParts: Array<{ key: string; messageId: string; part: MessagePart }>
  readCount: number
  editCount: number
  commandCount: number
  otherToolCount: number
  thinkingCount: number
  errorCount: number
}

export interface LatestDelivery {
  userPrompt: string | null
  userMessageId: string | null
  assistantMessage: Message | null
  textBlocks: string[]
  fileParts: MessagePart[]
  timestamp?: number
}

export interface DecisionSnapshot {
  pendingQuestions: PendingQuestionItem[]
  activeTool: ActiveToolInfo | null
  latestDelivery: LatestDelivery
  changedFiles: ChangedFileItem[]
  commands: {
    total: number
    succeeded: number
    failed: number
    running: number
    failedItems: CommandSummaryItem[]
  }
  todoSummary: {
    done: number
    total: number
  }
  turns: ExecutionTurn[]
  totalToolCalls: number
  totalThinkingBlocks: number
  hasArtifacts: boolean
}

const WORKTREE_RE = /^.*\/\.fourth-spark\/worktrees\/[^/]+\//

const EDIT_TOOLS = new Set([
  "edit",
  "edit_file",
  "multiedit",
  "multi_edit",
  "replace_file_content",
  "multi_replace_file_content",
  "notebookedit",
])
const WRITE_TOOLS = new Set(["write", "write_file", "write_to_file", "create_file"])
const PATCH_TOOLS = new Set(["patch", "apply_patch"])
const READ_TOOLS = new Set([
  "read",
  "read_file",
  "view_file",
  "grep",
  "grep_search",
  "glob",
  "find_by_name",
  "list",
  "ls",
  "list_dir",
  "view_file_outline",
])
const COMMAND_TOOLS = new Set(["bash", "shell", "run_command", "execute_command", "terminal"])

function toRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null
}

function firstString(record: Record<string, unknown> | null, keys: readonly string[]): string | null {
  if (!record) return null
  for (const key of keys) {
    const val = record[key]
    if (typeof val === "string" && val.trim()) return val.trim()
  }
  return null
}

export function shortenDisplayPath(filePath: string, projectRoot: string | null = null): string {
  const wtMatch = WORKTREE_RE.exec(filePath)
  if (wtMatch) {
    return filePath.slice(wtMatch[0].length)
  }
  if (projectRoot) {
    const root = projectRoot.endsWith("/") ? projectRoot : `${projectRoot}/`
    if (filePath.startsWith(root)) {
      return filePath.slice(root.length)
    }
  }
  return filePath
}

function extractFilePath(input: unknown): string | null {
  const rec = toRecord(input)
  return firstString(rec, ["filePath", "path", "Path", "file_path", "TargetFile", "file", "filename"])
}

function extractCommandText(input: unknown): string | null {
  const rec = toRecord(input)
  const cmd = firstString(rec, ["command", "CommandLine", "cmd", "script"])
  return cmd ? cmd.split("\n")[0].trim() : null
}

function extractToolArg(toolName: string, input: unknown): string | null {
  const lower = toolName.toLowerCase()
  if (COMMAND_TOOLS.has(lower)) return extractCommandText(input)
  if (EDIT_TOOLS.has(lower) || WRITE_TOOLS.has(lower) || PATCH_TOOLS.has(lower) || READ_TOOLS.has(lower)) {
    const fp = extractFilePath(input)
    if (fp) return shortenDisplayPath(fp)
  }
  const rec = toRecord(input)
  return firstString(rec, ["pattern", "query", "Query", "description", "url", "title"])
}

function extractMessageText(message: Message): string {
  if (!message.parts?.length) return ""
  const chunks: string[] = []
  for (const part of message.parts) {
    if (classifyPart(part) === "text") {
      const t = getPartText(part).trim()
      if (t) chunks.push(t)
    }
  }
  return chunks.join("\n\n")
}

function classifyToolCategory(toolName: string): "edit" | "write" | "patch" | "read" | "command" | "other" {
  const lower = toolName.toLowerCase()
  if (EDIT_TOOLS.has(lower)) return "edit"
  if (WRITE_TOOLS.has(lower)) return "write"
  if (PATCH_TOOLS.has(lower)) return "patch"
  if (READ_TOOLS.has(lower)) return "read"
  if (COMMAND_TOOLS.has(lower)) return "command"
  return "other"
}

function friendlyToolLabel(toolName: string): string {
  const lower = toolName.toLowerCase()
  if (EDIT_TOOLS.has(lower)) return "Edit"
  if (WRITE_TOOLS.has(lower)) return "Write"
  if (PATCH_TOOLS.has(lower)) return "Patch"
  if (COMMAND_TOOLS.has(lower)) return "Bash"
  if (lower === "read" || lower === "read_file" || lower === "view_file") return "Read"
  if (lower === "grep" || lower === "grep_search") return "Grep"
  if (lower === "glob" || lower === "find_by_name") return "Glob"
  return toolName.charAt(0).toUpperCase() + toolName.slice(1)
}

export function getLatestDeliveryAssistantMessage(messages: readonly Message[]): Message | null {
  let deliveryAssistant: Message | null = null
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (m.role !== "assistant") continue
    const hasText = (m.parts ?? []).some((p) => classifyPart(p) === "text" && getPartText(p).trim().length > 0)
    const hasFile = (m.parts ?? []).some((p) => classifyPart(p) === "file" && Boolean(p.url))
    if (hasText || hasFile) {
      return m
    }
    if (!deliveryAssistant) deliveryAssistant = m
  }
  return deliveryAssistant
}

export function deriveDecisionSnapshot({
  messages,
  todos,
  sessionLinks,
  projectRoot = null,
}: {
  messages: readonly Message[]
  todos: readonly Todo[]
  sessionLinks?: SessionLinks
  projectRoot?: string | null
}): DecisionSnapshot {
  const pendingQuestions: PendingQuestionItem[] = []
  const fileMap = new Map<string, ChangedFileItem>()
  const failedCommands: CommandSummaryItem[] = []
  let cmdTotal = 0
  let cmdSucceeded = 0
  let cmdFailed = 0
  let cmdRunning = 0
  let totalToolCalls = 0
  let totalThinkingBlocks = 0
  let activeTool: ActiveToolInfo | null = null

  // 1. Group messages into user -> assistant(s) turns
  const turns: ExecutionTurn[] = []
  let currentTurn: ExecutionTurn | null = null

  const ensureTurn = (anchorId: string, timestamp?: number): ExecutionTurn => {
    if (!currentTurn) {
      currentTurn = {
        index: turns.length + 1,
        userMessageId: null,
        anchorMessageId: anchorId,
        userPrompt: "",
        assistantText: "",
        assistantMessageId: null,
        timestamp,
        toolParts: [],
        readCount: 0,
        editCount: 0,
        commandCount: 0,
        otherToolCount: 0,
        thinkingCount: 0,
        errorCount: 0,
      }
      turns.push(currentTurn)
    }
    return currentTurn
  }

  for (let msgIdx = 0; msgIdx < messages.length; msgIdx++) {
    const msg = messages[msgIdx]
    const ts = msg.time?.created

    if (msg.role === "user") {
      currentTurn = {
        index: turns.length + 1,
        userMessageId: msg.id,
        anchorMessageId: msg.id,
        userPrompt: extractMessageText(msg),
        assistantText: "",
        assistantMessageId: null,
        timestamp: ts,
        toolParts: [],
        readCount: 0,
        editCount: 0,
        commandCount: 0,
        otherToolCount: 0,
        thinkingCount: 0,
        errorCount: 0,
      }
      turns.push(currentTurn)
      continue
    }

    const turn = ensureTurn(msg.id, ts)
    if (!turn.assistantMessageId) turn.assistantMessageId = msg.id
    if (ts && !turn.timestamp) turn.timestamp = ts

    const parts = msg.parts ?? []
    const textChunks: string[] = []

    for (let partIdx = 0; partIdx < parts.length; partIdx++) {
      const part = parts[partIdx]
      const kind = classifyPart(part)

      if (kind === "text") {
        const txt = getPartText(part).trim()
        if (txt) textChunks.push(txt)
        continue
      }

      if (kind === "thinking") {
        if (getPartText(part).trim()) {
          totalThinkingBlocks += 1
          turn.thinkingCount += 1
        }
        continue
      }

      if (kind === "tool") {
        const partKey = part.id ?? part.callID ?? `${msg.id}-${partIdx}`
        const toolName = getToolName(part)
        const toolStatus = getToolStatus(part)

        if (isQuestionTool(part)) {
          const questions = getQuestions(part)
          if (questions && questions.length > 0) {
            const isPermission = questions.some((q) => q.header === "Permission")
            const persistedResolution = isPermission ? getPermissionResolution(part) : null
            const answeredByFollowUp = isAskQuestionTool(part) && hasSubsequentUserMessage(messages, msgIdx)
            const isPending =
              (toolStatus === "pending" || toolStatus === "running") && !answeredByFollowUp && !persistedResolution
            if (isPending) {
              pendingQuestions.push({
                key: partKey,
                messageId: msg.id,
                part,
                isPermission,
              })
            }
          }
          turn.toolParts.push({ key: partKey, messageId: msg.id, part })
          totalToolCalls += 1
          turn.otherToolCount += 1
          continue
        }

        totalToolCalls += 1
        turn.toolParts.push({ key: partKey, messageId: msg.id, part })

        if (toolStatus === "error") {
          turn.errorCount += 1
        }

        if (toolStatus === "running" || toolStatus === "pending") {
          activeTool = {
            label: friendlyToolLabel(toolName),
            arg: extractToolArg(toolName, getToolInput(part)),
            stepIndex: turn.toolParts.length,
          }
        }

        const category = classifyToolCategory(toolName)
        if (category === "read") {
          turn.readCount += 1
        } else if (category === "edit" || category === "write" || category === "patch") {
          turn.editCount += 1
          const rawPath = extractFilePath(getToolInput(part))
          if (rawPath) {
            const displayPath = shortenDisplayPath(rawPath, projectRoot)
            const existing = fileMap.get(displayPath)
            if (existing) {
              existing.edits += 1
              existing.lastAction = category
            } else {
              fileMap.set(displayPath, {
                rawPath,
                displayPath,
                edits: 1,
                lastAction: category,
                touchedInLatestTurn: false,
              })
            }
          }
        } else if (category === "command") {
          turn.commandCount += 1
          cmdTotal += 1
          if (toolStatus === "completed") cmdSucceeded += 1
          else if (toolStatus === "error") {
            cmdFailed += 1
            failedCommands.push({
              key: partKey,
              messageId: msg.id,
              command: extractCommandText(getToolInput(part)) ?? toolName,
              status: toolStatus,
              part,
            })
          } else {
            cmdRunning += 1
          }
        } else {
          turn.otherToolCount += 1
        }
      }
    }

    if (textChunks.length > 0) {
      turn.assistantText = turn.assistantText
        ? `${turn.assistantText}\n\n${textChunks.join("\n\n")}`
        : textChunks.join("\n\n")
      turn.assistantMessageId = msg.id
    }
  }

  // Mark files touched in the latest turn
  const latestTurn = turns.length > 0 ? turns[turns.length - 1] : null
  if (latestTurn) {
    for (const item of latestTurn.toolParts) {
      const cat = classifyToolCategory(getToolName(item.part))
      if (cat === "edit" || cat === "write" || cat === "patch") {
        const rawPath = extractFilePath(getToolInput(item.part))
        if (rawPath) {
          const dp = shortenDisplayPath(rawPath, projectRoot)
          const entry = fileMap.get(dp)
          if (entry) entry.touchedInLatestTurn = true
        }
      }
    }
  }

  // 2. Find latest assistant delivery (prefer latest turn's assistant with text; fallback to last assistant message)
  const deliveryAssistant = getLatestDeliveryAssistantMessage(messages)

  const deliveryTextBlocks: string[] = []
  const deliveryFileParts: MessagePart[] = []
  if (deliveryAssistant?.parts) {
    for (const p of deliveryAssistant.parts) {
      const k = classifyPart(p)
      if (k === "text") {
        const t = getPartText(p).trim()
        if (t) deliveryTextBlocks.push(t)
      } else if (k === "file" && p.url) {
        deliveryFileParts.push(p)
      }
    }
  }

  const changedFiles = Array.from(fileMap.values()).sort((a, b) => {
    if (a.touchedInLatestTurn !== b.touchedInLatestTurn) return a.touchedInLatestTurn ? -1 : 1
    return b.edits - a.edits
  })

  const todoDone = todos.length > 0 ? countCompletedTodos(todos) : 0
  const linkCount = (sessionLinks?.issues?.length ?? 0) + (sessionLinks?.pullRequests?.length ?? 0)
  const hasArtifacts = linkCount > 0 || changedFiles.length > 0 || cmdTotal > 0 || todos.length > 0

  return {
    pendingQuestions,
    activeTool,
    latestDelivery: {
      userPrompt: latestTurn?.userPrompt?.trim() || null,
      userMessageId: latestTurn?.userMessageId ?? null,
      assistantMessage: deliveryAssistant,
      textBlocks: deliveryTextBlocks,
      fileParts: deliveryFileParts,
      timestamp: deliveryAssistant?.time?.created ?? latestTurn?.timestamp,
    },
    changedFiles,
    commands: {
      total: cmdTotal,
      succeeded: cmdSucceeded,
      failed: cmdFailed,
      running: cmdRunning,
      failedItems: failedCommands,
    },
    todoSummary: {
      done: todoDone,
      total: todos.length,
    },
    turns,
    totalToolCalls,
    totalThinkingBlocks,
    hasArtifacts,
  }
}
