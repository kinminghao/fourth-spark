import { create } from "zustand"
import type {
  InboxAction,
  InboxBucket,
  InboxCounts,
  InboxItem,
  Message,
  MessagePart,
  PromptFile,
  Session,
  SessionLinks,
  SessionStatus,
  Todo,
} from "../lib/api-client"
import * as api from "../lib/api-client"
import { dispatchSseEvent, parseEventData } from "../lib/sse-events"
import { notify } from "./notifications"

const EMPTY_COUNTS: InboxCounts = {
  inbox: 0,
  unread: 0,
  running: 0,
  snoozed: 0,
  archived: 0,
}

export interface InboxDetailState {
  repoId: string
  sessionId: string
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

interface InboxStoreState {
  items: InboxItem[]
  counts: InboxCounts
  bucket: InboxBucket
  repoFilter: string | null
  agentFilter: string | null
  selectedSessionId: string | null
  loading: boolean
  loaded: boolean
  detail: InboxDetailState | null

  setBucket: (bucket: InboxBucket) => void
  setRepoFilter: (repoId: string | null) => void
  setAgentFilter: (agent: string | null) => void
  loadInbox: (opts?: { silent?: boolean }) => Promise<void>
  selectItem: (sessionId: string | null) => Promise<void>
  refreshSelectedDetail: () => Promise<void>
  loadMoreDetailMessages: () => Promise<void>
  performAction: (sessionId: string, action: InboxAction, opts?: { snoozedUntil?: number }) => Promise<void>
  batchAction: (action: "mark_all_read" | "archive_read") => Promise<void>
  sendReply: (content: string, opts?: { model?: string; variant?: string; files?: PromptFile[] }) => Promise<boolean>
  abortSelected: () => Promise<void>
  revertSelected: (messageId: string) => Promise<void>
  startGlobalStream: () => () => void
  subscribeSelectedSessionStream: (repoId: string, sessionId: string) => () => void
}

let detailRequestVersion = 0
let listRequestVersion = 0
let globalEventSource: EventSource | null = null
let globalSubscribers = 0
let refreshDebounceTimer: ReturnType<typeof setTimeout> | null = null

export const useInboxStore = create<InboxStoreState>((set, get) => ({
  items: [],
  counts: EMPTY_COUNTS,
  bucket: "inbox",
  repoFilter: null,
  agentFilter: null,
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

  async loadInbox(opts) {
    const version = ++listRequestVersion
    const { bucket, repoFilter, agentFilter } = get()
    if (!opts?.silent) set({ loading: true })

    try {
      const res = await api.listInbox({
        bucket,
        repoId: repoFilter ?? undefined,
        agent: agentFilter ?? undefined,
      })
      if (version !== listRequestVersion) return

      const currentSelected = get().selectedSessionId
      const stillPresent = currentSelected && res.items.some((i) => i.sessionId === currentSelected)

      set({
        items: res.items,
        counts: res.counts,
        loading: false,
        loaded: true,
        ...(currentSelected && !stillPresent ? { selectedSessionId: null, detail: null } : {}),
      })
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

    const item = get().items.find((i) => i.sessionId === sessionId)
    if (!item) {
      set({ selectedSessionId: null, detail: null })
      return
    }

    const version = ++detailRequestVersion
    set({
      selectedSessionId: sessionId,
      detail: {
        repoId: item.repoId,
        sessionId,
        session: null,
        messages: [],
        hasMore: false,
        loadingMore: false,
        todos: [],
        links: undefined,
        status: undefined,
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
        counts:
          item.triageStatus === "inbox"
            ? { ...state.counts, unread: Math.max(0, state.counts.unread - 1) }
            : state.counts,
      }))
      void api.updateInboxItem(sessionId, "read").catch(() => {})
    }

    try {
      const [snapshot, msgPage] = await Promise.all([
        api.getSessionSnapshot(item.repoId, sessionId),
        api.getMessages(item.repoId, sessionId, { limit: 40 }),
      ])
      if (version !== detailRequestVersion) return

      set({
        detail: {
          repoId: item.repoId,
          sessionId,
          session: snapshot.session,
          messages: msgPage.messages,
          hasMore: msgPage.hasMore,
          loadingMore: false,
          todos: snapshot.todos,
          links: snapshot.links,
          status: snapshot.status,
          loading: false,
          stopping: false,
          sendError: null,
          streamingConnected: false,
        },
      })
    } catch {
      if (version !== detailRequestVersion) return
      set((state) => (state.detail?.sessionId === sessionId ? { detail: { ...state.detail, loading: false } } : {}))
    }
  },

  async refreshSelectedDetail() {
    const detail = get().detail
    if (!detail) return
    const { repoId, sessionId } = detail
    try {
      const [snapshot, msgPage] = await Promise.all([
        api.getSessionSnapshot(repoId, sessionId),
        api.getMessages(repoId, sessionId, { limit: Math.max(40, detail.messages.length) }),
      ])
      if (get().selectedSessionId !== sessionId) return
      set((state) => ({
        detail: {
          repoId,
          sessionId,
          session: snapshot.session,
          messages: msgPage.messages,
          hasMore: msgPage.hasMore,
          loadingMore: false,
          todos: snapshot.todos,
          links: snapshot.links,
          status: snapshot.status,
          loading: false,
          stopping:
            snapshot.status?.type === "busy" || snapshot.status?.type === "retry"
              ? Boolean(state.detail?.stopping)
              : false,
          sendError: state.detail?.sessionId === sessionId ? state.detail.sendError : null,
          streamingConnected: state.detail?.sessionId === sessionId ? state.detail.streamingConnected : false,
        },
      }))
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

    try {
      await api.updateInboxItem(sessionId, action, opts)
      await get().loadInbox({ silent: true })
      if (removesFromCurrentBucket && state.selectedSessionId === sessionId) {
        await get().selectItem(nextSessionId)
      }
    } catch {
      notify("更新收件箱状态失败", "error")
    }
  },

  async batchAction(action) {
    const repoFilter = get().repoFilter
    try {
      await api.batchUpdateInbox({ action, repoId: repoFilter ?? undefined })
      await get().loadInbox({ silent: true })
    } catch {
      notify("批量操作失败", "error")
    }
  },

  async sendReply(content, opts) {
    const trimmed = content.trim()
    const detail = get().detail
    if ((!trimmed && !opts?.files?.length) || !detail) return false

    set((state) =>
      state.detail?.sessionId === detail.sessionId ? { detail: { ...state.detail, sendError: null } } : {},
    )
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
      const msg = err instanceof Error ? err.message : "发送回复失败"
      set((state) =>
        state.detail?.sessionId === detail.sessionId ? { detail: { ...state.detail, sendError: msg } } : {},
      )
      notify("发送回复失败", "error")
      return false
    }
  },

  async abortSelected() {
    const detail = get().detail
    if (!detail || detail.stopping) return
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
    if (typeof EventSource !== "undefined" && !globalEventSource) {
      const es = new EventSource("/api/inbox/events")
      globalEventSource = es
      es.addEventListener("inbox.changed", (evt) => {
        let changedSessionId = ""
        try {
          const parsed = JSON.parse((evt as MessageEvent).data) as { sessionId?: string }
          changedSessionId = parsed.sessionId ?? ""
        } catch {
          // ignore
        }

        if (refreshDebounceTimer) clearTimeout(refreshDebounceTimer)
        refreshDebounceTimer = setTimeout(() => {
          void get().loadInbox({ silent: true })
          if (changedSessionId && get().selectedSessionId === changedSessionId) {
            void get().refreshSelectedDetail()
          }
        }, 250)
      })
    }

    return () => {
      globalSubscribers = Math.max(0, globalSubscribers - 1)
      if (globalSubscribers === 0) {
        if (refreshDebounceTimer) {
          clearTimeout(refreshDebounceTimer)
          refreshDebounceTimer = null
        }
        if (globalEventSource) {
          globalEventSource.close()
          globalEventSource = null
        }
      }
    }
  },

  subscribeSelectedSessionStream(repoId, sessionId) {
    if (typeof EventSource === "undefined") return () => {}

    let disposed = false
    let source: EventSource | null = null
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
        const prevType = get().detail?.status?.type
        patchDetail((detail) => ({
          ...detail,
          stopping: status === "busy" || status === "retry" ? detail.stopping : false,
          status: {
            type: status as SessionStatus["type"],
            ...(reason ? { reason } : {}),
            ...(outcome ? { outcome } : {}),
          } as SessionStatus,
        }))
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

    const KNOWN_EVENTS = [
      "message.updated",
      "message.part.updated",
      "message.part.delta",
      "todo.updated",
      "session.status",
      "session.idle",
      "session.error",
      "session.updated",
    ]

    const connect = () => {
      if (disposed) return
      const es = new EventSource(api.sessionEventsUrl(repoId, sessionId))
      source = es

      es.onopen = () => {
        attempts = 0
        patchDetail((d) => ({ ...d, streamingConnected: true }))
      }

      const handle = (name: string, evt: Event) => {
        if (disposed || !(evt instanceof MessageEvent)) return
        const data = parseEventData(evt.data)
        if (data === undefined) return
        dispatchSseEvent(name, data, sessionId, sseTarget)
      }

      es.onmessage = (evt) => handle("message", evt)
      for (const evtName of KNOWN_EVENTS) {
        es.addEventListener(evtName, (evt) => handle(evtName, evt))
      }

      es.onerror = () => {
        if (disposed) return
        patchDetail((d) => ({ ...d, streamingConnected: false }))
        es.close()
        if (source === es) source = null

        const cur = get().detail
        const stillBusy = cur?.sessionId === sessionId && (cur.status?.type === "busy" || cur.status?.type === "retry")
        if (stillBusy && attempts < 4) {
          const delay = Math.min(1_500 * 2 ** attempts, 12_000)
          attempts += 1
          reconnectTimer = setTimeout(connect, delay)
        }
      }
    }

    connect()

    return () => {
      disposed = true
      if (reconnectTimer) {
        clearTimeout(reconnectTimer)
        reconnectTimer = null
      }
      source?.close()
      source = null
      patchDetail((d) => (d.streamingConnected ? { ...d, streamingConnected: false } : d))
    }
  },
}))
