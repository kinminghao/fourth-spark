import type { Message, MessagePart, TurnOutcome, TurnUsage } from "../../core/runtime-types"

const RUNTIME_ID = "antigravity"
const TEXT_FLUSH_BYTES = 256
const TEXT_FLUSH_MS = 500

export type AntigravitySessionState = {
  sessionId: string
  sessionShort: string
  turnIndex: number
  segmentSeq: number
  activeSegment: { type: "text" | "thinking"; key: string } | null
  activeUserMessageId: string | null
  assistantMessageId: string | null
  messages: Map<string, Message>
  parts: Map<string, MessagePart>
  toolPartIds: Map<string, string>
  usage?: TurnUsage
  modelId?: string
  thoughtLevel?: string
  mode?: string
  permissionDenied: boolean
  lastFlush: Map<string, { at: number; length: number }>
}

export function createSessionState(sessionId: string, continueFrom?: { turnIndex: number }): AntigravitySessionState {
  return {
    sessionId,
    sessionShort: sessionId.slice(0, 8),
    turnIndex: continueFrom?.turnIndex ?? 0,
    segmentSeq: 0,
    activeSegment: null,
    activeUserMessageId: null,
    assistantMessageId: null,
    messages: new Map(),
    parts: new Map(),
    toolPartIds: new Map(),
    permissionDenied: false,
    lastFlush: new Map(),
  }
}

export function resetForReplay(state: AntigravitySessionState): void {
  state.turnIndex = 0
  state.segmentSeq = 0
  state.activeSegment = null
  state.activeUserMessageId = null
  state.assistantMessageId = null
  state.messages.clear()
  state.parts.clear()
  state.toolPartIds.clear()
  state.usage = undefined
  state.permissionDenied = false
  state.lastFlush.clear()
}

const TURN_ID_RE = /^antigravity-(?:user|assistant)-[^-]+-(\d+)$/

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

export function hydrateMessages(state: AntigravitySessionState, existing: readonly Message[]): void {
  state.messages.clear()
  state.parts.clear()
  state.toolPartIds.clear()
  state.lastFlush.clear()
  state.segmentSeq = 0
  state.activeSegment = null
  state.activeUserMessageId = null
  state.assistantMessageId = null
  state.permissionDenied = false
  for (const message of existing) {
    state.messages.set(message.id, {
      ...message,
      parts: message.parts ? message.parts.map((part) => ({ ...part })) : [],
    })
  }
  state.turnIndex = Math.max(state.turnIndex, computeMaxTurnIndex(existing))
}

export function messageToSseBlocks(state: AntigravitySessionState, message: Message): string[] {
  const blocks: string[] = [messageUpdatedBlock(state, message)]
  for (const part of message.parts ?? []) {
    if (part.id && part.type) {
      blocks.push(partUpdatedBlock(state, message.id, part))
    }
  }
  return blocks
}

export function getMessages(state: AntigravitySessionState): Message[] {
  return Array.from(state.messages.values())
}

export function applySessionConfig(state: AntigravitySessionState, result: unknown): string[] {
  if (!isRecord(result)) return []
  const models = isRecord(result.models) ? result.models : undefined
  const modes = isRecord(result.modes) ? result.modes : undefined
  const currentModel = asString(models?.currentModelId) ?? asString(result.model)
  const currentMode = asString(modes?.currentModeId) ?? asString(result.mode)
  let changed = false
  if (currentModel) {
    state.modelId = currentModel
    changed = true
  }
  if (currentMode) {
    state.mode = currentMode
    changed = true
  }
  const options = Array.isArray(result.configOptions) ? result.configOptions : []
  changed = applyConfigOptions(state, options) || changed
  return changed ? [sessionUpdatedBlock(state)] : []
}

