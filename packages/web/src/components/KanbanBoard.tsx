import clsx from "clsx"
import {
  AlertTriangle,
  ArrowUpRight,
  Bot,
  CheckCircle2,
  ChevronRight,
  CircleDot,
  GitPullRequest,
  Inbox,
  Loader2,
  Play,
  RotateCcw,
} from "lucide-react"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useNavigate } from "react-router-dom"
import type { BoardCard, BoardColumn, BoardCounts, BoardResponse } from "../lib/api-client"
import * as api from "../lib/api-client"
import { relativeTime } from "../lib/date-utils"
import { eventTransport } from "../lib/event-transport"
import { isCollaboratorAgent, useCustomAgentStore } from "../stores/custom-agent-store"
import { useInboxStore } from "../stores/inbox-store"
import { usePeerStore } from "../stores/peer-store"
import { useToastStore } from "../stores/toast-store"
import { AgentBadge } from "./AgentBadge"
import { AssignTaskModal } from "./AssignTaskModal"
import { PeerBadge } from "./PeerBadge"
import { ConfirmDialog, CountBadge } from "./ui"

interface ColumnMeta {
  key: BoardColumn
  title: string
  subtitle: string
  dotClass: string
  accentBorder: string
}

const COLUMNS: ColumnMeta[] = [
  {
    key: "backlog",
    title: "待指派",
    subtitle: "未分配或等待启动",
    dotClass: "bg-fg-4",
    accentBorder: "border-fg-5/40",
  },
  {
    key: "in_progress",
    title: "执行中",
    subtitle: "Agent 推进 · 待确认置顶",
    dotClass: "bg-status-running-solid",
    accentBorder: "border-status-running-border/55",
  },
  {
    key: "in_review",
    title: "待审核",
    subtitle: "已提交关联 PR",
    dotClass: "bg-status-info-solid",
    accentBorder: "border-status-info-border/55",
  },
  {
    key: "done",
    title: "已完成",
    subtitle: "已合入或关闭",
    dotClass: "bg-status-success-solid",
    accentBorder: "border-status-success-border/55",
  },
]

function shortRepo(name: string): string {
  const idx = name.lastIndexOf("/")
  return idx >= 0 ? name.slice(idx + 1) : name
}

function dropHintText(from: BoardColumn, to: BoardColumn): string | null {
  if (from === to) return null
  if (from === "backlog" && to === "in_progress") return "松开以指派协作者开始执行"
  if (from === "in_review" && to === "in_progress") return "松开以唤醒协作者继续迭代"
  if (from === "done" && to === "in_progress") return "松开以重新打开并派发任务"
  if (to === "done") return "松开以关闭此 Issue"
  if (from === "done" && to === "backlog") return "松开以重新打开此 Issue"
  if (to === "in_review") return "提交并关联 PR 后会自动流转至待审核"
  return null
}

function buildIssueAssignInstruction(card: BoardCard, mode: "start" | "followup"): string {
  if (mode === "followup") {
    const openPr = card.linkedPrs.find((p) => p.state === "open")
    return openPr
      ? `请基于 Issue #${card.number}（${card.title}）与当前 PR #${openPr.number} 继续迭代修改：`
      : `请继续推进 Issue #${card.number}：${card.title}`
  }
  return `请分析并实现 Issue #${card.number}：${card.title}`
}

function buildPrReviewInstruction(card: BoardCard): string {
  const openPr = card.linkedPrs.find((p) => p.state === "open") ?? card.linkedPrs[0]
  if (!openPr) return `请审查 Issue #${card.number} 的最新改动：${card.title}`
  return `请审查 PR #${openPr.number}（关联 Issue #${card.number} ${card.title}）：${openPr.title}。重点检查逻辑正确性、边界条件与潜在风险。`
}

interface PendingAssignState {
  repoId: string
  issueId?: string | null
  linkPrId?: string | null
  defaultAgentId?: string | null
  defaultInstruction: string
  reopenIssueNumber?: number | null
}

export interface KanbanBoardProps {
  repoId?: string | null
  agentId?: string | null
  query?: string
  agentOnly?: boolean
  refreshKey?: number
  onCountsChange?: (counts: BoardCounts) => void
}

