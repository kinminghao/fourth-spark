import clsx from "clsx"
import {
  AlertTriangle,
  ArrowDownLeft,
  ArrowUpRight,
  Check,
  CheckCircle2,
  Copy,
  ExternalLink,
  FileText,
  GitBranch,
  GitCommit,
  Laptop,
  Layers,
  Loader2,
  Lock,
  Monitor,
  RefreshCw,
  Save,
  ShieldAlert,
  Terminal,
  Unlock,
  X,
  XCircle,
} from "lucide-react"
import { useCallback, useEffect, useMemo, useState } from "react"
import { useNavigate } from "react-router-dom"
import type { CommanderRepoProfile } from "../../lib/api-client"
import * as api from "../../lib/api-client"
import { useToastStore } from "../../stores/toast-store"
import { MarkdownContent } from "../MarkdownContent"
import { Button, StatusPill, TextAreaInput, TextInput } from "../ui"
import { formatRelativeTime, PROFILE_STATUS_META } from "./commander-helpers"

export interface CommanderProfileDrawerProps {
  profile: CommanderRepoProfile | null
  onClose: () => void
  onUpdated: (updated: CommanderRepoProfile) => void
  onTriggerRefresh: (repoKey: string) => void | Promise<void>
  refreshingRepoKey?: string | null
}

const EXTRA_PINNABLE_FIELDS: Array<{ key: string; label: string }> = [
  { key: "displayName", label: "显示名称" },
  { key: "profileMarkdown", label: "完整 Markdown" },
  { key: "structuredData.capabilities", label: "核心能力" },
  { key: "structuredData.techStack", label: "技术栈" },
  { key: "structuredData.envConstraints", label: "运行环境" },
  { key: "structuredData.relations", label: "上下游关系" },
  { key: "structuredData.verifyCommands", label: "验收命令" },
  { key: "structuredData.redlines", label: "高危红线" },
]

function CopyCommandRow({ label, command }: { label: string; command: string }) {
  const addToast = useToastStore((s) => s.addToast)
  const [copied, setCopied] = useState(false)

  const handleCopy = async () => {
    try {
      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(command)
      }
      setCopied(true)
      addToast(`已复制 ${label} 命令`, "success")
      setTimeout(() => setCopied(false), 1_600)
    } catch {
      addToast("复制失败，请手动复制", "error")
    }
  }

  return (
    <div className="flex items-center gap-2 rounded-lg border border-line bg-base px-2.5 py-2">
      <span className="w-12 shrink-0 text-[11px] font-medium text-fg-4">{label}</span>
      <code className="min-w-0 flex-1 overflow-x-auto whitespace-nowrap font-mono text-xs text-fg">{command}</code>
      <button
        type="button"
        onClick={() => void handleCopy()}
        className="inline-flex shrink-0 items-center gap-1 rounded-md border border-strong bg-surface px-2 py-1 text-[11px] font-medium text-fg-3 transition-colors hover:border-focus hover:text-fg"
      >
        {copied ? <Check className="h-3 w-3 text-status-success-fg" /> : <Copy className="h-3 w-3" />}
        {copied ? "已复制" : "复制"}
      </button>
    </div>
  )
}

