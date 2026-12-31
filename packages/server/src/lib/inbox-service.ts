import { and, desc, eq, gte, inArray, isNull, lte, notInArray, or, sql } from "drizzle-orm"
import { db } from "../db/index"
import { fillDerivedSessionTitles } from "../db/query"
import {
  customAgents,
  inboxStates,
  issues,
  messages,
  parts,
  pullRequests,
  repos,
  scheduledTaskRuns,
  scheduledTasks,
  sessionLinks,
  sessions,
  taskDelegations,
  todos,
} from "../db/schema"
import { logger } from "../middleware/logger"
import {
  type InboxNotifyPolicy,
  normalizeInboxNotifyPolicy,
  shouldNotifyInboxForScheduledTask,
} from "./scheduled-task-logic"

export type InboxItemType = "session" | "issue" | "pr"
export const ALL_INBOX_SOURCES = ["session", "scheduled", "issue", "pr"] as const
export type InboxSource = (typeof ALL_INBOX_SOURCES)[number]
const VALID_INBOX_SOURCES = new Set<string>(ALL_INBOX_SOURCES)
export type InboxTriageStatus = "inbox" | "bookmarked" | "snoozed" | "archived"
export type InboxEventType =
  | "needs_input"
  | "error"
  | "completed"
  | "running"
  | "issue_comment"
  | "issue_updated"
  | "pr_opened"
  | "pr_conflict"
  | "pr_comment"
export type InboxBucket = "inbox" | "running" | "bookmarked" | "snoozed" | "archived"
export type InboxAction = "read" | "unread" | "archive" | "unarchive" | "snooze" | "bookmark" | "unbookmark"

export interface InboxLinkedRef {
  id: string
  number: number
  title: string
  state: string
}

export interface InboxStateRecord {
  itemKey: string
  itemType: string
  repoId: string
  sessionId: string | null
  issueId?: string | null
  prId?: string | null
  triageStatus: InboxTriageStatus
  eventType: InboxEventType
  previewText: string
  snoozedUntil: number | null
  readAt: number | null
  archivedAt: number | null
  bookmarkedAt?: number | null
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
  itemKey?: string
  itemType?: InboxItemType
  repoId: string
  eventType?: InboxEventType
  action?: InboxAction | "batch"
  at: number
}

export interface InboxItemDto {
  itemKey: string
  itemType?: InboxItemType
  source?: InboxSource
  scheduledTaskId?: string | null
  scheduledTaskName?: string | null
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
  issueNumber?: number | null
  prId?: string | null
  prNumber?: number | null
  entityState?: string | null
  triageStatus: InboxTriageStatus
  eventType: InboxEventType
  liveStatus: string
  previewText: string
  readAt: number | null
  archivedAt: number | null
  bookmarkedAt?: number | null
  snoozedUntil: number | null
  lastEventAt: number
  linkCount: number
  linkedIssues?: InboxLinkedRef[]
  linkedPrs?: InboxLinkedRef[]
  todoDone?: number
  todoTotal?: number
  sessionCompletedAt: number | null
}

