import type {
  CommanderProfileRefreshMode,
  CommanderRepoProfileStatus,
  RuntimeAuthStatus,
  RuntimeHealthLevel,
  RuntimeQuotaStatus,
} from "../../lib/api-client"
import type { PillTone } from "../ui"

export const DEFAULT_DOMAIN_GROUP = "uncategorized"

export const CANONICAL_RUNTIMES = ["antigravity", "claude-code", "codex", "opencode"] as const

export const RUNTIME_DISPLAY_NAMES: Record<string, string> = {
  antigravity: "Antigravity",
  "claude-code": "Claude Code",
  codex: "Codex",
  opencode: "OpenCode",
}

export function getRuntimeDisplayName(runtimeId: string): string {
  return RUNTIME_DISPLAY_NAMES[runtimeId] ?? runtimeId
}

export function formatDomainGroupLabel(domainGroup: string): string {
  const trimmed = domainGroup.trim()
  if (!trimmed || trimmed === DEFAULT_DOMAIN_GROUP) return "未分组"
  return trimmed
}

export function formatRelativeTime(ts: number | null | undefined, now = Date.now()): string {
  if (!ts) return "未分析"
  const diff = Math.max(0, now - ts)
  const secs = Math.floor(diff / 1_000)
  if (secs < 45) return "刚刚"
  const mins = Math.floor(secs / 60)
  if (mins < 60) return `${mins} 分钟前`
  const hours = Math.floor(mins / 60)
  if (hours < 24) return `${hours} 小时前`
  const days = Math.floor(hours / 24)
  if (days < 30) return `${days} 天前`
  return new Date(ts).toLocaleDateString()
}

export function formatCooldownRemaining(cooldownUntil: number | undefined, now = Date.now()): string | null {
  if (!cooldownUntil || cooldownUntil <= now) return null
  const remainingSec = Math.ceil((cooldownUntil - now) / 1_000)
  const hours = Math.floor(remainingSec / 3_600)
  const mins = Math.floor((remainingSec % 3_600) / 60)
  const secs = remainingSec % 60
  if (hours > 0) {
    return `${hours}小时 ${mins.toString().padStart(2, "0")}分`
  }
  if (mins > 0) {
    return `${mins}分 ${secs.toString().padStart(2, "0")}秒`
  }
  return `${secs}秒`
}

export function formatPlatformLabel(platform: string | undefined): string {
  const p = (platform ?? "").trim().toLowerCase()
  if (p === "darwin") return "macOS"
  if (p === "linux") return "Linux"
  if (p === "win32") return "Windows"
  return platform || "unknown"
}

export const PROFILE_STATUS_META: Record<
  CommanderRepoProfileStatus,
  { label: string; shortLabel: string; tone: PillTone }
> = {
  ready: { label: "已就绪", shortLabel: "Ready", tone: "success" },
  stale: { label: "已过期", shortLabel: "Stale", tone: "warn" },
  empty: { label: "未建档", shortLabel: "Missing", tone: "neutral" },
  failed: { label: "失败", shortLabel: "Failed", tone: "danger" },
  refreshing: { label: "刷新中", shortLabel: "Refreshing", tone: "running" },
}

export const REFRESH_MODE_LABELS: Record<CommanderProfileRefreshMode, string> = {
  single: "单仓画像刷新",
  missing: "探索缺失仓",
  stale: "刷新过期仓",
  all: "全量画像刷新",
}

export const HEALTH_LEVEL_META: Record<RuntimeHealthLevel, { label: string; tone: PillTone }> = {
  healthy: { label: "健康", tone: "success" },
  degraded: { label: "降级", tone: "warn" },
  unavailable: { label: "不可用", tone: "danger" },
}

export const AUTH_STATUS_META: Record<RuntimeAuthStatus, { label: string; className: string }> = {
  authenticated: { label: "已登录", className: "text-status-success-fg" },
  unauthenticated: { label: "未登录", className: "text-status-error-fg" },
  expired: { label: "凭证过期", className: "text-status-error-fg" },
  unknown: { label: "未检测", className: "text-fg-5" },
}

export const QUOTA_STATUS_META: Record<RuntimeQuotaStatus, { label: string; className: string; barClassName: string }> =
  {
    ok: { label: "充足", className: "text-status-success-fg", barClassName: "bg-status-success-solid" },
    low: { label: "偏低", className: "text-status-warning-fg", barClassName: "bg-status-warning-solid" },
    exhausted: { label: "已耗尽", className: "text-status-error-fg", barClassName: "bg-status-error-solid" },
    unknown: { label: "未检测", className: "text-fg-5", barClassName: "bg-fg-5" },
  }
