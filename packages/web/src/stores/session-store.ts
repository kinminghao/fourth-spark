/*
 * Central Zustand store: session list, per-session messages/todos/status, and
 * the actions that mutate them from both user intent and SSE events.
 *
 * All API-calling actions receive `repoId` as an explicit parameter — no
 * cross-store getState() reads.  UI notifications go through the lightweight
 * `notify()` / `removeNotification()` abstraction (see notifications.ts).
 */

import { create } from "zustand"
import type {
  Message,
  MessagePart,
  PromptFile,
  Session,
  SessionLinkSummary,
  SessionLinks,
  Todo,
} from "../lib/api-client"
import * as api from "../lib/api-client"
import { MESSAGES_PAGE_SIZE, SESSIONS_LOAD_LIMIT } from "../lib/constants"

type SessionFilter = "active" | "all"

import { isQuestionPending, isQuestionPendingInMessages, isQuestionTool } from "../lib/message-parts"
import { notify, removeNotification } from "./notifications"

/** Monotonic version counter for stale-response discarding on loadSessions. */
let _loadVersion = 0
/** Per-session monotonic counter for stale-response discarding on refreshSessionData. */
const _refreshSeq: Record<string, number> = {}

function questionToastId(sessionId: string): string {
  return `question-${sessionId}`
}

function fireQuestionToast(sessionId: string, sessions: Session[]): void {
  const session = sessions.find((s) => s.id === sessionId)
  const label = session?.title || sessionId.slice(-8)
  notify(`${label} — 等待回复`, "warning", sessionId, { id: questionToastId(sessionId), persistent: true })
}

function hasAnyPendingQuestion(msgs: Message[]): boolean {
  for (let i = 0; i < msgs.length; i++) {
    if (msgs[i].parts?.some((p) => isQuestionPendingInMessages(msgs, i, p))) return true
  }
  return false
}

export const EMPTY_MESSAGES: readonly Message[] = []
export const EMPTY_TODOS: readonly Todo[] = []
export const EMPTY_QUEUE: readonly string[] = []

const _pendingQueueMarks: Record<string, number> = {}
const _manualTitles = new Set<string>()
const _optimisticBusyUntil: Record<string, number> = {}
const OPTIMISTIC_BUSY_WINDOW_MS = 4_000

function partKey(part: MessagePart): string | undefined {
  return part.id ?? part.callID
}

function partText(part: MessagePart): string {
  return part.content ?? part.text ?? ""
}

function isTerminalPartStatus(status: string | undefined): boolean {
  return status === "completed" || status === "failed" || status === "error"
}

function mergeLiveMessage(snapshotMsg: Message, liveMsg: Message): Message {
  const snapParts = snapshotMsg.parts ? snapshotMsg.parts.map((p) => ({ ...p })) : []
  const liveParts = liveMsg.parts ?? []
  if (liveParts.length === 0) return snapshotMsg

  const snapIndexByKey = new Map<string, number>()
  for (let i = 0; i < snapParts.length; i++) {
    const key = partKey(snapParts[i])
    if (key) snapIndexByKey.set(key, i)
  }

  for (const livePart of liveParts) {
    const key = partKey(livePart)
    const snapIdx = key ? snapIndexByKey.get(key) : undefined
    if (snapIdx !== undefined) {
      const snapPart = snapParts[snapIdx]
      if (snapPart.type === "text" || snapPart.type === "thinking" || snapPart.type === "reasoning") {
        const snapText = partText(snapPart)
        const liveText = partText(livePart)
        // Never regress a live streaming part to a shorter stale snapshot;
        // if liveText is a strict extension of snapText, keep the live text.
        if (liveText.length > snapText.length && liveText.startsWith(snapText)) {
          snapParts[snapIdx] =
            snapPart.content !== undefined ? { ...snapPart, content: liveText } : { ...snapPart, text: liveText }
        }
      } else {
        const snapStatus = snapPart.state?.status
        const liveStatus = livePart.state?.status
        if (!isTerminalPartStatus(snapStatus) && isTerminalPartStatus(liveStatus)) {
          snapParts[snapIdx] = {
            ...snapPart,
            ...livePart,
            state: { ...(snapPart.state ?? {}), ...(livePart.state ?? {}) },
          }
        }
      }
    } else {
      // Live part arrived via SSE after the snapshot was taken.
      snapParts.push({ ...livePart })
      if (key) snapIndexByKey.set(key, snapParts.length - 1)
    }
  }

  return { ...snapshotMsg, parts: snapParts }
}

/**
 * Reconcile a fetched server message snapshot with live in-memory SSE messages
 * so events arriving during the fetch window are neither lost nor duplicated,
 * and idle sessions converge cleanly to server/PostgreSQL truth.
 */
