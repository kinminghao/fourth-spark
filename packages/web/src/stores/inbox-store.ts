import { create } from "zustand"
import * as api from "../lib/api-client"
import {
  ALL_INBOX_SOURCES,
  type InboxAction,
  type InboxBucket,
  type InboxCounts,
  type InboxEventType,
  type InboxItem,
  type InboxSource,
  type Message,
  type MessagePart,
  type PromptFile,
  type Session,
  type SessionLinks,
  type SessionStatus,
  type Todo,
} from "../lib/api-client"
import { eventTransport } from "../lib/event-transport"
import { dispatchSseEvent, parseEventData } from "../lib/sse-events"
import { notify } from "./notifications"
import { mergeSnapshotMessages } from "./session-store"

const INBOX_SOURCE_FILTER_STORAGE_KEY = "fourth-spark:inbox-source-filter"
const INBOX_SOURCE_FILTER_SETTING_KEY = "inbox_source_filter"
const VALID_SOURCES = new Set<string>(ALL_INBOX_SOURCES)

export function normalizeSourceFilter(raw: unknown): InboxSource[] | null {
  if (!Array.isArray(raw)) return null
  const set = new Set<InboxSource>()
  for (const item of raw) {
    if (typeof item === "string" && VALID_SOURCES.has(item)) {
      set.add(item as InboxSource)
    }
  }
  if (set.size === 0 || set.size === ALL_INBOX_SOURCES.length) return null
  return ALL_INBOX_SOURCES.filter((src) => set.has(src))
}

function sameSourceFilter(a: InboxSource[] | null, b: InboxSource[] | null): boolean {
  if (a === b) return true
  if (!a || !b || a.length !== b.length) return false
  return a.every((v, idx) => v === b[idx])
}

function loadSourceFilterFromStorage(): InboxSource[] | null {
  try {
    if (typeof localStorage === "undefined") return null
    const raw = localStorage.getItem(INBOX_SOURCE_FILTER_STORAGE_KEY)
    if (!raw) return null
    return normalizeSourceFilter(JSON.parse(raw))
  } catch {
    return null
  }
}

function saveSourceFilterToStorage(sources: InboxSource[] | null): void {
  try {
    if (typeof localStorage === "undefined") return
    if (sources === null) {
      localStorage.removeItem(INBOX_SOURCE_FILTER_STORAGE_KEY)
    } else {
      localStorage.setItem(INBOX_SOURCE_FILTER_STORAGE_KEY, JSON.stringify(sources))
    }
  } catch {
    // Ignore quota / private browsing errors
  }
}

const OPTIMISTIC_BUSY_WINDOW_MS = 4_000
const optimisticBusyUntil: Record<string, number> = {}
const remoteInboxKeyBySession = new Map<string, string>()

function resolveInboxTargetKey(item: InboxItem | undefined, sessionId: string): string {
  if (item?.isLocal === false && item.itemKey) {
    remoteInboxKeyBySession.set(sessionId, item.itemKey)
    return item.itemKey
  }
  return remoteInboxKeyBySession.get(sessionId) ?? sessionId
}

function isActiveStatus(type: string | undefined): type is "busy" | "retry" {
  return type === "busy" || type === "retry"
}

function patchItemsStatus(
  items: InboxItem[],
  counts: InboxCounts,
  sessionId: string,
  statusType: string,
): { items: InboxItem[]; counts: InboxCounts } {
  const target = items.find((i) => i.sessionId === sessionId)
  if (!target) return { items, counts }
  const wasRunning = isActiveStatus(target.liveStatus)
  const nowRunning = isActiveStatus(statusType)
  const nextEventType: InboxEventType = nowRunning
    ? "running"
    : statusType === "error"
      ? "error"
      : target.eventType === "running"
        ? "completed"
        : target.eventType
  if (target.liveStatus === statusType && target.eventType === nextEventType) {
    return { items, counts }
  }
  const nextItems = items.map((it) =>
    it.sessionId === sessionId ? { ...it, liveStatus: statusType, eventType: nextEventType } : it,
  )
  const nextCounts =
    wasRunning === nowRunning ? counts : { ...counts, running: Math.max(0, counts.running + (nowRunning ? 1 : -1)) }
  return { items: nextItems, counts: nextCounts }
}

const EMPTY_COUNTS: InboxCounts = {
  inbox: 0,
  unread: 0,
  running: 0,
  bookmarked: 0,
  snoozed: 0,
  archived: 0,
}

export interface InboxDetailState {
  repoId: string
  sessionId: string
  item: InboxItem
  /** True when opened from a cross-repo View or Project tree rather than the Inbox list. */
  external?: boolean
  session: Session | null
  messages: Message[]
  hasMore: boolean
  loadingMore: boolean
  todos: Todo[]
  links: SessionLinks | undefined
  status: SessionStatus | undefined
  loading: boolean
  stopping: boolean
  sendError: string | null
  streamingConnected: boolean
}