export interface InboxCounts {
  inbox: number
  unread: number
  running: number
  bookmarked: number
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
const PENDING_POLICY_TTL_MS = 60_000
const RECENT_ERROR_TTL_MS = 10 * 60_000
const MAX_RECENT_ERRORS = 500

// Short-lived policy registry covering the brief window between client.prompt()
// and scheduled_task_runs persistence so early SSE events respect task policy.
const pendingSessionInboxPolicies = new Map<string, { policy: InboxNotifyPolicy; expiresAt: number }>()
// Recent runtime error cache so scheduled tasks with inboxNotifyPolicy="never"
// still accurately detect errors during reconciliation and auto-pause.
const recentSessionErrors = new Map<string, { message: string; expiresAt: number }>()

export function registerSessionInboxPolicy(sessionId: string, policy: InboxNotifyPolicy): void {
  const now = Date.now()
  if (pendingSessionInboxPolicies.size > 200) {
    for (const [sid, entry] of pendingSessionInboxPolicies) {
      if (entry.expiresAt <= now) pendingSessionInboxPolicies.delete(sid)
    }
  }
  pendingSessionInboxPolicies.set(sessionId, { policy, expiresAt: now + PENDING_POLICY_TTL_MS })
}

function getPendingSessionInboxPolicy(sessionId: string): InboxNotifyPolicy | null {
  const entry = pendingSessionInboxPolicies.get(sessionId)
  if (!entry) return null
  if (entry.expiresAt <= Date.now()) {
    pendingSessionInboxPolicies.delete(sessionId)
    return null
  }
  return entry.policy
}

function recordRecentSessionError(sessionId: string, message: string): void {
  const now = Date.now()
  if (recentSessionErrors.size >= MAX_RECENT_ERRORS) {
    for (const [sid, entry] of recentSessionErrors) {
      if (entry.expiresAt <= now) recentSessionErrors.delete(sid)
    }
    if (recentSessionErrors.size >= MAX_RECENT_ERRORS) {
      const oldestKey = recentSessionErrors.keys().next().value
      if (oldestKey) recentSessionErrors.delete(oldestKey)
    }
  }
  recentSessionErrors.set(sessionId, { message, expiresAt: now + RECENT_ERROR_TTL_MS })
}

export function getRecentSessionError(sessionId: string): string | null {
  const entry = recentSessionErrors.get(sessionId)
  if (!entry) return null
  if (entry.expiresAt <= Date.now()) {
    recentSessionErrors.delete(sessionId)
    return null
  }
  return entry.message
}

export function parseInboxSources(raw?: string | string[] | null): InboxSource[] | undefined {
  if (!raw) return undefined
  const tokens = Array.isArray(raw) ? raw.flatMap((s) => s.split(",")) : raw.split(",")
  const out: InboxSource[] = []
  for (const token of tokens) {
    const trimmed = token.trim()
    if (VALID_INBOX_SOURCES.has(trimmed) && !out.includes(trimmed as InboxSource)) {
      out.push(trimmed as InboxSource)
    }
  }
  if (out.length === 0 || out.length === ALL_INBOX_SOURCES.length) return undefined
  return out
}

export function resolveInboxItemSource(
  item: Pick<InboxItemDto, "itemType" | "source" | "scheduledTaskId" | "sessionTitle">,
): InboxSource {
  if (item.source && VALID_INBOX_SOURCES.has(item.source)) return item.source
  if (item.itemType === "issue") return "issue"
  if (item.itemType === "pr") return "pr"
  if (item.scheduledTaskId || item.sessionTitle?.startsWith("[定时] ")) return "scheduled"
  return "session"
}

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

export function parseExplicitInboxNotifyPolicy(raw: string | null | undefined): InboxNotifyPolicy | null {
  if (raw === "always" || raw === "errors_only" || raw === "never") return raw
  return null
}

export function shouldSuppressSessionInboxEvent(params: {
  policy: InboxNotifyPolicy | null
  eventType: InboxEventType
  hasExistingRow: boolean
}): boolean {
  const { policy, eventType, hasExistingRow } = params
  if (!policy) return false
  if (policy === "never") return true
  if (hasExistingRow) return false
  return !shouldNotifyInboxForScheduledTask(policy, eventType)
}

export function inboxItemKey(sessionId: string): string {
  return `session:${sessionId}`
}

export function issueInboxItemKey(issueId: string): string {
  return `issue:${issueId}`
}

export function prInboxItemKey(prId: string): string {
  return `pr:${prId}`
}

export function resolveInboxItemKey(idOrKey: string): string {
  if (idOrKey.startsWith("session:") || idOrKey.startsWith("issue:") || idOrKey.startsWith("pr:")) {
    return idOrKey
  }
  return inboxItemKey(idOrKey)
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
      bookmarkedAt: null,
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

  // Keep bookmarked items inside the Bookmarks section while refreshing their preview
  // and unread dot; archived / snoozed items float back to Inbox as unread.
  const keepBookmarked = existing.triageStatus === "bookmarked"
  return {
    ...existing,
    repoId: params.repoId,
    triageStatus: keepBookmarked ? "bookmarked" : "inbox",
    eventType: params.eventType,
    previewText: nextPreview,
    snoozedUntil: null,
    archivedAt: null,
    bookmarkedAt: keepBookmarked ? (existing.bookmarkedAt ?? now) : null,
    readAt: null,
    lastEventAt: Math.max(eventAt, existing.lastEventAt),
    updatedAt: now,
  }
}

export function computeNextEntityInboxRow(
  existing: InboxStateRecord | null,
  params: {
    itemType: "issue" | "pr"
    entityId: string
    repoId: string
    eventType: InboxEventType
    previewText?: string
    eventAt?: number
  },
  now = Date.now(),
): InboxStateRecord {
  const eventAt = params.eventAt ?? now
  const nextPreview = truncatePreview(params.previewText ?? "") || existing?.previewText || ""
  const itemKey = params.itemType === "issue" ? issueInboxItemKey(params.entityId) : prInboxItemKey(params.entityId)

  if (!existing) {
    return {
      itemKey,
      itemType: params.itemType,
      repoId: params.repoId,
      sessionId: null,
      issueId: params.itemType === "issue" ? params.entityId : null,
      prId: params.itemType === "pr" ? params.entityId : null,
      triageStatus: "inbox",
      eventType: params.eventType,
      previewText: nextPreview,
      snoozedUntil: null,
      readAt: null,
      archivedAt: null,
      bookmarkedAt: null,
      lastEventAt: eventAt,
      createdAt: now,
      updatedAt: now,
    }
  }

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

  const keepBookmarked = existing.triageStatus === "bookmarked"
  return {
    ...existing,
    repoId: params.repoId,
    triageStatus: keepBookmarked ? "bookmarked" : "inbox",
    eventType: params.eventType,
    previewText: nextPreview,
    snoozedUntil: null,
    archivedAt: null,
    bookmarkedAt: keepBookmarked ? (existing.bookmarkedAt ?? now) : null,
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
  if (item.eventType === "error" || item.eventType === "pr_conflict") return 1
  if (item.readAt === null) return 2
  return 3
}

export function sortInboxItems(items: InboxItemDto[], bucket: InboxBucket): InboxItemDto[] {
  const copy = [...items]
  if (bucket === "bookmarked") {
    return copy.sort((a, b) => (b.bookmarkedAt ?? b.lastEventAt) - (a.bookmarkedAt ?? a.lastEventAt))
  }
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
    issueId: row.issueId,
    prId: row.prId,
    triageStatus: (row.triageStatus as InboxTriageStatus) || "inbox",
    eventType: (row.eventType as InboxEventType) || "completed",
    previewText: row.previewText,
    snoozedUntil: row.snoozedUntil,
    readAt: row.readAt,
    archivedAt: row.archivedAt,
    bookmarkedAt: row.bookmarkedAt,
    lastEventAt: row.lastEventAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }
}

export async function recordIssueInboxEvent(params: {
  repoId: string
  issueId: string
  eventType: "issue_comment" | "issue_updated"
  previewText?: string
  eventAt?: number
}): Promise<void> {
  try {
    const key = issueInboxItemKey(params.issueId)
    const [existingRow] = await db.select().from(inboxStates).where(eq(inboxStates.itemKey, key)).limit(1)
    const now = Date.now()
    const next = computeNextEntityInboxRow(
      existingRow ? toRecordFromDb(existingRow) : null,
      {
        itemType: "issue",
        entityId: params.issueId,
        repoId: params.repoId,
        eventType: params.eventType,
        previewText: params.previewText,
        eventAt: params.eventAt,
      },
      now,
    )

    await db
      .insert(inboxStates)
      .values({
        ...next,
        issueId: params.issueId,
        prId: null,
      })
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
          bookmarkedAt: next.bookmarkedAt ?? null,
          lastEventAt: next.lastEventAt,
          updatedAt: next.updatedAt,
        },
      })

    emitInboxChange({
      type: "inbox.changed",
      sessionId: "",
      itemKey: key,
      itemType: "issue",
      repoId: params.repoId,
      eventType: next.eventType,
      at: now,
    })
  } catch (err) {
    logger.debug({ err, issueId: params.issueId, eventType: params.eventType }, "inbox recordIssueInboxEvent skipped")
  }
}

