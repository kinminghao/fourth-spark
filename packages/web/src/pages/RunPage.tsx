import clsx from "clsx"
import { Play, X } from "lucide-react"
import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react"
import { useSearchParams } from "react-router-dom"
import { FilePreviewContent } from "../components/FilePreviewContent"
import { MarkdownContent } from "../components/MarkdownContent"
import { RunRepoTabBar, shortRepoName } from "../components/RunRepoTabBar"
import { RunView } from "../components/RunView"
import {
  CollapsibleSessionSidebar,
  filterAndSortSessions,
  type SessionLinkedBadgeItem,
  SessionListItem,
  SessionListPanel,
  useFirstVisitSwipePeekHint,
} from "../components/SessionListPanel"
import { type PreviewFileInfo, SidePanel } from "../components/SidePanel"
import { SwipeDrawer } from "../components/SwipeDrawer"
import { useSwipeDrawer } from "../hooks/use-swipe-drawer"
import type { RuntimeInfo } from "../lib/api-client"
import * as api from "../lib/api-client"
import { HIGHLIGHT_DURATION_MS, SCROLL_DELAY_MS } from "../lib/constants"
import { getDirname } from "../lib/markdown-links"
import { countCompletedTodos } from "../lib/message-parts"
import { resolveCapabilities } from "../lib/runtime-capabilities"
import { useCustomAgentStore } from "../stores/custom-agent-store"
import { useIssueStore } from "../stores/issue-store"
import { useLayoutStore } from "../stores/layout-store"
import { useRepoStore } from "../stores/repo-store"
import { EMPTY_MESSAGES, EMPTY_TODOS, useSessionStore } from "../stores/session-store"
import { applyRepoOrder, useWorkStore } from "../stores/work-store"

const RUN_SCOPE_STORAGE_KEY = "fs:run-scope"

function readStoredRunScope(): string | null {
  try {
    return localStorage.getItem(RUN_SCOPE_STORAGE_KEY)
  } catch {
    return null
  }
}

function saveStoredRunScope(scopeRepoId: string | null): void {
  try {
    localStorage.setItem(RUN_SCOPE_STORAGE_KEY, scopeRepoId ?? "all")
  } catch {
    // ignore storage errors
  }
}

