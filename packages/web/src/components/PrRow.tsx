import clsx from "clsx"
import { AlertTriangle } from "lucide-react"
import { memo } from "react"
import type { PersistentPullRequest } from "../lib/api-client"
import { relativeTime } from "../lib/date-utils"
import { AgentBadge } from "./AgentBadge"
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
          ? "bg-purple-500/12 text-purple ring-purple-500/25"
          : state === "closed"
            ? "bg-red-500/12 text-danger ring-red-500/25"
            : "bg-emerald-500/12 text-success ring-emerald-500/25",
      )}
    >
      #{number}
    </span>
  )
}

function CompactPrRowInner({
  pr,
  isActive,
  activeAgent,
  onSelect,
}: {
  pr: PersistentPullRequest
  isActive: boolean
  activeAgent?: PrActiveAgent
  onSelect: () => void
}) {
  return (
    <li>
      <button
        type="button"
        onClick={onSelect}
        className={clsx(
          "group relative flex w-full items-start gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors duration-150",
          isActive ? "bg-blue-500/10 shadow-2xs" : "hover:bg-elevated/70",
        )}
      >
        <ActiveIndicator active={isActive} />
        <PrNumberBadge number={pr.number} state={pr.state} />

        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            {pr.draft === 1 && (
              <span className="shrink-0 rounded-md bg-elevated px-1 py-0.5 text-[9px] font-bold text-fg-4">DRAFT</span>
            )}
            <span className="min-w-0 line-clamp-2 text-xs font-medium leading-snug text-fg-2 group-hover:text-fg">
              {pr.title}
            </span>
          </div>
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
      </button>
    </li>
  )
}

export const CompactPrRow = memo(
  CompactPrRowInner,
  (prev, next) =>
    prev.pr.number === next.pr.number &&
    prev.pr.state === next.pr.state &&
    prev.pr.title === next.pr.title &&
    prev.pr.draft === next.pr.draft &&
    prev.isActive === next.isActive &&
    prev.activeAgent?.id === next.activeAgent?.id &&
    prev.activeAgent?.name === next.activeAgent?.name &&
    prev.activeAgent?.running === next.activeAgent?.running,
)

function FullWidthPrRowInner({
  pr,
  activeAgent,
  onSelect,
}: {
  pr: PersistentPullRequest
  activeAgent?: PrActiveAgent
  onSelect: () => void
}) {
  return (
    <li>
      <button
        type="button"
        onClick={onSelect}
        className="group flex w-full items-center gap-3 rounded-xl border border-transparent px-3.5 py-2.5 text-left transition-all duration-150 hover:border-line/80 hover:bg-base hover:shadow-2xs"
      >
        <PrNumberBadge number={pr.number} state={pr.state} />

        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            {pr.draft === 1 && (
              <span className="shrink-0 rounded-md bg-elevated px-1.5 py-0.5 text-[9px] font-bold tracking-wide text-fg-4">
                DRAFT
              </span>
            )}
            <span className="min-w-0 flex-1 truncate text-sm font-medium text-fg-2 group-hover:text-fg">
              {pr.title}
            </span>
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
      </button>
    </li>
  )
}

export const FullWidthPrRow = memo(
  FullWidthPrRowInner,
  (prev, next) =>
    prev.pr.number === next.pr.number &&
    prev.pr.state === next.pr.state &&
    prev.pr.title === next.pr.title &&
    prev.pr.draft === next.pr.draft &&
    prev.pr.mergeable === next.pr.mergeable &&
    prev.activeAgent?.id === next.activeAgent?.id &&
    prev.activeAgent?.name === next.activeAgent?.name &&
    prev.activeAgent?.running === next.activeAgent?.running,
)
