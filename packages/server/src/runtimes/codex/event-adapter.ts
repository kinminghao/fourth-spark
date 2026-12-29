import type {
  Message,
  MessagePart,
  PromptFile,
  SessionConfig,
  Todo,
  TurnOutcome,
  TurnUsage,
} from "../../core/runtime-types"

const RUNTIME_ID = "codex"
const TEXT_FLUSH_BYTES = 256
const TEXT_FLUSH_MS = 500

export type CodexSessionState = {
  sessionId: string
  sessionShort: string
  turnIndex: number
  allocatedTurnIndex: number
  assistantMessageId: string | null
  messages: Map<string, Message>
  parts: Map<string, MessagePart>
  itemPartKeys: Map<string, string>
  todos: Todo[]
  usage?: TurnUsage
  modelId?: string
  thoughtLevel?: string
  mode?: string
  permissionDenied: boolean
  lastFlush: Map<string, { at: number; length: number }>
}

export function createSessionState(sessionId: string, continueFrom?: { turnIndex: number }): CodexSessionState {
  const initialTurn = continueFrom?.turnIndex ?? 0
  return {
    sessionId,
    sessionShort: sessionId.slice(0, 8),
    turnIndex: initialTurn,
    allocatedTurnIndex: initialTurn,
    assistantMessageId: null,
    messages: new Map(),
    parts: new Map(),
    itemPartKeys: new Map(),
    todos: [],
    permissionDenied: false,
    lastFlush: new Map(),
  }
}

const TURN_ID_RE = /^codex-(?:user|assistant)-[^-]+-(\d+)$/

export function extractTurnIndex(messageId: string): number | undefined {
  const match = TURN_ID_RE.exec(messageId)
  if (!match) return undefined
  const parsed = Number(match[1])
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined
}

export function computeMaxTurnIndex(messages: readonly Message[]): number {
  let maxTurn = 0
  let userCount = 0
  for (const message of messages) {
    if (message.role === "user") userCount += 1
    const parsed = extractTurnIndex(message.id)
    if (parsed !== undefined && parsed > maxTurn) maxTurn = parsed
  }
  return Math.max(maxTurn, userCount)
}

export function hydrateMessages(state: CodexSessionState, existing: readonly Message[]): void {
  state.messages.clear()
  state.parts.clear()
  state.itemPartKeys.clear()
  state.lastFlush.clear()
  state.assistantMessageId = null
  state.permissionDenied = false
  for (const message of existing) {
    state.messages.set(message.id, cloneMessage(message))
  }
  state.turnIndex = Math.max(state.turnIndex, computeMaxTurnIndex(existing))
  state.allocatedTurnIndex = Math.max(state.allocatedTurnIndex, state.turnIndex)
}

export function messageToSseBlocks(state: CodexSessionState, message: Message): string[] {
  const blocks: string[] = [messageUpdatedBlock(state, message)]
  for (const part of message.parts ?? []) {
    if (part.id && part.type) {
      blocks.push(partUpdatedBlock(state, message.id, part))
    }
  }
  return blocks
}

export function getMessages(state: CodexSessionState): Message[] {
  return Array.from(state.messages.values())
}

// ---------------------------------------------------------------------------
// Turn lifecycle (user prompt, queued turn, finish, fail)
// ---------------------------------------------------------------------------

export function beginTurn(
  state: CodexSessionState,
  content: string,
  files?: PromptFile[],
): { blocks: string[]; userMessageId: string; turnIndex: number } {
  const nextTurn = Math.max(state.turnIndex, state.allocatedTurnIndex) + 1
  state.turnIndex = nextTurn
  state.allocatedTurnIndex = nextTurn
  state.assistantMessageId = null
  state.parts.clear()
  state.itemPartKeys.clear()
  state.lastFlush.clear()
  state.usage = undefined
  state.permissionDenied = false

  const { userMessage, blocks } = buildUserMessage(state, nextTurn, content, files)
  blocks.push(sessionStatusBlock(state, "busy"))
  return { blocks, userMessageId: userMessage.id, turnIndex: nextTurn }
}

export function enqueueUserMessage(
  state: CodexSessionState,
  content: string,
  files?: PromptFile[],
): { blocks: string[]; userMessageId: string; turnIndex: number } {
  const nextTurn = Math.max(state.turnIndex, state.allocatedTurnIndex) + 1
  state.allocatedTurnIndex = nextTurn
  const { userMessage, blocks } = buildUserMessage(state, nextTurn, content, files)
  return { blocks, userMessageId: userMessage.id, turnIndex: nextTurn }
}

export function beginQueuedTurn(state: CodexSessionState, turnIndex: number): void {
  state.turnIndex = turnIndex
  state.allocatedTurnIndex = Math.max(state.allocatedTurnIndex, turnIndex)
  state.assistantMessageId = null
  state.parts.clear()
  state.itemPartKeys.clear()
  state.lastFlush.clear()
  state.usage = undefined
  state.permissionDenied = false
}

