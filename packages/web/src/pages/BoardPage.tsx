import clsx from "clsx"
import { Kanban, Plus, RefreshCw } from "lucide-react"
import { useCallback, useMemo, useState } from "react"
import { AssignTaskModal } from "../components/AssignTaskModal"
import { KanbanBoard } from "../components/KanbanBoard"
import { Button, SearchInput } from "../components/ui"
import type { BoardCounts } from "../lib/api-client"
import * as api from "../lib/api-client"
import { agentAvatar } from "../lib/constants"
import { isCollaboratorAgent, useCustomAgentStore } from "../stores/custom-agent-store"
import { useRepoStore } from "../stores/repo-store"
import { useToastStore } from "../stores/toast-store"

function shortRepo(name: string): string {
  const idx = name.lastIndexOf("/")
  return idx >= 0 ? name.slice(idx + 1) : name
}

export function BoardPage() {
  const repos = useRepoStore((s) => s.repos)
  const allAgents = useCustomAgentStore((s) => s.agents)
  const collaborators = useMemo(() => allAgents.filter(isCollaboratorAgent), [allAgents])
  const addToast = useToastStore((s) => s.addToast)

  const [repoFilter, setRepoFilter] = useState<string | null>(null)
  const [agentFilter, setAgentFilter] = useState<string | null>(null)
  const [query, setQuery] = useState("")
  const [counts, setCounts] = useState<BoardCounts | null>(null)
  const [refreshKey, setRefreshKey] = useState(0)
  const [syncing, setSyncing] = useState(false)
  const [assignOpen, setAssignOpen] = useState(false)

  const handleSync = useCallback(async () => {
    if (syncing || repos.length === 0) return
    setSyncing(true)
    try {
      const res = await api.syncDev(repoFilter)
      setRefreshKey((k) => k + 1)
      if (res.failed.length === 0) {
        addToast(repoFilter ? "仓库同步完成" : `已同步 ${res.synced}/${res.total} 个仓库`, "success")
      } else if (res.synced > 0) {
        addToast(`已同步 ${res.synced}/${res.total} 个仓库，部分失败`, "warning")
      } else {
        addToast(res.failed[0]?.error || "同步失败", "error")
      }
    } catch (err) {
      addToast(err instanceof Error ? err.message : "同步失败", "error")
    } finally {
      setSyncing(false)
    }
  }, [syncing, repos.length, repoFilter, addToast])

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-base">
      {/* Top Toolbar */}
      <header className="fs-glass-base flex shrink-0 flex-wrap items-center gap-2 border-b border-line px-3 py-2 md:px-4">
        <div className="flex items-center gap-2">
          <Kanban className="h-4 w-4 text-link" />
          <h1 className="text-sm font-semibold text-fg">任务看板</h1>
          {counts && counts.running > 0 && (
            <span className="inline-flex items-center gap-1 rounded-full bg-status-running-bg px-2 py-0.5 font-mono text-[10px] font-semibold text-status-running-fg">
              <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-status-running-solid" aria-hidden="true" />
              {counts.running} 运行中
            </span>
          )}
          {counts && counts.needsAction > 0 && (
            <span className="rounded-full bg-status-warning-bg px-2 py-0.5 font-mono text-[10px] font-semibold text-status-warning-fg">
              {counts.needsAction} 待确认
            </span>
          )}
        </div>

        {/* Repo scope dropdown */}
        <select
          aria-label="按仓库筛选"
          value={repoFilter ?? ""}
          onChange={(e) => setRepoFilter(e.target.value || null)}
          className="h-8 max-w-[168px] truncate rounded-lg border border-strong bg-base px-2.5 text-xs text-fg-2 outline-none focus:border-focus"
        >
          <option value="">全部仓库 ({repos.length})</option>
          {repos.map((r) => (
            <option key={r.id} value={r.id}>
              {shortRepo(r.name)}
              {r.isLocal === false && r.peerName ? ` (${r.peerName})` : ""}
            </option>
          ))}
        </select>

        {/* Collaborator avatar strip */}
        {collaborators.length > 0 && (
          <div className="flex max-w-full items-center gap-1 overflow-x-auto">
            <button
              type="button"
              onClick={() => setAgentFilter(null)}
              className={clsx(
                "h-7 shrink-0 rounded-md px-2 text-[11px] font-medium transition-colors",
                agentFilter === null ? "bg-elevated text-fg" : "text-fg-4 hover:bg-elevated/60 hover:text-fg-2",
              )}
            >
              全部协作者
            </button>
            {collaborators.map((ag) => {
              const av = agentAvatar(ag.name)
              const active = agentFilter === ag.id
              return (
                <button
                  key={ag.id}
                  type="button"
                  onClick={() => setAgentFilter(active ? null : ag.id)}
                  title={`只看 ${ag.name}`}
                  className={clsx(
                    "inline-flex h-7 shrink-0 items-center gap-1 rounded-md border px-2 text-[11px] font-medium transition-colors",
                    active
                      ? "border-selected bg-brand-tint text-selected"
                      : "border-transparent bg-surface text-fg-3 hover:border-line hover:text-fg",
                  )}
                >
                  <span
                    className={clsx(
                      "flex h-4 w-4 items-center justify-center rounded font-mono text-[9px] font-semibold",
                      av.bg,
                      av.text,
                    )}
                  >
                    {av.initial}
                  </span>
                  <span className="max-w-[72px] truncate">{ag.name}</span>
                </button>
              )
            })}
          </div>
        )}

        <div className="w-full sm:ml-auto sm:w-52">
          <SearchInput value={query} onChange={setQuery} placeholder="搜索 #编号、标题、标签…" />
        </div>

        <div className="flex items-center gap-1.5">
          {repos.length > 0 && collaborators.length > 0 && (
            <Button variant="primary" size="sm" onClick={() => setAssignOpen(true)}>
              <Plus className="h-3.5 w-3.5" />
              <span>派活</span>
            </Button>
          )}
          <Button
            variant="secondary"
            size="sm"
            disabled={syncing || repos.length === 0}
            onClick={() => void handleSync()}
            title="同步仓库 Issues & PRs 并刷新看板"
          >
            <RefreshCw className={clsx("h-3.5 w-3.5", syncing && "animate-spin")} />
            <span className="hidden sm:inline">{syncing ? "同步中…" : "同步"}</span>
          </Button>
        </div>
      </header>

      <KanbanBoard
        repoId={repoFilter}
        agentId={agentFilter}
        query={query}
        refreshKey={refreshKey}
        onCountsChange={setCounts}
      />

      <AssignTaskModal
        open={assignOpen}
        onClose={() => setAssignOpen(false)}
        defaultRepoId={repoFilter}
        defaultAgentId={agentFilter}
        onDispatched={() => setRefreshKey((k) => k + 1)}
      />
    </div>
  )
}
