import { create } from "zustand"
import type {
  InboxItem,
  Issue,
  Milestone,
  PersistentPullRequest,
  WorkOverviewResponse,
  WorkViewId,
  WorkViewResponse,
} from "../lib/api-client"
import * as api from "../lib/api-client"
import { useInboxStore } from "./inbox-store"

const PROJECT_ORDER_STORAGE_KEY = "fourth-spark:work-project-order"

function loadProjectOrderFromStorage(): string[] {
  try {
    const raw = localStorage.getItem(PROJECT_ORDER_STORAGE_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed.filter((id): id is string => typeof id === "string" && id.trim().length > 0)
  } catch {
    return []
  }
}

function saveProjectOrderToStorage(order: readonly string[]): void {
  try {
    localStorage.setItem(PROJECT_ORDER_STORAGE_KEY, JSON.stringify(order))
  } catch {
    // Ignore quota/private mode errors
  }
}

export function applyProjectOrder<T extends { repoId: string; repoName: string }>(
  projects: readonly T[],
  order: readonly string[],
): T[] {
  if (order.length === 0) return [...projects]
  const rank = new Map<string, number>()
  order.forEach((id, idx) => {
    if (!rank.has(id)) rank.set(id, idx)
  })
  return [...projects].sort((a, b) => {
    const ra = rank.get(a.repoId)
    const rb = rank.get(b.repoId)
    if (ra !== undefined && rb !== undefined) return ra - rb
    if (ra !== undefined) return -1
    if (rb !== undefined) return 1
    return a.repoName.localeCompare(b.repoName)
  })
}

export function applyRepoOrder<T extends { id: string; name: string }>(
  repos: readonly T[],
  order: readonly string[],
): T[] {
  if (order.length === 0) return [...repos]
  const rank = new Map<string, number>()
  order.forEach((id, idx) => {
    if (!rank.has(id)) rank.set(id, idx)
  })
  return [...repos].sort((a, b) => {
    const ra = rank.get(a.id)
    const rb = rank.get(b.id)
    if (ra !== undefined && rb !== undefined) return ra - rb
    if (ra !== undefined) return -1
    if (rb !== undefined) return 1
    return a.name.localeCompare(b.name)
  })
}

export type ProjectWorkTab = "sessions" | "issues" | "pulls"

export const PROJECT_TAB_LABELS: Record<ProjectWorkTab, string> = {
  sessions: "会话",
  issues: "Issues",
  pulls: "PRs",
}

function viewIdForProjectTab(tab: ProjectWorkTab): WorkViewId {
  if (tab === "issues") return "issues"
  if (tab === "pulls") return "pulls"
  return "recent"
}

function defaultStateForProjectTab(tab: ProjectWorkTab): string {
  if (tab === "sessions") return "session"
  return "open"
}

export interface WorkViewFilters {
  repoId: string | null
  agentId: string | null
  q: string
  state: string
}

export type WorkBackTarget =
  | {
      kind?: "view"
      label: string
      viewId: WorkViewId
      repoId: string | null
      filters: WorkViewFilters
    }
  | {
      kind: "project"
      label: string
      repoId: string
      repoName: string
      tab: ProjectWorkTab
      filters: WorkViewFilters
    }

export type WorkStage =
  | { kind: "inbox"; itemKey?: string | null }
  | { kind: "view"; viewId: WorkViewId; repoId: string | null; title?: string }
  | { kind: "project"; repoId: string; repoName: string; tab: ProjectWorkTab }
  | {
      kind: "session"
      repoId: string
      repoName: string
      sessionId: string
      from?: WorkBackTarget
    }
  | {
      kind: "issue"
      repoId: string
      repoName: string
      issueId: string
      issueNumber: number
      inboxItemKey?: string | null
      from?: WorkBackTarget
    }
  | {
      kind: "pr"
      repoId: string
      repoName: string
      prId: string
      prNumber: number
      inboxItemKey?: string | null
      from?: WorkBackTarget
    }

export const WORK_VIEW_LABELS: Record<WorkViewId, string> = {
  running: "运行中",
  attention: "待我决策",
  issues: "全部 Issues",
  pulls: "待合 PR",
  recent: "最近任务",
}

function defaultStateFilterForView(viewId: WorkViewId): string {
  if (viewId === "issues" || viewId === "pulls") return "open"
  if (viewId === "recent") return "all"
  return "all"
}

export interface IssueDetailLoadState {
  loading: boolean
  issue: Issue | null
  milestone: Milestone | null
  error: string | null
}

export interface PrDetailLoadState {
  loading: boolean
  pr: PersistentPullRequest | null
  error: string | null
}

interface WorkStoreState {
  overview: WorkOverviewResponse | null
  overviewLoading: boolean
  overviewLoaded: boolean
  projectOrder: string[]

  stage: WorkStage
  viewFilters: WorkViewFilters
  viewData: WorkViewResponse | null
  viewLoading: boolean

  issueDetail: IssueDetailLoadState
  prDetail: PrDetailLoadState

  loadOverview: (opts?: { silent?: boolean }) => Promise<void>
  reorderProjects: (orderedRepoIds: string[]) => Promise<void>

  openProject: (
    repoId: string,
    repoName: string,
    opts?: { tab?: ProjectWorkTab; state?: string; preserveFilters?: boolean },
  ) => Promise<void>
  switchProjectTab: (tab: ProjectWorkTab) => Promise<void>

  openView: (
    viewId: WorkViewId,
    opts?: { repoId?: string | null; state?: string; title?: string; preserveFilters?: boolean },
  ) => Promise<void>
  setViewFilters: (patch: Partial<WorkViewFilters>) => Promise<void>
  refreshActiveView: () => Promise<void>

  openInboxItem: (item: InboxItem) => Promise<void>
  openSessionDetail: (params: {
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
    from?: WorkBackTarget
  }) => Promise<void>
  openIssueDetail: (params: {
    repoId: string
    repoName: string
    issueId: string
    issueNumber: number
    inboxItemKey?: string | null
    from?: WorkBackTarget
  }) => Promise<void>
  openPrDetail: (params: {
    repoId: string
    repoName: string
    prId: string
    prNumber: number
    inboxItemKey?: string | null
    from?: WorkBackTarget
  }) => Promise<void>
  updateLoadedIssue: (updated: Issue) => void
  goBack: () => Promise<void>
  resetToInbox: () => void
}

let viewRequestVersion = 0
let entityRequestVersion = 0

const EMPTY_FILTERS: WorkViewFilters = {
  repoId: null,
  agentId: null,
  q: "",
  state: "open",
}

export const useWorkStore = create<WorkStoreState>((set, get) => ({
  overview: null,
  overviewLoading: false,
  overviewLoaded: false,
  projectOrder: loadProjectOrderFromStorage(),

  stage: { kind: "inbox" },
  viewFilters: EMPTY_FILTERS,
  viewData: null,
  viewLoading: false,

  issueDetail: { loading: false, issue: null, milestone: null, error: null },
  prDetail: { loading: false, pr: null, error: null },

  async loadOverview(opts) {
    if (!opts?.silent) set({ overviewLoading: true })
    try {
      const overview = await api.getWorkOverview()
      const serverOrder = overview.projects.map((p) => p.repoId)
      saveProjectOrderToStorage(serverOrder)
      set({ overview, projectOrder: serverOrder, overviewLoading: false, overviewLoaded: true })
    } catch {
      set({ overviewLoading: false, overviewLoaded: true })
    }
  },

  async reorderProjects(orderedRepoIds) {
    const deduped = Array.from(new Set(orderedRepoIds.filter(Boolean)))
    saveProjectOrderToStorage(deduped)
    set((state) => ({
      projectOrder: deduped,
      overview: state.overview
        ? {
            ...state.overview,
            projects: applyProjectOrder(state.overview.projects, deduped),
          }
        : state.overview,
    }))
    try {
      await api.saveWorkProjectOrder(deduped)
    } catch {
      // Keep local optimistic order; next overview load will reconcile if server rejected.
    }
  },

  async openProject(repoId, repoName, opts) {
    const tab: ProjectWorkTab = opts?.tab ?? "sessions"
    const viewId = viewIdForProjectTab(tab)
    const nextFilters: WorkViewFilters = opts?.preserveFilters
      ? {
          ...get().viewFilters,
          repoId,
          ...(opts.state !== undefined ? { state: opts.state } : {}),
        }
      : {
          repoId,
          agentId: null,
          q: "",
          state: opts?.state ?? defaultStateForProjectTab(tab),
        }

    const version = ++viewRequestVersion
    set({
      stage: { kind: "project", repoId, repoName, tab },
      viewFilters: nextFilters,
      viewLoading: true,
    })

    try {
      const data = await api.listWorkViewItems(viewId, {
        repoId,
        agentId: nextFilters.agentId ?? undefined,
        q: nextFilters.q.trim() || undefined,
        state: nextFilters.state || undefined,
      })
      if (version !== viewRequestVersion) return
      set({ viewData: data, viewLoading: false })
    } catch {
      if (version !== viewRequestVersion) return
      set({ viewData: { viewId, items: [], total: 0 }, viewLoading: false })
    }
  },

  async switchProjectTab(tab) {
    const stage = get().stage
    if (stage.kind !== "project") return
    await get().openProject(stage.repoId, stage.repoName, { tab })
  },

  async openView(viewId, opts) {
    const nextFilters: WorkViewFilters = opts?.preserveFilters
      ? {
          ...get().viewFilters,
          ...(opts.repoId !== undefined ? { repoId: opts.repoId } : {}),
          ...(opts.state !== undefined ? { state: opts.state } : {}),
        }
      : {
          repoId: opts?.repoId ?? null,
          agentId: null,
          q: "",
          state: opts?.state ?? defaultStateFilterForView(viewId),
        }

    const version = ++viewRequestVersion
    set({
      stage: { kind: "view", viewId, repoId: nextFilters.repoId, title: opts?.title },
      viewFilters: nextFilters,
      viewLoading: true,
    })

    try {
      const data = await api.listWorkViewItems(viewId, {
        repoId: nextFilters.repoId ?? undefined,
        agentId: nextFilters.agentId ?? undefined,
        q: nextFilters.q.trim() || undefined,
        state: nextFilters.state || undefined,
      })
      if (version !== viewRequestVersion) return
      set({ viewData: data, viewLoading: false })
    } catch {
      if (version !== viewRequestVersion) return
      set({ viewData: { viewId, items: [], total: 0 }, viewLoading: false })
    }
  },

  async setViewFilters(patch) {
    const stage = get().stage
    if (stage.kind !== "view" && stage.kind !== "project") return
    const nextFilters =
      stage.kind === "project"
        ? { ...get().viewFilters, ...patch, repoId: stage.repoId }
        : { ...get().viewFilters, ...patch }
    const viewId = stage.kind === "project" ? viewIdForProjectTab(stage.tab) : stage.viewId
    const version = ++viewRequestVersion
    set({
      stage: stage.kind === "view" ? { ...stage, repoId: nextFilters.repoId } : stage,
      viewFilters: nextFilters,
      viewLoading: true,
    })
    try {
      const data = await api.listWorkViewItems(viewId, {
        repoId: nextFilters.repoId ?? undefined,
        agentId: nextFilters.agentId ?? undefined,
        q: nextFilters.q.trim() || undefined,
        state: nextFilters.state || undefined,
      })
      if (version !== viewRequestVersion) return
      set({ viewData: data, viewLoading: false })
    } catch {
      if (version !== viewRequestVersion) return
      set({ viewLoading: false })
    }
  },

  async refreshActiveView() {
    const stage = get().stage
    if (stage.kind !== "view" && stage.kind !== "project") return
    const filters = get().viewFilters
    const viewId = stage.kind === "project" ? viewIdForProjectTab(stage.tab) : stage.viewId
    const version = ++viewRequestVersion
    try {
      const data = await api.listWorkViewItems(viewId, {
        repoId: filters.repoId ?? undefined,
        agentId: filters.agentId ?? undefined,
        q: filters.q.trim() || undefined,
        state: filters.state || undefined,
      })
      if (version !== viewRequestVersion) return
      set({ viewData: data, viewLoading: false })
    } catch {
      // Ignore transient refresh failure
    }
  },

  async openInboxItem(item) {
    const type = item.itemType ?? "session"
    if (type === "issue" && item.issueId && item.issueNumber != null) {
      if (item.readAt === null) {
        void useInboxStore.getState().performEntityAction(item.itemKey, "read")
      }
      await get().openIssueDetail({
        repoId: item.repoId,
        repoName: item.repoName,
        issueId: item.issueId,
        issueNumber: item.issueNumber,
        inboxItemKey: item.itemKey,
      })
      return
    }
    if (type === "pr" && item.prId && item.prNumber != null) {
      if (item.readAt === null) {
        void useInboxStore.getState().performEntityAction(item.itemKey, "read")
      }
      await get().openPrDetail({
        repoId: item.repoId,
        repoName: item.repoName,
        prId: item.prId,
        prNumber: item.prNumber,
        inboxItemKey: item.itemKey,
      })
      return
    }
    // Session item
    set({ stage: { kind: "inbox", itemKey: item.itemKey } })
    await useInboxStore.getState().selectItem(item.sessionId)
  },

  async openSessionDetail(params) {
    set({
      stage: {
        kind: "session",
        repoId: params.repoId,
        repoName: params.repoName,
        sessionId: params.sessionId,
        from: params.from,
      },
    })
    await useInboxStore.getState().openSessionDirectly(params)
  },

  async openIssueDetail(params) {
    const version = ++entityRequestVersion
    set({
      stage: {
        kind: "issue",
        repoId: params.repoId,
        repoName: params.repoName,
        issueId: params.issueId,
        issueNumber: params.issueNumber,
        inboxItemKey: params.inboxItemKey ?? null,
        from: params.from,
      },
      issueDetail: { loading: true, issue: null, milestone: null, error: null },
    })
    try {
      const res = await api.getIssue(params.repoId, params.issueNumber)
      if (version !== entityRequestVersion) return
      set({
        issueDetail: { loading: false, issue: res.issue, milestone: res.milestone, error: null },
      })
    } catch (err) {
      if (version !== entityRequestVersion) return
      set({
        issueDetail: {
          loading: false,
          issue: null,
          milestone: null,
          error: err instanceof Error ? err.message : "加载 Issue 失败",
        },
      })
    }
  },

  async openPrDetail(params) {
    const version = ++entityRequestVersion
    set({
      stage: {
        kind: "pr",
        repoId: params.repoId,
        repoName: params.repoName,
        prId: params.prId,
        prNumber: params.prNumber,
        inboxItemKey: params.inboxItemKey ?? null,
        from: params.from,
      },
      prDetail: { loading: true, pr: null, error: null },
    })
    try {
      const pr = await api.getPull(params.repoId, params.prNumber)
      if (version !== entityRequestVersion) return
      set({ prDetail: { loading: false, pr, error: null } })
    } catch (err) {
      if (version !== entityRequestVersion) return
      set({
        prDetail: {
          loading: false,
          pr: null,
          error: err instanceof Error ? err.message : "加载 PR 失败",
        },
      })
    }
  },

  updateLoadedIssue(updated) {
    set((state) => ({
      issueDetail:
        state.issueDetail.issue?.id === updated.id ? { ...state.issueDetail, issue: updated } : state.issueDetail,
    }))
  },

  async goBack() {
    const stage = get().stage
    if ((stage.kind === "session" || stage.kind === "issue" || stage.kind === "pr") && stage.from) {
      if (stage.from.kind === "project") {
        const { repoId, repoName, tab, filters } = stage.from
        set({ viewFilters: filters })
        await get().openProject(repoId, repoName, { tab, preserveFilters: true })
        return
      }
      const { viewId, repoId, filters, label } = stage.from
      set({ viewFilters: filters })
      await get().openView(viewId, { repoId, title: label, preserveFilters: true })
      return
    }
    set({ stage: { kind: "inbox" } })
  },

  resetToInbox() {
    set({ stage: { kind: "inbox" } })
  },
}))
