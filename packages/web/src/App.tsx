import { useEffect } from "react"
import { BrowserRouter, Navigate, Route, Routes, useLocation, useParams } from "react-router-dom"
import { AppCrashFallback, ErrorBoundary, guarded } from "./components/ErrorBoundary"
import { Layout } from "./components/Layout"
import { ToastContainer } from "./components/ToastContainer"
import { freezeMonitor } from "./lib/freeze-monitor"
import { orchestrator } from "./lib/session-orchestrator"
import { AgentDetailPage } from "./pages/AgentDetailPage"
import { AgentsPage } from "./pages/AgentsPage"
import { AnalyticsPage } from "./pages/AnalyticsPage"
import { BoardPage } from "./pages/BoardPage"
import { CommanderPage } from "./pages/CommanderPage"
import { DelegationsPage } from "./pages/DelegationsPage"
import { DevPage } from "./pages/DevPage"
import { InboxPage } from "./pages/InboxPage"
import { PreviewPage } from "./pages/PreviewPage"
import { ReposPage } from "./pages/ReposPage"
import { RunPage } from "./pages/RunPage"
import { SchedulesPage } from "./pages/SchedulesPage"
import { SettingsPage } from "./pages/SettingsPage"
import { useCustomAgentStore } from "./stores/custom-agent-store"
import { useIssueStore } from "./stores/issue-store"
import { setNotificationHandler } from "./stores/notifications"
import { usePeerStore } from "./stores/peer-store"
import { usePrStore } from "./stores/pr-store"
import { useRepoStore } from "./stores/repo-store"
import { useSessionStore } from "./stores/session-store"
import { useThemeStore } from "./stores/theme-store"
import { useToastStore } from "./stores/toast-store"

function extractRepoSlugFromUrl(pathname: string): string | null {
  const match = pathname.match(/^\/([^/]+)\/(run|issues|pulls|dev)/)
  if (!match || match[1] === "dev") return null
  return decodeURIComponent(match[1])
}

function LegacyAgentRedirect() {
  const { agentId } = useParams<{ agentId?: string }>()
  if (agentId) return <Navigate to={`/agents/${encodeURIComponent(agentId)}`} replace />
  return <Navigate to="/agents" replace />
}

function DefaultRedirect() {
  const repos = useRepoStore((s) => s.repos)
  if (repos.length > 0) return <Navigate to="/inbox" replace />
  return <Navigate to="/repos" replace />
}

function LegacyDevRedirect({ segment }: { segment: "issues" | "pulls" }) {
  const { repoId } = useParams<{ repoId: string }>()
  const { search } = useLocation()
  const repos = useRepoStore((s) => s.repos)
  const params = new URLSearchParams(search)
  if (repoId) {
    const decoded = decodeURIComponent(repoId)
    const matched = repos.find((r) => r.id === decoded || r.name === decoded)
    if (matched && !params.get("repo")) {
      params.set("repo", matched.id)
    }
  }
  const qs = params.toString()
  return <Navigate to={`/dev/${segment}${qs ? `?${qs}` : ""}`} replace />
}

function LegacyRunRedirect() {
  const { repoId } = useParams<{ repoId: string }>()
  const { search } = useLocation()
  const repos = useRepoStore((s) => s.repos)
  const params = new URLSearchParams(search)
  if (repoId) {
    const decoded = decodeURIComponent(repoId)
    const matched = repos.find((r) => r.id === decoded || r.name === decoded)
    if (matched && !params.get("repo")) {
      params.set("repo", matched.id)
    }
  }
  const qs = params.toString()
  return <Navigate to={`/run${qs ? `?${qs}` : ""}`} replace />
}

