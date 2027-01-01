import clsx from "clsx"
import {
  ChevronDown,
  ChevronLeft,
  CircleDot,
  ExternalLink,
  Flag,
  GitBranch,
  Loader2,
  PanelRight,
  Play,
  Send,
  X,
  XCircle,
} from "lucide-react"
import { useEffect, useMemo, useRef, useState } from "react"
import ReactMarkdown from "react-markdown"
import { useNavigate } from "react-router-dom"
import rehypeHighlight from "rehype-highlight"
import rehypeRaw from "rehype-raw"
import remarkGfm from "remark-gfm"
import type { CustomAgent } from "../lib/api-client"
import {
  createSession,
  type Issue,
  type IssueComment,
  listIssueComments,
  type Milestone,
  updateIssue as updateIssueApi,
} from "../lib/api-client"
import { agentAvatar } from "../lib/constants"
import { fmtDate } from "../lib/date-utils"
import { isCollaboratorAgent, useCustomAgentStore } from "../stores/custom-agent-store"
import { useInboxStore } from "../stores/inbox-store"
import { useIssueStore } from "../stores/issue-store"
import { selectActiveRepoName, useRepoStore } from "../stores/repo-store"
import { useSessionStore } from "../stores/session-store"
import { useToastStore } from "../stores/toast-store"
import { AssignTaskModal } from "./AssignTaskModal"
import { CommentComposer } from "./CommentComposer"
import { MarkdownTable } from "./MarkdownTable"
import { MarkdownPre, REHYPE_HIGHLIGHT_OPTIONS } from "./MermaidBlock"

