import { eq } from "drizzle-orm"
import { db } from "../db/index"
import { issueComments, issues, issueTags, milestones, prIssueLinks, pullRequests, repos, tags } from "../db/schema"
import { logger } from "../middleware/logger"
import { checkLocalRepoProfilesStaleness } from "./commander-stale-detector"
import { createGitIssueClient, type GitComment, type GitPullRequest, getHostInfo } from "./git-provider"
import { parseGitUrl } from "./git-url"
import { recordIssueInboxEvent, recordPrInboxEvent } from "./inbox-service"

const SYNC_INTERVAL_MS = 60 * 60 * 1000
const PROFILE_STALE_CHECK_INTERVAL_MS = 10 * 60 * 1000
const REPO_CONCURRENCY = 3

let timer: ReturnType<typeof setInterval> | null = null
let staleCheckTimer: ReturnType<typeof setInterval> | null = null

function issueId(repoId: string, number: number): string {
  return `${repoId}_${number}`
}

function prId(repoId: string, number: number): string {
  return `${repoId}_pr_${number}`
}

function parseIssueRefs(body: string | null | undefined): number[] {
  if (!body) return []
  const nums = new Set<number>()
  const keyword = /(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?|ref)\s+#(\d+)/gi
  let m: RegExpExecArray | null
  while ((m = keyword.exec(body)) !== null) nums.add(Number(m[1]))
  const bare = /(?:^|[\s,;(])#(\d+)\b/gm
  while ((m = bare.exec(body)) !== null) nums.add(Number(m[1]))
  return [...nums]
}

export async function syncRepo(repoId: string, gitUrl: string): Promise<void> {
  const remote = parseGitUrl(gitUrl)
  if (!remote) return
  const info = await getHostInfo(remote.host)
  if (!info) return

  const client = createGitIssueClient(remote.host, remote.owner, remote.repo, info.token, info.platform)

  try {
    const gitMilestones = await client.listMilestones({ state: "all" })
    await db.transaction(async (tx) => {
      for (const gm of gitMilestones) {
        const msId = `${repoId}_ms_${gm.id}`
        const values = {
          id: msId,
          repoId,
          number: gm.number ?? gm.id,
          title: gm.title,
          description: gm.description || null,
          state: gm.state,
          dueOn: gm.due_on ? new Date(gm.due_on).getTime() : null,
          openIssues: gm.open_issues ?? 0,
          closedIssues: gm.closed_issues ?? 0,
          createdAt: new Date(gm.created_at).getTime(),
          updatedAt: new Date(gm.updated_at).getTime(),
        }
        const { id: _, createdAt: __, ...updateSet } = values
        await tx.insert(milestones).values(values).onConflictDoUpdate({ target: milestones.id, set: updateSet })
      }
    })
  } catch (err) {
    logger.warn({ err, repoId }, "[sync-scheduler] failed to sync milestones")
  }

  // Snapshot existing issue/PR metadata before upserting so we only emit low-noise
  // incremental inbox events (skipping initial full sync when DB has no rows yet).
  const existingIssuesBefore = await db
    .select({ id: issues.id, commentCount: issues.commentCount, state: issues.state })
    .from(issues)
    .where(eq(issues.repoId, repoId))
  const hadExistingIssues = existingIssuesBefore.length > 0
  const prevIssueMap = new Map(existingIssuesBefore.map((i) => [i.id, i]))
  const issueInboxTriggers: Array<{ issueId: string; number: number; title: string; delta: number }> = []

  let totalIssues = 0
  try {
    let page = 1
    const limit = 50
    while (true) {
      const batch = await client.listIssues({ state: "all", page, limit })
      if (batch.length === 0) break
      await db.transaction(async (tx) => {
        for (const gi of batch) {
          const values = {
            id: issueId(repoId, gi.number),
            repoId,
            number: gi.number,
            title: gi.title,
            body: gi.body || null,
            state: gi.state,
            labels: gi.labels?.map((l) => ({ id: l.id, name: l.name, color: l.color })) ?? [],
            htmlUrl: gi.html_url,
            milestoneId: gi.milestone ? `${repoId}_ms_${gi.milestone.id}` : null,
            authorLogin: gi.user?.login ?? null,
            authorAvatar: gi.user?.avatar_url ?? null,
            assignees: gi.assignees?.map((a) => ({ login: a.login, avatar_url: a.avatar_url })) ?? [],
            commentCount: gi.comments ?? 0,
            createdAt: new Date(gi.created_at).getTime(),
            updatedAt: new Date(gi.updated_at).getTime(),
          }
          if (hadExistingIssues && values.state === "open") {
            const prev = prevIssueMap.get(values.id)
            if (prev && values.commentCount > prev.commentCount) {
              issueInboxTriggers.push({
                issueId: values.id,
                number: values.number,
                title: values.title,
                delta: values.commentCount - prev.commentCount,
              })
            }
          }
          const { id: _id, createdAt: _ca, ...updateSet } = values
          await tx.insert(issues).values(values).onConflictDoUpdate({ target: issues.id, set: updateSet })
        }
      })
      totalIssues += batch.length
      if (batch.length < limit) break
      page++
    }
  } catch (err) {
    logger.warn({ err, repoId }, "[sync-scheduler] failed to sync issues")
  }

  for (const trig of issueInboxTriggers) {
    void recordIssueInboxEvent({
      repoId,
      issueId: trig.issueId,
      eventType: "issue_comment",
      previewText: `新增 ${trig.delta} 条评论 · #${trig.number} ${trig.title}`,
    })
  }

  const allIssues = await db.select({ number: issues.number }).from(issues).where(eq(issues.repoId, repoId))
  let totalComments = 0
  const CONCURRENCY = 5
  let active = 0
  const commentQueue = [...allIssues]
  const commentResults: Array<{ issueNum: number; comments: GitComment[] }> = []

  await new Promise<void>((resolve) => {
    if (commentQueue.length === 0) return resolve()
    let finished = 0
    const count = commentQueue.length

    function next() {
      while (active < CONCURRENCY && commentQueue.length > 0) {
        const row = commentQueue.shift()!
        active++
        client
          .listComments(row.number)
          .then((comments) => {
            commentResults.push({ issueNum: row.number, comments })
          })
          .catch((err) => {
            logger.warn({ err, repoId, issueNumber: row.number }, "[sync-scheduler] failed to sync comments")
          })
          .finally(() => {
            active--
            finished++
            if (finished === count) resolve()
            else next()
          })
      }
    }
    next()
  })

  try {
    for (const { issueNum, comments } of commentResults) {
      await db.transaction(async (tx) => {
        for (const gc of comments) {
          const values = {
            id: `${repoId}_c${gc.id}`,
            issueId: issueId(repoId, issueNum),
            repoId,
            authorLogin: gc.user.login,
            authorAvatar: gc.user.avatar_url ?? null,
            body: gc.body,
            createdAt: new Date(gc.created_at).getTime(),
            updatedAt: new Date(gc.updated_at).getTime(),
          }
          const { id: _id, createdAt: _ca, ...updateSet } = values
          await tx.insert(issueComments).values(values).onConflictDoUpdate({ target: issueComments.id, set: updateSet })
        }
      })
      totalComments += comments.length
    }
  } catch (err) {
    logger.warn({ err, repoId }, "[sync-scheduler] failed to sync comments")
  }

  const allDbIssues = await db
    .select({ id: issues.id, labels: issues.labels })
    .from(issues)
    .where(eq(issues.repoId, repoId))
  const seenTags = new Map<string, string>()
  let totalTags = 0

  try {
    for (const row of allDbIssues) {
      if (!row.labels || row.labels.length === 0) continue
      const labels = row.labels
      await db.transaction(async (tx) => {
        for (const label of labels) {
          if (seenTags.has(label.name)) continue
          const tid = `${repoId}_tag_${label.name.toLowerCase().replace(/[^a-z0-9-]/g, "-")}`
          await tx
            .insert(tags)
            .values({
              id: tid,
              repoId,
              name: label.name,
              color: label.color || "6b7280",
              description: null,
              createdAt: Date.now(),
            })
            .onConflictDoNothing()
          seenTags.set(label.name, tid)
          totalTags++
        }
        const tagIds = labels.map((l) => seenTags.get(l.name)!).filter(Boolean)
        if (tagIds.length > 0) {
          await tx.delete(issueTags).where(eq(issueTags.issueId, row.id))
          await tx
            .insert(issueTags)
            .values(tagIds.map((tid) => ({ issueId: row.id, tagId: tid })))
            .onConflictDoNothing()
        }
      })
    }
  } catch (err) {
    logger.warn({ err, repoId }, "[sync-scheduler] failed to sync tags")
  }

  const existingPrsBefore = await db
    .select({
      id: pullRequests.id,
      commentCount: pullRequests.commentCount,
      mergeable: pullRequests.mergeable,
      state: pullRequests.state,
    })
    .from(pullRequests)
    .where(eq(pullRequests.repoId, repoId))
  const hadExistingPrs = existingPrsBefore.length > 0
  const prevPrMap = new Map(existingPrsBefore.map((p) => [p.id, p]))
  const prInboxTriggers: Array<{
    prId: string
    eventType: "pr_opened" | "pr_conflict" | "pr_comment"
    previewText: string
  }> = []

  let totalPrs = 0
  try {
    const states: Array<"open" | "closed"> = ["open", "closed"]
    for (const s of states) {
      let page = 1
      const limit = 50
      while (true) {
        const batch = await client.listPullRequests({ state: s, page, limit })
        if (batch.length === 0) break

        const enriched: Array<{
          detail: GitPullRequest
          diffStats: Array<{ filename: string; status: string; additions: number; deletions: number }> | null
        }> = []
        let prActive = 0
        const prQueue = [...batch]

        await new Promise<void>((resolve) => {
          if (prQueue.length === 0) return resolve()
          let finished = 0
          const count = prQueue.length

          function next() {
            while (prActive < CONCURRENCY && prQueue.length > 0) {
              const gpr = prQueue.shift()!
              prActive++
              Promise.all([
                client.getPullRequest(gpr.number).catch(() => gpr),
                client.listPullRequestFiles(gpr.number).catch(() => null),
              ])
                .then(([detail, files]) => {
                  const diffStats = files
                    ? files.map((f) => ({
                        filename: f.filename,
                        status: f.status,
                        additions: f.additions,
                        deletions: f.deletions,
                      }))
                    : null
                  enriched.push({ detail: detail as GitPullRequest, diffStats })
                })
                .finally(() => {
                  prActive--
                  finished++
                  if (finished === count) resolve()
                  else next()
                })
            }
          }
          next()
        })

        await db.transaction(async (tx) => {
          for (const { detail, diffStats } of enriched) {
            const values = {
              id: prId(repoId, detail.number),
              repoId,
              number: detail.number,
              title: detail.title,
              body: detail.body || null,
              state: detail.merged_at ? "merged" : detail.state,
              headBranch: detail.head?.ref ?? "",
              baseBranch: detail.base?.ref ?? "",
              labels: detail.labels?.map((l) => ({ id: l.id, name: l.name, color: l.color })) ?? [],
              htmlUrl: detail.html_url,
              authorLogin: detail.user?.login ?? null,
              authorAvatar: detail.user?.avatar_url ?? null,
              assignees: detail.assignees?.map((a) => ({ login: a.login, avatar_url: a.avatar_url })) ?? [],
              mergeable: detail.mergeable === true ? "true" : detail.mergeable === false ? "false" : null,
              draft: detail.draft ? 1 : 0,
              commentCount: detail.comments ?? 0,
              additions: detail.additions ?? null,
              deletions: detail.deletions ?? null,
              changedFilesCount: detail.changed_files ?? null,
              commitCount: detail.commits ?? null,
              createdAt: new Date(detail.created_at).getTime(),
              updatedAt: new Date(detail.updated_at).getTime(),
              mergedAt: detail.merged_at ? new Date(detail.merged_at).getTime() : null,
              diffStats,
            }
            const { id: _id, createdAt: _ca, ...updateSet } = values
            if (hadExistingPrs && values.state === "open") {
              const prev = prevPrMap.get(values.id)
              if (!prev) {
                prInboxTriggers.push({
                  prId: values.id,
                  eventType: "pr_opened",
                  previewText: `新 PR #${values.number}（${values.headBranch} → ${values.baseBranch}）: ${values.title}`,
                })
              } else if (values.mergeable === "false" && prev.mergeable !== "false") {
                prInboxTriggers.push({
                  prId: values.id,
                  eventType: "pr_conflict",
                  previewText: `PR #${values.number} 出现合并冲突: ${values.title}`,
                })
              } else if (values.commentCount > prev.commentCount) {
                prInboxTriggers.push({
                  prId: values.id,
                  eventType: "pr_comment",
                  previewText: `PR #${values.number} 新增 ${values.commentCount - prev.commentCount} 条评论`,
                })
              }
            }
            await tx.insert(pullRequests).values(values).onConflictDoUpdate({ target: pullRequests.id, set: updateSet })
          }
        })

        totalPrs += batch.length
        if (batch.length < limit) break
        page++
      }
    }
  } catch (err) {
    logger.warn({ err, repoId }, "[sync-scheduler] failed to sync PRs")
  }

  for (const trig of prInboxTriggers) {
    void recordPrInboxEvent({
      repoId,
      prId: trig.prId,
      eventType: trig.eventType,
      previewText: trig.previewText,
    })
  }

  const allPrs = await db
    .select({ id: pullRequests.id, number: pullRequests.number, body: pullRequests.body })
    .from(pullRequests)
    .where(eq(pullRequests.repoId, repoId))
  let totalLinks = 0
  try {
    await db.transaction(async (tx) => {
      for (const row of allPrs) {
        const refs = parseIssueRefs(row.body)
        for (const issueNum of refs) {
          const iid = `${repoId}_${issueNum}`
          const [exists] = await tx.select({ id: issues.id }).from(issues).where(eq(issues.id, iid))
          if (!exists) continue
          await tx.insert(prIssueLinks).values({ prId: row.id, issueId: iid }).onConflictDoNothing()
          totalLinks++
        }
      }
    })
  } catch (err) {
    logger.warn({ err, repoId }, "[sync-scheduler] failed to sync PR-issue links")
  }

  logger.info(
    { repoId, totalIssues, totalComments, totalTags, totalPrs, totalLinks },
    "[sync-scheduler] repo sync complete",
  )
}

async function runFullSync(): Promise<void> {
  const allRepos = await db.select({ id: repos.id, gitUrl: repos.gitUrl }).from(repos).where(eq(repos.kind, "repo"))
  if (allRepos.length === 0) return

  logger.info({ repoCount: allRepos.length }, "[sync-scheduler] starting full sync")

  let active = 0
  const queue = [...allRepos]

  await new Promise<void>((resolve) => {
    let finished = 0
    const total = queue.length

    function next() {
      while (active < REPO_CONCURRENCY && queue.length > 0) {
        const repo = queue.shift()!
        active++
        syncRepo(repo.id, repo.gitUrl)
          .catch((err) => {
            logger.error({ err, repoId: repo.id }, "[sync-scheduler] repo sync failed")
          })
          .finally(() => {
            active--
            finished++
            if (finished === total) resolve()
            else next()
          })
      }
    }
    next()
  })

  logger.info("[sync-scheduler] full sync complete")
}

async function runProfileStaleCheck(): Promise<void> {
  try {
    const result = await checkLocalRepoProfilesStaleness()
    if (result.markedStale > 0) {
      logger.info(
        { checked: result.checked, markedStale: result.markedStale },
        "[sync-scheduler] marked stale commander repo profiles",
      )
    }
  } catch (err) {
    logger.warn({ err }, "[sync-scheduler] commander profile stale check failed")
  }
}

export function startSyncScheduler(): void {
  logger.info(
    { intervalMs: SYNC_INTERVAL_MS, profileStaleCheckIntervalMs: PROFILE_STALE_CHECK_INTERVAL_MS },
    "[sync-scheduler] started",
  )
  runFullSync().catch((err) => {
    logger.error({ err }, "[sync-scheduler] initial sync failed")
  })
  if (timer) clearInterval(timer)
  timer = setInterval(() => {
    runFullSync().catch((err) => {
      logger.error({ err }, "[sync-scheduler] scheduled sync failed")
    })
  }, SYNC_INTERVAL_MS)

  if (staleCheckTimer) clearInterval(staleCheckTimer)
  staleCheckTimer = setInterval(() => {
    void runProfileStaleCheck()
  }, PROFILE_STALE_CHECK_INTERVAL_MS)
}

export function stopSyncScheduler(): void {
  let stopped = false
  if (timer) {
    clearInterval(timer)
    timer = null
    stopped = true
  }
  if (staleCheckTimer) {
    clearInterval(staleCheckTimer)
    staleCheckTimer = null
    stopped = true
  }
  if (stopped) {
    logger.info("[sync-scheduler] stopped")
  }
}
