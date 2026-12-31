import type { Message, MessagePart, PromptFile, Todo, TurnOutcome, TurnUsage } from "../../core/runtime-types"
import { ALLOW_AND_PERSIST_OPTION_ID, ALLOW_AND_PERSIST_OPTION_LABEL, type DerivedPermissionRules } from "./permissions"

const RUNTIME_ID = "antigravity"
const TEXT_FLUSH_BYTES = 256
const TEXT_FLUSH_MS = 500

export type AntigravitySessionState = {
  sessionId: string
  sessionShort: string
  turnIndex: number
  allocatedTurnIndex: number
  segmentSeq: number
  activeSegment: { type: "text" | "thinking"; key: string } | null
  activeUserMessageId: string | null
  assistantMessageId: string | null
  messages: Map<string, Message>
  parts: Map<string, MessagePart>
  toolPartIds: Map<string, string>
  todos: Todo[]
  usage?: TurnUsage
  modelId?: string
  thoughtLevel?: string
  mode?: string
  permissionDenied: boolean
  lastFlush: Map<string, { at: number; length: number }>
}

export function createSessionState(sessionId: string, continueFrom?: { turnIndex: number }): AntigravitySessionState {
  const initialTurn = continueFrom?.turnIndex ?? 0
  return {
    sessionId,
    sessionShort: sessionId.slice(0, 8),
    turnIndex: initialTurn,
    allocatedTurnIndex: initialTurn,
    segmentSeq: 0,
    activeSegment: null,
    activeUserMessageId: null,
    assistantMessageId: null,
    messages: new Map(),
    parts: new Map(),
    toolPartIds: new Map(),
    todos: [],
    permissionDenied: false,
    lastFlush: new Map(),
  }
}

export function resetForReplay(state: AntigravitySessionState): void {
  state.turnIndex = 0
  state.allocatedTurnIndex = 0
  state.segmentSeq = 0
  state.activeSegment = null
  state.activeUserMessageId = null
  state.assistantMessageId = null
  state.messages.clear()
  state.parts.clear()
  state.toolPartIds.clear()
  state.todos = []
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

export function parseAntigravityStepsToTodos(rawItems: unknown): Todo[] {
  if (!Array.isArray(rawItems)) return []
  const todos: Todo[] = []
  for (let idx = 0; idx < rawItems.length; idx++) {
    const item = rawItems[idx]
    if (!isRecord(item)) continue
    const content = asString(item.title)?.trim() || asString(item.content)?.trim() || asString(item.step)?.trim()
    if (!content) continue
    const rawStatus = (asString(item.status) ?? "pending").trim().toLowerCase()
    const status =
      rawStatus === "done" || rawStatus === "completed"
        ? "completed"
        : rawStatus === "in_progress" || rawStatus === "inprogress" || rawStatus === "running"
          ? "in_progress"
          : rawStatus === "skipped" || rawStatus === "failed" || rawStatus === "cancelled" || rawStatus === "canceled"
            ? "cancelled"
            : "pending"
    const priority = asString(item.priority)?.trim() || "medium"
    todos.push({
      id: asString(item.id)?.trim() || `antigravity-todo-${idx + 1}`,
      content,
      status,
      priority,
    })
  }
  return todos
}

function extractTodosFromToolInput(toolName: string | undefined, input: unknown): Todo[] | null {
  if (!toolName || !isRecord(input)) return null
  const normalized = toolName.trim().toLowerCase()
  if (normalized === "update_steps" && Array.isArray(input.steps)) {
    const parsed = parseAntigravityStepsToTodos(input.steps)
    return parsed.length > 0 ? parsed : null
  }
  if (normalized === "todowrite" && Array.isArray(input.todos)) {
    const parsed = parseAntigravityStepsToTodos(input.todos)
    return parsed.length > 0 ? parsed : null
  }
  return null
}

export function hydrateMessages(state: AntigravitySessionState, existing: readonly Message[]): void {
  state.messages.clear()
  state.parts.clear()
  state.toolPartIds.clear()
  state.todos = []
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
    for (const part of message.parts ?? []) {
      const toolName = part.toolName ?? part.tool
      const input = part.input ?? part.state?.input
      const extracted = extractTodosFromToolInput(toolName, input)
      if (extracted) state.todos = extracted
    }
  }
  state.turnIndex = Math.max(state.turnIndex, computeMaxTurnIndex(existing))
  state.allocatedTurnIndex = Math.max(state.allocatedTurnIndex, state.turnIndex)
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

function normalizeUserText(message: Message | undefined): string | undefined {
  if (!message) return undefined
  const text = (message.parts ?? [])
    .map((part) => part.content ?? part.text ?? "")
    .join("")
    .trim()
  return text || undefined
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
      new RegExp(`^antigravity-${sessionShort}-\\d+-`),
      `antigravity-${sessionShort}-${turnIndex}-`,
    )
    cloned.id = replaced === cloned.id ? `antigravity-${sessionShort}-${turnIndex}-part-${fallbackIdx}` : replaced
  } else {
    cloned.id = `antigravity-${sessionShort}-${turnIndex}-part-${fallbackIdx}`
  }
  return cloned
}

