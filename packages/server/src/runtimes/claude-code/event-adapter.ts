import type {
  Message,
  MessagePart,
  PromptFile,
  SessionConfig,
  Todo,
  TurnOutcome,
  TurnUsage,
} from "../../core/runtime-types"

const RUNTIME_ID = "claude-code"
const TEXT_FLUSH_BYTES = 256
const TEXT_FLUSH_MS = 500

export type ClaudeSessionState = {
  sessionId: string
  sessionShort: string
  turnIndex: number
  allocatedTurnIndex: number
  segmentSeq: number
  activeSegment: { type: "text" | "thinking"; key: string } | null
  assistantMessageId: string | null
  messages: Map<string, Message>
  parts: Map<string, MessagePart>
  toolUsePartKeys: Map<string, string>
  streamBlockKeys: Map<number, { key: string; type: "text" | "thinking" }>
  lastStreamKeyByType: { text?: string; thinking?: string }
  todos: Todo[]
  usage?: TurnUsage
  costUsd?: number
  modelId?: string
  resolvedModelId?: string
  thoughtLevel?: string
  mode?: string
  permissionDenied: boolean
  lastFlush: Map<string, { at: number; length: number }>
}

export function createSessionState(sessionId: string, continueFrom?: { turnIndex: number }): ClaudeSessionState {
  const initialTurn = continueFrom?.turnIndex ?? 0
  return {
    sessionId,
    sessionShort: sessionId.slice(0, 8),
    turnIndex: initialTurn,
    allocatedTurnIndex: initialTurn,
    segmentSeq: 0,
    activeSegment: null,
    assistantMessageId: null,
    messages: new Map(),
    parts: new Map(),
    toolUsePartKeys: new Map(),
    streamBlockKeys: new Map(),
    lastStreamKeyByType: {},
    todos: [],
    permissionDenied: false,
    lastFlush: new Map(),
  }
}

const TURN_ID_RE = /^claude-(?:user|assistant)-[^-]+-(\d+)$/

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

export function hydrateMessages(state: ClaudeSessionState, existing: readonly Message[]): void {
  state.messages.clear()
  state.parts.clear()
  state.toolUsePartKeys.clear()
  state.streamBlockKeys.clear()
  state.lastStreamKeyByType = {}
  state.lastFlush.clear()
  state.segmentSeq = 0
  state.activeSegment = null
  state.assistantMessageId = null
  state.permissionDenied = false
  for (const message of existing) {
    state.messages.set(message.id, cloneMessage(message))
  }
  state.turnIndex = Math.max(state.turnIndex, computeMaxTurnIndex(existing))
  state.allocatedTurnIndex = Math.max(state.allocatedTurnIndex, state.turnIndex)
}

export function getMessages(state: ClaudeSessionState): Message[] {
  return Array.from(state.messages.values())
}

export function messageToSseBlocks(state: ClaudeSessionState, message: Message): string[] {
  const blocks: string[] = [messageUpdatedBlock(state, message)]
  for (const part of message.parts ?? []) {
    if (part.id && part.type) {
      blocks.push(partUpdatedBlock(state, message.id, part))
    }
  }
  return blocks
}

// ---------------------------------------------------------------------------
// Turn lifecycle
// ---------------------------------------------------------------------------

export function beginTurn(
  state: ClaudeSessionState,
  content: string,
  files?: PromptFile[],
): { blocks: string[]; userMessageId: string; turnIndex: number } {
  const nextTurn = Math.max(state.turnIndex, state.allocatedTurnIndex) + 1
  state.turnIndex = nextTurn
  state.allocatedTurnIndex = nextTurn
  resetTurnStreaming(state)

  const { userMessage, blocks } = buildUserMessage(state, nextTurn, content, files)
  blocks.push(sessionStatusBlock(state, "busy"))
  return { blocks, userMessageId: userMessage.id, turnIndex: nextTurn }
}

export function enqueueUserMessage(
  state: ClaudeSessionState,
  content: string,
  files?: PromptFile[],
): { blocks: string[]; userMessageId: string; turnIndex: number } {
  const nextTurn = Math.max(state.turnIndex, state.allocatedTurnIndex) + 1
  state.allocatedTurnIndex = nextTurn
  const { userMessage, blocks } = buildUserMessage(state, nextTurn, content, files)
  return { blocks, userMessageId: userMessage.id, turnIndex: nextTurn }
}

export function beginQueuedTurn(state: ClaudeSessionState, turnIndex: number): void {
  state.turnIndex = turnIndex
  state.allocatedTurnIndex = Math.max(state.allocatedTurnIndex, turnIndex)
  resetTurnStreaming(state)
}