export function beginTurn(state: AntigravitySessionState, userText: string): string[] {
  state.turnIndex += 1
  state.segmentSeq = 0
  state.activeSegment = null
  state.assistantMessageId = null
  state.parts.clear()
  state.toolPartIds.clear()
  state.usage = undefined
  state.permissionDenied = false
  state.lastFlush.clear()

  const messageId = `antigravity-user-${state.sessionShort}-${state.turnIndex}`
  state.activeUserMessageId = messageId
  const part: MessagePart = {
    id: `${messageId}-text`,
    type: "text",
    content: userText,
  }
  const message: Message = { id: messageId, role: "user", parts: [part] }
  state.messages.set(messageId, message)
  return [messageUpdatedBlock(state, message), partUpdatedBlock(state, messageId, part)]
}

function appendUserChunk(state: AntigravitySessionState, text: string): string[] {
  if (state.activeUserMessageId && state.assistantMessageId === null) {
    const existing = state.messages.get(state.activeUserMessageId)
    const part = existing?.parts?.[0]
    if (existing && part) {
      part.content = `${part.content ?? ""}${text}`
      return [partUpdatedBlock(state, existing.id, part)]
    }
  }
  return beginTurn(state, text)
}

export function updateToSseBlocks(state: AntigravitySessionState, update: Record<string, unknown>): string[] {
  const kind = asString(update.sessionUpdate)
  switch (kind) {
    case "agent_message_chunk": {
      const text = extractText(update)
      return text ? appendText(state, "text", text) : []
    }
    case "agent_thought_chunk": {
      const text = extractText(update)
      return text ? appendText(state, "thinking", text) : []
    }
    case "tool_call":
    case "tool_call_update":
      return applyToolUpdate(state, update)
    case "usage_update":
      return applyUsage(state, update)
    case "session_info_update":
      return applySessionInfo(state, update)
    case "config_option_update": {
      const options = Array.isArray(update.configOptions) ? update.configOptions : []
      return applyConfigOptions(state, options) ? [sessionUpdatedBlock(state)] : []
    }
    case "current_mode_update": {
      const mode = asString(update.currentModeId)
      if (!mode) return []
      state.mode = mode
      return [sessionUpdatedBlock(state)]
    }
    case "user_message_chunk": {
      const text = extractText(update) ?? ""
      return appendUserChunk(state, text)
    }
    default:
      return []
  }
}

export function finishTurn(state: AntigravitySessionState, result: unknown): string[] {
  const blocks: string[] = []
  flushParts(state, blocks)
  const usage = parseUsage(isRecord(result) ? result.usage : undefined) ?? state.usage
  if (usage) {
    state.usage = usage
    blocks.push(sessionUpdatedBlock(state, usage))
  }
  const stopReason = readStopReason(result)
  const outcome: TurnOutcome = state.permissionDenied ? "permission_denied" : mapStopReason(stopReason)
  blocks.push(sessionStatusBlock(state, "idle", outcome))
  blocks.push(buildSseBlock("session.idle", { sessionID: state.sessionId, outcome, stopReason }))
  return blocks
}

export function failTurn(state: AntigravitySessionState, message: string): string[] {
  const blocks: string[] = []
  flushParts(state, blocks)
  blocks.push(buildSseBlock("session.error", { sessionID: state.sessionId, message, outcome: "failed" }))
  return blocks
}

function appendText(state: AntigravitySessionState, type: "text" | "thinking", text: string): string[] {
  const assistant = ensureAssistant(state)
  const blocks = [...assistant.blocks]
  let key: string
  if (state.activeSegment?.type === type) {
    key = state.activeSegment.key
  } else {
    state.segmentSeq += 1
    // Preserve stable legacy key ("text" / "thinking") for the first segment of
    // each type in a turn, and allocate sequential keys for later segments
    // separated by tool calls or type switches so chronological order is intact.
    key = state.parts.has(type) ? `${type}-${state.segmentSeq}` : type
    state.activeSegment = { type, key }
  }
  const ensured = ensurePart(state, assistant.message, key, type)
  blocks.push(...ensured.blocks)
  const part = ensured.part
  part.content = `${part.content ?? ""}${text}`
  blocks.push(partDeltaBlock(state, assistant.message.id, part, text))
  maybeFlush(state, assistant.message.id, part, blocks)
  return blocks
}

