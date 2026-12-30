import { desc, eq, inArray } from "drizzle-orm"
import { Hono } from "hono"
import { db } from "../db/index"
import {
  customAgents,
  inboxStates,
  issues,
  prIssueLinks,
  pullRequests,
  repos,
  sessionLinks,
  sessions,
} from "../db/schema"
import { getLocalPeerIdentity } from "../lib/peers/identity"
import { extractPeerScopeParam, isPeerForwardedRequest, peerManager } from "../lib/peers/peer-manager"
import { parseQualifiedId, qualifyId } from "../lib/peers/types"
import { runtimeManager } from "../lib/process-manager"

export type BoardColumn = "backlog" | "in_progress" | "in_review" | "done"
export type BoardAttention = "needs_input" | "error" | null

export interface BoardLinkedPr {
  id: string
  number: number
  title: string
  state: string
  draft: number
  mergeable: string | null
  mergedAt: number | null
  htmlUrl: string | null
}

export interface BoardActiveAgent {
  id?: string
  name: string
  running: boolean
}

export interface BoardCard {
  issueId: string
  repoId: string
  repoName: string
  peerId?: string
  peerName?: string
  isLocal?: boolean
  number: number
  title: string
  state: string
  htmlUrl: string | null
  labels: Array<{ id: number; name: string; color: string }>
  authorLogin: string | null
  authorAvatar: string | null
  commentCount: number
  createdAt: number
  updatedAt: number
  column: BoardColumn
  attention: BoardAttention
  liveStatus: string | null
  latestSessionId: string | null
  latestSessionTitle: string | null
  sessionCount: number
  activeAgent: BoardActiveAgent | null
  linkedPrs: BoardLinkedPr[]
}

export interface BoardSessionSignal {
  sessionId: string
  liveStatus: string | null
  inboxEventType: string | null
  completedAt: number | null
}

export interface DeriveBoardStateInput {
  issueState: string
  linkedPrs: readonly Pick<BoardLinkedPr, "state" | "mergedAt">[]
  sessions: readonly BoardSessionSignal[]
}

export function deriveBoardState(input: DeriveBoardStateInput): {
  column: BoardColumn
  attention: BoardAttention
  liveStatus: string | null
} {
  let hasRunning = false
  let hasActiveSession = false
  let attention: BoardAttention = null
  let liveStatus: string | null = null

  for (const s of input.sessions) {
    const isBusy = s.liveStatus === "busy" || s.liveStatus === "retry"
    if (isBusy) {
      hasRunning = true
      liveStatus = s.liveStatus
    } else if (!liveStatus && s.liveStatus) {
      liveStatus = s.liveStatus
    }

    if (s.inboxEventType === "needs_input") {
      attention = "needs_input"
    } else if ((s.inboxEventType === "error" || s.liveStatus === "error") && attention !== "needs_input") {
      attention = "error"
    }

    if (s.completedAt == null) {
      hasActiveSession = true
    }
  }

  const hasOpenPr = input.linkedPrs.some((pr) => pr.state === "open")
  const allPrsMerged =
    input.linkedPrs.length > 0 && input.linkedPrs.every((pr) => pr.state === "merged" || pr.mergedAt != null)

  // Priority order:
  // 1. Done: closed issue OR all linked PRs merged (and none open)
  if (input.issueState === "closed" || (allPrsMerged && !hasOpenPr && !hasRunning)) {
    return { column: "done", attention: null, liveStatus }
  }

  // 2. If Agent explicitly needs user confirmation or errored while running, surface in_progress with attention banner
  //    UNLESS there's already an open PR with no active running session
  if (hasRunning && attention) {
    return { column: "in_progress", attention, liveStatus }
  }

  // 3. In Review: at least one open PR linked to this issue
  if (hasOpenPr) {
    return { column: "in_review", attention, liveStatus }
  }

  // 4. In Progress: running session, attention needed, or an uncompleted session attached
  if (hasRunning || attention !== null || hasActiveSession) {
    return { column: "in_progress", attention, liveStatus }
  }

  // 5. Backlog: open issue waiting to be assigned
  return { column: "backlog", attention: null, liveStatus }
}

function attentionRank(card: BoardCard): number {
  if (card.attention === "needs_input") return 0
  if (card.attention === "error") return 1
  if (card.activeAgent?.running || card.liveStatus === "busy" || card.liveStatus === "retry") return 2
  return 3
}