export function mergeSnapshotMessages(
  current: readonly Message[],
  snapshot: readonly Message[],
  opts: { isBusy: boolean; revertMessageID?: string },
): Message[] {
  let effectiveSnap = [...snapshot]
  if (opts.revertMessageID) {
    const cutIdx = effectiveSnap.findIndex((m) => m.id === opts.revertMessageID)
    if (cutIdx >= 0) effectiveSnap = effectiveSnap.slice(0, cutIdx + 1)
    return effectiveSnap
  }

  if (current.length === 0) return effectiveSnap
  if (effectiveSnap.length === 0) return opts.isBusy ? [...current] : effectiveSnap

  const currentById = new Map<string, Message>()
  for (const msg of current) currentById.set(msg.id, msg)

  const snapIds = new Set(effectiveSnap.map((m) => m.id))
  const merged = effectiveSnap.map((snapMsg) => {
    const liveMsg = currentById.get(snapMsg.id)
    if (!liveMsg || !opts.isBusy) return snapMsg
    return mergeLiveMessage(snapMsg, liveMsg)
  })

  if (opts.isBusy) {
    // Preserve live messages appended after the snapshot's last known message
    // (e.g. a new assistant/user turn emitted via SSE while GET /messages was in-flight).
    let lastSharedIdx = -1
    for (let i = current.length - 1; i >= 0; i--) {
      if (snapIds.has(current[i].id)) {
        lastSharedIdx = i
        break
      }
    }
    const startIdx = lastSharedIdx >= 0 ? lastSharedIdx + 1 : 0
    for (let i = startIdx; i < current.length; i++) {
      const liveMsg = current[i]
      if (!snapIds.has(liveMsg.id)) {
        merged.push(liveMsg)
        snapIds.add(liveMsg.id)
      }
    }
  }

  return merged
}

async function refreshSessionLinks(
  repoId: string,
  id: string,
  set: (fn: (s: SessionState) => Partial<SessionState>) => void,
): Promise<void> {
  try {
    const [links, allLinks] = await Promise.all([
      api.getSessionLinks(repoId, id),
      api.getAllSessionLinks(repoId).catch(() => null),
    ])
    set((state) => {
      const next: Partial<SessionState> = { sessionLinks: { ...state.sessionLinks, [id]: links } }
      if (allLinks) next.allSessionLinks = allLinks
      return next
    })
  } catch {
    // best-effort
  }
}

interface MessagesMeta {
  total: number
  hasMore: boolean
  loading: boolean
}

interface SessionState {
  sessions: Session[]
  sessionScope: string | "all" | null
  sessionsByRepo: Record<string, Session[]>
  lastActiveSessionByRepo: Record<string, string | null>
  activeSessionId: string | null
  messages: Record<string, Message[]>
  messagesMeta: Record<string, MessagesMeta>
  todos: Record<string, Todo[]>
  sessionStatuses: Record<string, string>
  sessionOutcomes: Record<string, string>
  stoppingSessions: Record<string, boolean>
  errorReasons: Record<string, string>
  queuedMessageIds: Record<string, string[]>
  sessionLinks: Record<string, SessionLinks>
  allSessionLinks: Record<string, SessionLinkSummary>
  sessionModels: Record<string, string>
  sessionVariants: Record<string, string>
  sessionFilter: SessionFilter
  sessionSearch: string
  loadingSessions: boolean
  loadError: string | null
  sendError: string | null

