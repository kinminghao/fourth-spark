import clsx from "clsx"
import {
  Bot,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  CircleDot,
  ExternalLink,
  FileText,
  GitCommit,
  GitMerge,
  GitPullRequest,
  Link2,
  Loader2,
  Minus,
  Plus,
  Sparkles,
  Wrench,
  X,
  XCircle,
} from "lucide-react"
import { useEffect, useMemo, useRef, useState } from "react"
import ReactMarkdown from "react-markdown"
import { useNavigate } from "react-router-dom"
import rehypeHighlight from "rehype-highlight"
import rehypeRaw from "rehype-raw"
import remarkGfm from "remark-gfm"
import {
  ApiError,
  addSessionLink,
  type CustomAgent,
  createSession,
  type Issue,
  type IssueComment,
  listPrLinkedIssues,
  listPullComments,
  mergePull,
  type PersistentPullRequest,
  updateIssue,
} from "../lib/api-client"
import { agentAvatar } from "../lib/constants"
import { fmtDate, prStateColor, relativeTime } from "../lib/date-utils"
import { isCollaboratorAgent, useCustomAgentStore } from "../stores/custom-agent-store"
import { useInboxStore } from "../stores/inbox-store"
import { useIssueStore } from "../stores/issue-store"
import { usePrStore } from "../stores/pr-store"
import { selectActiveRepoName, useRepoStore } from "../stores/repo-store"
import { useSessionStore } from "../stores/session-store"
import { useToastStore } from "../stores/toast-store"
import { AssignTaskModal } from "./AssignTaskModal"
import { MarkdownTable } from "./MarkdownTable"
import { MarkdownPre, REHYPE_HIGHLIGHT_OPTIONS } from "./MermaidBlock"

function buildPrAssignPrompt(
  pr: PersistentPullRequest,
  comments: readonly IssueComment[],
  mode: "review" | "conflict" = "review",
): string {
  const lines: string[] = [
    mode === "conflict"
      ? `请解决 PR #${pr.number} 的合并冲突并验证通过：${pr.title}`
      : `请审查 PR #${pr.number}（${pr.headBranch} → ${pr.baseBranch}）：${pr.title}`,
  ]
  if (pr.htmlUrl) lines.push(`链接: ${pr.htmlUrl}`)
  if (pr.body?.trim()) {
    const snippet = pr.body.trim()
    lines.push(`PR 描述:\n${snippet.length > 800 ? `${snippet.slice(0, 799)}…` : snippet}`)
  }
  if (pr.diffStats && pr.diffStats.length > 0) {
    const fileSummary = pr.diffStats
      .slice(0, 15)
      .map((f) => `- ${f.filename} (+${f.additions}/-${f.deletions})`)
      .join("\n")
    lines.push(`涉及文件 (${pr.diffStats.length}):\n${fileSummary}`)
  }
  if (comments.length > 0) {
    const recent = comments
      .slice(-5)
      .map((c) => `- ${c.user?.login ?? "reviewer"}: ${c.body.trim().slice(0, 200)}`)
      .join("\n")
    lines.push(`最近评论:\n${recent}`)
  }
  if (mode === "review") {
    lines.push("请重点检查逻辑正确性、边界条件、潜在 Bug、性能或安全隐患，并给出明确结论与改进建议。")
  }
  return lines.join("\n\n")
}