function buildUserMessage(
  state: CodexSessionState,
  turnIndex: number,
  content: string,
  files?: PromptFile[],
): { userMessage: Message; blocks: string[] } {
  const id = `codex-user-${state.sessionShort}-${turnIndex}`
  const parts: MessagePart[] = []
  if (content.length > 0 || !files?.length) {
    parts.push({ id: `${id}-text`, type: "text", content })
  }
  const list = files ?? []
  for (let i = 0; i < list.length; i++) {
    const file = list[i]
    parts.push({
      id: `${id}-file-${i + 1}`,
      type: "file",
      mime: file.mime,
      url: file.url,
      ...(file.filename ? { filename: file.filename } : {}),
    })
  }
  const userMessage: Message = { id, role: "user", parts }
  state.messages.set(id, userMessage)
  return { userMessage, blocks: messageToSseBlocks(state, userMessage) }
}

export function finishTurn(
  state: CodexSessionState,
  outcome: TurnOutcome,
  options: { emitIdle?: boolean } = {},
): string[] {
  const blocks: string[] = []
  flushTextParts(state, blocks)
  if (state.usage) {
    blocks.push(sessionUpdatedBlock(state, state.usage))
  }
  if (options.emitIdle !== false) {
    blocks.push(sessionStatusBlock(state, "idle", outcome))
    blocks.push(buildSseBlock("session.idle", { sessionID: state.sessionId, outcome }))
  }
  return blocks
}

export function failTurn(state: CodexSessionState, message: string): string[] {
  const blocks: string[] = []
  flushTextParts(state, blocks)
  blocks.push(buildSseBlock("session.error", { sessionID: state.sessionId, message, outcome: "failed" }))
  return blocks
}

export function mapTurnStatusToOutcome(status: string | undefined, permissionDenied = false): TurnOutcome {
  if (permissionDenied) return "permission_denied"
  switch (status) {
    case "completed":
      return "completed"
    case "interrupted":
      return "cancelled"
    case "failed":
      return "failed"
    default:
      return "completed"
  }
}

export function applySessionConfig(state: CodexSessionState, config: SessionConfig): string[] {
  let changed = false
  for (const raw of config.configOptions ?? []) {
    if (!isRecord(raw)) continue
    const id = asString(raw.id) ?? asString(raw.configId)
    const value = asString(raw.currentValue) ?? asString(raw.value)
    if (!id || !value) continue
    if (id === "model" && state.modelId !== value) {
      state.modelId = value
      changed = true
    } else if (id === "thought_level" && state.thoughtLevel !== value) {
      state.thoughtLevel = value
      changed = true
    } else if (id === "mode" && state.mode !== value) {
      state.mode = value
      changed = true
    }
  }
  if (!changed) return []
  return [sessionUpdatedBlock(state)]
}

// ---------------------------------------------------------------------------
// Codex ServerNotification -> SSE blocks
// ---------------------------------------------------------------------------

export function notificationToSseBlocks(state: CodexSessionState, method: string, params: unknown): string[] {
  const rec = isRecord(params) ? params : {}

  switch (method) {
    case "item/started":
      return handleItemEvent(state, rec.item, false)
    case "item/completed":
      return handleItemEvent(state, rec.item, true)
    case "item/agentMessage/delta":
      return handleTextDelta(state, asString(rec.itemId), asString(rec.delta), "text")
    case "item/plan/delta":
      return handleTextDelta(state, asString(rec.itemId), asString(rec.delta), "text")
    case "item/reasoning/summaryTextDelta":
    case "item/reasoning/textDelta":
      return handleTextDelta(state, asString(rec.itemId), asString(rec.delta), "thinking")
    case "item/commandExecution/outputDelta":
      return handleToolOutputDelta(state, asString(rec.itemId), asString(rec.delta), "bash")
    case "item/fileChange/outputDelta":
      return handleToolOutputDelta(state, asString(rec.itemId), asString(rec.delta), "edit")
    case "item/mcpToolCall/progress":
      return handleToolOutputDelta(
        state,
        asString(rec.itemId),
        asString(rec.message) ? `${asString(rec.message)}\n` : undefined,
        "mcp",
      )
    case "turn/plan/updated":
      return handlePlanUpdated(state, rec)
    case "thread/tokenUsage/updated":
      return handleTokenUsageUpdated(state, rec)
    default:
      return []
  }
}