function applyToolUpdate(state: AntigravitySessionState, update: Record<string, unknown>): string[] {
  const assistant = ensureAssistant(state)
  const blocks = [...assistant.blocks]
  state.activeSegment = null
  const toolCallId = asString(update.toolCallId) ?? asString(update.tool_call_id) ?? asString(update.id) ?? "tool"
  const key = `tool:${toolCallId}`
  let part = state.parts.get(key)
  if (!part) {
    const partId = `antigravity-${state.sessionShort}-${state.turnIndex}-tool-${sanitizeId(toolCallId)}`
    part = { id: partId, type: "tool-invocation" }
    state.parts.set(key, part)
    state.toolPartIds.set(toolCallId, partId)
    assistant.message.parts = [...(assistant.message.parts ?? []), part]
  }

  const name = asString(update.name) ?? asString(update.toolName)
  const title = asString(update.title)
  if (name) {
    part.toolName = name
  } else if (!part.toolName) {
    part.toolName = title ?? "tool"
  }
  const input = update.rawInput ?? update.args ?? update.input
  if (input !== undefined) part.input = input
  const output = update.rawOutput ?? update.output
  if (output !== undefined) part.output = output
  const status = asString(update.status)
  if (status || input !== undefined || output !== undefined || title) {
    part.state = {
      ...(part.state ?? {}),
      ...(status ? { status } : {}),
      ...(input !== undefined ? { input } : {}),
      ...(output !== undefined ? { output } : {}),
      ...(title ? { title } : {}),
    }
  }
  if (status === "failed" && isPermissionDenied(output)) {
    state.permissionDenied = true
  }
  blocks.push(partUpdatedBlock(state, assistant.message.id, part))
  return blocks
}

function applyUsage(state: AntigravitySessionState, update: Record<string, unknown>): string[] {
  const usage = parseUsage(update.usage ?? update)
  if (!usage) return []
  state.usage = usage
  return [sessionUpdatedBlock(state, usage)]
}

function applySessionInfo(state: AntigravitySessionState, update: Record<string, unknown>): string[] {
  const props: Record<string, unknown> = { id: state.sessionId, sessionID: state.sessionId }
  const title = asString(update.title) ?? asString(update.name)
  if (title) props.title = title
  const updatedAt = asString(update.updatedAt) ?? asString(update.updated_at)
  if (updatedAt) {
    const parsed = Date.parse(updatedAt)
    props.time = { updated: Number.isFinite(parsed) ? parsed : Date.now() }
  }
  if (!title && !updatedAt) return []
  return [buildSseBlock("session.updated", props)]
}

function applyConfigOptions(state: AntigravitySessionState, options: unknown[]): boolean {
  let changed = false
  for (const item of options) {
    if (!isRecord(item)) continue
    const id = asString(item.id)
    const value = asString(item.currentValue)
    if (!id || !value) continue
    if (id === "model") {
      state.modelId = value
      changed = true
    } else if (id === "thought_level") {
      state.thoughtLevel = value
      changed = true
    } else if (id === "mode") {
      state.mode = value
      changed = true
    }
  }
  return changed
}

function ensureAssistant(state: AntigravitySessionState): { message: Message; blocks: string[] } {
  state.activeUserMessageId = null
  if (state.assistantMessageId) {
    const existing = state.messages.get(state.assistantMessageId)
    if (existing) return { message: existing, blocks: [] }
  }
  if (state.turnIndex === 0) state.turnIndex = 1
  const id = `antigravity-assistant-${state.sessionShort}-${state.turnIndex}`
  state.assistantMessageId = id
  const message: Message = { id, role: "assistant", parts: [] }
  state.messages.set(id, message)
  return { message, blocks: [messageUpdatedBlock(state, message)] }
}