export async function recordPrInboxEvent(params: {
  repoId: string
  prId: string
  eventType: "pr_opened" | "pr_conflict" | "pr_comment"
  previewText?: string
  eventAt?: number
}): Promise<void> {
  try {
    const key = prInboxItemKey(params.prId)
    const [existingRow] = await db.select().from(inboxStates).where(eq(inboxStates.itemKey, key)).limit(1)
    const now = Date.now()
    const next = computeNextEntityInboxRow(
      existingRow ? toRecordFromDb(existingRow) : null,
      {
        itemType: "pr",
        entityId: params.prId,
        repoId: params.repoId,
        eventType: params.eventType,
        previewText: params.previewText,
        eventAt: params.eventAt,
      },
      now,
    )

    await db
      .insert(inboxStates)
      .values({
        ...next,
        issueId: null,
        prId: params.prId,
      })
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
          bookmarkedAt: next.bookmarkedAt ?? null,
          lastEventAt: next.lastEventAt,
          updatedAt: next.updatedAt,
        },
      })

    emitInboxChange({
      type: "inbox.changed",
      sessionId: "",
      itemKey: key,
      itemType: "pr",
      repoId: params.repoId,
      eventType: next.eventType,
      at: now,
    })
  } catch (err) {
    logger.debug({ err, prId: params.prId, eventType: params.eventType }, "inbox recordPrInboxEvent skipped")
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
    if (params.eventType === "error") {
      recordRecentSessionError(params.sessionId, truncatePreview(params.previewText ?? "") || "执行出错")
    }

    const [sessionRow] = await db
      .select({
        id: sessions.id,
        title: sessions.title,
        repoId: sessions.repoId,
        parentId: sessions.parentId,
        completedAt: sessions.completedAt,
        inboxNotifyPolicy: sessions.inboxNotifyPolicy,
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

    // Resolve effective inbox notification policy:
    // 1. Live scheduled task policy (if this session belongs to a scheduled task run)
    // 2. Persisted session-level policy (covers delegated tasks locally & on remote peers, >60s, restarts, follow-ups)
    // 3. Fallback delegation lookup (defensive coverage for legacy delegated sessions without persisted policy)
    // 4. Short-lived in-memory policy registry (for early SSE events before DB commit)
    const [schedRow] = await db
      .select({ inboxNotifyPolicy: scheduledTasks.inboxNotifyPolicy })
      .from(scheduledTaskRuns)
      .innerJoin(scheduledTasks, eq(scheduledTaskRuns.taskId, scheduledTasks.id))
      .where(eq(scheduledTaskRuns.sessionId, params.sessionId))
      .limit(1)

    let policy: InboxNotifyPolicy | null = schedRow
      ? normalizeInboxNotifyPolicy(schedRow.inboxNotifyPolicy)
      : parseExplicitInboxNotifyPolicy(sessionRow.inboxNotifyPolicy)

    if (!policy) {
      const [delegRow] = await db
        .select({
          parentRepoId: taskDelegations.parentRepoId,
          parentSessionId: taskDelegations.parentSessionId,
        })
        .from(taskDelegations)
        .where(eq(taskDelegations.childSessionId, params.sessionId))
        .limit(1)
      if (delegRow) {
        if (delegRow.parentRepoId === "__commander__") {
          policy = "never"
        } else {
          const [parentAgent] = await db
            .select({ role: customAgents.role })
            .from(sessions)
            .innerJoin(customAgents, eq(sessions.customAgentId, customAgents.id))
            .where(eq(sessions.id, delegRow.parentSessionId))
            .limit(1)
          policy = parentAgent?.role === "commander" ? "never" : "errors_only"
        }
      }
    }

    if (!policy) {
      policy = getPendingSessionInboxPolicy(params.sessionId)
    }

    // Enforce policy:
    // - "never": always suppress (even if an existing row somehow existed)
    // - "errors_only": gate NEW inbox entries to error / needs_input; once already in inbox,
    //   allow subsequent status updates so the item doesn't stay stuck in an outdated state.
    if (
      shouldSuppressSessionInboxEvent({ policy, eventType: params.eventType, hasExistingRow: Boolean(existingRow) })
    ) {
      return
    }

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
          bookmarkedAt: next.bookmarkedAt ?? null,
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

export async function handleSseInboxSignal(
  sessionId: string,
  eventType: string,
  props: Record<string, unknown>,
): Promise<void> {
  const signal = extractInboxEventFromSse(eventType, props)
  if (!signal) return
  await recordInboxEvent({
    sessionId,
    eventType: signal.eventType,
    previewText: signal.previewText,
  })
}

export async function applyInboxAction(
  idOrKey: string,
  action: InboxAction,
  opts?: { snoozedUntil?: number; syncSession?: boolean },
): Promise<InboxStateRecord | null> {
  const key = resolveInboxItemKey(idOrKey)
  const now = Date.now()
  const syncSession = opts?.syncSession !== false

  const [existingRow] = await db.select().from(inboxStates).where(eq(inboxStates.itemKey, key)).limit(1)
  let base: InboxStateRecord | null = existingRow ? toRecordFromDb(existingRow) : null

  // If the user interacts with a session/issue/pr that wasn't tracked yet, create its DB row first.
  if (!base) {
    if (key.startsWith("session:")) {
      const sid = key.slice("session:".length)
      const [sessionRow] = await db
        .select({ id: sessions.id, repoId: sessions.repoId, timeUpdated: sessions.timeUpdated })
        .from(sessions)
        .where(eq(sessions.id, sid))
        .limit(1)
      if (!sessionRow?.repoId) return null

      const preview = await extractLatestAssistantPreviewFromDb(sid)
      base = {
        itemKey: key,
        itemType: "session",
        repoId: sessionRow.repoId,
        sessionId: sid,
        issueId: null,
        prId: null,
        triageStatus: "inbox",
        eventType: "completed",
        previewText: preview,
        snoozedUntil: null,
        readAt: null,
        archivedAt: null,
        bookmarkedAt: null,
        lastEventAt: sessionRow.timeUpdated || now,
        createdAt: now,
        updatedAt: now,
      }
    } else if (key.startsWith("issue:")) {
      const iid = key.slice("issue:".length)
      const [issueRow] = await db
        .select({ id: issues.id, repoId: issues.repoId, title: issues.title, updatedAt: issues.updatedAt })
        .from(issues)
        .where(eq(issues.id, iid))
        .limit(1)
      if (!issueRow) return null
      base = {
        itemKey: key,
        itemType: "issue",
        repoId: issueRow.repoId,
        sessionId: null,
        issueId: iid,
        prId: null,
        triageStatus: "inbox",
        eventType: "issue_updated",
        previewText: truncatePreview(issueRow.title),
        snoozedUntil: null,
        readAt: null,
        archivedAt: null,
        bookmarkedAt: null,
        lastEventAt: issueRow.updatedAt || now,
        createdAt: now,
        updatedAt: now,
      }
    } else if (key.startsWith("pr:")) {
      const pid = key.slice("pr:".length)
      const [prRow] = await db
        .select({
          id: pullRequests.id,
          repoId: pullRequests.repoId,
          title: pullRequests.title,
          updatedAt: pullRequests.updatedAt,
        })
        .from(pullRequests)
        .where(eq(pullRequests.id, pid))
        .limit(1)
      if (!prRow) return null
      base = {
        itemKey: key,
        itemType: "pr",
        repoId: prRow.repoId,
        sessionId: null,
        issueId: null,
        prId: pid,
        triageStatus: "inbox",
        eventType: "pr_opened",
        previewText: truncatePreview(prRow.title),
        snoozedUntil: null,
        readAt: null,
        archivedAt: null,
        bookmarkedAt: null,
        lastEventAt: prRow.updatedAt || now,
        createdAt: now,
        updatedAt: now,
      }
    } else {
      return null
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
        bookmarkedAt: null,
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
        bookmarkedAt: null,
        snoozedUntil: null,
        updatedAt: now,
      }
      break
    case "bookmark":
      updated = {
        ...base,
        triageStatus: "bookmarked",
        bookmarkedAt: base.bookmarkedAt ?? now,
        archivedAt: null,
        snoozedUntil: null,
        readAt: base.readAt ?? now,
        updatedAt: now,
      }
      break
    case "unbookmark":
      updated = {
        ...base,
        triageStatus: "inbox",
        bookmarkedAt: null,
        archivedAt: null,
        snoozedUntil: null,
        readAt: base.readAt ?? now,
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
        bookmarkedAt: null,
        readAt: base.readAt ?? now,
        updatedAt: now,
      }
      break
    }
  }

  await db
    .insert(inboxStates)
    .values({
      ...updated,
      issueId: updated.issueId ?? null,
      prId: updated.prId ?? null,
      bookmarkedAt: updated.bookmarkedAt ?? null,
    })
    .onConflictDoUpdate({
      target: inboxStates.itemKey,
      set: {
        triageStatus: updated.triageStatus,
        snoozedUntil: updated.snoozedUntil,
        readAt: updated.readAt,
        archivedAt: updated.archivedAt,
        bookmarkedAt: updated.bookmarkedAt ?? null,
        updatedAt: updated.updatedAt,
      },
    })

  // Keep workspace session completion state in sync with inbox completion / reopen.
  if (syncSession && updated.itemType === "session" && updated.sessionId) {
    if (action === "archive") {
      await db
        .update(sessions)
        .set({ completedAt: sql`COALESCE(${sessions.completedAt}, ${now})` })
        .where(eq(sessions.id, updated.sessionId))
    } else if (action === "unarchive") {
      await db.update(sessions).set({ completedAt: null }).where(eq(sessions.id, updated.sessionId))
    }
  }

  emitInboxChange({
    type: "inbox.changed",
    sessionId: updated.sessionId ?? "",
    itemKey: updated.itemKey,
    itemType: (updated.itemType as InboxItemType) || "session",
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
  itemKeys?: string[]
  repoId?: string
  sources?: InboxSource[]
}): Promise<number> {
  const now = Date.now()
  let affected = 0
  let completedSessionIds: string[] = []

  let sourceAllowedKeys: string[] | null = null
  if (
    (params.action === "mark_all_read" || params.action === "archive_read") &&
    params.sources &&
    params.sources.length > 0 &&
    params.sources.length < ALL_INBOX_SOURCES.length
  ) {
    const allowedSet = new Set(params.sources)
    const candidateConds = [eq(inboxStates.triageStatus, "inbox")]
    if (params.repoId) candidateConds.push(eq(inboxStates.repoId, params.repoId))
    const candidates = await db
      .select({
        itemKey: inboxStates.itemKey,
        itemType: inboxStates.itemType,
        sessionId: inboxStates.sessionId,
        sessionTitle: sessions.title,
      })
      .from(inboxStates)
      .leftJoin(sessions, eq(inboxStates.sessionId, sessions.id))
      .where(and(...candidateConds))

    const candidateSessionIds = candidates.map((c) => c.sessionId).filter((id): id is string => Boolean(id))
    const schedSessionSet = new Set<string>()
    if (candidateSessionIds.length > 0) {
      const schedRows = await db
        .select({ sessionId: scheduledTaskRuns.sessionId })
        .from(scheduledTaskRuns)
        .where(inArray(scheduledTaskRuns.sessionId, candidateSessionIds))
      for (const r of schedRows) {
        if (r.sessionId) schedSessionSet.add(r.sessionId)
      }
    }

    sourceAllowedKeys = candidates
      .filter((c) => {
        const src = resolveInboxItemSource({
          itemType: c.itemType as InboxItemType,
          scheduledTaskId: c.sessionId && schedSessionSet.has(c.sessionId) ? "scheduled" : null,
          sessionTitle: c.sessionTitle ?? "",
        })
        return allowedSet.has(src)
      })
      .map((c) => c.itemKey)

    if (sourceAllowedKeys.length === 0) return 0
  }

  if (params.action === "mark_all_read") {
    const conds = [eq(inboxStates.triageStatus, "inbox"), isNull(inboxStates.readAt)]
    if (params.repoId) conds.push(eq(inboxStates.repoId, params.repoId))
    if (sourceAllowedKeys) conds.push(inArray(inboxStates.itemKey, sourceAllowedKeys))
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
    if (sourceAllowedKeys) conds.push(inArray(inboxStates.itemKey, sourceAllowedKeys))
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
  } else if (
    params.action === "archive" &&
    ((params.itemKeys && params.itemKeys.length > 0) || (params.sessionIds && params.sessionIds.length > 0))
  ) {
    const keys = [...(params.itemKeys ?? []).map(resolveInboxItemKey), ...(params.sessionIds ?? []).map(inboxItemKey)]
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
        or(isNull(sessions.inboxNotifyPolicy), eq(sessions.inboxNotifyPolicy, "always")),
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
      bookmarkedAt: null,
      lastEventAt: s.timeUpdated || s.timeCreated || now,
      createdAt: now,
      updatedAt: now,
    })
  }

  if (rows.length > 0) {
    await db.insert(inboxStates).values(rows).onConflictDoNothing()
  }
}

export async function collectLiveStatusesAcrossRepos(repoIds: string[]): Promise<Map<string, string>> {
  const statusMap = new Map<string, string>()
  const uniqueRepoIds = Array.from(new Set(repoIds))
  if (uniqueRepoIds.length === 0) return statusMap
  const { runtimeManager } = await import("./process-manager")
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
  sources?: InboxSource[]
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
      sessionParentId: sessions.parentId,
      sessionInboxNotifyPolicy: sessions.inboxNotifyPolicy,
      agent: sessions.agent,
      customAgentId: sessions.customAgentId,
      runtimeType: sessions.runtimeType,
      sessionIssueId: sessions.issueId,
      sessionCompletedAt: sessions.completedAt,
      repoName: repos.name,
      repoLocalPath: repos.localPath,
      customAgentName: customAgents.name,
      issueNumber: issues.number,
      issueTitle: issues.title,
      issueState: issues.state,
      prNumber: pullRequests.number,
      prTitle: pullRequests.title,
      prState: pullRequests.state,
      prMergeable: pullRequests.mergeable,
    })
    .from(inboxStates)
    .innerJoin(repos, eq(inboxStates.repoId, repos.id))
    .leftJoin(sessions, eq(inboxStates.sessionId, sessions.id))
    .leftJoin(customAgents, eq(sessions.customAgentId, customAgents.id))
    .leftJoin(issues, eq(inboxStates.issueId, issues.id))
    .leftJoin(pullRequests, eq(inboxStates.prId, pullRequests.id))
    .orderBy(desc(inboxStates.lastEventAt))
    .limit(250)

  const validSessionRows = rows.filter(
    (r) =>
      r.state.itemType === "session" &&
      Boolean(r.state.sessionId) &&
      r.sessionTitle !== null &&
      r.sessionParentId === null &&
      !r.sessionTitle.startsWith("[internal]") &&
      r.sessionInboxNotifyPolicy !== "never",
  )

  const sessionIds = validSessionRows.map((r) => r.state.sessionId as string)
  const derivedTargets = validSessionRows.map((r) => ({
    id: r.state.sessionId as string,
    title: r.sessionTitle ?? "",
  }))
  await fillDerivedSessionTitles(derivedTargets)
  const derivedTitleMap = new Map(derivedTargets.map((t) => [t.id, t.title]))

  const linkedIssuesMap = new Map<string, InboxLinkedRef[]>()
  const linkedPrsMap = new Map<string, InboxLinkedRef[]>()
  const todoStatsMap = new Map<string, { done: number; total: number }>()
  const scheduledRunMap = new Map<string, { taskId: string; taskName: string | null }>()

  if (sessionIds.length > 0) {
    const [linkRows, todoRows, scheduledRunRows] = await Promise.all([
      db
        .select({
          sessionId: sessionLinks.sessionId,
          type: sessionLinks.type,
          targetId: sessionLinks.targetId,
        })
        .from(sessionLinks)
        .where(inArray(sessionLinks.sessionId, sessionIds)),
      db
        .select({
          sessionId: todos.sessionId,
          status: todos.status,
        })
        .from(todos)
        .where(inArray(todos.sessionId, sessionIds)),
      db
        .select({
          sessionId: scheduledTaskRuns.sessionId,
          taskId: scheduledTaskRuns.taskId,
          taskName: scheduledTasks.name,
        })
        .from(scheduledTaskRuns)
        .leftJoin(scheduledTasks, eq(scheduledTaskRuns.taskId, scheduledTasks.id))
        .where(inArray(scheduledTaskRuns.sessionId, sessionIds)),
    ])

    for (const sr of scheduledRunRows) {
      if (sr.sessionId && !scheduledRunMap.has(sr.sessionId)) {
        scheduledRunMap.set(sr.sessionId, { taskId: sr.taskId, taskName: sr.taskName ?? null })
      }
    }

    for (const tr of todoRows) {
      const prev = todoStatsMap.get(tr.sessionId) ?? { done: 0, total: 0 }
      prev.total += 1
      const st = tr.status.toLowerCase()
      if (st === "completed" || st === "cancelled" || st === "done") prev.done += 1
      todoStatsMap.set(tr.sessionId, prev)
    }

    const issueIdsToFetch = new Set<string>()
    const prIdsToFetch = new Set<string>()
    for (const r of validSessionRows) {
      if (r.sessionIssueId) issueIdsToFetch.add(r.sessionIssueId)
    }
    for (const lr of linkRows) {
      if (lr.type === "issue") issueIdsToFetch.add(lr.targetId)
      else if (lr.type === "pr") prIdsToFetch.add(lr.targetId)
    }

    const [issueMetaRows, prMetaRows] = await Promise.all([
      issueIdsToFetch.size > 0
        ? db
            .select({ id: issues.id, number: issues.number, title: issues.title, state: issues.state })
            .from(issues)
            .where(inArray(issues.id, Array.from(issueIdsToFetch)))
        : Promise.resolve([]),
      prIdsToFetch.size > 0
        ? db
            .select({
              id: pullRequests.id,
              number: pullRequests.number,
              title: pullRequests.title,
              state: pullRequests.state,
            })
            .from(pullRequests)
            .where(inArray(pullRequests.id, Array.from(prIdsToFetch)))
        : Promise.resolve([]),
    ])

    const issueMetaMap = new Map(issueMetaRows.map((i) => [i.id, i]))
    const prMetaMap = new Map(prMetaRows.map((p) => [p.id, p]))

    const addIssueRef = (sid: string, id: string) => {
      const meta = issueMetaMap.get(id)
      if (!meta) return
      const list = linkedIssuesMap.get(sid) ?? []
      if (!list.some((x) => x.id === meta.id)) {
        list.push(meta)
        linkedIssuesMap.set(sid, list)
      }
    }

    const addPrRef = (sid: string, id: string) => {
      const meta = prMetaMap.get(id)
      if (!meta) return
      const list = linkedPrsMap.get(sid) ?? []
      if (!list.some((x) => x.id === meta.id)) {
        list.push(meta)
        linkedPrsMap.set(sid, list)
      }
    }

    for (const r of validSessionRows) {
      if (r.sessionIssueId && r.state.sessionId) addIssueRef(r.state.sessionId, r.sessionIssueId)
    }
    for (const lr of linkRows) {
      if (lr.type === "issue") addIssueRef(lr.sessionId, lr.targetId)
      else if (lr.type === "pr") addPrRef(lr.sessionId, lr.targetId)
    }
  }

  const allItems: InboxItemDto[] = []
  for (const r of rows) {
    if (r.state.itemType === "issue") {
      if (!r.state.issueId || r.issueNumber == null || r.issueTitle == null) continue
      allItems.push({
        itemKey: r.state.itemKey,
        itemType: "issue",
        source: "issue",
        scheduledTaskId: null,
        scheduledTaskName: null,
        sessionId: "",
        repoId: r.state.repoId,
        repoName: r.repoName,
        repoLocalPath: r.repoLocalPath,
        sessionTitle: `#${r.issueNumber} ${r.issueTitle}`,
        agent: null,
        customAgentId: null,
        customAgentName: null,
        runtimeType: "",
        issueId: r.state.issueId,
        issueNumber: r.issueNumber,
        prId: null,
        prNumber: null,
        entityState: r.issueState,
        triageStatus: (r.state.triageStatus as InboxTriageStatus) || "inbox",
        eventType: (r.state.eventType as InboxEventType) || "issue_comment",
        liveStatus: "idle",
        previewText: r.state.previewText,
        readAt: r.state.readAt,
        archivedAt: r.state.archivedAt,
        bookmarkedAt: r.state.bookmarkedAt,
        snoozedUntil: r.state.snoozedUntil,
        lastEventAt: r.state.lastEventAt,
        linkCount: 0,
        sessionCompletedAt: null,
      })
      continue
    }

    if (r.state.itemType === "pr") {
      if (!r.state.prId || r.prNumber == null || r.prTitle == null) continue
      allItems.push({
        itemKey: r.state.itemKey,
        itemType: "pr",
        source: "pr",
        scheduledTaskId: null,
        scheduledTaskName: null,
        sessionId: "",
        repoId: r.state.repoId,
        repoName: r.repoName,
        repoLocalPath: r.repoLocalPath,
        sessionTitle: `#${r.prNumber} ${r.prTitle}`,
        agent: null,
        customAgentId: null,
        customAgentName: null,
        runtimeType: "",
        issueId: null,
        issueNumber: null,
        prId: r.state.prId,
        prNumber: r.prNumber,
        entityState: r.prState,
        triageStatus: (r.state.triageStatus as InboxTriageStatus) || "inbox",
        eventType: (r.state.eventType as InboxEventType) || "pr_opened",
        liveStatus: "idle",
        previewText: r.state.previewText,
        readAt: r.state.readAt,
        archivedAt: r.state.archivedAt,
        bookmarkedAt: r.state.bookmarkedAt,
        snoozedUntil: r.state.snoozedUntil,
        lastEventAt: r.state.lastEventAt,
        linkCount: 0,
        sessionCompletedAt: null,
      })
      continue
    }

    // Session item
    if (
      !r.state.sessionId ||
      r.sessionTitle === null ||
      r.sessionParentId !== null ||
      r.sessionTitle.startsWith("[internal]") ||
      r.sessionInboxNotifyPolicy === "never"
    ) {
      continue
    }
    const sid = r.state.sessionId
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

    const linkedIssues = linkedIssuesMap.get(sid) ?? []
    const linkedPrs = linkedPrsMap.get(sid) ?? []
    const todoStat = todoStatsMap.get(sid)
    const schedMeta = scheduledRunMap.get(sid)
    const resolvedTitle = derivedTitleMap.get(sid) || r.sessionTitle
    const isScheduled = Boolean(schedMeta) || resolvedTitle.startsWith("[定时] ")

    allItems.push({
      itemKey: r.state.itemKey,
      itemType: "session",
      source: isScheduled ? "scheduled" : "session",
      scheduledTaskId: schedMeta?.taskId ?? null,
      scheduledTaskName: schedMeta?.taskName ?? null,
      sessionId: sid,
      repoId: r.state.repoId,
      repoName: r.repoName,
      repoLocalPath: r.repoLocalPath,
      sessionTitle: resolvedTitle,
      agent: r.agent,
      customAgentId: r.customAgentId,
      customAgentName: r.customAgentName,
      runtimeType: r.runtimeType ?? "opencode",
      issueId: r.sessionIssueId,
      issueNumber: linkedIssues[0]?.number ?? null,
      prId: linkedPrs[0]?.id ?? null,
      prNumber: linkedPrs[0]?.number ?? null,
      entityState: null,
      triageStatus: (r.state.triageStatus as InboxTriageStatus) || "inbox",
      eventType: effectiveEventType,
      liveStatus,
      previewText: r.state.previewText,
      readAt: r.state.readAt,
      archivedAt: r.state.archivedAt,
      bookmarkedAt: r.state.bookmarkedAt,
      snoozedUntil: r.state.snoozedUntil,
      lastEventAt: r.state.lastEventAt,
      linkCount: linkedIssues.length + linkedPrs.length,
      linkedIssues,
      linkedPrs,
      todoDone: todoStat?.done ?? 0,
      todoTotal: todoStat?.total ?? 0,
      sessionCompletedAt: r.sessionCompletedAt,
    })
  }

  return buildInboxListResponse(allItems, bucket, {
    repoId: params?.repoId,
    agent: params?.agent,
    sources: params?.sources,
  })
}

