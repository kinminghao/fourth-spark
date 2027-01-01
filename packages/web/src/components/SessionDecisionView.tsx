import clsx from "clsx"
import {
  AlertTriangle,
  ArrowUpRight,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  CircleDot,
  FileCode2,
  GitPullRequest,
  Layers,
  Loader2,
  MessageSquarePlus,
  Paperclip,
  Pause,
  Play,
  RefreshCw,
  RotateCcw,
  Square,
  Terminal,
  Volume2,
  X,
  XCircle,
} from "lucide-react"
import { useCallback, useEffect, useMemo, useState } from "react"
import { useSpeechPlayback } from "../hooks/use-speech-playback"
import type { Message, MessagePart, Session, SessionFileDiff, SessionLinks, Todo } from "../lib/api-client"
import { getSessionFileDiff } from "../lib/api-client"
import { relativeTime } from "../lib/date-utils"
import {
  type ChangedFileItem,
  type DecisionSnapshot,
  deriveDecisionSnapshot,
  type ExecutionTurn,
} from "../lib/decision-summary"
import type { MarkdownFileContext, PreviewFileInfo } from "../lib/markdown-links"
import { extractSpeakableMessageText } from "../lib/speech/speakable-text"
import { useReviewCommentStore } from "../stores/review-comment-store"
import { PreviewableImage } from "./Attachments"
import { MarkdownContent } from "./MarkdownContent"
import { QuestionPanel } from "./QuestionPanel"
import { ToolCallPanel } from "./ToolCallPanel"

export interface SessionDecisionViewProps {
  session?: Session | null
  repoId?: string
  sessionId?: string
  useDirectQuestionApi?: boolean
  messages: readonly Message[]
  todos: readonly Todo[]
  sessionLinks?: SessionLinks
  projectRoot?: string | null
  status?: string
  outcome?: string
  errorReason?: string
  isStreaming?: boolean
  hasMoreMessages?: boolean
  loadingMore?: boolean
  onLoadMore?: () => void
  onOpenTranscript: (focusMessageId?: string) => void
  onContinue?: () => void
  onQuestionResolved?: () => void
  onNavigateIssue?: (issueId: string) => void
  onNavigatePr?: (prId: string) => void
  onOpenTodoPanel?: () => void
  onPreviewFile?: (info: PreviewFileInfo) => void
  /** Enables paragraph-level inline commenting on the currently displayed delivery (Inbox only). */
  enableParagraphComments?: boolean
  /** Optional header actions slot (e.g. Archive / Snooze triage bar in future Inbox view). */
  headerActions?: React.ReactNode
}

function DeliverySpeechButton({ messageId, text, disabled }: { messageId: string; text: string; disabled?: boolean }) {
  const { supported, playing, paused, play, pause, resume, stop } = useSpeechPlayback({
    ownerId: messageId,
    text,
    enabled: !disabled,
  })
  if (!supported || !text.trim()) return null

  if (playing || paused) {
    return (
      <div className="flex items-center gap-1">
        <button
          type="button"
          aria-label={paused ? "继续朗读" : "暂停朗读"}
          onClick={paused ? resume : pause}
          className="flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] text-status-success-fg transition-colors hover:bg-status-success-bg"
        >
          {paused ? <Play className="h-3 w-3 fill-current" /> : <Pause className="h-3 w-3 fill-current" />}
          <span>{paused ? "继续" : "暂停"}</span>
        </button>
        <button
          type="button"
          aria-label="停止朗读"
          onClick={stop}
          className="flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] text-status-success-fg transition-colors hover:bg-status-success-bg"
        >
          <Square className="h-3 w-3 fill-current" />
          <span>停止</span>
        </button>
      </div>
    )
  }

  return (
    <button
      type="button"
      aria-label="朗读回复"
      disabled={disabled}
      onClick={play}
      className={clsx(
        "flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] text-fg-4 transition-colors hover:bg-elevated hover:text-fg",
        disabled && "cursor-not-allowed opacity-40 hover:bg-transparent",
      )}
    >
      <Volume2 className="h-3 w-3" />
      <span>朗读</span>
    </button>
  )
}

function AttachmentItem({ part }: { part: MessagePart }) {
  if (!part.url) return null
  if (!part.mime?.startsWith("image/")) {
    return (
      <div className="flex items-center gap-1.5 font-mono text-xs text-fg-5">
        <Paperclip className="h-3 w-3 shrink-0" />
        <span>{part.filename ?? part.mime ?? "attachment"}</span>
      </div>
    )
  }
  return <PreviewableImage url={part.url} label={part.filename ?? "attachment"} className="max-h-72 object-contain" />
}