function ensurePart(
  state: AntigravitySessionState,
  message: Message,
  key: string,
  type: "text" | "thinking",
): { part: MessagePart; blocks: string[] } {
  const existing = state.parts.get(key)
  if (existing) return { part: existing, blocks: [] }
  const partId = `antigravity-${state.sessionShort}-${state.turnIndex}-${key}`
  const part: MessagePart = {
    id: partId,
    type,
    content: "",
  }
  state.parts.set(key, part)
  message.parts = [...(message.parts ?? []), part]
  state.lastFlush.set(partId, { at: Date.now(), length: 0 })
  return { part, blocks: [partUpdatedBlock(state, message.id, part)] }
}

function maybeFlush(state: AntigravitySessionState, messageId: string, part: MessagePart, blocks: string[]): void {
  if (!part.id) return
  const stats = state.lastFlush.get(part.id) ?? { at: 0, length: 0 }
  const length = part.content?.length ?? 0
  if (length - stats.length < TEXT_FLUSH_BYTES && Date.now() - stats.at < TEXT_FLUSH_MS) return
  blocks.push(partUpdatedBlock(state, messageId, part))
  state.lastFlush.set(part.id, { at: Date.now(), length })
}

function flushParts(state: AntigravitySessionState, blocks: string[]): void {
  if (!state.assistantMessageId) return
  for (const part of state.parts.values()) {
    if (part.type === "text" || part.type === "thinking") {
      blocks.push(partUpdatedBlock(state, state.assistantMessageId, part))
    }
  }
}

