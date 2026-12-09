import { BarChart3, Loader2 } from "lucide-react"
import { useEffect } from "react"
import { CostByAgentChart } from "../components/analytics/CostByAgentChart"
import { CostByRepoChart } from "../components/analytics/CostByRepoChart"
import { CostTrendChart } from "../components/analytics/CostTrendChart"
import { SummaryCards } from "../components/analytics/SummaryCards"
import { TimeRangeSelector } from "../components/analytics/TimeRangeSelector"
import { EmptyState, PageHeader } from "../components/ui"
import { useAnalyticsStore } from "../stores/analytics-store"

export function AnalyticsPage() {
  const loading = useAnalyticsStore((s) => s.loading)
  const repoData = useAnalyticsStore((s) => s.repoData)
  const dayData = useAnalyticsStore((s) => s.dayData)
  const agentData = useAnalyticsStore((s) => s.agentData)

  useEffect(() => {
    const store = useAnalyticsStore.getState()
    void store.loadAll()
    return store.startPolling()
  }, [])

  const hasLoaded = repoData !== null && dayData !== null && agentData !== null
  const isEmpty =
    hasLoaded &&
    (repoData?.groups.length ?? 0) === 0 &&
    (dayData?.groups.length ?? 0) === 0 &&
    (agentData?.groups.length ?? 0) === 0

  return (
    <div className="min-h-0 flex-1 overflow-y-auto p-4 md:p-6">
      <div className="mx-auto max-w-5xl space-y-5">
        <PageHeader
          icon={<BarChart3 className="h-4 w-4" />}
          title="费用统计"
          description="查看各仓库与协作者的 Token 消耗及费用趋势"
          actions={<TimeRangeSelector />}
        />

        {loading && !hasLoaded ? (
          <div className="flex items-center justify-center py-20">
            <Loader2 className="h-5 w-5 animate-spin text-fg-4" />
          </div>
        ) : isEmpty ? (
          <div className="fs-card rounded-2xl border-dashed">
            <EmptyState
              icon={<BarChart3 className="h-5 w-5" />}
              title="该时间范围内暂无消耗数据"
              description="尝试切换上方时间范围，或发起新的 Agent 任务后再来查看。"
            />
          </div>
        ) : (
          <>
            <SummaryCards />
            <CostTrendChart />
            <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
              <CostByRepoChart />
              <CostByAgentChart />
            </div>
          </>
        )}
      </div>
    </div>
  )
}