export function KanbanBoard({
  repoId = null,
  agentId = null,
  query = "",
  agentOnly = false,
  refreshKey = 0,
  onCountsChange,
}: KanbanBoardProps) {
  const navigate = useNavigate()
  const addToast = useToastStore((s) => s.addToast)
  const collaborators = useCustomAgentStore((s) => s.agents)
  const peerScope = usePeerStore((s) => s.peerScope)
  const hasCollaborators = useMemo(() => collaborators.some(isCollaboratorAgent), [collaborators])

  const [board, setBoard] = useState<BoardResponse | null>(null)
  const [loading, setLoading] = useState(true)
  const [doneCollapsed, setDoneCollapsed] = useState(false)

  // Drag & Drop state
  const [draggingCard, setDraggingCard] = useState<BoardCard | null>(null)
  const [dragOverCol, setDragOverCol] = useState<BoardColumn | null>(null)

  // Modal / Dialog states triggered by card buttons or DnD
  const [pendingAssign, setPendingAssign] = useState<PendingAssignState | null>(null)
  const [pendingCloseCard, setPendingCloseCard] = useState<BoardCard | null>(null)
  const [closingIssue, setClosingIssue] = useState(false)

  const versionRef = useRef(0)

  const loadBoard = useCallback(
    async (silent = false) => {
      const ver = ++versionRef.current
      if (!silent) setLoading(true)
      try {
        const res = await api.getBoard({
          repoId,
          agentId,
          q: query,
          agentOnly,
        })
        if (ver !== versionRef.current) return
        setBoard(res)
        onCountsChange?.(res.counts)
      } catch (err) {
        if (ver !== versionRef.current) return
        if (!silent) {
          addToast(err instanceof Error ? err.message : "加载任务看板失败", "error")
        }
      } finally {
        if (ver === versionRef.current) setLoading(false)
      }
    },
    [repoId, agentId, query, agentOnly, onCountsChange, addToast],
  )

  useEffect(() => {
    void loadBoard(false)
  }, [loadBoard, refreshKey, peerScope])

  // Real-time auto-flow: subscribe to global inbox/session event stream and silently refresh board
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null
    const schedule = () => {
      if (timer) clearTimeout(timer)
      timer = setTimeout(() => {
        void loadBoard(true)
      }, 320)
    }
    const unsub = eventTransport.subscribe(
      { kind: "inbox" },
      {
        onEvent: (eventName) => {
          if (eventName === "inbox.changed") schedule()
        },
        onReconnect: () => schedule(),
      },
    )
    return () => {
      if (timer) clearTimeout(timer)
      unsub()
    }
  }, [loadBoard])

  const openSessionInInbox = useCallback(
    (card: BoardCard) => {
      if (!card.latestSessionId) {
        navigate(`/dev/issues?id=${encodeURIComponent(card.issueId)}&repo=${encodeURIComponent(card.repoId)}`)
        return
      }
      navigate("/inbox")
      void useInboxStore.getState().openSessionDirectly({
        sessionId: card.latestSessionId,
        repoId: card.repoId,
        repoName: card.repoName,
        title: card.latestSessionTitle ?? `#${card.number} ${card.title}`,
        agent: card.activeAgent?.name ?? null,
        customAgentId: card.activeAgent?.id ?? null,
        customAgentName: card.activeAgent?.name ?? null,
        issueId: card.issueId,
        liveStatus: card.liveStatus ?? undefined,
      })
    },
    [navigate],
  )

  const handleReopenIssue = useCallback(
    async (card: BoardCard) => {
      try {
        await api.updateIssue(card.repoId, card.number, { state: "open" })
        addToast(`已重新打开 #${card.number}`, "success")
        void loadBoard(true)
      } catch (err) {
        addToast(err instanceof Error ? err.message : "重新打开 Issue 失败", "error")
      }
    },
    [addToast, loadBoard],
  )

  const handleConfirmClose = useCallback(async () => {
    if (!pendingCloseCard || closingIssue) return
    setClosingIssue(true)
    try {
      await api.updateIssue(pendingCloseCard.repoId, pendingCloseCard.number, { state: "closed" })
      addToast(`已关闭 Issue #${pendingCloseCard.number}`, "success")
      setPendingCloseCard(null)
      void loadBoard(true)
    } catch (err) {
      addToast(err instanceof Error ? err.message : "关闭 Issue 失败", "error")
    } finally {
      setClosingIssue(false)
    }
  }, [pendingCloseCard, closingIssue, addToast, loadBoard])

  const handleDropOnColumn = useCallback(
    (targetCol: BoardColumn) => {
      const card = draggingCard
      setDraggingCard(null)
      setDragOverCol(null)
      if (!card || card.column === targetCol) return

      if (targetCol === "in_progress") {
        if (!hasCollaborators) {
          addToast("尚未配置全局协作者，请先前往 Agents 页面创建", "warning")
          return
        }
        setPendingAssign({
          repoId: card.repoId,
          issueId: card.issueId,
          defaultAgentId: card.activeAgent?.id ?? null,
          defaultInstruction: buildIssueAssignInstruction(card, card.column === "in_review" ? "followup" : "start"),
          reopenIssueNumber: card.state === "closed" ? card.number : null,
        })
        return
      }

      if (targetCol === "done") {
        if (card.state === "closed") return
        setPendingCloseCard(card)
        return
      }

      if (targetCol === "backlog" && card.column === "done") {
        void handleReopenIssue(card)
        return
      }

      if (targetCol === "in_review") {
        addToast("提交并关联 PR 后，卡片将自动流转至「待审核」", "info")
        return
      }

      addToast("任务状态由运行中的会话与 PR 自动同步", "info")
    },
    [draggingCard, hasCollaborators, addToast, handleReopenIssue],
  )

  if (loading && !board) {
    return (
      <div className="flex flex-1 items-center justify-center py-20">
        <Loader2 className="h-5 w-5 animate-spin text-fg-5" />
      </div>
    )
  }

  const columnsData = board?.columns ?? { backlog: [], in_progress: [], in_review: [], done: [] }
  const countsData = board?.counts ?? {
    backlog: 0,
    in_progress: 0,
    in_review: 0,
    done: 0,
    needsAction: 0,
    running: 0,
    total: 0,
  }
  const showRepoBadge = !repoId

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-base">
      <div className="flex min-h-0 flex-1 gap-3 overflow-x-auto p-3 md:p-4">
        {COLUMNS.map((col) => {
          const cards = columnsData[col.key]
          const totalCount = countsData[col.key]
          const isDone = col.key === "done"
          const isCollapsed = isDone && doneCollapsed
          const isDropTarget = draggingCard !== null && dragOverCol === col.key && draggingCard.column !== col.key
          const hint = draggingCard ? dropHintText(draggingCard.column, col.key) : null

          if (isCollapsed) {
            return (
              <div
                key={col.key}
                onDragOver={(e) => {
                  e.preventDefault()
                  if (dragOverCol !== col.key) setDragOverCol(col.key)
                }}
                onDragLeave={() => setDragOverCol((cur) => (cur === col.key ? null : cur))}
                onDrop={(e) => {
                  e.preventDefault()
                  handleDropOnColumn(col.key)
                }}
                className={clsx(
                  "flex w-12 shrink-0 flex-col items-center rounded-xl border bg-surface/60 py-3 transition-colors",
                  isDropTarget ? "border-status-success-border bg-status-success-bg" : "border-line",
                )}
              >
                <button
                  type="button"
                  onClick={() => setDoneCollapsed(false)}
                  title="展开已完成列"
                  className="flex flex-col items-center gap-2 text-fg-4 transition-colors hover:text-fg"
                >
                  <ChevronRight className="h-4 w-4 rotate-180" />
                  <span className={clsx("h-2 w-2 rounded-full", col.dotClass)} />
                  <span className="[writing-mode:vertical-rl] text-xs font-semibold tracking-wider">{col.title}</span>
                  <CountBadge count={totalCount} />
                </button>
              </div>
            )
          }

          return (
            <section
              key={col.key}
              aria-label={col.title}
              onDragOver={(e) => {
                e.preventDefault()
                if (dragOverCol !== col.key) setDragOverCol(col.key)
              }}
              onDragLeave={(e) => {
                if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                  setDragOverCol((cur) => (cur === col.key ? null : cur))
                }
              }}
              onDrop={(e) => {
                e.preventDefault()
                handleDropOnColumn(col.key)
              }}
              className={clsx(
                "flex min-w-[292px] flex-1 flex-col overflow-hidden rounded-xl border bg-surface/55 transition-colors",
                isDropTarget ? clsx("bg-elevated/40 ring-1 ring-focus/40", col.accentBorder) : "border-line",
              )}
            >
              {/* Column Header */}
              <div className="flex shrink-0 items-center justify-between gap-2 border-b border-line/80 px-3 py-2.5">
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <span className={clsx("h-2 w-2 shrink-0 rounded-full", col.dotClass)} aria-hidden="true" />
                    <h3 className="truncate text-xs font-semibold text-fg">{col.title}</h3>
                    <CountBadge count={totalCount} highlight={col.key === "in_progress" && totalCount > 0} />
                    {col.key === "in_progress" && countsData.needsAction > 0 && (
                      <span className="rounded-full bg-status-warning-bg px-1.5 py-0.5 font-mono text-[10px] font-semibold text-status-warning-fg">
                        {countsData.needsAction} 待确认
                      </span>
                    )}
                  </div>
                  <p className="mt-0.5 truncate text-[10px] text-fg-5">{col.subtitle}</p>
                </div>

                {isDone && (
                  <button
                    type="button"
                    onClick={() => setDoneCollapsed(true)}
                    title="折叠已完成列"
                    className="rounded p-1 text-fg-5 transition-colors hover:bg-elevated hover:text-fg-2"
                  >
                    <ChevronRight className="h-3.5 w-3.5" />
                  </button>
                )}
              </div>

              {/* Drop action banner */}
              {isDropTarget && hint && (
                <div className="mx-2 mt-2 rounded-lg border border-dashed border-selected/55 bg-brand-tint px-2.5 py-1.5 text-center text-[11px] font-medium text-selected">
                  {hint}
                </div>
              )}

              {/* Column Cards */}
              <div className="min-h-0 flex-1 space-y-2 overflow-y-auto p-2">
                {cards.length === 0 ? (
                  <div className="flex flex-col items-center justify-center rounded-lg border border-dashed border-line/70 px-3 py-10 text-center">
                    <p className="text-xs text-fg-5">
                      {col.key === "backlog"
                        ? "暂无待指派 Issue"
                        : col.key === "in_progress"
                          ? "当前没有执行中的任务"
                          : col.key === "in_review"
                            ? "暂无待审核 PR"
                            : "近期无已完成任务"}
                    </p>
                  </div>
                ) : (
                  cards.map((card) => {
                    const isNeedsInput = card.attention === "needs_input"
                    const isErrored = card.attention === "error"
                    const isRunning = Boolean(
                      card.activeAgent?.running || card.liveStatus === "busy" || card.liveStatus === "retry",
                    )
                    const isBeingDragged = draggingCard?.issueId === card.issueId

                    return (
                      <article
                        key={card.issueId}
                        draggable
                        onDragStart={(e) => {
                          setDraggingCard(card)
                          e.dataTransfer.effectAllowed = "move"
                          e.dataTransfer.setData("text/plain", card.issueId)
                        }}
                        onDragEnd={() => {
                          setDraggingCard(null)
                          setDragOverCol(null)
                        }}
                        className={clsx(
                          "group flex flex-col gap-2 rounded-lg border bg-base p-3 shadow-2xs transition-all cursor-grab active:cursor-grabbing",
                          isNeedsInput
                            ? "border-status-warning-border/55 bg-status-warning-bg/40 hover:border-status-warning-border/80"
                            : isErrored
                              ? "border-status-error-border/55 bg-status-error-bg/40 hover:border-status-error-border/80"
                              : "border-line hover:border-line-hard hover:shadow-xs",
                          isBeingDragged && "opacity-45",
                        )}
                      >
                        {/* Needs-input / Error attention strip */}
                        {(isNeedsInput || isErrored) && (
                          <button
                            type="button"
                            onClick={() => openSessionInInbox(card)}
                            className={clsx(
                              "flex w-full items-center justify-between gap-1.5 rounded-md px-2 py-1 text-left text-[11px] font-medium transition-colors",
                              isNeedsInput
                                ? "bg-status-warning-bg text-status-warning-fg hover:opacity-90"
                                : "bg-status-error-bg text-status-error-fg hover:opacity-90",
                            )}
                          >
                            <span className="flex items-center gap-1.5 truncate">
                              <AlertTriangle className="h-3 w-3 shrink-0" />
                              <span>{isNeedsInput ? "需要你确认 / 审批" : "Agent 执行报错"}</span>
                            </span>
                            <span className="shrink-0 font-mono text-[10px]">去处理 →</span>
                          </button>
                        )}

                        {/* Top metadata: repo + peer + issue number + relative time */}
                        <div className="flex items-center gap-1.5 text-[11px]">
                          {showRepoBadge && (
                            <span className="max-w-[110px] truncate rounded bg-elevated px-1.5 py-0.5 font-mono text-[10px] text-fg-3">
                              {shortRepo(card.repoName)}
                            </span>
                          )}
                          <PeerBadge peerName={card.peerName} isLocal={card.isLocal} />
                          <span className="flex items-center gap-0.5 font-mono text-[10px] font-semibold text-fg-4">
                            {card.state === "closed" ? (
                              <CheckCircle2 className="h-3 w-3 text-status-running-fg" />
                            ) : (
                              <CircleDot className="h-3 w-3 text-status-success-fg" />
                            )}
                            #{card.number}
                          </span>
                          <span className="ml-auto shrink-0 font-mono text-[10px] text-fg-5">
                            {relativeTime(card.updatedAt)}
                          </span>
                        </div>

                        {/* Title (click opens Issue detail) */}
                        <button
                          type="button"
                          onClick={() =>
                            navigate(
                              `/dev/issues?id=${encodeURIComponent(card.issueId)}&repo=${encodeURIComponent(card.repoId)}`,
                            )
                          }
                          className="line-clamp-2 text-left text-xs font-medium leading-snug text-fg transition-colors hover:text-link"
                        >
                          {card.title}
                        </button>

                        {/* Labels */}
                        {card.labels.length > 0 && (
                          <div className="flex flex-wrap gap-1">
                            {card.labels.slice(0, 3).map((l) => (
                              <span
                                key={l.id}
                                className="max-w-[120px] truncate rounded px-1.5 py-0.5 text-[10px] font-medium"
                                style={{ backgroundColor: `#${l.color}20`, color: `#${l.color}` }}
                              >
                                {l.name}
                              </span>
                            ))}
                            {card.labels.length > 3 && (
                              <span className="font-mono text-[10px] text-fg-5">+{card.labels.length - 3}</span>
                            )}
                          </div>
                        )}

                        {/* Linked PRs */}
                        {card.linkedPrs.length > 0 && (
                          <div className="flex flex-wrap gap-1">
                            {card.linkedPrs.slice(0, 2).map((pr) => {
                              const isMerged = pr.state === "merged" || pr.mergedAt != null
                              const hasConflict = pr.state === "open" && pr.mergeable === "false"
                              return (
                                <button
                                  key={pr.id}
                                  type="button"
                                  onClick={() =>
                                    navigate(
                                      `/dev/pulls?id=${encodeURIComponent(pr.id)}&repo=${encodeURIComponent(card.repoId)}`,
                                    )
                                  }
                                  title={pr.title}
                                  className={clsx(
                                    "inline-flex max-w-full items-center gap-1 rounded-md border px-1.5 py-0.5 font-mono text-[10px] transition-colors",
                                    hasConflict
                                      ? "border-status-error-border/45 bg-status-error-bg text-status-error-fg hover:border-status-error-border/75"
                                      : isMerged
                                        ? "border-status-running-border/45 bg-status-running-bg text-status-running-fg hover:border-status-running-border/75"
                                        : pr.state === "open"
                                          ? "border-status-success-border/45 bg-status-success-bg text-status-success-fg hover:border-status-success-border/75"
                                          : "border-line bg-surface text-fg-4 hover:text-fg",
                                  )}
                                >
                                  <GitPullRequest className="h-3 w-3 shrink-0" />
                                  <span>PR #{pr.number}</span>
                                  {pr.draft === 1 && <span className="opacity-75">Draft</span>}
                                  {hasConflict && <span>冲突</span>}
                                  {isMerged && <span>已合入</span>}
                                </button>
                              )
                            })}
                          </div>
                        )}

                        {/* Footer: Agent badge + contextual quick action */}
                        <div className="flex items-center justify-between gap-2 border-t border-line/60 pt-2">
                          <div className="min-w-0 flex-1">
                            {card.activeAgent ? (
                              <AgentBadge
                                name={card.activeAgent.name}
                                agentId={card.activeAgent.id}
                                size="xs"
                                running={isRunning}
                              />
                            ) : (
                              <span className="font-mono text-[10px] text-fg-5">未指派协作者</span>
                            )}
                          </div>

                          <div className="flex shrink-0 items-center gap-1">
                            {col.key === "backlog" && hasCollaborators && (
                              <button
                                type="button"
                                onClick={() =>
                                  setPendingAssign({
                                    repoId: card.repoId,
                                    issueId: card.issueId,
                                    defaultInstruction: buildIssueAssignInstruction(card, "start"),
                                  })
                                }
                                className="inline-flex items-center gap-1 rounded-md border border-selected/45 bg-brand-tint px-2 py-0.5 text-[11px] font-medium text-selected transition-colors hover:border-selected/75"
                              >
                                <Play className="h-2.5 w-2.5 fill-current" />
                                派活
                              </button>
                            )}

                            {col.key === "in_progress" && card.latestSessionId && (
                              <button
                                type="button"
                                onClick={() => openSessionInInbox(card)}
                                className="inline-flex items-center gap-1 rounded-md border border-line bg-surface px-2 py-0.5 text-[11px] text-fg-3 transition-colors hover:border-selected/50 hover:text-link"
                              >
                                <Inbox className="h-3 w-3" />
                                <span>会话</span>
                              </button>
                            )}

                            {col.key === "in_review" && hasCollaborators && (
                              <button
                                type="button"
                                onClick={() => {
                                  const openPr = card.linkedPrs.find((p) => p.state === "open") ?? card.linkedPrs[0]
                                  setPendingAssign({
                                    repoId: card.repoId,
                                    issueId: card.issueId,
                                    linkPrId: openPr?.id ?? null,
                                    defaultInstruction: buildPrReviewInstruction(card),
                                  })
                                }}
                                className="inline-flex items-center gap-1 rounded-md border border-status-running-border/45 bg-status-running-bg px-2 py-0.5 text-[11px] font-medium text-status-running-fg transition-colors hover:border-status-running-border/75"
                              >
                                <Bot className="h-3 w-3" />
                                审查
                              </button>
                            )}

                            {col.key === "done" && card.state === "closed" && (
                              <button
                                type="button"
                                onClick={() => void handleReopenIssue(card)}
                                title="重新打开 Issue"
                                className="inline-flex items-center gap-1 rounded-md border border-line bg-surface px-2 py-0.5 text-[11px] text-fg-4 transition-colors hover:border-fg-5 hover:text-fg-2"
                              >
                                <RotateCcw className="h-2.5 w-2.5" />
                                重开
                              </button>
                            )}

                            {col.key !== "done" && card.latestSessionId && col.key !== "in_progress" && (
                              <button
                                type="button"
                                onClick={() => openSessionInInbox(card)}
                                title="查看关联会话"
                                className="rounded p-1 text-fg-5 transition-colors hover:bg-elevated hover:text-fg-2"
                              >
                                <ArrowUpRight className="h-3 w-3" />
                              </button>
                            )}
                          </div>
                        </div>
                      </article>
                    )
                  })
                )}
              </div>
            </section>
          )
        })}
      </div>

      {/* Assign / Follow-up / Review modal */}
      <AssignTaskModal
        open={Boolean(pendingAssign)}
        onClose={() => setPendingAssign(null)}
        defaultRepoId={pendingAssign?.repoId ?? repoId}
        defaultAgentId={pendingAssign?.defaultAgentId}
        issueId={pendingAssign?.issueId}
        defaultInstruction={pendingAssign?.defaultInstruction ?? ""}
        onDispatched={async ({ repoId: dispatchedRepoId, sessionId }) => {
          if (pendingAssign?.reopenIssueNumber != null) {
            await api.updateIssue(dispatchedRepoId, pendingAssign.reopenIssueNumber, { state: "open" }).catch(() => {})
          }
          if (pendingAssign?.linkPrId) {
            await api.addSessionLink(dispatchedRepoId, sessionId, "pr", pendingAssign.linkPrId).catch(() => {})
          }
          void loadBoard(true)
        }}
      />

      {/* Confirm close Issue when dragged into Done */}
      <ConfirmDialog
        open={Boolean(pendingCloseCard)}
        title={`关闭 Issue #${pendingCloseCard?.number ?? ""}？`}
        description={
          pendingCloseCard
            ? `将远程同步关闭「${pendingCloseCard.title}」（${shortRepo(pendingCloseCard.repoName)}），并归入已完成列。`
            : ""
        }
        confirmLabel="确认关闭"
        loading={closingIssue}
        onConfirm={handleConfirmClose}
        onCancel={() => setPendingCloseCard(null)}
      />
    </div>
  )
}
