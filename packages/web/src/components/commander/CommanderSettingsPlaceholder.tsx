import { ArrowRight, Bot, Loader2, ShieldCheck, Sliders } from "lucide-react"
import { useEffect, useState } from "react"
import { useNavigate } from "react-router-dom"
import type { CommanderConfig } from "../../lib/api-client"
import * as api from "../../lib/api-client"
import { Button, StatusPill } from "../ui"

export function CommanderSettingsPlaceholder() {
  const navigate = useNavigate()
  const [config, setConfig] = useState<CommanderConfig | null>(null)
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    let cancelled = false
    void api
      .getCommanderConfig()
      .then((cfg) => {
        if (!cancelled) setConfig(cfg)
      })
      .catch(() => {
        if (!cancelled) setConfig(null)
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [])

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto bg-base">
      <div className="mx-auto w-full max-w-4xl space-y-4 px-4 py-6">
        <section className="rounded-xl border border-line bg-surface p-5">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="flex items-start gap-3">
              <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-blue-500/12 text-blue-400">
                <Sliders className="h-4 w-4" />
              </div>
              <div>
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="text-sm font-semibold text-fg">指挥官全局配置</h2>
                  <StatusPill tone="accent">M2-2 即将开放完整编辑</StatusPill>
                </div>
                <p className="mt-1 text-xs leading-relaxed text-fg-4">
                  当前展示后端已持久化的指挥官策略只读快照；交互式路由策略、仓库范围、人工审批阈值与全局红线编辑器将在下一步（M2-2）落地。
                </p>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <Button variant="secondary" size="sm" onClick={() => navigate("/agents")}>
                <Bot className="h-3.5 w-3.5" />
                管理指挥官 Agent
                <ArrowRight className="h-3.5 w-3.5" />
              </Button>
            </div>
          </div>

          {loading ? (
            <div className="flex items-center justify-center py-8">
              <Loader2 className="h-5 w-5 animate-spin text-fg-4" />
            </div>
          ) : config ? (
            <div className="mt-5 grid grid-cols-1 gap-3 md:grid-cols-3">
              <div className="rounded-lg border border-line bg-base p-3.5">
                <div className="text-[11px] font-semibold uppercase tracking-wider text-fg-4">仓库管辖范围</div>
                <div className="mt-2 font-mono text-xs text-fg">模式：{config.repoScope.mode}</div>
                {config.repoScope.domains && config.repoScope.domains.length > 0 && (
                  <div className="mt-1 text-[11px] text-fg-4">业务域：{config.repoScope.domains.join(", ")}</div>
                )}
                {config.repoScope.repoKeys && config.repoScope.repoKeys.length > 0 && (
                  <div className="mt-1 text-[11px] text-fg-4">指定仓库：{config.repoScope.repoKeys.length} 个</div>
                )}
              </div>

              <div className="rounded-lg border border-line bg-base p-3.5">
                <div className="text-[11px] font-semibold uppercase tracking-wider text-fg-4">路由与降级策略</div>
                <div className="mt-2 text-xs text-fg">
                  单节点并发上限：
                  <span className="font-mono font-semibold">{config.routingPolicy.maxConcurrencyPerNode}</span>
                </div>
                <div className="mt-1.5 text-[11px] text-fg-4">
                  降级顺序：<span className="font-mono">{config.routingPolicy.fallbackOrder.join(" → ")}</span>
                </div>
              </div>

              <div className="rounded-lg border border-line bg-base p-3.5">
                <div className="flex items-center gap-1 text-[11px] font-semibold uppercase tracking-wider text-fg-4">
                  <ShieldCheck className="h-3.5 w-3.5" />
                  治理与审批策略
                </div>
                <div className="mt-2 text-xs text-fg">
                  默认追问熔断轮次：
                  <span className="font-mono font-semibold">{config.governancePolicy.defaultMaxRounds}</span>
                </div>
                <div className="mt-1 text-[11px] text-fg-4">
                  L3 强制方案签字：{config.governancePolicy.requirePlanApprovalForL3 ? "已开启" : "已关闭"}
                </div>
                <div className="mt-1 text-[11px] text-fg-4">
                  全局红线条数：{config.governancePolicy.globalRedlines.length} 条
                </div>
              </div>
            </div>
          ) : (
            <div className="mt-5 rounded-lg border border-dashed border-line bg-base p-4 text-xs text-fg-4">
              暂未加载到指挥官配置快照。
            </div>
          )}
        </section>
      </div>
    </div>
  )
}
