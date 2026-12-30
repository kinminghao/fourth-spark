import { and, count, desc, eq, inArray, isNull, sql } from "drizzle-orm"
import { db } from "../db/index"
import { fillDerivedSessionTitles } from "../db/query"
import {
  customAgents,
  inboxStates,
  issues,
  milestones,
  pullRequests,
  repos,
  sessionLinks,
  sessions,
  settings,
  todos,
} from "../db/schema"
import { runGit } from "./git-runner"
import { collectLiveStatusesAcrossRepos } from "./inbox-service"

export type WorkViewId = "running" | "attention" | "issues" | "pulls" | "recent"

export interface WorkViewCounts {
  running: number
  attention: number
  issues: number
  pulls: number
  recent: number
}

export interface WorkProjectSummary {
  repoId: string
  repoName: string
  localPath: string
  branch: string | null
  runningCount: number
  activeSessionCount: number
  openIssueCount: number
  openPrCount: number
}

export interface WorkOverviewResponse {
  viewCounts: WorkViewCounts
  projects: WorkProjectSummary[]
}

export interface WorkSessionItem {
  kind: "session"
  id: string
  repoId: string
  repoName: string
  title: string
  agent: string | null
  customAgentId: string | null
  customAgentName: string | null
  runtimeType: string
  liveStatus: string
  eventType: string | null
  previewText: string
  todoDone: number
  todoTotal: number
  issueId: string | null
  completedAt: number | null
  updatedAt: number
}

export interface WorkIssueItem {
  kind: "issue"
  id: string
  repoId: string
  repoName: string
  number: number
  title: string
  state: string
  labels: Array<{ id: number; name: string; color: string }>
  milestoneTitle: string | null
  authorLogin: string | null
  commentCount: number
  sessionCount: number
  activeAgentName: string | null
  activeAgentRunning: boolean
  updatedAt: number
}

export interface WorkPrItem {
  kind: "pr"
  id: string
  repoId: string
  repoName: string
  number: number
  title: string
  state: string
  headBranch: string
  baseBranch: string
  mergeable: string | null
  draft: number
  additions: number | null
  deletions: number | null
  changedFilesCount: number | null
  commentCount: number
  authorLogin: string | null
  sessionCount: number
  updatedAt: number
}

export type WorkListItem = WorkSessionItem | WorkIssueItem | WorkPrItem

export interface WorkProjectItemsResponse {
  repoId: string
  repoName: string
  sessions: WorkSessionItem[]
  sessionsTotal: number
  issues: WorkIssueItem[]
  issuesTotal: number
  pulls: WorkPrItem[]
  pullsTotal: number
}

export interface WorkViewResponse {
  viewId: WorkViewId
  items: WorkListItem[]
  total: number
}

const VALID_VIEW_IDS = new Set<WorkViewId>(["running", "attention", "issues", "pulls", "recent"])
export const WORK_PROJECT_ORDER_KEY = "work_project_order"

export function isValidWorkViewId(value: string): value is WorkViewId {
  return VALID_VIEW_IDS.has(value as WorkViewId)
}

export function parseProjectOrder(raw: string | null | undefined): string[] {
  if (!raw) return []
  try {
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    const seen = new Set<string>()
    const result: string[] = []
    for (const item of parsed) {
      if (typeof item === "string" && item.trim() && !seen.has(item)) {
        seen.add(item)
        result.push(item)
      }
    }
    return result
  } catch {
    return []
  }
}

export function sortProjectsByOrder<T extends { repoId: string; repoName: string }>(
  projects: readonly T[],
  orderedIds: readonly string[],
): T[] {
  if (orderedIds.length === 0) {
    return [...projects].sort((a, b) => a.repoName.localeCompare(b.repoName))
  }
  const rank = new Map<string, number>()
  orderedIds.forEach((id, idx) => {
    if (!rank.has(id)) rank.set(id, idx)
  })
  return [...projects].sort((a, b) => {
    const ra = rank.get(a.repoId)
    const rb = rank.get(b.repoId)
    if (ra !== undefined && rb !== undefined) return ra - rb
    if (ra !== undefined) return -1
    if (rb !== undefined) return 1
    return a.repoName.localeCompare(b.repoName)
  })
}