export function PrDetailPanel({
  pr,
  repoIdOverride,
  repoNameOverride,
  onMerged,
  onBack,
  onClose,
  onEnterMatch,
  onNavigateToIssue,
}: {
  pr: PersistentPullRequest
  repoIdOverride?: string | null
  repoNameOverride?: string | null
  onMerged?: () => void
  onBack?: () => void
  onClose?: () => void
  onEnterMatch?: () => void
  onNavigateToIssue?: (issueId: string, issueNumber?: number) => void
}) {
  const storeRepoId = useRepoStore((s) => s.activeRepoId)
  const storeRepoName = useRepoStore(selectActiveRepoName)
  const setActiveRepo = useRepoStore((s) => s.setActiveRepo)
  const activeRepoId = repoIdOverride !== undefined ? repoIdOverride : storeRepoId
  const repoName = repoNameOverride !== undefined ? repoNameOverride : storeRepoName
  const isCrossRepo = Boolean(repoIdOverride && repoIdOverride !== storeRepoId)
  const [merging, setMerging] = useState(false)
  const [comments, setComments] = useState<IssueComment[]>([])
  const [loadingComments, setLoadingComments] = useState(false)
  const [linkedIssues, setLinkedIssues] = useState<Issue[]>([])
  const [filesExpanded, setFilesExpanded] = useState(false)
  const [assignMenuOpen, setAssignMenuOpen] = useState(false)
  const [assigningAgentId, setAssigningAgentId] = useState<string | null>(null)
  const [assignModalOpen, setAssignModalOpen] = useState(false)
  const assignMenuRef = useRef<HTMLDivElement>(null)
  const navigate = useNavigate()
  const unlinkIssue = usePrStore((s) => s.unlinkIssue)
  const allAgents = useCustomAgentStore((s) => s.agents)
  const collaborators = useMemo(() => allAgents.filter(isCollaboratorAgent), [allAgents])

  useEffect(() => {
    if (!assignMenuOpen) return
    const onClick = (e: MouseEvent) => {
      if (assignMenuRef.current && !assignMenuRef.current.contains(e.target as Node)) {
        setAssignMenuOpen(false)
      }
    }
    document.addEventListener("mousedown", onClick)
    return () => document.removeEventListener("mousedown", onClick)
  }, [assignMenuOpen])

  useEffect(() => {
    if (!activeRepoId) return
    setLoadingComments(true)
    listPullComments(activeRepoId, pr.number)
      .then(setComments)
      .catch(() => setComments([]))
      .finally(() => setLoadingComments(false))
  }, [activeRepoId, pr.number])

  useEffect(() => {
    if (!activeRepoId) return
    listPrLinkedIssues(activeRepoId, pr.number)
      .then(setLinkedIssues)
      .catch(() => setLinkedIssues([]))
  }, [activeRepoId, pr.number])

  const handleMerge = async (closeLinkedIssues: boolean) => {
    if (merging || !activeRepoId) return
    setMerging(true)
    try {
      await mergePull(activeRepoId, pr.number)
      if (closeLinkedIssues && linkedIssues.length > 0) {
        const openIssues = linkedIssues.filter((i) => i.state === "open")
        await Promise.all(openIssues.map((i) => updateIssue(activeRepoId, i.number, { state: "closed" })))
        setLinkedIssues((prev) => prev.map((i) => (i.state === "open" ? { ...i, state: "closed" as const } : i)))
        if (!isCrossRepo) void useIssueStore.getState().loadIssues(activeRepoId)
        useToastStore.getState().addToast(`PR #${pr.number} 合入成功，已关闭 ${openIssues.length} 个 Issue`, "success")
      } else {
        useToastStore.getState().addToast(`PR #${pr.number} 合入成功`, "success")
      }
      if (!isCrossRepo) void usePrStore.getState().loadPulls(activeRepoId)
      onMerged?.()
    } catch (err) {
      let msg = "合入失败"
      if (err instanceof ApiError) {
        try {
          const parsed = JSON.parse(err.message)
          msg = parsed.error ?? msg
        } catch {
          msg = err.message
        }
      }
      useToastStore.getState().addToast(msg, "error")
    } finally {
      setMerging(false)
    }
  }

  const handleUnlink = async (issueNumber: number) => {
    if (!activeRepoId) return
    const ok = await unlinkIssue(activeRepoId, pr.number, issueNumber)
    if (ok) setLinkedIssues((prev) => prev.filter((i) => i.number !== issueNumber))
  }

  const handleResolveConflict = () => {
    const draft = buildPrAssignPrompt(pr, comments, "conflict")
    if (activeRepoId && activeRepoId !== storeRepoId) setActiveRepo(activeRepoId)
    useSessionStore.setState({ activeSessionId: null })
    if (repoName) navigate(`/${encodeURIComponent(repoName)}/run?draft=${encodeURIComponent(draft)}`)
  }

  const handleAssignToAgent = async (agent: CustomAgent, mode: "review" | "conflict" = "review") => {
    if (!activeRepoId || assigningAgentId) return
    setAssigningAgentId(agent.id)
    try {
      const prompt = buildPrAssignPrompt(pr, comments, mode)
      const created = await createSession(
        activeRepoId,
        prompt,
        undefined,
        agent.model || undefined,
        agent.variant || undefined,
        undefined,
        agent.id,
        undefined,
        undefined,
        agent.runtimeType || undefined,
      )
      await addSessionLink(activeRepoId, created.id, "pr", pr.id).catch(() => {})
      if (!isCrossRepo) void useSessionStore.getState().loadSessions(activeRepoId)
      void useInboxStore.getState().loadInbox({ silent: true })
      useToastStore
        .getState()
        .addToast(`已派发给 ${agent.name} 后台${mode === "conflict" ? "解冲突" : "审查"} PR #${pr.number}`, "success")
      setAssignMenuOpen(false)
    } catch (err) {
      useToastStore.getState().addToast(err instanceof Error ? err.message : "派发 PR 任务失败", "error")
    } finally {
      setAssigningAgentId(null)
    }
  }

  return (
    <div className="flex flex-1 flex-col overflow-hidden">
      <header className="flex flex-col gap-2 border-b border-line px-4 py-3 md:flex-row md:items-center md:gap-3 md:px-6">
        <div className="flex min-w-0 flex-1 items-center gap-3">
          <button
            type="button"
            onClick={onBack}
            aria-label="返回列表"
            className="-ml-1 shrink-0 rounded-md p-1.5 text-fg-3 transition-colors hover:bg-elevated hover:text-fg md:hidden"
          >
            <ChevronLeft className="h-5 w-5" />
          </button>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <span
                className={clsx(
                  "shrink-0 rounded px-1.5 py-0.5 font-mono text-[10px] font-semibold",
                  prStateColor(pr.state),
                )}
              >
                #{pr.number} {pr.state}
              </span>
              {pr.draft === 1 && (
                <span className="shrink-0 rounded px-1.5 py-0.5 text-[10px] font-bold bg-fg-6/15 text-fg-4">DRAFT</span>
              )}
              {pr.mergeable === "false" && pr.state === "open" && (
                <span className="shrink-0 rounded bg-status-error-bg px-1.5 py-0.5 text-[10px] font-semibold text-status-error-fg">
                  Conflict
                </span>
              )}
              {pr.labels?.map((l) => (
                <span
                  key={l.id}
                  className="shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium"
                  style={{ backgroundColor: `#${l.color}20`, color: `#${l.color}` }}
                >
                  {l.name}
                </span>
              ))}
            </div>
            <h2 className="mt-1 text-base font-semibold text-fg">{pr.title}</h2>
            <div className="mt-1.5 flex flex-wrap items-center gap-2 text-xs text-fg-4">
              <span className="flex min-w-0 items-center gap-1 font-mono text-[11px] text-fg-5">
                <GitPullRequest className="h-3.5 w-3.5 shrink-0" />
                <span className="truncate">
                  {pr.headBranch} → {pr.baseBranch}
                </span>
              </span>
              {pr.authorLogin && (
                <span className="flex items-center gap-1.5">
                  {pr.authorAvatar && <img src={pr.authorAvatar} alt="" className="h-4 w-4 rounded-full" />}
                  {pr.authorLogin}
                </span>
              )}
              {pr.mergedAt && <span className="text-status-running-fg">合并于 {relativeTime(pr.mergedAt)}</span>}
            </div>
          </div>
        </div>

        <div data-guide="pr-actions" className="flex shrink-0 flex-wrap items-center gap-2">
          {pr.htmlUrl && (
            <a
              href={pr.htmlUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="flex h-8 items-center gap-1.5 rounded-md border border-line px-2.5 font-mono text-xs text-fg-3 transition-colors hover:border-fg-5 hover:text-fg"
            >
              <ExternalLink className="h-3.5 w-3.5" />
              <span className="hidden sm:inline">源站</span>
            </a>
          )}
          {onEnterMatch && (
            <button
              type="button"
              onClick={onEnterMatch}
              className="flex h-8 items-center gap-1.5 rounded-md border border-strong px-2.5 text-xs text-fg-3 transition-colors hover:border-selected hover:text-link"
            >
              <Link2 className="h-3.5 w-3.5" />
              <span className="hidden sm:inline">关联 Issue</span>
            </button>
          )}
          {collaborators.length > 0 && (
            <div ref={assignMenuRef} className="relative">
              <button
                type="button"
                disabled={Boolean(assigningAgentId)}
                onClick={() => setAssignMenuOpen((v) => !v)}
                aria-expanded={assignMenuOpen}
                className="flex h-8 items-center gap-1.5 rounded-md border border-selected/45 bg-brand-tint px-2.5 text-xs font-medium text-selected transition-colors hover:border-selected/75 disabled:opacity-50"
              >
                {assigningAgentId ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Bot className="h-3.5 w-3.5" />}
                <span>指派审查</span>
                <ChevronDown className="h-3 w-3 opacity-70" />
              </button>
              {assignMenuOpen && (
                <div className="fs-popover absolute right-0 top-full z-30 mt-1.5 w-60 overflow-hidden rounded-xl py-1">
                  <div className="px-3 py-1 text-[10px] font-medium text-fg-5">选择协作者后台审查 PR #{pr.number}</div>
                  <div className="max-h-60 overflow-y-auto">
                    {collaborators.map((agent) => {
                      const av = agentAvatar(agent.name)
                      return (
                        <button
                          key={agent.id}
                          type="button"
                          disabled={Boolean(assigningAgentId)}
                          onClick={() => void handleAssignToAgent(agent, "review")}
                          className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs text-fg-2 transition-colors hover:bg-elevated disabled:opacity-50"
                        >
                          <span
                            className={clsx(
                              "flex h-5 w-5 shrink-0 items-center justify-center rounded font-mono text-[10px] font-semibold",
                              av.bg,
                              av.text,
                            )}
                          >
                            {av.initial}
                          </span>
                          <div className="min-w-0 flex-1">
                            <div className="truncate font-medium text-fg">{agent.name}</div>
                            {agent.description && (
                              <div className="truncate text-[10px] text-fg-5">{agent.description}</div>
                            )}
                          </div>
                        </button>
                      )
                    })}
                  </div>
                  <div className="my-1 border-t border-line" />
                  <button
                    type="button"
                    onClick={() => {
                      setAssignMenuOpen(false)
                      setAssignModalOpen(true)
                    }}
                    className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs text-link transition-colors hover:bg-elevated"
                  >
                    <Sparkles className="h-3.5 w-3.5" />
                    <span>附带补充说明派发…</span>
                  </button>
                </div>
              )}
            </div>
          )}
          {pr.state === "open" && (
            <>
              {pr.mergeable === "false" && (
                <button
                  type="button"
                  onClick={handleResolveConflict}
                  className="flex h-8 items-center gap-1.5 rounded-md border border-status-warning-border/40 px-2.5 text-xs font-medium text-status-warning-fg transition-colors hover:border-status-warning-border/75 hover:bg-status-warning-bg"
                >
                  <Wrench className="h-3.5 w-3.5" />
                  <span className="hidden sm:inline">解冲突</span>
                </button>
              )}
              <button
                type="button"
                disabled={merging || pr.mergeable === "false"}
                onClick={() => void handleMerge(false)}
                className="flex h-8 items-center gap-1.5 rounded-md border border-status-success-border/40 px-2.5 text-xs font-medium text-status-success-fg transition-colors hover:border-status-success-border/75 hover:bg-status-success-bg disabled:opacity-40"
              >
                <GitMerge className="h-3.5 w-3.5" />
                <span className="hidden sm:inline">合入</span>
              </button>
              {linkedIssues.some((i) => i.state === "open") && (
                <button
                  type="button"
                  disabled={merging || pr.mergeable === "false"}
                  onClick={() => void handleMerge(true)}
                  className="flex h-8 items-center gap-1.5 rounded-md bg-action-primary px-3 text-xs font-medium text-action-on-primary transition-colors hover:bg-action-primary-hover active:bg-action-primary-pressed disabled:opacity-40"
                >
                  <GitMerge className="h-3.5 w-3.5" />
                  <span className="hidden sm:inline">合入并关闭 Issues</span>
                </button>
              )}
            </>
          )}
          {onClose && (
            <button
              type="button"
              onClick={onClose}
              title="关闭详情"
              className="hidden h-8 w-8 items-center justify-center rounded-md border border-line text-fg-4 transition-colors hover:border-fg-5 hover:text-fg-2 md:flex"
            >
              <X className="h-4 w-4" />
            </button>
          )}
        </div>
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto max-w-3xl px-4 py-6 md:px-6">
          {linkedIssues.length > 0 && (
            <div className="mb-6 rounded-lg border border-line bg-elevated/30 px-4 py-3">
              <h3 className="mb-2 flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-fg-4">
                <CircleDot className="h-3.5 w-3.5" />
                关联 Issues ({linkedIssues.length})
              </h3>
              <div className="space-y-1.5">
                {linkedIssues.map((issue) => (
                  <div key={issue.id} className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => onNavigateToIssue?.(issue.id, issue.number)}
                      className="flex min-w-0 flex-1 items-center gap-2 rounded-md px-1 py-0.5 transition-colors hover:bg-elevated/60"
                    >
                      <span
                        className={clsx(
                          "shrink-0 rounded px-1.5 py-0.5 font-mono text-[10px] font-medium",
                          issue.state === "open"
                            ? "bg-status-success-bg text-status-success-fg"
                            : "bg-status-running-bg text-status-running-fg",
                        )}
                      >
                        #{issue.number}
                      </span>
                      <span className="min-w-0 flex-1 truncate text-left text-sm text-fg-2">{issue.title}</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleUnlink(issue.number)}
                      title="取消关联"
                      className="shrink-0 rounded p-0.5 text-fg-5 transition-colors hover:bg-status-error-bg hover:text-status-error-fg"
                    >
                      <XCircle className="h-3.5 w-3.5" />
                    </button>
                  </div>
                ))}
              </div>
            </div>
          )}

          {(pr.commitCount != null || pr.additions != null) && (
            <div className="mb-6 rounded-lg border border-line bg-elevated/30 px-4 py-3">
              <div className="flex flex-wrap items-center gap-3 text-xs text-fg-3">
                {pr.commitCount != null && (
                  <span className="flex items-center gap-1">
                    <GitCommit className="h-3.5 w-3.5 text-fg-5" />
                    <span className="font-medium">{pr.commitCount}</span> 次提交
                  </span>
                )}
                {pr.changedFilesCount != null && (
                  <span className="flex items-center gap-1">
                    <FileText className="h-3.5 w-3.5 text-fg-5" />
                    <span className="font-medium">{pr.changedFilesCount}</span> 个文件
                  </span>
                )}
                {pr.additions != null && (
                  <span className="flex items-center gap-1 text-status-success-fg">
                    <Plus className="h-3 w-3" />
                    <span className="font-mono font-medium">{pr.additions}</span>
                  </span>
                )}
                {pr.deletions != null && (
                  <span className="flex items-center gap-1 text-status-error-fg">
                    <Minus className="h-3 w-3" />
                    <span className="font-mono font-medium">{pr.deletions}</span>
                  </span>
                )}
              </div>

              {pr.diffStats && pr.diffStats.length > 0 && (
                <div className="mt-3 border-t border-line pt-3">
                  <button
                    type="button"
                    onClick={() => setFilesExpanded((v) => !v)}
                    className="flex w-full items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-fg-4 transition-colors hover:text-fg-2"
                  >
                    {filesExpanded ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
                    变更文件 ({pr.diffStats.length})
                  </button>
                  {filesExpanded && (
                    <div className="mt-2 space-y-0.5">
                      {pr.diffStats.map((f) => (
                        <div
                          key={f.filename}
                          className="flex items-center gap-2 rounded px-2 py-1 text-xs hover:bg-elevated/50"
                        >
                          <span
                            className={clsx(
                              "w-14 shrink-0 rounded px-1 py-0.5 text-center font-mono text-[10px] font-medium",
                              f.status === "added"
                                ? "bg-status-success-bg text-status-success-fg"
                                : f.status === "removed"
                                  ? "bg-status-error-bg text-status-error-fg"
                                  : "bg-status-info-bg text-status-info-fg",
                            )}
                          >
                            {f.status === "added"
                              ? "新增"
                              : f.status === "removed"
                                ? "删除"
                                : f.status === "renamed"
                                  ? "重命名"
                                  : "修改"}
                          </span>
                          <span className="min-w-0 flex-1 truncate font-mono text-fg-3" title={f.filename}>
                            {f.filename}
                          </span>
                          <span className="shrink-0 font-mono text-[11px] text-status-success-fg">+{f.additions}</span>
                          <span className="shrink-0 font-mono text-[11px] text-status-error-fg">-{f.deletions}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {pr.body ? (
            <div className="markdown-body leading-relaxed">
              <ReactMarkdown
                remarkPlugins={[remarkGfm]}
                rehypePlugins={[rehypeRaw, [rehypeHighlight, REHYPE_HIGHLIGHT_OPTIONS]]}
                components={{ pre: MarkdownPre, table: MarkdownTable }}
              >
                {pr.body}
              </ReactMarkdown>
            </div>
          ) : (
            <p className="py-10 text-center text-xs text-fg-4">该 PR 没有描述内容</p>
          )}

          {loadingComments ? (
            <p className="mt-8 text-center font-mono text-xs text-fg-4">加载评论…</p>
          ) : (
            comments.length > 0 && (
              <div className="mt-8 border-t border-line pt-6">
                <h3 className="mb-4 text-xs font-semibold uppercase tracking-wider text-fg-4">
                  评论 ({comments.length})
                </h3>
                <div className="space-y-3">
                  {comments.map((c) => (
                    <div key={c.id} className="fs-card rounded-xl px-4 py-3">
                      <div className="flex items-center gap-2">
                        <img src={c.user.avatar_url} alt={c.user.login} className="h-5 w-5 rounded-full" />
                        <span className="text-xs font-semibold text-fg">{c.user.login}</span>
                        <span className="text-[11px] text-fg-4">{fmtDate(c.created_at)}</span>
                      </div>
                      <div className="markdown-body mt-2.5 text-sm leading-relaxed text-fg-2">
                        <ReactMarkdown
                          remarkPlugins={[remarkGfm]}
                          rehypePlugins={[rehypeRaw, [rehypeHighlight, REHYPE_HIGHLIGHT_OPTIONS]]}
                          components={{ pre: MarkdownPre, table: MarkdownTable }}
                        >
                          {c.body}
                        </ReactMarkdown>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )
          )}
        </div>
      </div>
      <AssignTaskModal
        open={assignModalOpen}
        onClose={() => setAssignModalOpen(false)}
        defaultRepoId={activeRepoId}
        defaultInstruction={buildPrAssignPrompt(pr, comments, pr.mergeable === "false" ? "conflict" : "review")}
        onDispatched={async ({ repoId, sessionId }) => {
          await addSessionLink(repoId, sessionId, "pr", pr.id).catch(() => {})
          if (repoId === storeRepoId) void useSessionStore.getState().loadSessions(repoId)
        }}
      />
    </div>
  )
}
