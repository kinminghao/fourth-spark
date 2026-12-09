import { and, desc, eq, gte, inArray, isNull, lte, notInArray, or, sql } from "drizzle-orm"
import { db } from "../db/index"
import { fillDerivedSessionTitles } from "../db/query"
import { customAgents, inboxStates, messages, parts, repos, sessionLinks, sessions } from "../db/schema"
import { logger } from "../middleware/logger"
import { runtimeManager } from "./process-manager"

export type InboxTriageStatus = "inbox" | "snoozed" | "archived"
export type InboxEventType = "needs_input" | "error" | "completed" | "running"
export type InboxBucket = "inbox" | "running" | "snoozed" | "archived"
export type InboxAction = "read" | "unread" | "archive" | "unarchive" | "snooze"

export interface InboxStateRecord {
  itemKey: string
  itemType: string
  repoId: string
  sessionId: string | null
  triageStatus: InboxTriageStatus
  eventType: InboxEventType
  previewText: string
  snoozedUntil: number | null
  readAt: number | null
  archivedAt: number | null
  lastEventAt: number
  createdAt: number
  updatedAt: number
}

export interface IncomingInboxSignal {
  eventType: InboxEventType
  previewText?: string
  eventAt?: number
}

export interface InboxChangeBroadcast {
  type: "inbox.changed"
  sessionId: string
  repoId: string
  eventType?: InboxEventType
  action?: InboxAction | "batch"
  at: number
}

export interface InboxItemDto {
  itemKey: string
  sessionId: string
  repoId: string
  repoName: string
  repoLocalPath: string
  sessionTitle: string
  agent: string | null
  customAgentId: string | null
  customAgentName: string | null
  runtimeType: string
  issueId: string | null
  triageStatus: InboxTriageStatus
  eventType: InboxEventType
  liveStatus: string
  previewText: string
  readAt: number | null
  archivedAt: number | null
  snoozedUntil: number | null
  lastEventAt: number
  linkCount: number
  sessionCompletedAt: number | null
}

export interface InboxCounts {
  inbox: number
  unread: number
  running: number
  snoozed: number
  archived: number
}

export interface InboxListResponse {
  items: InboxItemDto[]
  counts: InboxCounts
}

const MAX_PREVIEW_LEN = 160
const EVENT_DEDUP_WINDOW_MS = 3_000
const INITIAL_BACKFILL_LIMIT = 20
const INITIAL_BACKFILL_WINDOW_MS = 3 * 24 * 60 * 60 * 1_000
const QUESTION_TOOL_NAMES = new Set(["question", "mcp_question", "ask_question"])

// ---------------------------------------------------------------------------
// In-process event bus for single-stream global SSE (/api/inbox/events)
// ---------------------------------------------------------------------------

type InboxListener = (event: InboxChangeBroadcast) => void
const listeners = new Set<InboxListener>()

export function subscribeInboxEvents(listener: InboxListener): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function emitInboxChange(event: InboxChangeBroadcast): void {
  for (const listener of listeners) {
    try {
      listener(event)
    } catch {
      // Never let a single subscriber error break other SSE clients.
    }
  }
}

// ---------------------------------------------------------------------------
// Pure helpers (unit-tested without touching any DB)
// ---------------------------------------------------------------------------

export function inboxItemKey(sessionId: string): string {
  return `session:${sessionId}`
}

