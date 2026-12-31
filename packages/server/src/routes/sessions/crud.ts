import { and, eq, inArray } from "drizzle-orm"
import type { Hono } from "hono"
import type { ContentfulStatusCode } from "hono/utils/http-status"
import { isSessionConfigRuntime } from "../../core/runtime-capabilities"
import type { RuntimeClient } from "../../core/runtime-client"
import type { PromptFile, Session, SessionStatus } from "../../core/runtime-types"
import { db } from "../../db/index"
import {
  fillDerivedSessionTitles,
  getFirstUserMessageTitles,
  getRepoDirectory,
  getSessionFromDB,
  getSessionLinksFromDB,
  getTodosFromDB,
  listRepoSessionsFromDB,
} from "../../db/query"
import { issues, pullRequests, repos, sessionLinks, sessions as sessionsTable } from "../../db/schema"
import { syncSessionsList } from "../../db/sync"
import { syncInboxWithSessionCompleted } from "../../lib/inbox-service"
import { paginatedResponse, parsePagination } from "../../lib/pagination"
import { runtimeManager } from "../../lib/process-manager"
import { launchSession, SessionLaunchError } from "../../lib/session-launcher"
import { getSessionClient } from "../../lib/session-runtime"
import { parseBody } from "../../lib/validation"
import { logger } from "../../middleware/logger"
import { resolveSessionWorkspace } from "./files"
import { CreateSessionBody, SessionLinkBody, UpdateSessionBody, validateFiles } from "./schemas"

async function resolveLiveSessionStatus(
  repoId: string | undefined,
  sessionId: string,
  primaryClient: RuntimeClient | null,
): Promise<SessionStatus> {
  const candidates: RuntimeClient[] = []
  const seen = new Set<RuntimeClient>()
  const add = (c: RuntimeClient | null | undefined) => {
    if (!c || seen.has(c)) return
    seen.add(c)
    candidates.push(c)
  }

  add(primaryClient)
  if (repoId) {
    for (const c of runtimeManager.listClients(repoId)) {
      add(c)
    }
  }

  const [ws, sessionRow] = await Promise.all([
    resolveSessionWorkspace(sessionId).catch(() => null),
    db
      .select({ directory: sessionsTable.directory, repoId: sessionsTable.repoId })
      .from(sessionsTable)
      .where(eq(sessionsTable.id, sessionId))
      .then((rows) => rows[0] ?? null)
      .catch(() => null),
  ])
  // If a snapshot request arrives under a stale/different URL repoId (e.g. during cross-repo
  // navigation), also inspect the session's true owning repo so an active busy turn is never
  // misreported as idle ("ready").
  if (sessionRow?.repoId && sessionRow.repoId !== repoId) {
    for (const c of runtimeManager.listClients(sessionRow.repoId)) {
      add(c)
    }
  }
  const extraDirs = new Set<string>()
  if (ws?.localPath) extraDirs.add(ws.localPath)
  if (sessionRow?.directory) extraDirs.add(sessionRow.directory)
  for (const dir of extraDirs) {
    for (const c of [...candidates]) {
      try {
        add(c.withDirectory(dir))
      } catch {
        // Ignore runtimes without per-directory scoping
      }
    }
  }

  let fallback: SessionStatus = { type: "idle" }
  for (const client of candidates) {
    try {
      const all = await client.getSessionStatus()
      const found = all[sessionId]
      if (!found) continue
      if (found.type === "busy" || found.type === "retry") return found
      if (found.type === "error") {
        fallback = found
      } else if (fallback.type === "idle" && ("outcome" in found || "reason" in found)) {
        fallback = found
      }
    } catch {
      // Ignore individual runtime polling errors
    }
  }
  return fallback
}