function resetTurnStreaming(state: ClaudeSessionState): void {
  state.segmentSeq = 0
  state.activeSegment = null
  state.assistantMessageId = null
  state.parts.clear()
  state.toolUsePartKeys.clear()
  state.streamBlockKeys.clear()
  state.lastStreamKeyByType = {}
  state.lastFlush.clear()
  state.usage = undefined
  state.costUsd = undefined
  state.permissionDenied = false
}

function buildUserMessage(
  state: ClaudeSessionState,
  turnIndex: number,
  content: string,
  files?: PromptFile[],
): { userMessage: Message; blocks: string[] } {
  const id = `claude-user-${state.sessionShort}-${turnIndex}`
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
  state: ClaudeSessionState,
  outcome: TurnOutcome,
  options: { emitIdle?: boolean } = {},
): string[] {
  const blocks: string[] = []
  flushTextParts(state, blocks)
  if (state.usage || state.costUsd !== undefined) {
    blocks.push(sessionUpdatedBlock(state, state.usage, state.costUsd))
  }
  if (options.emitIdle !== false) {
    blocks.push(sessionStatusBlock(state, "idle", outcome))
    blocks.push(buildSseBlock("session.idle", { sessionID: state.sessionId, outcome }))
  }
  return blocks
}

export function failTurn(state: ClaudeSessionState, message: string): string[] {
  const blocks: string[] = []
  flushTextParts(state, blocks)
  blocks.push(buildSseBlock("session.error", { sessionID: state.sessionId, message, outcome: "failed" }))
  return blocks
}

export function applySessionConfig(state: ClaudeSessionState, config: SessionConfig): string[] {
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
  return changed ? [sessionUpdatedBlock(state)] : []
}

// ---------------------------------------------------------------------------
// Claude NDJSON event -> SSE blocks
// ---------------------------------------------------------------------------

export function claudeEventToSseBlocks(state: ClaudeSessionState, event: Record<string, unknown>): string[] {
  const type = asString(event.type)
  if (!type) return []

  switch (type) {
    case "system": {
      if (event.subtype === "init") {
        const model = asString(event.model)
        if (model) {
          state.resolvedModelId = model
          if (!state.modelId) state.modelId = model
        }
      }
      return []
    }
    case "stream_event":
      return handleStreamEvent(state, isRecord(event.event) ? event.event : undefined)
    case "assistant":
      return handleAssistantEvent(state, event)
    case "user":
      return handleUserToolResults(state, event)
    case "result":
      return handleResultMetrics(state, event)
    default:
      return []
  }
}

export function mapResultToOutcome(
  event: Record<string, unknown>,
  permissionDenied: boolean,
): {
  outcome: TurnOutcome
  errorMessage?: string
} {
  const subtype = asString(event.subtype)
  const isError = event.is_error === true
  if (subtype === "interrupted" || subtype === "cancelled") {
    return { outcome: "cancelled" }
  }
  if (permissionDenied) {
    return { outcome: "permission_denied" }
  }
  if (subtype === "error_max_turns" || subtype === "error_max_budget_usd") {
    return { outcome: "truncated" }
  }
  if (isError || subtype?.startsWith("error")) {
    const errors = Array.isArray(event.errors)
      ? event.errors.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
      : []
    const msg = asString(event.result) ?? errors.join("; ") ?? `Claude Code turn failed (${subtype ?? "error"})`
    return { outcome: "failed", errorMessage: msg }
  }
  return { outcome: "completed" }
}

function handleStreamEvent(state: ClaudeSessionState, raw: Record<string, unknown> | undefined): string[] {
  if (!raw) return []
  const evType = asString(raw.type)
  const index = typeof raw.index === "number" ? raw.index : undefined

  if (evType === "message_start") {
    state.streamBlockKeys.clear()
    state.lastStreamKeyByType = {}
    return []
  }

  if (evType === "content_block_start" && index !== undefined && isRecord(raw.content_block)) {
    const blockType = asString(raw.content_block.type)
    if (blockType === "text" || blockType === "thinking") {
      const assistant = ensureAssistant(state)
      const key = allocateSegmentKey(state, blockType)
      state.streamBlockKeys.set(index, { key, type: blockType })
      state.lastStreamKeyByType[blockType] = key
      const ensured = ensureTextPart(state, assistant.message, key, blockType)
      return [...assistant.blocks, ...ensured.blocks]
    }
    return []
  }

  if (evType === "content_block_delta" && index !== undefined && isRecord(raw.delta)) {
    const deltaType = asString(raw.delta.type)
    if (deltaType === "text_delta" || deltaType === "thinking_delta") {
      const delta = deltaType === "text_delta" ? asString(raw.delta.text) : asString(raw.delta.thinking)
      if (!delta) return []
      const partType: "text" | "thinking" = deltaType === "text_delta" ? "text" : "thinking"
      const assistant = ensureAssistant(state)
      const existingEntry = state.streamBlockKeys.get(index)
      let key = existingEntry?.type === partType ? existingEntry.key : undefined
      if (!key) {
        key = allocateSegmentKey(state, partType)
        state.streamBlockKeys.set(index, { key, type: partType })
      }
      state.lastStreamKeyByType[partType] = key
      const ensured = ensureTextPart(state, assistant.message, key, partType)
      const out = [...assistant.blocks, ...ensured.blocks]
      ensured.part.content = `${ensured.part.content ?? ""}${delta}`
      out.push(partDeltaBlock(state, assistant.message.id, ensured.part, delta))
      maybeFlush(state, assistant.message.id, ensured.part, out)
      return out
    }
  }

  return []
}