function rekeyMessage(message: Message, sessionShort: string, turnIndex: number): Message {
  const rolePrefix = message.role === "user" ? "user" : "assistant"
  const id = `antigravity-${rolePrefix}-${sessionShort}-${turnIndex}`
  const parts = (message.parts ?? []).map((part, idx) =>
    message.role === "user" && idx === 0
      ? { ...part, id: `${id}-text` }
      : rekeyPart(part, sessionShort, turnIndex, idx + 1),
  )
  return { ...message, id, parts }
}

/**
 * Conservatively enrich a baseline assistant message with parts from a matched
 * replayed assistant message. Never deletes, shrinks, or overwrites existing
 * valid history: only upgrades monotonic prefix extensions of text/thinking,
 * progresses non-terminal tool invocations to terminal/output-bearing states,
 * and appends additional parts that were not yet persisted.
 */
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

/**
 * Safely merge ACP replayed messages into persisted baseline history.
 * Protects against empty replay, partial/compacted replay, partially persisted
 * last turns in DB, and mismatched turn numbering between ACP and local DB.
 */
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

  // Enrich matched turns conservatively (e.g. DB only persisted user message or
  // partial assistant text/tool state before a crash).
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

  // Append genuinely unseen trailing replay turns (appearing after the last
  // matched baseline turn, or when replay contains turns strictly beyond
  // baseline that are not duplicates of any baseline user text).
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

function buildUserMessage(
  sessionShort: string,
  turnIndex: number,
  userText: string,
  files?: readonly PromptFile[],
): { message: Message; parts: MessagePart[] } {
  const messageId = `antigravity-user-${sessionShort}-${turnIndex}`
  const parts: MessagePart[] = []
  if (userText || !files?.length) {
    parts.push({
      id: `${messageId}-text`,
      type: "text",
      content: userText,
    })
  }
  for (let i = 0; i < (files?.length ?? 0); i++) {
    const file = files?.[i]
    if (!file) continue
    parts.push({
      id: `${messageId}-file-${i + 1}`,
      type: "file",
      mime: file.mime,
      url: file.url,
      ...(file.filename ? { filename: file.filename } : {}),
    })
  }
  return { message: { id: messageId, role: "user", parts }, parts }
}

function resetActiveTurnStreaming(state: AntigravitySessionState): void {
  state.segmentSeq = 0
  state.activeSegment = null
  state.assistantMessageId = null
  state.parts.clear()
  state.toolPartIds.clear()
  state.usage = undefined
  state.permissionDenied = false
  state.lastFlush.clear()
}

export function beginTurn(state: AntigravitySessionState, userText: string, files?: readonly PromptFile[]): string[] {
  const nextTurn = Math.max(state.turnIndex, state.allocatedTurnIndex) + 1
  state.turnIndex = nextTurn
  state.allocatedTurnIndex = nextTurn
  resetActiveTurnStreaming(state)

  const { message, parts } = buildUserMessage(state.sessionShort, nextTurn, userText, files)
  state.activeUserMessageId = message.id
  state.messages.set(message.id, message)
  return [messageUpdatedBlock(state, message), ...parts.map((part) => partUpdatedBlock(state, message.id, part))]
}

