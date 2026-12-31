import { eq } from "drizzle-orm"
import { handleSseInboxSignal } from "../lib/inbox-service"
import { logger } from "../middleware/logger"
import { db } from "./index"
import { messages, parts, sessions, todos } from "./schema"

type R = Record<string, unknown>

function asRecord(v: unknown): R | null {
  return v && typeof v === "object" ? (v as R) : null
}

function getProps(data: R): R | null {
  return asRecord("properties" in data ? data.properties : data)
}

/** Upper bounds — no single request/session realistically exceeds these */
const MAX_TOKENS = 10_000_000
const MAX_COST = 10_000 // USD

export function num(v: unknown, fallback = 0): number {
  const n = typeof v === "number" ? v : fallback
  return Number.isFinite(n) ? Math.max(0, n) : fallback
}

export function str(v: unknown, fallback = ""): string {
  return typeof v === "string" ? v : fallback
}

/**
 * Recursively strip PostgreSQL-incompatible characters from all string
 * values in an object before JSONB insertion:
 * - NULL bytes (\u0000): explicitly rejected by PG JSONB
 * - Lone surrogates (\uD800-\uDFFF unpaired): invalid UTF-8, rejected by PG
 */
// Lone high surrogate not followed by low, or lone low surrogate not preceded by high
const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g

export function sanitizeForPg(value: unknown): unknown {
  if (typeof value === "string") {
    return value.replaceAll("\u0000", "").replace(LONE_SURROGATE_RE, "")
  }
  if (Array.isArray(value)) {
    return value.map(sanitizeForPg)
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value)) {
      out[k] = sanitizeForPg(v)
    }
    return out
  }
  return value
}

function resolveType(eventName: string, data: R): string {
  if (eventName !== "message" && eventName !== "") return eventName
  return str(data.type, eventName)
}

function hasOwn(obj: R, key: string): boolean {
  return Object.hasOwn(obj, key) && obj[key] !== undefined
}

function explicitNonNegNumber(v: unknown, max: number): number | undefined {
  if (typeof v !== "number" || !Number.isFinite(v)) return undefined
  return Math.min(Math.max(0, v), max)
}

function explicitTimestamp(props: R): number | undefined {
  const timeObj = asRecord(props.time)
  if (timeObj && typeof timeObj.updated === "number" && Number.isFinite(timeObj.updated) && timeObj.updated >= 0) {
    return timeObj.updated
  }
  if (typeof props.updatedAt === "number" && Number.isFinite(props.updatedAt) && props.updatedAt >= 0) {
    return props.updatedAt
  }
  if (typeof props.updatedAt === "string" && props.updatedAt.trim()) {
    const parsed = Date.parse(props.updatedAt)
    if (Number.isFinite(parsed) && parsed >= 0) return parsed
  }
  return undefined
}

function explicitCreatedTimestamp(props: R, fallback: number): number {
  const timeObj = asRecord(props.time)
  if (timeObj && typeof timeObj.created === "number" && Number.isFinite(timeObj.created) && timeObj.created >= 0) {
    return timeObj.created
  }
  if (typeof props.createdAt === "number" && Number.isFinite(props.createdAt) && props.createdAt >= 0) {
    return props.createdAt
  }
  if (typeof props.createdAt === "string" && props.createdAt.trim()) {
    const parsed = Date.parse(props.createdAt)
    if (Number.isFinite(parsed) && parsed >= 0) return parsed
  }
  return fallback
}

function readTokenField(props: R, flatKey: string, nestedValue: unknown): number | undefined {
  if (hasOwn(props, flatKey)) return explicitNonNegNumber(props[flatKey], MAX_TOKENS)
  if (nestedValue !== undefined) return explicitNonNegNumber(nestedValue, MAX_TOKENS)
  return undefined
}