function handleAssistantEvent(state: ClaudeSessionState, event: Record<string, unknown>): string[] {
  const msg = isRecord(event.message) ? event.message : undefined
  if (!msg) return []
  const model = asString(msg.model)
  if (model) {
    state.resolvedModelId = model
    if (!state.modelId) state.modelId = model
  }
  const content = Array.isArray(msg.content) ? msg.content : []
  if (content.length === 0) return []

  const assistant = ensureAssistant(state)
  const blocks: string[] = [...assistant.blocks]

  for (let i = 0; i < content.length; i++) {
    const block = isRecord(content[i]) ? content[i] : null
    if (!block) continue
    const blockType = asString(block.type)

    if (blockType === "text" || blockType === "thinking") {
      const text = blockType === "text" ? (asString(block.text) ?? "") : (asString(block.thinking) ?? "")
      if (!text) continue
      const streamEntry = state.streamBlockKeys.get(i)
      const matchedStreamKey = streamEntry?.type === blockType ? streamEntry.key : state.lastStreamKeyByType[blockType]
      const key = matchedStreamKey ?? allocateSegmentKey(state, blockType)
      const ensured = ensureTextPart(state, assistant.message, key, blockType)
      blocks.push(...ensured.blocks)
      if (text.length >= (ensured.part.content?.length ?? 0) && text !== ensured.part.content) {
        ensured.part.content = text
        blocks.push(partUpdatedBlock(state, assistant.message.id, ensured.part))
      }
    } else if (blockType === "tool_use") {
      state.activeSegment = null
      state.lastStreamKeyByType = {}
      const toolId = asString(block.id) ?? `tool-${state.parts.size + 1}`
      const toolName = asString(block.name) ?? "tool"
      const input = block.input
      const key = `tool:${toolId}`
      let part = state.parts.get(key)
      const title = deriveToolTitle(toolName, input)
      if (!part) {
        part = {
          id: `claude-${state.sessionShort}-${state.turnIndex}-tool-${sanitizeId(toolId)}`,
          type: "tool-invocation",
          toolName,
          callID: toolId,
          input,
          state: { status: "running", title, input },
        }
        state.parts.set(key, part)
        state.toolUsePartKeys.set(toolId, key)
        assistant.message.parts = [...(assistant.message.parts ?? []), part]
      } else {
        part.toolName = toolName
        part.input = input
        part.state = { ...(part.state ?? {}), title, input }
      }
      blocks.push(partUpdatedBlock(state, assistant.message.id, part))

      // Extract todos from TodoWrite tool invocations
      if (toolName === "TodoWrite" && isRecord(input) && Array.isArray(input.todos)) {
        const nextTodos = parseTodoWriteInput(input.todos)
        state.todos = nextTodos
        blocks.push(buildSseBlock("todo.updated", { sessionID: state.sessionId, todos: nextTodos }))
      }
    }
  }

  return blocks
}

function handleUserToolResults(state: ClaudeSessionState, event: Record<string, unknown>): string[] {
  const msg = isRecord(event.message) ? event.message : undefined
  const content = msg && Array.isArray(msg.content) ? msg.content : []
  if (content.length === 0 || !state.assistantMessageId) return []

  const blocks: string[] = []
  for (const raw of content) {
    if (!isRecord(raw) || raw.type !== "tool_result") continue
    const toolUseId = asString(raw.tool_use_id)
    if (!toolUseId) continue
    const key = state.toolUsePartKeys.get(toolUseId) ?? `tool:${toolUseId}`
    const part = state.parts.get(key)
    if (!part) continue
    const isError = raw.is_error === true
    const output = extractToolResultOutput(raw.content)
    part.output = output
    part.state = {
      ...(part.state ?? {}),
      status: isError ? "error" : "completed",
      output,
      ...(isError && typeof output === "string" ? { error: output } : {}),
    }
    blocks.push(partUpdatedBlock(state, state.assistantMessageId, part))
  }
  return blocks
}

