import clsx from "clsx"
import {
  AlertTriangle,
  ArrowDownToLine,
  Check,
  ChevronDown,
  ChevronUp,
  Circle,
  CircleDot,
  Copy,
  Ellipsis,
  FileText,
  GitBranch,
  HardDrive,
  Play,
  Plus,
  Square,
  Trash2,
  X,
} from "lucide-react"
import { useEffect, useMemo, useRef, useState } from "react"
import { useNavigate } from "react-router-dom"
import { AddRepoModal } from "../components/AddRepoModal"
import { AgentsMdModal } from "../components/AgentsMdModal"
import { useAsyncData } from "../hooks/use-async-data"
import { usePullRepo } from "../hooks/use-pull-repo"
import * as api from "../lib/api-client"
import { extractHostFromGitUrl } from "../lib/git-url"
import { useRepoStore } from "../stores/repo-store"

const BYTES_PER_KB = 1024
const BYTES_PER_MB = BYTES_PER_KB * 1024
const BYTES_PER_GB = BYTES_PER_MB * 1024

function formatBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return "0 B"
  if (bytes < BYTES_PER_KB) return `${bytes} B`
  if (bytes < BYTES_PER_MB) return `${(bytes / BYTES_PER_KB).toFixed(1)} KB`
  if (bytes < BYTES_PER_GB) return `${(bytes / BYTES_PER_MB).toFixed(1)} MB`
  return `${(bytes / BYTES_PER_GB).toFixed(2)} GB`
}

const WS_BRANCH_PREFIX = "ws/"