function InlineDiffBlock({
  filePath,
  diff,
  loading,
  error,
  onRefresh,
  onClose,
}: {
  filePath: string
  diff: SessionFileDiff | null
  loading: boolean
  error: string | null
  onRefresh: () => void
  onClose: () => void
}) {
  const lines = useMemo(() => (diff?.diff ? diff.diff.split("\n") : []), [diff?.diff])

  return (
    <div className="mt-2 overflow-hidden rounded-lg border border-line bg-term">
      <div className="flex items-center justify-between gap-2 border-b border-line bg-surface/80 px-3 py-1.5">
        <div className="flex min-w-0 items-center gap-2">
          <FileCode2 className="h-3.5 w-3.5 shrink-0 text-status-info-fg" />
          <span className="truncate font-mono text-[11px] font-medium text-fg-2">{filePath}</span>
          {diff && !diff.empty && (
            <span className="flex shrink-0 items-center gap-1 font-mono text-[10px] tabular-nums">
              {diff.additions > 0 && <span className="text-status-success-fg">+{diff.additions}</span>}
              {diff.deletions > 0 && <span className="text-status-error-fg">-{diff.deletions}</span>}
              {diff.untracked && (
                <span className="rounded bg-status-success-bg px-1 py-px text-[9px] text-status-success-fg">
                  新文件
                </span>
              )}
              {diff.truncated && (
                <span className="rounded bg-status-warning-bg px-1 py-px text-[9px] text-status-warning-fg">
                  已截断
                </span>
              )}
            </span>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            disabled={loading}
            onClick={onRefresh}
            title="刷新 Diff"
            aria-label="刷新 Diff"
            className="flex h-6 w-6 items-center justify-center rounded text-fg-5 transition-colors hover:bg-elevated hover:text-fg-2 disabled:opacity-40"
          >
            <RefreshCw className={clsx("h-3 w-3", loading && "animate-spin")} />
          </button>
          <button
            type="button"
            onClick={onClose}
            title="收起 Diff"
            aria-label="收起 Diff"
            className="flex h-6 w-6 items-center justify-center rounded text-fg-5 transition-colors hover:bg-elevated hover:text-fg-2"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {loading && !diff ? (
        <div className="flex items-center justify-center gap-2 py-6 font-mono text-xs text-fg-5">
          <Loader2 className="h-3.5 w-3.5 animate-spin" />
          <span>正在加载 Diff…</span>
        </div>
      ) : error ? (
        <div className="px-3 py-4 font-mono text-xs text-status-error-fg">{error}</div>
      ) : !diff || diff.empty || lines.length === 0 ? (
        <div className="px-3 py-4 font-mono text-xs text-fg-5">
          当前工作区暂无该文件的未提交差异（可能已提交、合入或被清理）。
        </div>
      ) : (
        <div className="max-h-80 overflow-auto py-1 font-mono text-[11px] leading-5">
          {lines.map((line, idx) => {
            const isMeta =
              line.startsWith("diff --git") ||
              line.startsWith("index ") ||
              line.startsWith("--- ") ||
              line.startsWith("+++ ")
            const isHunk = line.startsWith("@@")
            const isAdd = !isMeta && line.startsWith("+")
            const isDel = !isMeta && line.startsWith("-")
            return (
              <div
                key={`${idx}-${line.slice(0, 12)}`}
                className={clsx(
                  "whitespace-pre px-3",
                  isAdd && "bg-status-success-bg text-status-success-fg",
                  isDel && "bg-status-error-bg text-status-error-fg",
                  isHunk && "bg-status-info-bg text-status-info-fg",
                  isMeta && "text-fg-5",
                  !isAdd && !isDel && !isHunk && !isMeta && "text-fg-3",
                )}
              >
                {line || " "}
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}

function ChangedFilesSection({
  files,
  repoId,
  sessionId,
}: {
  files: ChangedFileItem[]
  repoId?: string
  sessionId?: string
}) {
  const [showAll, setShowAll] = useState(false)
  const [selectedPath, setSelectedPath] = useState<string | null>(null)
  const [diffCache, setDiffCache] = useState<Record<string, SessionFileDiff>>({})
  const [loadingPath, setLoadingPath] = useState<string | null>(null)
  const [errorPath, setErrorPath] = useState<Record<string, string>>({})

  useEffect(() => {
    setSelectedPath(null)
    setDiffCache({})
    setErrorPath({})
  }, [sessionId])

  const canInspectDiff = Boolean(repoId && sessionId)

  const fetchDiff = useCallback(
    async (file: ChangedFileItem) => {
      if (!repoId || !sessionId) return
      const key = file.displayPath
      setLoadingPath(key)
      setErrorPath((prev) => {
        if (!(key in prev)) return prev
        const next = { ...prev }
        delete next[key]
        return next
      })
      try {
        const res = await getSessionFileDiff(repoId, sessionId, file.displayPath)
        setDiffCache((prev) => ({ ...prev, [key]: res }))
      } catch (err) {
        setErrorPath((prev) => ({
          ...prev,
          [key]: err instanceof Error ? err.message : "加载文件 Diff 失败",
        }))
      } finally {
        setLoadingPath((cur) => (cur === key ? null : cur))
      }
    },
    [repoId, sessionId],
  )

  const handleToggleFile = (file: ChangedFileItem) => {
    if (!canInspectDiff) return
    const key = file.displayPath
    if (selectedPath === key) {
      setSelectedPath(null)
      return
    }
    setSelectedPath(key)
    if (!diffCache[key]) {
      void fetchDiff(file)
    }
  }

  if (files.length === 0) return null

  const MAX_VISIBLE = 6
  const visible = showAll ? files : files.slice(0, MAX_VISIBLE)
  const hiddenCount = files.length - visible.length
  const selectedFile = selectedPath ? (files.find((f) => f.displayPath === selectedPath) ?? null) : null

  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between text-[11px] text-fg-4">
        <span className="flex items-center gap-1.5 font-medium text-fg-3">
          <FileCode2 className="h-3.5 w-3.5 text-accent" />
          修改文件
          <span className="font-mono text-[10px] tabular-nums text-fg-4">({files.length})</span>
          {canInspectDiff && (
            <span className="hidden text-[10px] font-normal text-fg-5 sm:inline">· 点击预览 Diff</span>
          )}
        </span>
        {files.length > MAX_VISIBLE && (
          <button
            type="button"
            onClick={() => setShowAll((v) => !v)}
            className="font-mono text-[10px] text-link hover:underline"
          >
            {showAll ? "收起" : `展开全部 ${files.length} 个`}
          </button>
        )}
      </div>
      <div className="flex flex-wrap gap-1.5">
        {visible.map((f) => {
          const isOpen = selectedPath === f.displayPath
          const cached = diffCache[f.displayPath]
          return canInspectDiff ? (
            <button
              key={f.displayPath}
              type="button"
              aria-expanded={isOpen}
              onClick={() => handleToggleFile(f)}
              title={`${f.rawPath}（点击查看 Diff）`}
              className={clsx(
                "inline-flex max-w-full items-center gap-1.5 rounded-md border px-2 py-1 font-mono text-[11px] transition-colors",
                isOpen
                  ? "border-selected/60 bg-brand-tint text-selected"
                  : "border-line bg-base/80 text-fg-2 hover:border-focus/60 hover:text-fg",
              )}
            >
              {isOpen ? (
                <ChevronDown className="h-3 w-3 shrink-0 text-selected" />
              ) : (
                <ChevronRight className="h-3 w-3 shrink-0 text-fg-5" />
              )}
              <span className="truncate">{f.displayPath}</span>
              {cached && !cached.empty ? (
                <span className="flex shrink-0 items-center gap-0.5 text-[10px] tabular-nums">
                  {cached.additions > 0 && <span className="text-status-success-fg">+{cached.additions}</span>}
                  {cached.deletions > 0 && <span className="text-status-error-fg">-{cached.deletions}</span>}
                </span>
              ) : (
                <span className="shrink-0 text-[10px] text-fg-5">
                  {f.lastAction === "write" && f.edits === 1 ? "新建" : f.edits > 1 ? `×${f.edits}` : "编辑"}
                </span>
              )}
              {f.touchedInLatestTurn && (
                <span
                  className="h-1.5 w-1.5 shrink-0 rounded-full bg-action-primary"
                  title="本轮修改"
                  aria-hidden="true"
                />
              )}
            </button>
          ) : (
            <span
              key={f.displayPath}
              title={f.rawPath}
              className="inline-flex max-w-full items-center gap-1.5 rounded-lg border border-line/80 bg-base px-2.5 py-1 font-mono text-[11px] text-fg-2 shadow-2xs"
            >
              <span className="truncate">{f.displayPath}</span>
              <span className="shrink-0 text-[10px] text-fg-5">
                {f.lastAction === "write" && f.edits === 1 ? "新建" : f.edits > 1 ? `×${f.edits}` : "编辑"}
              </span>
              {f.touchedInLatestTurn && (
                <span
                  className="h-1.5 w-1.5 shrink-0 rounded-full bg-action-primary"
                  title="本轮修改"
                  aria-hidden="true"
                />
              )}
            </span>
          )
        })}
        {hiddenCount > 0 && (
          <button
            type="button"
            onClick={() => setShowAll(true)}
            className="inline-flex items-center rounded-md border border-dashed border-line px-2 py-1 font-mono text-[11px] text-fg-4 transition-colors hover:border-fg-5 hover:text-fg-2"
          >
            +{hiddenCount} 个文件
          </button>
        )}
      </div>

      {selectedFile && (
        <InlineDiffBlock
          filePath={selectedFile.displayPath}
          diff={diffCache[selectedFile.displayPath] ?? null}
          loading={loadingPath === selectedFile.displayPath}
          error={errorPath[selectedFile.displayPath] ?? null}
          onRefresh={() => void fetchDiff(selectedFile)}
          onClose={() => setSelectedPath(null)}
        />
      )}
    </div>
  )
}

function ArtifactsCard({
  snapshot,
  repoId,
  sessionId,
  sessionLinks,
  onNavigateIssue,
  onNavigatePr,
  onOpenTodoPanel,
}: {
  snapshot: DecisionSnapshot
  repoId?: string
  sessionId?: string
  sessionLinks?: SessionLinks
  onNavigateIssue?: (issueId: string) => void
  onNavigatePr?: (prId: string) => void
  onOpenTodoPanel?: () => void
}) {
  const [showFailedCommands, setShowFailedCommands] = useState(false)

  const issues = sessionLinks?.issues ?? []
  const prs = sessionLinks?.pullRequests ?? []
  const hasLinks = issues.length > 0 || prs.length > 0
  const { commands, todoSummary, changedFiles } = snapshot

  if (!snapshot.hasArtifacts) return null

  return (
    <section aria-label="变更与产物" className="space-y-3 rounded-xl border border-line/80 bg-surface/65 px-4 py-3.5">
      {/* Linked PRs & Issues */}
      {hasLinks && (
        <div className="flex flex-wrap items-center gap-2">
          {prs.map((pr) => {
            const isMerged = Boolean(pr.mergedAt)
            const stateBadge = isMerged
              ? "bg-status-running-bg text-status-running-fg"
              : pr.state === "open"
                ? "bg-status-success-bg text-status-success-fg"
                : "bg-status-error-bg text-status-error-fg"
            return (
              <button
                key={`pr-${pr.id}`}
                type="button"
                onClick={() => onNavigatePr?.(pr.id)}
                className="flex max-w-full items-center gap-1.5 rounded-lg border border-line bg-base px-2.5 py-1.5 text-left text-xs transition-colors hover:border-focus"
              >
                <GitPullRequest className="h-3.5 w-3.5 shrink-0 text-status-success-fg" />
                <span className={clsx("shrink-0 rounded px-1 py-0.5 font-mono text-[10px] font-semibold", stateBadge)}>
                  PR #{pr.number}
                </span>
                <span className="truncate text-fg-2">{pr.title}</span>
              </button>
            )
          })}
          {issues.map((issue) => (
            <button
              key={`issue-${issue.id}`}
              type="button"
              onClick={() => onNavigateIssue?.(issue.id)}
              className="flex max-w-full items-center gap-1.5 rounded-lg border border-line bg-base px-2.5 py-1.5 text-left text-xs transition-colors hover:border-focus"
            >
              <CircleDot className="h-3.5 w-3.5 shrink-0 text-status-info-fg" />
              <span
                className={clsx(
                  "shrink-0 rounded px-1 py-0.5 font-mono text-[10px] font-semibold",
                  issue.state === "open"
                    ? "bg-status-success-bg text-status-success-fg"
                    : "bg-status-running-bg text-status-running-fg",
                )}
              >
                #{issue.number}
              </span>
              <span className="truncate text-fg-2">{issue.title}</span>
            </button>
          ))}
        </div>
      )}

      {/* Changed files */}
      <ChangedFilesSection files={changedFiles} repoId={repoId} sessionId={sessionId} />

      {/* Commands & Todo compact footer row */}
      {(commands.total > 0 || todoSummary.total > 0) && (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-line/60 pt-2.5 text-xs">
          {commands.total > 0 && (
            <div className="flex flex-wrap items-center gap-2">
              <span className="flex items-center gap-1 text-fg-3">
                <Terminal className="h-3.5 w-3.5 text-fg-4" />
                命令 <span className="font-mono text-[11px] text-fg-5">({commands.total})</span>
              </span>
              {commands.succeeded > 0 && (
                <span className="flex items-center gap-1 font-mono text-[11px] text-status-success-fg">
                  <CheckCircle2 className="h-3 w-3" />
                  {commands.succeeded} 成功
                </span>
              )}
              {commands.running > 0 && (
                <span className="flex items-center gap-1 font-mono text-[11px] text-status-running-fg">
                  <Loader2 className="h-3 w-3 animate-spin" />
                  {commands.running} 运行中
                </span>
              )}
              {commands.failed > 0 && (
                <button
                  type="button"
                  onClick={() => setShowFailedCommands((v) => !v)}
                  className="flex items-center gap-1 rounded bg-status-error-bg px-1.5 py-0.5 font-mono text-[11px] text-status-error-fg transition-colors hover:bg-status-error-bg/80"
                >
                  <XCircle className="h-3 w-3" />
                  {commands.failed} 失败
                  {showFailedCommands ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
                </button>
              )}
            </div>
          )}

          {todoSummary.total > 0 && (
            <button
              type="button"
              onClick={onOpenTodoPanel}
              className="ml-auto flex items-center gap-2 rounded-md px-1.5 py-0.5 text-xs text-fg-3 transition-colors hover:bg-elevated hover:text-fg"
            >
              <span className="h-1.5 w-16 overflow-hidden rounded-full bg-elevated">
                <span
                  className="block h-full rounded-full bg-status-success-solid transition-[width] duration-300"
                  style={{ width: `${Math.round((todoSummary.done / todoSummary.total) * 100)}%` }}
                />
              </span>
              <span className="font-mono text-[11px] tabular-nums text-fg-4">
                待办 {todoSummary.done}/{todoSummary.total}
              </span>
            </button>
          )}
        </div>
      )}

      {showFailedCommands && commands.failedItems.length > 0 && (
        <div className="space-y-1.5 border-t border-line/60 pt-2">
          {commands.failedItems.map((item) => (
            <ToolCallPanel key={item.key} part={item.part} />
          ))}
        </div>
      )}
    </section>
  )
}

function TurnAccordionRow({
  turn,
  isLatest,
  fileContext,
  onJumpToTranscript,
}: {
  turn: ExecutionTurn
  isLatest: boolean
  fileContext?: MarkdownFileContext
  onJumpToTranscript: (messageId: string) => void
}) {
  const [open, setOpen] = useState(false)
  const [replyExpanded, setReplyExpanded] = useState(false)
  const badges: string[] = []
  if (turn.readCount > 0) badges.push(`读 ${turn.readCount}`)
  if (turn.editCount > 0) badges.push(`改 ${turn.editCount}`)
  if (turn.commandCount > 0) badges.push(`命令 ${turn.commandCount}`)
  if (turn.otherToolCount > 0) badges.push(`工具 ${turn.otherToolCount}`)
  if (turn.thinkingCount > 0) badges.push(`思考 ${turn.thinkingCount}`)

  const ts = turn.timestamp ?? null

  return (
    <div className="rounded-lg border border-line/80 bg-base/80 transition-colors hover:border-line-hard">
      <div className="flex items-center gap-2 px-3 py-2">
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          aria-expanded={open}
          className="flex min-w-0 flex-1 items-center gap-2 text-left"
        >
          {open ? (
            <ChevronDown className="h-3.5 w-3.5 shrink-0 text-fg-4" />
          ) : (
            <ChevronRight className="h-3.5 w-3.5 shrink-0 text-fg-4" />
          )}
          <span className="shrink-0 rounded bg-elevated px-1.5 py-0.5 font-mono text-[10px] font-medium text-fg-3">
            第 {turn.index} 轮
          </span>
          <span className="min-w-0 flex-1 truncate text-xs text-fg-2">
            {turn.userPrompt || (isLatest ? "当前轮次" : "Agent 执行")}
          </span>
          <span className="hidden shrink-0 items-center gap-1.5 font-mono text-[10px] text-fg-5 sm:flex">
            {badges.join(" · ")}
          </span>
          {turn.errorCount > 0 && (
            <span className="shrink-0 rounded bg-status-error-bg px-1.5 py-0.5 font-mono text-[10px] text-status-error-fg">
              {turn.errorCount} 错
            </span>
          )}
          {ts && <span className="hidden shrink-0 font-mono text-[10px] text-fg-6 md:inline">{relativeTime(ts)}</span>}
        </button>

        <button
          type="button"
          onClick={() => onJumpToTranscript(turn.anchorMessageId)}
          title="在完整对话中定位此轮"
          aria-label={`在完整对话中定位第 ${turn.index} 轮`}
          className="flex h-6 w-6 shrink-0 items-center justify-center rounded text-fg-5 transition-colors hover:bg-elevated hover:text-link"
        >
          <ArrowUpRight className="h-3.5 w-3.5" />
        </button>
      </div>

      {open && (
        <div className="space-y-2 border-t border-line/60 px-3 py-2.5">
          {turn.userPrompt && (
            <div className="rounded-md bg-elevated/40 px-2.5 py-1.5 text-xs text-fg-3">
              <span className="mr-1.5 font-mono text-[10px] text-status-success-fg">❯</span>
              <span className="whitespace-pre-wrap break-words">{turn.userPrompt}</span>
            </div>
          )}

          {turn.toolParts.length > 0 ? (
            <div className="space-y-1">
              {turn.toolParts.map((tp) => (
                <ToolCallPanel key={tp.key} part={tp.part} />
              ))}
            </div>
          ) : (
            <p className="font-mono text-[11px] text-fg-5">本轮无工具调用</p>
          )}

          {turn.assistantText &&
            (() => {
              const isLong = turn.assistantText.length > 240 || turn.assistantText.split("\n").length > 4
              return (
                <div className="rounded-md border border-line/60 bg-surface/50 px-2.5 py-2 text-xs text-fg-2">
                  <div className="mb-1 flex items-center justify-between gap-2">
                    <span className="font-mono text-[10px] text-fg-5">
                      {isLatest ? "本轮结论回复（最新）" : "本轮结论回复"}
                    </span>
                    {isLong && (
                      <button
                        type="button"
                        onClick={() => setReplyExpanded((v) => !v)}
                        className="font-mono text-[10px] text-link hover:underline"
                      >
                        {replyExpanded ? "收起" : "展开全文"}
                      </button>
                    )}
                  </div>
                  <div className={clsx("markdown-body leading-relaxed", !replyExpanded && isLong && "line-clamp-4")}>
                    <MarkdownContent fileContext={fileContext}>{turn.assistantText}</MarkdownContent>
                  </div>
                </div>
              )
            })()}
        </div>
      )}
    </div>
  )
}

function ExecutionTrailAccordion({
  snapshot,
  fileContext,
  hasMoreMessages,
  loadingMore,
  onLoadMore,
  onOpenTranscript,
}: {
  snapshot: DecisionSnapshot
  fileContext?: MarkdownFileContext
  hasMoreMessages?: boolean
  loadingMore?: boolean
  onLoadMore?: () => void
  onOpenTranscript: (focusMessageId?: string) => void
}) {
  const [expanded, setExpanded] = useState(false)

  const showTrail =
    snapshot.totalToolCalls > 0 || snapshot.totalThinkingBlocks > 0 || snapshot.turns.length > 1 || hasMoreMessages
  if (!showTrail) return null

  const summaryParts: string[] = [`共 ${snapshot.turns.length} 轮`]
  if (snapshot.totalToolCalls > 0) summaryParts.push(`${snapshot.totalToolCalls} 次工具调用`)
  if (snapshot.totalThinkingBlocks > 0) summaryParts.push(`${snapshot.totalThinkingBlocks} 次思考`)

  return (
    <section aria-label="执行轨迹" className="rounded-xl border border-line/80 bg-base/60">
      <div className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5">
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          aria-expanded={expanded}
          className="flex min-w-0 flex-1 items-center gap-2 text-left text-xs text-fg-3 transition-colors hover:text-fg"
        >
          {expanded ? (
            <ChevronDown className="h-3.5 w-3.5 shrink-0 text-fg-4" />
          ) : (
            <ChevronRight className="h-3.5 w-3.5 shrink-0 text-fg-4" />
          )}
          <Layers className="h-3.5 w-3.5 shrink-0 text-fg-4" />
          <span className="font-medium">执行轨迹</span>
          <span className="truncate font-mono text-[11px] text-fg-5">· {summaryParts.join(" · ")}</span>
        </button>

        <button
          type="button"
          onClick={() => onOpenTranscript()}
          className="flex shrink-0 items-center gap-1 rounded-md border border-line bg-base px-2 py-1 font-mono text-[11px] text-fg-3 transition-colors hover:border-focus hover:text-link"
        >
          完整对话
          <ArrowUpRight className="h-3 w-3" />
        </button>
      </div>

      {expanded && (
        <div className="space-y-2 border-t border-line/70 px-3 py-2.5">
          {hasMoreMessages && onLoadMore && (
            <div className="flex justify-center">
              <button
                type="button"
                disabled={loadingMore}
                onClick={onLoadMore}
                className="rounded-md border border-line bg-base px-2.5 py-1 font-mono text-[11px] text-fg-4 transition-colors hover:border-fg-5 hover:text-fg-2 disabled:opacity-50"
              >
                {loadingMore ? "加载中…" : "加载更早轮次"}
              </button>
            </div>
          )}
          {snapshot.turns.map((turn, idx) => (
            <TurnAccordionRow
              key={turn.anchorMessageId}
              turn={turn}
              isLatest={idx === snapshot.turns.length - 1}
              fileContext={fileContext}
              onJumpToTranscript={(messageId) => onOpenTranscript(messageId)}
            />
          ))}
        </div>
      )}
    </section>
  )
}

export function SessionDecisionView({
  repoId,
  sessionId,
  useDirectQuestionApi = false,
  messages,
  todos,
  sessionLinks,
  projectRoot = null,
  status,
  outcome,
  errorReason,
  isStreaming = false,
  hasMoreMessages = false,
  loadingMore = false,
  onLoadMore,
  onOpenTranscript,
  onContinue,
  onQuestionResolved,
  onNavigateIssue,
  onNavigatePr,
  onOpenTodoPanel,
  onPreviewFile,
  enableParagraphComments = false,
  headerActions,
}: SessionDecisionViewProps) {
  const [promptExpanded, setPromptExpanded] = useState(false)
  const annotationMode = useReviewCommentStore((s) => s.annotationMode)
  const setAnnotationMode = useReviewCommentStore((s) => s.setAnnotationMode)
  const setActiveComposer = useReviewCommentStore((s) => s.setActiveComposer)
  const fileContext = useMemo<MarkdownFileContext>(
    () => ({ repoId, sessionId, projectRoot, onPreviewFile }),
    [repoId, sessionId, projectRoot, onPreviewFile],
  )

  const snapshot = useMemo(
    () => deriveDecisionSnapshot({ messages, todos, sessionLinks, projectRoot }),
    [messages, todos, sessionLinks, projectRoot],
  )

  const { latestDelivery, pendingQuestions, activeTool } = snapshot
  const speakableText = useMemo(
    () =>
      latestDelivery.assistantMessage?.parts ? extractSpeakableMessageText(latestDelivery.assistantMessage.parts) : "",
    [latestDelivery.assistantMessage],
  )

  const isAbnormal =
    status === "error" || outcome === "interrupted" || outcome === "truncated" || outcome === "permission_denied"

  const abnormalTitle =
    status === "error"
      ? "执行出错"
      : outcome === "truncated"
        ? "输出被截断"
        : outcome === "permission_denied"
          ? "权限被拒绝"
          : "执行已中断"

  const deliveryTime = latestDelivery.timestamp ?? null
  const deliveryMessageId = latestDelivery.assistantMessage?.id ?? null
  const canAnnotateDelivery = Boolean(
    enableParagraphComments && sessionId && deliveryMessageId && latestDelivery.textBlocks.length > 0,
  )

  useEffect(() => {
    setActiveComposer(null)
  }, [sessionId, deliveryMessageId, setActiveComposer])

  const annotationToggleButton = canAnnotateDelivery ? (
    <button
      type="button"
      disabled={isStreaming}
      aria-pressed={annotationMode}
      aria-label={annotationMode ? "退出常显批注按钮" : "开启段落批注模式"}
      title={
        isStreaming
          ? "回复完成后可按段落批注"
          : annotationMode
            ? "已常显每段批注入口（点击关闭，仍可悬停批注）"
            : "点击常显每段批注按钮，或直接将鼠标悬停在任意段落上批注"
      }
      onClick={() => setAnnotationMode(!annotationMode)}
      className={clsx(
        "flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] transition-colors",
        annotationMode ? "bg-brand-tint text-selected" : "text-fg-4 hover:bg-elevated hover:text-fg",
        isStreaming && "cursor-not-allowed opacity-40 hover:bg-transparent",
      )}
    >
      <MessageSquarePlus className="h-3 w-3" />
      <span>{annotationMode ? "批注中" : "段落批注"}</span>
    </button>
  ) : null

  return (
    <div className="mx-auto flex max-w-4xl flex-col gap-3.5 px-4 py-4">
      {headerActions && <div className="flex items-center justify-end gap-2">{headerActions}</div>}

      {/* 1. Pending questions / permissions — highest priority */}
      {pendingQuestions.length > 0 && (
        <section
          aria-label="待处理确认"
          className="space-y-2.5 rounded-xl border border-status-warning-border/40 bg-status-warning-bg p-4 shadow-xs"
        >
          <div className="flex items-center gap-2 text-xs font-semibold text-status-warning-fg">
            <AlertTriangle className="h-4 w-4 shrink-0" />
            <span>需要你的确认（{pendingQuestions.length}）</span>
          </div>
          {pendingQuestions.map((item) => (
            <QuestionPanel
              key={item.key}
              part={item.part}
              messageId={item.messageId}
              repoId={useDirectQuestionApi ? repoId : undefined}
              sessionId={useDirectQuestionApi ? sessionId : undefined}
              messagesOverride={messages}
              onResolved={onQuestionResolved}
            />
          ))}
        </section>
      )}

      {/* 1b. Abnormal / Error banner */}
      {isAbnormal && !isStreaming && (
        <section
          aria-label="执行异常提示"
          className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-status-error-border/40 bg-status-error-bg px-4 py-3 shadow-xs"
        >
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5 text-xs font-semibold text-status-error-fg">
              <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
              <span>{abnormalTitle}</span>
            </div>
            {errorReason && <p className="mt-1 break-words font-mono text-xs text-fg-3">{errorReason}</p>}
          </div>
          <div className="flex shrink-0 items-center gap-2">
            {onContinue && (
              <button
                type="button"
                onClick={onContinue}
                className="flex items-center gap-1 rounded-md border border-selected/45 bg-brand-tint px-2.5 py-1 text-xs font-medium text-selected transition-colors hover:border-selected/75"
              >
                <RotateCcw className="h-3 w-3" />
                继续执行
              </button>
            )}
            <button
              type="button"
              onClick={() => onOpenTranscript()}
              className="rounded-md border border-strong bg-action-secondary px-2.5 py-1 text-xs text-action-on-secondary transition-colors hover:bg-action-secondary-hover"
            >
              查看日志
            </button>
          </div>
        </section>
      )}

      {/* 1c. Live running pulse */}
      {isStreaming && pendingQuestions.length === 0 && (
        <section
          aria-label="实时运行状态"
          className="flex items-center justify-between gap-3 rounded-xl border border-status-running-border/40 bg-status-running-bg px-4 py-2.5 shadow-xs"
        >
          <div className="flex min-w-0 flex-1 items-center gap-2 text-xs text-status-running-fg">
            <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />
            {activeTool ? (
              <span className="truncate font-mono">
                正在执行 {activeTool.label}
                {activeTool.arg ? `: ${activeTool.arg}` : ""}
                <span className="ml-1.5 text-fg-4">· 第 {activeTool.stepIndex} 步</span>
              </span>
            ) : (
              <span>Agent 正在处理中…</span>
            )}
          </div>
          <button
            type="button"
            onClick={() => onOpenTranscript()}
            className="shrink-0 font-mono text-[11px] text-fg-4 transition-colors hover:text-link"
          >
            实时日志 →
          </button>
        </section>
      )}

      {/* 2. Latest delivery summary */}
      <section aria-label="最新交付摘要" className="fs-card overflow-hidden rounded-xl">
        {/* Prompt anchor */}
        {latestDelivery.userPrompt && (
          <div className="flex items-start justify-between gap-2 border-b border-line/80 bg-base/45 px-4 py-2.5">
            <button
              type="button"
              onClick={() => setPromptExpanded((v) => !v)}
              className="flex min-w-0 flex-1 items-start gap-2 text-left"
              title={promptExpanded ? "收起指令" : "展开完整指令"}
            >
              <span className="mt-0.5 shrink-0 font-mono text-[11px] text-status-success-fg">❯</span>
              <span
                className={clsx(
                  "min-w-0 flex-1 text-xs text-fg-3",
                  promptExpanded ? "whitespace-pre-wrap break-words" : "line-clamp-1",
                )}
              >
                {latestDelivery.userPrompt}
              </span>
            </button>
            <div className="flex shrink-0 items-center gap-2">
              {deliveryTime && <span className="font-mono text-[10px] text-fg-5">{relativeTime(deliveryTime)}</span>}
              {annotationToggleButton}
              {latestDelivery.assistantMessage && speakableText && (
                <DeliverySpeechButton
                  messageId={`decision-${latestDelivery.assistantMessage.id}`}
                  text={speakableText}
                  disabled={isStreaming}
                />
              )}
            </div>
          </div>
        )}

        {/* Main delivery content */}
        <div className="px-4 py-3.5">
          {!latestDelivery.userPrompt && (deliveryTime || speakableText || annotationToggleButton) && (
            <div className="mb-2 flex items-center justify-end gap-2">
              {deliveryTime && <span className="font-mono text-[10px] text-fg-5">{relativeTime(deliveryTime)}</span>}
              {annotationToggleButton}
              {latestDelivery.assistantMessage && speakableText && (
                <DeliverySpeechButton
                  messageId={`decision-${latestDelivery.assistantMessage.id}`}
                  text={speakableText}
                  disabled={isStreaming}
                />
              )}
            </div>
          )}

          {latestDelivery.textBlocks.length > 0 ? (
            <div className="space-y-3">
              {latestDelivery.textBlocks.map((block, idx) => (
                <div key={idx} className="markdown-body leading-relaxed">
                  <MarkdownContent
                    fileContext={fileContext}
                    annotationContext={
                      canAnnotateDelivery && sessionId && deliveryMessageId
                        ? {
                            sessionId,
                            messageId: deliveryMessageId,
                            partIndex: idx,
                            disabled: isStreaming,
                          }
                        : undefined
                    }
                  >
                    {block}
                  </MarkdownContent>
                </div>
              ))}
            </div>
          ) : isStreaming ? (
            <p className="py-4 text-center font-mono text-xs text-fg-5">正在执行工具步骤，等待本轮交付结论…</p>
          ) : (
            <p className="py-3 font-mono text-xs text-fg-5">
              本轮仅包含工具操作，暂无文字结论。可展开下方「执行轨迹」或切至「完整对话」查看细节。
            </p>
          )}

          {latestDelivery.fileParts.length > 0 && (
            <div className="mt-3 flex flex-wrap gap-2">
              {latestDelivery.fileParts.map((fp, idx) => (
                <AttachmentItem key={fp.id ?? idx} part={fp} />
              ))}
            </div>
          )}
        </div>
      </section>

      {/* 3. Artifacts & changes */}
      <ArtifactsCard
        snapshot={snapshot}
        repoId={repoId}
        sessionId={sessionId}
        sessionLinks={sessionLinks}
        onNavigateIssue={onNavigateIssue}
        onNavigatePr={onNavigatePr}
        onOpenTodoPanel={onOpenTodoPanel}
      />

      {/* 4. Accordion execution trail */}
      <ExecutionTrailAccordion
        snapshot={snapshot}
        fileContext={fileContext}
        hasMoreMessages={hasMoreMessages}
        loadingMore={loadingMore}
        onLoadMore={onLoadMore}
        onOpenTranscript={onOpenTranscript}
      />
    </div>
  )
}
