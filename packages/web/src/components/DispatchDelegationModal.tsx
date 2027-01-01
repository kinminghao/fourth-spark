import clsx from "clsx"
import {
  AlertTriangle,
  Bot,
  FolderGit2,
  GitFork,
  Laptop,
  Loader2,
  Monitor,
  RefreshCw,
  Send,
  Sparkles,
  Tag,
  X,
} from "lucide-react"
import { useCallback, useEffect, useMemo, useState } from "react"
import { type ClusterNodeInfo, dispatchDelegation, listClusterNodes, type TaskDelegation } from "../lib/api-client"
import { isCollaboratorAgent, useCustomAgentStore } from "../stores/custom-agent-store"
import { useToastStore } from "../stores/toast-store"

function extractErrorMessage(err: unknown, fallback: string): string {
  const raw = err instanceof Error ? err.message : String(err ?? "")
  if (!raw) return fallback
  try {
    const parsed = JSON.parse(raw) as { error?: unknown }
    if (typeof parsed?.error === "string" && parsed.error.trim()) return parsed.error.trim()
  } catch {
    // plain text
  }
  return raw
}

export function DispatchDelegationModal({
  open,
  onClose,
  parentSessionId,
  parentRepoId,
  parentSessionTitle,
  onDispatched,
}: {
  open: boolean
  onClose: () => void
  parentSessionId: string
  parentRepoId: string
  parentSessionTitle?: string
  onDispatched?: (item: TaskDelegation) => void
}) {
  const customAgents = useCustomAgentStore((s) => s.agents)
  const visibleAgents = useMemo(() => customAgents.filter(isCollaboratorAgent), [customAgents])
  const addToast = useToastStore((s) => s.addToast)

  const [nodes, setNodes] = useState<ClusterNodeInfo[]>([])
  const [loadingNodes, setLoadingNodes] = useState(false)
  const [selectedPeer, setSelectedPeer] = useState<string>("") // "" = auto, "local", or peerId
  const [selectedRepo, setSelectedRepo] = useState<string>("") // "" = auto match parent repo
  const [selectedTags, setSelectedTags] = useState<string[]>([])
  const [preferRemote, setPreferRemote] = useState(false)
  const [selectedAgent, setSelectedAgent] = useState<string>("")
  const [title, setTitle] = useState("")
  const [prompt, setPrompt] = useState("")
  const [autoWakeParent, setAutoWakeParent] = useState(true)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const loadNodes = useCallback(async () => {
    setLoadingNodes(true)
    try {
      const res = await listClusterNodes()
      setNodes(res.nodes ?? [])
    } catch {
      setNodes([])
    } finally {
      setLoadingNodes(false)
    }
  }, [])

  useEffect(() => {
    if (!open) return
    setError(null)
    void loadNodes()
  }, [open, loadNodes])

  useEffect(() => {
    if (!open) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose()
    }
    document.addEventListener("keydown", onKeyDown)
    return () => document.removeEventListener("keydown", onKeyDown)
  }, [open, onClose])

  const allClusterTags = useMemo(() => {
    const set = new Set<string>()
    for (const node of nodes) {
      for (const tag of node.tags) {
        if (tag.trim()) set.add(tag.trim().toLowerCase())
      }
      if (node.platform === "darwin") set.add("macos")
      else if (node.platform) set.add(node.platform.toLowerCase())
    }
    return [...set]
  }, [nodes])

  const hasRemoteNodes = useMemo(() => nodes.some((n) => !n.isLocal), [nodes])

  const repoOptions = useMemo(() => {
    const activeNodes = selectedPeer
      ? nodes.filter((n) => (selectedPeer === "local" ? n.isLocal : n.peerId === selectedPeer))
      : nodes
    const list: Array<{ value: string; label: string; nodeName: string; isLocal: boolean }> = []
    for (const node of activeNodes) {
      for (const repo of node.repos) {
        list.push({
          value: repo.id,
          label: repo.name,
          nodeName: node.peerName,
          isLocal: node.isLocal,
        })
      }
    }
    return list
  }, [nodes, selectedPeer])

  // Clear selectedRepo if it no longer exists under the newly picked node
  useEffect(() => {
    if (selectedRepo && repoOptions.length > 0 && !repoOptions.some((o) => o.value === selectedRepo)) {
      setSelectedRepo("")
    }
  }, [selectedRepo, repoOptions])

  if (!open) return null

  const toggleTag = (tag: string) => {
    setSelectedTags((prev) => (prev.includes(tag) ? prev.filter((t) => t !== tag) : [...prev, tag]))
  }

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!prompt.trim()) {
      setError("请输入要委派给子任务的指令内容")
      return
    }
    setSubmitting(true)
    setError(null)
    try {
      const created = await dispatchDelegation({
        parentSessionId,
        parentRepoId,
        title: title.trim() || undefined,
        prompt: prompt.trim(),
        repo: selectedRepo || undefined,
        peer: selectedPeer || undefined,
        requiredTags: selectedTags.length > 0 ? selectedTags : undefined,
        preferRemote: preferRemote || undefined,
        agent: selectedAgent || undefined,
        autoWakeParent,
      })
      addToast(`已派发子任务「${created.title}」→ ${created.targetRepoName} @ ${created.targetPeerName}`, "success")
      setTitle("")
      setPrompt("")
      setSelectedTags([])
      onDispatched?.(created)
      onClose()
    } catch (err) {
      setError(extractErrorMessage(err, "派发子任务失败"))
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="委派子任务"
      className="fixed inset-0 z-50 flex items-center justify-center bg-surface-scrim/55 p-4 backdrop-blur-[2px]"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
    >
      <div className="flex max-h-[90vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border border-line bg-surface shadow-2xl">
        {/* Header */}
        <div className="flex items-center justify-between border-b border-line px-5 py-3.5">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <GitFork className="h-4 w-4 text-link" />
              <h3 className="text-sm font-semibold text-fg">委派子任务（跨仓库 / 跨设备）</h3>
            </div>
            {parentSessionTitle && (
              <p className="mt-0.5 truncate text-[11px] text-fg-4">归属父会话：{parentSessionTitle}</p>
            )}
          </div>
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => void loadNodes()}
              disabled={loadingNodes}
              title="刷新在线节点"
              className="rounded-lg p-1.5 text-fg-4 transition-colors hover:bg-elevated hover:text-fg disabled:opacity-50"
            >
              <RefreshCw className={clsx("h-3.5 w-3.5", loadingNodes && "animate-spin")} />
            </button>
            <button
              type="button"
              onClick={onClose}
              aria-label="关闭"
              className="rounded-lg p-1.5 text-fg-4 transition-colors hover:bg-elevated hover:text-fg"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* Body */}
        <form onSubmit={(e) => void handleSubmit(e)} className="flex min-h-0 flex-1 flex-col">
          <div className="space-y-4 overflow-y-auto px-5 py-4">
            {/* 1. Online Cluster Nodes */}
            <div className="space-y-1.5">
              <div className="flex items-center justify-between">
                <span className="text-xs font-medium text-fg-2">执行节点（在线 {nodes.length} 台）</span>
                <span className="text-[11px] text-fg-4">
                  {selectedPeer ? "已锁定目标节点" : "自动选择负载最低的匹配节点"}
                </span>
              </div>

              {loadingNodes && nodes.length === 0 ? (
                <div className="flex items-center gap-2 rounded-xl border border-line bg-base/60 px-3 py-3 text-xs text-fg-4">
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  正在探测集群在线节点…
                </div>
              ) : (
                <div className="grid gap-2 sm:grid-cols-2">
                  <button
                    type="button"
                    onClick={() => setSelectedPeer("")}
                    className={clsx(
                      "flex items-start gap-2.5 rounded-xl border p-2.5 text-left transition-colors",
                      selectedPeer === ""
                        ? "border-selected/50 bg-brand-tint"
                        : "border-line bg-base/60 hover:border-line-hard",
                    )}
                  >
                    <Sparkles className="mt-0.5 h-4 w-4 shrink-0 text-link" />
                    <div className="min-w-0">
                      <div className="text-xs font-medium text-fg">自动路由（推荐）</div>
                      <div className="mt-0.5 text-[10px] text-fg-4">按仓库、标签与实时负载自动挑选最佳设备</div>
                    </div>
                  </button>

                  {nodes.map((node) => {
                    const value = node.isLocal ? "local" : node.peerId
                    const selected = selectedPeer === value
                    const Icon = node.isLocal ? Laptop : Monitor
                    return (
                      <button
                        key={node.peerId}
                        type="button"
                        onClick={() => setSelectedPeer(selected ? "" : value)}
                        className={clsx(
                          "flex items-start gap-2.5 rounded-xl border p-2.5 text-left transition-colors",
                          selected
                            ? "border-selected/50 bg-brand-tint"
                            : "border-line bg-base/60 hover:border-line-hard",
                        )}
                      >
                        <Icon
                          className={clsx(
                            "mt-0.5 h-4 w-4 shrink-0",
                            node.isLocal ? "text-status-success-fg" : "text-status-running-fg",
                          )}
                        />
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center justify-between gap-1">
                            <span className="truncate text-xs font-medium text-fg">{node.peerName}</span>
                            <span className="shrink-0 font-mono text-[10px] text-fg-4">
                              {node.runningCount} 运行 · {node.repoCount} 仓
                            </span>
                          </div>
                          {node.description && (
                            <div className="mt-0.5 truncate text-[10px] text-fg-4">{node.description}</div>
                          )}
                          <div className="mt-1 flex flex-wrap gap-1">
                            <span className="rounded bg-elevated px-1 py-0.5 font-mono text-[9px] text-fg-4">
                              {node.isLocal ? "本机" : node.latencyMs != null ? `${node.latencyMs}ms` : "远端"}
                            </span>
                            {node.tags.slice(0, 4).map((tag) => (
                              <span
                                key={tag}
                                className="rounded bg-status-running-bg px-1 py-0.5 font-mono text-[9px] text-status-running-fg"
                              >
                                #{tag}
                              </span>
                            ))}
                          </div>
                        </div>
                      </button>
                    )
                  })}
                </div>
              )}
            </div>

            {/* 2. Target Repo & Custom Agent */}
            <div className="grid gap-3 sm:grid-cols-2">
              <label className="block space-y-1">
                <span className="flex items-center gap-1 text-xs font-medium text-fg-3">
                  <FolderGit2 className="h-3.5 w-3.5 text-fg-4" />
                  目标仓库
                </span>
                <select
                  value={selectedRepo}
                  onChange={(e) => setSelectedRepo(e.target.value)}
                  className="h-9 w-full rounded-lg border border-strong bg-base px-2.5 text-xs text-fg outline-none focus:border-focus"
                >
                  <option value="">自动匹配当前仓库（或目标设备同名克隆）</option>
                  {repoOptions.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label} ({opt.isLocal ? `本机 · ${opt.nodeName}` : opt.nodeName})
                    </option>
                  ))}
                </select>
              </label>

              <label className="block space-y-1">
                <span className="flex items-center gap-1 text-xs font-medium text-fg-3">
                  <Bot className="h-3.5 w-3.5 text-fg-4" />
                  协作者 Agent（可选）
                </span>
                <select
                  value={selectedAgent}
                  onChange={(e) => setSelectedAgent(e.target.value)}
                  className="h-9 w-full rounded-lg border border-strong bg-base px-2.5 text-xs text-fg outline-none focus:border-focus"
                >
                  <option value="">使用目标仓库默认 Agent</option>
                  {visibleAgents.map((agent) => (
                    <option key={agent.id} value={agent.id}>
                      {agent.name}
                      {agent.runtimeType ? ` (${agent.runtimeType})` : ""}
                    </option>
                  ))}
                </select>
              </label>
            </div>

            {/* 3. Optional Tag Filter & Prefer Remote */}
            {!selectedPeer && (allClusterTags.length > 0 || hasRemoteNodes) && (
              <div className="space-y-2 rounded-xl border border-line bg-base/50 p-3">
                {allClusterTags.length > 0 && (
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="inline-flex items-center gap-1 text-[11px] font-medium text-fg-3">
                      <Tag className="h-3 w-3 text-fg-4" />
                      能力标签筛选：
                    </span>
                    {allClusterTags.map((tag) => {
                      const active = selectedTags.includes(tag)
                      return (
                        <button
                          key={tag}
                          type="button"
                          onClick={() => toggleTag(tag)}
                          className={clsx(
                            "rounded-md border px-2 py-0.5 font-mono text-[10px] transition-colors",
                            active
                              ? "border-selected/50 bg-brand-tint text-selected"
                              : "border-strong bg-surface text-fg-4 hover:border-focus hover:text-fg",
                          )}
                        >
                          #{tag}
                        </button>
                      )
                    })}
                  </div>
                )}

                {hasRemoteNodes && (
                  <label className="flex cursor-pointer items-center gap-2 text-[11px] text-fg-3">
                    <input
                      type="checkbox"
                      checked={preferRemote}
                      onChange={(e) => setPreferRemote(e.target.checked)}
                      className="rounded border-line"
                    />
                    <span>当本机和远端设备都有目标仓库时，优先卸载到远端设备执行</span>
                  </label>
                )}
              </div>
            )}

            {/* 4. Title & Prompt */}
            <label className="block space-y-1">
              <span className="text-xs font-medium text-fg-3">子任务标题（可选）</span>
              <input
                type="text"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="例如：在后端仓库新增 /api/orders 接口并补单测"
                className="h-9 w-full rounded-lg border border-strong bg-base px-3 text-xs text-fg outline-none focus:border-focus"
              />
            </label>

            <label className="block space-y-1">
              <span className="text-xs font-medium text-fg-3">任务指令 *</span>
              <textarea
                rows={4}
                value={prompt}
                onChange={(e) => setPrompt(e.target.value)}
                placeholder="描述完整的目标、上下文和验收标准。子任务会在独立会话与 Worktree 中自主执行，完成后将汇总结果返回给当前父会话。"
                className="w-full resize-y rounded-lg border border-strong bg-base px-3 py-2 text-xs leading-relaxed text-fg outline-none focus:border-focus"
              />
            </label>

            <label className="flex cursor-pointer items-center gap-2 text-xs text-fg-3">
              <input
                type="checkbox"
                checked={autoWakeParent}
                onChange={(e) => setAutoWakeParent(e.target.checked)}
                className="rounded border-line"
              />
              <span>所有子任务结束后自动汇总结果并唤醒/通知父会话</span>
            </label>

            {error && (
              <div className="flex items-start gap-2 rounded-lg border border-status-error-border/35 bg-status-error-bg px-3 py-2 text-xs text-status-error-fg">
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                <span className="whitespace-pre-wrap">{error}</span>
              </div>
            )}
          </div>

          {/* Footer */}
          <div className="flex items-center justify-end gap-2 border-t border-line px-5 py-3">
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg border border-line bg-surface px-3 py-1.5 text-xs font-medium text-fg-3 transition-colors hover:bg-elevated hover:text-fg"
            >
              取消
            </button>
            <button
              type="submit"
              disabled={submitting || !prompt.trim()}
              className="inline-flex items-center gap-1.5 rounded-lg bg-action-primary px-3.5 py-1.5 text-xs font-medium text-action-on-primary transition-colors hover:bg-action-primary-hover disabled:opacity-50"
            >
              {submitting ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Send className="h-3.5 w-3.5" />}
              派发子任务
            </button>
          </div>
        </form>
      </div>
    </div>
  )
}