function messageUpdatedBlock(state: AntigravitySessionState, message: Message): string {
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

function partUpdatedBlock(state: AntigravitySessionState, messageID: string, part: MessagePart): string {
  return buildSseBlock("message.part.updated", { sessionID: state.sessionId, messageID, part })
}

function partDeltaBlock(state: AntigravitySessionState, messageID: string, part: MessagePart, delta: string): string {
  return buildSseBlock("message.part.delta", {
    sessionID: state.sessionId,
    messageID,
    partID: part.id,
    field: "text",
    delta,
  })
}

export type PermissionOption = {
  optionId: string
  name?: string
  description?: string
  kind?: string
}

export type PermissionResolution = "user" | "timeout" | "aborted" | "deleted" | "restored" | "process_exit"

export function startPermission(
  state: AntigravitySessionState,
  requestId: string,
  toolCall: Record<string, unknown> | undefined,
  options: PermissionOption[],
): {
  blocks: string[]
  messageId: string
  partId: string
  question: {
    question: string
    header: string
    options: Array<{ id: string; label: string; description?: string; kind?: string }>
    multiple: boolean
  }
} {
  const assistant = ensureAssistant(state)
  const blocks = [...assistant.blocks]
  state.activeSegment = null
  const key = `permission:${requestId}`
  const question = buildPermissionQuestion(toolCall, options)
  const input = { questions: [question] }
  let part = state.parts.get(key)
  if (!part) {
    part = {
      id: `antigravity-${state.sessionShort}-${state.turnIndex}-permission-${sanitizeId(requestId)}`,
      type: "tool-invocation",
      toolName: "question",
      callID: requestId,
      input,
      state: { status: "pending", input },
    }
    state.parts.set(key, part)
    assistant.message.parts = [...(assistant.message.parts ?? []), part]
  } else {
    part.input = input
    part.callID = requestId
    part.toolName = "question"
    part.output = undefined
    part.state = { status: "pending", input }
  }
  blocks.push(partUpdatedBlock(state, assistant.message.id, part))
  return { blocks, messageId: assistant.message.id, partId: part.id ?? "", question }
}

export function finishPermission(
  state: AntigravitySessionState,
  requestId: string,
  outcome: Record<string, unknown>,
  resolution: PermissionResolution = "user",
): string[] {
  const part = state.parts.get(`permission:${requestId}`)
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

function buildPermissionQuestion(
  toolCall: Record<string, unknown> | undefined,
  options: PermissionOption[],
): {
  question: string
  header: string
  options: Array<{ id: string; label: string; description?: string; kind?: string }>
  multiple: boolean
} {
  const toolName = asString(toolCall?.name) ?? asString(toolCall?.title) ?? "tool"
  const title = asString(toolCall?.title)
  return {
    question: title ? `Allow ${toolName}: ${title}?` : `Allow ${toolName}?`,
    header: "Permission",
    options: options.map((option) => ({
      id: option.optionId,
      label: option.name ?? option.optionId,
      ...(option.description ? { description: option.description } : {}),
      ...(option.kind ? { kind: option.kind } : {}),
    })),
    multiple: false,
  }
}

function sessionUpdatedBlock(state: AntigravitySessionState, usage?: TurnUsage): string {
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

function sessionStatusBlock(state: AntigravitySessionState, status: "idle" | "busy", outcome?: TurnOutcome): string {
  return buildSseBlock("session.status", {
    sessionID: state.sessionId,
    status: { type: status, ...(outcome ? { outcome } : {}) },
  })
}

function modelInfo(
  state: AntigravitySessionState,
): { providerID: string; modelID: string; variant?: string } | undefined {
  if (!state.modelId) return undefined
  return {
    providerID: RUNTIME_ID,
    modelID: state.modelId,
    ...(state.thoughtLevel ? { variant: state.thoughtLevel } : {}),
  }
}

function parseUsage(value: unknown): TurnUsage | undefined {
  if (!isRecord(value)) return undefined
  const source = isRecord(value.usage) ? value.usage : value
  const input = numberFrom(source.inputTokens, source.input_tokens, source.input)
  const output = numberFrom(source.outputTokens, source.output_tokens, source.output)
  const reasoning = numberFrom(source.thoughtTokens, source.thought_tokens, source.reasoning)
  const cacheRead = numberFrom(source.cachedReadTokens, source.cached_read_tokens, source.cacheRead)
  const cacheWrite = numberFrom(source.cachedWriteTokens, source.cached_write_tokens, source.cacheWrite)
  const total = numberFrom(source.totalTokens, source.total_tokens, source.total)
  if (
    input === undefined &&
    output === undefined &&
    reasoning === undefined &&
    cacheRead === undefined &&
    cacheWrite === undefined &&
    total === undefined
  ) {
    return undefined
  }
  return {
    ...(input !== undefined ? { input } : {}),
    ...(output !== undefined ? { output } : {}),
    ...(reasoning !== undefined ? { reasoning } : {}),
    ...(cacheRead !== undefined ? { cacheRead } : {}),
    ...(cacheWrite !== undefined ? { cacheWrite } : {}),
    ...(total !== undefined ? { total } : {}),
  }
}

function extractText(update: Record<string, unknown>): string | undefined {
  const content = update.content
  if (isRecord(content) && typeof content.text === "string") return content.text
  if (Array.isArray(content)) {
    const text = content
      .map((item) => (isRecord(item) && typeof item.text === "string" ? item.text : ""))
      .filter(Boolean)
      .join("")
    return text || undefined
  }
  return asString(update.text) ?? asString(update.delta)
}

function isPermissionDenied(output: unknown): boolean {
  if (typeof output === "string") {
    return /permission.*denied|user denied permission/i.test(output)
  }
  if (isRecord(output)) {
    return /permission.*denied|user denied permission/i.test(JSON.stringify(output))
  }
  return false
}

function readStopReason(result: unknown): string | undefined {
  if (!isRecord(result)) return undefined
  return asString(result.stopReason) ?? asString(result.stop_reason)
}

function mapStopReason(reason: string | undefined): TurnOutcome {
  switch (reason) {
    case "end_turn":
      return "completed"
    case "max_tokens":
    case "max_turn_requests":
      return "truncated"
    case "cancelled":
      return "cancelled"
    case "refusal":
      return "permission_denied"
    default:
      return "unknown"
  }
}

function buildSseBlock(eventType: string, properties: Record<string, unknown>): string {
  return `event: ${eventType}\ndata: ${JSON.stringify({ type: eventType, properties })}\n\n`
}

function sanitizeId(value: string): string {
  const cleaned = value.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 80)
  return cleaned || "tool"
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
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