function handleItemEvent(state: CodexSessionState, rawItem: unknown, completed: boolean): string[] {
  if (!isRecord(rawItem)) return []
  const itemType = asString(rawItem.type)
  if (!itemType) return []

  // User messages are already emitted when prompt() begins; ignore echo items during live turn.
  if (itemType === "userMessage" || itemType === "hookPrompt") return []

  const itemId = asString(rawItem.id) ?? `${itemType}-${state.parts.size + 1}`

  if (itemType === "agentMessage" || itemType === "plan") {
    const text = asString(rawItem.text) ?? ""
    if (!text && !completed) {
      // Reserve part position so streaming deltas keep chronological order.
      const assistant = ensureAssistant(state)
      const { part, blocks } = ensureTextPart(state, assistant.message, itemId, "text")
      void part
      return [...assistant.blocks, ...blocks]
    }
    const assistant = ensureAssistant(state)
    const { part, blocks } = ensureTextPart(state, assistant.message, itemId, "text")
    const out = [...assistant.blocks, ...blocks]
    if (text && text !== part.content) {
      part.content = text
      out.push(partUpdatedBlock(state, assistant.message.id, part))
    } else if (completed && part.content) {
      out.push(partUpdatedBlock(state, assistant.message.id, part))
    }
    return out
  }

  if (itemType === "reasoning") {
    const summaryText = stringListToText(rawItem.summary)
    const contentText = stringListToText(rawItem.content)
    const combined = [summaryText, contentText].filter(Boolean).join("\n")
    const assistant = ensureAssistant(state)
    const { part, blocks } = ensureTextPart(state, assistant.message, itemId, "thinking")
    const out = [...assistant.blocks, ...blocks]
    if (combined && combined.length >= (part.content?.length ?? 0)) {
      part.content = combined
      out.push(partUpdatedBlock(state, assistant.message.id, part))
    } else if (completed && part.content) {
      out.push(partUpdatedBlock(state, assistant.message.id, part))
    }
    return out
  }

  // Tool-like items -> tool-invocation part
  const toolSpec = mapToolItem(rawItem, itemType, completed)
  if (!toolSpec) return []

  const assistant = ensureAssistant(state)
  const blocks = [...assistant.blocks]
  const key = `tool:${itemId}`
  let part = state.parts.get(key)
  if (!part) {
    part = {
      id: `codex-${state.sessionShort}-${state.turnIndex}-tool-${sanitizeId(itemId)}`,
      type: "tool-invocation",
      toolName: toolSpec.toolName,
      callID: itemId,
      input: toolSpec.input,
      ...(toolSpec.output !== undefined ? { output: toolSpec.output } : {}),
      state: toolSpec.state,
    }
    state.parts.set(key, part)
    state.itemPartKeys.set(itemId, key)
    assistant.message.parts = [...(assistant.message.parts ?? []), part]
  } else {
    part.toolName = toolSpec.toolName
    if (toolSpec.input !== undefined) part.input = toolSpec.input
    const nextOutput = toolSpec.output !== undefined ? toolSpec.output : part.output
    if (nextOutput !== undefined) part.output = nextOutput
    part.state = {
      ...(part.state ?? {}),
      ...toolSpec.state,
      ...(nextOutput !== undefined ? { output: nextOutput } : {}),
    }
  }
  blocks.push(partUpdatedBlock(state, assistant.message.id, part))
  return blocks
}

function mapToolItem(
  item: Record<string, unknown>,
  itemType: string,
  completed: boolean,
): { toolName: string; input?: unknown; output?: unknown; state: NonNullable<MessagePart["state"]> } | null {
  const rawStatus = asString(item.status)
  const status = normalizeToolStatus(rawStatus, completed)

  switch (itemType) {
    case "commandExecution": {
      const command = asString(item.command) ?? ""
      const cwd = asString(item.cwd)
      const output = asString(item.aggregatedOutput)
      const exitCode = typeof item.exitCode === "number" ? item.exitCode : undefined
      const durationMs = typeof item.durationMs === "number" ? item.durationMs : undefined
      const effectiveStatus = exitCode !== undefined && exitCode !== 0 && completed ? "error" : status
      return {
        toolName: "bash",
        input: { command, ...(cwd ? { cwd } : {}) },
        ...(output !== undefined ? { output } : {}),
        state: {
          status: effectiveStatus,
          title: command || "Run command",
          input: { command, ...(cwd ? { cwd } : {}) },
          ...(output !== undefined ? { output } : {}),
          ...(exitCode !== undefined && exitCode !== 0 ? { error: `Exit code ${exitCode}` } : {}),
          metadata: {
            ...(exitCode !== undefined ? { exitCode } : {}),
            ...(durationMs !== undefined ? { durationMs } : {}),
            ...(cwd ? { cwd } : {}),
          },
        },
      }
    }

    case "fileChange": {
      const changes = Array.isArray(item.changes) ? item.changes : []
      const paths = changes
        .map((c) => (isRecord(c) ? asString(c.path) : undefined))
        .filter((p): p is string => Boolean(p))
      const title = paths.length > 0 ? `Edit ${paths.join(", ")}` : "Edit files"
      const output =
        completed && changes.length > 0
          ? changes
              .map((c) => {
                if (!isRecord(c)) return ""
                const p = asString(c.path) ?? "file"
                const diff = asString(c.diff)
                return diff ? `${p}\n${diff}` : p
              })
              .filter(Boolean)
              .join("\n\n")
          : undefined
      return {
        toolName: "edit",
        input: { changes },
        ...(output ? { output } : {}),
        state: {
          status,
          title,
          input: { changes },
          ...(output ? { output } : {}),
        },
      }
    }

    case "mcpToolCall": {
      const server = asString(item.server) ?? "mcp"
      const tool = asString(item.tool) ?? "call"
      const toolName = `${server}/${tool}`
      const errorMsg = isRecord(item.error) ? asString(item.error.message) : asString(item.error)
      return {
        toolName,
        input: item.arguments,
        ...(item.result !== undefined ? { output: item.result } : {}),
        state: {
          status: errorMsg ? "error" : status,
          title: toolName,
          input: item.arguments,
          ...(item.result !== undefined ? { output: item.result } : {}),
          ...(errorMsg ? { error: errorMsg } : {}),
        },
      }
    }

    case "dynamicToolCall": {
      const tool = asString(item.tool) ?? "tool"
      const failed = item.success === false
      return {
        toolName: tool,
        input: item.arguments,
        ...(item.contentItems !== undefined ? { output: item.contentItems } : {}),
        state: {
          status: failed ? "error" : status,
          title: tool,
          input: item.arguments,
          ...(item.contentItems !== undefined ? { output: item.contentItems } : {}),
        },
      }
    }

    case "collabAgentToolCall": {
      const tool = asString(item.tool) ?? "collab_agent"
      return {
        toolName: tool,
        input: {
          ...(asString(item.prompt) ? { prompt: asString(item.prompt) } : {}),
          ...(asString(item.model) ? { model: asString(item.model) } : {}),
        },
        ...(item.agentsStates !== undefined ? { output: item.agentsStates } : {}),
        state: {
          status,
          title: tool,
          ...(item.agentsStates !== undefined ? { output: item.agentsStates } : {}),
        },
      }
    }

    case "webSearch": {
      const query = asString(item.query) ?? ""
      return {
        toolName: "web_search",
        input: { query, ...(item.action !== undefined ? { action: item.action } : {}) },
        state: {
          status: completed ? "completed" : "running",
          title: query ? `Web search: ${query}` : "Web search",
          input: { query },
        },
      }
    }

    case "imageView": {
      const path = asString(item.path) ?? ""
      return {
        toolName: "image_view",
        input: { path },
        state: {
          status: completed ? "completed" : "running",
          title: path ? `View ${path}` : "View image",
          input: { path },
        },
      }
    }

    case "imageGeneration": {
      const revisedPrompt = asString(item.revisedPrompt)
      const savedPath = asString(item.savedPath)
      return {
        toolName: "image_generation",
        input: revisedPrompt ? { prompt: revisedPrompt } : undefined,
        ...(savedPath ? { output: savedPath } : {}),
        state: {
          status,
          title: "Generate image",
          ...(savedPath ? { output: savedPath } : {}),
        },
      }
    }

    default:
      return null
  }
}

