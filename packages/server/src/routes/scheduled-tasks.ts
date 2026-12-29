import { Hono } from "hono"
import type { ContentfulStatusCode } from "hono/utils/http-status"
import { z } from "zod"
import {
  describeCronExpr,
  getDefaultTimezone,
  isValidTimezone,
  previewNextCronRuns,
  validateCronExpr,
} from "../lib/cron"
import { getLocalPeerIdentity } from "../lib/peers/identity"
import { extractPeerScopeParam, isPeerForwardedRequest, peerManager } from "../lib/peers/peer-manager"
import { parseQualifiedId, qualifyId } from "../lib/peers/types"
import {
  createScheduledTask,
  deleteScheduledTask,
  getScheduledTask,
  listScheduledTaskRuns,
  listScheduledTasks,
  ScheduledTaskError,
  type TaskCreator,
  triggerScheduledTaskNow,
  updateScheduledTask,
} from "../lib/scheduled-task-service"
import { parseBody } from "../lib/validation"

const CreateScheduledTaskBody = z.object({
  name: z.string().min(1, "name is required").max(200),
  description: z.string().max(1000).optional(),
  repoId: z.string().min(1, "repoId is required"),
  customAgentId: z.string().nullable().optional(),
  agent: z.string().nullable().optional(),
  runtimeType: z.string().nullable().optional(),
  prompt: z.string().min(1, "prompt is required"),
  scheduleType: z.enum(["cron", "once"]).default("cron"),
  cronExpr: z.string().nullable().optional(),
  runAt: z.number().int().positive().nullable().optional(),
  timezone: z.string().optional(),
  enabled: z.boolean().optional(),
  overlapPolicy: z.enum(["skip", "allow"]).optional(),
  inboxNotifyPolicy: z.enum(["always", "errors_only", "never"]).optional(),
  maxConsecutiveFailures: z.number().int().min(1).max(20).optional(),
  createdBy: z.enum(["user", "ai"]).optional(),
  createdBySessionId: z.string().nullable().optional(),
})

const UpdateScheduledTaskBody = z.object({
  name: z.string().min(1).max(200).optional(),
  description: z.string().max(1000).optional(),
  repoId: z.string().min(1).optional(),
  customAgentId: z.string().nullable().optional(),
  agent: z.string().nullable().optional(),
  runtimeType: z.string().nullable().optional(),
  prompt: z.string().min(1).optional(),
  scheduleType: z.enum(["cron", "once"]).optional(),
  cronExpr: z.string().nullable().optional(),
  runAt: z.number().int().positive().nullable().optional(),
  timezone: z.string().optional(),
  enabled: z.boolean().optional(),
  overlapPolicy: z.enum(["skip", "allow"]).optional(),
  inboxNotifyPolicy: z.enum(["always", "errors_only", "never"]).optional(),
  maxConsecutiveFailures: z.number().int().min(1).max(20).optional(),
})

const PreviewCronBody = z.object({
  cronExpr: z.string().min(1),
  timezone: z.string().optional(),
  count: z.number().int().min(1).max(10).optional(),
})

export const scheduledTaskRoutes = new Hono()

scheduledTaskRoutes.post("/preview-cron", async (c) => {
  const [body, err] = await parseBody(c, PreviewCronBody)
  if (err) return err
  const tz = body.timezone?.trim() || getDefaultTimezone()
  if (!isValidTimezone(tz)) {
    return c.json({ valid: false, error: `无效时区: ${tz}`, nextRuns: [] }, 400)
  }
  const check = validateCronExpr(body.cronExpr)
  if (!check.valid) {
    return c.json({ valid: false, error: check.error, nextRuns: [] }, 400)
  }
  const nextRuns = previewNextCronRuns(check.normalized, body.count ?? 3, Date.now(), tz)
  return c.json({
    valid: true,
    normalized: check.normalized,
    description: describeCronExpr(check.normalized),
    timezone: tz,
    nextRuns,
  })
})