export function sortBoardCards(column: BoardColumn, cards: BoardCard[]): BoardCard[] {
  return [...cards].sort((a, b) => {
    if (column === "in_progress") {
      const ra = attentionRank(a)
      const rb = attentionRank(b)
      if (ra !== rb) return ra - rb
    }
    if (column === "in_review") {
      const ca = a.linkedPrs.some((p) => p.mergeable === "false") ? 0 : 1
      const cb = b.linkedPrs.some((p) => p.mergeable === "false") ? 0 : 1
      if (ca !== cb) return ca - cb
    }
    return b.updatedAt - a.updatedAt
  })
}

async function collectLiveStatusBySession(repoIds: string[]): Promise<Map<string, string>> {
  const statusMap = new Map<string, string>()
  const unique = Array.from(new Set(repoIds))
  await Promise.all(
    unique.map(async (repoId) => {
      const clients = runtimeManager.listClients(repoId)
      for (const client of clients) {
        try {
          const all = await client.getSessionStatus()
          for (const [sid, st] of Object.entries(all)) {
            if (st?.type) statusMap.set(sid, st.type)
          }
        } catch {
          // ignore individual runtime error
        }
      }
    }),
  )
  return statusMap
}

export const boardRoutes = new Hono()

// GET /api/board?repoId=<optional>&agentId=<optional>&q=<optional>&agentOnly=<optional>&doneLimit=<optional>&peerId=<optional>
boardRoutes.get("/", async (c) => {
  const repoIdFilter = c.req.query("repoId")?.trim() || undefined
  const agentFilter = c.req.query("agentId")?.trim() || undefined
  const query = c.req.query("q")?.trim().toLowerCase() || ""
  const agentOnly = c.req.query("agentOnly") === "true"
  const rawDoneLimit = Number(c.req.query("doneLimit") ?? 30)
  const doneLimit = Number.isFinite(rawDoneLimit) ? Math.max(0, Math.min(200, rawDoneLimit)) : 30

  const remoteRepo = parseQualifiedId(repoIdFilter)
  if (remoteRepo) {
    const peer = await peerManager.getPeerRow(remoteRepo.peerId)
    if (!peer || peer.enabled !== 1) {
      return c.json({
        columns: { backlog: [], in_progress: [], in_review: [], done: [] },
        counts: { backlog: 0, in_progress: 0, in_review: 0, done: 0, needsAction: 0, running: 0, total: 0 },
        updatedAt: Date.now(),
      })
    }
    const qs = new URLSearchParams({ repoId: remoteRepo.innerId, doneLimit: String(doneLimit) })
    if (agentFilter) qs.set("agentId", agentFilter)
    if (query) qs.set("q", query)
    if (agentOnly) qs.set("agentOnly", "true")
    const res = await peerManager.fetchPeerJson<{
      columns: Record<BoardColumn, BoardCard[]>
      counts: Record<string, number>
      updatedAt: number
    }>(peer, `/api/board?${qs.toString()}`)
    if (!res.ok) {
      return c.json({
        columns: { backlog: [], in_progress: [], in_review: [], done: [] },
        counts: { backlog: 0, in_progress: 0, in_review: 0, done: 0, needsAction: 0, running: 0, total: 0 },
        updatedAt: Date.now(),
      })
    }
    const qualifyCards = (list: BoardCard[]) =>
      list.map((card) => ({
        ...card,
        repoId: qualifyId(peer.id, card.repoId),
        peerId: peer.id,
        peerName: peer.name,
        isLocal: false,
      }))
    return c.json({
      columns: {
        backlog: qualifyCards(res.data.columns?.backlog ?? []),
        in_progress: qualifyCards(res.data.columns?.in_progress ?? []),
        in_review: qualifyCards(res.data.columns?.in_review ?? []),
        done: qualifyCards(res.data.columns?.done ?? []),
      },
      counts: res.data.counts,
      updatedAt: Date.now(),
    })
  }

  const self = await getLocalPeerIdentity()
  const forwarded = isPeerForwardedRequest(c.req.raw)
  const peerScope = forwarded ? "local" : extractPeerScopeParam(c.req.raw)
  const includeLocal = !peerScope || peerScope === "all" || peerScope === "local" || peerScope === self.peerId

  const columns: Record<BoardColumn, BoardCard[]> = {
    backlog: [],
    in_progress: [],
    in_review: [],
    done: [],
  }

  const repoRows = includeLocal
    ? repoIdFilter
      ? await db.select({ id: repos.id, name: repos.name }).from(repos).where(eq(repos.id, repoIdFilter))
      : await db.select({ id: repos.id, name: repos.name }).from(repos).where(eq(repos.kind, "repo"))
    : []

  if (repoRows.length > 0) {
    const repoIds = repoRows.map((r) => r.id)
    const repoNameMap = new Map(repoRows.map((r) => [r.id, r.name]))

    const [issueRows, prRows, prLinkRows, sessionRows, sessionLinkRows, liveStatusMap] = await Promise.all([
      db.select().from(issues).where(inArray(issues.repoId, repoIds)).orderBy(desc(issues.updatedAt)).limit(500),
      db.select().from(pullRequests).where(inArray(pullRequests.repoId, repoIds)),
      db.select().from(prIssueLinks),
      db
        .select({
          id: sessions.id,
          repoId: sessions.repoId,
          issueId: sessions.issueId,
          parentId: sessions.parentId,
          title: sessions.title,
          agent: sessions.agent,
          customAgentId: sessions.customAgentId,
          customAgentName: customAgents.name,
          completedAt: sessions.completedAt,
          timeUpdated: sessions.timeUpdated,
          inboxEventType: inboxStates.eventType,
        })
        .from(sessions)
        .leftJoin(customAgents, eq(sessions.customAgentId, customAgents.id))
        .leftJoin(inboxStates, eq(inboxStates.sessionId, sessions.id))
        .where(inArray(sessions.repoId, repoIds))
        .orderBy(desc(sessions.timeUpdated)),
      db.select().from(sessionLinks),
      collectLiveStatusBySession(repoIds),
    ])

    const issueIdSet = new Set(issueRows.map((i) => i.id))
    const prById = new Map<string, BoardLinkedPr>()
    for (const pr of prRows) {
      prById.set(pr.id, {
        id: pr.id,
        number: pr.number,
        title: pr.title,
        state: pr.state,
        draft: pr.draft,
        mergeable: pr.mergeable ?? null,
        mergedAt: pr.mergedAt ?? null,
        htmlUrl: pr.htmlUrl ?? null,
      })
    }

    const prsByIssue = new Map<string, Map<string, BoardLinkedPr>>()
    const addPrForIssue = (issueId: string, pr: BoardLinkedPr) => {
      let map = prsByIssue.get(issueId)
      if (!map) {
        map = new Map()
        prsByIssue.set(issueId, map)
      }
      map.set(pr.id, pr)
    }

    for (const link of prLinkRows) {
      if (!issueIdSet.has(link.issueId)) continue
      const pr = prById.get(link.prId)
      if (pr) addPrForIssue(link.issueId, pr)
    }

    const extraIssuesBySession = new Map<string, string[]>()
    const prsBySession = new Map<string, BoardLinkedPr[]>()
    for (const sl of sessionLinkRows) {
      if (sl.type === "issue" && issueIdSet.has(sl.targetId)) {
        const list = extraIssuesBySession.get(sl.sessionId) ?? []
        list.push(sl.targetId)
        extraIssuesBySession.set(sl.sessionId, list)
      } else if (sl.type === "pr") {
        const pr = prById.get(sl.targetId)
        if (pr) {
          const list = prsBySession.get(sl.sessionId) ?? []
          list.push(pr)
          prsBySession.set(sl.sessionId, list)
        }
      }
    }

    type SessionRecord = (typeof sessionRows)[number]
    const sessionsByIssue = new Map<string, SessionRecord[]>()
    const attachSessionToIssue = (issueId: string, row: SessionRecord) => {
      const list = sessionsByIssue.get(issueId) ?? []
      if (!list.some((existing) => existing.id === row.id)) {
        list.push(row)
        sessionsByIssue.set(issueId, list)
      }
      const sessionPrs = prsBySession.get(row.id)
      if (sessionPrs) {
        for (const pr of sessionPrs) addPrForIssue(issueId, pr)
      }
    }

    for (const s of sessionRows) {
      if (s.parentId) continue
      if (s.issueId && issueIdSet.has(s.issueId)) {
        attachSessionToIssue(s.issueId, s)
      }
      const extra = extraIssuesBySession.get(s.id)
      if (extra) {
        for (const iid of extra) attachSessionToIssue(iid, s)
      }
    }

    for (const issue of issueRows) {
      const repoName = repoNameMap.get(issue.repoId) ?? ""
      const linkedPrs = Array.from(prsByIssue.get(issue.id)?.values() ?? []).sort((a, b) => b.number - a.number)
      const issueSessions = sessionsByIssue.get(issue.id) ?? []

      const signals: BoardSessionSignal[] = issueSessions.map((s) => ({
        sessionId: s.id,
        liveStatus: liveStatusMap.get(s.id) ?? null,
        inboxEventType: s.inboxEventType ?? null,
        completedAt: s.completedAt ?? null,
      }))

      let activeAgent: BoardActiveAgent | null = null
      let representativeSession: SessionRecord | null = issueSessions[0] ?? null
      for (const s of issueSessions) {
        const live = liveStatusMap.get(s.id)
        const isRunning = live === "busy" || live === "retry"
        const isNeedsAction = s.inboxEventType === "needs_input" || s.inboxEventType === "error"
        if (isNeedsAction) {
          representativeSession = s
        } else if (isRunning && representativeSession && liveStatusMap.get(representativeSession.id) !== "busy") {
          representativeSession = s
        }

        const label = s.customAgentName ?? (s.agent?.trim() || "")
        if (label && (!activeAgent || (isRunning && !activeAgent.running))) {
          activeAgent = {
            id: s.customAgentId ?? undefined,
            name: label,
            running: isRunning,
          }
        }
      }

      const derived = deriveBoardState({
        issueState: issue.state,
        linkedPrs,
        sessions: signals,
      })

      if (agentOnly && !activeAgent) continue
      if (agentFilter) {
        const matchesAgent =
          activeAgent?.id === agentFilter ||
          activeAgent?.name === agentFilter ||
          issueSessions.some((s) => s.customAgentId === agentFilter || s.customAgentName === agentFilter)
        if (!matchesAgent) continue
      }
      if (query) {
        const labelText = (issue.labels ?? []).map((l) => l.name).join(" ")
        const prText = linkedPrs.map((p) => `pr#${p.number} #${p.number} ${p.title}`).join(" ")
        const hay =
          `#${issue.number} ${issue.title} ${repoName} ${labelText} ${activeAgent?.name ?? ""} ${prText}`.toLowerCase()
        if (!hay.includes(query)) continue
      }

      const card: BoardCard = {
        issueId: issue.id,
        repoId: issue.repoId,
        repoName,
        peerId: self.peerId,
        peerName: self.peerName,
        isLocal: true,
        number: issue.number,
        title: issue.title,
        state: issue.state,
        htmlUrl: issue.htmlUrl ?? null,
        labels: issue.labels ?? [],
        authorLogin: issue.authorLogin ?? null,
        authorAvatar: issue.authorAvatar ?? null,
        commentCount: issue.commentCount,
        createdAt: issue.createdAt,
        updatedAt: issue.updatedAt,
        column: derived.column,
        attention: derived.attention,
        liveStatus: derived.liveStatus,
        latestSessionId: representativeSession?.id ?? null,
        latestSessionTitle: representativeSession?.title ?? null,
        sessionCount: issueSessions.length,
        activeAgent,
        linkedPrs,
      }

      columns[card.column].push(card)
    }
  }

  if (!forwarded && !repoIdFilter && peerScope !== "local" && peerScope !== self.peerId) {
    const qs = new URLSearchParams({ doneLimit: String(doneLimit) })
    if (agentFilter) qs.set("agentId", agentFilter)
    if (query) qs.set("q", query)
    if (agentOnly) qs.set("agentOnly", "true")
    const remoteBatches = await peerManager.fanOutToPeers(peerScope, async (peer) => {
      const res = await peerManager.fetchPeerJson<{ columns: Record<BoardColumn, BoardCard[]> }>(
        peer,
        `/api/board?${qs.toString()}`,
      )
      return res.ok ? res.data : null
    })
    for (const { peer, result } of remoteBatches) {
      for (const col of ["backlog", "in_progress", "in_review", "done"] as BoardColumn[]) {
        for (const card of result.columns?.[col] ?? []) {
          columns[col].push({
            ...card,
            repoId: qualifyId(peer.id, card.repoId),
            peerId: peer.id,
            peerName: peer.name,
            isLocal: false,
          })
        }
      }
    }
  }

  const sortedBacklog = sortBoardCards("backlog", columns.backlog)
  const sortedInProgress = sortBoardCards("in_progress", columns.in_progress)
  const sortedInReview = sortBoardCards("in_review", columns.in_review)
  const sortedDoneAll = sortBoardCards("done", columns.done)
  const sortedDone = sortedDoneAll.slice(0, doneLimit)

  const needsAction =
    sortedInProgress.filter((c) => c.attention !== null).length +
    sortedInReview.filter((c) => c.attention !== null).length
  const running =
    sortedInProgress.filter((c) => c.activeAgent?.running || c.liveStatus === "busy" || c.liveStatus === "retry")
      .length +
    sortedInReview.filter((c) => c.activeAgent?.running || c.liveStatus === "busy" || c.liveStatus === "retry").length

  return c.json({
    columns: {
      backlog: sortedBacklog,
      in_progress: sortedInProgress,
      in_review: sortedInReview,
      done: sortedDone,
    },
    counts: {
      backlog: sortedBacklog.length,
      in_progress: sortedInProgress.length,
      in_review: sortedInReview.length,
      done: sortedDoneAll.length,
      needsAction,
      running,
      total: sortedBacklog.length + sortedInProgress.length + sortedInReview.length + sortedDoneAll.length,
    },
    updatedAt: Date.now(),
  })
})