/**
 * Record and emit a queued user message without disturbing the currently
 * streaming turn's turnIndex, assistantMessageId, or active parts.
 */
export function enqueueUserMessage(
  state: AntigravitySessionState,
  userText: string,
  files?: readonly PromptFile[],
): { turnIndex: number; messageId: string; blocks: string[] } {
  const turnIndex = Math.max(state.turnIndex, state.allocatedTurnIndex) + 1
  state.allocatedTurnIndex = turnIndex
  const { message, parts } = buildUserMessage(state.sessionShort, turnIndex, userText, files)
  state.messages.set(message.id, message)
  const blocks = [
    messageUpdatedBlock(state, message),
    ...parts.map((part) => partUpdatedBlock(state, message.id, part)),
  ]
  return { turnIndex, messageId: message.id, blocks }
}

/**
 * Activate a previously queued turn after the preceding turn completes.
 * Reuses the already-emitted user message instead of creating a duplicate.
 */
export function beginQueuedTurn(state: AntigravitySessionState, turnIndex: number, userMessageId: string): void {
  state.turnIndex = turnIndex
  state.allocatedTurnIndex = Math.max(state.allocatedTurnIndex, turnIndex)
  state.activeUserMessageId = userMessageId
  resetActiveTurnStreaming(state)
}

function appendUserChunk(state: AntigravitySessionState, text: string, file?: PromptFile): string[] {
  if (state.activeUserMessageId && state.assistantMessageId === null) {
    const existing = state.messages.get(state.activeUserMessageId)
    if (existing) {
      if (file) {
        const idx = (existing.parts?.filter((p) => p.type === "file").length ?? 0) + 1
        const filePart: MessagePart = {
          id: `${existing.id}-file-${idx}`,
          type: "file",
          mime: file.mime,
          url: file.url,
          ...(file.filename ? { filename: file.filename } : {}),
        }
        existing.parts = [...(existing.parts ?? []), filePart]
        return [partUpdatedBlock(state, existing.id, filePart)]
      }
      const part = existing.parts?.find((p) => p.type === "text")
      if (part) {
        part.content = `${part.content ?? ""}${text}`
        return [partUpdatedBlock(state, existing.id, part)]
      }
      const textPart: MessagePart = { id: `${existing.id}-text`, type: "text", content: text }
      existing.parts = [textPart, ...(existing.parts ?? [])]
      return [partUpdatedBlock(state, existing.id, textPart)]
    }
  }
  return beginTurn(state, text, file ? [file] : undefined)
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
    case "plan": {
      const entries = Array.isArray(update.entries) ? update.entries : Array.isArray(update.steps) ? update.steps : null
      if (!entries) return []
      const parsed = parseAntigravityStepsToTodos(entries)
      if (parsed.length === 0) return []
      state.todos = parsed
      return [buildSseBlock("todo.updated", { sessionID: state.sessionId, todos: parsed })]
    }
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
      const content = isRecord(update.content) ? update.content : undefined
      if (content?.type === "image") {
        const mime = asString(content.mimeType) ?? asString(content.mime_type) ?? "image/png"
        const data = asString(content.data)
        if (data) {
          return appendUserChunk(state, "", { mime, url: `data:${mime};base64,${data}` })
        }
      }
      const text = extractText(update) ?? ""
      return appendUserChunk(state, text)
    }
    default:
      return []
  }
}

export function computeTurnOutcome(state: AntigravitySessionState, result: unknown): TurnOutcome {
  const stopReason = readStopReason(result)
  const mappedOutcome = mapStopReason(stopReason)
  return mappedOutcome === "cancelled" ? "cancelled" : state.permissionDenied ? "permission_denied" : mappedOutcome
}