function handleTextDelta(
  state: CodexSessionState,
  itemId: string | undefined,
  delta: string | undefined,
  type: "text" | "thinking",
): string[] {
  if (!delta) return []
  const assistant = ensureAssistant(state)
  const key = itemId ?? `${type}-default`
  const { part, blocks } = ensureTextPart(state, assistant.message, key, type)
  const out = [...assistant.blocks, ...blocks]
  part.content = `${part.content ?? ""}${delta}`
  out.push(partDeltaBlock(state, assistant.message.id, part, delta))
  maybeFlush(state, assistant.message.id, part, out)
  return out
}

function handleToolOutputDelta(
  state: CodexSessionState,
  itemId: string | undefined,
  delta: string | undefined,
  fallbackToolName: string,
): string[] {
  if (!itemId || !delta) return []
  const assistant = ensureAssistant(state)
  const blocks = [...assistant.blocks]
  const key = `tool:${itemId}`
  let part = state.parts.get(key)
  if (!part) {
    part = {
      id: `codex-${state.sessionShort}-${state.turnIndex}-tool-${sanitizeId(itemId)}`,
      type: "tool-invocation",
      toolName: fallbackToolName,
      callID: itemId,
      output: "",
      state: { status: "running", output: "" },
    }
    state.parts.set(key, part)
    state.itemPartKeys.set(itemId, key)
    assistant.message.parts = [...(assistant.message.parts ?? []), part]
  }
  const prev = typeof part.output === "string" ? part.output : ""
  const next = prev + delta
  part.output = next
  part.state = { ...(part.state ?? {}), status: part.state?.status ?? "running", output: next }
  blocks.push(partUpdatedBlock(state, assistant.message.id, part))
  return blocks
}

function handlePlanUpdated(state: CodexSessionState, rec: Record<string, unknown>): string[] {
  const rawPlan = Array.isArray(rec.plan) ? rec.plan : []
  const todos: Todo[] = rawPlan.flatMap((entry, idx) => {
    if (!isRecord(entry)) return []
    const content = asString(entry.step)
    if (!content) return []
    const rawStatus = asString(entry.status) ?? "pending"
    const status = rawStatus === "inProgress" ? "in_progress" : rawStatus
    return [{ id: `codex-todo-${idx + 1}`, content, status }]
  })
  state.todos = todos
  return [buildSseBlock("todo.updated", { sessionID: state.sessionId, todos })]
}

function handleTokenUsageUpdated(state: CodexSessionState, rec: Record<string, unknown>): string[] {
  const tokenUsage = isRecord(rec.tokenUsage) ? rec.tokenUsage : undefined
  if (!tokenUsage) return []
  const source = isRecord(tokenUsage.last) ? tokenUsage.last : isRecord(tokenUsage.total) ? tokenUsage.total : undefined
  if (!source) return []
  const usage: TurnUsage = {
    ...(numberFrom(source.inputTokens) !== undefined ? { input: numberFrom(source.inputTokens) } : {}),
    ...(numberFrom(source.outputTokens) !== undefined ? { output: numberFrom(source.outputTokens) } : {}),
    ...(numberFrom(source.reasoningOutputTokens) !== undefined
      ? { reasoning: numberFrom(source.reasoningOutputTokens) }
      : {}),
    ...(numberFrom(source.cachedInputTokens) !== undefined ? { cacheRead: numberFrom(source.cachedInputTokens) } : {}),
    ...(numberFrom(source.totalTokens) !== undefined ? { total: numberFrom(source.totalTokens) } : {}),
  }
  if (Object.keys(usage).length === 0) return []
  state.usage = usage
  return [sessionUpdatedBlock(state, usage)]
}

// ---------------------------------------------------------------------------
// Thread replay (thread/resume -> Message[]) + conservative history merge
// ---------------------------------------------------------------------------

