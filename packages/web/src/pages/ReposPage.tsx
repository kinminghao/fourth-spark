import clsx from "clsx"
import {
  AlertTriangle,
  ArrowDownToLine,
  Box,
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
  Loader2,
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
import { PeerBadge } from "../components/PeerBadge"
import { Button, EmptyState, PageHeader, SectionCard, StatusPill } from "../components/ui"
import { useAsyncData } from "../hooks/use-async-data"
import { usePullRepo } from "../hooks/use-pull-repo"
import * as api from "../lib/api-client"
import { extractHostFromGitUrl } from "../lib/git-url"
import { usePeerStore } from "../stores/peer-store"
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
            className="flex h-6 shrink-0 items-center gap-1 rounded-md border border-line bg-base px-2 text-xs text-fg-3 transition-colors hover:bg-elevated hover:text-fg disabled:opacity-50"
          >
            {cleaning ? <Loader2 className="h-3 w-3 animate-spin" /> : null}
            清理已合并
          </button>
        )}
      </div>

      {expanded && (
        <div className="mt-2">
          {error && (
            <div className="mb-2 flex items-center justify-between gap-2 rounded-lg border border-status-error-border/40 bg-status-error-bg px-2.5 py-1.5 text-xs text-status-error-fg">
              <span className="truncate">{error}</span>
              <button
                type="button"
                onClick={() => setMutationError(null)}
                className="shrink-0 rounded p-0.5 transition-colors hover:bg-status-error-border/15"
              >
                <X className="h-3 w-3" />
              </button>
            </div>
          )}

          {loading && workspaces === null ? (
            <div className="flex justify-center py-3">
              <Loader2 className="h-4 w-4 animate-spin text-fg-4" />
            </div>
          ) : count === 0 ? (
            <p className="py-2 text-center text-xs text-fg-4">暂无工作空间</p>
          ) : (
            <ul className="space-y-1">
              {workspaces?.map((ws) => {
                const isTempBranch = ws.branch.startsWith(WS_BRANCH_PREFIX)
                const branchTail = isTempBranch ? ws.branch.slice(WS_BRANCH_PREFIX.length) : ws.branch
                const statusColor =
                  ws.status === "active"
                    ? "bg-status-success-bg text-status-success-fg"
                    : ws.status === "idle"
                      ? "bg-status-warning-bg text-status-warning-fg"
                      : "bg-elevated text-fg-4"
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
                    className="flex items-center gap-2 rounded-lg border border-line/80 bg-base/75 px-2.5 py-1.5 text-xs"
                  >
                    <div className="flex min-w-0 flex-1 items-center gap-1.5">
                      {ws.running && ws.port && (
                        <span
                          className="h-1.5 w-1.5 shrink-0 rounded-full bg-status-success-solid"
                          title={`运行中 :${ws.port}`}
                        />
                      )}
                      <span className="min-w-0 truncate font-mono">
                        {isTempBranch && <span className="text-fg-4">{WS_BRANCH_PREFIX}</span>}
                        <span className="text-fg-2">{branchTail}</span>
                      </span>
                    </div>
                    <span className={clsx("shrink-0 rounded-full px-2 py-0.5 text-[10px] font-medium", statusColor)}>
                      {statusLabel}
                    </span>
                    <span className="flex shrink-0 items-center gap-0.5 font-mono text-[11px] tabular-nums text-fg-4">
                      <HardDrive className="h-2.5 w-2.5" />
                      {formatBytes(ws.diskUsage)}
                    </span>
                    <button
                      type="button"
                      onClick={() => void handleRemove(ws.id)}
                      disabled={!canDelete || removingId === ws.id}
                      title={canDelete ? "删除工作空间" : "活跃工作空间无法删除"}
                      className="flex h-5 w-5 shrink-0 items-center justify-center rounded-md text-fg-4 transition-colors hover:bg-status-error-bg hover:text-status-error-fg disabled:cursor-not-allowed disabled:opacity-30 disabled:hover:bg-transparent disabled:hover:text-fg-4"
                    >
                      {removingId === ws.id ? (
                        <Loader2 className="h-3 w-3 animate-spin" />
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

export function RepoListContent({ embedded = false }: { embedded?: boolean }) {
  const navigate = useNavigate()
  const repos = useRepoStore((s) => s.repos)
  const activeRepoId = useRepoStore((s) => s.activeRepoId)
  const setActiveRepo = useRepoStore((s) => s.setActiveRepo)
  const removeRepo = useRepoStore((s) => s.removeRepo)
  const loadRepos = useRepoStore((s) => s.loadRepos)
  const [showAdd, setShowAdd] = useState(false)
  const [confirmingId, setConfirmingId] = useState<string | null>(null)
  const [togglingId, setTogglingId] = useState<string | null>(null)
  const [copiedKey, setCopiedKey] = useState<string | null>(null)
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

  const copyWithFeedback = (key: string, text: string) => {
    void navigator.clipboard.writeText(text)
    setCopiedKey(key)
    setTimeout(() => setCopiedKey((cur) => (cur === key ? null : cur)), 1500)
  }

  const [selectedDevice, setSelectedDevice] = useState<string>("all")
  const peers = usePeerStore((s) => s.peers)
  const deviceTabs = useMemo(() => {
    const map = new Map<string, { id: string; name: string; isLocal: boolean; count: number }>()
    for (const r of repos) {
      const id = r.isLocal === false && r.peerId ? r.peerId : "local"
      const name = r.peerName || (id === "local" ? "本机" : id)
      const existing = map.get(id)
      if (existing) existing.count += 1
      else map.set(id, { id, name, isLocal: id === "local", count: 1 })
    }
    return Array.from(map.values()).sort((a, b) =>
      a.isLocal === b.isLocal ? a.name.localeCompare(b.name) : a.isLocal ? -1 : 1,
    )
  }, [repos])
  const visibleRepos = useMemo(() => {
    if (selectedDevice === "all") return repos
    if (selectedDevice === "local") return repos.filter((r) => r.isLocal !== false)
    return repos.filter((r) => r.peerId === selectedDevice)
  }, [repos, selectedDevice])

  const body = (
    <>
      {deviceTabs.length > 1 && (
        <div className="mb-4 flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={() => setSelectedDevice("all")}
            className={clsx(
              "rounded-lg border px-2.5 py-1 text-xs font-medium transition-colors",
              selectedDevice === "all"
                ? "border-selected/50 bg-brand-tint text-selected"
                : "border-line bg-surface text-fg-3 hover:border-line-hard hover:text-fg",
            )}
          >
            全部设备 ({repos.length})
          </button>
          {deviceTabs.map((d) => (
            <button
              key={d.id}
              type="button"
              onClick={() => setSelectedDevice(d.id)}
              className={clsx(
                "rounded-lg border px-2.5 py-1 text-xs font-medium transition-colors",
                selectedDevice === d.id
                  ? d.isLocal
                    ? "border-selected/50 bg-brand-tint text-selected"
                    : "border-status-running-border/45 bg-status-running-bg text-status-running-fg"
                  : "border-line bg-surface text-fg-3 hover:border-line-hard hover:text-fg",
              )}
            >
              {d.isLocal ? `本机 · ${d.name}` : d.name} ({d.count})
            </button>
          ))}
          {peers.some((p) => p.enabled && p.status !== "online") && (
            <span className="ml-1 text-[11px] text-fg-4">部分离线设备的仓库暂未显示</span>
          )}
        </div>
      )}

      {visibleRepos.length === 0 ? (
        <div className="fs-card rounded-2xl border-dashed">
          <EmptyState
            icon={<Box className="h-5 w-5" />}
            title="暂无代码仓库"
            description="添加一个本地仓库或克隆远端仓库即可开始协作"
            action={
              <Button variant="primary" size="md" onClick={() => setShowAdd(true)}>
                <Plus className="h-4 w-4" />
                添加仓库
              </Button>
            }
          />
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-3.5 md:grid-cols-2">
          {visibleRepos.map((repo, repoIdx) => {
            const isActive = repo.id === activeRepoId
            return (
              <div
                key={repo.id}
                className={clsx(
                  "fs-card-interactive rounded-xl p-4",
                  isActive && "border-selected/50 ring-1 ring-selected/20",
                )}
              >
                <div className="flex items-center justify-between gap-2">
                  <button
                    type="button"
                    onClick={() => setActiveRepo(repo.id)}
                    className="flex min-w-0 items-center gap-2 text-left"
                  >
                    {isActive ? (
                      <CircleDot className="h-4 w-4 shrink-0 text-accent" />
                    ) : (
                      <Circle className="h-4 w-4 shrink-0 text-fg-5" />
                    )}
                    <span className={clsx("truncate text-sm font-semibold", isActive ? "text-fg" : "text-fg-2")}>
                      {repo.name}
                    </span>
                    <PeerBadge peerName={repo.peerName} isLocal={repo.isLocal} />
                  </button>
                  <StatusPill
                    tone={repo.running ? "success" : "neutral"}
                    icon={
                      <span
                        className={clsx(
                          "h-1.5 w-1.5 rounded-full",
                          repo.running ? "bg-status-success-solid" : "bg-fg-5",
                        )}
                      />
                    }
                  >
                    {repo.running ? "运行中" : "已停止"}
                  </StatusPill>
                </div>

                <dl className="mt-3 space-y-1 rounded-lg bg-base/70 px-3 py-2 font-mono text-xs text-fg-3">
                  <div className="flex gap-2">
                    <dt className="w-8 shrink-0 text-fg-4">Git</dt>
                    <dd className="min-w-0 truncate">{repo.gitUrl}</dd>
                  </div>
                  <div className="flex gap-2">
                    <dt className="w-8 shrink-0 text-fg-4">路径</dt>
                    <dd className="flex min-w-0 items-center gap-1.5">
                      <span className="truncate">{repo.localPath}</span>
                      <button
                        type="button"
                        onClick={() => copyWithFeedback(`path-${repo.id}`, repo.localPath)}
                        title="复制路径"
                        className="shrink-0 rounded p-0.5 text-fg-4 transition-colors hover:bg-elevated hover:text-fg"
                      >
                        {copiedKey === `path-${repo.id}` ? (
                          <Check className="h-3 w-3 text-success" />
                        ) : (
                          <Copy className="h-3 w-3" />
                        )}
                      </button>
                    </dd>
                  </div>
                  {repo.isLocal !== false && repo.running && repo.port && (
                    <div className="flex items-center gap-2">
                      <dt className="w-8 shrink-0 text-fg-4">直连</dt>
                      <dd className="flex min-w-0 items-center gap-1.5">
                        <a
                          href={`http://127.0.0.1:${repo.port}`}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="truncate text-accent hover:underline"
                        >
                          127.0.0.1:{repo.port}
                        </a>
                        <button
                          type="button"
                          onClick={() => copyWithFeedback(`url-${repo.id}`, `http://127.0.0.1:${repo.port}`)}
                          title="复制链接"
                          className="shrink-0 rounded p-0.5 text-fg-4 transition-colors hover:bg-elevated hover:text-fg"
                        >
                          {copiedKey === `url-${repo.id}` ? (
                            <Check className="h-3 w-3 text-success" />
                          ) : (
                            <Copy className="h-3 w-3" />
                          )}
                        </button>
                      </dd>
                    </div>
                  )}
                </dl>

                {repoHostWarnings.has(repo.id) && (
                  <button
                    type="button"
                    onClick={() => navigate("/settings")}
                    className="mt-2.5 flex w-full items-center gap-1.5 rounded-lg border border-status-warning-border/40 bg-status-warning-bg px-2.5 py-1.5 text-left text-xs text-status-warning-fg transition-colors hover:border-status-warning-border/70"
                  >
                    <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                    <span>缺少 Git 源站凭证，Issue/PR 同步不可用</span>
                  </button>
                )}

                <div className="mt-3 flex items-center gap-2">
                  <span className="min-w-0 truncate rounded-md bg-elevated/80 px-2 py-1 font-mono text-[10px] font-medium text-fg-3">
                    {runtimes.find((runtime) => runtime.id === repo.runtimeType)?.name ??
                      repo.runtimeType ??
                      "OpenCode"}
                  </span>
                  <button
                    type="button"
                    onClick={() => void pull(repo.id)}
                    disabled={pullingId === repo.id}
                    className="flex h-8 shrink-0 items-center justify-center gap-1.5 rounded-lg border border-selected/40 bg-brand-tint px-2.5 text-xs font-medium text-selected transition-all duration-150 hover:border-selected/70 active:scale-[0.98] disabled:opacity-50"
                  >
                    {pullingId === repo.id ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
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
                      "flex h-8 flex-1 items-center justify-center gap-1.5 rounded-lg border text-xs font-medium transition-all duration-150 active:scale-[0.98] disabled:opacity-50",
                      repo.running
                        ? "border-status-warning-border/40 bg-status-warning-bg text-status-warning-fg hover:border-status-warning-border/70"
                        : "border-status-success-border/40 bg-status-success-bg text-status-success-fg hover:border-status-success-border/70",
                    )}
                  >
                    {togglingId === repo.id ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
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
                      className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-line bg-base text-fg-4 transition-colors hover:border-line-hard hover:bg-elevated hover:text-fg"
                    >
                      <Ellipsis className="h-4 w-4" />
                    </button>
                    {menuOpenId === repo.id && (
                      <div
                        data-guide={repoIdx === 0 ? "repo-overflow-dropdown" : undefined}
                        className="fs-popover absolute right-0 top-full z-20 mt-1.5 min-w-[172px] overflow-hidden rounded-xl"
                      >
                        <div className="border-b border-line/80 px-2.5 py-2">
                          <p className="mb-1.5 px-1 text-[10px] font-medium uppercase tracking-wider text-fg-4">
                            运行时
                          </p>
                          {runtimes.map((runtime) => {
                            const unavailable = runtime.available === false
                            const statusSuffix =
                              runtime.installed === false
                                ? "未安装"
                                : runtime.versionSupported === false
                                  ? "版本过低"
                                  : runtime.userDisabled
                                    ? "已停用"
                                    : null
                            return (
                              <button
                                key={runtime.id}
                                type="button"
                                disabled={
                                  switchingRuntimeId === repo.id || runtime.id === repo.runtimeType || unavailable
                                }
                                title={
                                  unavailable
                                    ? `${runtime.name} 当前${statusSuffix ?? "不可用"}，请前往「设置 → 执行引擎」处理`
                                    : undefined
                                }
                                className={clsx(
                                  "flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left text-xs transition-colors hover:bg-elevated/80 disabled:opacity-50",
                                  runtime.id === repo.runtimeType ? "font-medium text-accent" : "text-fg-2",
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
                                <span className="truncate">
                                  {runtime.name}
                                  {statusSuffix && <span className="ml-1 text-[10px] text-fg-5">({statusSuffix})</span>}
                                </span>
                                {runtime.id === repo.runtimeType && <Check className="h-3 w-3 shrink-0" />}
                                {switchingRuntimeId === repo.id && runtime.id !== repo.runtimeType && (
                                  <Loader2 className="h-3 w-3 shrink-0 animate-spin" />
                                )}
                              </button>
                            )
                          })}
                          {runtimeError && <p className="mt-1 px-1 text-[10px] text-danger">{runtimeError}</p>}
                        </div>
                        <div className="p-1">
                          <button
                            type="button"
                            className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs text-fg-2 transition-colors hover:bg-elevated/80 hover:text-fg"
                            onClick={async () => {
                              setMenuOpenId(null)
                              await api.toggleWorktree(repo.id, !repo.worktreeEnabled)
                              loadRepos()
                            }}
                          >
                            <GitBranch className="h-3.5 w-3.5 text-fg-4" />
                            <span>Worktree</span>
                            <span
                              className={clsx(
                                "ml-auto text-[10px] font-medium",
                                repo.worktreeEnabled ? "text-status-running-fg" : "text-fg-4",
                              )}
                            >
                              {repo.worktreeEnabled ? "已开启" : "已关闭"}
                            </span>
                          </button>
                          <button
                            type="button"
                            className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs text-fg-2 transition-colors hover:bg-elevated/80 hover:text-fg"
                            onClick={() => {
                              setMenuOpenId(null)
                              setAgentsMdRepo({ id: repo.id, name: repo.name, runtimeType: repo.runtimeType })
                            }}
                          >
                            <FileText className="h-3.5 w-3.5 text-fg-4" />
                            配置
                          </button>
                        </div>
                        <div className="border-t border-line/80 p-1">
                          <button
                            type="button"
                            className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs text-status-error-fg transition-colors hover:bg-status-error-bg"
                            onClick={() => {
                              setMenuOpenId(null)
                              setConfirmingId(repo.id)
                            }}
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                            删除仓库
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                </div>
                {confirmingId === repo.id && (
                  <div className="mt-2.5 flex items-center justify-between rounded-lg border border-status-error-border/40 bg-status-error-bg px-3 py-2">
                    <span className="text-xs font-medium text-status-error-fg">确认删除此仓库？</span>
                    <div className="flex items-center gap-1.5">
                      <Button
                        variant="danger"
                        size="xs"
                        onClick={() => {
                          void removeRepo(repo.id)
                          setConfirmingId(null)
                        }}
                      >
                        <Check className="h-3 w-3" />
                        确认
                      </Button>
                      <Button variant="ghost" size="xs" onClick={() => setConfirmingId(null)}>
                        取消
                      </Button>
                    </div>
                  </div>
                )}

                {repo.worktreeEnabled && <WorkspacesSection repoId={repo.id} />}
              </div>
            )
          })}
        </div>
      )}

      <p className="mt-4 font-mono text-xs tabular-nums text-fg-4">{repos.length} 个仓库</p>
    </>
  )

  return (
    <>
      {embedded ? (
        <SectionCard
          title="代码仓库"
          description="每个仓库对应一个独立的 Agent 运行环境与工作空间"
          icon={<Box className="h-4 w-4" />}
          iconTone="accent"
          actions={
            <Button variant="primary" size="sm" onClick={() => setShowAdd(true)}>
              <Plus className="h-3.5 w-3.5" />
              <span>添加仓库</span>
            </Button>
          }
        >
          {body}
        </SectionCard>
      ) : (
        <>
          <PageHeader
            className="mb-6"
            icon={<Box className="h-4 w-4" />}
            title="仓库管理"
            description="管理代码仓库，每个仓库对应一个独立的 Agent 运行环境"
            actions={
              <Button variant="primary" size="md" onClick={() => setShowAdd(true)}>
                <Plus className="h-4 w-4" />
                <span className="hidden md:inline">添加仓库</span>
              </Button>
            }
          />
          {body}
        </>
      )}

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