scheduledTaskRoutes.get("/", async (c) => {
  const repoId = c.req.query("repoId") || undefined
  const customAgentId = c.req.query("customAgentId") || undefined
  const enabledParam = c.req.query("enabled")
  const enabled =
    enabledParam === "true" || enabledParam === "1"
      ? true
      : enabledParam === "false" || enabledParam === "0"
        ? false
        : undefined
  const createdByParam = c.req.query("createdBy")
  const createdBy: TaskCreator | undefined =
    createdByParam === "ai" || createdByParam === "user" ? createdByParam : undefined

  const remoteRepo = parseQualifiedId(repoId)
  if (remoteRepo) {
    const peer = await peerManager.getPeerRow(remoteRepo.peerId)
    if (!peer || peer.enabled !== 1) return c.json({ tasks: [], defaultTimezone: getDefaultTimezone() })
    const qs = new URLSearchParams({ repoId: remoteRepo.innerId })
    if (customAgentId) qs.set("customAgentId", customAgentId)
    if (enabledParam) qs.set("enabled", enabledParam)
    if (createdBy) qs.set("createdBy", createdBy)
    const res = await peerManager.fetchPeerJson<{ tasks: Array<Record<string, unknown>>; defaultTimezone: string }>(
      peer,
      `/api/scheduled-tasks?${qs.toString()}`,
    )
    const tasks = res.ok
      ? (res.data.tasks ?? []).map((t) => ({
          ...t,
          id: qualifyId(peer.id, String(t.id ?? "")),
          repoId: qualifyId(peer.id, String(t.repoId ?? "")),
          peerId: peer.id,
          peerName: peer.name,
          isLocal: false,
        }))
      : []
    return c.json({ tasks, defaultTimezone: getDefaultTimezone() })
  }

  const self = await getLocalPeerIdentity()
  const forwarded = isPeerForwardedRequest(c.req.raw)
  const peerScope = forwarded ? "local" : extractPeerScopeParam(c.req.raw)
  const includeLocal = !peerScope || peerScope === "all" || peerScope === "local" || peerScope === self.peerId

  const localTasks = includeLocal ? await listScheduledTasks({ repoId, customAgentId, enabled, createdBy }) : []
  const tasks: Array<Record<string, unknown>> = localTasks.map((t) => ({
    ...t,
    peerId: self.peerId,
    peerName: self.peerName,
    isLocal: true,
  }))

  if (!forwarded && !repoId && peerScope !== "local" && peerScope !== self.peerId) {
    const qs = new URLSearchParams()
    if (customAgentId) qs.set("customAgentId", customAgentId)
    if (enabledParam) qs.set("enabled", enabledParam)
    if (createdBy) qs.set("createdBy", createdBy)
    const remoteBatches = await peerManager.fanOutToPeers(peerScope, async (peer) => {
      const res = await peerManager.fetchPeerJson<{ tasks: Array<Record<string, unknown>> }>(
        peer,
        `/api/scheduled-tasks?${qs.toString()}`,
      )
      return res.ok ? res.data.tasks : null
    })
    for (const { peer, result } of remoteBatches) {
      for (const t of result ?? []) {
        tasks.push({
          ...t,
          id: qualifyId(peer.id, String(t.id ?? "")),
          repoId: qualifyId(peer.id, String(t.repoId ?? "")),
          peerId: peer.id,
          peerName: peer.name,
          isLocal: false,
        })
      }
    }
    tasks.sort((a, b) => Number(b.updatedAt ?? 0) - Number(a.updatedAt ?? 0))
  }

  return c.json({ tasks, defaultTimezone: getDefaultTimezone() })
})

scheduledTaskRoutes.get("/:id", async (c) => {
  const id = c.req.param("id")
  const remote = parseQualifiedId(id)
  if (remote) {
    return peerManager.proxyRequestToPeer(
      remote.peerId,
      `/api/scheduled-tasks/${encodeURIComponent(remote.innerId)}`,
      c.req.raw,
      (json, peer) => {
        if (json && typeof json === "object") {
          const obj = json as { task?: Record<string, unknown>; runs?: unknown[] }
          if (obj.task) {
            return {
              ...obj,
              task: {
                ...obj.task,
                id: qualifyId(peer.id, String(obj.task.id ?? "")),
                repoId: qualifyId(peer.id, String(obj.task.repoId ?? "")),
                peerId: peer.id,
                peerName: peer.name,
                isLocal: false,
              },
            }
          }
        }
        return json
      },
    )
  }

  const task = await getScheduledTask(id)
  if (!task) return c.json({ error: "Scheduled task not found" }, 404)
  const runs = await listScheduledTaskRuns(id, 30)
  return c.json({ task, runs })
})