export function replayThreadTurns(sessionId: string, rawTurns: unknown): Message[] {
  if (!Array.isArray(rawTurns)) return []
  const replay = createSessionState(sessionId)
  for (const rawTurn of rawTurns) {
    if (!isRecord(rawTurn) || !Array.isArray(rawTurn.items)) continue
    let startedTurn = false
    for (const rawItem of rawTurn.items) {
      if (!isRecord(rawItem)) continue
      if (rawItem.type === "userMessage") {
        const text = extractUserMessageText(rawItem.content)
        beginTurn(replay, text)
        startedTurn = true
        continue
      }
      if (!startedTurn) {
        replay.turnIndex = Math.max(replay.turnIndex, replay.allocatedTurnIndex) + 1
        replay.allocatedTurnIndex = replay.turnIndex
        replay.assistantMessageId = null
        replay.parts.clear()
        startedTurn = true
      }
      handleItemEvent(replay, rawItem, true)
    }
  }
  return getMessages(replay)
}

function extractUserMessageText(content: unknown): string {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  const chunks: string[] = []
  for (const block of content) {
    if (!isRecord(block)) continue
    if (block.type === "text" && typeof block.text === "string") {
      chunks.push(block.text)
    }
  }
  return chunks.join("\n")
}

export function mergeReplayedMessages(
  sessionShort: string,
  baseline: readonly Message[],
  replayed: readonly Message[],
): { messages: Message[]; changed: Message[]; maxTurnIndex: number } {
  const baseMax = computeMaxTurnIndex(baseline)
  if (replayed.length === 0) {
    return { messages: baseline.map(cloneMessage), changed: [], maxTurnIndex: baseMax }
  }
  if (baseline.length === 0) {
    const cloned = replayed.map(cloneMessage)
    return { messages: cloned, changed: cloned, maxTurnIndex: computeMaxTurnIndex(cloned) }
  }

  const baseTurns = groupIntoTurns(baseline)
  const replayTurns = groupIntoTurns(replayed)
  const changed: Message[] = []
  let nextTurnIndex = Math.max(baseMax, baseTurns.length)
  let baseCursor = 0
  let lastMatchedBaseIdx = -1

  // Map each replay turn to a baseline turn monotonically by normalized user
  // text (or exact message ID for assistant-only turns).
  const matchedReplayIndices = new Map<number, number>()
  for (let rIdx = 0; rIdx < replayTurns.length; rIdx++) {
    const rTurn = replayTurns[rIdx]
    const rUserText = normalizeUserText(rTurn.user)
    let foundIdx = -1
    for (let bIdx = baseCursor; bIdx < baseTurns.length; bIdx++) {
      const bTurn = baseTurns[bIdx]
      const bUserText = normalizeUserText(bTurn.user)
      if (rUserText && bUserText && rUserText === bUserText) {
        foundIdx = bIdx
        break
      }
      if (!rUserText && !bUserText && rTurn.assistant?.id && rTurn.assistant.id === bTurn.assistant?.id) {
        foundIdx = bIdx
        break
      }
    }
    if (foundIdx >= 0) {
      matchedReplayIndices.set(rIdx, foundIdx)
      baseCursor = foundIdx + 1
      lastMatchedBaseIdx = foundIdx
    }
  }

  // Conservatively enrich matched turns (partial text/thinking or non-terminal tool state).
  for (const [rIdx, bIdx] of matchedReplayIndices.entries()) {
    const bTurn = baseTurns[bIdx]
    const rTurn = replayTurns[rIdx]
    const effectiveTurnIndex = bTurn.turnIndex ?? bIdx + 1
    if (!bTurn.assistant && rTurn.assistant) {
      const filled = rekeyMessage(rTurn.assistant, sessionShort, effectiveTurnIndex)
      bTurn.assistant = filled
      changed.push(filled)
    } else if (bTurn.assistant && rTurn.assistant) {
      const merged = mergeAssistantMessage(bTurn.assistant, rTurn.assistant, sessionShort, effectiveTurnIndex)
      if (merged.changed) {
        bTurn.assistant = merged.message
        changed.push(merged.message)
      }
    }
  }

  // Append genuinely unseen trailing replay turns without duplicating baseline turns.
  const knownUserTexts = new Set(baseTurns.map((t) => normalizeUserText(t.user)).filter((v): v is string => Boolean(v)))
  const knownMessageIds = new Set(baseline.map((m) => m.id))
  const trailingStart = matchedReplayIndices.size > 0 ? Math.max(...matchedReplayIndices.keys()) + 1 : 0
  const allowUnmatchedAppend =
    matchedReplayIndices.size === 0
      ? replayTurns.length > baseTurns.length
      : lastMatchedBaseIdx === baseTurns.length - 1

  if (allowUnmatchedAppend) {
    const startIdx = matchedReplayIndices.size === 0 ? baseTurns.length : trailingStart
    for (let rIdx = startIdx; rIdx < replayTurns.length; rIdx++) {
      const rTurn = replayTurns[rIdx]
      const rUserText = normalizeUserText(rTurn.user)
      if (rUserText && knownUserTexts.has(rUserText)) continue
      if (!rTurn.user && rTurn.assistant && knownMessageIds.has(rTurn.assistant.id)) continue
      nextTurnIndex += 1
      const appendedTurn: TurnGroup = { turnIndex: nextTurnIndex }
      if (rTurn.user) {
        appendedTurn.user = rekeyMessage(rTurn.user, sessionShort, nextTurnIndex)
        changed.push(appendedTurn.user)
        if (rUserText) knownUserTexts.add(rUserText)
      }
      if (rTurn.assistant) {
        appendedTurn.assistant = rekeyMessage(rTurn.assistant, sessionShort, nextTurnIndex)
        changed.push(appendedTurn.assistant)
      }
      if (appendedTurn.user || appendedTurn.assistant) {
        baseTurns.push(appendedTurn)
      }
    }
  }

  const messages: Message[] = []
  for (const turn of baseTurns) {
    if (turn.user) messages.push(turn.user)
    if (turn.assistant) messages.push(turn.assistant)
  }
  return {
    messages,
    changed,
    maxTurnIndex: Math.max(nextTurnIndex, computeMaxTurnIndex(messages)),
  }
}