export function finishTurn(state: AntigravitySessionState, result: unknown, opts?: { emitIdle?: boolean }): string[] {
  const blocks: string[] = []
  flushParts(state, blocks)
  const usage = parseUsage(isRecord(result) ? result.usage : undefined) ?? state.usage
  if (usage) {
    state.usage = usage
    blocks.push(sessionUpdatedBlock(state, usage))
  }
  const stopReason = readStopReason(result)
  const outcome = computeTurnOutcome(state, result)
  if (opts?.emitIdle !== false) {
    blocks.push(sessionStatusBlock(state, "idle", outcome))
    blocks.push(buildSseBlock("session.idle", { sessionID: state.sessionId, outcome, stopReason }))
  }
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

  const extractedTodos = extractTodosFromToolInput(part.toolName, input)
  if (extractedTodos) {
    state.todos = extractedTodos
    blocks.push(buildSseBlock("todo.updated", { sessionID: state.sessionId, todos: extractedTodos }))
  }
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
  allowRules?: DerivedPermissionRules,
  blockedByBlacklistRule?: string,
): {
  blocks: string[]
  messageId: string
  partId: string
  question: {
    question: string
    header: string
    options: Array<{ id: string; label: string; description?: string; kind?: string }>
    multiple: boolean
    blacklistRule?: string
  }
} {
  const assistant = ensureAssistant(state)
  const blocks = [...assistant.blocks]
  state.activeSegment = null
  const key = `permission:${requestId}`
  const question = buildPermissionQuestion(toolCall, options, allowRules, blockedByBlacklistRule)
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

function hasAllowOption(options: PermissionOption[]): boolean {
  return options.some((option) => {
    const kind = option.kind ?? ""
    return kind.includes("allow") || option.optionId.includes("allow") || (option.name ?? "").toLowerCase() === "allow"
  })
}

function buildPermissionQuestion(
  toolCall: Record<string, unknown> | undefined,
  options: PermissionOption[],
  allowRules?: DerivedPermissionRules,
  blockedByBlacklistRule?: string,
): {
  question: string
  header: string
  options: Array<{ id: string; label: string; description?: string; kind?: string }>
  multiple: boolean
} {
  const toolName = asString(toolCall?.name) ?? asString(toolCall?.title) ?? "tool"
  const title = asString(toolCall?.title)
  const mappedOptions = options.map((option) => ({
    id: option.optionId,
    label: option.name ?? option.optionId,
    ...(option.description ? { description: option.description } : {}),
    ...(option.kind ? { kind: option.kind } : {}),
  }))

  const hasNativeAllowAlways = options.some((option) => option.kind === "allow_always")
  if (!blockedByBlacklistRule && allowRules && hasAllowOption(options) && !hasNativeAllowAlways) {
    const firstAllowIdx = options.findIndex((option) => {
      const kind = option.kind ?? ""
      return (
        kind.includes("allow") || option.optionId.includes("allow") || (option.name ?? "").toLowerCase() === "allow"
      )
    })
    const insertAt = firstAllowIdx >= 0 ? firstAllowIdx + 1 : mappedOptions.length
    mappedOptions.splice(insertAt, 0, {
      id: ALLOW_AND_PERSIST_OPTION_ID,
      label: ALLOW_AND_PERSIST_OPTION_LABEL,
      description: `写入 settings.json：${allowRules.target}`,
      kind: "allow_always",
    })
  }

  const baseQuestion = title ? `Allow ${toolName}: ${title}?` : `Allow ${toolName}?`
  return {
    question: blockedByBlacklistRule
      ? `[高危命令拦截] 命中黑名单规则「${blockedByBlacklistRule}」— ${baseQuestion}`
      : baseQuestion,
    header: "Permission",
    options: mappedOptions,
    multiple: false,
    ...(blockedByBlacklistRule ? { blacklistRule: blockedByBlacklistRule } : {}),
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
): { providerID: string; modelID: string; variant?: string; mode?: string } | undefined {
  if (!state.modelId) return undefined
  return {
    providerID: RUNTIME_ID,
    modelID: state.modelId,
    ...(state.thoughtLevel ? { variant: state.thoughtLevel } : {}),
    ...(state.mode ? { mode: state.mode } : {}),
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