function WorkspacesSection({ repoId }: { repoId: string }) {
  const [expanded, setExpanded] = useState(false)
  const [removingId, setRemovingId] = useState<string | null>(null)
  const [cleaning, setCleaning] = useState(false)
  const [mutationError, setMutationError] = useState<string | null>(null)

  const {
    data: workspaces,
    loading,
    error: loadError,
    reload,
  } = useAsyncData(() => api.listWorkspaces(repoId), [repoId, expanded], {
    skip: !expanded,
    showErrorToast: false,
    errorMessage: "加载失败",
  })

  const error = mutationError ?? loadError

  const handleRemove = async (id: string) => {
    setRemovingId(id)
    setMutationError(null)
    try {
      await api.removeWorkspace(repoId, id)
      reload()
    } catch (err) {
      setMutationError(err instanceof api.ApiError ? err.message : "删除失败")
    }
    setRemovingId(null)
  }

  const handleCleanup = async () => {
    setCleaning(true)
    setMutationError(null)
    try {
      await api.cleanupWorkspaces(repoId)
      reload()
    } catch (err) {
      setMutationError(err instanceof api.ApiError ? err.message : "清理失败")
    }
    setCleaning(false)
  }

  const count = workspaces?.length ?? 0
  const totalDisk = workspaces?.reduce((sum, ws) => sum + (ws.diskUsage || 0), 0) ?? 0

  return (
    <div className="mt-3 border-t border-line pt-3">
      <div className="flex items-center justify-between gap-2">
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          className="flex min-w-0 flex-1 items-center gap-1.5 text-left text-xs font-medium text-fg-3 transition-colors hover:text-fg-2"
        >
          {expanded ? <ChevronUp className="h-3 w-3 shrink-0" /> : <ChevronDown className="h-3 w-3 shrink-0" />}
          <GitBranch className="h-3 w-3 shrink-0 text-fg-5" />
          <span>工作空间</span>
          {workspaces !== null && (
            <span className="text-fg-5">
              ({count}) · {formatBytes(totalDisk)}
            </span>
          )}
        </button>
        {expanded && count > 0 && (
          <button
            type="button"
            onClick={() => void handleCleanup()}
            disabled={cleaning}
            className="flex h-6 shrink-0 items-center gap-1 rounded border border-line px-2 text-xs text-fg-4 transition-colors hover:bg-elevated hover:text-fg-2 disabled:opacity-50"
          >
            {cleaning ? (
              <span className="inline-block h-2.5 w-2.5 animate-spin rounded-full border-2 border-current border-t-transparent" />
            ) : null}
            清理已合并
          </button>
        )}
      </div>

      {expanded && (
        <div className="mt-2">
          {error && (
            <div className="mb-2 flex items-center justify-between gap-2 rounded border border-red-500/30 bg-red-500/5 px-2 py-1 text-xs text-red-600">
              <span className="truncate">{error}</span>
              <button
                type="button"
                onClick={() => setMutationError(null)}
                className="shrink-0 rounded p-0.5 transition-colors hover:bg-red-500/10"
              >
                <X className="h-3 w-3" />
              </button>
            </div>
          )}

          {loading && workspaces === null ? (
            <div className="flex justify-center py-3">
              <span className="inline-block h-3.5 w-3.5 animate-spin rounded-full border-2 border-fg-5 border-t-transparent" />
            </div>
          ) : count === 0 ? (
            <p className="py-2 text-center text-xs text-fg-5">暂无工作空间</p>
          ) : (
            <ul className="space-y-1">
              {workspaces?.map((ws) => {
                const isTempBranch = ws.branch.startsWith(WS_BRANCH_PREFIX)
                const branchTail = isTempBranch ? ws.branch.slice(WS_BRANCH_PREFIX.length) : ws.branch
                const statusColor =
                  ws.status === "active"
                    ? "bg-emerald-500/10 text-emerald-600"
                    : ws.status === "idle"
                      ? "bg-amber-500/10 text-amber-600"
                      : "bg-fg-6/30 text-fg-4"
                const statusLabel =
                  ws.status === "active"
                    ? "活跃"
                    : ws.status === "idle"
                      ? "空闲"
                      : ws.status === "merged"
                        ? "已合并"
                        : ws.status === "stale"
                          ? "陈旧"
                          : ws.status
                const canDelete = ws.status !== "active"
                return (
                  <li
                    key={ws.id}
                    className="flex items-center gap-2 rounded-md border border-line bg-elevated/40 px-2 py-1.5 text-xs"
                  >
                    <div className="flex min-w-0 flex-1 items-center gap-1.5">
                      {ws.running && ws.port && (
                        <span
                          className="h-1.5 w-1.5 shrink-0 rounded-full bg-emerald-500"
                          title={`运行中 :${ws.port}`}
                        />
                      )}
                      <span className="min-w-0 truncate font-mono">
                        {isTempBranch && <span className="text-fg-5">{WS_BRANCH_PREFIX}</span>}
                        <span className="text-fg-2">{branchTail}</span>
                      </span>
                    </div>
                    <span className={clsx("shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-medium", statusColor)}>
                      {statusLabel}
                    </span>
                    <span className="flex shrink-0 items-center gap-0.5 text-fg-5">
                      <HardDrive className="h-2.5 w-2.5" />
                      {formatBytes(ws.diskUsage)}
                    </span>
                    <button
                      type="button"
                      onClick={() => void handleRemove(ws.id)}
                      disabled={!canDelete || removingId === ws.id}
                      title={canDelete ? "删除工作空间" : "活跃工作空间无法删除"}
                      className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-fg-5 transition-colors hover:bg-red-500/10 hover:text-red-500 disabled:cursor-not-allowed disabled:opacity-30 disabled:hover:bg-transparent disabled:hover:text-fg-5"
                    >
                      {removingId === ws.id ? (
                        <span className="inline-block h-2.5 w-2.5 animate-spin rounded-full border-2 border-current border-t-transparent" />
                      ) : (
                        <Trash2 className="h-3 w-3" />
                      )}
                    </button>
                  </li>
                )
              })}
            </ul>
          )}
        </div>
      )}
    </div>
  )
}