scheduledTaskRoutes.post("/", async (c) => {
  const [body, err] = await parseBody(c, CreateScheduledTaskBody)
  if (err) return err

  const remoteRepo = parseQualifiedId(body.repoId)
  if (remoteRepo) {
    const peer = await peerManager.getPeerRow(remoteRepo.peerId)
    if (!peer || peer.enabled !== 1) return c.json({ error: "目标设备当前离线" }, 502)
    const res = await peerManager.fetchPeerJson<Record<string, unknown>>(peer, "/api/scheduled-tasks", {
      method: "POST",
      body: JSON.stringify({ ...body, repoId: remoteRepo.innerId }),
      timeoutMs: 10_000,
    })
    if (!res.ok) return c.json({ error: res.error }, (res.status as ContentfulStatusCode) ?? 502)
    return c.json(
      {
        ...res.data,
        id: qualifyId(peer.id, String(res.data.id ?? "")),
        repoId: body.repoId,
        peerId: peer.id,
        peerName: peer.name,
        isLocal: false,
      },
      201,
    )
  }

  try {
    const task = await createScheduledTask(body)
    return c.json(task, 201)
  } catch (e) {
    if (e instanceof ScheduledTaskError) {
      return c.json({ error: e.message }, e.status as ContentfulStatusCode)
    }
    throw e
  }
})

scheduledTaskRoutes.patch("/:id", async (c) => {
  const id = c.req.param("id")
  const [body, err] = await parseBody(c, UpdateScheduledTaskBody)
  if (err) return err

  const remote = parseQualifiedId(id)
  if (remote) {
    const peer = await peerManager.getPeerRow(remote.peerId)
    if (!peer || peer.enabled !== 1) return c.json({ error: "目标设备当前离线" }, 502)
    const forwardedBody = { ...body }
    if (forwardedBody.repoId) {
      const parsedRepo = parseQualifiedId(forwardedBody.repoId)
      if (parsedRepo && parsedRepo.peerId === remote.peerId) {
        forwardedBody.repoId = parsedRepo.innerId
      }
    }
    const res = await peerManager.fetchPeerJson<Record<string, unknown>>(
      peer,
      `/api/scheduled-tasks/${encodeURIComponent(remote.innerId)}`,
      { method: "PATCH", body: JSON.stringify(forwardedBody), timeoutMs: 10_000 },
    )
    if (!res.ok) return c.json({ error: res.error }, (res.status as ContentfulStatusCode) ?? 502)
    return c.json({
      ...res.data,
      id: qualifyId(peer.id, String(res.data.id ?? "")),
      repoId: qualifyId(peer.id, String(res.data.repoId ?? "")),
      peerId: peer.id,
      peerName: peer.name,
      isLocal: false,
    })
  }

  try {
    const updated = await updateScheduledTask(id, body)
    if (!updated) return c.json({ error: "Scheduled task not found" }, 404)
    return c.json(updated)
  } catch (e) {
    if (e instanceof ScheduledTaskError) {
      return c.json({ error: e.message }, e.status as ContentfulStatusCode)
    }
    throw e
  }
})

scheduledTaskRoutes.delete("/:id", async (c) => {
  const id = c.req.param("id")
  const remote = parseQualifiedId(id)
  if (remote) {
    return peerManager.proxyRequestToPeer(
      remote.peerId,
      `/api/scheduled-tasks/${encodeURIComponent(remote.innerId)}`,
      c.req.raw,
    )
  }
  const ok = await deleteScheduledTask(id)
  if (!ok) return c.json({ error: "Scheduled task not found" }, 404)
  return c.json({ ok: true })
})

scheduledTaskRoutes.get("/:id/runs", async (c) => {
  const id = c.req.param("id")
  const remote = parseQualifiedId(id)
  if (remote) {
    const qs = new URL(c.req.url).search
    return peerManager.proxyRequestToPeer(
      remote.peerId,
      `/api/scheduled-tasks/${encodeURIComponent(remote.innerId)}/runs${qs}`,
      c.req.raw,
    )
  }
  const task = await getScheduledTask(id)
  if (!task) return c.json({ error: "Scheduled task not found" }, 404)
  const limit = Number(c.req.query("limit")) || 30
  const runs = await listScheduledTaskRuns(id, limit)
  return c.json({ runs })
})

scheduledTaskRoutes.post("/:id/trigger", async (c) => {
  const id = c.req.param("id")
  const remote = parseQualifiedId(id)
  if (remote) {
    return peerManager.proxyRequestToPeer(
      remote.peerId,
      `/api/scheduled-tasks/${encodeURIComponent(remote.innerId)}/trigger`,
      c.req.raw,
    )
  }
  try {
    const result = await triggerScheduledTaskNow(id)
    if (!result) return c.json({ error: "Scheduled task not found" }, 404)
    return c.json(result, 201)
  } catch (e) {
    if (e instanceof ScheduledTaskError) {
      return c.json({ error: e.message }, e.status as ContentfulStatusCode)
    }
    throw e
  }
})
