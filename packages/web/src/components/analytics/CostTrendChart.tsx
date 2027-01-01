import { BarChart3 } from "lucide-react"
import { useMemo } from "react"
import { Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts"
import type { AnalyticsGroup } from "../../lib/api-client"
import { formatCost } from "../../lib/format"
import { useAnalyticsStore } from "../../stores/analytics-store"
import { EmptyState } from "../ui"
import { AnalyticsTooltip } from "./AnalyticsTooltip"

interface TrendPoint {
  date: string
  userCost: number
  systemCost: number
}

function buildTrend(groups: AnalyticsGroup[] | undefined): TrendPoint[] {
  if (!groups || groups.length === 0) return []
  const byDate = new Map<string, TrendPoint>()
  for (const g of groups) {
    const date = g.date ?? g.label
    if (!date) continue
    let point = byDate.get(date)
    if (!point) {
      point = { date, userCost: 0, systemCost: 0 }
      byDate.set(date, point)
    }
    if (g.isSystem) point.systemCost += g.cost
    else point.userCost += g.cost
  }
  return Array.from(byDate.values()).sort((a, b) => a.date.localeCompare(b.date))
}

export function CostTrendChart() {
  const dayData = useAnalyticsStore((s) => s.dayData)
  const data = useMemo(() => buildTrend(dayData?.groups), [dayData])

  return (
    <div className="fs-card rounded-xl p-4">
      <div className="flex items-center justify-between">
        <h2 className="text-sm font-semibold text-fg">花费趋势</h2>
        <div className="flex items-center gap-3 text-[11px] text-fg-4">
          <span className="flex items-center gap-1.5">
            <span className="h-2 w-2 rounded-full bg-action-primary" />
            用户
          </span>
          <span className="flex items-center gap-1.5">
            <span className="h-2 w-2 rounded-full bg-status-info-solid" />
            系统
          </span>
        </div>
      </div>
      {data.length === 0 ? (
        <EmptyState compact icon={<BarChart3 className="h-4 w-4" />} title="该时间范围内暂无趋势数据" />
      ) : (
        <div className="mt-3 h-[210px] md:h-[250px]">
          <ResponsiveContainer width="100%" height="100%">
            <BarChart data={data} margin={{ top: 8, right: 8, left: 0, bottom: 0 }}>
              <CartesianGrid stroke="var(--border-default)" strokeDasharray="3 3" vertical={false} />
              <XAxis dataKey="date" tick={{ fontSize: 11 }} stroke="var(--text-muted)" />
              <YAxis tick={{ fontSize: 11 }} stroke="var(--text-muted)" tickFormatter={(v: number) => formatCost(v)} />
              <Tooltip content={<AnalyticsTooltip />} cursor={{ fill: "var(--surface-hover)", opacity: 0.45 }} />
              <Bar dataKey="userCost" stackId="cost" fill="var(--action-primary)" radius={[3, 3, 0, 0]} />
              <Bar dataKey="systemCost" stackId="cost" fill="var(--status-info-solid)" radius={[3, 3, 0, 0]} />
            </BarChart>
          </ResponsiveContainer>
        </div>
      )}
    </div>
  )
}