function AppInner() {
  const location = useLocation()
  const activeRepoId = useRepoStore((s) => s.activeRepoId)
  const repos = useRepoStore((s) => s.repos)
  const repoLoading = useRepoStore((s) => s.loading)
  const repoInitialized = useRepoStore((s) => s.initialized)
  const repoLoadError = useRepoStore((s) => s.loadError)
  const setActiveRepo = useRepoStore((s) => s.setActiveRepo)

  useEffect(() => {
    freezeMonitor.start()
    setNotificationHandler(useToastStore.getState().addToast, useToastStore.getState().removeToast)
    void useRepoStore.getState().loadRepos()
    void useCustomAgentStore.getState().loadAgents()
    const cleanupPeers = usePeerStore.getState().init()
    const cleanupTheme = useThemeStore.getState().init()
    return () => {
      freezeMonitor.stop()
      cleanupPeers()
      cleanupTheme()
    }
  }, [])

  useEffect(() => {
    if (repos.length === 0) return
    const urlSlug = extractRepoSlugFromUrl(location.pathname)
    if (!urlSlug) return
    const matched = repos.find((r) => r.name === urlSlug)
    if (matched && matched.id !== useRepoStore.getState().activeRepoId) {
      setActiveRepo(matched.id)
    }
  }, [location.pathname, repos, setActiveRepo])

  useEffect(() => {
    if (activeRepoId) {
      useIssueStore.getState().clearIssues()
      usePrStore.getState().clearPulls()
      // Only bootstrap single-repo session list when RunPage hasn't claimed cross-repo scope.
      if (useSessionStore.getState().sessionScope === null) {
        void useSessionStore.getState().loadSessions(activeRepoId)
      }
      void useIssueStore.getState().loadIssues(activeRepoId)
      void usePrStore.getState().loadPulls(activeRepoId)
      orchestrator.start(activeRepoId)
    } else {
      useSessionStore.getState().clearSessions()
      useIssueStore.getState().clearIssues()
      usePrStore.getState().clearPulls()
    }
    return () => orchestrator.stop()
  }, [activeRepoId])

  // Only show the full-screen boot spinner before the initial repo fetch completes.
  // Background refreshes (e.g. peer status changes, pull, scope switch) must never unmount <Layout> / <Routes>.
  if (!repoInitialized && repoLoading) {
    return (
      <div className="flex h-screen items-center justify-center bg-base">
        <span className="h-6 w-6 animate-spin rounded-full border-2 border-fg-5 border-t-transparent" />
      </div>
    )
  }

  if (
    repoInitialized &&
    repos.length === 0 &&
    !repoLoadError &&
    location.pathname !== "/repos" &&
    location.pathname !== "/commander" &&
    !location.pathname.startsWith("/commander/")
  ) {
    return (
      <>
        <Navigate to="/repos" replace />
        <ToastContainer />
      </>
    )
  }

  return (
    <>
      <Routes>
        <Route element={<Layout />}>
          <Route path="/inbox" element={guarded(InboxPage)} />
          <Route path="/commander" element={guarded(CommanderPage)}>
            <Route index element={null} />
            <Route path="fleet" element={null} />
            <Route path="nodes" element={null} />
            <Route path="settings" element={null} />
          </Route>
          <Route path="/board" element={guarded(BoardPage)} />
          <Route path="/agents" element={guarded(AgentsPage)} />
          <Route path="/agents/:agentId" element={guarded(AgentDetailPage)} />
          <Route path="/run" element={guarded(RunPage)} />
          <Route path="/dev" element={<Navigate to="/dev/issues" replace />} />
          <Route path="/dev/issues" element={guarded(DevPage)} />
          <Route path="/dev/pulls" element={guarded(DevPage)} />
          <Route path="/dev/board" element={guarded(DevPage)} />
          <Route path="/schedules" element={guarded(SchedulesPage)} />
          <Route path="/delegations" element={guarded(DelegationsPage)} />
          <Route path="/repos" element={guarded(ReposPage)} />
          <Route path="/settings" element={guarded(SettingsPage)} />
          <Route path="/analytics" element={guarded(AnalyticsPage)} />
          <Route path="/:repoId/run" element={<LegacyRunRedirect />} />
          <Route path="/:repoId/agents" element={<LegacyAgentRedirect />} />
          <Route path="/:repoId/agents/:agentId" element={<LegacyAgentRedirect />} />
          <Route path="/:repoId/dev" element={<LegacyDevRedirect segment="issues" />} />
          <Route path="/:repoId/dev/issues" element={<LegacyDevRedirect segment="issues" />} />
          <Route path="/:repoId/dev/pulls" element={<LegacyDevRedirect segment="pulls" />} />
          <Route path="/:repoId/issues" element={<LegacyDevRedirect segment="issues" />} />
          <Route path="/:repoId/pulls" element={<LegacyDevRedirect segment="pulls" />} />
          <Route path="/:repoId" element={<Navigate to="run" replace />} />
          <Route path="*" element={<DefaultRedirect />} />
        </Route>
      </Routes>
      <ToastContainer />
    </>
  )
}

function AppEntry() {
  const location = useLocation()
  if (location.pathname === "/preview") {
    return (
      <>
        {guarded(PreviewPage)}
        <ToastContainer />
      </>
    )
  }
  return <AppInner />
}

export default function App() {
  return (
    <BrowserRouter>
      <ErrorBoundary fallback={(error, reset) => <AppCrashFallback error={error} reset={reset} />}>
        <AppEntry />
      </ErrorBoundary>
    </BrowserRouter>
  )
}
