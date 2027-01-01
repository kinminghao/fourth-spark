import clsx from "clsx"
import { ArrowRight, CheckCircle2, HelpCircle, Layers, Loader2, Square, XCircle } from "lucide-react"
import type { DelegationStatus } from "../lib/api-client"
import type { OrchestrationWave } from "../lib/delegation-clusters"

function waveStatusStyle(status: DelegationStatus): {
  pill: string
  icon: typeof Loader2
  spin?: boolean
} {
  switch (status) {
    case "running":
      return {
        pill: "border-status-running-border/40 bg-status-running-bg text-status-running-fg",
        icon: Loader2,
        spin: true,
      }
    case "needs_input":
      return { pill: "border-status-warning-border/40 bg-status-warning-bg text-status-warning-fg", icon: HelpCircle }
    case "failed":
      return { pill: "border-status-error-border/40 bg-status-error-bg text-status-error-fg", icon: XCircle }
    case "completed":
      return { pill: "border-status-success-border/35 bg-status-success-bg text-status-success-fg", icon: CheckCircle2 }
    case "cancelled":
      return { pill: "border-line bg-elevated text-fg-4", icon: Square }
  }
}

export function OrchestrationRoundsBar({
  waves,
  totalSessions,
  reusedSessionCount,
  selectedWave,
  onSelectWave,
  compact = false,
}: {
  waves: readonly OrchestrationWave[]
  totalSessions: number
  reusedSessionCount: number
  selectedWave?: number | null
  onSelectWave?: (waveIndex: number | null) => void
  compact?: boolean
}) {
  if (waves.length === 0) return null

  return (
    <div className={clsx("border-b border-line/70 bg-base/45", compact ? "px-2.5 py-2" : "px-3 py-2")}>
      <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2 text-[10px] text-fg-4">
        <span className="inline-flex items-center gap-1 font-medium text-fg-3">
          <Layers className="h-3 w-3 text-status-running-fg" />
          整体编排轮次（共 {waves.length} 轮 · {totalSessions} 个会话
          {reusedSessionCount > 0 ? `，含 ${reusedSessionCount} 个复用会话` : ""}）
        </span>
        {selectedWave != null && onSelectWave && (
          <button type="button" onClick={() => onSelectWave(null)} className="text-[10px] text-link hover:underline">
            显示全部轮次
          </button>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-1.5">
        {waves.map((wave, idx) => {
          const style = waveStatusStyle(wave.status)
          const Icon = style.icon
          const isSelected = selectedWave === wave.waveIndex
          const sessionTags = [...new Set(wave.steps.map((s) => `S${s.sessionIndex}`))].join("+")
          const tooltip = wave.steps
            .map((s) => `[会话 #${s.sessionIndex} · 阶段 ${s.phase}] ${s.title} (${s.riskLevel})`)
            .join("\n")

          return (
            <div key={wave.waveIndex} className="inline-flex items-center gap-1">
              <button
                type="button"
                title={tooltip}
                onClick={() => onSelectWave?.(isSelected ? null : wave.waveIndex)}
                className={clsx(
                  "inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[10px] font-medium transition-all",
                  style.pill,
                  onSelectWave && "cursor-pointer hover:brightness-110",
                  !onSelectWave && "cursor-default",
                  isSelected && "ring-2 ring-selected/70",
                )}
              >
                <Icon className={clsx("h-2.5 w-2.5 shrink-0", style.spin && "animate-spin")} />
                <span>第 {wave.waveIndex} 轮</span>
                <span className="font-mono opacity-80">({sessionTags})</span>
                {wave.steps.length > 1 ? (
                  <span className="opacity-80">· {wave.steps.length} 并行</span>
                ) : (
                  !compact && <span className="max-w-[140px] truncate opacity-85">· {wave.steps[0]?.title}</span>
                )}
              </button>
              {idx < waves.length - 1 && <ArrowRight className="h-2.5 w-2.5 shrink-0 text-fg-5" />}
            </div>
          )
        })}
      </div>
    </div>
  )
}
