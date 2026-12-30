import clsx from "clsx"
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ExternalLink,
  FileCheck2,
  GitMerge,
  Globe,
  Loader2,
  ShieldAlert,
  X,
  XCircle,
} from "lucide-react"
import { useState } from "react"
import type { ApprovalGateType, CommanderApproval, RiskLevel } from "../lib/api-client"
import { decideCommanderApproval } from "../lib/api-client"
import { useToastStore } from "../stores/toast-store"
import { MarkdownContent } from "./MarkdownContent"

const GATE_META: Record<ApprovalGateType, { label: string; icon: typeof FileCheck2; badgeClass: string }> = {
  plan: {
    label: "方案签字",
    icon: FileCheck2,
    badgeClass: "bg-blue-500/12 text-blue-400 ring-blue-500/25",
  },
  escalation: {
    label: "熔断升级",
    icon: ShieldAlert,
    badgeClass: "bg-amber-500/15 text-amber-400 ring-amber-500/30",
  },
  merge: {
    label: "合入验收",
    icon: GitMerge,
    badgeClass: "bg-purple-500/12 text-purple-400 ring-purple-500/25",
  },
  external: {
    label: "外部发布",
    icon: Globe,
    badgeClass: "bg-red-500/12 text-danger ring-red-500/25",
  },
}

const RISK_META: Record<RiskLevel, string> = {
  L0: "bg-elevated text-fg-4 ring-line",
  L1: "bg-emerald-500/12 text-emerald-400 ring-emerald-500/25",
  L2: "bg-amber-500/12 text-amber-400 ring-amber-500/25",
  L3: "bg-red-500/12 text-danger ring-red-500/25",
}

function formatTime(ts: number): string {
  const diff = Math.max(0, Date.now() - ts)
  const mins = Math.floor(diff / 60_000)
  if (mins < 1) return "刚刚"
  if (mins < 60) return `${mins} 分钟前`
  const hours = Math.floor(mins / 60)
  if (hours < 24) return `${hours} 小时前`
  return new Date(ts).toLocaleDateString()
}