// ---------------------------------------------------------------------------
// Permissions & Interactive Questions (matching Antigravity's exact UX shape)
// ---------------------------------------------------------------------------

export type PermissionOption = {
  id: string
  label: string
  description?: string
  kind?: string
}

export type PermissionResolution = "user" | "timeout" | "aborted" | "deleted" | "restored" | "process_exit"

export type QuestionSpec = {
  question: string
  header: string
  options: Array<{ id?: string; label: string; description?: string; kind?: string }>
  multiple?: boolean
  blacklistRule?: string
}

export function startPermission(
  state: CodexSessionState,
  requestKey: string,
  question: QuestionSpec,
): { blocks: string[]; messageId: string; partId: string } {
  return startQuestionPart(state, `permission:${requestKey}`, requestKey, [question])
}

export function startUserInputQuestions(
  state: CodexSessionState,
  requestKey: string,
  questions: QuestionSpec[],
): { blocks: string[]; messageId: string; partId: string } {
  return startQuestionPart(state, `question:${requestKey}`, requestKey, questions)
}

function startQuestionPart(
  state: CodexSessionState,
  partKey: string,
  requestKey: string,
  questions: QuestionSpec[],
): { blocks: string[]; messageId: string; partId: string } {
  const assistant = ensureAssistant(state)
  const blocks = [...assistant.blocks]
  const input = { questions }
  let part = state.parts.get(partKey)
  if (!part) {
    part = {
      id: `codex-${state.sessionShort}-${state.turnIndex}-permission-${sanitizeId(requestKey)}`,
      type: "tool-invocation",
      toolName: "question",
      callID: requestKey,
      input,
      state: { status: "pending", input },
    }
    state.parts.set(partKey, part)
    assistant.message.parts = [...(assistant.message.parts ?? []), part]
  } else {
    part.input = input
    part.callID = requestKey
    part.toolName = "question"
    part.output = undefined
    part.state = { status: "pending", input }
  }
  blocks.push(partUpdatedBlock(state, assistant.message.id, part))
  return { blocks, messageId: assistant.message.id, partId: part.id ?? "" }
}

