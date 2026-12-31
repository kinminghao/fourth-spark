import { create } from "zustand"
import type { PeerInfo, PeerSelfInfo, PeerSyncAllResultItem, PeerSyncScope } from "../lib/api-client"
import * as api from "../lib/api-client"
import { eventTransport } from "../lib/event-transport"
import { useCustomAgentStore } from "./custom-agent-store"
import { useInboxStore } from "./inbox-store"
import { useIssueStore } from "./issue-store"
import { usePrStore } from "./pr-store"
import { useRepoStore } from "./repo-store"
import { useSessionStore } from "./session-store"
import { useWorkStore } from "./work-store"

interface PeerState {
  self: PeerSelfInfo | null
  peers: PeerInfo[]
  peerScope: string // "all" | "local" | <peerId>
  loading: boolean
  syncing: boolean
  lastSyncedAt: number | null
  commanderConfigSyncVersion: number
  commanderProfilesSyncVersion: number
  error: string | null

  init: () => () => void
  loadPeers: () => Promise<void>
  setPeerScope: (scope: string) => void
  updateSelf: (patch: {
    peerName?: string
    advertisedUrl?: string | null
    regenerateToken?: boolean
    syncScope?: Partial<PeerSyncScope>
    tags?: string[]
    description?: string
  }) => Promise<PeerSelfInfo>
  addPeer: (payload: { url: string; pairToken: string; name?: string }) => Promise<PeerInfo>
  updatePeer: (
    peerId: string,
    patch: { name?: string; url?: string; authToken?: string; enabled?: boolean },
  ) => Promise<PeerInfo>
  removePeer: (peerId: string) => Promise<void>
  pingPeer: (peerId: string) => Promise<boolean>
  syncPeer: (peerId: string, full?: boolean) => Promise<void>
  syncAll: (full?: boolean) => Promise<PeerSyncAllResultItem[]>
}