export function buildSessionUpsert(props: R, now = Date.now()) {
  const id = str(props.id)
  const tokensObj = asRecord(props.tokens)
  const cacheObj = asRecord(tokensObj?.cache)

  const parentRaw = hasOwn(props, "parent_id")
    ? props.parent_id
    : hasOwn(props, "parentID")
      ? props.parentID
      : undefined
  const agentRaw = hasOwn(props, "agent") ? props.agent : undefined
  const modelRaw = hasOwn(props, "model") ? props.model : undefined
  const directoryRaw = hasOwn(props, "directory") ? props.directory : undefined
  const costVal = hasOwn(props, "cost") ? explicitNonNegNumber(props.cost, MAX_COST) : undefined
  const tokensInputVal = readTokenField(props, "tokens_input", tokensObj?.input)
  const tokensOutputVal = readTokenField(props, "tokens_output", tokensObj?.output)
  const tokensReasoningVal = readTokenField(props, "tokens_reasoning", tokensObj?.reasoning)
  const tokensCacheReadVal = readTokenField(props, "tokens_cache_read", cacheObj?.read)
  const tokensCacheWriteVal = readTokenField(props, "tokens_cache_write", cacheObj?.write)
  const explicitUpdated = explicitTimestamp(props)

  const insertValues = {
    id,
    parentId: str(parentRaw) || null,
    title: str(props.title) || str(props.name),
    agent: str(agentRaw) || null,
    model: asRecord(modelRaw),
    directory: str(directoryRaw) || null,
    cost: costVal ?? 0,
    tokensInput: tokensInputVal ?? 0,
    tokensOutput: tokensOutputVal ?? 0,
    tokensReasoning: tokensReasoningVal ?? 0,
    tokensCacheRead: tokensCacheReadVal ?? 0,
    tokensCacheWrite: tokensCacheWriteVal ?? 0,
    timeCreated: explicitCreatedTimestamp(props, now),
    timeUpdated: explicitUpdated ?? now,
  }

  // Only include fields explicitly provided in `props` so partial updates
  // (e.g. model/config updates or sparse session list items) never overwrite
  // previously persisted metadata with null/0.
  // Exclude `title` from updates — user-renamed titles (set via PATCH) must
  // not be overwritten by runtime sync.
  const updateSet: Record<string, unknown> = {}
  if (hasOwn(props, "parent_id") || hasOwn(props, "parentID")) {
    updateSet.parentId = parentRaw === null ? null : str(parentRaw) || null
  }
  if (hasOwn(props, "agent")) {
    updateSet.agent = agentRaw === null ? null : str(agentRaw) || null
  }
  if (hasOwn(props, "model")) {
    updateSet.model = modelRaw === null ? null : asRecord(modelRaw)
  }
  if (hasOwn(props, "directory")) {
    updateSet.directory = directoryRaw === null ? null : str(directoryRaw) || null
  }
  if (costVal !== undefined) updateSet.cost = costVal
  if (tokensInputVal !== undefined) updateSet.tokensInput = tokensInputVal
  if (tokensOutputVal !== undefined) updateSet.tokensOutput = tokensOutputVal
  if (tokensReasoningVal !== undefined) updateSet.tokensReasoning = tokensReasoningVal
  if (tokensCacheReadVal !== undefined) updateSet.tokensCacheRead = tokensCacheReadVal
  if (tokensCacheWriteVal !== undefined) updateSet.tokensCacheWrite = tokensCacheWriteVal

  if (explicitUpdated !== undefined) {
    updateSet.timeUpdated = explicitUpdated
  } else if (Object.keys(updateSet).length > 0) {
    updateSet.timeUpdated = now
  }

  return { insertValues, updateSet }
}

async function upsertSession(props: R): Promise<void> {
  const id = str(props.id)
  if (!id) return
  const { insertValues, updateSet } = buildSessionUpsert(props)
  if (Object.keys(updateSet).length === 0) {
    await db.insert(sessions).values(insertValues).onConflictDoNothing({ target: sessions.id })
    return
  }
  await db.insert(sessions).values(insertValues).onConflictDoUpdate({ target: sessions.id, set: updateSet })
}

async function upsertMessage(sessionId: string, props: R): Promise<void> {
  const id = str(props.id)
  if (!id) return
  const now = Date.now()
  const model = props.model as R | undefined
  const values = {
    id,
    sessionId,
    role: str(props.role, "assistant"),
    agent: str(props.agent) || null,
    model: str(model?.modelID || props.modelID) || null,
    provider: str(model?.providerID || props.providerID) || null,
    variant: str(model?.variant || props.variant) || null,
    cost:
      typeof props.cost === "number" && Number.isFinite(props.cost)
        ? Math.min(Math.max(0, props.cost), MAX_COST)
        : null,
    timeCreated: num((props.time as R)?.created, now),
    timeUpdated: num((props.time as R)?.updated, now),
  }
  const { id: _, timeCreated: __, ...updateSet } = values
  await db.insert(messages).values(values).onConflictDoUpdate({ target: messages.id, set: updateSet })
}

async function upsertPart(sessionId: string, messageId: string, props: R): Promise<void> {
  const id = str(props.id)
  if (!id || !messageId) return
  const now = Date.now()
  const partType = str(props.type)
  const { id: _, type: __, ...raw } = props
  const data = sanitizeForPg(raw) as Record<string, unknown>
  await db
    .insert(parts)
    .values({
      id,
      messageId,
      sessionId,
      type: partType,
      data,
      timeCreated: num((props.time as R)?.created, now),
      timeUpdated: num((props.time as R)?.updated, now),
    })
    .onConflictDoUpdate({
      target: parts.id,
      set: {
        data,
        timeUpdated: num((props.time as R)?.updated, now),
      },
    })
}

async function upsertTodos(sessionId: string, items: unknown[]): Promise<void> {
  if (!sessionId || items.length === 0) return
  const now = Date.now()
  const values = items.map((item, i) => {
    const r = asRecord(item)
    return {
      sessionId,
      position: i,
      content: str(r?.content),
      status: str(r?.status, "pending"),
      priority: str(r?.priority, "medium"),
      timeCreated: now,
      timeUpdated: now,
    }
  })
  await db.transaction(async (tx) => {
    await tx.delete(todos).where(eq(todos.sessionId, sessionId))
    await tx.insert(todos).values(values)
  })
}