export async function saveWorkProjectOrder(repoIds: readonly string[]): Promise<string[]> {
  const deduped: string[] = []
  const seen = new Set<string>()
  for (const id of repoIds) {
    const trimmed = id.trim()
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed)
      deduped.push(trimmed)
    }
  }
  const now = Date.now()
  await db
    .insert(settings)
    .values({ key: WORK_PROJECT_ORDER_KEY, value: JSON.stringify(deduped), updatedAt: now })
    .onConflictDoUpdate({
      target: settings.key,
      set: { value: JSON.stringify(deduped), updatedAt: now },
    })
  return deduped
}

function isRunningStatus(status: string | undefined): boolean {
  return status === "busy" || status === "retry"
}

export function matchesSearchQuery(haystack: string, query: string | undefined): boolean {
  const trimmed = query?.trim().toLowerCase()
  if (!trimmed) return true
  const tokens = trimmed.split(/\s+/).filter(Boolean)
  const lower = haystack.toLowerCase()
  return tokens.every((t) => lower.includes(t))
}

async function fetchTodoStats(sessionIds: string[]): Promise<Map<string, { done: number; total: number }>> {
  const map = new Map<string, { done: number; total: number }>()
  if (sessionIds.length === 0) return map
  const rows = await db
    .select({ sessionId: todos.sessionId, status: todos.status })
    .from(todos)
    .where(inArray(todos.sessionId, sessionIds))
  for (const r of rows) {
    const cur = map.get(r.sessionId) ?? { done: 0, total: 0 }
    cur.total += 1
    const st = r.status.toLowerCase()
    if (st === "completed" || st === "cancelled" || st === "done") cur.done += 1
    map.set(r.sessionId, cur)
  }
  return map
}

export async function getWorkOverview(): Promise<WorkOverviewResponse> {
  const allWorkspaces = await db
    .select({ id: repos.id, name: repos.name, localPath: repos.localPath, kind: repos.kind })
    .from(repos)
    .orderBy(repos.name)

  const allRepos = allWorkspaces.filter((r) => r.kind === "repo")
  const workspaceIds = allWorkspaces.map((r) => r.id)
  if (workspaceIds.length === 0) {
    return {
      viewCounts: { running: 0, attention: 0, issues: 0, pulls: 0, recent: 0 },
      projects: [],
    }
  }

  const [liveStatuses, sessionRows, issueCountRows, prCountRows, attentionInboxRows, conflictPrRows, orderSettingRow] =
    await Promise.all([
      collectLiveStatusesAcrossRepos(workspaceIds),
      db
        .select({ id: sessions.id, repoId: sessions.repoId, completedAt: sessions.completedAt })
        .from(sessions)
        .where(
          and(
            isNull(sessions.parentId),
            sql`${sessions.repoId} IS NOT NULL`,
            sql`${sessions.title} NOT LIKE '[internal]%'`,
          ),
        ),
      db
        .select({ repoId: issues.repoId, total: count() })
        .from(issues)
        .where(eq(issues.state, "open"))
        .groupBy(issues.repoId),
      db
        .select({ repoId: pullRequests.repoId, total: count() })
        .from(pullRequests)
        .where(eq(pullRequests.state, "open"))
        .groupBy(pullRequests.repoId),
      db
        .select({ sessionId: inboxStates.sessionId, eventType: inboxStates.eventType })
        .from(inboxStates)
        .where(and(eq(inboxStates.triageStatus, "inbox"), inArray(inboxStates.eventType, ["needs_input", "error"]))),
      db
        .select({ id: pullRequests.id })
        .from(pullRequests)
        .where(and(eq(pullRequests.state, "open"), eq(pullRequests.mergeable, "false"))),
      db.select({ value: settings.value }).from(settings).where(eq(settings.key, WORK_PROJECT_ORDER_KEY)).limit(1),
    ])

  const branches = allRepos.map((r) => {
    const res = runGit(["rev-parse", "--abbrev-ref", "HEAD"], r.localPath)
    return res.ok ? res.stdout.trim() || null : null
  })

  const openIssuesByRepo = new Map(issueCountRows.map((r) => [r.repoId, r.total]))
  const openPrsByRepo = new Map(prCountRows.map((r) => [r.repoId, r.total]))
  const runningByRepo = new Map<string, number>()
  const activeSessionsByRepo = new Map<string, number>()

  let totalRunning = 0
  let totalActiveSessions = 0
  const validSessionIds = new Set<string>()
  for (const s of sessionRows) {
    if (!s.repoId) continue
    validSessionIds.add(s.id)
    const st = liveStatuses.get(s.id)
    if (isRunningStatus(st)) {
      totalRunning += 1
      runningByRepo.set(s.repoId, (runningByRepo.get(s.repoId) ?? 0) + 1)
    }
    if (s.completedAt === null) {
      totalActiveSessions += 1
      activeSessionsByRepo.set(s.repoId, (activeSessionsByRepo.get(s.repoId) ?? 0) + 1)
    }
  }

  let attentionSessions = 0
  for (const row of attentionInboxRows) {
    if (row.sessionId && validSessionIds.has(row.sessionId)) {
      attentionSessions += 1
    }
  }

  const totalOpenIssues = issueCountRows.reduce((acc, r) => acc + r.total, 0)
  const totalOpenPrs = prCountRows.reduce((acc, r) => acc + r.total, 0)

  const orderedIds = parseProjectOrder(orderSettingRow[0]?.value)
  const projects: WorkProjectSummary[] = sortProjectsByOrder(
    allRepos.map((r, idx) => ({
      repoId: r.id,
      repoName: r.name,
      localPath: r.localPath,
      branch: branches[idx] ?? null,
      runningCount: runningByRepo.get(r.id) ?? 0,
      activeSessionCount: activeSessionsByRepo.get(r.id) ?? 0,
      openIssueCount: openIssuesByRepo.get(r.id) ?? 0,
      openPrCount: openPrsByRepo.get(r.id) ?? 0,
    })),
    orderedIds,
  )

  return {
    viewCounts: {
      running: totalRunning,
      attention: attentionSessions + conflictPrRows.length,
      issues: totalOpenIssues,
      pulls: totalOpenPrs,
      recent: Math.min(totalActiveSessions + totalOpenIssues + totalOpenPrs, 999),
    },
    projects,
  }
}