export function RepoListContent() {
  const navigate = useNavigate()
  const repos = useRepoStore((s) => s.repos)
  const activeRepoId = useRepoStore((s) => s.activeRepoId)
  const setActiveRepo = useRepoStore((s) => s.setActiveRepo)
  const removeRepo = useRepoStore((s) => s.removeRepo)
  const loadRepos = useRepoStore((s) => s.loadRepos)
  const [showAdd, setShowAdd] = useState(false)
  const [confirmingId, setConfirmingId] = useState<string | null>(null)
  const [togglingId, setTogglingId] = useState<string | null>(null)
  const { pull, pullingId } = usePullRepo()
  const [agentsMdRepo, setAgentsMdRepo] = useState<{ id: string; name: string; runtimeType?: string | null } | null>(
    null,
  )
  const [menuOpenId, setMenuOpenId] = useState<string | null>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const [knownHosts, setKnownHosts] = useState<Set<string> | null>(null)
  const [runtimes, setRuntimes] = useState<api.RuntimeInfo[]>([])
  const [runtimeError, setRuntimeError] = useState<string | null>(null)
  const [switchingRuntimeId, setSwitchingRuntimeId] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    void api
      .listRuntimes()
      .then(({ runtimes: available }) => {
        if (!cancelled) setRuntimes(available)
      })
      .catch((error: unknown) => {
        if (!cancelled) setRuntimeError(error instanceof Error ? error.message : "运行时列表加载失败")
      })
    return () => {
      cancelled = true
    }
  }, [])

  useEffect(() => {
    api
      .listGitHosts()
      .then((hosts) => setKnownHosts(new Set(hosts.map((h) => h.host.toLowerCase()))))
      .catch(() => {})
  }, [])

  const repoHostWarnings = useMemo(() => {
    if (!knownHosts) return new Set<string>()
    const missing = new Set<string>()
    for (const repo of repos) {
      const host = extractHostFromGitUrl(repo.gitUrl)
      if (host && !knownHosts.has(host.toLowerCase())) missing.add(repo.id)
    }
    return missing
  }, [repos, knownHosts])

  useEffect(() => {
    if (!menuOpenId) return
    const handler = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setMenuOpenId(null)
      }
    }
    document.addEventListener("mousedown", handler)
    return () => document.removeEventListener("mousedown", handler)
  }, [menuOpenId])

  const handleToggle = async (repoId: string, running: boolean) => {
    setTogglingId(repoId)
    try {
      if (running) {
        await api.stopRepo(repoId)
      } else {
        await api.startRepo(repoId)
      }
      await loadRepos()
    } catch {}
    setTogglingId(null)
  }

  return (
    <>
      <div className="mb-6 flex items-center justify-between gap-3">
        <div className="min-w-0">
          <h1 className="text-lg font-semibold text-fg">仓库管理</h1>
          <p className="mt-0.5 text-sm text-fg-4">管理代码仓库，每个仓库对应一个独立的 Agent 运行环境</p>
        </div>
        <button
          type="button"
          onClick={() => setShowAdd(true)}
          className="flex shrink-0 items-center gap-1.5 rounded-lg bg-blue-600 px-3 py-2 text-sm font-medium text-white transition-colors hover:bg-blue-500 md:px-4"
        >
          <Plus className="h-4 w-4" />
          <span className="hidden md:inline">添加仓库</span>
        </button>
      </div>

      {repos.length === 0 ? (
        <div className="flex flex-col items-center gap-3 rounded-xl border border-dashed border-line-hard py-16 text-center">
          <div className="rounded-full bg-elevated p-3">
            <Plus className="h-6 w-6 text-fg-4" />
          </div>
          <p className="text-sm font-medium text-fg-3">暂无代码仓库</p>
          <p className="text-xs text-fg-5">添加一个本地仓库开始使用</p>
          <button
            type="button"
            onClick={() => setShowAdd(true)}
            className="mt-2 rounded-lg border border-line px-4 py-2 text-sm text-fg-3 transition-colors hover:bg-elevated hover:text-fg"
          >
            添加仓库
          </button>
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
          {repos.map((repo, repoIdx) => {
            const isActive = repo.id === activeRepoId
            return (
              <div
                key={repo.id}
                className={clsx(
                  "rounded-xl border p-4 transition-colors",
                  isActive ? "border-blue-500/40 bg-blue-500/5" : "border-line",
                )}
              >
                <div className="flex items-center justify-between gap-2">
                  <button
                    type="button"
                    onClick={() => setActiveRepo(repo.id)}
                    className="flex min-w-0 items-center gap-2 text-left"
                  >
                    {isActive ? (
                      <CircleDot className="h-4 w-4 shrink-0 text-blue-500" />
                    ) : (
                      <Circle className="h-4 w-4 shrink-0 text-fg-5" />
                    )}
                    <span className={clsx("truncate font-medium", isActive ? "text-fg" : "text-fg-2")}>
                      {repo.name}
                    </span>
                  </button>
                  <span
                    className={clsx(
                      "inline-flex shrink-0 items-center gap-1.5 rounded-full px-2 py-0.5 text-xs font-medium",
                      repo.running ? "bg-emerald-500/10 text-emerald-600" : "bg-fg-6/30 text-fg-4",
                    )}
                  >
                    <span className={clsx("h-1.5 w-1.5 rounded-full", repo.running ? "bg-emerald-500" : "bg-fg-5")} />
                    {repo.running ? "运行中" : "已停止"}
                  </span>
                </div>

                <dl className="mt-3 space-y-1 font-mono text-xs text-fg-4">
                  <div className="flex gap-2">
                    <dt className="shrink-0 text-fg-5">Git</dt>
                    <dd className="min-w-0 truncate">{repo.gitUrl}</dd>
                  </div>
                  <div className="flex gap-2">
                    <dt className="shrink-0 text-fg-5">路径</dt>
                    <dd className="flex min-w-0 items-center gap-1.5">
                      <span className="truncate">{repo.localPath}</span>
                      <button
                        type="button"
                        onClick={() => void navigator.clipboard.writeText(repo.localPath)}
                        title="复制路径"
                        className="shrink-0 rounded p-0.5 text-fg-5 transition-colors hover:text-fg-3"
                      >
                        <Copy className="h-3 w-3" />
                      </button>
                    </dd>
                  </div>
                  {repo.running && repo.port && (
                    <div className="flex items-center gap-2">
                      <dt className="shrink-0 text-fg-5">直连</dt>
                      <dd className="flex min-w-0 items-center gap-1.5">
                        <a
                          href={`http://127.0.0.1:${repo.port}`}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="truncate text-blue-500 hover:underline"
                        >
                          127.0.0.1:{repo.port}
                        </a>
                        <button
                          type="button"
                          onClick={() => void navigator.clipboard.writeText(`http://127.0.0.1:${repo.port}`)}
                          title="复制链接"
                          className="shrink-0 rounded p-0.5 text-fg-5 transition-colors hover:text-fg-3"
                        >
                          <Copy className="h-3 w-3" />
                        </button>
                      </dd>
                    </div>
                  )}
                </dl>

                {repoHostWarnings.has(repo.id) && (
                  <button
                    type="button"
                    onClick={() => navigate("/settings")}
                    className="mt-2 flex w-full items-center gap-1.5 rounded-md bg-amber-500/10 px-2.5 py-1.5 text-left text-xs text-amber-600 transition-colors hover:bg-amber-500/15"
                  >
                    <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                    <span>缺少 Git 源站凭证，Issue/PR 同步不可用</span>
                  </button>
                )}

                <div className="mt-3 flex items-center gap-2">
                  <span className="min-w-0 truncate font-mono text-[11px] text-fg-5">
                    {runtimes.find((runtime) => runtime.id === repo.runtimeType)?.name ??
                      repo.runtimeType ??
                      "OpenCode"}
                  </span>
                  <button
                    type="button"
                    onClick={() => void pull(repo.id)}
                    disabled={pullingId === repo.id}
                    className="flex h-8 shrink-0 items-center justify-center gap-1.5 rounded-md border border-blue-500/30 px-2.5 text-xs font-medium text-blue-600 transition-colors hover:bg-blue-500/10 disabled:opacity-50"
                  >
                    {pullingId === repo.id ? (
                      <span className="inline-block h-3.5 w-3.5 animate-spin rounded-full border-2 border-current border-t-transparent" />
                    ) : (
                      <>
                        <ArrowDownToLine className="h-3 w-3" />
                        拉取
                      </>
                    )}
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleToggle(repo.id, repo.running)}
                    disabled={togglingId === repo.id}
                    className={clsx(
                      "flex h-8 flex-1 items-center justify-center gap-1.5 rounded-md border text-xs font-medium transition-colors disabled:opacity-50",
                      repo.running
                        ? "border-amber-500/30 text-amber-600 hover:bg-amber-500/10"
                        : "border-emerald-500/30 text-emerald-600 hover:bg-emerald-500/10",
                    )}
                  >
                    {togglingId === repo.id ? (
                      <span className="inline-block h-3.5 w-3.5 animate-spin rounded-full border-2 border-current border-t-transparent" />
                    ) : repo.running ? (
                      <>
                        <Square className="h-3 w-3 fill-current" />
                        停止
                      </>
                    ) : (
                      <>
                        <Play className="h-3 w-3 fill-current" />
                        启动
                      </>
                    )}
                  </button>
                  <div className="relative" ref={menuOpenId === repo.id ? menuRef : undefined}>
                    <button
                      type="button"
                      data-guide={repoIdx === 0 ? "repo-overflow-btn" : undefined}
                      onClick={() => setMenuOpenId(menuOpenId === repo.id ? null : repo.id)}
                      className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md border border-line text-fg-4 transition-colors hover:bg-elevated hover:text-fg-2"
                    >
                      <Ellipsis className="h-4 w-4" />
                    </button>
                    {menuOpenId === repo.id && (
                      <div
                        data-guide={repoIdx === 0 ? "repo-overflow-dropdown" : undefined}
                        className="absolute right-0 top-full z-20 mt-1 min-w-[160px] overflow-hidden rounded-lg border border-line bg-elevated shadow-lg"
                      >
                        <div className="border-b border-line px-3 py-2">
                          <p className="mb-1.5 text-[10px] font-medium text-fg-5">运行时</p>
                          {runtimes.map((runtime) => (
                            <button
                              key={runtime.id}
                              type="button"
                              disabled={switchingRuntimeId === repo.id || runtime.id === repo.runtimeType}
                              className={clsx(
                                "flex w-full items-center justify-between gap-2 rounded px-2 py-1.5 text-left text-xs transition-colors hover:bg-base/60 disabled:opacity-50",
                                runtime.id === repo.runtimeType ? "text-fg-2" : "text-fg-4",
                              )}
                              onClick={async () => {
                                setRuntimeError(null)
                                setSwitchingRuntimeId(repo.id)
                                try {
                                  await api.switchRuntime(repo.id, runtime.id)
                                  await loadRepos()
                                  setMenuOpenId(null)
                                } catch (error) {
                                  setRuntimeError(error instanceof api.ApiError ? error.message : "运行时切换失败")
                                } finally {
                                  setSwitchingRuntimeId(null)
                                }
                              }}
                            >
                              <span className="truncate">{runtime.name}</span>
                              {runtime.id === repo.runtimeType && <Check className="h-3 w-3 shrink-0" />}
                              {switchingRuntimeId === repo.id && runtime.id !== repo.runtimeType && (
                                <span className="h-3 w-3 shrink-0 animate-spin rounded-full border-2 border-current border-t-transparent" />
                              )}
                            </button>
                          ))}
                          {runtimeError && <p className="mt-1 text-[10px] text-red-500">{runtimeError}</p>}
                        </div>
                        <button
                          type="button"
                          className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs text-fg-3 transition-colors hover:bg-base/60"
                          onClick={async () => {
                            setMenuOpenId(null)
                            await api.toggleWorktree(repo.id, !repo.worktreeEnabled)
                            loadRepos()
                          }}
                        >
                          <GitBranch className="h-3 w-3" />
                          <span>Worktree</span>
                          <span
                            className={clsx(
                              "ml-auto text-[10px]",
                              repo.worktreeEnabled ? "text-violet-500" : "text-fg-5",
                            )}
                          >
                            {repo.worktreeEnabled ? "已开启" : "已关闭"}
                          </span>
                        </button>
                        <button
                          type="button"
                          className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs text-fg-3 transition-colors hover:bg-base/60"
                          onClick={() => {
                            setMenuOpenId(null)
                            setAgentsMdRepo({ id: repo.id, name: repo.name, runtimeType: repo.runtimeType })
                          }}
                        >
                          <FileText className="h-3 w-3" />
                          配置
                        </button>
                        <div className="my-0.5 border-t border-line" />
                        <button
                          type="button"
                          className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs text-red-500 transition-colors hover:bg-red-500/10"
                          onClick={() => {
                            setMenuOpenId(null)
                            setConfirmingId(repo.id)
                          }}
                        >
                          <Trash2 className="h-3 w-3" />
                          删除仓库
                        </button>
                      </div>
                    )}
                  </div>
                </div>
                {confirmingId === repo.id && (
                  <div className="mt-2 flex items-center justify-between rounded-md border border-red-500/20 bg-red-500/5 px-3 py-2">
                    <span className="text-xs text-red-500">确认删除此仓库？</span>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => {
                          void removeRepo(repo.id)
                          setConfirmingId(null)
                        }}
                        className="flex h-6 items-center gap-1 rounded border border-red-500/30 px-2 text-xs text-red-500 transition-colors hover:bg-red-500/10"
                      >
                        <Check className="h-3 w-3" />
                        确认
                      </button>
                      <button
                        type="button"
                        onClick={() => setConfirmingId(null)}
                        className="flex h-6 items-center gap-1 rounded border border-line px-2 text-xs text-fg-4 transition-colors hover:bg-elevated"
                      >
                        取消
                      </button>
                    </div>
                  </div>
                )}

                {repo.worktreeEnabled && <WorkspacesSection repoId={repo.id} />}
              </div>
            )
          })}
        </div>
      )}

      <p className="mt-3 text-xs text-fg-5">{repos.length} 个仓库</p>

      {showAdd && <AddRepoModal onClose={() => setShowAdd(false)} />}
      {agentsMdRepo && (
        <AgentsMdModal
          repoId={agentsMdRepo.id}
          repoName={agentsMdRepo.name}
          runtimeType={agentsMdRepo.runtimeType}
          onClose={() => setAgentsMdRepo(null)}
        />
      )}
    </>
  )
}

export function ReposPage() {
  return (
    <div className="flex-1 overflow-y-auto p-6">
      <div className="mx-auto max-w-4xl">
        <RepoListContent />
      </div>
    </div>
  )
}