export interface DirectSessionOpenParams {
  repoId: string
  repoName: string
  repoLocalPath?: string
  sessionId: string
  title?: string
  agent?: string | null
  customAgentId?: string | null
  customAgentName?: string | null
  runtimeType?: string
  liveStatus?: string
  issueId?: string | null
}

interface InboxStoreState {
  items: InboxItem[]
  bookmarkedItems: InboxItem[]
  counts: InboxCounts
  bucket: InboxBucket
  repoFilter: string | null
  agentFilter: string | null
  sourceFilter: InboxSource[] | null
  filterHydrated: boolean
  selectedSessionId: string | null
  loading: boolean
  loaded: boolean
  detail: InboxDetailState | null

  setBucket: (bucket: InboxBucket) => void
  setRepoFilter: (repoId: string | null) => void
  setAgentFilter: (agent: string | null) => void
  setSourceFilter: (sources: InboxSource[] | null) => void
  toggleSourceFilter: (source: InboxSource) => void
  hydrateFilterSettings: () => Promise<void>
  loadInbox: (opts?: { silent?: boolean }) => Promise<void>
  selectItem: (sessionId: string | null) => Promise<void>
  openSessionDirectly: (params: DirectSessionOpenParams) => Promise<void>
  refreshSelectedDetail: () => Promise<void>
  loadMoreDetailMessages: () => Promise<void>
  performAction: (sessionId: string, action: InboxAction, opts?: { snoozedUntil?: number }) => Promise<void>
  performEntityAction: (itemKey: string, action: InboxAction, opts?: { snoozedUntil?: number }) => Promise<void>
  batchAction: (action: "mark_all_read" | "archive_read") => Promise<void>
  sendReply: (content: string, opts?: { model?: string; variant?: string; files?: PromptFile[] }) => Promise<boolean>
  abortSelected: () => Promise<void>
  revertSelected: (messageId: string) => Promise<void>
  startGlobalStream: () => () => void
  subscribeSelectedSessionStream: (repoId: string, sessionId: string) => () => void
}

let detailRequestVersion = 0
let listRequestVersion = 0
let globalStreamUnsubscribe: (() => void) | null = null
let globalSubscribers = 0
let refreshDebounceTimer: ReturnType<typeof setTimeout> | null = null
let pendingRefreshSelected = false