function handleResultMetrics(state: ClaudeSessionState, event: Record<string, unknown>): string[] {
  const usageRec = isRecord(event.usage) ? event.usage : undefined
  if (usageRec) {
    const input = numberFrom(usageRec.input_tokens)
    const output = numberFrom(usageRec.output_tokens)
    const cacheRead = numberFrom(usageRec.cache_read_input_tokens)
    const cacheWrite = numberFrom(usageRec.cache_creation_input_tokens)
    const total =
      input !== undefined || output !== undefined
        ? (input ?? 0) + (output ?? 0) + (cacheRead ?? 0) + (cacheWrite ?? 0)
        : undefined
    const usage: TurnUsage = {
      ...(input !== undefined ? { input } : {}),
      ...(output !== undefined ? { output } : {}),
      ...(cacheRead !== undefined ? { cacheRead } : {}),
      ...(cacheWrite !== undefined ? { cacheWrite } : {}),
      ...(total !== undefined ? { total } : {}),
    }
    if (Object.keys(usage).length > 0) state.usage = usage
  }
  const cost = numberFrom(event.total_cost_usd)
  if (cost !== undefined && cost > 0) state.costUsd = cost
  if (state.usage || state.costUsd !== undefined) {
    return [sessionUpdatedBlock(state, state.usage, state.costUsd)]
  }
  return []
}

// ---------------------------------------------------------------------------
// Permissions & Interactive Questions (matching Antigravity & Codex exact shape)
// ---------------------------------------------------------------------------

export type PermissionResolution = "user" | "timeout" | "aborted" | "deleted" | "restored" | "process_exit"

export type QuestionSpec = {
  question: string
  header: string
  options: Array<{ id?: string; label: string; description?: string; kind?: string }>
  multiple?: boolean
  blacklistRule?: string
}

export function startPermission(
  state: ClaudeSessionState,
  requestKey: string,
  question: QuestionSpec,
): { blocks: string[]; messageId: string; partId: string } {
  return startQuestionPart(state, `permission:${requestKey}`, requestKey, [question])
}

export function startUserInputQuestions(
  state: ClaudeSessionState,
  requestKey: string,
  questions: QuestionSpec[],
): { blocks: string[]; messageId: string; partId: string } {
  return startQuestionPart(state, `question:${requestKey}`, requestKey, questions)
}

