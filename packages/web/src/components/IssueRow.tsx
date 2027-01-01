import clsx from "clsx"
import { Box, Flag, MessageCircle } from "lucide-react"
import { memo } from "react"
import type { Issue, Milestone } from "../lib/api-client"
import { relativeTime } from "../lib/date-utils"
import { AgentBadge } from "./AgentBadge"
import { PeerBadge } from "./PeerBadge"
import { ActiveIndicator, CountBadge, TagPill } from "./ui"

export interface IssueActiveAgent {
  id?: string
  name: string
  running: boolean
}

function IssueNumberBadge({ number, state }: { number: number; state: string }) {
  return (
    <span
      className={clsx(
        "flex h-7 min-w-10 shrink-0 items-center justify-center rounded-lg px-1.5 font-mono text-xs font-semibold tabular-nums ring-1 ring-inset",
        state === "open"
          ? "bg-status-success-bg text-status-success-fg ring-status-success-border/35"
          : "bg-status-running-bg text-status-running-fg ring-status-running-border/35",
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

function IssueRowInner({
  issue,
  sessionCount,
  activeAgent,
  isActive,
  isEpic,
  milestone,
  repoBadge,
  onClickRepo,
  onSelect,
}: {
  issue: Issue
  sessionCount: number
  activeAgent?: IssueActiveAgent
  isActive: boolean
  isEpic?: boolean
  milestone?: Milestone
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
        aria-label={`#${issue.number} ${issue.title}`}
        className="absolute inset-0 rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus/45"
      />
      <ActiveIndicator active={isActive} />
      <div className="pointer-events-none relative z-10">
        <IssueNumberBadge number={issue.number} state={issue.state} />
      </div>

      <div className="pointer-events-none relative z-10 min-w-0 flex-1">
        <div className="flex items-center gap-1.5">
          {isEpic && (
            <span className="shrink-0 rounded-md bg-status-warning-bg px-1 py-0.5 text-[9px] font-bold tracking-wide text-status-warning-fg ring-1 ring-inset ring-status-warning-border/35">
              EPIC
            </span>
          )}
          <span className="min-w-0 line-clamp-2 text-xs font-medium leading-snug text-fg-2 group-hover:text-fg">
            {issue.title}
          </span>
        </div>

        {(repoBadge || issue.isLocal === false || (issue.availablePeers && issue.availablePeers.length > 1)) && (
          <div className="mt-1 flex flex-wrap items-center gap-1">
            {repoBadge && <RepoBadgeChip name={repoBadge} onClick={onClickRepo} />}
            <PeerBadge peerName={issue.peerName} isLocal={issue.isLocal} />
            {issue.availablePeers && issue.availablePeers.length > 1 && (
              <span
                title={`已在多台设备克隆：${issue.availablePeers.map((p) => p.peerName).join("、")}`}
                className="rounded bg-status-info-bg px-1 py-0.5 text-[9.5px] font-medium text-status-info-fg"
              >
                {issue.availablePeers.length} 端可用
              </span>
            )}
          </div>
        )}

        {issue.labels && issue.labels.length > 0 && (
          <div className="mt-1 flex flex-wrap gap-1">
            {issue.labels.slice(0, 3).map((l) => (
              <TagPill key={l.id} name={l.name} color={l.color} />
            ))}
          </div>
        )}

        {milestone && (
          <span className="mt-1 inline-flex items-center gap-1 text-[10px] text-fg-4">
            <Flag className="h-2.5 w-2.5 text-status-running-fg" />
            {milestone.title}
          </span>
        )}
      </div>

      <div className="pointer-events-none relative z-10 flex shrink-0 flex-col items-end gap-1">
        {activeAgent && (
          <AgentBadge
            name={activeAgent.name}
            agentId={activeAgent.id}
            size="xs"
            running={activeAgent.running}
            clickable={false}
            className="max-w-[84px] shrink-0"
          />
        )}
        {sessionCount > 0 && <CountBadge count={sessionCount} />}
      </div>
    </li>
  )
}

export const IssueRow = memo(
  IssueRowInner,
  (prev, next) =>
    prev.issue.id === next.issue.id &&
    prev.issue.state === next.issue.state &&
    prev.issue.title === next.issue.title &&
    prev.sessionCount === next.sessionCount &&
    prev.activeAgent?.name === next.activeAgent?.name &&
    prev.activeAgent?.running === next.activeAgent?.running &&
    prev.isActive === next.isActive &&
    prev.isEpic === next.isEpic &&
    prev.milestone?.id === next.milestone?.id &&
    prev.repoBadge === next.repoBadge,
)

function FullWidthIssueRowInner({
  issue,
  sessionCount,
  activeAgent,
  isEpic,
  milestone,
  repoBadge,
  onClickRepo,
  onSelect,
}: {
  issue: Issue
  sessionCount: number
  activeAgent?: IssueActiveAgent
  isEpic?: boolean
  milestone?: Milestone
  repoBadge?: string
  onClickRepo?: () => void
  onSelect: () => void
}) {
  return (
    <li className="group relative flex w-full items-center gap-3 rounded-xl border border-transparent px-3.5 py-2.5 text-left transition-all duration-150 hover:border-line/80 hover:bg-base hover:shadow-2xs">
      <button
        type="button"
        onClick={onSelect}
        aria-label={`#${issue.number} ${issue.title}`}
        className="absolute inset-0 rounded-xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus/45"
      />
      <div className="pointer-events-none relative z-10">
        <IssueNumberBadge number={issue.number} state={issue.state} />
      </div>

      <div className="pointer-events-none relative z-10 min-w-0 flex-1">
        <div className="flex items-center gap-2">
          {isEpic && (
            <span className="shrink-0 rounded-md bg-status-warning-bg px-1.5 py-0.5 text-[9px] font-bold tracking-wide text-status-warning-fg ring-1 ring-inset ring-status-warning-border/35">
              EPIC
            </span>
          )}
          <span className="min-w-0 flex-1 truncate text-sm font-medium text-fg-2 group-hover:text-fg">
            {issue.title}
          </span>
          {milestone && (
            <span className="hidden shrink-0 items-center gap-1 rounded-full bg-status-running-bg px-2 py-0.5 text-[10px] font-medium text-status-running-fg sm:flex">
              <Flag className="h-2.5 w-2.5" />
              {milestone.title}
            </span>
          )}
          {activeAgent && (
            <AgentBadge
              name={activeAgent.name}
              agentId={activeAgent.id}
              size="xs"
              running={activeAgent.running}
              clickable={false}
              className="shrink-0 rounded-md bg-elevated/70 px-1.5 py-0.5"
            />
          )}
          {sessionCount > 0 && <CountBadge count={`${sessionCount} 次运行`} />}
          {issue.assignees && issue.assignees.length > 0 && (
            <div className="hidden shrink-0 items-center -space-x-1.5 sm:flex">
              {issue.assignees.slice(0, 3).map((a) => (
                <img
                  key={a.login}
                  src={a.avatar_url}
                  alt={a.login}
                  title={a.login}
                  className="h-5 w-5 rounded-full ring-2 ring-surface"
                />
              ))}
              {issue.assignees.length > 3 && (
                <span className="flex h-5 w-5 items-center justify-center rounded-full bg-elevated text-[9px] font-medium text-fg-3 ring-2 ring-surface">
                  +{issue.assignees.length - 3}
                </span>
              )}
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
          {issue.authorLogin && (
            <span className="inline-flex shrink-0 items-center gap-1" title={issue.authorLogin}>
              {issue.authorAvatar && <img src={issue.authorAvatar} alt="" className="h-3.5 w-3.5 rounded-full" />}
              {issue.authorLogin}
            </span>
          )}
          {issue.authorLogin && <span className="text-fg-5">·</span>}
          <span className="shrink-0 tabular-nums">{relativeTime(issue.createdAt)}</span>
          {(issue.commentCount ?? 0) > 0 && (
            <span className="inline-flex shrink-0 items-center gap-0.5 tabular-nums">
              <span className="mr-1 text-fg-5">·</span>
              <MessageCircle className="h-3 w-3" />
              {issue.commentCount}
            </span>
          )}
          {issue.labels && issue.labels.length > 0 && (
            <>
              <span className="text-fg-5">·</span>
              {issue.labels.map((l) => (
                <TagPill key={l.id} name={l.name} color={l.color} />
              ))}
            </>
          )}
        </div>
      </div>
    </li>
  )
}

export const FullWidthIssueRow = memo(
  FullWidthIssueRowInner,
  (prev, next) =>
    prev.issue.id === next.issue.id &&
    prev.issue.state === next.issue.state &&
    prev.issue.title === next.issue.title &&
    prev.sessionCount === next.sessionCount &&
    prev.activeAgent?.name === next.activeAgent?.name &&
    prev.activeAgent?.running === next.activeAgent?.running &&
    prev.isEpic === next.isEpic &&
    prev.milestone?.id === next.milestone?.id &&
    prev.repoBadge === next.repoBadge,
)
