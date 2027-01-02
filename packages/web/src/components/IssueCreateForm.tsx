import { Box, Ellipsis, Plus, Sparkles } from "lucide-react"
import { type KeyboardEvent, useCallback, useEffect, useRef, useState } from "react"
import { useAiPolish } from "../hooks/use-ai-polish"
import { deleteIssueCreateDraft, getIssueCreateDraft, polishIssueCreate } from "../lib/api-client"
import { useIssueStore } from "../stores/issue-store"
import { useRepoStore } from "../stores/repo-store"

interface CreateDraft {
  title: string
  body: string
}

function shortRepo(name: string): string {
  const idx = name.lastIndexOf("/")
  return idx >= 0 ? name.slice(idx + 1) : name
}

export function IssueCreateForm({ defaultRepoId, onDone }: { defaultRepoId?: string | null; onDone: () => void }) {
  const [title, setTitle] = useState("")
  const [body, setBody] = useState("")
  const [moreOpen, setMoreOpen] = useState(false)
  const moreRef = useRef<HTMLDivElement>(null)
  const createIssue = useIssueStore((s) => s.createIssue)
  const repos = useRepoStore((s) => s.repos)
  const activeRepoId = useRepoStore((s) => s.activeRepoId)

  const [targetRepoId, setTargetRepoId] = useState<string>(() => defaultRepoId ?? activeRepoId ?? repos[0]?.id ?? "")

  useEffect(() => {
    if (defaultRepoId) {
      setTargetRepoId(defaultRepoId)
    } else if (!targetRepoId) {
      setTargetRepoId(activeRepoId ?? repos[0]?.id ?? "")
    }
  }, [defaultRepoId, activeRepoId, repos, targetRepoId])

  const effectiveRepoId = targetRepoId || null

  const startPolish = useCallback(
    () => polishIssueCreate(effectiveRepoId!, title.trim(), body.trim() || undefined),
    [effectiveRepoId, title, body],
  )
  const fetchResult = useCallback(() => getIssueCreateDraft(effectiveRepoId!), [effectiveRepoId])
  const loadExisting = useCallback(
    () => getIssueCreateDraft(effectiveRepoId!).then((r) => (r.title ? r : null)),
    [effectiveRepoId],
  )
  const cleanup = useCallback(() => deleteIssueCreateDraft(effectiveRepoId!), [effectiveRepoId])

  const {
    phase,
    result: polished,
    busy,
    setBusy,
    polish,
    discard,
    escalate,
    setResult: setPolished,
  } = useAiPolish<CreateDraft>({ repoId: effectiveRepoId, startPolish, fetchResult, loadExisting, cleanup })

  useEffect(() => {
    if (!moreOpen) return
    const handler = (e: MouseEvent) => {
      if (moreRef.current && !moreRef.current.contains(e.target as Node)) {
        setMoreOpen(false)
      }
    }
    document.addEventListener("mousedown", handler)
    return () => document.removeEventListener("mousedown", handler)
  }, [moreOpen])

  const submit = async () => {
    if (!effectiveRepoId || !title.trim() || busy) return
    setBusy(true)
    await createIssue(effectiveRepoId, title.trim(), body.trim() || undefined)
    setBusy(false)
    onDone()
  }

  const submitPolished = async () => {
    if (!effectiveRepoId || !polished?.title.trim() || busy) return
    setBusy(true)
    await createIssue(effectiveRepoId, polished.title.trim(), polished.body.trim() || undefined)
    setBusy(false)
    discard()
    onDone()
  }

  const onKeyDown = (e: KeyboardEvent) => {
    if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
      e.preventDefault()
      void submit()
    }
  }

  const targetRepo = repos.find((r) => r.id === effectiveRepoId)

  if (phase === "preview" && polished) {
    return (
      <div className="border-b border-line px-3 py-3">
        <div className="mb-2 flex items-center justify-between gap-2">
          <h4 className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-fg-4">
            <Sparkles className="h-3.5 w-3.5 text-status-warning-fg" />
            AI 润色结果
          </h4>
          {targetRepo && (
            <span className="inline-flex items-center gap-1 rounded-md border border-line bg-elevated/60 px-1.5 py-0.5 font-mono text-[10px] text-fg-3">
              <Box className="h-2.5 w-2.5 text-fg-4" />
              {shortRepo(targetRepo.name)}
            </span>
          )}
        </div>
        <div className="rounded-lg border border-status-warning-border/40 bg-status-warning-bg/60 px-3 py-2.5">
          <input
            type="text"
            value={polished.title}
            onChange={(e) => setPolished({ ...polished, title: e.target.value })}
            className="w-full bg-transparent text-xs font-medium text-fg placeholder:text-fg-6 focus:outline-none"
            placeholder="润色后标题"
          />
          <textarea
            value={polished.body}
            onChange={(e) => setPolished({ ...polished, body: e.target.value })}
            rows={5}
            className="mt-2 w-full resize-none bg-transparent text-xs text-fg placeholder:text-fg-6 focus:outline-none"
            placeholder="润色后描述"
          />
        </div>
        <div className="mt-2 flex items-center gap-2">
          <button
            type="button"
            disabled={!effectiveRepoId || !polished.title.trim() || busy}
            onClick={() => void submitPolished()}
            className="flex items-center gap-1.5 rounded-md bg-action-primary px-3 py-1 text-xs font-medium text-action-on-primary transition-colors hover:bg-action-primary-hover active:bg-action-primary-pressed disabled:opacity-40"
          >
            <Plus className="h-3.5 w-3.5" />
            创建 Issue
          </button>
          <button
            type="button"
            onClick={discard}
            className="ml-auto rounded-md px-2.5 py-1 text-xs text-fg-5 transition-colors hover:text-fg-3"
          >
            放弃
          </button>
          <div className="relative" ref={moreRef}>
            <button
              type="button"
              onClick={() => setMoreOpen(!moreOpen)}
              className="flex h-6 w-6 items-center justify-center rounded-md border border-line text-fg-4 transition-colors hover:bg-elevated hover:text-fg-2"
            >
              <Ellipsis className="h-3.5 w-3.5" />
            </button>
            {moreOpen && (
              <div className="fs-popover absolute right-0 bottom-full z-20 mb-1.5 min-w-[144px] overflow-hidden rounded-xl py-1">
                <button
                  type="button"
                  onClick={() => {
                    setMoreOpen(false)
                    void polish()
                  }}
                  className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs text-fg-2 transition-colors hover:bg-elevated hover:text-fg"
                >
                  <Sparkles className="h-3 w-3 text-warn" />
                  重新润色
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setMoreOpen(false)
                    escalate()
                  }}
                  className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs text-fg-2 transition-colors hover:bg-elevated hover:text-fg"
                >
                  转入深度对话
                </button>
              </div>
            )}
          </div>
        </div>
      </div>
    )
  }

  return (
    <div className="border-b border-line bg-base/45 px-4 py-3">
      {repos.length > 0 && (
        <div className="mb-2 flex items-center gap-2">
          <span className="inline-flex shrink-0 items-center gap-1 text-[11px] font-medium text-fg-4">
            <Box className="h-3 w-3" />
            目标仓库
          </span>
          {repos.length > 1 ? (
            <select
              aria-label="选择目标仓库"
              value={targetRepoId}
              onChange={(e) => setTargetRepoId(e.target.value)}
              disabled={phase === "polishing"}
              className="fs-input min-w-0 max-w-[240px] flex-1 px-2 py-1 font-mono text-xs text-fg-2 disabled:opacity-50"
            >
              {repos.map((r) => (
                <option key={r.id} value={r.id}>
                  {shortRepo(r.name)}
                </option>
              ))}
            </select>
          ) : (
            <span className="rounded-md border border-line bg-elevated/60 px-2 py-0.5 font-mono text-[11px] text-fg-3">
              {shortRepo(repos[0].name)}
            </span>
          )}
        </div>
      )}
      <input
        type="text"
        value={title}
        onChange={(e) => setTitle(e.target.value)}
        onKeyDown={onKeyDown}
        placeholder="Issue 标题"
        disabled={phase === "polishing"}
        className="fs-input w-full px-3 py-1.5 text-xs placeholder:text-fg-5 disabled:opacity-50"
      />
      <textarea
        value={body}
        onChange={(e) => setBody(e.target.value)}
        onKeyDown={onKeyDown}
        placeholder="描述（可选）  ⌘⏎ 创建"
        rows={3}
        disabled={phase === "polishing"}
        className="fs-input mt-2 w-full resize-none px-3 py-2 text-xs placeholder:text-fg-5 disabled:opacity-50"
      />
      <div className="mt-2.5 flex items-center justify-end gap-2">
        <button
          type="button"
          onClick={onDone}
          className="rounded-lg px-2.5 py-1.5 text-xs text-fg-4 transition-colors hover:bg-elevated hover:text-fg"
        >
          取消
        </button>
        <button
          type="button"
          disabled={!effectiveRepoId || !title.trim() || phase === "polishing"}
          onClick={() => void polish()}
          className="flex items-center gap-1.5 rounded-lg border border-status-warning-border/40 bg-status-warning-bg px-3 py-1.5 text-xs font-medium text-status-warning-fg transition-colors hover:border-status-warning-border/70 disabled:opacity-40"
        >
          <Sparkles className="h-3.5 w-3.5" />
          {phase === "polishing" ? "润色中..." : "AI 润色"}
        </button>
        <button
          type="button"
          onClick={() => void submit()}
          disabled={!effectiveRepoId || !title.trim() || busy || phase === "polishing"}
          className="rounded-lg bg-action-primary px-3.5 py-1.5 text-xs font-medium text-action-on-primary shadow-xs transition-all duration-150 hover:bg-action-primary-hover active:bg-action-primary-pressed active:scale-[0.98] disabled:opacity-40"
        >
          直接创建
        </button>
      </div>
    </div>
  )
}
