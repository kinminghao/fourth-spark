import clsx from "clsx"
import { AlertTriangle, Box } from "lucide-react"
import { memo } from "react"
import type { PersistentPullRequest } from "../lib/api-client"
import { relativeTime } from "../lib/date-utils"
import { AgentBadge } from "./AgentBadge"
import { PeerBadge } from "./PeerBadge"
import { ActiveIndicator, StatusPill, TagPill } from "./ui"

export interface PrActiveAgent {
  id?: string | null
  name: string
  running?: boolean
}

function PrNumberBadge({ number, state }: { number: number; state: string }) {
  return (
    <span
      className={clsx(
        "flex h-7 min-w-10 shrink-0 items-center justify-center rounded-lg px-1.5 font-mono text-xs font-semibold tabular-nums ring-1 ring-inset",
        state === "merged"
          ? "bg-status-running-bg text-status-running-fg ring-status-running-border/35"
          : state === "closed"
            ? "bg-status-error-bg text-status-error-fg ring-status-error-border/35"
            : "bg-status-success-bg text-status-success-fg ring-status-success-border/35",
      )}
    >
      #{number}
    </span>
  )
}

function RepoBadgeChip({ name, onClick }: { name: string; onClick?: () => void }) {
  if (onClick) {
    return (
      <button
        type="button"
        onClick={onClick}
        title={`仅查看仓库 ${name}`}
        className="pointer-events-auto relative z-10 inline-flex max-w-[132px] shrink-0 items-center gap-1 rounded-md border border-line/80 bg-elevated/70 px-1.5 py-0.5 font-mono text-[10px] font-medium text-fg-3 transition-colors hover:border-selected/50 hover:bg-brand-tint hover:text-selected"
      >
        <Box className="h-2.5 w-2.5 shrink-0 opacity-75" />
        <span className="truncate">{name}</span>
      </button>
    )
  }
  return (
    <span className="inline-flex max-w-[132px] shrink-0 items-center gap-1 rounded-md border border-line/70 bg-elevated/60 px-1.5 py-0.5 font-mono text-[10px] font-medium text-fg-4">
      <Box className="h-2.5 w-2.5 shrink-0 opacity-75" />
      <span className="truncate">{name}</span>
    </span>
  )
}

function CompactPrRowInner({
  pr,
  isActive,
  activeAgent,
  repoBadge,
  onClickRepo,
  onSelect,
}: {
  pr: PersistentPullRequest
  isActive: boolean
  activeAgent?: PrActiveAgent
  repoBadge?: string
  onClickRepo?: () => void
  onSelect: () => void
}) {
  return (
    <li
      className={clsx(
        "group relative flex w-full items-start gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors duration-150",
        isActive ? "bg-brand-tint shadow-2xs" : "hover:bg-elevated/70",
      )}
    >
      <button
        type="button"
        onClick={onSelect}
        aria-label={`#${pr.number} ${pr.title}`}
        className="absolute inset-0 rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus/45"
      />
      <ActiveIndicator active={isActive} />
      <div className="pointer-events-none relative z-10">
        <PrNumberBadge number={pr.number} state={pr.state} />
      </div>

      <div className="pointer-events-none relative z-10 min-w-0 flex-1">
        <div className="flex items-center gap-1.5">
          {pr.draft === 1 && (
            <span className="shrink-0 rounded-md bg-elevated px-1 py-0.5 text-[9px] font-bold text-fg-4">DRAFT</span>
          )}
          <span className="min-w-0 line-clamp-2 text-xs font-medium leading-snug text-fg-2 group-hover:text-fg">
            {pr.title}
          </span>
        </div>
        {(repoBadge || pr.isLocal === false || (pr.availablePeers && pr.availablePeers.length > 1)) && (
          <div className="mt-1 flex flex-wrap items-center gap-1">
            {repoBadge && <RepoBadgeChip name={repoBadge} onClick={onClickRepo} />}
            <PeerBadge peerName={pr.peerName} isLocal={pr.isLocal} />
            {pr.availablePeers && pr.availablePeers.length > 1 && (
              <span
                title={`已在多台设备克隆：${pr.availablePeers.map((p) => p.peerName).join("、")}`}
                className="rounded bg-status-info-bg px-1 py-0.5 text-[9.5px] font-medium text-status-info-fg"
              >
                {pr.availablePeers.length} 端可用
              </span>
            )}
          </div>
        )}
        <div className="mt-1 flex items-center gap-1.5">
          <span className="min-w-0 truncate font-mono text-[10px] text-fg-4">
            {pr.headBranch} → {pr.baseBranch}
          </span>
          {activeAgent && (
            <AgentBadge
              name={activeAgent.name}
              agentId={activeAgent.id}
              size="xs"
              running={activeAgent.running}
              clickable={false}
              className="ml-auto shrink-0"
            />
          )}
        </div>
        {pr.labels && pr.labels.length > 0 && (
          <div className="mt-1 flex flex-wrap gap-1">
            {pr.labels.slice(0, 3).map((l) => (
              <TagPill key={l.id} name={l.name} color={l.color} />
            ))}
          </div>
        )}
      </div>
    </li>
  )
}