export async function getWorkProjectItems(repoId: string, limit = 6): Promise<WorkProjectItemsResponse | null> {
  const [repo] = await db.select({ id: repos.id, name: repos.name }).from(repos).where(eq(repos.id, repoId)).limit(1)
  if (!repo) return null

  const cappedLimit = Math.max(1, Math.min(limit, 20))
  const [liveStatuses, sessionRows, sessionCountRes, issueRows, issueCountRes, prRows, prCountRes] = await Promise.all([
    collectLiveStatusesAcrossRepos([repoId]),
    db
      .select({
        id: sessions.id,
        title: sessions.title,
        agent: sessions.agent,
        customAgentId: sessions.customAgentId,
        customAgentName: customAgents.name,
        runtimeType: sessions.runtimeType,
        issueId: sessions.issueId,
        completedAt: sessions.completedAt,
        timeUpdated: sessions.timeUpdated,
      })
      .from(sessions)
      .leftJoin(customAgents, eq(sessions.customAgentId, customAgents.id))
      .where(and(eq(sessions.repoId, repoId), isNull(sessions.parentId), sql`${sessions.title} NOT LIKE '[internal]%'`))
      .orderBy(desc(sessions.timeUpdated))
      .limit(40),
    db
      .select({ total: count() })
      .from(sessions)
      .where(
        and(
          eq(sessions.repoId, repoId),
          isNull(sessions.parentId),
          isNull(sessions.completedAt),
          sql`${sessions.title} NOT LIKE '[internal]%'`,
        ),
      ),
    db
      .select({
        id: issues.id,
        number: issues.number,
        title: issues.title,
        state: issues.state,
        labels: issues.labels,
        milestoneTitle: milestones.title,
        authorLogin: issues.authorLogin,
        commentCount: issues.commentCount,
        updatedAt: issues.updatedAt,
      })
      .from(issues)
      .leftJoin(milestones, eq(issues.milestoneId, milestones.id))
      .where(and(eq(issues.repoId, repoId), eq(issues.state, "open")))
      .orderBy(desc(issues.updatedAt))
      .limit(cappedLimit),
    db
      .select({ total: count() })
      .from(issues)
      .where(and(eq(issues.repoId, repoId), eq(issues.state, "open"))),
    db
      .select({
        id: pullRequests.id,
        number: pullRequests.number,
        title: pullRequests.title,
        state: pullRequests.state,
        headBranch: pullRequests.headBranch,
        baseBranch: pullRequests.baseBranch,
        mergeable: pullRequests.mergeable,
        draft: pullRequests.draft,
        additions: pullRequests.additions,
        deletions: pullRequests.deletions,
        changedFilesCount: pullRequests.changedFilesCount,
        commentCount: pullRequests.commentCount,
        authorLogin: pullRequests.authorLogin,
        updatedAt: pullRequests.updatedAt,
      })
      .from(pullRequests)
      .where(and(eq(pullRequests.repoId, repoId), eq(pullRequests.state, "open")))
      .orderBy(desc(pullRequests.updatedAt))
      .limit(cappedLimit),
    db
      .select({ total: count() })
      .from(pullRequests)
      .where(and(eq(pullRequests.repoId, repoId), eq(pullRequests.state, "open"))),
  ])

  // Prioritize running sessions, then active (uncompleted), then most recent
  const sortedSessions = [...sessionRows].sort((a, b) => {
    const ar = isRunningStatus(liveStatuses.get(a.id)) ? 0 : a.completedAt === null ? 1 : 2
    const br = isRunningStatus(liveStatuses.get(b.id)) ? 0 : b.completedAt === null ? 1 : 2
    if (ar !== br) return ar - br
    return b.timeUpdated - a.timeUpdated
  })
  const pickedSessions = sortedSessions.slice(0, cappedLimit)

  const derivedTargets = pickedSessions.map((s) => ({ id: s.id, title: s.title }))
  await fillDerivedSessionTitles(derivedTargets)
  const titleMap = new Map(derivedTargets.map((t) => [t.id, t.title]))

  const todoMap = await fetchTodoStats(pickedSessions.map((s) => s.id))

  const sessionItems: WorkSessionItem[] = pickedSessions.map((s) => {
    const todo = todoMap.get(s.id)
    return {
      kind: "session",
      id: s.id,
      repoId: repo.id,
      repoName: repo.name,
      title: titleMap.get(s.id) || s.title || "未命名任务",
      agent: s.agent,
      customAgentId: s.customAgentId,
      customAgentName: s.customAgentName,
      runtimeType: s.runtimeType,
      liveStatus: liveStatuses.get(s.id) ?? "idle",
      eventType: null,
      previewText: "",
      todoDone: todo?.done ?? 0,
      todoTotal: todo?.total ?? 0,
      issueId: s.issueId,
      completedAt: s.completedAt,
      updatedAt: s.timeUpdated,
    }
  })

  const issueItems: WorkIssueItem[] = issueRows.map((i) => ({
    kind: "issue",
    id: i.id,
    repoId: repo.id,
    repoName: repo.name,
    number: i.number,
    title: i.title,
    state: i.state,
    labels: i.labels ?? [],
    milestoneTitle: i.milestoneTitle ?? null,
    authorLogin: i.authorLogin,
    commentCount: i.commentCount,
    sessionCount: 0,
    activeAgentName: null,
    activeAgentRunning: false,
    updatedAt: i.updatedAt,
  }))

  const prItems: WorkPrItem[] = prRows.map((p) => ({
    kind: "pr",
    id: p.id,
    repoId: repo.id,
    repoName: repo.name,
    number: p.number,
    title: p.title,
    state: p.state,
    headBranch: p.headBranch,
    baseBranch: p.baseBranch,
    mergeable: p.mergeable,
    draft: p.draft,
    additions: p.additions,
    deletions: p.deletions,
    changedFilesCount: p.changedFilesCount,
    commentCount: p.commentCount,
    authorLogin: p.authorLogin,
    sessionCount: 0,
    updatedAt: p.updatedAt,
  }))

  return {
    repoId: repo.id,
    repoName: repo.name,
    sessions: sessionItems,
    sessionsTotal: sessionCountRes[0]?.total ?? 0,
    issues: issueItems,
    issuesTotal: issueCountRes[0]?.total ?? 0,
    pulls: prItems,
    pullsTotal: prCountRes[0]?.total ?? 0,
  }
}

