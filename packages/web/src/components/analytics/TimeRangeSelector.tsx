import { useState } from "react"
import { useAnalyticsStore } from "../../stores/analytics-store"
import { Button, SegmentedControl } from "../ui"

const DAY_MS = 24 * 60 * 60 * 1000

type PresetKey = "today" | "7d" | "30d" | "custom"

interface Preset {
  key: Exclude<PresetKey, "custom">
  label: string
  compute: () => { from: number; to: number }
}

const PRESETS: Preset[] = [
  {
    key: "today",
    label: "今天",
    compute: () => {
      const now = new Date()
      const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
      return { from: midnight, to: Date.now() }
    },
  },
  {
    key: "7d",
    label: "7天",
    compute: () => {
      const to = Date.now()
      return { from: to - 7 * DAY_MS, to }
    },
  },
  {
    key: "30d",
    label: "30天",
    compute: () => {
      const to = Date.now()
      return { from: to - 30 * DAY_MS, to }
    },
  },
]

const RANGE_TOLERANCE_MS = 60_000

function isActivePreset(preset: Preset, range: { from: number; to: number }): boolean {
  const { from, to } = preset.compute()
  return Math.abs(from - range.from) < RANGE_TOLERANCE_MS && Math.abs(to - range.to) < RANGE_TOLERANCE_MS
}

function toDateStr(ms: number): string {
  const d = new Date(ms)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`
}

function fromDateStr(s: string, endOfDay: boolean): number {
  const [y, m, d] = s.split("-").map(Number)
  const date = new Date(y, m - 1, d)
  return endOfDay ? date.getTime() + DAY_MS - 1 : date.getTime()
}

export function TimeRangeSelector() {
  const timeRange = useAnalyticsStore((s) => s.timeRange)
  const setTimeRange = useAnalyticsStore((s) => s.setTimeRange)
  const [customOpen, setCustomOpen] = useState(false)
  const [customFrom, setCustomFrom] = useState(() => toDateStr(timeRange.from))
  const [customTo, setCustomTo] = useState(() => toDateStr(timeRange.to))

  const activePreset = PRESETS.find((p) => isActivePreset(p, timeRange))
  const currentValue: PresetKey = customOpen || !activePreset ? "custom" : activePreset.key

  const applyCustom = () => {
    if (!customFrom || !customTo) return
    const from = fromDateStr(customFrom, false)
    const to = fromDateStr(customTo, true)
    if (from >= to) return
    void setTimeRange(from, to)
  }

  return (
    <div className="flex flex-wrap items-center gap-2">
      <SegmentedControl
        ariaLabel="统计时间范围"
        value={currentValue}
        onChange={(next) => {
          if (next === "custom") {
            setCustomOpen((v) => !v)
            return
          }
          const preset = PRESETS.find((p) => p.key === next)
          if (!preset) return
          setCustomOpen(false)
          const { from, to } = preset.compute()
          void setTimeRange(from, to)
        }}
        options={[
          ...PRESETS.map((p) => ({ value: p.key as PresetKey, label: p.label })),
          { value: "custom" as PresetKey, label: "自定义" },
        ]}
      />
      {customOpen && (
        <div className="flex items-center gap-1.5">
          <input
            type="date"
            value={customFrom}
            onChange={(e) => setCustomFrom(e.target.value)}
            className="fs-input px-2 py-1 text-xs"
          />
          <span className="text-xs text-fg-4">—</span>
          <input
            type="date"
            value={customTo}
            onChange={(e) => setCustomTo(e.target.value)}
            className="fs-input px-2 py-1 text-xs"
          />
          <Button variant="primary" size="sm" onClick={applyCustom}>
            确定
          </Button>
        </div>
      )}
    </div>
  )
}
