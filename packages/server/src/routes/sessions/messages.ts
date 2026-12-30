import { and, eq, isNotNull } from "drizzle-orm"
import type { Hono } from "hono"
import { isSessionConfigRuntime } from "../../core/runtime-capabilities"
import type { PromptFile } from "../../core/runtime-types"
import { db } from "../../db/index"
import { getMessagesFromDB, getMessagesPaginated, getSessionFromDB } from "../../db/query"
import { sessions as sessionsTable } from "../../db/schema"
import { syncMessagesList } from "../../db/sync"
import { DEFAULT_VARIANT } from "../../lib/config"
import { recordInboxEvent } from "../../lib/inbox-service"
import { runtimeManager } from "../../lib/process-manager"
import { sessionMonitor } from "../../lib/session-monitor"
import { getSessionClient, getSessionRuntimeType, requireSessionClient } from "../../lib/session-runtime"
import { parseBody } from "../../lib/validation"
import { logger } from "../../middleware/logger"
import { mergePersistedSessionConfig, readAntigravityConfigCache } from "../../runtimes/antigravity/config-cache"
import { mergePersistedClaudeConfig, readClaudeConfigCache } from "../../runtimes/claude-code/config-cache"
import { mergePersistedCodexConfig, readCodexConfigCache } from "../../runtimes/codex/config-cache"
import {
  QuestionRejectBody,
  QuestionReplyBody,
  SessionConfigBody,
  SessionPromptBody,
  SessionRevertBody,
  validateFiles,
} from "./schemas"