export function CommanderApprovalCard({
  approval,
  compact = false,
  onDecided,
  onOpenSession,
}: {
  approval: CommanderApproval
  compact?: boolean
  onDecided?: (updated: CommanderApproval, woken: boolean) => void
  onOpenSession?: (sessionId: string) => void
}) {
  const addToast = useToastStore((s) => s.addToast)
  const [selectedOption, setSelectedOption] = useState<string>(approval.options[0] ?? "")
  const [note, setNote] = useState("")
  const [submitting, setSubmitting] = useState<"approved" | "rejected" | "cancelled" | null>(null)

  const gate = GATE_META[approval.gateType] ?? GATE_META.plan
  const GateIcon = gate.icon
  const isPending = approval.status === "pending"

  const handleDecision = async (decision: "approved" | "rejected" | "cancelled") => {
    if (submitting) return
    setSubmitting(decision)
    try {
      const res = await decideCommanderApproval(approval.id, {
        decision,
        note: note.trim() || undefined,
        selectedOption: decision === "approved" && selectedOption ? selectedOption : undefined,
      })
      addToast(
        decision === "approved"
          ? res.woken
            ? "已批准，正在唤醒指挥官继续执行"
            : "已记录批准决定"
          : decision === "rejected"
            ? res.woken
              ? "已打回并发送修改意见给指挥官"
              : "已记录打回决定"
            : "已取消该审批请求",
        decision === "approved" ? "success" : "info",
      )
      onDecided?.(res.approval, res.woken)
    } catch (err) {
      addToast(err instanceof Error ? err.message : "提交审批决定失败", "error")
    } finally {
      setSubmitting(null)
    }
  }

  return (
    <div
      className={clsx(
        "rounded-xl border bg-surface transition-colors",
        isPending ? "border-amber-500/40 ring-1 ring-amber-500/15" : "border-line",
        compact ? "p-3" : "p-4",
      )}
    >
      {/* Top badges */}
      <div className="flex flex-wrap items-center gap-1.5">
        <span
          className={clsx(
            "inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium ring-1 ring-inset",
            gate.badgeClass,
          )}
        >
          <GateIcon className="h-3 w-3" />
          {gate.label}
        </span>
        <span
          className={clsx(
            "inline-flex items-center rounded-full px-1.5 py-0.5 font-mono text-[10px] font-semibold ring-1 ring-inset",
            RISK_META[approval.riskLevel],
          )}
        >
          {approval.riskLevel}
        </span>
        {!isPending && (
          <span
            className={clsx(
              "inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-medium",
              approval.status === "approved"
                ? "bg-emerald-500/12 text-emerald-400"
                : approval.status === "rejected"
                  ? "bg-red-500/12 text-danger"
                  : "bg-elevated text-fg-4",
            )}
          >
            {approval.status === "approved" ? (
              <>
                <CheckCircle2 className="h-3 w-3" /> 已批准
              </>
            ) : approval.status === "rejected" ? (
              <>
                <XCircle className="h-3 w-3" /> 已打回
              </>
            ) : (
              "已取消"
            )}
          </span>
        )}
        <span className="ml-auto text-[10px] text-fg-5">{formatTime(approval.createdAt)}</span>
      </div>

      {/* Title & 1-minute decision brief */}
      <h4 className="mt-2 text-sm font-semibold text-fg">{approval.title}</h4>
      <div className="mt-1.5 text-xs leading-relaxed text-fg-3">
        <MarkdownContent>{approval.summary}</MarkdownContent>
      </div>

      {/* Evidence checklist */}
      {approval.evidence.length > 0 && (
        <div className="mt-2.5 rounded-lg border border-line/80 bg-base/70 p-2.5">
          <div className="text-[10px] font-semibold uppercase tracking-wider text-fg-4">客观验证证据</div>
          <ul className="mt-1 space-y-1">
            {approval.evidence.map((item, idx) => (
              <li key={idx} className="flex items-start gap-1.5 text-xs text-fg-2">
                <Check className="mt-0.5 h-3 w-3 shrink-0 text-emerald-400" />
                <span>{item}</span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* Risks */}
      {approval.risks.length > 0 && (
        <div className="mt-2 rounded-lg border border-amber-500/20 bg-amber-500/5 p-2.5">
          <div className="text-[10px] font-semibold uppercase tracking-wider text-amber-400">风险与注意事项</div>
          <ul className="mt-1 space-y-1">
            {approval.risks.map((item, idx) => (
              <li key={idx} className="flex items-start gap-1.5 text-xs text-fg-3">
                <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0 text-amber-400" />
                <span>{item}</span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* Related PR / Delegations */}
      {(approval.relatedPrUrl || approval.relatedDelegationIds.length > 0 || onOpenSession) && (
        <div className="mt-2.5 flex flex-wrap items-center gap-1.5 text-[11px]">
          {approval.relatedPrUrl && (
            <a
              href={approval.relatedPrUrl}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 rounded-md border border-line bg-base px-2 py-0.5 text-blue-400 hover:border-blue-500/50"
            >
              <ExternalLink className="h-3 w-3" />
              查看 PR
            </a>
          )}
          {approval.relatedDelegationIds.map((delId) => (
            <span
              key={delId}
              className="rounded-md border border-line/70 bg-elevated px-1.5 py-0.5 font-mono text-[10px] text-fg-4"
            >
              {delId}
            </span>
          ))}
          {onOpenSession && (
            <button
              type="button"
              onClick={() => onOpenSession(approval.sessionId)}
              className="ml-auto text-[11px] font-medium text-blue-400 hover:underline"
            >
              定位对话
            </button>
          )}
        </div>
      )}

      {/* Decision controls or recorded result */}
      {isPending ? (
        <div className="mt-3 space-y-2 border-t border-line pt-3">
          {approval.options.length > 0 && (
            <div className="flex flex-wrap gap-1.5">
              {approval.options.map((opt) => (
                <button
                  key={opt}
                  type="button"
                  onClick={() => setSelectedOption(opt)}
                  className={clsx(
                    "rounded-md border px-2.5 py-1 text-xs transition-colors",
                    selectedOption === opt
                      ? "border-blue-500 bg-blue-500/15 font-medium text-blue-400"
                      : "border-line bg-base text-fg-3 hover:border-line-hard hover:text-fg",
                  )}
                >
                  {opt}
                </button>
              ))}
            </div>
          )}

          <textarea
            value={note}
            onChange={(e) => setNote(e.target.value)}
            rows={2}
            placeholder="补充审批意见或打回修改要求（可选，会回传给指挥官并沉淀为长期偏好）…"
            className="w-full resize-none rounded-lg border border-line bg-base px-2.5 py-1.5 text-xs text-fg placeholder:text-fg-5 focus:border-blue-500 focus:outline-none"
          />

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={submitting !== null}
              onClick={() => void handleDecision("approved")}
              className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-emerald-500 disabled:opacity-50"
            >
              {submitting === "approved" ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Check className="h-3.5 w-3.5" />
              )}
              批准继续
            </button>
            <button
              type="button"
              disabled={submitting !== null}
              onClick={() => void handleDecision("rejected")}
              className="inline-flex items-center gap-1.5 rounded-lg border border-red-500/40 bg-red-500/10 px-3 py-1.5 text-xs font-medium text-danger transition-colors hover:bg-red-500/20 disabled:opacity-50"
            >
              {submitting === "rejected" ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <X className="h-3.5 w-3.5" />
              )}
              打回修改
            </button>
            <button
              type="button"
              disabled={submitting !== null}
              onClick={() => void handleDecision("cancelled")}
              className="ml-auto rounded-lg px-2 py-1 text-[11px] text-fg-4 hover:bg-elevated hover:text-fg-2 disabled:opacity-50"
            >
              取消
            </button>
          </div>
        </div>
      ) : (
        (approval.decidedOption || approval.decisionNote) && (
          <div className="mt-2.5 border-t border-line/70 pt-2 text-xs text-fg-4">
            {approval.decidedOption && (
              <div>
                <span className="text-fg-5">已选方案：</span>
                <span className="font-medium text-fg-2">{approval.decidedOption}</span>
              </div>
            )}
            {approval.decisionNote && (
              <div className="mt-0.5">
                <span className="text-fg-5">审批意见：</span>
                <span className="text-fg-3">{approval.decisionNote}</span>
              </div>
            )}
          </div>
        )
      )}
    </div>
  )
}
