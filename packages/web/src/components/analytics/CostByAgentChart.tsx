import { BarChart3 } from "lucide-react"
import { useMemo } from "react"
import { Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts"
import type { AnalyticsGroup } from "../../lib/api-client"
import { formatCost } from "../../lib/format"
import { useAnalyticsStore } from "../../stores/analytics-store"
import { EmptyState } from "../ui"
import { AnalyticsTooltip } from "./AnalyticsTooltip"

interface AgentRow {
  label: string
  userCost: number
  systemCost: number
}

function agentKey(g: AnalyticsGroup): string {
  return `${g.agent ?? "unknown"}-${g.modelId ?? "unknown"}-${g.customAgentId ?? "none"}`
}

function buildRows(groups: AnalyticsGroup[] | undefined): AgentRow[] {
  if (!groups || groups.length === 0) return []
  const byAgent = new Map<string, AgentRow>()
  for (const g of groups) {
    const key = agentKey(g)
    let row = byAgent.get(key)
    if (!row) {
      row = { label: g.isSystem ? `${g.label} (系统)` : g.label, userCost: 0, systemCost: 0 }
      byAgent.set(key, row)
    }
    if (g.isSystem) row.systemCost += g.cost
    else row.userCost += g.cost
  }
  return Array.from(byAgent.values())
    .filter((r) => r.userCost + r.systemCost > 0)
    .sort((a, b) => b.userCost + b.systemCost - (a.userCost + a.systemCost))
}

export function CostByAgentChart() {
  const agentData = useAnalyticsStore((s) => s.agentData)
  const rows = useMemo(() => buildRows(agentData?.groups), [agentData])

  return (
    <div className="fs-card rounded-xl p-4">
      <div className="flex items-center justify-between">
        <h2 className="text-sm font-semibold text-fg">按 Agent</h2>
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
      {rows.length === 0 ? (
        <EmptyState compact icon={<BarChart3 className="h-4 w-4" />} title="该时间范围内暂无消耗数据" />
      ) : (
        <div className="mt-3 h-[210px] md:h-[240px]">
          <ResponsiveContainer width="100%" height="100%">
            <BarChart data={rows} margin={{ top: 8, right: 8, left: 0, bottom: 0 }}>
              <CartesianGrid stroke="var(--border-default)" strokeDasharray="3 3" vertical={false} />
              <XAxis
                dataKey="label"
                tick={{ fontSize: 10 }}
                stroke="var(--text-muted)"
                interval={0}
                angle={-20}
                textAnchor="end"
                height={48}
              />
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