  setSessionModel: (sessionId: string, model: string) => void
  setSessionVariant: (sessionId: string, variant: string) => void
  setSessionFilter: (filter: SessionFilter) => void
  setSessionSearch: (search: string) => void
  toggleSessionComplete: (repoId: string, id: string) => Promise<void>
  toggleSessionPin: (repoId: string, id: string) => Promise<void>
  loadSessions: (repoId: string) => Promise<void>
  loadAllSessions: () => Promise<void>
  reloadCurrentScope: (repoId: string) => Promise<void>
  switchScope: (scope: string | "all", opts?: { preserveActiveSessionId?: string | null }) => void
  createSession: (
    repoId: string,
    message: string,
    agent?: string,
    model?: string,
    variant?: string,
    issueId?: string,
    customAgentId?: string,
    files?: PromptFile[],
    configOptions?: Array<{ configId: string; value: string }>,
    runtimeType?: string,
  ) => Promise<Session | null>
  setActiveSession: (repoId: string, id: string) => Promise<void>
  refreshSessionData: (repoId: string, id: string) => Promise<void>
  loadMoreMessages: (repoId: string, sessionId: string) => Promise<void>
  addLink: (repoId: string, sessionId: string, type: "issue" | "pr", targetId: string) => Promise<boolean>
  removeLink: (repoId: string, sessionId: string, type: "issue" | "pr", targetId: string) => Promise<boolean>
  sendMessage: (
    repoId: string,
    content: string,
    model?: string,
    variant?: string,
    files?: PromptFile[],
  ) => Promise<boolean>
  replyQuestion: (repoId: string, answers: string[][], requestId?: string) => Promise<boolean>
  rejectQuestion: (repoId: string, requestId?: string) => Promise<void>
  abortSession: (repoId: string) => Promise<void>
  clearSessions: () => void
  updateMessage: (sessionId: string, message: Message) => void
  updateMessagePart: (sessionId: string, messageId: string, part: MessagePart) => void
  appendMessagePartDelta: (sessionId: string, messageId: string, partId: string, delta: string) => void
  updateTodos: (sessionId: string, todos: Todo[]) => void
  setSessionStatus: (sessionId: string, status: string, reason?: string, outcome?: string) => void
  bulkSetStatuses: (statuses: Record<string, string | { type: string; outcome?: string; reason?: string }>) => void
  updateSessionInfo: (info: Partial<Session> & { id: string }) => void
  notifyConfigWarning: (
    sessionId: string,
    warnings: Array<{ configId: string; desired: string; actual?: string; reason: string }>,
  ) => void
  renameSession: (repoId: string, id: string, title: string) => Promise<void>
  revertToMessage: (repoId: string, sessionId: string, messageID: string) => Promise<boolean>
}