export function CommanderProfileDrawer({
  profile,
  onClose,
  onUpdated,
  onTriggerRefresh,
  refreshingRepoKey,
}: CommanderProfileDrawerProps) {
  const navigate = useNavigate()
  const addToast = useToastStore((s) => s.addToast)

  const [viewMode, setViewMode] = useState<"structured" | "markdown">("structured")
  const [notesPreview, setNotesPreview] = useState(false)
  const [domainGroup, setDomainGroup] = useState("")
  const [summaryOneLiner, setSummaryOneLiner] = useState("")
  const [humanNotes, setHumanNotes] = useState("")
  const [pinnedFields, setPinnedFields] = useState<string[]>([])
  const [saving, setSaving] = useState(false)
  const [openingSource, setOpeningSource] = useState(false)

  useEffect(() => {
    if (!profile) return
    setDomainGroup(profile.domainGroup || "uncategorized")
    setSummaryOneLiner(profile.summaryOneLiner ?? "")
    setHumanNotes(profile.humanNotes ?? "")
    setPinnedFields([...(profile.pinnedFields ?? [])])
    setNotesPreview(false)
  }, [profile])

  useEffect(() => {
    if (!profile) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose()
    }
    document.addEventListener("keydown", onKeyDown)
    return () => document.removeEventListener("keydown", onKeyDown)
  }, [profile, onClose])

  const pinnedSet = useMemo(() => new Set(pinnedFields), [pinnedFields])

  const togglePin = useCallback((field: string) => {
    setPinnedFields((prev) => (prev.includes(field) ? prev.filter((item) => item !== field) : [...prev, field]))
  }, [])

  const isDirty = useMemo(() => {
    if (!profile) return false
    const origDomain = profile.domainGroup || "uncategorized"
    const origSummary = profile.summaryOneLiner ?? ""
    const origNotes = profile.humanNotes ?? ""
    const origPins = [...(profile.pinnedFields ?? [])].sort().join("|")
    const curPins = [...pinnedFields].sort().join("|")
    return (
      domainGroup.trim() !== origDomain ||
      summaryOneLiner.trim() !== origSummary.trim() ||
      humanNotes !== origNotes ||
      curPins !== origPins
    )
  }, [profile, domainGroup, summaryOneLiner, humanNotes, pinnedFields])

  const handleSave = async () => {
    if (!profile || saving) return
    const trimmedDomain = domainGroup.trim() || "uncategorized"
    const trimmedSummary = summaryOneLiner.trim()
    setSaving(true)
    try {
      const saved = await api.updateCommanderProfile(profile.repoKey, {
        domainGroup: trimmedDomain,
        summaryOneLiner: trimmedSummary.length > 0 ? trimmedSummary : null,
        humanNotes,
        pinnedFields,
      })
      onUpdated({
        ...profile,
        ...saved,
        instances: saved.instances ?? profile.instances,
        persisted: true,
      })
      addToast("已保存人工治理与字段锁定配置", "success")
    } catch (err) {
      addToast(err instanceof Error ? err.message : "保存仓库画像失败", "error")
    } finally {
      setSaving(false)
    }
  }

  const handleOpenSourceDelegation = async () => {
    if (!profile?.lastDelegationId || openingSource) return
    setOpeningSource(true)
    try {
      const delegation = await api.getDelegation(profile.lastDelegationId, { refresh: false })
      if (delegation.childSessionId && delegation.qualifiedRepoId) {
        onClose()
        navigate(
          `/run?repo=${encodeURIComponent(delegation.qualifiedRepoId)}&session=${encodeURIComponent(delegation.childSessionId)}`,
        )
        return
      }
      onClose()
      navigate("/delegations")
    } catch {
      onClose()
      navigate("/delegations")
    } finally {
      setOpeningSource(false)
    }
  }

  if (!profile) return null

  const statusMeta = PROFILE_STATUS_META[profile.status]
  const instances = profile.instances ?? []
  const structured = profile.structuredData
  const isRefreshingThis = refreshingRepoKey === profile.repoKey || profile.status === "refreshing"
  const shortSha = profile.analyzedCommitSha ? profile.analyzedCommitSha.slice(0, 7) : null

  return (
    <div className="fixed inset-0 z-50 flex justify-end">
      <button
        type="button"
        aria-label="关闭仓库画像抽屉"
        onClick={onClose}
        className="fixed inset-0 bg-surface-scrim/50 backdrop-blur-[1px]"
      />

      <section
        role="dialog"
        aria-modal="true"
        aria-label={`${profile.displayName} 仓库画像详情`}
        className="relative z-10 flex h-full w-full max-w-3xl flex-col border-l border-line bg-surface shadow-2xl"
      >
        {/* Header */}
        <header className="shrink-0 border-b border-line bg-surface px-5 py-4">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="truncate text-base font-semibold text-fg">{profile.displayName}</h2>
                <StatusPill
                  tone={statusMeta.tone}
                  icon={isRefreshingThis ? <Loader2 className="h-3 w-3 animate-spin" /> : undefined}
                >
                  {statusMeta.label} ({statusMeta.shortLabel})
                </StatusPill>
                {pinnedFields.length > 0 && (
                  <StatusPill tone="purple" icon={<Lock className="h-3 w-3" />}>
                    已锁定 {pinnedFields.length} 项
                  </StatusPill>
                )}
              </div>

              <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-[11px] text-fg-4">
                <span className="truncate" title={profile.repoKey}>
                  {profile.repoKey}
                </span>
                {profile.analyzedBranch && (
                  <span className="inline-flex items-center gap-1">
                    <GitBranch className="h-3 w-3 text-fg-5" />
                    {profile.analyzedBranch}
                  </span>
                )}
                {shortSha && (
                  <span className="inline-flex items-center gap-1" title={profile.analyzedCommitSha ?? undefined}>
                    <GitCommit className="h-3 w-3 text-fg-5" />
                    {shortSha}
                  </span>
                )}
                <span>分析于 {formatRelativeTime(profile.analyzedAt)}</span>
              </div>

              {instances.length > 0 && (
                <div className="mt-2 flex flex-wrap items-center gap-1.5">
                  {instances.map((inst) => (
                    <span
                      key={inst.qualifiedRepoId}
                      title={`${inst.peerName} · ${inst.localPath}`}
                      className={clsx(
                        "inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] font-medium",
                        inst.isLocal
                          ? "bg-status-info-bg text-status-info-fg ring-1 ring-inset ring-status-info-border/30"
                          : "bg-status-running-bg text-status-running-fg ring-1 ring-inset ring-status-running-border/30",
                      )}
                    >
                      {inst.isLocal ? <Laptop className="h-3 w-3" /> : <Monitor className="h-3 w-3" />}
                      {inst.isLocal ? `[LOCAL] ${inst.peerName}` : inst.peerName}
                    </span>
                  ))}
                </div>
              )}
            </div>

            <button
              type="button"
              onClick={onClose}
              aria-label="关闭"
              className="inline-flex items-center gap-1 rounded-lg border border-line bg-base px-2.5 py-1.5 text-xs font-medium text-fg-3 transition-colors hover:bg-elevated hover:text-fg"
            >
              <X className="h-3.5 w-3.5" />
              关闭
            </button>
          </div>

          <div className="mt-3 flex flex-wrap items-center gap-2">
            <Button
              variant="tint"
              size="sm"
              disabled={isRefreshingThis}
              onClick={() => void onTriggerRefresh(profile.repoKey)}
            >
              <RefreshCw className={clsx("h-3.5 w-3.5", isRefreshingThis && "animate-spin")} />
              {isRefreshingThis ? "刷新中…" : "重新生成画像"}
            </Button>

            {profile.lastDelegationId && (
              <Button
                variant="secondary"
                size="sm"
                disabled={openingSource}
                onClick={() => void handleOpenSourceDelegation()}
              >
                {openingSource ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <ExternalLink className="h-3.5 w-3.5" />
                )}
                查看来源调研会话
              </Button>
            )}

            <div className="ml-auto inline-flex items-center rounded-lg border border-line bg-base p-0.5 text-xs">
              <button
                type="button"
                onClick={() => setViewMode("structured")}
                className={clsx(
                  "inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 font-medium transition-colors",
                  viewMode === "structured" ? "bg-elevated text-fg" : "text-fg-4 hover:text-fg-2",
                )}
              >
                <Layers className="h-3.5 w-3.5" />
                结构化视图
              </button>
              <button
                type="button"
                onClick={() => setViewMode("markdown")}
                className={clsx(
                  "inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 font-medium transition-colors",
                  viewMode === "markdown" ? "bg-elevated text-fg" : "text-fg-4 hover:text-fg-2",
                )}
              >
                <FileText className="h-3.5 w-3.5" />
                完整 6 节 Markdown
              </button>
            </div>
          </div>
        </header>

        {/* Scrollable Body */}
        <div className="min-h-0 flex-1 space-y-6 overflow-y-auto px-5 py-5">
          {profile.lastError && (
            <div className="flex items-start gap-2 rounded-xl border border-status-error-border/35 bg-status-error-bg px-3.5 py-2.5 text-xs text-status-error-fg">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
              <div className="min-w-0 flex-1">
                <div className="font-semibold">最近一次画像探索失败</div>
                <p className="mt-0.5 break-words opacity-90">{profile.lastError}</p>
              </div>
            </div>
          )}

          {/* Upper Section: Structured or Full Markdown */}
          {viewMode === "markdown" ? (
            <div className="rounded-xl border border-line bg-base p-4">
              {profile.profileMarkdown ? (
                <div className="markdown-body text-sm leading-relaxed text-fg-2">
                  <MarkdownContent>{profile.profileMarkdown}</MarkdownContent>
                </div>
              ) : (
                <div className="py-8 text-center text-xs text-fg-4">
                  尚未生成完整 Markdown 画像，可点击上方「重新生成画像」执行 L0 只读探索。
                </div>
              )}
            </div>
          ) : structured ? (
            <div className="space-y-4">
              {/* 1. Positioning */}
              <div className="rounded-xl border border-line bg-base p-4">
                <h3 className="text-xs font-semibold uppercase tracking-wider text-fg-4">1. 定位与归属</h3>
                <p className="mt-2 text-sm leading-relaxed text-fg">
                  {profile.summaryOneLiner || structured.positioning.summary || "未在仓库中明确"}
                </p>
                <div className="mt-2.5 flex flex-wrap gap-2 text-xs text-fg-3">
                  <span className="rounded-md bg-elevated px-2 py-0.5">
                    业务域：<strong className="text-fg">{profile.domainGroup}</strong>
                  </span>
                  {structured.positioning.ownership && (
                    <span className="rounded-md bg-elevated px-2 py-0.5">
                      归属：<strong className="text-fg">{structured.positioning.ownership}</strong>
                    </span>
                  )}
                  {structured.positioning.stage && (
                    <span className="rounded-md bg-elevated px-2 py-0.5">
                      阶段：<strong className="text-fg">{structured.positioning.stage}</strong>
                    </span>
                  )}
                </div>
              </div>

              {/* 2. Capabilities & Non-Goals */}
              <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                <div className="rounded-xl border border-line bg-base p-4">
                  <h3 className="text-xs font-semibold uppercase tracking-wider text-fg-4">2. 核心能力</h3>
                  {structured.capabilities.length > 0 ? (
                    <ul className="mt-2 space-y-1.5 text-xs leading-relaxed text-fg-2">
                      {structured.capabilities.map((cap) => (
                        <li key={cap} className="flex items-start gap-1.5">
                          <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-status-success-fg" />
                          <span>{cap}</span>
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p className="mt-2 text-xs text-fg-5">未明确核心能力</p>
                  )}
                </div>

                <div className="rounded-xl border border-line bg-base p-4">
                  <h3 className="text-xs font-semibold uppercase tracking-wider text-fg-4">明确边界 / 非目标</h3>
                  {structured.nonGoals.length > 0 ? (
                    <ul className="mt-2 space-y-1.5 text-xs leading-relaxed text-fg-3">
                      {structured.nonGoals.map((item) => (
                        <li key={item} className="flex items-start gap-1.5">
                          <XCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-fg-5" />
                          <span>{item}</span>
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p className="mt-2 text-xs text-fg-5">未明确非目标边界</p>
                  )}
                </div>
              </div>

              {/* 3. Tech Stack & Env Constraints */}
              <div className="rounded-xl border border-line bg-base p-4">
                <h3 className="text-xs font-semibold uppercase tracking-wider text-fg-4">3. 技术栈与运行环境</h3>
                <div className="mt-2.5 space-y-2.5">
                  <div>
                    <div className="text-[11px] font-medium text-fg-4">技术栈</div>
                    <div className="mt-1 flex flex-wrap gap-1.5">
                      {structured.techStack.length > 0 ? (
                        structured.techStack.map((tech) => (
                          <span
                            key={tech}
                            className="rounded-md border border-status-info-border/30 bg-status-info-bg px-2 py-0.5 font-mono text-[11px] text-status-info-fg"
                          >
                            {tech}
                          </span>
                        ))
                      ) : (
                        <span className="text-xs text-fg-5">未记录</span>
                      )}
                    </div>
                  </div>
                  <div>
                    <div className="text-[11px] font-medium text-fg-4">运行环境约束</div>
                    <div className="mt-1 flex flex-wrap gap-1.5">
                      {structured.envConstraints.length > 0 ? (
                        structured.envConstraints.map((env) => (
                          <span
                            key={env}
                            className="rounded-md border border-status-warning-border/30 bg-status-warning-bg px-2 py-0.5 font-mono text-[11px] text-status-warning-fg"
                          >
                            {env}
                          </span>
                        ))
                      ) : (
                        <span className="text-xs text-fg-5">无特殊环境约束</span>
                      )}
                    </div>
                  </div>
                </div>
              </div>

              {/* 4. Relations & Protocols */}
              <div className="rounded-xl border border-line bg-base p-4">
                <h3 className="text-xs font-semibold uppercase tracking-wider text-fg-4">4. 上下游关系与协议</h3>
                <div className="mt-2.5 grid grid-cols-1 gap-3 sm:grid-cols-3">
                  <div>
                    <div className="flex items-center gap-1 text-[11px] font-medium text-fg-4">
                      <ArrowDownLeft className="h-3 w-3" />
                      上游依赖
                    </div>
                    <div className="mt-1.5 flex flex-wrap gap-1">
                      {structured.relations.upstream.length > 0 ? (
                        structured.relations.upstream.map((up) => (
                          <span key={up} className="rounded bg-elevated px-2 py-0.5 text-xs text-fg-2">
                            {up}
                          </span>
                        ))
                      ) : (
                        <span className="text-xs text-fg-5">无</span>
                      )}
                    </div>
                  </div>

                  <div>
                    <div className="flex items-center gap-1 text-[11px] font-medium text-fg-4">
                      <ArrowUpRight className="h-3 w-3" />
                      下游消费方
                    </div>
                    <div className="mt-1.5 flex flex-wrap gap-1">
                      {structured.relations.downstream.length > 0 ? (
                        structured.relations.downstream.map((down) => (
                          <span key={down} className="rounded bg-elevated px-2 py-0.5 text-xs text-fg-2">
                            {down}
                          </span>
                        ))
                      ) : (
                        <span className="text-xs text-fg-5">无</span>
                      )}
                    </div>
                  </div>

                  <div>
                    <div className="text-[11px] font-medium text-fg-4">通信协议 / 接口</div>
                    <div className="mt-1.5 flex flex-wrap gap-1">
                      {structured.relations.protocols.length > 0 ? (
                        structured.relations.protocols.map((proto) => (
                          <span
                            key={proto}
                            className="rounded border border-line bg-surface px-2 py-0.5 font-mono text-[11px] text-fg-2"
                          >
                            {proto}
                          </span>
                        ))
                      ) : (
                        <span className="text-xs text-fg-5">无</span>
                      )}
                    </div>
                  </div>
                </div>
              </div>

              {/* 5. Verify Commands */}
              <div className="rounded-xl border border-line bg-base p-4">
                <div className="flex items-center justify-between gap-2">
                  <h3 className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-fg-4">
                    <Terminal className="h-3.5 w-3.5" />
                    5. 机械验收命令
                  </h3>
                  {structured.verifyCommands.sources && structured.verifyCommands.sources.length > 0 && (
                    <span className="font-mono text-[10px] text-fg-5">
                      来源：{structured.verifyCommands.sources.join(", ")}
                    </span>
                  )}
                </div>
                <div className="mt-2.5 space-y-2">
                  {structured.verifyCommands.build && (
                    <CopyCommandRow label="Build" command={structured.verifyCommands.build} />
                  )}
                  {structured.verifyCommands.test && (
                    <CopyCommandRow label="Test" command={structured.verifyCommands.test} />
                  )}
                  {structured.verifyCommands.lint && (
                    <CopyCommandRow label="Lint" command={structured.verifyCommands.lint} />
                  )}
                  {!structured.verifyCommands.build &&
                    !structured.verifyCommands.test &&
                    !structured.verifyCommands.lint && (
                      <p className="text-xs text-fg-5">未识别到可执行的构建/测试/检查命令</p>
                    )}
                </div>
              </div>

              {/* 6. High-Risk Redlines */}
              <div className="rounded-xl border border-status-error-border/35 bg-status-error-bg/50 p-4">
                <h3 className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-danger">
                  <ShieldAlert className="h-3.5 w-3.5" />
                  6. 高危红线与协作规范
                </h3>
                <div className="mt-2.5 space-y-3">
                  <div>
                    <div className="text-[11px] font-medium text-fg-3">高危路径</div>
                    <div className="mt-1 flex flex-wrap gap-1.5">
                      {structured.redlines.highRiskPaths.length > 0 ? (
                        structured.redlines.highRiskPaths.map((p) => (
                          <code
                            key={p}
                            className="rounded border border-status-error-border/35 bg-status-error-bg px-2 py-0.5 font-mono text-[11px] text-status-error-fg"
                          >
                            {p}
                          </code>
                        ))
                      ) : (
                        <span className="text-xs text-fg-5">未标注高危路径</span>
                      )}
                    </div>
                  </div>
                  <div>
                    <div className="text-[11px] font-medium text-fg-3">协作规范</div>
                    {structured.redlines.collaborationRules.length > 0 ? (
                      <ul className="mt-1 space-y-1 text-xs leading-relaxed text-fg-2">
                        {structured.redlines.collaborationRules.map((rule) => (
                          <li key={rule} className="flex items-start gap-1.5">
                            <span className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-status-error-solid" />
                            <span>{rule}</span>
                          </li>
                        ))}
                      </ul>
                    ) : (
                      <p className="mt-1 text-xs text-fg-5">未标注协作规范</p>
                    )}
                  </div>
                </div>
              </div>
            </div>
          ) : (
            <div className="rounded-xl border border-dashed border-line bg-base/60 p-6 text-center">
              <p className="text-sm font-medium text-fg">尚未生成结构化画像</p>
              <p className="mt-1 text-xs text-fg-4">
                点击上方「重新生成画像」执行 L0 只读探索，或直接在下方人工治理区补充业务域与人工备注。
              </p>
            </div>
          )}

          {/* Lower Section: Human Governance (never overwritten by machine refresh) */}
          <div className="rounded-xl border border-status-running-border/35 bg-status-running-bg/45 p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 className="flex items-center gap-1.5 text-sm font-semibold text-fg">
                  <Lock className="h-4 w-4 text-purple" />
                  人工治理区（刷新不覆盖）
                </h3>
                <p className="mt-0.5 text-xs text-fg-4">
                  人工备注永久保留；勾选字段锁定后，自动 L0 刷新不会覆盖这些字段。
                </p>
              </div>
              <Button variant="primary" size="sm" disabled={saving || !isDirty} onClick={() => void handleSave()}>
                {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />}
                {saving ? "保存中…" : "保存人工治理"}
              </Button>
            </div>

            <div className="mt-4 space-y-4">
              {/* domainGroup + pin toggle */}
              <div>
                <div className="flex items-center justify-between gap-2">
                  <label htmlFor="profile-domain-group" className="text-xs font-medium text-fg-2">
                    业务域分组 (domainGroup)
                  </label>
                  <button
                    type="button"
                    aria-pressed={pinnedSet.has("domainGroup")}
                    onClick={() => togglePin("domainGroup")}
                    className={clsx(
                      "inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] font-medium transition-colors",
                      pinnedSet.has("domainGroup")
                        ? "bg-status-running-bg text-status-running-fg ring-1 ring-inset ring-status-running-border/40"
                        : "bg-elevated text-fg-4 hover:text-fg-2",
                    )}
                  >
                    {pinnedSet.has("domainGroup") ? <Lock className="h-3 w-3" /> : <Unlock className="h-3 w-3" />}
                    {pinnedSet.has("domainGroup") ? "已锁定" : "锁定字段"}
                  </button>
                </div>
                <TextInput
                  id="profile-domain-group"
                  value={domainGroup}
                  onChange={(e) => setDomainGroup(e.target.value)}
                  placeholder="例如：platform / backend / frontend / infra"
                  className="mt-1.5 text-xs"
                />
              </div>

              {/* summaryOneLiner + pin toggle */}
              <div>
                <div className="flex items-center justify-between gap-2">
                  <label htmlFor="profile-summary-oneliner" className="text-xs font-medium text-fg-2">
                    一句话定位 (summaryOneLiner)
                  </label>
                  <button
                    type="button"
                    aria-pressed={pinnedSet.has("summaryOneLiner")}
                    onClick={() => togglePin("summaryOneLiner")}
                    className={clsx(
                      "inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] font-medium transition-colors",
                      pinnedSet.has("summaryOneLiner")
                        ? "bg-status-running-bg text-status-running-fg ring-1 ring-inset ring-status-running-border/40"
                        : "bg-elevated text-fg-4 hover:text-fg-2",
                    )}
                  >
                    {pinnedSet.has("summaryOneLiner") ? <Lock className="h-3 w-3" /> : <Unlock className="h-3 w-3" />}
                    {pinnedSet.has("summaryOneLiner") ? "已锁定" : "锁定字段"}
                  </button>
                </div>
                <TextInput
                  id="profile-summary-oneliner"
                  value={summaryOneLiner}
                  onChange={(e) => setSummaryOneLiner(e.target.value)}
                  placeholder="用一句话概括该仓库的核心职责与上下游角色"
                  className="mt-1.5 text-xs"
                />
              </div>

              {/* Additional pinned fields toggles */}
              <div>
                <div className="text-xs font-medium text-fg-2">其他字段防覆盖锁定 (pinnedFields)</div>
                <div className="mt-1.5 flex flex-wrap gap-1.5">
                  {EXTRA_PINNABLE_FIELDS.map((item) => {
                    const active = pinnedSet.has(item.key)
                    return (
                      <button
                        key={item.key}
                        type="button"
                        aria-pressed={active}
                        onClick={() => togglePin(item.key)}
                        className={clsx(
                          "inline-flex items-center gap-1 rounded-md border px-2 py-1 text-[11px] font-medium transition-colors",
                          active
                            ? "border-status-running-border/45 bg-status-running-bg text-status-running-fg"
                            : "border-line bg-base text-fg-4 hover:border-line-hard hover:text-fg-2",
                        )}
                      >
                        {active ? <Lock className="h-3 w-3" /> : <Unlock className="h-3 w-3" />}
                        {item.label}
                      </button>
                    )
                  })}
                </div>
              </div>

              {/* humanNotes */}
              <div>
                <div className="flex items-center justify-between gap-2">
                  <label htmlFor="profile-human-notes" className="text-xs font-medium text-fg-2">
                    人工备注 (humanNotes · 支持 Markdown)
                  </label>
                  <button
                    type="button"
                    onClick={() => setNotesPreview((v) => !v)}
                    className="rounded-md bg-elevated px-2 py-0.5 text-[11px] font-medium text-fg-3 hover:text-fg"
                  >
                    {notesPreview ? "编辑源码" : "预览渲染"}
                  </button>
                </div>
                {notesPreview ? (
                  <div className="mt-1.5 min-h-[112px] rounded-lg border border-line bg-base p-3 text-xs text-fg-2">
                    {humanNotes.trim() ? (
                      <div className="markdown-body leading-relaxed">
                        <MarkdownContent>{humanNotes}</MarkdownContent>
                      </div>
                    ) : (
                      <span className="text-fg-5">暂无人工备注</span>
                    )}
                  </div>
                ) : (
                  <TextAreaInput
                    id="profile-human-notes"
                    rows={5}
                    value={humanNotes}
                    onChange={(e) => setHumanNotes(e.target.value)}
                    placeholder="补充指挥官派单必须知晓的业务背景、发布窗口、特例约束或负责人约定…"
                    className="mt-1.5 font-mono text-xs"
                  />
                )}
              </div>
            </div>
          </div>
        </div>
      </section>
    </div>
  )
}
