import { and, asc, desc, eq, inArray, isNull } from "drizzle-orm"
import type { Hono } from "hono"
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
import {
  agentMemories,
  customAgentFragments,
  customAgents,
  issues,
  promptFragments,
  pullRequests,
  repos,
  sessionLinks,
  sessions as sessionsTable,
} from "../../db/schema"
import { syncSessionsList } from "../../db/sync"
import { resolveAgent } from "../../lib/agent-validator"
import { DEFAULT_VARIANT } from "../../lib/config"
import { recordInboxEvent, syncInboxWithSessionCompleted, truncatePreview } from "../../lib/inbox-service"
import { paginatedResponse, parsePagination } from "../../lib/pagination"
import { runtimeManager } from "../../lib/process-manager"
import { getSessionClient } from "../../lib/session-runtime"
import { deriveSessionTitle } from "../../lib/session-title"
import { parseBody } from "../../lib/validation"
import { workspaceManager } from "../../lib/workspace-manager"
import { logger } from "../../middleware/logger"
import { resolveSessionWorkspace } from "./files"
import { autoAssignIssue, buildIssueContext } from "./issue-context"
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

  const ws = await resolveSessionWorkspace(sessionId).catch(() => null)
  if (ws?.localPath) {
    for (const c of [...candidates]) {
      try {
        add(c.withDirectory(ws.localPath))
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
    const [repo] = await db.select().from(repos).where(eq(repos.id, repoId))
    if (!repo) {
      return c.json({ error: "Repo not found" }, 404)
    }
    const [body, err] = await parseBody(c, CreateSessionBody)
    if (err) return err
    const message = typeof body.message === "string" ? body.message.trim() : ""
    const hasContext = Boolean(body.issueId) || Boolean(body.customAgentId)

    let files: PromptFile[] = []
    try {
      files = validateFiles(body.files)
    } catch (e) {
      return c.json({ error: e instanceof Error ? e.message : "Invalid files" }, 400)
    }

    const hasFiles = files.length > 0
    if (!message && !hasContext && !hasFiles) {
      return c.json(
        { error: "Either a non-empty 'message', an 'issueId', a 'customAgentId', or a file is required" },
        400,
      )
    }

    const customAgentRow = body.customAgentId
      ? (await db.select().from(customAgents).where(eq(customAgents.id, body.customAgentId)))[0]
      : undefined

    // 3-tier runtime resolution: explicit manual override > Custom Agent binding > Repo default
    const runtimeType = body.runtimeType ?? customAgentRow?.runtimeType ?? repo.runtimeType ?? "opencode"
    const isAntigravity = runtimeType === "antigravity"

    if (isAntigravity) {
      if (!message && !customAgentRow && !hasFiles) {
        return c.json({ error: "A non-empty message or image attachment is required for the Antigravity runtime" }, 400)
      }
    }

    let agent = isAntigravity ? undefined : body.agent
    let model = isAntigravity ? undefined : body.model
    let systemPrompt: string | undefined
    let systemPromptPosition = -1
    let customAgentId: string | null = null
    let memoryEnabled = false

    const requestedTitle = body.title?.trim() ?? ""
    const fallbackFileTitle = hasFiles ? files[0]?.filename?.trim() || "图片对话" : ""
    const initialTitle =
      requestedTitle || (isAntigravity ? deriveSessionTitle(message || fallbackFileTitle) : "") || undefined

    if (customAgentRow) {
      customAgentId = customAgentRow.id
      memoryEnabled = customAgentRow.memoryEnabled === 1
      if (isAntigravity) {
        // Only forward baseAgent as native `agy --agent <name>` when this Custom Agent is explicitly Antigravity-scoped.
        if (customAgentRow.runtimeType === "antigravity" && customAgentRow.baseAgent?.trim()) {
          agent = customAgentRow.baseAgent.trim()
        }
      } else {
        if (customAgentRow.baseAgent?.trim()) agent = customAgentRow.baseAgent.trim()
        if (customAgentRow.model && customAgentRow.runtimeType !== "antigravity") model = customAgentRow.model
      }
      if (customAgentRow.systemPrompt) systemPrompt = customAgentRow.systemPrompt
      systemPromptPosition = customAgentRow.systemPromptPosition
    }

    const parts: string[] = []
    if (customAgentId) {
      const frags = await db
        .select({ content: promptFragments.content })
        .from(customAgentFragments)
        .innerJoin(promptFragments, eq(customAgentFragments.fragmentId, promptFragments.id))
        .where(eq(customAgentFragments.customAgentId, customAgentId))
        .orderBy(asc(customAgentFragments.position))
      for (const f of frags) {
        if (f.content) parts.push(f.content)
      }
    }
    if (systemPrompt) {
      const insertAt =
        systemPromptPosition >= 0 && systemPromptPosition <= parts.length ? systemPromptPosition : parts.length
      parts.splice(insertAt, 0, systemPrompt)
    }
    if (customAgentId && memoryEnabled) {
      const memories = await db
        .select()
        .from(agentMemories)
        .where(and(eq(agentMemories.customAgentId, customAgentId), isNull(agentMemories.supersededBy)))
        .orderBy(desc(agentMemories.importance), desc(agentMemories.updatedAt))
        .limit(15)
      if (memories.length > 0) {
        const memBlock = memories.map((m) => `[${m.category}] ${m.content}`).join("\n\n")
        parts.push(
          `[AGENT MEMORY]\n以下是你从历史 session 中积累的经验。\n如果以下经验与当前任务要求冲突，以当前任务为准。\n\n${memBlock}\n[/AGENT MEMORY]`,
        )
      }
    }
    if (body.issueId && !isAntigravity) {
      const context = await buildIssueContext(body.issueId)
      if (context) parts.push(context)
    }
    if (message) parts.push(message)

    const client = await runtimeManager.ensureRuntime(repoId, repo.localPath, runtimeType)
    if (repo.status !== "active") {
      await db.update(repos).set({ status: "active", updatedAt: Date.now() }).where(eq(repos.id, repoId))
    }
    if (!isAntigravity) {
      agent = await resolveAgent(client, agent)
    }

    let workspaceId: string | null = null
    let cwd = repo.localPath

    if (repo.worktreeEnabled) {
      const workspace = await workspaceManager.create(repoId, repo.localPath, undefined, runtimeType)
      workspaceId = workspace.id
      cwd = workspace.localPath
      if (!isAntigravity) {
        parts.unshift(
          `[WORKSPACE]\nYour working directory for this session is: ${workspace.localPath}\nYou are on branch: ${workspace.branch} (this is a temporary branch name).\nAll file operations (read, write, edit, grep, glob) must use this directory as the base path.\nWhen committing, work within this directory.\nWhen creating a pull request, you MUST use a descriptive semantic branch name for the head parameter (e.g. "feature/add-auth", "fix/login-bug"), NOT the current temporary branch name "${workspace.branch}". The system will automatically rename the branch for you.\n[/WORKSPACE]`,
        )
      }
    }

    const prompt = parts.join("\n\n---\n\n")

    let session: Session
    try {
      session = await client.createSession({ agent, title: initialTitle, cwd })
    } catch (e) {
      if (workspaceId) await workspaceManager.remove(workspaceId).catch(() => {})
      throw e
    }

    const now = Date.now()
    await db
      .insert(sessionsTable)
      .values({
        id: session.id,
        title: requestedTitle,
        repoId,
        workspaceId,
        issueId: body.issueId ?? null,
        customAgentId,
        agent: agent ?? null,
        model: session.model ?? null,
        directory: cwd,
        runtimeType,
        runtimeSessionId: session.runtimeSessionId ?? session.id,
        timeCreated: now,
        timeUpdated: now,
      })
      .onConflictDoUpdate({
        target: sessionsTable.id,
        set: { repoId, workspaceId, issueId: body.issueId ?? null, customAgentId, timeUpdated: now },
      })
    // Merge Antigravity Custom Agent config defaults with explicit request overrides
    const effectiveConfigOptions: Array<{ configId: string; value: string }> = []
    if (isAntigravity) {
      const merged = new Map<string, string>()
      if (customAgentRow?.runtimeType === "antigravity") {
        if (customAgentRow.model?.trim()) merged.set("model", customAgentRow.model.trim())
        if (customAgentRow.variant?.trim()) merged.set("thought_level", customAgentRow.variant.trim())
        if (customAgentRow.mode?.trim()) merged.set("mode", customAgentRow.mode.trim())
      }
      for (const opt of body.configOptions ?? []) {
        merged.set(opt.configId, opt.value)
      }
      for (const [configId, value] of merged) {
        effectiveConfigOptions.push({ configId, value })
      }
    } else if (body.configOptions?.length) {
      effectiveConfigOptions.push(...body.configOptions)
    }

    try {
      if (effectiveConfigOptions.length > 0 && client.setConfigOption) {
        for (const opt of effectiveConfigOptions) {
          await client.setConfigOption(session.id, opt.configId, opt.value)
        }
        session = await client.getSession(session.id).catch(() => session)
      }
      await client.prompt(
        session.id,
        prompt,
        isAntigravity ? { files } : { agent, model, variant: body.variant ?? DEFAULT_VARIANT, files },
      )
    } catch (e) {
      logger.error({ err: e, sessionId: session.id, agent, model }, "prompt failed after session creation, cleaning up")
      await client
        .deleteSession(session.id)
        .catch((cleanupErr) =>
          logger.error({ err: cleanupErr, sessionId: session.id }, "failed to delete runtime session during cleanup"),
        )
      await db
        .delete(sessionsTable)
        .where(eq(sessionsTable.id, session.id))
        .catch((cleanupErr) =>
          logger.error({ err: cleanupErr, sessionId: session.id }, "failed to delete DB session during cleanup"),
        )
      if (workspaceId) {
        await workspaceManager
          .remove(workspaceId)
          .catch((cleanupErr) =>
            logger.error({ err: cleanupErr, workspaceId }, "failed to remove workspace during cleanup"),
          )
      }
      throw e
    }

    if (body.issueId) {
      autoAssignIssue(repo, body.issueId).catch((err) =>
        logger.warn({ err, issueId: body?.issueId }, "auto-assign issue failed"),
      )
    }

    void recordInboxEvent({
      sessionId: session.id,
      repoId,
      eventType: "running",
      previewText: truncatePreview(message || requestedTitle || ""),
    })

    return c.json(
      {
        ...session,
        agent,
        issueId: body.issueId ?? null,
        customAgentId,
        workspaceId,
        runtimeType,
        runtimeSessionId: session.runtimeSessionId ?? session.id,
      },
      201,
    )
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

    const [dbSession, liveSession, liveTodos, status, links] = await Promise.all([
      getSessionFromDB(sessionId),
      liveSessionPromise,
      liveTodosPromise,
      statusPromise,
      getSessionLinksFromDB(sessionId),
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

    return c.json({ session: sessionWithTitle, todos, status, links })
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
      if (repo && targetRuntime === "antigravity") {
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