export function registerMessageRoutes(app: Hono): void {
  app.post("/:id/actions/prompt", async (c) => {
    const repoId = c.req.param("repoId")
    const sessionId = c.req.param("id")
    const client = await requireSessionClient(repoId, sessionId)
    const [body, err] = await parseBody(c, SessionPromptBody)
    if (err) return err

    let files: PromptFile[] = []
    try {
      files = validateFiles(body.files)
    } catch (e) {
      return c.json({ error: e instanceof Error ? e.message : "Invalid files" }, 400)
    }

    if (body.content.length === 0 && files.length === 0) {
      return c.json({ error: "Body must include a non-empty 'content' string or at least one file" }, 400)
    }
    const runtimeType = await getSessionRuntimeType(sessionId)
    await client.prompt(
      sessionId,
      body.content,
      isSessionConfigRuntime(runtimeType)
        ? { files }
        : {
            agent: body.agent,
            model: body.model,
            variant: body.variant ?? DEFAULT_VARIANT,
            files,
          },
    )
    // Auto-clear completedAt when sending a new message to a completed session
    await db
      .update(sessionsTable)
      .set({ completedAt: null })
      .where(and(eq(sessionsTable.id, sessionId), isNotNull(sessionsTable.completedAt)))
    void recordInboxEvent({ sessionId, repoId, eventType: "running" })
    return c.json({ ok: true })
  })

  app.post("/:id/actions/revert", async (c) => {
    const repoId = c.req.param("repoId")
    const sessionId = c.req.param("id")
    const client = await requireSessionClient(repoId, sessionId)
    const [body, err] = await parseBody(c, SessionRevertBody)
    if (err) return err
    const session = await client.revert(sessionId, body.messageID, body.partID)
    return c.json(session)
  })

  app.get("/:id/config", async (c) => {
    const repoId = c.req.param("repoId")
    const sessionId = c.req.param("id")
    // Read-only config lookup must not spawn an unloaded per-session process.
    const client = await getSessionClient(repoId, sessionId, { load: false })
    if (client) {
      if (!client.getSessionConfig) {
        return c.json({ error: "Session config is not supported by this runtime" }, 501)
      }
      return c.json(await client.getSessionConfig(sessionId))
    }
    const dbSession = await getSessionFromDB(sessionId)
    if (!dbSession) return c.json({ error: "Session not found" }, 404)
    if (!isSessionConfigRuntime(dbSession.runtimeType)) {
      return c.json({ error: "Session config is not supported by this runtime" }, 501)
    }
    const rt = dbSession.runtimeType ?? "antigravity"
    const repoClient = repoId ? runtimeManager.getClient(repoId, rt) : null
    const persisted = {
      modelId: dbSession.model?.modelID,
      thoughtLevel: dbSession.model?.variant,
      mode: dbSession.mode ?? dbSession.model?.mode,
    }
    if (rt === "codex") {
      const defaults =
        (await repoClient?.discoverDefaultConfig?.()) ??
        repoClient?.getDefaultConfig?.() ??
        (await readCodexConfigCache())
      return c.json({
        ...mergePersistedCodexConfig(persisted, defaults),
        loaded: false,
      })
    }
    if (rt === "claude-code") {
      const defaults =
        (await repoClient?.discoverDefaultConfig?.()) ??
        repoClient?.getDefaultConfig?.() ??
        (await readClaudeConfigCache())
      return c.json({
        ...mergePersistedClaudeConfig(persisted, defaults),
        loaded: false,
      })
    }
    const defaults =
      (await repoClient?.discoverDefaultConfig?.()) ??
      repoClient?.getDefaultConfig?.() ??
      (await readAntigravityConfigCache())
    const merged = mergePersistedSessionConfig(persisted, defaults)
    return c.json({
      ...merged,
      loaded: false,
    })
  })

  app.post("/:id/actions/config", async (c) => {
    const repoId = c.req.param("repoId")
    const sessionId = c.req.param("id")
    const client = await requireSessionClient(repoId, sessionId)
    if (!client.setConfigOption) {
      return c.json({ error: "Session config is not supported by this runtime" }, 501)
    }
    const [body, err] = await parseBody(c, SessionConfigBody)
    if (err) return err
    const result = await client.setConfigOption(sessionId, body.configId, body.value)
    return c.json({ ok: true, result })
  })

  app.post("/:id/actions/abort", async (c) => {
    const sessionId = c.req.param("id")
    sessionMonitor.markAborted(sessionId)
    // Never start an unloaded process just to abort an execution that isn't running.
    const client = await getSessionClient(c.req.param("repoId"), sessionId, { load: false })
    if (!client) {
      return c.json({ ok: true })
    }
    await client.abort(sessionId)
    return c.json({ ok: true })
  })

  app.post("/:id/questions/reply", async (c) => {
    const sessionId = c.req.param("id")
    const [body, err] = await parseBody(c, QuestionReplyBody)
    if (err) return err
    // Never spawn an unloaded process to answer a permission that cannot exist.
    const client = await getSessionClient(c.req.param("repoId"), sessionId, { load: false })
    if (!client) {
      return c.json({ error: "No pending question for this session" }, 404)
    }
    const pending = await client.listQuestions()
    const sessionPending = pending.filter((q) => q.sessionID === sessionId)
    const match = body.requestId
      ? (sessionPending.find(
          (q) => q.id === body.requestId || q.requestId === body.requestId || q.tool?.callID === body.requestId,
        ) ??
        (sessionPending.length === 1 &&
        !sessionPending[0].requestId &&
        !sessionPending[0].tool?.callID &&
        sessionPending[0].kind !== "permission"
          ? sessionPending[0]
          : undefined))
      : sessionPending.length === 1
        ? sessionPending[0]
        : undefined
    if (!match) {
      if (!body.requestId && sessionPending.length > 1) {
        return c.json({ error: "Multiple pending requests exist; requestId is required" }, 409)
      }
      return c.json({ error: "No pending question for this session" }, 404)
    }
    await client.replyQuestion(match.id, body.answers)
    return c.json({ ok: true })
  })

  app.post("/:id/questions/reject", async (c) => {
    const sessionId = c.req.param("id")
    let requestId: string | undefined
    const rawBody = await c.req.text().catch(() => "")
    if (rawBody.trim()) {
      try {
        const parsed = QuestionRejectBody.safeParse(JSON.parse(rawBody))
        if (!parsed.success) return c.json({ error: "Invalid request body" }, 400)
        requestId = parsed.data.requestId
      } catch {
        return c.json({ error: "Invalid JSON body" }, 400)
      }
    }
    const client = await getSessionClient(c.req.param("repoId"), sessionId, { load: false })
    if (!client) {
      return c.json({ error: "No pending question for this session" }, 404)
    }
    const pending = await client.listQuestions()
    const sessionPending = pending.filter((q) => q.sessionID === sessionId)
    const match = requestId
      ? (sessionPending.find((q) => q.id === requestId || q.requestId === requestId || q.tool?.callID === requestId) ??
        (sessionPending.length === 1 &&
        !sessionPending[0].requestId &&
        !sessionPending[0].tool?.callID &&
        sessionPending[0].kind !== "permission"
          ? sessionPending[0]
          : undefined))
      : sessionPending.length === 1
        ? sessionPending[0]
        : undefined
    if (!match) {
      if (!requestId && sessionPending.length > 1) {
        return c.json({ error: "Multiple pending requests exist; requestId is required" }, 409)
      }
      return c.json({ error: "No pending question for this session" }, 404)
    }
    await client.rejectQuestion(match.id)
    return c.json({ ok: true })
  })

  app.get("/:id/messages", async (c) => {
    const repoId = c.req.param("repoId")
    const id = c.req.param("id")
    const limit = Math.min(Math.max(Number(c.req.query("limit")) || 0, 0), 100)
    const before = c.req.query("before") || undefined

    // Read-only history lookup must not spawn an unloaded per-session process.
    const client = await getSessionClient(repoId, id, { load: false })
    if (client) {
      try {
        const allMsgs = await client.getMessages(id)
        if (allMsgs.length > 0 && !client.selfPersistsEvents) {
          syncMessagesList(id, allMsgs).catch(() => {})
        }

        if (limit > 0) {
          let slice = allMsgs
          if (before) {
            const idx = allMsgs.findIndex((m) => (m.info?.id ?? m.id) === before)
            if (idx > 0) slice = allMsgs.slice(0, idx)
          }
          const hasMore = slice.length > limit
          const page = slice.slice(-limit)
          return c.json({ messages: page, total: allMsgs.length, hasMore })
        }
        return c.json(allMsgs)
      } catch (err) {
        logger.warn({ err, repoId }, "opencode unavailable for getMessages, falling back to DB")
      }
    }

    if (limit > 0) {
      return c.json(await getMessagesPaginated(id, limit, before))
    }
    return c.json(await getMessagesFromDB(id))
  })
}