export function registerCrudRoutes(app: Hono): void {
  app.post("/", async (c) => {
    const repoId = c.req.param("repoId")
    if (!repoId) {
      return c.json({ error: "Missing repoId" }, 400)
    }
    const [body, err] = await parseBody(c, CreateSessionBody)
    if (err) return err

    let files: PromptFile[] = []
    try {
      files = validateFiles(body.files)
    } catch (e) {
      return c.json({ error: e instanceof Error ? e.message : "Invalid files" }, 400)
    }

    try {
      const launched = await launchSession({
        repoId,
        message: body.message,
        title: body.title,
        agent: body.agent,
        model: body.model,
        variant: body.variant,
        issueId: body.issueId,
        customAgentId: body.customAgentId,
        runtimeType: body.runtimeType,
        files,
        configOptions: body.configOptions,
        inboxNotifyPolicy: body.inboxNotifyPolicy,
        isDelegatedTask: body.isDelegatedTask,
        useWorktree: body.useWorktree,
        handoffFiles: body.handoffFiles,
      })

      return c.json(
        {
          ...launched.session,
          agent: launched.agent,
          issueId: launched.issueId,
          customAgentId: launched.customAgentId,
          workspaceId: launched.workspaceId,
          runtimeType: launched.runtimeType,
          runtimeSessionId: launched.runtimeSessionId,
        },
        201,
      )
    } catch (e) {
      if (e instanceof SessionLaunchError) {
        return c.json({ error: e.message }, e.status as ContentfulStatusCode)
      }
      throw e
    }
  })

  app.get("/", async (c) => {
    const repoId = c.req.param("repoId")
    if (!repoId) return c.json({ error: "Missing repoId" }, 400)
    const directory = await getRepoDirectory(repoId)
    const pg = parsePagination({ limit: c.req.query("limit"), offset: c.req.query("offset") })
    if (!directory) return c.json(paginatedResponse([], 0, pg))

    const clients = runtimeManager.listClients(repoId)
    let liveIds: Set<string> | undefined
    let liveResult: Array<Record<string, unknown>> | undefined

    if (clients.length > 0) {
      const combinedList: Session[] = []
      const seenIds = new Set<string>()
      for (const client of clients) {
        try {
          const list = await client.listSessions()
          if (list.length > 0 && !client.selfPersistsEvents) {
            syncSessionsList(list).catch((err) => {
              logger.warn({ err, repoId }, "session list sync failed")
            })
          }
          for (const item of list) {
            if (seenIds.has(item.id)) continue
            seenIds.add(item.id)
            combinedList.push(item)
          }
        } catch (err) {
          logger.warn({ err, repoId }, "runtime unavailable for listSessions, continuing")
        }
      }
      if (combinedList.length > 0) {
        const ids = combinedList.map((s) => s.id)
        liveIds = new Set(ids)
        const dbRows = await db
          .select({
            id: sessionsTable.id,
            issueId: sessionsTable.issueId,
            title: sessionsTable.title,
            parentId: sessionsTable.parentId,
            completedAt: sessionsTable.completedAt,
            pinnedAt: sessionsTable.pinnedAt,
            runtimeType: sessionsTable.runtimeType,
            runtimeSessionId: sessionsTable.runtimeSessionId,
          })
          .from(sessionsTable)
          .where(inArray(sessionsTable.id, ids))
        const dbMap = new Map(dbRows.map((r) => [r.id, r]))
        liveResult = combinedList
          .filter((s) => {
            const row = dbMap.get(s.id)
            return !(row?.title?.startsWith("[internal]") || s.title?.startsWith("[internal]"))
          })
          .map((s) => {
            const row = dbMap.get(s.id)
            return {
              ...s,
              issueId: row?.issueId ?? null,
              ...(row?.title ? { title: row.title } : {}),
              ...(row?.parentId && !s.parentID ? { parentID: row.parentId } : {}),
              ...(row?.completedAt ? { completedAt: row.completedAt } : {}),
              ...(row?.pinnedAt ? { pinnedAt: row.pinnedAt } : {}),
              runtimeType: row?.runtimeType ?? "opencode",
              runtimeSessionId: row?.runtimeSessionId ?? s.id,
            }
          })
      }
    }

    const dbSessions = await listRepoSessionsFromDB(repoId)
    const dbOnly = liveIds
      ? dbSessions.filter((s) => !liveIds?.has(s.id) && !s.title?.startsWith("[internal]"))
      : dbSessions.filter((s) => !s.title?.startsWith("[internal]"))

    const merged = [...(liveResult ?? []), ...dbOnly]
    await fillDerivedSessionTitles(merged as Array<{ id: string; title?: string }>)
    merged.sort((a, b) => {
      const pa = typeof a.pinnedAt === "number" ? a.pinnedAt : undefined
      const pb = typeof b.pinnedAt === "number" ? b.pinnedAt : undefined
      if (pa && !pb) return -1
      if (!pa && pb) return 1
      if (pa && pb) return pb - pa
      const ta =
        a.time != null && typeof a.time === "object" && "updated" in a.time && typeof a.time.updated === "number"
          ? a.time.updated
          : 0
      const tb =
        b.time != null && typeof b.time === "object" && "updated" in b.time && typeof b.time.updated === "number"
          ? b.time.updated
          : 0
      return tb - ta
    })

    const total = merged.length
    const items = merged.slice(pg.offset, pg.offset + pg.limit)
    return c.json(paginatedResponse(items, total, pg))
  })

  // Bulk status — returns all session statuses in one call.
  // MUST be registered before /:id to avoid being shadowed by the param route.
  app.get("/all-links", async (c) => {
    const allLinks = await db.select().from(sessionLinks)
    const issueIds = [...new Set(allLinks.filter((l) => l.type === "issue").map((l) => l.targetId))]
    const prIds = [...new Set(allLinks.filter((l) => l.type === "pr").map((l) => l.targetId))]

    const issueRows =
      issueIds.length > 0
        ? await db
            .select({ id: issues.id, number: issues.number, title: issues.title, state: issues.state })
            .from(issues)
            .where(inArray(issues.id, issueIds))
        : []
    const prRows =
      prIds.length > 0
        ? await db
            .select({
              id: pullRequests.id,
              number: pullRequests.number,
              title: pullRequests.title,
              state: pullRequests.state,
              mergedAt: pullRequests.mergedAt,
            })
            .from(pullRequests)
            .where(inArray(pullRequests.id, prIds))
        : []

    const issueMap = new Map(issueRows.map((r) => [r.id, r]))
    const prMap = new Map(prRows.map((r) => [r.id, r]))

    const result: Record<string, { issues: typeof issueRows; pullRequests: typeof prRows }> = {}
    for (const link of allLinks) {
      if (!result[link.sessionId]) result[link.sessionId] = { issues: [], pullRequests: [] }
      if (link.type === "issue") {
        const row = issueMap.get(link.targetId)
        if (row) result[link.sessionId].issues.push(row)
      } else {
        const row = prMap.get(link.targetId)
        if (row) result[link.sessionId].pullRequests.push(row)
      }
    }
    return c.json(result)
  })

  app.get("/snapshot/:id", async (c) => {
    const repoId = c.req.param("repoId")
    const sessionId = c.req.param("id")

    // Read-only snapshot must never spawn an unloaded per-session process.
    const client = await getSessionClient(repoId, sessionId, { load: false })

    const liveSessionPromise = client ? client.getSession(sessionId).catch(() => null) : Promise.resolve(null)
    const statusPromise = resolveLiveSessionStatus(repoId, sessionId, client)
    const liveTodosPromise = client ? client.getTodos(sessionId).catch(() => null) : Promise.resolve(null)
    const liveQuestionsPromise = client
      ? client
          .listQuestions()
          .then((qs) => qs.filter((q) => q.sessionID === sessionId))
          .catch(() => [])
      : Promise.resolve([])

    const [dbSession, liveSession, liveTodos, status, links, pendingQuestions] = await Promise.all([
      getSessionFromDB(sessionId),
      liveSessionPromise,
      liveTodosPromise,
      statusPromise,
      getSessionLinksFromDB(sessionId),
      liveQuestionsPromise,
    ])

    const session = liveSession
      ? {
          ...liveSession,
          ...(dbSession
            ? {
                cost: dbSession.cost,
                tokens: dbSession.tokens,
                model: dbSession.model,
                runtimeType: dbSession.runtimeType,
                runtimeSessionId: dbSession.runtimeSessionId ?? undefined,
                ...(dbSession.title ? { title: dbSession.title } : {}),
              }
            : {}),
        }
      : dbSession
    let sessionWithTitle = session
    if (session && !session.title?.trim()) {
      const title = (await getFirstUserMessageTitles([sessionId])).get(sessionId)
      if (title) sessionWithTitle = { ...session, title }
    }
    const todos = liveTodos ?? (await getTodosFromDB(sessionId))

    return c.json({ session: sessionWithTitle, todos, status, links, pendingQuestions })
  })

  app.get("/config-defaults", async (c) => {
    const repoId = c.req.param("repoId")
    const requestedRuntime = c.req.query("runtimeType") || undefined
    let client = runtimeManager.getClient(repoId, requestedRuntime)
    if (!client && repoId) {
      const [repo] = await db
        .select({ localPath: repos.localPath, runtimeType: repos.runtimeType })
        .from(repos)
        .where(eq(repos.id, repoId))
      const targetRuntime = requestedRuntime ?? repo?.runtimeType ?? undefined
      if (repo && isSessionConfigRuntime(targetRuntime)) {
        try {
          client = await runtimeManager.ensureRuntime(repoId, repo.localPath, targetRuntime)
        } catch {}
      }
    }
    const defaults = (await client?.discoverDefaultConfig?.()) ?? client?.getDefaultConfig?.()
    if (!defaults || defaults.configOptions.length === 0) {
      return c.json({ configOptions: [], available: false })
    }
    return c.json({ ...defaults, available: true })
  })

  app.get("/status", async (c) => {
    const repoId = c.req.param("repoId")
    const clients = repoId ? runtimeManager.listClients(repoId) : []
    const merged: Record<string, SessionStatus> = {}
    for (const client of clients) {
      try {
        Object.assign(merged, await client.getSessionStatus())
      } catch {}
    }
    return c.json(merged)
  })

  app.get("/:id", async (c) => {
    const repoId = c.req.param("repoId")
    const sessionId = c.req.param("id")
    const client = await getSessionClient(repoId, sessionId, { load: false })
    if (client) {
      try {
        const live = await client.getSession(sessionId)
        const dbSession = await getSessionFromDB(sessionId)
        let title = dbSession?.title?.trim() || live.title?.trim()
        if (!title) title = (await getFirstUserMessageTitles([sessionId])).get(sessionId)
        if (dbSession) {
          return c.json({
            ...live,
            ...(title ? { title } : {}),
            cost: dbSession.cost,
            tokens: dbSession.tokens,
            model: dbSession.model,
            runtimeType: dbSession.runtimeType,
            runtimeSessionId: dbSession.runtimeSessionId ?? undefined,
          })
        }
        return c.json(title ? { ...live, title } : live)
      } catch (err) {
        logger.warn({ err, repoId }, "opencode unavailable for getSession, falling back to DB")
      }
    }
    const session = await getSessionFromDB(sessionId)
    if (!session) return c.json({ error: "Session not found" }, 404)
    return c.json(session)
  })

  app.get("/:id/todos", async (c) => {
    const repoId = c.req.param("repoId")
    const id = c.req.param("id")
    const client = await getSessionClient(repoId, id, { load: false })
    if (client) {
      try {
        return c.json(await client.getTodos(id))
      } catch (err) {
        logger.warn({ err, repoId }, "opencode unavailable for getTodos, falling back to DB")
      }
    }
    return c.json(await getTodosFromDB(id))
  })

  app.patch("/:id", async (c) => {
    const sessionId = c.req.param("id")
    const [body, err] = await parseBody(c, UpdateSessionBody)
    if (err) return err
    const updates: Record<string, unknown> = {}
    if ("issueId" in body) updates.issueId = body.issueId ?? null
    if ("title" in body && typeof body.title === "string") updates.title = body.title
    if ("completedAt" in body) updates.completedAt = body.completedAt ?? null
    if ("pinnedAt" in body) updates.pinnedAt = body.pinnedAt ?? null
    if (Object.keys(updates).length > 0) {
      await db.update(sessionsTable).set(updates).where(eq(sessionsTable.id, sessionId))
    }
    if ("completedAt" in body) {
      await syncInboxWithSessionCompleted(sessionId, Boolean(body.completedAt))
    }
    return c.json({ ok: true })
  })

  app.get("/:id/links", async (c) => {
    const sessionId = c.req.param("id")
    const links = await db.select().from(sessionLinks).where(eq(sessionLinks.sessionId, sessionId))

    const issueIds = links.filter((l) => l.type === "issue").map((l) => l.targetId)
    const prIds = links.filter((l) => l.type === "pr").map((l) => l.targetId)

    const linkedIssues = issueIds.length > 0 ? await db.select().from(issues).where(inArray(issues.id, issueIds)) : []
    const linkedPrs =
      prIds.length > 0 ? await db.select().from(pullRequests).where(inArray(pullRequests.id, prIds)) : []

    return c.json({ issues: linkedIssues, pullRequests: linkedPrs })
  })

  app.post("/:id/links", async (c) => {
    const sessionId = c.req.param("id")
    const [body, err] = await parseBody(c, SessionLinkBody)
    if (err) return err
    await db
      .insert(sessionLinks)
      .values({
        sessionId,
        type: body.type,
        targetId: body.targetId,
        createdAt: Date.now(),
      })
      .onConflictDoNothing()
    return c.json({ ok: true }, 201)
  })

  app.delete("/:id/links", async (c) => {
    const sessionId = c.req.param("id")
    const [body, err] = await parseBody(c, SessionLinkBody)
    if (err) return err
    await db
      .delete(sessionLinks)
      .where(
        and(
          eq(sessionLinks.sessionId, sessionId),
          eq(sessionLinks.type, body.type),
          eq(sessionLinks.targetId, body.targetId),
        ),
      )
    return c.json({ ok: true })
  })

  app.get("/:id/status", async (c) => {
    const repoId = c.req.param("repoId")
    const id = c.req.param("id")
    const client = await getSessionClient(repoId, id, { load: false })
    const status = await resolveLiveSessionStatus(repoId, id, client)
    return c.json(status)
  })
}