export const CompactPrRow = memo(
  CompactPrRowInner,
  (prev, next) =>
    prev.pr.id === next.pr.id &&
    prev.pr.state === next.pr.state &&
    prev.pr.title === next.pr.title &&
    prev.pr.draft === next.pr.draft &&
    prev.isActive === next.isActive &&
    prev.repoBadge === next.repoBadge &&
    prev.activeAgent?.id === next.activeAgent?.id &&
    prev.activeAgent?.name === next.activeAgent?.name &&
    prev.activeAgent?.running === next.activeAgent?.running,
)

function FullWidthPrRowInner({
  pr,
  activeAgent,
  repoBadge,
  onClickRepo,
  onSelect,
}: {
  pr: PersistentPullRequest
  activeAgent?: PrActiveAgent
  repoBadge?: string
  onClickRepo?: () => void
  onSelect: () => void
}) {
  return (
    <li className="group relative flex w-full items-center gap-3 rounded-xl border border-transparent px-3.5 py-2.5 text-left transition-all duration-150 hover:border-line/80 hover:bg-base hover:shadow-2xs">
      <button
        type="button"
        onClick={onSelect}
        aria-label={`#${pr.number} ${pr.title}`}
        className="absolute inset-0 rounded-xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus/45"
      />
      <div className="pointer-events-none relative z-10">
        <PrNumberBadge number={pr.number} state={pr.state} />
      </div>

      <div className="pointer-events-none relative z-10 min-w-0 flex-1">
        <div className="flex items-center gap-2">
          {pr.draft === 1 && (
            <span className="shrink-0 rounded-md bg-elevated px-1.5 py-0.5 text-[9px] font-bold tracking-wide text-fg-4">
              DRAFT
            </span>
          )}
          <span className="min-w-0 flex-1 truncate text-sm font-medium text-fg-2 group-hover:text-fg">{pr.title}</span>
          {activeAgent && (
            <AgentBadge
              name={activeAgent.name}
              agentId={activeAgent.id}
              size="xs"
              running={activeAgent.running}
              clickable={false}
              className="shrink-0"
            />
          )}
          {pr.mergeable === "false" && pr.state === "open" && (
            <StatusPill tone="danger" icon={<AlertTriangle className="h-3 w-3" />}>
              Conflict
            </StatusPill>
          )}
          {pr.assignees && pr.assignees.length > 0 && (
            <div className="hidden shrink-0 items-center -space-x-1.5 sm:flex">
              {pr.assignees.slice(0, 3).map((a) => (
                <img
                  key={a.login}
                  src={a.avatar_url}
                  alt={a.login}
                  title={a.login}
                  className="h-5 w-5 rounded-full ring-2 ring-surface"
                />
              ))}
            </div>
          )}
        </div>

        <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[11px] text-fg-4">
          {repoBadge && (
            <>
              <RepoBadgeChip name={repoBadge} onClick={onClickRepo} />
              <span className="text-fg-5">·</span>
            </>
          )}
          <span className="shrink-0 font-mono">
            {pr.headBranch} → {pr.baseBranch}
          </span>
          <span className="text-fg-5">·</span>
          {pr.authorLogin && (
            <>
              <span className="inline-flex shrink-0 items-center gap-1" title={pr.authorLogin}>
                {pr.authorAvatar && <img src={pr.authorAvatar} alt="" className="h-3.5 w-3.5 rounded-full" />}
                {pr.authorLogin}
              </span>
              <span className="text-fg-5">·</span>
            </>
          )}
          <span className="shrink-0 tabular-nums">{relativeTime(pr.createdAt)}</span>
          {pr.labels && pr.labels.length > 0 && (
            <>
              <span className="text-fg-5">·</span>
              {pr.labels.map((l) => (
                <TagPill key={l.id} name={l.name} color={l.color} />
              ))}
            </>
          )}
        </div>
      </div>
    </li>
  )
}

export const FullWidthPrRow = memo(
  FullWidthPrRowInner,
  (prev, next) =>
    prev.pr.id === next.pr.id &&
    prev.pr.state === next.pr.state &&
    prev.pr.title === next.pr.title &&
    prev.pr.draft === next.pr.draft &&
    prev.pr.mergeable === next.pr.mergeable &&
    prev.repoBadge === next.repoBadge &&
    prev.activeAgent?.id === next.activeAgent?.id &&
    prev.activeAgent?.name === next.activeAgent?.name &&
    prev.activeAgent?.running === next.activeAgent?.running,
)