function SessionPanel({
  scopeRepoId,
  onSelectRepoScope,
  onClose,
}: {
  scopeRepoId: string | null
  onSelectRepoScope: (repoId: string) => void
  onClose?: () => void
}) {
  const showPeekHint = useFirstVisitSwipePeekHint()

  const sessions = useSessionStore((s) => s.sessions)
  const activeSessionId = useSessionStore((s) => s.activeSessionId)
  const statuses = useSessionStore((s) => s.sessionStatuses)
  const sessionFilter = useSessionStore((s) => s.sessionFilter)
  const setSessionFilter = useSessionStore((s) => s.setSessionFilter)
  const setActiveSession = useSessionStore((s) => s.setActiveSession)
  const renameSession = useSessionStore((s) => s.renameSession)
  const toggleSessionComplete = useSessionStore((s) => s.toggleSessionComplete)
  const activeRepoId = useRepoStore((s) => s.activeRepoId)
  const repos = useRepoStore((s) => s.repos)
  const setActiveRepo = useRepoStore((s) => s.setActiveRepo)
  const issues = useIssueStore((s) => s.issues)
  const allSessionLinks = useSessionStore((s) => s.allSessionLinks)
  const allTodos = useSessionStore((s) => s.todos)
  const sessionSearch = useSessionStore((s) => s.sessionSearch)
  const setSessionSearch = useSessionStore((s) => s.setSessionSearch)
  const toggleSessionPin = useSessionStore((s) => s.toggleSessionPin)
  const customAgents = useCustomAgentStore((s) => s.agents)
  const customAgentMap = new Map(customAgents.map((a) => [a.id, a]))
  const repoNameById = new Map(repos.map((r) => [r.id, r.name]))
  const isAllMode = scopeRepoId === null
  const hasAnyRepo = repos.length > 0

  const topLevel = filterAndSortSessions(
    sessions.filter((s) => !s.parentID),
    {
      filter: sessionFilter,
      search: sessionSearch,
      getSearchTexts: (s) => [
        s.customAgentId ? customAgentMap.get(s.customAgentId)?.name : undefined,
        isAllMode ? (s.repoName ?? (s.repoId ? repoNameById.get(s.repoId) : undefined)) : undefined,
      ],
    },
  )

  const issueMap = new Map(issues.map((i) => [i.id, i]))

  return (
    <SessionListPanel
      title={isAllMode ? "全部运行" : "运行"}
      icon={<Play className="h-3.5 w-3.5" />}
      showControls={hasAnyRepo}
      filter={sessionFilter}
      onFilterChange={setSessionFilter}
      filterAriaLabel="筛选运行记录"
      search={sessionSearch}
      onSearchChange={setSessionSearch}
      searchPlaceholder={isAllMode ? "搜索运行记录或仓库…" : "搜索运行记录…"}
      onNew={
        hasAnyRepo
          ? () => {
              useSessionStore.setState({ activeSessionId: null })
              onClose?.()
            }
          : undefined
      }
      newButtonTitle="新建运行"
      isEmpty={!hasAnyRepo || topLevel.length === 0}
      emptyIcon={<Play className="h-4 w-4" />}
      emptyTitle={!hasAnyRepo ? "尚未注册仓库" : "暂无运行记录"}
      emptyDescription={!hasAnyRepo ? undefined : "点击右上角 + 发起一次新的 Agent 运行"}
    >
      {topLevel.map((session, idx) => {
        const linkedIssue = session.issueId ? issueMap.get(session.issueId) : undefined
        const customAgent = session.customAgentId ? customAgentMap.get(session.customAgentId) : undefined
        const agentLabel = customAgent?.name ?? (session.agent?.trim() || undefined)
        const sLinks = allSessionLinks[session.id]
        const linkedItems: SessionLinkedBadgeItem[] = []
        if (sLinks) {
          for (const i of sLinks.issues) linkedItems.push({ number: i.number, state: i.state, type: "issue" })
          for (const p of sLinks.pullRequests)
            linkedItems.push({ number: p.number, state: p.state, type: "pr", mergedAt: p.mergedAt })
        }
        const sessionRepoId = session.repoId ?? scopeRepoId ?? activeRepoId
        const fullRepoName = session.repoName ?? (sessionRepoId ? repoNameById.get(sessionRepoId) : undefined)
        const repoBadge = isAllMode && fullRepoName ? shortRepoName(fullRepoName) : undefined
        return (
          <SessionListItem
            key={session.id}
            session={session}
            isActive={session.id === activeSessionId}
            peekHint={showPeekHint && idx === 0}
            status={statuses[session.id]}
            agentLabel={agentLabel}
            customAgentId={customAgent?.id ?? session.customAgentId ?? null}
            repoBadge={repoBadge}
            onSelectRepo={sessionRepoId ? () => onSelectRepoScope(sessionRepoId) : undefined}
            issue={
              linkedIssue
                ? { number: linkedIssue.number, title: linkedIssue.title, state: linkedIssue.state }
                : undefined
            }
            linkedItems={linkedItems.length > 0 ? linkedItems : undefined}
            onSelect={() => {
              if (sessionRepoId) {
                if (sessionRepoId !== activeRepoId) setActiveRepo(sessionRepoId)
                void setActiveSession(sessionRepoId, session.id)
              }
              onClose?.()
            }}
            onRename={(title) => sessionRepoId && void renameSession(sessionRepoId, session.id, title)}
            onToggleComplete={() => sessionRepoId && void toggleSessionComplete(sessionRepoId, session.id)}
            onTogglePin={() => sessionRepoId && void toggleSessionPin(sessionRepoId, session.id)}
            todos={allTodos[session.id] ?? EMPTY_TODOS}
          />
        )
      })}
    </SessionListPanel>
  )
}

/* ---- Page ---- */

function scrollToMessage(messageId: string) {
  const layout = useLayoutStore.getState()
  if (layout.runViewMode !== "transcript") {
    layout.setRunViewMode("transcript")
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        const el = document.querySelector(`[data-message-id="${messageId}"]`)
        if (!el) return
        el.scrollIntoView({ behavior: "smooth", block: "center" })
        el.classList.add("fs-highlight")
        setTimeout(() => el.classList.remove("fs-highlight"), HIGHLIGHT_DURATION_MS)
      })
    })
    return
  }
  const el = document.querySelector(`[data-message-id="${messageId}"]`)
  if (!el) return
  el.scrollIntoView({ behavior: "smooth", block: "center" })
  el.classList.add("fs-highlight")
  setTimeout(() => el.classList.remove("fs-highlight"), HIGHLIGHT_DURATION_MS)
}