export const useSessionStore = create<SessionState>((set, get) => ({
  sessions: [],
  sessionScope: null,
  sessionsByRepo: {},
  lastActiveSessionByRepo: {},
  activeSessionId: null,
  messages: {},
  messagesMeta: {},
  todos: {},
  sessionStatuses: {},
  sessionOutcomes: {},
  stoppingSessions: {},
  errorReasons: {},
  queuedMessageIds: {},
  sessionLinks: {},
  allSessionLinks: {},
  sessionModels: {},
  sessionVariants: {},
  sessionFilter: "active",
  sessionSearch: "",
  loadingSessions: false,
  loadError: null,
  sendError: null,

  setSessionModel: (sessionId, model) =>
    set((state) => ({
      sessionModels: { ...state.sessionModels, [sessionId]: model },
    })),
  setSessionVariant: (sessionId, variant) =>
    set((state) => ({
      sessionVariants: { ...state.sessionVariants, [sessionId]: variant },
    })),
  setSessionFilter: (filter) => set({ sessionFilter: filter }),
  setSessionSearch: (search) => set({ sessionSearch: search }),

  toggleSessionPin: async (repoId, id) => {
    const session = get().sessions.find((s) => s.id === id)
    if (!session) return
    const pinnedAt = session.pinnedAt ? null : Date.now()
    set((state) => ({
      sessions: state.sessions.map((s) => (s.id === id ? { ...s, pinnedAt: pinnedAt ?? undefined } : s)),
    }))
    try {
      await api.updateSessionPinned(repoId, id, pinnedAt)
    } catch {
      await get().loadSessions(repoId)
    }
  },

  toggleSessionComplete: async (repoId, id) => {
    const session = get().sessions.find((s) => s.id === id)
    if (!session) return
    const completedAt = session.completedAt ? null : Date.now()
    set((state) => ({
      sessions: state.sessions.map((s) => (s.id === id ? { ...s, completedAt: completedAt ?? undefined } : s)),
    }))
    try {
      await api.updateSessionCompleted(repoId, id, completedAt)
    } catch {
      await get().loadSessions(repoId)
    }
  },

  loadSessions: async (repoId) => {
    const version = ++_loadVersion
    const hasCache = (get().sessionsByRepo[repoId]?.length ?? 0) > 0
    if (!hasCache) set({ loadingSessions: true, loadError: null })
    else set({ loadError: null })
    try {
      const [result, allLinks, statuses] = await Promise.all([
        api.listSessions(repoId, { limit: SESSIONS_LOAD_LIMIT }),
        api.getAllSessionLinks(repoId).catch(() => null),
        api.getAllSessionStatuses(repoId).catch(() => null),
      ])
      if (_loadVersion !== version) return
      const normalized = result.items.map((s) => (s.repoId ? s : { ...s, repoId }))
      set((state) => {
        const shouldApplyList = state.sessionScope === repoId || state.sessionScope === null
        const next: Partial<SessionState> = {
          sessionsByRepo: { ...state.sessionsByRepo, [repoId]: normalized },
          loadingSessions: false,
        }
        if (shouldApplyList) next.sessions = normalized
        if (allLinks) next.allSessionLinks = { ...state.allSessionLinks, ...allLinks }
        if (statuses) {
          const nextStatuses = { ...state.sessionStatuses }
          const nextOutcomes = { ...state.sessionOutcomes }
          const nextErrors = { ...state.errorReasons }
          for (const [id, raw] of Object.entries(statuses)) {
            const entry = raw as { type?: string; outcome?: string; reason?: string }
            if (entry?.type) nextStatuses[id] = entry.type
            if (entry?.outcome) nextOutcomes[id] = entry.outcome
            if (entry?.reason) nextErrors[id] = entry.reason
          }
          next.sessionStatuses = nextStatuses
          next.sessionOutcomes = nextOutcomes
          next.errorReasons = nextErrors
        }
        return next
      })
    } catch (error) {
      if (_loadVersion !== version) return
      set({
        loadingSessions: false,
        loadError: error instanceof Error ? error.message : "Failed to load sessions",
      })
    }
  },

  loadAllSessions: async () => {
    const version = ++_loadVersion
    const hasCache = (get().sessionsByRepo.all?.length ?? 0) > 0
    if (!hasCache) set({ loadingSessions: true, loadError: null })
    else set({ loadError: null })
    try {
      const result = await api.listRunSessions({ limit: SESSIONS_LOAD_LIMIT })
      if (_loadVersion !== version) return
      set((state) => {
        const shouldApplyList = state.sessionScope === "all" || state.sessionScope === null
        const next: Partial<SessionState> = {
          sessionsByRepo: { ...state.sessionsByRepo, all: result.items },
          loadingSessions: false,
          sessionStatuses: { ...state.sessionStatuses, ...result.statuses },
          allSessionLinks: { ...state.allSessionLinks, ...result.allLinks },
        }
        if (shouldApplyList) next.sessions = result.items
        return next
      })
    } catch (error) {
      if (_loadVersion !== version) return
      set({
        loadingSessions: false,
        loadError: error instanceof Error ? error.message : "Failed to load sessions",
      })
    }
  },

  reloadCurrentScope: async (repoId) => {
    const scope = get().sessionScope
    if (scope === "all") {
      await get().loadAllSessions()
      return
    }
    if (scope === null || scope === repoId) {
      await get().loadSessions(repoId)
    }
  },

  switchScope: (scope, opts) => {
    set((state) => {
      const prevScope = state.sessionScope
      const nextLast = { ...state.lastActiveSessionByRepo }
      if (prevScope) {
        nextLast[prevScope] = state.activeSessionId
      }

      const cached = state.sessionsByRepo[scope]
      const restoredSessionId =
        opts && "preserveActiveSessionId" in opts ? (opts.preserveActiveSessionId ?? null) : (nextLast[scope] ?? null)

      if (restoredSessionId !== null) {
        nextLast[scope] = restoredSessionId
      }

      return {
        sessionScope: scope,
        lastActiveSessionByRepo: nextLast,
        sessions: cached ?? (prevScope === scope ? state.sessions : []),
        activeSessionId: restoredSessionId,
        sendError: null,
        loadError: null,
      }
    })
  },

  createSession: async (
    repoId,
    message,
    agent,
    model,
    variant,
    issueId,
    customAgentId,
    files,
    configOptions,
    runtimeType,
  ) => {
    set({ sendError: null })
    try {
      const session = await api.createSession(
        repoId,
        message,
        agent,
        model,
        variant,
        issueId,
        customAgentId,
        files,
        configOptions,
        runtimeType,
      )
      const createdSession = session.repoId ? session : { ...session, repoId }
      set((state) => {
        const nextSessions = [createdSession, ...state.sessions.filter((s) => s.id !== createdSession.id)]
        const nextByRepo = {
          ...state.sessionsByRepo,
          [repoId]: [createdSession, ...(state.sessionsByRepo[repoId] ?? []).filter((s) => s.id !== createdSession.id)],
        }
        if (state.sessionsByRepo.all) {
          nextByRepo.all = [createdSession, ...state.sessionsByRepo.all.filter((s) => s.id !== createdSession.id)]
        }
        const nextLast = { ...state.lastActiveSessionByRepo, [repoId]: createdSession.id }
        if (state.sessionScope) nextLast[state.sessionScope] = createdSession.id
        return {
          sessions: nextSessions,
          sessionsByRepo: nextByRepo,
          lastActiveSessionByRepo: nextLast,
          activeSessionId: createdSession.id,
          messages: { ...state.messages, [createdSession.id]: [] },
        }
      })
      _optimisticBusyUntil[session.id] = Date.now() + OPTIMISTIC_BUSY_WINDOW_MS
      get().setSessionStatus(session.id, "busy")
      if (issueId) {
        notify("已自动分配为处理人", "success")
      }
      return session
    } catch (error) {
      set({
        sendError: error instanceof Error ? error.message : "Failed to create session",
      })
      return null
    }
  },

  setActiveSession: async (repoId, id) => {
    set((state) => {
      const nextLast = { ...state.lastActiveSessionByRepo, [repoId]: id }
      if (state.sessionScope) nextLast[state.sessionScope] = id
      return { activeSessionId: id, lastActiveSessionByRepo: nextLast, sendError: null }
    })
    await get().refreshSessionData(repoId, id)
  },

  refreshSessionData: async (repoId, id) => {
    const seq = (_refreshSeq[id] ?? 0) + 1
    _refreshSeq[id] = seq
    const isInitialLoad = !get().messages[id] || get().messages[id].length === 0
    const msgsOpts = isInitialLoad ? { limit: MESSAGES_PAGE_SIZE } : undefined

    const [snapResult, msgsResult] = await Promise.allSettled([
      api.getSessionSnapshot(repoId, id),
      api.getMessages(repoId, id, msgsOpts),
    ])

    if (_refreshSeq[id] !== seq) return

    const snap = snapResult.status === "fulfilled" ? snapResult.value : null
    const revertMessageID = snap?.session?.revert?.messageID

    set((state) => {
      const next: Partial<SessionState> = {}
      if (snap) {
        if (snap.status) {
          const statusObj = snap.status as { type: string; outcome?: string; reason?: string }
          const keepOptimisticBusy =
            statusObj.type === "idle" &&
            state.sessionStatuses[id] === "busy" &&
            Date.now() < (_optimisticBusyUntil[id] ?? 0)
          if (!keepOptimisticBusy) {
            next.sessionStatuses = { ...state.sessionStatuses, [id]: statusObj.type }
            if (statusObj.outcome) {
              next.sessionOutcomes = { ...state.sessionOutcomes, [id]: statusObj.outcome }
            } else if (statusObj.type === "error") {
              next.sessionOutcomes = { ...state.sessionOutcomes, [id]: "failed" }
            }
            if (statusObj.reason) {
              next.errorReasons = { ...state.errorReasons, [id]: statusObj.reason }
            } else if (statusObj.type !== "error" && state.errorReasons[id]) {
              const { [id]: _, ...rest } = state.errorReasons
              next.errorReasons = rest
            }
          }
        }
        if (snap.todos) {
          next.todos = { ...state.todos, [id]: snap.todos }
        }
        if (snap.links) {
          next.sessionLinks = { ...state.sessionLinks, [id]: snap.links }
        }
        if (snap.session) {
          next.sessions = state.sessions.map((s) => (s.id === id ? { ...s, ...snap.session } : s))
        }
      }
      if (msgsResult.status === "fulfilled") {
        const current = state.messages[id] ?? []
        const effectiveStatus = next.sessionStatuses?.[id] ?? state.sessionStatuses[id] ?? snap?.status?.type
        const isBusy = effectiveStatus === "busy" || effectiveStatus === "retry"
        const merged = mergeSnapshotMessages(current, msgsResult.value.messages, {
          isBusy,
          revertMessageID,
        })
        next.messages = { ...state.messages, [id]: merged }
        next.messagesMeta = {
          ...state.messagesMeta,
          [id]: {
            total: Math.max(msgsResult.value.total, merged.length),
            hasMore: msgsResult.value.hasMore,
            loading: false,
          },
        }
      }
      return next
    })
    if (msgsResult.status === "fulfilled" && hasAnyPendingQuestion(msgsResult.value.messages)) {
      fireQuestionToast(id, get().sessions)
    }
  },

  loadMoreMessages: async (repoId, sessionId) => {
    const meta = get().messagesMeta[sessionId]
    if (!meta?.hasMore || meta.loading) return

    const existing = get().messages[sessionId] ?? []
    const oldestId = existing[0]?.id

    set((state) => ({
      messagesMeta: {
        ...state.messagesMeta,
        [sessionId]: { ...meta, loading: true },
      },
    }))

    try {
      const result = await api.getMessages(repoId, sessionId, {
        limit: MESSAGES_PAGE_SIZE,
        before: oldestId,
      })
      set((state) => {
        const current = state.messages[sessionId] ?? []
        return {
          messages: { ...state.messages, [sessionId]: [...result.messages, ...current] },
          messagesMeta: {
            ...state.messagesMeta,
            [sessionId]: { total: result.total, hasMore: result.hasMore, loading: false },
          },
        }
      })
    } catch {
      set((state) => ({
        messagesMeta: {
          ...state.messagesMeta,
          [sessionId]: { ...meta, loading: false },
        },
      }))
    }
  },

  addLink: async (repoId, sessionId, type, targetId) => {
    try {
      await api.addSessionLink(repoId, sessionId, type, targetId)
      await refreshSessionLinks(repoId, sessionId, set)
      return true
    } catch {
      return false
    }
  },

  removeLink: async (repoId, sessionId, type, targetId) => {
    try {
      await api.removeSessionLink(repoId, sessionId, type, targetId)
      await refreshSessionLinks(repoId, sessionId, set)
      return true
    } catch {
      return false
    }
  },

  sendMessage: async (repoId, content, model?, variant?, files?) => {
    const sessionId = get().activeSessionId
    if (!sessionId) return false
    const session = get().sessions.find((s) => s.id === sessionId)
    const wasBusy = get().sessionStatuses[sessionId] === "busy"
    set({ sendError: null })
    if (session?.completedAt) {
      set((state) => ({
        sessions: state.sessions.map((s) => (s.id === sessionId ? { ...s, completedAt: undefined } : s)),
      }))
    }
    if (wasBusy) {
      _pendingQueueMarks[sessionId] = (_pendingQueueMarks[sessionId] || 0) + 1
    } else {
      _optimisticBusyUntil[sessionId] = Date.now() + OPTIMISTIC_BUSY_WINDOW_MS
      get().setSessionStatus(sessionId, "busy")
    }
    try {
      await api.sendMessage(repoId, sessionId, content, session?.agent, model, variant, files)
      removeNotification(questionToastId(sessionId))
      return true
    } catch (error) {
      if (wasBusy && (_pendingQueueMarks[sessionId] || 0) > 0) {
        _pendingQueueMarks[sessionId] -= 1
      }
      set({
        sendError: error instanceof Error ? error.message : "Failed to send message",
      })
      if (!wasBusy) {
        delete _optimisticBusyUntil[sessionId]
        get().setSessionStatus(sessionId, "idle")
      }
      return false
    }
  },

  replyQuestion: async (repoId, answers, requestId?) => {
    const sessionId = get().activeSessionId
    if (!sessionId) return false
    try {
      await api.replyQuestion(repoId, sessionId, answers, requestId)
      return true
    } catch (error) {
      set({
        sendError: error instanceof Error ? error.message : "Failed to reply to question",
      })
      return false
    }
  },

  rejectQuestion: async (repoId, requestId?) => {
    const sessionId = get().activeSessionId
    if (!sessionId) return
    try {
      await api.rejectQuestion(repoId, sessionId, requestId)
    } catch {
      // best-effort
    }
  },

  abortSession: async (repoId) => {
    const sessionId = get().activeSessionId
    if (!sessionId) return
    delete _optimisticBusyUntil[sessionId]
    // Mark as stopping without prematurely transitioning to idle — wait for
    // the runtime's cancel/interrupted event to settle status and outcome.
    set((state) => ({
      stoppingSessions: { ...state.stoppingSessions, [sessionId]: true },
    }))
    try {
      await api.abortSession(repoId, sessionId)
      const latest = await api.getSessionStatus(repoId, sessionId).catch(() => null)
      const latestObj = latest as { type?: string; outcome?: string; reason?: string } | null
      if (latestObj && latestObj.type && latestObj.type !== "busy") {
        get().setSessionStatus(sessionId, latestObj.type, latestObj.reason, latestObj.outcome ?? "cancelled")
      }
    } catch {
      set((state) => {
        const { [sessionId]: _, ...rest } = state.stoppingSessions
        return { stoppingSessions: rest }
      })
    }
  },

  clearSessions: () => {
    ++_loadVersion
    for (const k of Object.keys(_pendingQueueMarks)) delete _pendingQueueMarks[k]
    for (const k of Object.keys(_optimisticBusyUntil)) delete _optimisticBusyUntil[k]
    set({
      sessions: [],
      sessionScope: null,
      sessionsByRepo: {},
      lastActiveSessionByRepo: {},
      activeSessionId: null,
      messages: {},
      messagesMeta: {},
      todos: {},
      sessionStatuses: {},
      sessionOutcomes: {},
      stoppingSessions: {},
      errorReasons: {},
      queuedMessageIds: {},
      sessionLinks: {},
      allSessionLinks: {},
      sessionModels: {},
      sessionVariants: {},
      sessionSearch: "",
      loadError: null,
      sendError: null,
    })
  },

  updateMessage: (sessionId, message) => {
    set((state) => {
      const list = state.messages[sessionId] ?? []
      const idx = list.findIndex((m) => m.id === message.id)
      let next: Message[]
      let queuedMessageIds = state.queuedMessageIds

      let messagesMeta = state.messagesMeta
      if (idx >= 0) {
        const merged: Message = { ...list[idx], ...message }
        if ((!message.parts || message.parts.length === 0) && list[idx].parts) {
          merged.parts = list[idx].parts
        }
        next = [...list]
        next[idx] = merged
      } else {
        next = [...list, message]

        const meta = messagesMeta[sessionId]
        if (meta) {
          messagesMeta = { ...messagesMeta, [sessionId]: { ...meta, total: meta.total + 1 } }
        }

        const pending = _pendingQueueMarks[sessionId] || 0
        if (message.role === "user" && pending > 0) {
          const queue = [...(queuedMessageIds[sessionId] ?? [])]
          queue.push(message.id)
          queuedMessageIds = { ...queuedMessageIds, [sessionId]: queue }
          _pendingQueueMarks[sessionId] = pending - 1
        } else if (message.role === "assistant") {
          const queue = queuedMessageIds[sessionId]
          if (queue && queue.length > 0) {
            queuedMessageIds = { ...queuedMessageIds, [sessionId]: queue.slice(1) }
          }
        }
      }
      return {
        messages: { ...state.messages, [sessionId]: next },
        messagesMeta,
        queuedMessageIds,
      }
    })
    if (message.parts?.some((p) => isQuestionTool(p) && isQuestionPending(p))) {
      fireQuestionToast(sessionId, get().sessions)
    }
  },

  updateMessagePart: (sessionId, messageId, part) => {
    set((state) => {
      const list = state.messages[sessionId] ?? []
      const idx = list.findIndex((m) => m.id === messageId)
      const base: Message = idx >= 0 ? list[idx] : { id: messageId, role: "assistant" }
      const parts = base.parts ? [...base.parts] : []
      const key = partKey(part)
      const existingIdx = key != null ? parts.findIndex((p) => partKey(p) === key) : -1

      if (existingIdx >= 0) {
        parts[existingIdx] = { ...parts[existingIdx], ...part }
      } else {
        parts.push(part)
      }
      const updated: Message = { ...base, parts }
      const next = idx >= 0 ? [...list] : [...list, updated]
      if (idx >= 0) {
        next[idx] = updated
      }

      return { messages: { ...state.messages, [sessionId]: next } }
    })
    if (isQuestionTool(part) && isQuestionPending(part)) {
      fireQuestionToast(sessionId, get().sessions)
    }
  },

  appendMessagePartDelta: (sessionId, messageId, partId, delta) => {
    set((state) => {
      const list = state.messages[sessionId] ?? []
      const idx = list.findIndex((m) => m.id === messageId)
      const base: Message = idx >= 0 ? list[idx] : { id: messageId, role: "assistant" }
      const parts = base.parts ? [...base.parts] : []
      const partIdx = parts.findIndex((p) => p.id === partId)
      if (partIdx >= 0) {
        const existing = parts[partIdx]
        const nextText = (existing.content ?? existing.text ?? "") + delta
        parts[partIdx] = existing.content != null ? { ...existing, content: nextText } : { ...existing, text: nextText }
      } else {
        parts.push({ id: partId, type: "text", text: delta })
      }
      const updated: Message = { ...base, parts }
      const next = idx >= 0 ? [...list] : [...list, updated]
      if (idx >= 0) {
        next[idx] = updated
      }
      return { messages: { ...state.messages, [sessionId]: next } }
    })
  },

  updateTodos: (sessionId, todos) => {
    set((state) => ({ todos: { ...state.todos, [sessionId]: todos } }))
  },

  updateSessionInfo: (info) => {
    set((state) => {
      const exists = state.sessions.some((s) => s.id === info.id)
      if (exists) {
        return {
          sessions: state.sessions.map((s) => {
            if (s.id !== info.id) return s
            const merged = { ...s, ...info }
            if (info.tokens && s.tokens) {
              merged.tokens = {
                input: info.tokens.input || s.tokens.input,
                output: info.tokens.output || s.tokens.output,
                reasoning: info.tokens.reasoning || s.tokens.reasoning,
                cache: {
                  read: info.tokens.cache?.read || s.tokens.cache?.read || 0,
                  write: info.tokens.cache?.write || s.tokens.cache?.write || 0,
                },
              }
            }
            if (_manualTitles.has(info.id) && s.title) {
              merged.title = s.title
            }
            return merged
          }),
        }
      }
      // New session (e.g. child session spawned by task tool) — add it
      return { sessions: [info as Session, ...state.sessions] }
    })
  },

  notifyConfigWarning: (sessionId, warnings) => {
    if (warnings.length === 0) return
    const session = get().sessions.find((s) => s.id === sessionId)
    const label = session?.title || sessionId.slice(-8)
    const detail = warnings
      .map((w) => `${w.configId}(期望 ${w.desired}${w.actual ? `，当前 ${w.actual}` : ""})`)
      .join("、")
    notify(`${label} — 部分配置未恢复：${detail}`, "warning", sessionId)
  },

  setSessionStatus: (sessionId, status, reason?, outcome?) => {
    if (status !== "busy") delete _optimisticBusyUntil[sessionId]
    const prev: string | undefined = get().sessionStatuses[sessionId]
    const prevOutcome: string | undefined = get().sessionOutcomes[sessionId]
    if (
      prev !== status ||
      (status === "idle" && outcome && outcome !== prevOutcome && prev !== undefined && prev !== "idle")
    ) {
      const session = get().sessions.find((s) => s.id === sessionId)
      const label = session?.title || sessionId.slice(-8)
      if (status === "idle" && prev !== undefined && prev !== "idle") {
        removeNotification(questionToastId(sessionId))
        if (outcome === "cancelled") {
          notify(`${label} — 已取消`, "info", sessionId)
        } else if (outcome === "interrupted") {
          notify(`${label} — 已强制中断`, "warning", sessionId)
        } else if (outcome === "truncated") {
          notify(`${label} — 输出已截断`, "warning", sessionId)
        } else if (outcome === "permission_denied") {
          notify(`${label} — 权限被拒绝`, "warning", sessionId)
        } else if (outcome === "failed") {
          notify(reason ? `${label} — 错误: ${reason}` : `${label} — 执行失败`, "error", sessionId)
        } else {
          notify(`${label} — 完成`, "success", sessionId)
        }
      } else if (status === "busy" && (prev === undefined || prev === "idle" || prev === "error")) {
        notify(`${label} — 开始运行`, "info", sessionId)
      } else if (status === "retry") {
        notify(`${label} — 进入重试`, "warning", sessionId)
      } else if (status === "error") {
        const msg = reason ? `${label} — 错误: ${reason}` : `${label} — 发生错误`
        notify(msg, "error", sessionId)
      }
    }
    set((state) => {
      const errorReasons = reason
        ? { ...state.errorReasons, [sessionId]: reason }
        : status !== "error"
          ? (() => {
              const { [sessionId]: _, ...rest } = state.errorReasons
              return rest
            })()
          : state.errorReasons

      let sessionOutcomes = state.sessionOutcomes
      if (status === "busy") {
        const { [sessionId]: _, ...rest } = state.sessionOutcomes
        sessionOutcomes = rest
      } else if (outcome) {
        sessionOutcomes = { ...state.sessionOutcomes, [sessionId]: outcome }
      } else if (status === "error") {
        sessionOutcomes = { ...state.sessionOutcomes, [sessionId]: "failed" }
      }

      let stoppingSessions = state.stoppingSessions
      if (status !== "busy" && state.stoppingSessions[sessionId]) {
        const { [sessionId]: _, ...rest } = state.stoppingSessions
        stoppingSessions = rest
      }

      let queuedMessageIds = state.queuedMessageIds
      if (status === "idle" || status === "error") {
        delete _pendingQueueMarks[sessionId]
        if (state.queuedMessageIds[sessionId]?.length) {
          const { [sessionId]: _, ...rest } = state.queuedMessageIds
          queuedMessageIds = rest
        }
      }

      return {
        sessionStatuses: { ...state.sessionStatuses, [sessionId]: status },
        sessionOutcomes,
        stoppingSessions,
        errorReasons,
        queuedMessageIds,
      }
    })
  },

  bulkSetStatuses: (statuses) => {
    set((state) => {
      const nextStatuses = { ...state.sessionStatuses }
      const nextOutcomes = { ...state.sessionOutcomes }
      const nextErrors = { ...state.errorReasons }
      for (const [id, value] of Object.entries(statuses)) {
        if (typeof value === "string") {
          nextStatuses[id] = value
        } else {
          nextStatuses[id] = value.type
          if (value.outcome) nextOutcomes[id] = value.outcome
          if (value.reason) nextErrors[id] = value.reason
        }
      }
      return {
        sessionStatuses: nextStatuses,
        sessionOutcomes: nextOutcomes,
        errorReasons: nextErrors,
      }
    })
  },

  renameSession: async (repoId, id, title) => {
    _manualTitles.add(id)
    set((state) => ({
      sessions: state.sessions.map((s) => (s.id === id ? { ...s, title } : s)),
    }))
    try {
      await api.renameSession(repoId, id, title)
    } catch {
      _manualTitles.delete(id)
      await get().loadSessions(repoId)
    }
  },

  revertToMessage: async (repoId, sessionId, messageID) => {
    try {
      await api.revertSession(repoId, sessionId, messageID)
      await get().refreshSessionData(repoId, sessionId)
      return true
    } catch {
      return false
    }
  },
}))