export function truncatePreview(text: string, maxLen = MAX_PREVIEW_LEN): string {
  const cleaned = text.replace(/\s+/g, " ").trim()
  if (!cleaned) return ""
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1)}…` : cleaned
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null
}

function readStr(value: unknown): string {
  return typeof value === "string" ? value.trim() : ""
}

function extractQuestionPreview(part: Record<string, unknown>): string {
  const state = asRecord(part.state)
  const input = asRecord(part.input ?? state?.input)
  if (!input) return "等待你的确认"
  const list = Array.isArray(input.questions) ? input.questions : null
  if (list && list.length > 0) {
    const first = asRecord(list[0])
    const q = readStr(first?.question)
    const header = readStr(first?.header)
    if (header && q) return truncatePreview(`${header}: ${q}`)
    if (q) return truncatePreview(q)
  }
  const single = readStr(input.question ?? input.prompt)
  return single ? truncatePreview(single) : "等待你的确认"
}

function classifyIdleOutcome(outcome: string, reason: string): IncomingInboxSignal | null {
  if (outcome === "interrupted" || outcome === "truncated" || outcome === "permission_denied") {
    const label = outcome === "truncated" ? "输出被截断" : outcome === "permission_denied" ? "权限被拒绝" : "执行已中断"
    return {
      eventType: "error",
      previewText: truncatePreview(reason ? `${label}: ${reason}` : label),
    }
  }
  if (outcome === "cancelled") {
    return null
  }
  return { eventType: "completed", previewText: "" }
}

/**
 * Inspect a normalized SSE event and decide whether it represents a meaningful
 * inbox lifecycle signal (needs_input / error / completed / running).
 */
export function extractInboxEventFromSse(
  eventType: string,
  props: Record<string, unknown>,
): IncomingInboxSignal | null {
  if (eventType === "message.part.updated") {
    const part = asRecord(props.part) ?? props
    const rawTool = readStr(part.toolName ?? part.tool).toLowerCase()
    if (!QUESTION_TOOL_NAMES.has(rawTool)) return null

    const state = asRecord(part.state)
    const status = readStr(state?.status).toLowerCase()
    const hasOutput = (part.output ?? state?.output) != null
    const hasResolution = state?.resolution != null
    const isPending = (status === "pending" || status === "running" || (!status && !hasOutput)) && !hasResolution
    if (!isPending) return null

    return {
      eventType: "needs_input",
      previewText: extractQuestionPreview(part),
    }
  }

  if (eventType === "session.error") {
    const errObj = asRecord(props.error)
    const errData = asRecord(errObj?.data)
    const reason = readStr(errData?.message ?? errObj?.message ?? props.message ?? props.reason)
    return {
      eventType: "error",
      previewText: truncatePreview(reason) || "执行出错",
    }
  }

  if (eventType === "session.idle") {
    const outcome = readStr(props.outcome).toLowerCase()
    const reason = readStr(props.reason)
    return classifyIdleOutcome(outcome, reason)
  }

  if (eventType === "session.status") {
    const statusObj = asRecord(props.status) ?? props
    const stType = readStr(statusObj.type ?? statusObj.status).toLowerCase()
    if (stType === "busy" || stType === "retry") {
      return { eventType: "running", previewText: "" }
    }
    if (stType === "error") {
      const reason = readStr(statusObj.reason ?? statusObj.message ?? props.reason)
      return { eventType: "error", previewText: truncatePreview(reason) || "执行出错" }
    }
    if (stType === "idle") {
      const outcome = readStr(statusObj.outcome ?? props.outcome).toLowerCase()
      const reason = readStr(statusObj.reason ?? props.reason)
      return classifyIdleOutcome(outcome, reason)
    }
  }

  return null
}

/**
 * Pure state machine computing the next persisted `inbox_states` row when a new
 * runtime signal arrives. Ensures archived / snoozed items automatically float
 * back to `inbox` with `readAt = null` on meaningful new activity, while
 * suppressing duplicate events within the dedup window.
 */
export function computeNextInboxRow(
  existing: InboxStateRecord | null,
  params: {
    sessionId: string
    repoId: string
    eventType: InboxEventType
    previewText?: string
    eventAt?: number
  },
  now = Date.now(),
): InboxStateRecord {
  const eventAt = params.eventAt ?? now
  const nextPreview = truncatePreview(params.previewText ?? "") || existing?.previewText || ""

  if (!existing) {
    return {
      itemKey: inboxItemKey(params.sessionId),
      itemType: "session",
      repoId: params.repoId,
      sessionId: params.sessionId,
      triageStatus: "inbox",
      eventType: params.eventType,
      previewText: nextPreview,
      snoozedUntil: null,
      // A freshly started running task is not unread until it finishes, errors, or asks for input.
      readAt: params.eventType === "running" ? now : null,
      archivedAt: null,
      lastEventAt: eventAt,
      createdAt: now,
      updatedAt: now,
    }
  }

  // `running` updates live event marker without resurrecting an archived item prematurely.
  if (params.eventType === "running") {
    return {
      ...existing,
      repoId: params.repoId,
      eventType: "running",
      previewText: nextPreview,
      updatedAt: now,
    }
  }

  // Suppress duplicate identical events within a short window (e.g., SSE + poll both seeing idle)
  // so a user who just read/archived an item doesn't get bounced back by the same turn.
  const isDuplicateBurst =
    existing.eventType === params.eventType &&
    Math.abs(eventAt - existing.lastEventAt) < EVENT_DEDUP_WINDOW_MS &&
    (!params.previewText || truncatePreview(params.previewText) === existing.previewText)

  if (isDuplicateBurst) {
    return {
      ...existing,
      repoId: params.repoId,
      previewText: nextPreview,
      updatedAt: now,
    }
  }

  // Meaningful new event (needs_input / error / completed) floats the item back to Inbox as unread.
  return {
    ...existing,
    repoId: params.repoId,
    triageStatus: "inbox",
    eventType: params.eventType,
    previewText: nextPreview,
    snoozedUntil: null,
    archivedAt: null,
    readAt: null,
    lastEventAt: Math.max(eventAt, existing.lastEventAt),
    updatedAt: now,
  }
}

export function isSnoozeExpired(
  row: Pick<InboxStateRecord, "triageStatus" | "snoozedUntil">,
  now = Date.now(),
): boolean {
  return row.triageStatus === "snoozed" && row.snoozedUntil !== null && row.snoozedUntil <= now
}

export function computeInboxPriority(item: Pick<InboxItemDto, "eventType" | "readAt">): number {
  if (item.eventType === "needs_input") return 0
  if (item.eventType === "error") return 1
  if (item.readAt === null) return 2
  return 3
}

export function sortInboxItems(items: InboxItemDto[], bucket: InboxBucket): InboxItemDto[] {
  const copy = [...items]
  if (bucket === "snoozed") {
    return copy.sort((a, b) => (a.snoozedUntil ?? 0) - (b.snoozedUntil ?? 0))
  }
  if (bucket === "archived") {
    return copy.sort((a, b) => (b.archivedAt ?? b.lastEventAt) - (a.archivedAt ?? a.lastEventAt))
  }
  if (bucket === "running") {
    return copy.sort((a, b) => b.lastEventAt - a.lastEventAt)
  }
  return copy.sort((a, b) => {
    const pa = computeInboxPriority(a)
    const pb = computeInboxPriority(b)
    if (pa !== pb) return pa - pb
    return b.lastEventAt - a.lastEventAt
  })
}

// ---------------------------------------------------------------------------
// DB-backed persistence operations
// ---------------------------------------------------------------------------

async function extractLatestAssistantPreviewFromDb(sessionId: string): Promise<string> {
  const recentAssistantMsgs = await db
    .select({ id: messages.id })
    .from(messages)
    .where(and(eq(messages.sessionId, sessionId), eq(messages.role, "assistant")))
    .orderBy(desc(messages.timeCreated))
    .limit(3)

  if (recentAssistantMsgs.length === 0) return ""
  const msgIds = recentAssistantMsgs.map((m) => m.id)

  const partRows = await db
    .select({ messageId: parts.messageId, type: parts.type, data: parts.data, timeCreated: parts.timeCreated })
    .from(parts)
    .where(inArray(parts.messageId, msgIds))
    .orderBy(desc(parts.timeCreated))

  for (const msg of recentAssistantMsgs) {
    const msgParts = partRows.filter((p) => p.messageId === msg.id)
    for (const p of msgParts) {
      const t = p.type.toLowerCase()
      if (t !== "text" && t !== "output_text" && t !== "message") continue
      const content = readStr(p.data.content ?? p.data.text)
      if (content) return truncatePreview(content)
    }
  }
  return ""
}

function toRecordFromDb(row: typeof inboxStates.$inferSelect): InboxStateRecord {
  return {
    itemKey: row.itemKey,
    itemType: row.itemType,
    repoId: row.repoId,
    sessionId: row.sessionId,
    triageStatus: (row.triageStatus as InboxTriageStatus) || "inbox",
    eventType: (row.eventType as InboxEventType) || "completed",
    previewText: row.previewText,
    snoozedUntil: row.snoozedUntil,
    readAt: row.readAt,
    archivedAt: row.archivedAt,
    lastEventAt: row.lastEventAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }
}

export async function recordInboxEvent(params: {
  sessionId: string
  repoId?: string
  eventType: InboxEventType
  previewText?: string
  eventAt?: number
}): Promise<void> {
  try {
    const [sessionRow] = await db
      .select({
        id: sessions.id,
        title: sessions.title,
        repoId: sessions.repoId,
        parentId: sessions.parentId,
        completedAt: sessions.completedAt,
      })
      .from(sessions)
      .where(eq(sessions.id, params.sessionId))
      .limit(1)

    // Skip sub-sessions, internal sessions, or orphan sessions without repo ownership.
    if (!sessionRow || sessionRow.parentId || sessionRow.title?.startsWith("[internal]")) return
    const repoId = params.repoId ?? sessionRow.repoId
    if (!repoId) return

    const key = inboxItemKey(params.sessionId)
    const [existingRow] = await db.select().from(inboxStates).where(eq(inboxStates.itemKey, key)).limit(1)

    let previewText = params.previewText ?? ""
    if (!previewText && params.eventType === "completed") {
      previewText = await extractLatestAssistantPreviewFromDb(params.sessionId)
    }

    const now = Date.now()
    const next = computeNextInboxRow(
      existingRow ? toRecordFromDb(existingRow) : null,
      {
        sessionId: params.sessionId,
        repoId,
        eventType: params.eventType,
        previewText,
        eventAt: params.eventAt,
      },
      now,
    )

    await db
      .insert(inboxStates)
      .values(next)
      .onConflictDoUpdate({
        target: inboxStates.itemKey,
        set: {
          repoId: next.repoId,
          triageStatus: next.triageStatus,
          eventType: next.eventType,
          previewText: next.previewText,
          snoozedUntil: next.snoozedUntil,
          readAt: next.readAt,
          archivedAt: next.archivedAt,
          lastEventAt: next.lastEventAt,
          updatedAt: next.updatedAt,
        },
      })

    // Reopen completed session when meaningful new activity resurfaces it into inbox.
    if (next.triageStatus === "inbox" && params.eventType !== "running" && sessionRow.completedAt !== null) {
      await db.update(sessions).set({ completedAt: null }).where(eq(sessions.id, params.sessionId))
    }

    emitInboxChange({
      type: "inbox.changed",
      sessionId: params.sessionId,
      repoId,
      eventType: next.eventType,
      at: now,
    })
  } catch (err) {
    logger.debug({ err, sessionId: params.sessionId, eventType: params.eventType }, "inbox recordInboxEvent skipped")
  }
}

export function handleSseInboxSignal(sessionId: string, eventType: string, props: Record<string, unknown>): void {
  const signal = extractInboxEventFromSse(eventType, props)
  if (!signal) return
  void recordInboxEvent({
    sessionId,
    eventType: signal.eventType,
    previewText: signal.previewText,
  })
}

export async function applyInboxAction(
  sessionId: string,
  action: InboxAction,
  opts?: { snoozedUntil?: number; syncSession?: boolean },
): Promise<InboxStateRecord | null> {
  const key = inboxItemKey(sessionId)
  const now = Date.now()
  const syncSession = opts?.syncSession !== false

  const [existingRow] = await db.select().from(inboxStates).where(eq(inboxStates.itemKey, key)).limit(1)
  let base: InboxStateRecord | null = existingRow ? toRecordFromDb(existingRow) : null

  // If the user interacts with a session that wasn't tracked yet, create its DB row first.
  if (!base) {
    const [sessionRow] = await db
      .select({ id: sessions.id, repoId: sessions.repoId, timeUpdated: sessions.timeUpdated })
      .from(sessions)
      .where(eq(sessions.id, sessionId))
      .limit(1)
    if (!sessionRow?.repoId) return null

    const preview = await extractLatestAssistantPreviewFromDb(sessionId)
    base = {
      itemKey: key,
      itemType: "session",
      repoId: sessionRow.repoId,
      sessionId,
      triageStatus: "inbox",
      eventType: "completed",
      previewText: preview,
      snoozedUntil: null,
      readAt: null,
      archivedAt: null,
      lastEventAt: sessionRow.timeUpdated || now,
      createdAt: now,
      updatedAt: now,
    }
  }

  let updated: InboxStateRecord
  switch (action) {
    case "read":
      updated = { ...base, readAt: base.readAt ?? now, updatedAt: now }
      break
    case "unread":
      updated = { ...base, readAt: null, updatedAt: now }
      break
    case "archive":
      updated = {
        ...base,
        triageStatus: "archived",
        archivedAt: now,
        snoozedUntil: null,
        readAt: base.readAt ?? now,
        updatedAt: now,
      }
      break
    case "unarchive":
      updated = {
        ...base,
        triageStatus: "inbox",
        archivedAt: null,
        snoozedUntil: null,
        updatedAt: now,
      }
      break
    case "snooze": {
      const until = opts?.snoozedUntil && opts.snoozedUntil > now ? opts.snoozedUntil : now + 60 * 60 * 1_000
      updated = {
        ...base,
        triageStatus: "snoozed",
        snoozedUntil: until,
        archivedAt: null,
        readAt: base.readAt ?? now,
        updatedAt: now,
      }
      break
    }
  }

  await db
    .insert(inboxStates)
    .values(updated)
    .onConflictDoUpdate({
      target: inboxStates.itemKey,
      set: {
        triageStatus: updated.triageStatus,
        snoozedUntil: updated.snoozedUntil,
        readAt: updated.readAt,
        archivedAt: updated.archivedAt,
        updatedAt: updated.updatedAt,
      },
    })

  // Keep workspace session completion state in sync with inbox completion / reopen.
  if (syncSession) {
    if (action === "archive") {
      await db
        .update(sessions)
        .set({ completedAt: sql`COALESCE(${sessions.completedAt}, ${now})` })
        .where(eq(sessions.id, sessionId))
    } else if (action === "unarchive") {
      await db.update(sessions).set({ completedAt: null }).where(eq(sessions.id, sessionId))
    }
  }

  emitInboxChange({
    type: "inbox.changed",
    sessionId,
    repoId: updated.repoId,
    action,
    at: now,
  })

  return updated
}

/**
 * Mirror a workspace session completion toggle (`sessions.completedAt`) into `inbox_states`
 * without looping back into `sessions`.
 */
export async function syncInboxWithSessionCompleted(sessionId: string, completed: boolean): Promise<void> {
  try {
    if (completed) {
      await applyInboxAction(sessionId, "archive", { syncSession: false })
      return
    }
    const key = inboxItemKey(sessionId)
    const [existingRow] = await db.select().from(inboxStates).where(eq(inboxStates.itemKey, key)).limit(1)
    if (existingRow && existingRow.triageStatus === "archived") {
      await applyInboxAction(sessionId, "unarchive", { syncSession: false })
    }
  } catch (err) {
    logger.debug({ err, sessionId, completed }, "syncInboxWithSessionCompleted skipped")
  }
}

export async function batchApplyInboxAction(params: {
  action: "mark_all_read" | "archive_read" | "archive"
  sessionIds?: string[]
  repoId?: string
}): Promise<number> {
  const now = Date.now()
  let affected = 0
  let completedSessionIds: string[] = []

  if (params.action === "mark_all_read") {
    const conds = [eq(inboxStates.triageStatus, "inbox"), isNull(inboxStates.readAt)]
    if (params.repoId) conds.push(eq(inboxStates.repoId, params.repoId))
    const rows = await db
      .update(inboxStates)
      .set({ readAt: now, updatedAt: now })
      .where(and(...conds))
      .returning({ itemKey: inboxStates.itemKey })
    affected = rows.length
  } else if (params.action === "archive_read") {
    const repoRows = params.repoId ? [{ id: params.repoId }] : await db.select({ id: repos.id }).from(repos)
    const liveStatuses = await collectLiveStatusesAcrossRepos(repoRows.map((r) => r.id))
    const runningIds = Array.from(liveStatuses.entries())
      .filter(([, st]) => st === "busy" || st === "retry")
      .map(([sid]) => sid)

    const conds = [
      eq(inboxStates.triageStatus, "inbox"),
      sql`${inboxStates.readAt} IS NOT NULL`,
      sql`${inboxStates.eventType} <> 'needs_input'`,
      sql`${inboxStates.eventType} <> 'running'`,
    ]
    if (params.repoId) conds.push(eq(inboxStates.repoId, params.repoId))
    if (runningIds.length > 0) {
      const notRunning = or(isNull(inboxStates.sessionId), notInArray(inboxStates.sessionId, runningIds))
      if (notRunning) conds.push(notRunning)
    }
    const rows = await db
      .update(inboxStates)
      .set({ triageStatus: "archived", archivedAt: now, snoozedUntil: null, updatedAt: now })
      .where(and(...conds))
      .returning({ itemKey: inboxStates.itemKey, sessionId: inboxStates.sessionId })
    affected = rows.length
    completedSessionIds = rows.map((r) => r.sessionId).filter((id): id is string => Boolean(id))
  } else if (params.action === "archive" && params.sessionIds && params.sessionIds.length > 0) {
    const keys = params.sessionIds.map(inboxItemKey)
    const rows = await db
      .update(inboxStates)
      .set({
        triageStatus: "archived",
        archivedAt: now,
        snoozedUntil: null,
        readAt: sql`COALESCE(${inboxStates.readAt}, ${now})`,
        updatedAt: now,
      })
      .where(inArray(inboxStates.itemKey, keys))
      .returning({ itemKey: inboxStates.itemKey, sessionId: inboxStates.sessionId })
    affected = rows.length
    completedSessionIds = rows.map((r) => r.sessionId).filter((id): id is string => Boolean(id))
  }

  if (completedSessionIds.length > 0) {
    await db
      .update(sessions)
      .set({ completedAt: sql`COALESCE(${sessions.completedAt}, ${now})` })
      .where(inArray(sessions.id, completedSessionIds))
  }

  if (affected > 0) {
    emitInboxChange({
      type: "inbox.changed",
      sessionId: "",
      repoId: params.repoId ?? "",
      action: "batch",
      at: now,
    })
  }

  return affected
}

async function wakeExpiredSnoozes(now: number): Promise<void> {
  await db
    .update(inboxStates)
    .set({
      triageStatus: "inbox",
      snoozedUntil: null,
      readAt: null,
      lastEventAt: now,
      updatedAt: now,
    })
    .where(and(eq(inboxStates.triageStatus, "snoozed"), lte(inboxStates.snoozedUntil, now)))
}

let backfilledOnce = false

async function backfillInitialInboxIfEmpty(): Promise<void> {
  if (backfilledOnce) return
  backfilledOnce = true

  const [existingCount] = await db.select({ count: sql<number>`count(*)::int` }).from(inboxStates)
  if ((existingCount?.count ?? 0) > 0) return

  const now = Date.now()
  const cutoff = now - INITIAL_BACKFILL_WINDOW_MS
  const recentSessions = await db
    .select({
      id: sessions.id,
      repoId: sessions.repoId,
      timeCreated: sessions.timeCreated,
      timeUpdated: sessions.timeUpdated,
    })
    .from(sessions)
    .where(
      and(
        isNull(sessions.parentId),
        isNull(sessions.completedAt),
        sql`${sessions.repoId} IS NOT NULL`,
        sql`${sessions.title} NOT LIKE '[internal]%'`,
        gte(sessions.timeUpdated, cutoff),
      ),
    )
    .orderBy(desc(sessions.timeUpdated))
    .limit(INITIAL_BACKFILL_LIMIT)

  if (recentSessions.length === 0) return

  const rows: InboxStateRecord[] = []
  for (const s of recentSessions) {
    if (!s.repoId) continue
    const preview = await extractLatestAssistantPreviewFromDb(s.id)
    rows.push({
      itemKey: inboxItemKey(s.id),
      itemType: "session",
      repoId: s.repoId,
      sessionId: s.id,
      triageStatus: "inbox",
      eventType: "completed",
      previewText: preview,
      snoozedUntil: null,
      readAt: now,
      archivedAt: null,
      lastEventAt: s.timeUpdated || s.timeCreated || now,
      createdAt: now,
      updatedAt: now,
    })
  }

  if (rows.length > 0) {
    await db.insert(inboxStates).values(rows).onConflictDoNothing()
  }
}

async function collectLiveStatusesAcrossRepos(repoIds: string[]): Promise<Map<string, string>> {
  const statusMap = new Map<string, string>()
  const uniqueRepoIds = Array.from(new Set(repoIds))
  await Promise.all(
    uniqueRepoIds.map(async (repoId) => {
      const clients = runtimeManager.listClients(repoId)
      for (const client of clients) {
        try {
          const statuses = await client.getSessionStatus()
          for (const [sid, st] of Object.entries(statuses)) {
            if (st?.type) statusMap.set(sid, st.type)
          }
        } catch {
          // Ignore individual runtime polling errors
        }
      }
    }),
  )
  return statusMap
}

export async function listInboxItems(params?: {
  bucket?: InboxBucket
  repoId?: string
  agent?: string
}): Promise<InboxListResponse> {
  const now = Date.now()
  await wakeExpiredSnoozes(now)
  await backfillInitialInboxIfEmpty()

  const bucket: InboxBucket = params?.bucket ?? "inbox"

  const allRepoRows = await db.select({ id: repos.id, name: repos.name, localPath: repos.localPath }).from(repos)

  const liveStatuses = await collectLiveStatusesAcrossRepos(allRepoRows.map((r) => r.id))

  const rows = await db
    .select({
      state: inboxStates,
      sessionTitle: sessions.title,
      agent: sessions.agent,
      customAgentId: sessions.customAgentId,
      runtimeType: sessions.runtimeType,
      issueId: sessions.issueId,
      sessionCompletedAt: sessions.completedAt,
      repoName: repos.name,
      repoLocalPath: repos.localPath,
      customAgentName: customAgents.name,
    })
    .from(inboxStates)
    .innerJoin(sessions, eq(inboxStates.sessionId, sessions.id))
    .innerJoin(repos, eq(inboxStates.repoId, repos.id))
    .leftJoin(customAgents, eq(sessions.customAgentId, customAgents.id))
    .where(and(isNull(sessions.parentId), sql`${sessions.title} NOT LIKE '[internal]%'`))
    .orderBy(desc(inboxStates.lastEventAt))
    .limit(200)

  const sessionIds = rows.map((r) => r.state.sessionId).filter((id): id is string => Boolean(id))
  const derivedTargets = rows
    .filter((r) => Boolean(r.state.sessionId))
    .map((r) => ({ id: r.state.sessionId as string, title: r.sessionTitle }))
  await fillDerivedSessionTitles(derivedTargets)
  const derivedTitleMap = new Map(derivedTargets.map((t) => [t.id, t.title]))

  const linkCountMap = new Map<string, number>()
  if (sessionIds.length > 0) {
    const linkRows = await db
      .select({
        sessionId: sessionLinks.sessionId,
        count: sql<number>`count(*)::int`,
      })
      .from(sessionLinks)
      .where(inArray(sessionLinks.sessionId, sessionIds))
      .groupBy(sessionLinks.sessionId)
    for (const lr of linkRows) {
      linkCountMap.set(lr.sessionId, lr.count)
    }
  }

  const allItems: InboxItemDto[] = rows
    .filter((r) => Boolean(r.state.sessionId))
    .map((r) => {
      const sid = r.state.sessionId as string
      const liveStatus = liveStatuses.get(sid) ?? "idle"
      const isNeedsInput = r.state.eventType === "needs_input"
      const isActiveRuntime = liveStatus === "busy" || liveStatus === "retry"
      const effectiveEventType: InboxEventType = isNeedsInput
        ? "needs_input"
        : isActiveRuntime
          ? "running"
          : r.state.eventType === "running"
            ? "completed"
            : (r.state.eventType as InboxEventType) || "completed"

      return {
        itemKey: r.state.itemKey,
        sessionId: sid,
        repoId: r.state.repoId,
        repoName: r.repoName,
        repoLocalPath: r.repoLocalPath,
        sessionTitle: derivedTitleMap.get(sid) || r.sessionTitle,
        agent: r.agent,
        customAgentId: r.customAgentId,
        customAgentName: r.customAgentName,
        runtimeType: r.runtimeType,
        issueId: r.issueId,
        triageStatus: (r.state.triageStatus as InboxTriageStatus) || "inbox",
        eventType: effectiveEventType,
        liveStatus,
        previewText: r.state.previewText,
        readAt: r.state.readAt,
        archivedAt: r.state.archivedAt,
        snoozedUntil: r.state.snoozedUntil,
        lastEventAt: r.state.lastEventAt,
        linkCount: linkCountMap.get(sid) ?? 0,
        sessionCompletedAt: r.sessionCompletedAt,
      }
    })

  return buildInboxListResponse(allItems, bucket, {
    repoId: params?.repoId,
    agent: params?.agent,
  })
}

export function isInboxItemActivelyRunning(item: Pick<InboxItemDto, "liveStatus" | "eventType">): boolean {
  return (item.liveStatus === "busy" || item.liveStatus === "retry") && item.eventType !== "needs_input"
}

export function buildInboxListResponse(
  allItems: InboxItemDto[],
  bucket: InboxBucket,
  filters?: { repoId?: string; agent?: string },
): InboxListResponse {
  // Apply optional repo & agent filters before computing bucket items (counts stay global across repos)
  const counts: InboxCounts = {
    inbox: 0,
    unread: 0,
    running: 0,
    snoozed: 0,
    archived: 0,
  }
  for (const item of allItems) {
    const activelyRunning = isInboxItemActivelyRunning(item)
    if (activelyRunning) {
      counts.running += 1
      continue
    }
    if (item.triageStatus === "inbox") {
      counts.inbox += 1
      if (item.readAt === null) counts.unread += 1
    } else if (item.triageStatus === "snoozed") {
      counts.snoozed += 1
    } else if (item.triageStatus === "archived") {
      counts.archived += 1
    }
  }

  let filtered = allItems.filter((item) => {
    const activelyRunning = isInboxItemActivelyRunning(item)
    if (bucket === "running") return activelyRunning
    if (activelyRunning) return false
    return item.triageStatus === bucket
  })

  if (filters?.repoId) {
    filtered = filtered.filter((item) => item.repoId === filters.repoId)
  }

  if (filters?.agent) {
    const target = filters.agent.toLowerCase()
    filtered = filtered.filter((item) => {
      const name = (item.customAgentName ?? item.agent ?? "").toLowerCase()
      return name === target || item.customAgentId === filters.agent
    })
  }

  return {
    items: sortInboxItems(filtered, bucket),
    counts,
  }
}
