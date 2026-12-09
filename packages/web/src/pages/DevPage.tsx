import { CircleDot, GitPullRequest } from "lucide-react"
import { useLocation, useNavigate } from "react-router-dom"
import { SegmentedControl } from "../components/ui"
import { useIssueStore } from "../stores/issue-store"
import { usePrStore } from "../stores/pr-store"
import { selectActiveRepoName, useRepoStore } from "../stores/repo-store"
import { IssuesPage } from "./IssuesPage"
import { PullRequestsPage } from "./PullRequestsPage"

type Segment = "issues" | "pulls"

function pathForSegment(repoName: string | null, segment: Segment): string {
  if (!repoName) return `/dev/${segment}`
  return `/${encodeURIComponent(repoName)}/dev/${segment}`
}

export function DevPage() {
  const navigate = useNavigate()
  const location = useLocation()
  const repoName = useRepoStore(selectActiveRepoName)
  const issues = useIssueStore((s) => s.issues)
  const pulls = usePrStore((s) => s.pulls)

  const segment: Segment = location.pathname.endsWith("/pulls") ? "pulls" : "issues"

  const openIssueCount = issues.filter((i) => i.state === "open").length
  const openPrCount = pulls.filter((p) => p.state === "open").length

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex h-11 shrink-0 items-center border-b border-line bg-surface px-3">
        <SegmentedControl
          ariaLabel="研发视图切换"
          value={segment}
          onChange={(next) => navigate(pathForSegment(repoName, next))}
          options={[
            {
              value: "issues",
              label: (
                <>
                  <CircleDot className="h-3.5 w-3.5" />
                  Issues
                </>
              ),
              badge: openIssueCount,
            },
            {
              value: "pulls",
              label: (
                <>
                  <GitPullRequest className="h-3.5 w-3.5" />
                  PRs
                </>
              ),
              badge: openPrCount,
            },
          ]}
        />
      </div>

      <div className="flex min-h-0 min-w-0 flex-1 overflow-hidden">
        {segment === "issues" ? <IssuesPage /> : <PullRequestsPage />}
      </div>
    </div>
  )
}