export function IssueDetailPanel({
  issue,
  milestone,
  repoIdOverride,
  repoNameOverride,
  onIssueUpdated,
  onBack,
  onClose,
  onToggleSidebar,
}: {
  issue: Issue
  milestone?: Milestone
  repoIdOverride?: string | null
  repoNameOverride?: string | null
  onIssueUpdated?: (updated: Issue) => void
  onBack?: () => void
  onClose?: () => void
  onToggleSidebar?: () => void
}) {
  const navigate = useNavigate()
  const storeRepoId = useRepoStore((s) => s.activeRepoId)
  const storeRepoName = useRepoStore(selectActiveRepoName)
  const setActiveRepo = useRepoStore((s) => s.setActiveRepo)
  const activeRepoId = repoIdOverride !== undefined ? repoIdOverride : storeRepoId
  const repoName = repoNameOverride !== undefined ? repoNameOverride : storeRepoName
  const isCrossRepo = Boolean(repoIdOverride && repoIdOverride !== storeRepoId)
  const [comments, setComments] = useState<IssueComment[]>([])
  const [loadingComments, setLoadingComments] = useState(false)
  const [togglingState, setTogglingState] = useState(false)
  const [assignMenuOpen, setAssignMenuOpen] = useState(false)
  const [assigningAgentId, setAssigningAgentId] = useState<string | null>(null)
  const [assignModalOpen, setAssignModalOpen] = useState(false)
  const assignMenuRef = useRef<HTMLDivElement>(null)
  const updateIssueState = useIssueStore((s) => s.updateIssueState)
  const allAgents = useCustomAgentStore((s) => s.agents)
  const collaborators = useMemo(() => allAgents.filter(isCollaboratorAgent), [allAgents])

  useEffect(() => {
    if (!assignMenuOpen) return
    const handler = (e: MouseEvent) => {
      if (assignMenuRef.current && !assignMenuRef.current.contains(e.target as Node)) {
        setAssignMenuOpen(false)
      }
    }
    document.addEventListener("mousedown", handler)
    return () => document.removeEventListener("mousedown", handler)
  }, [assignMenuOpen])

  useEffect(() => {
    if (!activeRepoId) return
    setLoadingComments(true)
    listIssueComments(activeRepoId, issue.number)
      .then(setComments)
      .catch(() => setComments([]))
      .finally(() => setLoadingComments(false))
  }, [activeRepoId, issue.number])

  const handleStart = () => {
    if (activeRepoId && activeRepoId !== storeRepoId) setActiveRepo(activeRepoId)
    useIssueStore.getState().setSelectedIssue(issue.id)
    useSessionStore.setState({ activeSessionId: null })
    if (repoName) navigate(`/${encodeURIComponent(repoName)}/run`)
  }

  const handleDirectAssign = async (agent: CustomAgent) => {
    if (!activeRepoId || assigningAgentId) return
    setAssigningAgentId(agent.id)
    setAssignMenuOpen(false)
    try {
      await createSession(
        activeRepoId,
        `请处理 Issue #${issue.number}: ${issue.title}`,
        undefined,
        undefined,
        agent.variant ?? undefined,
        issue.id,
        agent.id,
        undefined,
        undefined,
        agent.runtimeType ?? undefined,
      )
      useToastStore.getState().addToast(`已指派 #${issue.number} 给 ${agent.name} 后台执行`, "success")
      if (!isCrossRepo) void useSessionStore.getState().loadSessions(activeRepoId)
      void useInboxStore.getState().loadInbox({ silent: true })
    } catch (err) {
      useToastStore.getState().addToast(err instanceof Error ? err.message : `指派给 ${agent.name} 失败`, "error")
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
                  issue.state === "open"
                    ? "bg-status-success-bg text-status-success-fg"
                    : "bg-status-running-bg text-status-running-fg",
                )}
              >
                #{issue.number} {issue.state}
              </span>
              {issue.labels?.map((l) => (
                <span
                  key={l.id}
                  className="shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium"
                  style={{
                    backgroundColor: `#${l.color}20`,
                    color: `#${l.color}`,
                  }}
                >
                  {l.name}
                </span>
              ))}
              {milestone && (
                <span className="flex shrink-0 items-center gap-1 rounded bg-status-running-bg px-1.5 py-0.5 text-[10px] font-medium text-status-running-fg">
                  <Flag className="h-2.5 w-2.5" />
                  {milestone.title}
                </span>
              )}
            </div>
            <h2 className="mt-1 text-base font-semibold text-fg">{issue.title}</h2>
            {(issue.authorLogin || (issue.assignees && issue.assignees.length > 0)) && (
              <div className="mt-1.5 flex flex-wrap items-center gap-2 text-xs text-fg-4">
                {issue.authorLogin && (
                  <span className="flex items-center gap-1.5">
                    {issue.authorAvatar && <img src={issue.authorAvatar} alt="" className="h-4 w-4 rounded-full" />}
                    {issue.authorLogin}
                  </span>
                )}
                {issue.assignees && issue.assignees.length > 0 && (
                  <span className="flex items-center gap-1">
                    <span className="text-fg-5">→</span>
                    <span className="flex items-center -space-x-1">
                      {issue.assignees.map((a) => (
                        <img
                          key={a.login}
                          src={a.avatar_url}
                          alt={a.login}
                          title={a.login}
                          className="h-4 w-4 rounded-full ring-1 ring-surface"
                        />
                      ))}
                    </span>
                    <span className="text-fg-4">{issue.assignees.map((a) => a.login).join(", ")}</span>
                  </span>
                )}
              </div>
            )}
          </div>
        </div>

        <div data-guide="issue-actions" className="flex shrink-0 flex-wrap items-center gap-2">
          {issue.htmlUrl && (
            <a
              href={issue.htmlUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="flex h-8 items-center gap-1.5 rounded-md border border-line px-2.5 font-mono text-xs text-fg-3 transition-colors hover:border-fg-5 hover:text-fg"
            >
              <ExternalLink className="h-3.5 w-3.5" />
              <span className="hidden sm:inline">源站</span>
            </a>
          )}
          {!isCrossRepo && repoName && (
            <button
              type="button"
              onClick={() => {
                useIssueStore.getState().enterMatchMode(issue.id)
                useSessionStore.setState({ activeSessionId: null })
                navigate(`/${encodeURIComponent(repoName)}/run`)
              }}
              className="flex h-8 items-center gap-1.5 rounded-md border border-strong px-2.5 text-xs text-fg-3 transition-colors hover:border-selected hover:text-link"
            >
              <GitBranch className="h-3.5 w-3.5" />
              <span className="hidden sm:inline">匹配子任务</span>
            </button>
          )}
          <button
            type="button"
            disabled={togglingState}
            onClick={async () => {
              if (!activeRepoId) return
              setTogglingState(true)
              const nextState = issue.state === "open" ? "closed" : "open"
              try {
                if (isCrossRepo) {
                  const updated = await updateIssueApi(activeRepoId, issue.number, { state: nextState })
                  onIssueUpdated?.(updated)
                } else {
                  await updateIssueState(activeRepoId, issue.number, nextState)
                  onIssueUpdated?.({ ...issue, state: nextState })
                }
              } catch (err) {
                useToastStore.getState().addToast(err instanceof Error ? err.message : "更新 Issue 状态失败", "error")
              } finally {
                setTogglingState(false)
              }
            }}
            className={clsx(
              "flex h-8 items-center gap-1.5 rounded-md border px-2.5 text-xs font-medium transition-colors disabled:opacity-40",
              issue.state === "open"
                ? "border-status-error-border/40 text-status-error-fg hover:border-status-error-border/75 hover:bg-status-error-bg"
                : "border-status-success-border/40 text-status-success-fg hover:border-status-success-border/75 hover:bg-status-success-bg",
            )}
          >
            {issue.state === "open" ? (
              <>
                <XCircle className="h-3.5 w-3.5" />
                <span className="hidden sm:inline">关闭</span>
              </>
            ) : (
              <>
                <CircleDot className="h-3.5 w-3.5" />
                <span className="hidden sm:inline">重新打开</span>
              </>
            )}
          </button>
          <div ref={assignMenuRef} className="relative">
            {collaborators.length > 0 ? (
              <button
                type="button"
                disabled={assigningAgentId !== null}
                onClick={() => setAssignMenuOpen((v) => !v)}
                className="flex h-8 items-center gap-1.5 rounded-lg bg-action-primary px-3 text-xs font-medium text-action-on-primary shadow-xs transition-all duration-150 hover:bg-action-primary-hover active:bg-action-primary-pressed active:scale-[0.98] disabled:opacity-50"
              >
                {assigningAgentId ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Send className="h-3.5 w-3.5" />}
                <span className="hidden sm:inline">指派给 Agent</span>
                <ChevronDown className={clsx("h-3 w-3 transition-transform", assignMenuOpen && "rotate-180")} />
              </button>
            ) : (
              <button
                type="button"
                onClick={handleStart}
                className="flex h-8 items-center gap-1.5 rounded-lg bg-action-primary px-3 text-xs font-medium text-action-on-primary shadow-xs transition-all duration-150 hover:bg-action-primary-hover active:bg-action-primary-pressed active:scale-[0.98]"
              >
                <Play className="h-3.5 w-3.5 fill-current" />
                <span className="hidden sm:inline">新建任务</span>
              </button>
            )}

            {assignMenuOpen && (
              <div className="fs-popover absolute right-0 top-full z-40 mt-1.5 w-60 overflow-hidden rounded-xl">
                <div className="border-b border-line px-3 py-1.5 text-[10px] font-medium uppercase tracking-wider text-fg-5">
                  直接后台指派
                </div>
                <div className="max-h-56 overflow-y-auto py-1">
                  {collaborators.map((ag) => {
                    const av = agentAvatar(ag.name)
                    return (
                      <button
                        key={ag.id}
                        type="button"
                        onClick={() => void handleDirectAssign(ag)}
                        className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs text-fg-2 transition-colors hover:bg-elevated hover:text-fg"
                      >
                        <span
                          className={clsx(
                            "flex h-5 w-5 shrink-0 items-center justify-center rounded-md font-mono text-[10px] font-semibold",
                            av.bg,
                            av.text,
                          )}
                        >
                          {av.initial}
                        </span>
                        <span className="min-w-0 flex-1 truncate font-medium">{ag.name}</span>
                        {ag.runtimeType && (
                          <span className="shrink-0 font-mono text-[9px] text-fg-5">{ag.runtimeType}</span>
                        )}
                      </button>
                    )
                  })}
                </div>
                <div className="border-t border-line py-1">
                  <button
                    type="button"
                    onClick={() => {
                      setAssignMenuOpen(false)
                      setAssignModalOpen(true)
                    }}
                    className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs text-fg-3 transition-colors hover:bg-elevated hover:text-fg"
                  >
                    <Send className="h-3 w-3 text-fg-4" />
                    <span>附带补充说明派发…</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setAssignMenuOpen(false)
                      handleStart()
                    }}
                    className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs text-fg-3 transition-colors hover:bg-elevated hover:text-fg"
                  >
                    <Play className="h-3 w-3 text-fg-4" />
                    <span>去运行面板新建</span>
                  </button>
                </div>
              </div>
            )}
          </div>
          {onToggleSidebar && (
            <button
              type="button"
              onClick={onToggleSidebar}
              title="面板"
              className="flex h-8 w-8 items-center justify-center rounded-md border border-line text-fg-4 transition-colors hover:border-fg-5 hover:text-fg-2"
            >
              <PanelRight className="h-4 w-4" />
            </button>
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
          {issue.body ? (
            <div className="markdown-body leading-relaxed">
              <ReactMarkdown
                remarkPlugins={[remarkGfm]}
                rehypePlugins={[rehypeRaw, [rehypeHighlight, REHYPE_HIGHLIGHT_OPTIONS]]}
                components={{ pre: MarkdownPre, table: MarkdownTable }}
              >
                {issue.body}
              </ReactMarkdown>
            </div>
          ) : (
            <p className="py-10 text-center text-xs text-fg-4">该 Issue 没有描述内容</p>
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

          {activeRepoId && (
            <CommentComposer
              key={issue.id}
              repoId={activeRepoId}
              issueNumber={issue.number}
              onPublished={(comment) => setComments((prev) => [...prev, comment])}
            />
          )}
        </div>
      </div>
      <AssignTaskModal
        open={assignModalOpen}
        onClose={() => setAssignModalOpen(false)}
        defaultRepoId={activeRepoId}
        issueId={issue.id}
        defaultInstruction={`请处理 Issue #${issue.number}: ${issue.title}`}
        onDispatched={() => {
          if (activeRepoId) void useSessionStore.getState().loadSessions(activeRepoId)
        }}
      />
    </div>
  )
}