function startQuestionPart(
  state: ClaudeSessionState,
  partKey: string,
  requestKey: string,
  questions: QuestionSpec[],
): { blocks: string[]; messageId: string; partId: string } {
  const assistant = ensureAssistant(state)
  const blocks = [...assistant.blocks]
  state.activeSegment = null
  const input = { questions }
  let part = state.parts.get(partKey)
  if (!part) {
    part = {
      id: `claude-${state.sessionShort}-${state.turnIndex}-permission-${sanitizeId(requestKey)}`,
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
  state: ClaudeSessionState,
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

function ensureAssistant(state: ClaudeSessionState): { message: Message; blocks: string[] } {
  if (state.assistantMessageId) {
    const existing = state.messages.get(state.assistantMessageId)
    if (existing) return { message: existing, blocks: [] }
  }
  if (state.turnIndex === 0) {
    state.turnIndex = 1
    state.allocatedTurnIndex = Math.max(state.allocatedTurnIndex, 1)
  }
  const id = `claude-assistant-${state.sessionShort}-${state.turnIndex}`
  state.assistantMessageId = id
  const message: Message = { id, role: "assistant", parts: [] }
  state.messages.set(id, message)
  return { message, blocks: [messageUpdatedBlock(state, message)] }
}

function allocateSegmentKey(state: ClaudeSessionState, type: "text" | "thinking"): string {
  if (state.activeSegment?.type === type) return state.activeSegment.key
  state.segmentSeq += 1
  const key = state.parts.has(`${type}:base`) ? `${type}:${state.segmentSeq}` : `${type}:base`
  state.activeSegment = { type, key }
  return key
}

function ensureTextPart(
  state: ClaudeSessionState,
  message: Message,
  key: string,
  type: "text" | "thinking",
): { part: MessagePart; blocks: string[] } {
  const existing = state.parts.get(key)
  if (existing) return { part: existing, blocks: [] }
  const partId = `claude-${state.sessionShort}-${state.turnIndex}-${sanitizeId(key)}`
  const part: MessagePart = { id: partId, type, content: "" }
  state.parts.set(key, part)
  message.parts = [...(message.parts ?? []), part]
  state.lastFlush.set(partId, { at: Date.now(), length: 0 })
  return { part, blocks: [partUpdatedBlock(state, message.id, part)] }
}

function maybeFlush(state: ClaudeSessionState, messageId: string, part: MessagePart, blocks: string[]): void {
  if (!part.id) return
  const stats = state.lastFlush.get(part.id) ?? { at: 0, length: 0 }
  const length = part.content?.length ?? 0
  if (length - stats.length < TEXT_FLUSH_BYTES && Date.now() - stats.at < TEXT_FLUSH_MS) return
  blocks.push(partUpdatedBlock(state, messageId, part))
  state.lastFlush.set(part.id, { at: Date.now(), length })
}

function flushTextParts(state: ClaudeSessionState, blocks: string[]): void {
  if (!state.assistantMessageId) return
  for (const part of state.parts.values()) {
    if (part.type === "text" || part.type === "thinking") {
      blocks.push(partUpdatedBlock(state, state.assistantMessageId, part))
    }
  }
}

function messageUpdatedBlock(state: ClaudeSessionState, message: Message): string {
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

function partUpdatedBlock(state: ClaudeSessionState, messageID: string, part: MessagePart): string {
  return buildSseBlock("message.part.updated", { sessionID: state.sessionId, messageID, part })
}

function partDeltaBlock(state: ClaudeSessionState, messageID: string, part: MessagePart, delta: string): string {
  return buildSseBlock("message.part.delta", {
    sessionID: state.sessionId,
    messageID,
    partID: part.id,
    field: "text",
    delta,
  })
}

function sessionUpdatedBlock(state: ClaudeSessionState, usage?: TurnUsage, costUsd?: number): string {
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
  if (costUsd !== undefined) props.cost = costUsd
  const model = modelInfo(state)
  if (model) props.model = model
  if (state.mode) props.mode = state.mode
  return buildSseBlock("session.updated", props)
}

function sessionStatusBlock(state: ClaudeSessionState, status: "idle" | "busy", outcome?: TurnOutcome): string {
  return buildSseBlock("session.status", {
    sessionID: state.sessionId,
    status: { type: status, ...(outcome ? { outcome } : {}) },
  })
}

function modelInfo(
  state: ClaudeSessionState,
): { providerID: string; modelID: string; variant?: string; mode?: string } | undefined {
  if (!state.modelId) return undefined
  return {
    providerID: RUNTIME_ID,
    modelID: state.modelId,
    ...(state.thoughtLevel ? { variant: state.thoughtLevel } : {}),
    ...(state.mode ? { mode: state.mode } : {}),
  }
}

function deriveToolTitle(toolName: string, input: unknown): string {
  if (isRecord(input)) {
    const cmd = asString(input.command)
    if (cmd) return cmd
    const filePath = asString(input.file_path) ?? asString(input.path)
    if (filePath) return `${toolName} ${filePath}`
    const pattern = asString(input.pattern)
    if (pattern) return `${toolName} ${pattern}`
    const query = asString(input.query)
    if (query) return `${toolName}: ${query}`
  }
  return toolName
}

function extractToolResultOutput(content: unknown): unknown {
  if (typeof content === "string") return content
  if (Array.isArray(content)) {
    const texts = content
      .map((item) => (isRecord(item) && typeof item.text === "string" ? item.text : ""))
      .filter(Boolean)
    if (texts.length > 0) return texts.join("\n")
  }
  return content
}

function parseTodoWriteInput(items: unknown[]): Todo[] {
  const todos: Todo[] = []
  for (let i = 0; i < items.length; i++) {
    const rec = items[i]
    if (!isRecord(rec)) continue
    const content = asString(rec.content) ?? asString(rec.subject)
    if (!content) continue
    const priority = asString(rec.priority)
    todos.push({
      id: `claude-todo-${i + 1}`,
      content,
      status: asString(rec.status) ?? "pending",
      ...(priority ? { priority } : {}),
    })
  }
  return todos
}

function buildSseBlock(eventType: string, properties: Record<string, unknown>): string {
  return `event: ${eventType}\ndata: ${JSON.stringify({ type: eventType, properties })}\n\n`
}

function cloneMessage(message: Message): Message {
  return {
    ...message,
    parts: message.parts
      ? message.parts.map((part) => ({ ...part, ...(part.state ? { state: { ...part.state } } : {}) }))
      : [],
  }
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