export function isInboxItemActivelyRunning(item: Pick<InboxItemDto, "liveStatus" | "eventType">): boolean {
  return (item.liveStatus === "busy" || item.liveStatus === "retry") && item.eventType !== "needs_input"
}

export function buildInboxListResponse(
  allItems: InboxItemDto[],
  bucket: InboxBucket,
  filters?: { repoId?: string; agent?: string; sources?: InboxSource[] },
): InboxListResponse {
  // Apply persistent source filter BEFORE computing counts so hidden sources
  // (e.g. scheduled tasks) do not inflate unread badges or bucket counters.
  const hasSourceSubset =
    Boolean(filters?.sources) &&
    (filters?.sources?.length ?? 0) > 0 &&
    (filters?.sources?.length ?? 0) < ALL_INBOX_SOURCES.length
  const allowedSources = hasSourceSubset ? new Set(filters?.sources) : null
  const scopedItems = allowedSources
    ? allItems.filter((item) => allowedSources.has(resolveInboxItemSource(item)))
    : allItems

  // Apply optional repo & agent filters after computing bucket counts (counts stay global across repos)
  const counts: InboxCounts = {
    inbox: 0,
    unread: 0,
    running: 0,
    bookmarked: 0,
    snoozed: 0,
    archived: 0,
  }
  for (const item of scopedItems) {
    const activelyRunning = isInboxItemActivelyRunning(item)
    if (item.triageStatus === "bookmarked") {
      counts.bookmarked += 1
      if (activelyRunning) counts.running += 1
      continue
    }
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

  let filtered = scopedItems.filter((item) => {
    const activelyRunning = isInboxItemActivelyRunning(item)
    if (bucket === "running") return activelyRunning
    if (bucket === "bookmarked") return item.triageStatus === "bookmarked"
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