export function finishPermission(
  state: CodexSessionState,
  requestKey: string,
  outcome: Record<string, unknown>,
  resolution: PermissionResolution = "user",
  kind: "permission" | "question" = "permission",
): string[] {
  const part = state.parts.get(`${kind}:${requestKey}`) ?? state.parts.get(`permission:${requestKey}`)
  if (!part || !state.assistantMessageId) return []
  const error = asString(outcome.error)
  part.state = {
    ...(part.state ?? {}),
    status: error ? "error" : "completed",
    output: outcome,
    resolution,
    ...(error ? { error } : {}),
  }
  part.output = outcome
  return [partUpdatedBlock(state, state.assistantMessageId, part)]
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

function ensureAssistant(state: CodexSessionState): { message: Message; blocks: string[] } {
  if (state.assistantMessageId) {
    const existing = state.messages.get(state.assistantMessageId)
    if (existing) return { message: existing, blocks: [] }
  }
  if (state.turnIndex === 0) {
    state.turnIndex = 1
    state.allocatedTurnIndex = Math.max(state.allocatedTurnIndex, 1)
  }
  const id = `codex-assistant-${state.sessionShort}-${state.turnIndex}`
  state.assistantMessageId = id
  const message: Message = { id, role: "assistant", parts: [] }
  state.messages.set(id, message)
  return { message, blocks: [messageUpdatedBlock(state, message)] }
}

function ensureTextPart(
  state: CodexSessionState,
  message: Message,
  itemKey: string,
  type: "text" | "thinking",
): { part: MessagePart; blocks: string[] } {
  const key = `${type}:${itemKey}`
  const existing = state.parts.get(key)
  if (existing) return { part: existing, blocks: [] }
  const partId = `codex-${state.sessionShort}-${state.turnIndex}-${type}-${sanitizeId(itemKey)}`
  const part: MessagePart = { id: partId, type, content: "" }
  state.parts.set(key, part)
  state.itemPartKeys.set(itemKey, key)
  message.parts = [...(message.parts ?? []), part]
  state.lastFlush.set(partId, { at: Date.now(), length: 0 })
  return { part, blocks: [partUpdatedBlock(state, message.id, part)] }
}

function maybeFlush(state: CodexSessionState, messageId: string, part: MessagePart, blocks: string[]): void {
  if (!part.id) return
  const stats = state.lastFlush.get(part.id) ?? { at: 0, length: 0 }
  const length = part.content?.length ?? 0
  if (length - stats.length < TEXT_FLUSH_BYTES && Date.now() - stats.at < TEXT_FLUSH_MS) return
  blocks.push(partUpdatedBlock(state, messageId, part))
  state.lastFlush.set(part.id, { at: Date.now(), length })
}

function flushTextParts(state: CodexSessionState, blocks: string[]): void {
  if (!state.assistantMessageId) return
  for (const part of state.parts.values()) {
    if (part.type === "text" || part.type === "thinking") {
      blocks.push(partUpdatedBlock(state, state.assistantMessageId, part))
    }
  }
}

function messageUpdatedBlock(state: CodexSessionState, message: Message): string {
  const props: Record<string, unknown> = {
    sessionID: state.sessionId,
    id: message.id,
    role: message.role,
    parts: message.parts ?? [],
  }
  const model = modelInfo(state)
  if (model && message.role === "assistant") {
    props.modelID = model.modelID
    props.providerID = model.providerID
    if (model.variant) props.variant = model.variant
  }
  return buildSseBlock("message.updated", props)
}

function partUpdatedBlock(state: CodexSessionState, messageID: string, part: MessagePart): string {
  return buildSseBlock("message.part.updated", { sessionID: state.sessionId, messageID, part })
}

function partDeltaBlock(state: CodexSessionState, messageID: string, part: MessagePart, delta: string): string {
  return buildSseBlock("message.part.delta", {
    sessionID: state.sessionId,
    messageID,
    partID: part.id,
    field: "text",
    delta,
  })
}

function sessionUpdatedBlock(state: CodexSessionState, usage?: TurnUsage): string {
  const props: Record<string, unknown> = { id: state.sessionId, sessionID: state.sessionId }
  if (usage) {
    const tokens: Record<string, unknown> = {}
    if (usage.input !== undefined) tokens.input = usage.input
    if (usage.output !== undefined) tokens.output = usage.output
    if (usage.reasoning !== undefined) tokens.reasoning = usage.reasoning
    if (usage.cacheRead !== undefined || usage.cacheWrite !== undefined) {
      const cache: Record<string, number> = {}
      if (usage.cacheRead !== undefined) cache.read = usage.cacheRead
      if (usage.cacheWrite !== undefined) cache.write = usage.cacheWrite
      tokens.cache = cache
    }
    if (Object.keys(tokens).length > 0) props.tokens = tokens
  }
  const model = modelInfo(state)
  if (model) props.model = model
  if (state.mode) props.mode = state.mode
  return buildSseBlock("session.updated", props)
}

function sessionStatusBlock(state: CodexSessionState, status: "idle" | "busy", outcome?: TurnOutcome): string {
  return buildSseBlock("session.status", {
    sessionID: state.sessionId,
    status: { type: status, ...(outcome ? { outcome } : {}) },
  })
}

function modelInfo(
  state: CodexSessionState,
): { providerID: string; modelID: string; variant?: string; mode?: string } | undefined {
  if (!state.modelId) return undefined
  return {
    providerID: RUNTIME_ID,
    modelID: state.modelId,
    ...(state.thoughtLevel ? { variant: state.thoughtLevel } : {}),
    ...(state.mode ? { mode: state.mode } : {}),
  }
}

function buildSseBlock(eventType: string, properties: Record<string, unknown>): string {
  return `event: ${eventType}\ndata: ${JSON.stringify({ type: eventType, properties })}\n\n`
}

function normalizeToolStatus(raw: string | undefined, completed: boolean): string {
  switch (raw) {
    case "inProgress":
    case "in_progress":
    case "running":
      return completed ? "completed" : "running"
    case "completed":
      return "completed"
    case "failed":
    case "declined":
    case "error":
      return "error"
    default:
      return completed ? "completed" : "running"
  }
}

function stringListToText(value: unknown): string {
  if (typeof value === "string") return value
  if (!Array.isArray(value)) return ""
  return value.filter((item): item is string => typeof item === "string" && item.length > 0).join("\n")
}

type TurnGroup = {
  turnIndex?: number
  user?: Message
  assistant?: Message
}

function cloneMessage(message: Message): Message {
  return {
    ...message,
    parts: message.parts
      ? message.parts.map((part) => ({ ...part, ...(part.state ? { state: { ...part.state } } : {}) }))
      : [],
  }
}

function groupIntoTurns(messages: readonly Message[]): TurnGroup[] {
  const turns: TurnGroup[] = []
  let current: TurnGroup | null = null
  for (const raw of messages) {
    const msg = cloneMessage(raw)
    const turnIndex = extractTurnIndex(msg.id)
    if (msg.role === "user") {
      current = { turnIndex, user: msg }
      turns.push(current)
    } else if (
      current &&
      !current.assistant &&
      (turnIndex === undefined || current.turnIndex === undefined || turnIndex === current.turnIndex)
    ) {
      current.assistant = msg
      if (current.turnIndex === undefined) current.turnIndex = turnIndex
    } else {
      current = { turnIndex, assistant: msg }
      turns.push(current)
    }
  }
  return turns
}

function normalizeUserText(message: Message | undefined): string | undefined {
  if (!message) return undefined
  const text = (message.parts ?? [])
    .map((part) => part.content ?? part.text ?? "")
    .join("")
    .trim()
  return text || undefined
}

function partText(part: MessagePart): string {
  return part.content ?? part.text ?? ""
}

function isTerminalToolStatus(status: string | undefined): boolean {
  return status === "completed" || status === "failed" || status === "error"
}

function toolKey(part: MessagePart): string | undefined {
  if (part.type !== "tool-invocation" && part.type !== "tool_invocation" && part.type !== "tool") return undefined
  return part.callID ?? part.id
}

function rekeyPart(part: MessagePart, sessionShort: string, turnIndex: number, fallbackIdx: number): MessagePart {
  const cloned: MessagePart = { ...part, ...(part.state ? { state: { ...part.state } } : {}) }
  if (cloned.id) {
    const replaced = cloned.id.replace(
      new RegExp(`^codex-${sessionShort}-\\d+-`),
      `codex-${sessionShort}-${turnIndex}-`,
    )
    cloned.id = replaced === cloned.id ? `codex-${sessionShort}-${turnIndex}-part-${fallbackIdx}` : replaced
  } else {
    cloned.id = `codex-${sessionShort}-${turnIndex}-part-${fallbackIdx}`
  }
  return cloned
}

function mergeAssistantMessage(
  baseline: Message,
  replayed: Message,
  sessionShort: string,
  turnIndex: number,
): { message: Message; changed: boolean } {
  const baseParts = (baseline.parts ?? []).map((part) => ({
    ...part,
    ...(part.state ? { state: { ...part.state } } : {}),
  }))
  const replayParts = replayed.parts ?? []
  if (replayParts.length === 0) return { message: baseline, changed: false }

  let changed = false
  const usedBaseIndices = new Set<number>()
  const existingIds = new Set(baseParts.map((part) => part.id).filter(Boolean))

  for (let rIdx = 0; rIdx < replayParts.length; rIdx++) {
    const rp = replayParts[rIdx]
    const rToolKey = toolKey(rp)
    let matchIdx = -1

    if (rp.id) {
      matchIdx = baseParts.findIndex((bp, idx) => !usedBaseIndices.has(idx) && bp.id === rp.id)
    }
    if (matchIdx === -1 && rToolKey) {
      matchIdx = baseParts.findIndex((bp, idx) => !usedBaseIndices.has(idx) && toolKey(bp) === rToolKey)
    }
    if (matchIdx === -1 && (rp.type === "text" || rp.type === "thinking")) {
      const rText = partText(rp)
      matchIdx = baseParts.findIndex((bp, idx) => {
        if (usedBaseIndices.has(idx) || bp.type !== rp.type) return false
        const bText = partText(bp)
        return (
          rText === bText ||
          (bText.length > 0 && rText.startsWith(bText)) ||
          (rText.length > 0 && bText.startsWith(rText))
        )
      })
    }

    if (matchIdx >= 0) {
      usedBaseIndices.add(matchIdx)
      const bp = baseParts[matchIdx]
      if (bp.type === "text" || bp.type === "thinking") {
        const bText = partText(bp)
        const rText = partText(rp)
        if (rText.length > bText.length && rText.startsWith(bText)) {
          baseParts[matchIdx] =
            bp.content !== undefined ? { ...bp, content: rText } : { ...bp, content: rText, text: undefined }
          changed = true
        }
      } else if (rToolKey) {
        const bStatus = bp.state?.status
        const rStatus = rp.state?.status
        const hasNewOutput = rp.output !== undefined && bp.output === undefined
        const statusProgressed = !isTerminalToolStatus(bStatus) && isTerminalToolStatus(rStatus)
        if (statusProgressed || hasNewOutput) {
          baseParts[matchIdx] = {
            ...bp,
            ...(rp.toolName && !bp.toolName ? { toolName: rp.toolName } : {}),
            ...(rp.input !== undefined && bp.input === undefined ? { input: rp.input } : {}),
            ...(rp.output !== undefined ? { output: rp.output } : {}),
            state: {
              ...(bp.state ?? {}),
              ...(rp.state ?? {}),
            },
          }
          changed = true
        }
      }
    } else {
      let candidate = rekeyPart(rp, sessionShort, turnIndex, baseParts.length + 1)
      let suffix = 1
      while (candidate.id && existingIds.has(candidate.id)) {
        candidate = { ...candidate, id: `${candidate.id}-r${suffix++}` }
      }
      if (candidate.id) existingIds.add(candidate.id)
      baseParts.push(candidate)
      changed = true
    }
  }

  return changed ? { message: { ...baseline, parts: baseParts }, changed: true } : { message: baseline, changed: false }
}

function rekeyMessage(message: Message, sessionShort: string, turnIndex: number): Message {
  const rolePrefix = message.role === "user" ? "user" : "assistant"
  const id = `codex-${rolePrefix}-${sessionShort}-${turnIndex}`
  const parts = (message.parts ?? []).map((part, idx) =>
    message.role === "user" && idx === 0
      ? { ...part, id: `${id}-text` }
      : rekeyPart(part, sessionShort, turnIndex, idx + 1),
  )
  return { ...message, id, parts }
}

function sanitizeId(value: string): string {
  const cleaned = value.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 80)
  return cleaned || "item"
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined
}

function numberFrom(...values: unknown[]): number | undefined {
  for (const value of values) {
    if (typeof value === "number" && Number.isFinite(value)) return value
  }
  return undefined
}