export async function listWorkViewItems(
  viewId: WorkViewId,
  params?: {
    repoId?: string
    agentId?: string
    q?: string
    state?: string
    limit?: number
    offset?: number
  },
): Promise<WorkViewResponse> {
  const limit = Math.max(1, Math.min(params?.limit ?? 80, 200))
  const offset = Math.max(0, params?.offset ?? 0)

  const includeVirtualWorkspaces = viewId === "running" || viewId === "attention" || viewId === "recent"
  const allRepos = includeVirtualWorkspaces
    ? await db.select({ id: repos.id, name: repos.name }).from(repos)
    : await db.select({ id: repos.id, name: repos.name }).from(repos).where(eq(repos.kind, "repo"))
  const targetRepoIds = params?.repoId ? [params.repoId] : allRepos.map((r) => r.id)
  if (targetRepoIds.length === 0) return { viewId, items: [], total: 0 }

  if (viewId === "issues") {
    const stateFilter = params?.state ?? "open"
    const conds = [inArray(issues.repoId, targetRepoIds)]
    if (stateFilter !== "all") conds.push(eq(issues.state, stateFilter))

    const [rows, liveStatuses, linkedSessionRows] = await Promise.all([
      db
        .select({
          id: issues.id,
          repoId: issues.repoId,
          repoName: repos.name,
          number: issues.number,
          title: issues.title,
          state: issues.state,
          labels: issues.labels,
          milestoneTitle: milestones.title,
          authorLogin: issues.authorLogin,
          commentCount: issues.commentCount,
          updatedAt: issues.updatedAt,
        })
        .from(issues)
        .innerJoin(repos, eq(issues.repoId, repos.id))
        .leftJoin(milestones, eq(issues.milestoneId, milestones.id))
        .where(and(...conds))
        .orderBy(desc(issues.updatedAt))
        .limit(400),
      collectLiveStatusesAcrossRepos(targetRepoIds),
      db
        .select({
          id: sessions.id,
          issueId: sessions.issueId,
          agent: sessions.agent,
          customAgentId: sessions.customAgentId,
          customAgentName: customAgents.name,
        })
        .from(sessions)
        .leftJoin(customAgents, eq(sessions.customAgentId, customAgents.id))
        .where(
          and(inArray(sessions.repoId, targetRepoIds), isNull(sessions.parentId), sql`${sessions.issueId} IS NOT NULL`),
        ),
    ])

    const countByIssue = new Map<string, number>()
    const agentByIssue = new Map<string, { id: string | null; name: string; running: boolean }>()
    for (const s of linkedSessionRows) {
      if (!s.issueId) continue
      countByIssue.set(s.issueId, (countByIssue.get(s.issueId) ?? 0) + 1)
      const running = isRunningStatus(liveStatuses.get(s.id))
      const name = s.customAgentName ?? s.agent
      const prev = agentByIssue.get(s.issueId)
      if (name && (!prev || (running && !prev.running))) {
        agentByIssue.set(s.issueId, { id: s.customAgentId, name, running })
      }
    }

    let items: WorkIssueItem[] = rows.map((r) => {
      const ag = agentByIssue.get(r.id)
      return {
        kind: "issue",
        id: r.id,
        repoId: r.repoId,
        repoName: r.repoName,
        number: r.number,
        title: r.title,
        state: r.state,
        labels: r.labels ?? [],
        milestoneTitle: r.milestoneTitle ?? null,
        authorLogin: r.authorLogin,
        commentCount: r.commentCount,
        sessionCount: countByIssue.get(r.id) ?? 0,
        activeAgentName: ag?.name ?? null,
        activeAgentRunning: ag?.running ?? false,
        updatedAt: r.updatedAt,
      }
    })

    if (params?.agentId) {
      const target = params.agentId.toLowerCase()
      items = items.filter((item) => {
        const ag = agentByIssue.get(item.id)
        if (!ag) return false
        return ag.id === params.agentId || ag.name.toLowerCase() === target
      })
    }

    if (params?.q) {
      items = items.filter((i) =>
        matchesSearchQuery(
          `#${i.number} ${i.title} ${i.repoName} ${i.labels.map((l) => l.name).join(" ")} ${i.milestoneTitle ?? ""}`,
          params.q,
        ),
      )
    }

    return { viewId, total: items.length, items: items.slice(offset, offset + limit) }
  }

  if (viewId === "pulls") {
    const stateFilter = params?.state ?? "open"
    const conds = [inArray(pullRequests.repoId, targetRepoIds)]
    if (stateFilter !== "all") conds.push(eq(pullRequests.state, stateFilter))

    const rows = await db
      .select({
        id: pullRequests.id,
        repoId: pullRequests.repoId,
        repoName: repos.name,
        number: pullRequests.number,
        title: pullRequests.title,
        state: pullRequests.state,
        headBranch: pullRequests.headBranch,
        baseBranch: pullRequests.baseBranch,
        mergeable: pullRequests.mergeable,
        draft: pullRequests.draft,
        additions: pullRequests.additions,
        deletions: pullRequests.deletions,
        changedFilesCount: pullRequests.changedFilesCount,
        commentCount: pullRequests.commentCount,
        authorLogin: pullRequests.authorLogin,
        updatedAt: pullRequests.updatedAt,
      })
      .from(pullRequests)
      .innerJoin(repos, eq(pullRequests.repoId, repos.id))
      .where(and(...conds))
      .orderBy(desc(pullRequests.updatedAt))
      .limit(400)

    const prIds = rows.map((r) => r.id)
    const linkCountMap = new Map<string, number>()
    if (prIds.length > 0) {
      const linkRows = await db
        .select({ targetId: sessionLinks.targetId, total: count() })
        .from(sessionLinks)
        .where(and(eq(sessionLinks.type, "pr"), inArray(sessionLinks.targetId, prIds)))
        .groupBy(sessionLinks.targetId)
      for (const lr of linkRows) linkCountMap.set(lr.targetId, lr.total)
    }

    let items: WorkPrItem[] = rows.map((r) => ({
      kind: "pr",
      id: r.id,
      repoId: r.repoId,
      repoName: r.repoName,
      number: r.number,
      title: r.title,
      state: r.state,
      headBranch: r.headBranch,
      baseBranch: r.baseBranch,
      mergeable: r.mergeable,
      draft: r.draft,
      additions: r.additions,
      deletions: r.deletions,
      changedFilesCount: r.changedFilesCount,
      commentCount: r.commentCount,
      authorLogin: r.authorLogin,
      sessionCount: linkCountMap.get(r.id) ?? 0,
      updatedAt: r.updatedAt,
    }))

    // Sort conflict PRs first when viewing open PRs
    items.sort((a, b) => {
      const ac = a.state === "open" && a.mergeable === "false" ? 0 : 1
      const bc = b.state === "open" && b.mergeable === "false" ? 0 : 1
      if (ac !== bc) return ac - bc
      return b.updatedAt - a.updatedAt
    })

    if (params?.q) {
      items = items.filter((p) =>
        matchesSearchQuery(`#${p.number} ${p.title} ${p.repoName} ${p.headBranch} ${p.baseBranch}`, params.q),
      )
    }

    return { viewId, total: items.length, items: items.slice(offset, offset + limit) }
  }

  // Session-heavy views: running, attention, recent
  const [liveStatuses, sessionRows, inboxRows] = await Promise.all([
    collectLiveStatusesAcrossRepos(targetRepoIds),
    db
      .select({
        id: sessions.id,
        repoId: sessions.repoId,
        repoName: repos.name,
        title: sessions.title,
        agent: sessions.agent,
        customAgentId: sessions.customAgentId,
        customAgentName: customAgents.name,
        runtimeType: sessions.runtimeType,
        issueId: sessions.issueId,
        completedAt: sessions.completedAt,
        timeUpdated: sessions.timeUpdated,
      })
      .from(sessions)
      .innerJoin(repos, eq(sessions.repoId, repos.id))
      .leftJoin(customAgents, eq(sessions.customAgentId, customAgents.id))
      .where(
        and(
          inArray(sessions.repoId, targetRepoIds),
          isNull(sessions.parentId),
          sql`${sessions.title} NOT LIKE '[internal]%'`,
        ),
      )
      .orderBy(desc(sessions.timeUpdated))
      .limit(250),
    db
      .select({
        sessionId: inboxStates.sessionId,
        triageStatus: inboxStates.triageStatus,
        eventType: inboxStates.eventType,
        previewText: inboxStates.previewText,
        lastEventAt: inboxStates.lastEventAt,
      })
      .from(inboxStates)
      .where(and(inArray(inboxStates.repoId, targetRepoIds), sql`${inboxStates.sessionId} IS NOT NULL`)),
  ])

  const inboxBySession = new Map(inboxRows.filter((r) => r.sessionId).map((r) => [r.sessionId as string, r]))

  const derivedTargets = sessionRows.map((s) => ({ id: s.id, title: s.title }))
  await fillDerivedSessionTitles(derivedTargets)
  const titleMap = new Map(derivedTargets.map((t) => [t.id, t.title]))

  const todoMap = await fetchTodoStats(sessionRows.map((s) => s.id))

  const toWorkSession = (s: (typeof sessionRows)[number]): WorkSessionItem => {
    const inbox = inboxBySession.get(s.id)
    const todo = todoMap.get(s.id)
    return {
      kind: "session",
      id: s.id,
      repoId: s.repoId ?? "",
      repoName: s.repoName,
      title: titleMap.get(s.id) || s.title || "未命名任务",
      agent: s.agent,
      customAgentId: s.customAgentId,
      customAgentName: s.customAgentName,
      runtimeType: s.runtimeType,
      liveStatus: liveStatuses.get(s.id) ?? "idle",
      eventType: inbox?.eventType ?? null,
      previewText: inbox?.previewText ?? "",
      todoDone: todo?.done ?? 0,
      todoTotal: todo?.total ?? 0,
      issueId: s.issueId,
      completedAt: s.completedAt,
      updatedAt: Math.max(s.timeUpdated, inbox?.lastEventAt ?? 0),
    }
  }

  if (viewId === "running") {
    let items: WorkSessionItem[] = sessionRows.filter((s) => isRunningStatus(liveStatuses.get(s.id))).map(toWorkSession)

    if (params?.agentId) {
      const target = params.agentId.toLowerCase()
      items = items.filter(
        (s) => s.customAgentId === params.agentId || (s.customAgentName ?? s.agent ?? "").toLowerCase() === target,
      )
    }
    if (params?.q) {
      items = items.filter((s) =>
        matchesSearchQuery(`${s.title} ${s.repoName} ${s.customAgentName ?? s.agent ?? ""} ${s.previewText}`, params.q),
      )
    }
    return { viewId, total: items.length, items: items.slice(offset, offset + limit) }
  }

  if (viewId === "attention") {
    const attentionSessions: WorkListItem[] = sessionRows
      .filter((s) => {
        const inbox = inboxBySession.get(s.id)
        return (
          inbox && inbox.triageStatus === "inbox" && (inbox.eventType === "needs_input" || inbox.eventType === "error")
        )
      })
      .map(toWorkSession)

    const conflictPrRows = await db
      .select({
        id: pullRequests.id,
        repoId: pullRequests.repoId,
        repoName: repos.name,
        number: pullRequests.number,
        title: pullRequests.title,
        state: pullRequests.state,
        headBranch: pullRequests.headBranch,
        baseBranch: pullRequests.baseBranch,
        mergeable: pullRequests.mergeable,
        draft: pullRequests.draft,
        additions: pullRequests.additions,
        deletions: pullRequests.deletions,
        changedFilesCount: pullRequests.changedFilesCount,
        commentCount: pullRequests.commentCount,
        authorLogin: pullRequests.authorLogin,
        updatedAt: pullRequests.updatedAt,
      })
      .from(pullRequests)
      .innerJoin(repos, eq(pullRequests.repoId, repos.id))
      .where(
        and(
          inArray(pullRequests.repoId, targetRepoIds),
          eq(pullRequests.state, "open"),
          eq(pullRequests.mergeable, "false"),
        ),
      )
      .orderBy(desc(pullRequests.updatedAt))

    const conflictPrs: WorkListItem[] = conflictPrRows.map((r) => ({
      kind: "pr",
      id: r.id,
      repoId: r.repoId,
      repoName: r.repoName,
      number: r.number,
      title: r.title,
      state: r.state,
      headBranch: r.headBranch,
      baseBranch: r.baseBranch,
      mergeable: r.mergeable,
      draft: r.draft,
      additions: r.additions,
      deletions: r.deletions,
      changedFilesCount: r.changedFilesCount,
      commentCount: r.commentCount,
      authorLogin: r.authorLogin,
      sessionCount: 0,
      updatedAt: r.updatedAt,
    }))

    let combined = [...attentionSessions, ...conflictPrs]
    if (params?.agentId) {
      const target = params.agentId.toLowerCase()
      combined = combined.filter(
        (item) =>
          item.kind === "session" &&
          (item.customAgentId === params.agentId ||
            (item.customAgentName ?? item.agent ?? "").toLowerCase() === target),
      )
    }
    if (params?.q) {
      combined = combined.filter((item) => {
        if (item.kind === "session") {
          return matchesSearchQuery(
            `${item.title} ${item.repoName} ${item.customAgentName ?? item.agent ?? ""} ${item.previewText}`,
            params.q,
          )
        }
        return matchesSearchQuery(`#${item.number} ${item.title} ${item.repoName}`, params.q)
      })
    }

    combined.sort((a, b) => {
      const rank = (x: WorkListItem) => {
        if (x.kind === "session" && x.eventType === "needs_input") return 0
        if (x.kind === "session" && x.eventType === "error") return 1
        return 2
      }
      const ra = rank(a)
      const rb = rank(b)
      if (ra !== rb) return ra - rb
      return b.updatedAt - a.updatedAt
    })

    return { viewId, total: combined.length, items: combined.slice(offset, offset + limit) }
  }

  // `recent` — unified cross-repo feed of recent sessions + open issues + open PRs
  const stateKind = params?.state // optional: "session" | "issue" | "pr" | "all"
  const needIssues = !stateKind || stateKind === "all" || stateKind === "issue"
  const needPrs = !stateKind || stateKind === "all" || stateKind === "pr"

  const [recentIssues, recentPrs] = await Promise.all([
    needIssues
      ? db
          .select({
            id: issues.id,
            repoId: issues.repoId,
            repoName: repos.name,
            number: issues.number,
            title: issues.title,
            state: issues.state,
            labels: issues.labels,
            milestoneTitle: milestones.title,
            authorLogin: issues.authorLogin,
            commentCount: issues.commentCount,
            updatedAt: issues.updatedAt,
          })
          .from(issues)
          .innerJoin(repos, eq(issues.repoId, repos.id))
          .leftJoin(milestones, eq(issues.milestoneId, milestones.id))
          .where(and(inArray(issues.repoId, targetRepoIds), eq(issues.state, "open")))
          .orderBy(desc(issues.updatedAt))
          .limit(80)
      : Promise.resolve([]),
    needPrs
      ? db
          .select({
            id: pullRequests.id,
            repoId: pullRequests.repoId,
            repoName: repos.name,
            number: pullRequests.number,
            title: pullRequests.title,
            state: pullRequests.state,
            headBranch: pullRequests.headBranch,
            baseBranch: pullRequests.baseBranch,
            mergeable: pullRequests.mergeable,
            draft: pullRequests.draft,
            additions: pullRequests.additions,
            deletions: pullRequests.deletions,
            changedFilesCount: pullRequests.changedFilesCount,
            commentCount: pullRequests.commentCount,
            authorLogin: pullRequests.authorLogin,
            updatedAt: pullRequests.updatedAt,
          })
          .from(pullRequests)
          .innerJoin(repos, eq(pullRequests.repoId, repos.id))
          .where(and(inArray(pullRequests.repoId, targetRepoIds), eq(pullRequests.state, "open")))
          .orderBy(desc(pullRequests.updatedAt))
          .limit(80)
      : Promise.resolve([]),
  ])

  let combined: WorkListItem[] = []
  if (!stateKind || stateKind === "all" || stateKind === "session") {
    combined.push(...sessionRows.slice(0, 100).map(toWorkSession))
  }
  if (needIssues) {
    combined.push(
      ...recentIssues.map(
        (r): WorkIssueItem => ({
          kind: "issue",
          id: r.id,
          repoId: r.repoId,
          repoName: r.repoName,
          number: r.number,
          title: r.title,
          state: r.state,
          labels: r.labels ?? [],
          milestoneTitle: r.milestoneTitle ?? null,
          authorLogin: r.authorLogin,
          commentCount: r.commentCount,
          sessionCount: 0,
          activeAgentName: null,
          activeAgentRunning: false,
          updatedAt: r.updatedAt,
        }),
      ),
    )
  }
  if (needPrs) {
    combined.push(
      ...recentPrs.map(
        (r): WorkPrItem => ({
          kind: "pr",
          id: r.id,
          repoId: r.repoId,
          repoName: r.repoName,
          number: r.number,
          title: r.title,
          state: r.state,
          headBranch: r.headBranch,
          baseBranch: r.baseBranch,
          mergeable: r.mergeable,
          draft: r.draft,
          additions: r.additions,
          deletions: r.deletions,
          changedFilesCount: r.changedFilesCount,
          commentCount: r.commentCount,
          authorLogin: r.authorLogin,
          sessionCount: 0,
          updatedAt: r.updatedAt,
        }),
      ),
    )
  }

  if (params?.agentId) {
    const target = params.agentId.toLowerCase()
    combined = combined.filter(
      (item) =>
        item.kind === "session" &&
        (item.customAgentId === params.agentId || (item.customAgentName ?? item.agent ?? "").toLowerCase() === target),
    )
  }

  if (params?.q) {
    combined = combined.filter((item) => {
      if (item.kind === "session") {
        return matchesSearchQuery(
          `${item.title} ${item.repoName} ${item.customAgentName ?? item.agent ?? ""} ${item.previewText}`,
          params.q,
        )
      }
      return matchesSearchQuery(`#${item.number} ${item.title} ${item.repoName}`, params.q)
    })
  }

  if (stateKind === "session") {
    combined.sort((a, b) => {
      const ar = a.kind === "session" && isRunningStatus(a.liveStatus) ? 0 : 1
      const br = b.kind === "session" && isRunningStatus(b.liveStatus) ? 0 : 1
      if (ar !== br) return ar - br
      return b.updatedAt - a.updatedAt
    })
  } else {
    combined.sort((a, b) => b.updatedAt - a.updatedAt)
  }
  return { viewId, total: combined.length, items: combined.slice(offset, offset + limit) }
}
