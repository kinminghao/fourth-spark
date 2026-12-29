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

  const tasks = await listScheduledTasks({ repoId, customAgentId, enabled, createdBy })
  return c.json({ tasks, defaultTimezone: getDefaultTimezone() })
})

scheduledTaskRoutes.get("/:id", async (c) => {
  const id = c.req.param("id")
  const task = await getScheduledTask(id)
  if (!task) return c.json({ error: "Scheduled task not found" }, 404)
  const runs = await listScheduledTaskRuns(id, 30)
  return c.json({ task, runs })
})

scheduledTaskRoutes.post("/", async (c) => {
  const [body, err] = await parseBody(c, CreateScheduledTaskBody)
  if (err) return err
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
  const ok = await deleteScheduledTask(id)
  if (!ok) return c.json({ error: "Scheduled task not found" }, 404)
  return c.json({ ok: true })
})

scheduledTaskRoutes.get("/:id/runs", async (c) => {
  const id = c.req.param("id")
  const task = await getScheduledTask(id)
  if (!task) return c.json({ error: "Scheduled task not found" }, 404)
  const limit = Number(c.req.query("limit")) || 30
  const runs = await listScheduledTaskRuns(id, limit)
  return c.json({ runs })
})

scheduledTaskRoutes.post("/:id/trigger", async (c) => {
  const id = c.req.param("id")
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