export const useInboxStore = create<InboxStoreState>((set, get) => ({
  items: [],
  bookmarkedItems: [],
  counts: EMPTY_COUNTS,
  bucket: "inbox",
  repoFilter: null,
  agentFilter: null,
  sourceFilter: loadSourceFilterFromStorage(),
  filterHydrated: false,
  selectedSessionId: null,
  loading: false,
  loaded: false,
  detail: null,

  setBucket(bucket) {
    set({ bucket, selectedSessionId: null, detail: null })
    void get().loadInbox()
  },

  setRepoFilter(repoId) {
    set({ repoFilter: repoId })
    void get().loadInbox()
  },

  setAgentFilter(agent) {
    set({ agentFilter: agent })
    void get().loadInbox()
  },

  setSourceFilter(sources) {
    const normalized = normalizeSourceFilter(sources)
    set({ sourceFilter: normalized, filterHydrated: true })
    saveSourceFilterToStorage(normalized)
    void api
      .updateSetting(INBOX_SOURCE_FILTER_SETTING_KEY, JSON.stringify(normalized ?? ALL_INBOX_SOURCES))
      .catch(() => {})
    void get().loadInbox()
  },

  toggleSourceFilter(source) {
    const current = get().sourceFilter ?? [...ALL_INBOX_SOURCES]
    const exists = current.includes(source)
    if (exists && current.length <= 1) return
    const next = exists ? current.filter((s) => s !== source) : [...current, source]
    get().setSourceFilter(next)
  },

  async hydrateFilterSettings() {
    if (get().filterHydrated) return
    try {
      const settings = await api.getSettings()
      if (get().filterHydrated) return
      const raw = settings[INBOX_SOURCE_FILTER_SETTING_KEY]
      if (typeof raw === "string" && raw.trim()) {
        const parsed = normalizeSourceFilter(JSON.parse(raw))
        const prev = get().sourceFilter
        set({ sourceFilter: parsed, filterHydrated: true })
        saveSourceFilterToStorage(parsed)
        if (!sameSourceFilter(prev, parsed)) {
          await get().loadInbox({ silent: true })
        }
        return
      }
      set({ filterHydrated: true })
    } catch {
      // Keep localStorage preference if settings fetch fails
    }
  },

  async loadInbox(opts) {
    const version = ++listRequestVersion
    const { bucket, repoFilter, agentFilter, sourceFilter } = get()
    if (!opts?.silent) set({ loading: true })

    try {
      const res = await api.listInbox({
        bucket,
        repoId: repoFilter ?? undefined,
        agent: agentFilter ?? undefined,
        sources: sourceFilter ?? undefined,
      })
      if (version !== listRequestVersion) return

      let nextBookmarkedItems: InboxItem[] = []
      if (bucket === "bookmarked") {
        nextBookmarkedItems = res.items.filter((i) => i.triageStatus === "bookmarked")
      } else if ((res.counts.bookmarked ?? 0) > 0) {
        const bookmarkedRes = await api
          .listInbox({
            bucket: "bookmarked",
            repoId: repoFilter ?? undefined,
            agent: agentFilter ?? undefined,
          })
          .catch(() => null)
        if (version !== listRequestVersion) return
        nextBookmarkedItems =
          bookmarkedRes?.items.filter((i) => i.triageStatus === "bookmarked") ?? get().bookmarkedItems
      }
      const currentSelected = get().selectedSessionId
      const matchedSelected = currentSelected
        ? (res.items.find((i) => i.sessionId === currentSelected) ??
          nextBookmarkedItems.find((i) => i.sessionId === currentSelected))
        : undefined
      const stillPresent = Boolean(matchedSelected)
      let shouldRefreshDetail = false

      set((state) => {
        let nextDetail = state.detail
        let clearSelection = false
        if (currentSelected && !stillPresent) {
          const inOptimisticWindow = Date.now() < (optimisticBusyUntil[currentSelected] ?? 0)
          const keepingActiveStream =
            state.detail?.sessionId === currentSelected &&
            (state.detail.external ||
              isActiveStatus(state.detail.status?.type) ||
              state.detail.streamingConnected ||
              inOptimisticWindow)
          if (!keepingActiveStream) {
            nextDetail = null
            clearSelection = true
          }
        } else if (matchedSelected && state.detail && state.detail.sessionId === currentSelected) {
          const curType = state.detail.status?.type
          const liveType = matchedSelected.liveStatus
          const inOptimisticWindow = Date.now() < (optimisticBusyUntil[currentSelected] ?? 0)
          nextDetail = { ...state.detail, item: matchedSelected }
          if (isActiveStatus(liveType) && curType !== liveType) {
            nextDetail = {
              ...nextDetail,
              status: { type: liveType },
            }
          } else if (
            liveType === "idle" &&
            isActiveStatus(curType) &&
            !state.detail.streamingConnected &&
            !inOptimisticWindow
          ) {
            nextDetail = {
              ...nextDetail,
              stopping: false,
              status: { type: "idle" },
            }
            shouldRefreshDetail = true
          }
        }

        return {
          items: res.items,
          bookmarkedItems: nextBookmarkedItems,
          counts: {
            ...res.counts,
            bookmarked: res.counts.bookmarked ?? nextBookmarkedItems.length,
          },
          loading: false,
          loaded: true,
          ...(clearSelection ? { selectedSessionId: null } : {}),
          detail: nextDetail,
        }
      })

      if (shouldRefreshDetail) {
        void get().refreshSelectedDetail()
      }
    } catch {
      if (version !== listRequestVersion) return
      set({ loading: false, loaded: true })
    }
  },

  async selectItem(sessionId) {
    if (!sessionId) {
      detailRequestVersion += 1
      set({ selectedSessionId: null, detail: null })
      return
    }

    const item =
      get().items.find((i) => i.sessionId === sessionId) ?? get().bookmarkedItems.find((i) => i.sessionId === sessionId)
    if (!item) {
      set({ selectedSessionId: null, detail: null })
      return
    }

    const version = ++detailRequestVersion
    const seededStatus: SessionStatus | undefined = item.liveStatus
      ? ({ type: item.liveStatus } as SessionStatus)
      : undefined
    set({
      selectedSessionId: sessionId,
      detail: {
        repoId: item.repoId,
        sessionId,
        item,
        session: null,
        messages: [],
        hasMore: false,
        loadingMore: false,
        todos: [],
        links: undefined,
        status: seededStatus,
        loading: true,
        stopping: false,
        sendError: null,
        streamingConnected: false,
      },
    })

    // Persist read state to DB immediately when opening an unread item.
    if (item.readAt === null) {
      const now = Date.now()
      set((state) => ({
        items: state.items.map((it) => (it.sessionId === sessionId ? { ...it, readAt: now } : it)),
        bookmarkedItems: state.bookmarkedItems.map((it) => (it.sessionId === sessionId ? { ...it, readAt: now } : it)),
        counts:
          item.triageStatus === "inbox"
            ? { ...state.counts, unread: Math.max(0, state.counts.unread - 1) }
            : state.counts,
      }))
      void api.updateInboxItem(resolveInboxTargetKey(item, sessionId), "read").catch(() => {})
    }

    try {
      const [snapshot, msgPage] = await Promise.all([
        api.getSessionSnapshot(item.repoId, sessionId),
        api.getMessages(item.repoId, sessionId, { limit: 40 }),
      ])
      if (version !== detailRequestVersion) return

      set((state) => {
        const cur = state.detail?.sessionId === sessionId ? state.detail : null
        const latestItem =
          state.items.find((i) => i.sessionId === sessionId) ??
          state.bookmarkedItems.find((i) => i.sessionId === sessionId)
        const inOptimisticWindow = Date.now() < (optimisticBusyUntil[sessionId] ?? 0)
        let resolvedStatus: SessionStatus = snapshot.status
        if (resolvedStatus.type === "idle") {
          if (cur && isActiveStatus(cur.status?.type) && (cur.streamingConnected || inOptimisticWindow)) {
            resolvedStatus = cur.status
          } else if (latestItem && isActiveStatus(latestItem.liveStatus)) {
            resolvedStatus = { type: latestItem.liveStatus }
          }
        }
        const isBusy = isActiveStatus(resolvedStatus.type)
        const mergedMessages =
          cur && cur.messages.length > 0
            ? mergeSnapshotMessages(cur.messages, msgPage.messages, { isBusy })
            : msgPage.messages
        const synced = isBusy ? patchItemsStatus(state.items, state.counts, sessionId, resolvedStatus.type) : null

        return {
          ...(synced ? { items: synced.items, counts: synced.counts } : {}),
          detail: {
            repoId: item.repoId,
            sessionId,
            item: latestItem ?? cur?.item ?? item,
            session: snapshot.session,
            messages: mergedMessages,
            hasMore: msgPage.hasMore,
            loadingMore: false,
            todos: snapshot.todos,
            links: snapshot.links,
            status: resolvedStatus,
            loading: false,
            stopping: isBusy ? Boolean(cur?.stopping) : false,
            sendError: cur?.sendError ?? null,
            streamingConnected: Boolean(cur?.streamingConnected),
          },
        }
      })
    } catch {
      if (version !== detailRequestVersion) return
      set((state) => (state.detail?.sessionId === sessionId ? { detail: { ...state.detail, loading: false } } : {}))
    }
  },

  async openSessionDirectly(params) {
    const existing =
      get().items.find((i) => i.sessionId === params.sessionId && (i.itemType ?? "session") === "session") ??
      get().bookmarkedItems.find((i) => i.sessionId === params.sessionId && (i.itemType ?? "session") === "session")
    if (existing) {
      await get().selectItem(params.sessionId)
      return
    }

    const version = ++detailRequestVersion
    const syntheticItem: InboxItem = {
      itemKey: `session:${params.sessionId}`,
      itemType: "session",
      sessionId: params.sessionId,
      repoId: params.repoId,
      repoName: params.repoName,
      repoLocalPath: params.repoLocalPath ?? "",
      sessionTitle: params.title ?? "未命名任务",
      agent: params.agent ?? null,
      customAgentId: params.customAgentId ?? null,
      customAgentName: params.customAgentName ?? null,
      runtimeType: params.runtimeType ?? "opencode",
      issueId: params.issueId ?? null,
      triageStatus: "inbox",
      eventType: isActiveStatus(params.liveStatus) ? "running" : "completed",
      liveStatus: params.liveStatus ?? "idle",
      previewText: "",
      readAt: Date.now(),
      archivedAt: null,
      snoozedUntil: null,
      lastEventAt: Date.now(),
      linkCount: 0,
      sessionCompletedAt: null,
    }

    const seededStatus: SessionStatus | undefined = params.liveStatus
      ? ({ type: params.liveStatus } as SessionStatus)
      : undefined

    set({
      selectedSessionId: params.sessionId,
      detail: {
        repoId: params.repoId,
        sessionId: params.sessionId,
        item: syntheticItem,
        external: true,
        session: null,
        messages: [],
        hasMore: false,
        loadingMore: false,
        todos: [],
        links: undefined,
        status: seededStatus,
        loading: true,
        stopping: false,
        sendError: null,
        streamingConnected: false,
      },
    })

    try {
      const [snapshot, msgPage] = await Promise.all([
        api.getSessionSnapshot(params.repoId, params.sessionId),
        api.getMessages(params.repoId, params.sessionId, { limit: 40 }),
      ])
      if (version !== detailRequestVersion) return

      set((state) => {
        const cur = state.detail?.sessionId === params.sessionId ? state.detail : null
        const resolvedStatus: SessionStatus = snapshot.status
        const isBusy = isActiveStatus(resolvedStatus.type)
        const resolvedTitle = snapshot.session?.title?.trim() || syntheticItem.sessionTitle
        return {
          detail: {
            repoId: params.repoId,
            sessionId: params.sessionId,
            item: {
              ...syntheticItem,
              sessionTitle: resolvedTitle,
              liveStatus: resolvedStatus.type,
              eventType: isBusy ? "running" : syntheticItem.eventType,
            },
            external: true,
            session: snapshot.session,
            messages: msgPage.messages,
            hasMore: msgPage.hasMore,
            loadingMore: false,
            todos: snapshot.todos,
            links: snapshot.links,
            status: resolvedStatus,
            loading: false,
            stopping: isBusy ? Boolean(cur?.stopping) : false,
            sendError: cur?.sendError ?? null,
            streamingConnected: Boolean(cur?.streamingConnected),
          },
        }
      })
    } catch {
      if (version !== detailRequestVersion) return
      set((state) =>
        state.detail?.sessionId === params.sessionId ? { detail: { ...state.detail, loading: false } } : {},
      )
    }
  },

  async refreshSelectedDetail() {
    const detail = get().detail
    if (!detail) return
    const { repoId, sessionId } = detail
    const wasBusyBeforeRefresh = isActiveStatus(detail.status?.type)
    try {
      const [snapshot, msgPage] = await Promise.all([
        api.getSessionSnapshot(repoId, sessionId),
        api.getMessages(repoId, sessionId, { limit: Math.max(40, detail.messages.length) }),
      ])
      if (get().selectedSessionId !== sessionId) return
      let transitionedToIdle = false
      set((state) => {
        const cur = state.detail?.sessionId === sessionId ? state.detail : null
        const inOptimisticWindow = Date.now() < (optimisticBusyUntil[sessionId] ?? 0)
        let resolvedStatus: SessionStatus = snapshot.status
        if (resolvedStatus.type === "idle" && cur && isActiveStatus(cur.status?.type) && inOptimisticWindow) {
          resolvedStatus = cur.status
        }
        const isBusy = isActiveStatus(resolvedStatus.type)
        if ((wasBusyBeforeRefresh || isActiveStatus(cur?.status?.type)) && !isBusy) {
          transitionedToIdle = true
        }
        const mergedMessages =
          cur && cur.messages.length > 0
            ? mergeSnapshotMessages(cur.messages, msgPage.messages, { isBusy })
            : msgPage.messages
        const synced = patchItemsStatus(state.items, state.counts, sessionId, resolvedStatus.type)
        const syncedBookmarks = patchItemsStatus(state.bookmarkedItems, synced.counts, sessionId, resolvedStatus.type)

        const latestItem =
          synced.items.find((i) => i.sessionId === sessionId) ??
          syncedBookmarks.items.find((i) => i.sessionId === sessionId) ??
          cur?.item ??
          detail.item

        return {
          items: synced.items,
          bookmarkedItems: syncedBookmarks.items,
          counts: synced.counts,
          detail: {
            repoId,
            sessionId,
            item: latestItem,
            session: snapshot.session,
            messages: mergedMessages,
            hasMore: msgPage.hasMore,
            loadingMore: false,
            todos: snapshot.todos,
            links: snapshot.links,
            status: resolvedStatus,
            loading: false,
            stopping: isBusy ? Boolean(cur?.stopping) : false,
            sendError: cur ? cur.sendError : null,
            streamingConnected: cur ? cur.streamingConnected : false,
          },
        }
      })
      if (transitionedToIdle) {
        void get().loadInbox({ silent: true })
      }
    } catch {
      // Ignore transient refresh failure
    }
  },

  async loadMoreDetailMessages() {
    const detail = get().detail
    if (!detail?.hasMore || detail.loadingMore || detail.messages.length === 0) return
    const oldestId = detail.messages[0]?.id
    if (!oldestId) return

    set({ detail: { ...detail, loadingMore: true } })
    try {
      const page = await api.getMessages(detail.repoId, detail.sessionId, { limit: 40, before: oldestId })
      const current = get().detail
      if (!current || current.sessionId !== detail.sessionId) return

      const existingIds = new Set(current.messages.map((m) => m.id))
      const prepended = page.messages.filter((m) => !existingIds.has(m.id))
      set({
        detail: {
          ...current,
          messages: [...prepended, ...current.messages],
          hasMore: page.hasMore,
          loadingMore: false,
        },
      })
    } catch {
      const current = get().detail
      if (current && current.sessionId === detail.sessionId) {
        set({ detail: { ...current, loadingMore: false } })
      }
    }
  },

  async performAction(sessionId, action, opts) {
    const state = get()
    const idx = state.items.findIndex((i) => i.sessionId === sessionId)
    const removesFromCurrentBucket =
      (action === "archive" && state.bucket !== "archived") ||
      (action === "snooze" && state.bucket !== "snoozed") ||
      (action === "unarchive" && state.bucket !== "inbox")

    // Choose next item to auto-focus after archiving/snoozing for fast triage flow.
    let nextSessionId: string | null = null
    if (removesFromCurrentBucket && state.selectedSessionId === sessionId && idx >= 0) {
      const remaining = state.items.filter((i) => i.sessionId !== sessionId)
      if (remaining.length > 0) {
        const nextIdx = Math.min(idx, remaining.length - 1)
        nextSessionId = remaining[nextIdx].sessionId
      }
    }

    const targetItem =
      (idx >= 0 ? state.items[idx] : undefined) ??
      state.bookmarkedItems.find((i) => i.sessionId === sessionId) ??
      state.detail?.item
    const targetKey = resolveInboxTargetKey(targetItem, sessionId)

    try {
      await api.updateInboxItem(targetKey, action, opts)
      await get().loadInbox({ silent: true })
      if (removesFromCurrentBucket && state.selectedSessionId === sessionId) {
        await get().selectItem(nextSessionId)
      }
      if (action === "archive") {
        notify("已标记完成", "success", undefined, {
          action: {
            label: "撤销",
            onClick: () => void get().performAction(sessionId, "unarchive"),
          },
        })
      } else if (action === "unarchive") {
        notify("已重新打开，移回待处理", "info")
      } else if (action === "bookmark") {
        notify("已加入收藏", "success", undefined, {
          action: {
            label: "撤销",
            onClick: () => void get().performAction(sessionId, "unbookmark"),
          },
        })
      } else if (action === "unbookmark") {
        notify("已取消收藏，移回待处理", "info", undefined, {
          action: {
            label: "撤销",
            onClick: () => void get().performAction(sessionId, "bookmark"),
          },
        })
      } else if (action === "snooze") {
        notify("已延后提醒", "info", undefined, {
          action: {
            label: "撤销",
            onClick: () => void get().performAction(sessionId, "unarchive"),
          },
        })
      }
    } catch {
      notify("更新收件箱状态失败", "error")
    }
  },

  async performEntityAction(itemKey, action, opts) {
    try {
      if (action === "read") {
        const target =
          get().items.find((i) => i.itemKey === itemKey) ?? get().bookmarkedItems.find((i) => i.itemKey === itemKey)
        if (target && target.readAt === null) {
          const now = Date.now()
          set((state) => ({
            items: state.items.map((it) => (it.itemKey === itemKey ? { ...it, readAt: now } : it)),
            bookmarkedItems: state.bookmarkedItems.map((it) => (it.itemKey === itemKey ? { ...it, readAt: now } : it)),
            counts:
              target.triageStatus === "inbox"
                ? { ...state.counts, unread: Math.max(0, state.counts.unread - 1) }
                : state.counts,
          }))
        }
      }
      await api.updateInboxItem(itemKey, action, opts)
      if (action !== "read") {
        await get().loadInbox({ silent: true })
      }
      if (action === "archive") {
        notify("已归档动态", "success", undefined, {
          action: {
            label: "撤销",
            onClick: () => void get().performEntityAction(itemKey, "unarchive"),
          },
        })
      } else if (action === "unarchive") {
        notify("已移回待处理", "info")
      } else if (action === "bookmark") {
        notify("已加入收藏", "success", undefined, {
          action: {
            label: "撤销",
            onClick: () => void get().performEntityAction(itemKey, "unbookmark"),
          },
        })
      } else if (action === "unbookmark") {
        notify("已取消收藏", "info", undefined, {
          action: {
            label: "撤销",
            onClick: () => void get().performEntityAction(itemKey, "bookmark"),
          },
        })
      } else if (action === "snooze") {
        notify("已延后提醒", "info", undefined, {
          action: {
            label: "撤销",
            onClick: () => void get().performEntityAction(itemKey, "unarchive"),
          },
        })
      }
    } catch {
      notify("更新收件箱状态失败", "error")
    }
  },

  async batchAction(action) {
    const { repoFilter, sourceFilter } = get()
    try {
      const res = await api.batchUpdateInbox({
        action,
        repoId: repoFilter ?? undefined,
        sources: sourceFilter ?? undefined,
      })
      await get().loadInbox({ silent: true })
      if (action === "archive_read" && res.affected > 0) {
        notify(`已将 ${res.affected} 条已读任务标记完成`, "success")
      } else if (action === "mark_all_read" && res.affected > 0) {
        notify(`已将 ${res.affected} 条任务标为已读`, "info")
      }
    } catch {
      notify("批量操作失败", "error")
    }
  },

  async sendReply(content, opts) {
    const trimmed = content.trim()
    const detail = get().detail
    if ((!trimmed && !opts?.files?.length) || !detail) return false

    const prevStatus = detail.status
    const wasBusy = isActiveStatus(prevStatus?.type)
    if (!wasBusy) {
      optimisticBusyUntil[detail.sessionId] = Date.now() + OPTIMISTIC_BUSY_WINDOW_MS
    }
    set((state) => {
      const synced = !wasBusy ? patchItemsStatus(state.items, state.counts, detail.sessionId, "busy") : null
      return {
        ...(synced ? { items: synced.items, counts: synced.counts } : {}),
        ...(state.detail?.sessionId === detail.sessionId
          ? {
              detail: {
                ...state.detail,
                sendError: null,
                ...(!wasBusy ? { status: { type: "busy" as const } } : {}),
              },
            }
          : {}),
      }
    })
    try {
      await api.sendMessage(
        detail.repoId,
        detail.sessionId,
        trimmed,
        undefined,
        opts?.model,
        opts?.variant,
        opts?.files,
      )
      await Promise.all([get().refreshSelectedDetail(), get().loadInbox({ silent: true })])
      return true
    } catch (err) {
      if (!wasBusy) delete optimisticBusyUntil[detail.sessionId]
      const msg = err instanceof Error ? err.message : "发送回复失败"
      set((state) => {
        const synced = !wasBusy
          ? patchItemsStatus(state.items, state.counts, detail.sessionId, prevStatus?.type ?? "idle")
          : null
        return {
          ...(synced ? { items: synced.items, counts: synced.counts } : {}),
          ...(state.detail?.sessionId === detail.sessionId
            ? {
                detail: {
                  ...state.detail,
                  sendError: msg,
                  ...(!wasBusy ? { status: prevStatus } : {}),
                },
              }
            : {}),
        }
      })
      notify("发送回复失败", "error")
      return false
    }
  },

  async abortSelected() {
    const detail = get().detail
    if (!detail || detail.stopping) return
    delete optimisticBusyUntil[detail.sessionId]
    set((state) =>
      state.detail?.sessionId === detail.sessionId ? { detail: { ...state.detail, stopping: true } } : {},
    )
    try {
      await api.abortSession(detail.repoId, detail.sessionId)
      await Promise.all([get().refreshSelectedDetail(), get().loadInbox({ silent: true })])
    } catch {
      set((state) =>
        state.detail?.sessionId === detail.sessionId ? { detail: { ...state.detail, stopping: false } } : {},
      )
      notify("停止运行失败", "error")
    }
  },

  async revertSelected(messageId) {
    const detail = get().detail
    if (!detail) return
    try {
      await api.revertSession(detail.repoId, detail.sessionId, messageId)
      await Promise.all([get().refreshSelectedDetail(), get().loadInbox({ silent: true })])
    } catch {
      notify("回退对话失败", "error")
    }
  },

  startGlobalStream() {
    globalSubscribers += 1
    if ((typeof WebSocket !== "undefined" || typeof EventSource !== "undefined") && !globalStreamUnsubscribe) {
      globalStreamUnsubscribe = eventTransport.subscribe(
        { kind: "inbox" },
        {
          onEvent: (eventName, rawData) => {
            if (eventName !== "inbox.changed") return
            let changedSessionId = ""
            const parsed = parseEventData(rawData)
            if (parsed && typeof parsed === "object" && "sessionId" in parsed) {
              const sid = (parsed as { sessionId?: unknown }).sessionId
              if (typeof sid === "string") changedSessionId = sid
            }

            if (!changedSessionId || get().selectedSessionId === changedSessionId) {
              pendingRefreshSelected = true
            }

            if (refreshDebounceTimer) clearTimeout(refreshDebounceTimer)
            refreshDebounceTimer = setTimeout(() => {
              const shouldRefresh = pendingRefreshSelected
              pendingRefreshSelected = false
              void get().loadInbox({ silent: true })
              if (shouldRefresh && get().selectedSessionId) {
                void get().refreshSelectedDetail()
              }
            }, 250)
          },
          onReconnect: () => {
            void get().loadInbox({ silent: true })
            if (get().selectedSessionId) {
              void get().refreshSelectedDetail()
            }
          },
        },
      )
    }

    return () => {
      globalSubscribers = Math.max(0, globalSubscribers - 1)
      if (globalSubscribers === 0) {
        pendingRefreshSelected = false
        if (refreshDebounceTimer) {
          clearTimeout(refreshDebounceTimer)
          refreshDebounceTimer = null
        }
        if (globalStreamUnsubscribe) {
          globalStreamUnsubscribe()
          globalStreamUnsubscribe = null
        }
      }
    }
  },

  subscribeSelectedSessionStream(repoId, sessionId) {
    if (typeof WebSocket === "undefined" && typeof EventSource === "undefined") return () => {}

    let disposed = false
    let unsubscribeChannel: (() => void) | null = null
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null
    let attempts = 0

    const patchDetail = (updater: (detail: InboxDetailState) => InboxDetailState) => {
      set((state) => {
        if (!state.detail || state.detail.sessionId !== sessionId) return {}
        return { detail: updater(state.detail) }
      })
    }

    const sseTarget = {
      updateMessage(_sid: string, message: Message) {
        patchDetail((detail) => {
          const idx = detail.messages.findIndex((m) => m.id === message.id)
          if (idx < 0) return { ...detail, messages: [...detail.messages, message] }
          const existing = detail.messages[idx]
          const merged: Message = {
            ...existing,
            ...message,
            parts: message.parts && message.parts.length > 0 ? message.parts : existing.parts,
          }
          const next = [...detail.messages]
          next[idx] = merged
          return { ...detail, messages: next }
        })
      },
      updateMessagePart(_sid: string, messageId: string, part: MessagePart) {
        patchDetail((detail) => {
          const idx = detail.messages.findIndex((m) => m.id === messageId)
          if (idx < 0) {
            return {
              ...detail,
              messages: [...detail.messages, { id: messageId, role: "assistant", parts: [part] }],
            }
          }
          const existing = detail.messages[idx]
          const parts = existing.parts ?? []
          const pIdx = parts.findIndex(
            (p) => (part.id && p.id === part.id) || (part.callID && p.callID === part.callID),
          )
          const nextParts = pIdx >= 0 ? parts.map((p, i) => (i === pIdx ? { ...p, ...part } : p)) : [...parts, part]
          const next = [...detail.messages]
          next[idx] = { ...existing, parts: nextParts }
          return { ...detail, messages: next }
        })
      },
      appendMessagePartDelta(_sid: string, messageId: string, partId: string, delta: string) {
        patchDetail((detail) => {
          const idx = detail.messages.findIndex((m) => m.id === messageId)
          if (idx < 0) {
            return {
              ...detail,
              messages: [
                ...detail.messages,
                { id: messageId, role: "assistant", parts: [{ id: partId, type: "text", text: delta }] },
              ],
            }
          }
          const existing = detail.messages[idx]
          const parts = existing.parts ?? []
          const pIdx = parts.findIndex((p) => p.id === partId)
          let nextParts: MessagePart[]
          if (pIdx >= 0) {
            const prev = parts[pIdx]
            const prevText = prev.text ?? prev.content ?? ""
            nextParts = parts.map((p, i) => (i === pIdx ? { ...p, text: prevText + delta } : p))
          } else {
            nextParts = [...parts, { id: partId, type: "text", text: delta }]
          }
          const next = [...detail.messages]
          next[idx] = { ...existing, parts: nextParts }
          return { ...detail, messages: next }
        })
      },
      updateTodos(_sid: string, todos: Todo[]) {
        patchDetail((detail) => ({ ...detail, todos }))
      },
      setSessionStatus(_sid: string, status: string, reason?: string, outcome?: string) {
        delete optimisticBusyUntil[sessionId]
        const prevType = get().detail?.status?.type
        set((state) => {
          const synced = patchItemsStatus(state.items, state.counts, sessionId, status)
          const syncedBookmarks = patchItemsStatus(state.bookmarkedItems, synced.counts, sessionId, status)
          const nextDetail =
            state.detail && state.detail.sessionId === sessionId
              ? {
                  ...state.detail,
                  stopping: status === "busy" || status === "retry" ? state.detail.stopping : false,
                  status: {
                    type: status as SessionStatus["type"],
                    ...(reason ? { reason } : {}),
                    ...(outcome ? { outcome } : {}),
                  } as SessionStatus,
                }
              : state.detail
          return {
            items: synced.items,
            bookmarkedItems: syncedBookmarks.items,
            counts: synced.counts,
            detail: nextDetail,
          }
        })
        if ((prevType === "busy" || prevType === "retry") && status !== "busy" && status !== "retry") {
          void get().refreshSelectedDetail()
          void get().loadInbox({ silent: true })
        }
      },
      updateSessionInfo(info: Partial<Session> & { id: string }) {
        if (info.id !== sessionId) return
        patchDetail((detail) => ({
          ...detail,
          session: detail.session ? { ...detail.session, ...info } : detail.session,
        }))
      },
    }

    const connect = () => {
      if (disposed) return
      let unsub: (() => void) | null = null
      unsub = eventTransport.subscribe(
        { kind: "session", repoId, sessionId },
        {
          onOpen: () => {
            if (disposed) return
            attempts = 0
            patchDetail((d) => ({ ...d, streamingConnected: true }))
          },
          onReconnect: () => {
            if (disposed) return
            void get().refreshSelectedDetail()
          },
          onEvent: (name, rawData) => {
            if (disposed) return
            const data = parseEventData(rawData)
            if (data === undefined) return
            dispatchSseEvent(name, data, sessionId, sseTarget)
          },
          onClose: (reason) => {
            if (disposed) return
            patchDetail((d) => ({ ...d, streamingConnected: false }))
            if (reason !== "channel") return

            if (unsubscribeChannel === unsub) {
              unsubscribeChannel = null
            }
            unsub?.()

            const cur = get().detail
            const stillBusy =
              cur?.sessionId === sessionId && (cur.status?.type === "busy" || cur.status?.type === "retry")
            if (stillBusy && attempts < 4 && !reconnectTimer) {
              const delay = Math.min(1_500 * 2 ** attempts, 12_000)
              attempts += 1
              reconnectTimer = setTimeout(() => {
                reconnectTimer = null
                connect()
              }, delay)
            }
          },
        },
      )
      unsubscribeChannel = unsub
    }

    connect()

    return () => {
      disposed = true
      if (reconnectTimer) {
        clearTimeout(reconnectTimer)
        reconnectTimer = null
      }
      unsubscribeChannel?.()
      unsubscribeChannel = null
      patchDetail((d) => (d.streamingConnected ? { ...d, streamingConnected: false } : d))
    }
  },
}))