async function ensureSession(sessionId: string): Promise<void> {
  const now = Date.now()
  await db
    .insert(sessions)
    .values({
      id: sessionId,
      title: "",
      timeCreated: now,
      timeUpdated: now,
    })
    .onConflictDoNothing()
}

async function ensureMessage(sessionId: string, messageId: string): Promise<void> {
  const now = Date.now()
  await db
    .insert(messages)
    .values({
      id: messageId,
      sessionId,
      role: "assistant",
      timeCreated: now,
      timeUpdated: now,
    })
    .onConflictDoNothing()
}

// ---------------------------------------------------------------------------
// Async retry with exponential backoff — retries up to `maxRetries` times,
// doubling the delay each attempt (1 s, 2 s, 4 s …). Re-throws on final
// failure so callers can await and handle errors if needed.
// ---------------------------------------------------------------------------

async function fireWithRetry(fn: () => Promise<void>, ctx: Record<string, unknown>, maxRetries = 2): Promise<void> {
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      await fn()
      return
    } catch (err) {
      if (attempt >= maxRetries) {
        logger.error({ err, ...ctx, attempts: attempt + 1 }, "sync failed after retries")
        throw err
      }
      const delay = 1_000 * 2 ** attempt
      await new Promise((resolve) => setTimeout(resolve, delay))
    }
  }
}

export function syncSessionsList(items: unknown[]): Promise<void> {
  return fireWithRetry(
    async () => {
      for (const item of items) {
        const r = asRecord(item)
        if (r && typeof r.id === "string") await upsertSession(r)
      }
    },
    { op: "syncSessionsList" },
  )
}

async function syncMessagesCore(sessionId: string, items: unknown[]): Promise<void> {
  await ensureSession(sessionId)
  for (const item of items) {
    const r = asRecord(item)
    if (!r) continue
    const info = asRecord(r.info)
    const msgProps = info && typeof info.id === "string" ? info : r
    if (typeof msgProps.id === "string") {
      await upsertMessage(sessionId, msgProps)
    }
    const partsList = Array.isArray(r.parts) ? r.parts : []
    for (const p of partsList) {
      const part = asRecord(p)
      if (part && typeof part.id === "string" && typeof part.type === "string") {
        const msgId = str(part.messageID || msgProps.id)
        await ensureMessage(sessionId, msgId)
        await upsertPart(sessionId, msgId, part)
      }
    }
  }
}

export function syncMessagesList(sessionId: string, items: unknown[]): Promise<void> {
  return fireWithRetry(() => syncMessagesCore(sessionId, items), { op: "syncMessagesList", sessionId })
}

export async function syncMessagesListSync(sessionId: string, items: unknown[]): Promise<void> {
  await syncMessagesCore(sessionId, items)
}

export function syncSseEvent(sessionId: string, eventName: string, raw: string): Promise<void> {
  let data: R
  try {
    data = JSON.parse(raw)
  } catch {
    return Promise.resolve()
  }

  const type = resolveType(eventName, data)
  const props = getProps(data)
  if (!props) return Promise.resolve()

  return fireWithRetry(
    async () => {
      switch (type) {
        case "session.updated": {
          await upsertSession(props)
          break
        }
        case "message.updated": {
          const info = asRecord(props.info)
          const msgProps =
            info && typeof info.id === "string"
              ? { ...info, ...(Array.isArray(props.parts) ? { parts: props.parts } : {}) }
              : props
          if (typeof msgProps.id === "string") {
            await ensureSession(sessionId)
            await upsertMessage(sessionId, msgProps)
          }
          const errObj = asRecord(info?.error ?? msgProps.error)
          if (errObj) {
            const errData = asRecord(errObj.data)
            const errMsg = str(errData?.message || errObj.message)
            logger.warn(
              {
                sessionId,
                messageId: str(msgProps.id),
                errorName: str(errObj.name),
                errorMessage: errMsg,
                finish: str(info?.finish ?? msgProps.finish),
              },
              "upstream message error",
            )
          }
          break
        }
        case "message.part.updated":
        case "message.part.delta": {
          const part = asRecord(props.part) ?? props
          const messageId = str(props.messageID || props.messageId || part.messageID || part.messageId)
          if (part.type && part.id && messageId) {
            await ensureSession(sessionId)
            await ensureMessage(sessionId, messageId)
            await upsertPart(sessionId, messageId, part)
          }
          break
        }
        case "todo.updated": {
          const items = Array.isArray(props) ? props : Array.isArray(props.todos) ? (props.todos as unknown[]) : []
          if (items.length > 0) {
            await ensureSession(sessionId)
            await upsertTodos(sessionId, items)
          }
          break
        }
      }
      await handleSseInboxSignal(sessionId, type, props)
    },
    { op: "syncSseEvent", type, sessionId },
  )
}