type TabState = { tabs: PreviewFileInfo[]; activeIdx: number | null }
type TabAction =
  | { type: "reset" }
  | { type: "open"; info: PreviewFileInfo }
  | { type: "close"; idx: number }
  | { type: "activate"; idx: number | null }

function tabReducer(state: TabState, action: TabAction): TabState {
  switch (action.type) {
    case "reset":
      return { tabs: [], activeIdx: null }
    case "open": {
      const existing = state.tabs.findIndex((t) => t.url === action.info.url)
      if (existing >= 0) return { ...state, activeIdx: existing }
      return { tabs: [...state.tabs, action.info], activeIdx: state.tabs.length }
    }
    case "close": {
      const next = state.tabs.filter((_, i) => i !== action.idx)
      let activeIdx = state.activeIdx
      if (activeIdx === action.idx) activeIdx = null
      else if (activeIdx !== null && activeIdx > action.idx) activeIdx = activeIdx - 1
      return { tabs: next, activeIdx }
    }
    case "activate":
      return { ...state, activeIdx: action.idx }
  }
}

function usePreviewTabs(activeSessionId: string | null) {
  const [state, dispatch] = useReducer(tabReducer, { tabs: [], activeIdx: null })

  useEffect(() => {
    void activeSessionId
    dispatch({ type: "reset" })
  }, [activeSessionId])

  const open = useCallback((info: PreviewFileInfo) => dispatch({ type: "open", info }), [])
  const close = useCallback((idx: number) => dispatch({ type: "close", idx }), [])
  const activate = useCallback((idx: number | null) => dispatch({ type: "activate", idx }), [])

  return { tabs: state.tabs, activeIdx: state.activeIdx, open, close, activate }
}