export const usePeerStore = create<PeerState>((set, get) => ({
  self: null,
  peers: [],
  peerScope: api.getActivePeerScope(),
  loading: false,
  syncing: false,
  lastSyncedAt: null,
  commanderConfigSyncVersion: 0,
  commanderProfilesSyncVersion: 0,
  error: null,

  init: () => {
    void get().loadPeers()
    let refreshTimer: ReturnType<typeof setTimeout> | null = null
    let pendingReloadRepos = false
    let pendingReloadAgents = false
    const scheduleRefresh = (reloadRepos: boolean, reloadAgents: boolean) => {
      if (reloadRepos) pendingReloadRepos = true
      if (reloadAgents) pendingReloadAgents = true
      if (refreshTimer) clearTimeout(refreshTimer)
      refreshTimer = setTimeout(() => {
        refreshTimer = null
        const doRepos = pendingReloadRepos
        const doAgents = pendingReloadAgents
        pendingReloadRepos = false
        pendingReloadAgents = false
        void get().loadPeers()
        if (doRepos) void useRepoStore.getState().loadRepos({ silent: true })
        if (doAgents) void useCustomAgentStore.getState().loadAgents()
      }, 300)
    }

    const unsub = eventTransport.subscribe(
      { kind: "peers" },
      {
        onEvent: (eventName, data) => {
          if (eventName === "peers.changed") {
            const reason =
              data && typeof data === "object" && "reason" in data ? String((data as { reason?: unknown }).reason) : ""
            const affectsRepos = reason !== "sync_result" && reason !== "self_updated"
            scheduleRefresh(affectsRepos, false)
          } else if (eventName === "sync.updated") {
            const entities =
              data &&
              typeof data === "object" &&
              "entities" in data &&
              Array.isArray((data as { entities?: unknown }).entities)
                ? (data as { entities: unknown[] }).entities.filter((e): e is string => typeof e === "string")
                : []
            const bumpConfig =
              entities.length === 0 || entities.includes("commander_config") || entities.includes("custom_agent")
            const bumpProfiles = entities.length === 0 || entities.includes("commander_repo_profile")
            set((state) => ({
              lastSyncedAt: Date.now(),
              ...(bumpConfig ? { commanderConfigSyncVersion: state.commanderConfigSyncVersion + 1 } : {}),
              ...(bumpProfiles ? { commanderProfilesSyncVersion: state.commanderProfilesSyncVersion + 1 } : {}),
            }))
            scheduleRefresh(false, true)
          }
        },
        onReconnect: () => {
          void get().loadPeers()
        },
      },
    )

    return () => {
      if (refreshTimer) clearTimeout(refreshTimer)
      unsub()
    }
  },

  loadPeers: async () => {
    set({ loading: true, error: null })
    try {
      const { self, peers } = await api.listPeers()
      const maxSync = peers.reduce<number | null>((acc, p) => {
        if (!p.lastSyncAt) return acc
        return acc === null ? p.lastSyncAt : Math.max(acc, p.lastSyncAt)
      }, null)
      // Reset scope to "all" if the currently scoped peer was removed
      const currentScope = get().peerScope
      const scopeValid =
        currentScope === "all" ||
        currentScope === "local" ||
        currentScope === self.peerId ||
        peers.some((p) => p.id === currentScope)
      const nextScope = scopeValid ? currentScope : "all"
      if (!scopeValid) api.setActivePeerScope("all")

      set({
        self,
        peers,
        peerScope: nextScope,
        lastSyncedAt: maxSync ?? get().lastSyncedAt,
        loading: false,
      })
    } catch (err) {
      set({
        loading: false,
        error: err instanceof Error ? err.message : "加载互联设备失败",
      })
    }
  },

  setPeerScope: (scope) => {
    const normalized = scope || "all"
    api.setActivePeerScope(normalized)
    set({ peerScope: normalized })
    // Refresh global cross-device views immediately
    void useRepoStore.getState().loadRepos({ silent: true })
    void useInboxStore.getState().loadInbox()
    void useWorkStore.getState().loadOverview()
    const sessState = useSessionStore.getState()
    if (sessState.sessionScope === "all") {
      void sessState.loadAllSessions()
    }
    const issueState = useIssueStore.getState()
    if (issueState.loaded) {
      void issueState.loadDevIssues(null)
    }
    const prState = usePrStore.getState()
    if (prState.loaded) {
      void prState.loadDevPulls(null)
    }
  },

  updateSelf: async (patch) => {
    const updated = await api.updateSelfPeer(patch)
    set({ self: updated })
    return updated
  },

  addPeer: async (payload) => {
    const created = await api.addPeer(payload)
    await get().loadPeers()
    void useRepoStore.getState().loadRepos({ silent: true })
    void useCustomAgentStore.getState().loadAgents()
    return created
  },

  updatePeer: async (peerId, patch) => {
    const updated = await api.updatePeer(peerId, patch)
    await get().loadPeers()
    void useRepoStore.getState().loadRepos({ silent: true })
    return updated
  },

  removePeer: async (peerId) => {
    await api.deletePeer(peerId)
    if (get().peerScope === peerId) {
      api.setActivePeerScope("all")
      set({ peerScope: "all" })
    }
    await get().loadPeers()
    void useRepoStore.getState().loadRepos({ silent: true })
  },

  pingPeer: async (peerId) => {
    const res = await api.pingPeer(peerId)
    await get().loadPeers()
    if (res.online) void useRepoStore.getState().loadRepos({ silent: true })
    return res.online
  },

  syncPeer: async (peerId, full = false) => {
    set({ syncing: true })
    try {
      await api.syncPeer(peerId, full)
      set((state) => ({
        lastSyncedAt: Date.now(),
        commanderConfigSyncVersion: state.commanderConfigSyncVersion + 1,
        commanderProfilesSyncVersion: state.commanderProfilesSyncVersion + 1,
      }))
      await get().loadPeers()
      void useCustomAgentStore.getState().loadAgents()
    } finally {
      set({ syncing: false })
    }
  },

  syncAll: async (full = false) => {
    set({ syncing: true })
    try {
      const res = await api.syncAllPeers(full)
      set((state) => ({
        lastSyncedAt: Date.now(),
        commanderConfigSyncVersion: state.commanderConfigSyncVersion + 1,
        commanderProfilesSyncVersion: state.commanderProfilesSyncVersion + 1,
      }))
      await get().loadPeers()
      void useCustomAgentStore.getState().loadAgents()
      return res.results
    } finally {
      set({ syncing: false })
    }
  },
}))
