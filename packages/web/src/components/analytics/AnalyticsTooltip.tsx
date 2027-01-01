import { formatCost } from "../../lib/format"

export interface AnalyticsTooltipProps {
  active?: boolean
  label?: string | number
  payload?: Array<{ dataKey?: string | number; value?: number }>
}

export function AnalyticsTooltip({ active, label, payload }: AnalyticsTooltipProps) {
  if (!active || !payload || payload.length === 0) return null
  const userCost = payload.find((p) => p.dataKey === "userCost")?.value ?? 0
  const systemCost = payload.find((p) => p.dataKey === "systemCost")?.value ?? 0
  const total = userCost + systemCost
  return (
    <div className="fs-popover min-w-[144px] rounded-xl px-3 py-2">
      <div className="truncate text-[11px] font-semibold text-fg">{label}</div>
      <div className="mt-1.5 space-y-1 text-[11px]">
        <div className="flex items-center justify-between gap-4 text-fg-2">
          <span className="flex items-center gap-1.5">
            <span className="h-2 w-2 rounded-full bg-action-primary" />
            用户
          </span>
          <span className="font-mono tabular-nums">{formatCost(userCost)}</span>
        </div>
        <div className="flex items-center justify-between gap-4 text-fg-2">
          <span className="flex items-center gap-1.5">
            <span className="h-2 w-2 rounded-full bg-status-info-solid" />
            系统
          </span>
          <span className="font-mono tabular-nums">{formatCost(systemCost)}</span>
        </div>
        <div className="flex items-center justify-between gap-4 border-t border-line/70 pt-1 font-medium text-fg">
          <span>合计</span>
          <span className="font-mono tabular-nums">{formatCost(total)}</span>
        </div>
      </div>
    </div>
  )
}