export function RunPage() {
  const [searchParams, setSearchParams] = useSearchParams()
  const [leftOpen, setLeftOpen] = useState(false)
  const [rightOpen, setRightOpen] = useState(false)

  const repos = useRepoStore((s) => s.repos)
  const activeRepoId = useRepoStore((s) => s.activeRepoId)
  const setActiveRepo = useRepoStore((s) => s.setActiveRepo)
  const projectOrder = useWorkStore((s) => s.projectOrder)

  const sidePanelOpen = useLayoutStore((s) => s.sidePanelOpen)
  const toggleSidePanel = useLayoutStore((s) => s.toggleSidePanel)
  const activeSessionId = useSessionStore((s) => s.activeSessionId)
  const sessions = useSessionStore((s) => s.sessions)
  const switchScope = useSessionStore((s) => s.switchScope)
  const loadSessions = useSessionStore((s) => s.loadSessions)
  const loadAllSessions = useSessionStore((s) => s.loadAllSessions)
  const refreshSessionData = useSessionStore((s) => s.refreshSessionData)

  const orderedRepos = useMemo(() => applyRepoOrder(repos, projectOrder), [repos, projectOrder])
  const rawRepoParam = searchParams.get("repo")
  const rawSessionParam = searchParams.get("session")

  const scopeRepoId = useMemo<string | null>(() => {
    if (rawRepoParam === "all") return null
    if (rawRepoParam) {
      const matched = repos.find((r) => r.id === rawRepoParam || r.name === rawRepoParam)
      if (matched) return matched.id
    }
    const stored = readStoredRunScope()
    if (stored === "all") return null
    if (stored && repos.some((r) => r.id === stored)) return stored
    if (activeRepoId && repos.some((r) => r.id === activeRepoId)) return activeRepoId
    return orderedRepos[0]?.id ?? null
  }, [rawRepoParam, repos, activeRepoId, orderedRepos])

  const prevScopeKeyRef = useRef<string | null>(null)

  useEffect(() => {
    const scopeKey = scopeRepoId ?? "all"
    saveStoredRunScope(scopeRepoId)

    const isInitialMount = prevScopeKeyRef.current === null
    const scopeChanged = prevScopeKeyRef.current !== scopeKey
    prevScopeKeyRef.current = scopeKey

    if (!scopeChanged && !rawSessionParam) return

    const existingSessionId = useSessionStore.getState().activeSessionId
    const preserveOpt = rawSessionParam
      ? { preserveActiveSessionId: rawSessionParam }
      : isInitialMount && existingSessionId
        ? { preserveActiveSessionId: existingSessionId }
        : undefined

    if (scopeRepoId) {
      if (useRepoStore.getState().activeRepoId !== scopeRepoId) {
        setActiveRepo(scopeRepoId)
      }
      switchScope(scopeRepoId, preserveOpt)
      void loadSessions(scopeRepoId)
      const nextSid = useSessionStore.getState().activeSessionId
      if (nextSid) {
        void refreshSessionData(scopeRepoId, nextSid)
      }
    } else {
      switchScope("all", preserveOpt)
      void loadAllSessions()
      const nextSid = useSessionStore.getState().activeSessionId
      if (nextSid) {
        const matchedSession = useSessionStore.getState().sessions.find((s) => s.id === nextSid)
        const targetRepo = matchedSession?.repoId ?? useRepoStore.getState().activeRepoId
        if (targetRepo) {
          if (targetRepo !== useRepoStore.getState().activeRepoId) {
            setActiveRepo(targetRepo)
          }
          void refreshSessionData(targetRepo, nextSid)
        }
      }
    }
  }, [scopeRepoId, rawSessionParam, setActiveRepo, switchScope, loadSessions, loadAllSessions, refreshSessionData])

  const handleSelectRepoScope = useCallback(
    (nextRepoId: string | null) => {
      saveStoredRunScope(nextRepoId)
      const next = new URLSearchParams(searchParams)
      next.set("repo", nextRepoId ?? "all")
      next.delete("session")
      setSearchParams(next, { replace: true })
    },
    [searchParams, setSearchParams],
  )

  const activeSession = sessions.find((session) => session.id === activeSessionId)
  const activeSessionRuntime = activeSession?.runtimeType
  const effectiveRepoId = activeSession?.repoId ?? scopeRepoId ?? activeRepoId
  const activeRepo = repos.find((repo) => repo.id === effectiveRepoId)
  const [runtimes, setRuntimes] = useState<RuntimeInfo[]>([])

  useEffect(() => {
    let cancelled = false
    void api
      .listRuntimes()
      .then(({ runtimes: available }) => {
        if (!cancelled) setRuntimes(available)
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [])
  const capabilities = resolveCapabilities(activeSessionRuntime, activeRepo, runtimes)
  const preview = usePreviewTabs(activeSessionId)
  const sessionPanelCollapsed = useLayoutStore((s) => s.sessionPanelCollapsed)
  const toggleSessionPanel = useLayoutStore((s) => s.toggleSessionPanel)
  const todos = useSessionStore((s) => {
    const id = s.activeSessionId
    return id ? (s.todos[id] ?? EMPTY_TODOS) : EMPTY_TODOS
  })
  const messages = useSessionStore((s) => {
    const id = s.activeSessionId
    return id ? (s.messages[id] ?? EMPTY_MESSAGES) : EMPTY_MESSAGES
  })
  const sessionLinks = useSessionStore((s) => {
    const id = s.activeSessionId
    return id ? s.sessionLinks[id] : undefined
  })

  const desktopSidePanelVisible = sidePanelOpen && !!activeSessionId

  const todoDone = todos.length > 0 ? countCompletedTodos(todos) : 0
  const linkCount = (sessionLinks?.issues?.length ?? 0) + (sessionLinks?.pullRequests?.length ?? 0)
  const subtaskParentId = activeSession?.parentID ?? activeSessionId
  const subtaskCount = subtaskParentId ? sessions.filter((s) => s.parentID === subtaskParentId).length : 0

  const toggleRightPanel = () => {
    if (window.matchMedia("(max-width: 767px)").matches) {
      setRightOpen((v) => !v)
    } else {
      toggleSidePanel()
    }
  }

  const swipeHandlers = useSwipeDrawer({
    onSwipeRight: () => setLeftOpen(true),
    onSwipeLeft: () => setRightOpen(true),
    disabled: leftOpen || rightOpen,
  })

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <RunRepoTabBar scopeRepoId={scopeRepoId} onSelectRepo={handleSelectRepoScope} />
      <div className="flex min-h-0 flex-1" {...swipeHandlers}>
        <CollapsibleSessionSidebar
          collapsed={sessionPanelCollapsed}
          onToggleCollapsed={toggleSessionPanel}
          mobileOpen={leftOpen}
          onCloseMobile={() => setLeftOpen(false)}
          expandTitle="展开运行记录"
          collapseTitle="收起运行记录"
          handleGuideAttr="run-panel-handle"
          renderPanel={({ onCloseMobile }) => (
            <SessionPanel scopeRepoId={scopeRepoId} onSelectRepoScope={handleSelectRepoScope} onClose={onCloseMobile} />
          )}
        />

        {/* Mobile right drawer — SidePanel (Todo + Prompts) */}
        <SwipeDrawer side="right" open={rightOpen} onClose={() => setRightOpen(false)}>
          <SidePanel
            todos={todos}
            messages={messages}
            sessionLinks={sessionLinks}
            sessionId={activeSessionId}
            repoId={effectiveRepoId}
            repoName={activeRepo?.name ?? null}
            capabilities={capabilities}
            onScrollToMessage={(id) => {
              setRightOpen(false)
              setTimeout(() => scrollToMessage(id), SCROLL_DELAY_MS)
            }}
            onPreviewFile={(info) => {
              setRightOpen(false)
              preview.open(info)
            }}
          />
        </SwipeDrawer>

        {/* Main content */}
        <div className="flex min-w-0 flex-1 flex-col">
          {preview.tabs.length > 0 && (
            <div className="flex shrink-0 items-center gap-1 overflow-x-auto border-b border-line bg-surface px-2 py-1.5 scrollbar-none">
              <button
                type="button"
                onClick={() => preview.activate(null)}
                className={clsx(
                  "flex shrink-0 items-center gap-1.5 rounded-lg px-2.5 py-1 text-xs font-medium transition-colors",
                  preview.activeIdx === null
                    ? "bg-brand-tint text-selected shadow-2xs"
                    : "text-fg-4 hover:bg-elevated/70 hover:text-fg-2",
                )}
              >
                对话
              </button>
              {preview.tabs.map((tab, i) => (
                <div
                  key={tab.url}
                  className={clsx(
                    "group flex shrink-0 items-center gap-1 rounded-lg px-2 py-1 text-xs transition-colors",
                    preview.activeIdx === i
                      ? "bg-brand-tint text-selected shadow-2xs"
                      : "text-fg-4 hover:bg-elevated/70 hover:text-fg-2",
                  )}
                >
                  <button
                    type="button"
                    onClick={() => preview.activate(i)}
                    className="min-w-0 max-w-[140px] truncate font-mono"
                    title={tab.name}
                  >
                    {tab.name}
                  </button>
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation()
                      preview.close(i)
                    }}
                    aria-label={`关闭 ${tab.name}`}
                    className="shrink-0 rounded p-0.5 text-fg-4 opacity-60 transition-opacity hover:bg-elevated hover:text-fg group-hover:opacity-100"
                  >
                    <X className="h-3 w-3" />
                  </button>
                </div>
              ))}
            </div>
          )}
          <div className={clsx("min-h-0 flex-1 flex flex-col", preview.activeIdx !== null && "hidden")}>
            <RunView
              onToggleSidebar={() => setLeftOpen((v) => !v)}
              onToggleRightPanel={toggleRightPanel}
              onPreviewFile={preview.open}
              rightPanelOpen={desktopSidePanelVisible}
              rightPanelSummary={{
                todoDone,
                todoTotal: todos.length,
                linkCount,
                subtaskCount,
              }}
              sessionLinks={sessionLinks}
              capabilities={capabilities}
              runtimes={runtimes}
              allowRepoSelect={scopeRepoId === null}
            />
          </div>
          {preview.activeIdx !== null && preview.tabs[preview.activeIdx] && (
            <div className="min-h-0 flex-1 bg-base">
              <FilePreviewContent
                file={preview.tabs[preview.activeIdx]}
                fileContext={{
                  repoId: effectiveRepoId,
                  sessionId: activeSessionId,
                  projectRoot: activeRepo?.localPath ?? null,
                }}
                renderMarkdown={(md, currentFile) => (
                  <MarkdownContent
                    fileContext={{
                      repoId: effectiveRepoId,
                      sessionId: activeSessionId,
                      projectRoot: activeRepo?.localPath ?? null,
                      baseDir: currentFile.path ? getDirname(currentFile.path) : undefined,
                      onPreviewFile: preview.open,
                    }}
                  >
                    {md}
                  </MarkdownContent>
                )}
              />
            </div>
          )}
        </div>

        {/* Desktop right sidebar — SidePanel (Todo + Prompts) */}
        {desktopSidePanelVisible && (
          <div className="hidden shrink-0 md:flex">
            <SidePanel
              todos={todos}
              messages={messages}
              sessionLinks={sessionLinks}
              sessionId={activeSessionId}
              repoId={effectiveRepoId}
              repoName={activeRepo?.name ?? null}
              capabilities={capabilities}
              onScrollToMessage={scrollToMessage}
              onPreviewFile={preview.open}
            />
          </div>
        )}
      </div>
    </div>
  )
}
