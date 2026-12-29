import { and, desc, eq, isNotNull, lte } from "drizzle-orm"
import { db } from "../db/index"
import { customAgents, inboxStates, repos, scheduledTaskRuns, scheduledTasks, sessions } from "../db/schema"
import { logger } from "../middleware/logger"
import { computeNextCronRun, describeCronExpr, getDefaultTimezone, normalizeCronExpr } from "./cron"
import { getRecentSessionError } from "./inbox-service"
import { runtimeManager } from "./process-manager"
import {
  computeFailureTransition,
  computeInitialNextRun,
  DEFAULT_INBOX_NOTIFY_POLICY,
  type InboxNotifyPolicy,
  normalizeInboxNotifyPolicy,
  type OverlapPolicy,
  ScheduledTaskError,
  type ScheduleType,
  type TaskCreator,
  type TaskRunStatus,
} from "./scheduled-task-logic"
import { launchSession, SessionLaunchError } from "./session-launcher"

export {
  computeFailureTransition,
  computeInitialNextRun,
  DEFAULT_INBOX_NOTIFY_POLICY,
  type InboxNotifyPolicy,
  normalizeInboxNotifyPolicy,
  type OverlapPolicy,
  ScheduledTaskError,
  type ScheduleType,
  type TaskCreator,
  type TaskRunStatus,
}

export interface ScheduledTaskDto {
  id: string
  name: string
  description: string
  repoId: string
  repoName: string
  customAgentId: string | null
  customAgentName: string | null
  agent: string | null
  runtimeType: string | null
  effectiveRuntimeType: string
  prompt: string
  scheduleType: ScheduleType
  cronExpr: string | null
  scheduleLabel: string
  runAt: number | null
  timezone: string
  enabled: boolean
  overlapPolicy: OverlapPolicy
  inboxNotifyPolicy: InboxNotifyPolicy
  maxConsecutiveFailures: number
  consecutiveFailures: number
  createdBy: TaskCreator
  createdBySessionId: string | null
  lastRunAt: number | null
  lastStatus: TaskRunStatus | null
  lastError: string | null
  lastSessionId: string | null
  nextRunAt: number | null
  runCount: number
  createdAt: number
  updatedAt: number
}

export interface ScheduledTaskRunDto {
  id: string
  taskId: string
  sessionId: string | null
  sessionTitle: string | null
  triggerType: "schedule" | "manual"
  status: TaskRunStatus
  error: string | null
  startedAt: number
  finishedAt: number | null
}

export interface CreateScheduledTaskInput {
  name: string
  description?: string
  repoId: string
  customAgentId?: string | null
  agent?: string | null
  runtimeType?: string | null
  prompt: string
  scheduleType: ScheduleType
  cronExpr?: string | null
  runAt?: number | null
  timezone?: string
  enabled?: boolean
  overlapPolicy?: OverlapPolicy
  inboxNotifyPolicy?: InboxNotifyPolicy
  maxConsecutiveFailures?: number
  createdBy?: TaskCreator
  createdBySessionId?: string | null
}

export interface UpdateScheduledTaskInput {
  name?: string
  description?: string
  repoId?: string
  customAgentId?: string | null
  agent?: string | null
  runtimeType?: string | null
  prompt?: string
  scheduleType?: ScheduleType
  cronExpr?: string | null
  runAt?: number | null
  timezone?: string
  enabled?: boolean
  overlapPolicy?: OverlapPolicy
  inboxNotifyPolicy?: InboxNotifyPolicy
  maxConsecutiveFailures?: number
}

function buildScheduleLabel(scheduleType: string, cronExpr: string | null, runAt: number | null): string {
  if (scheduleType === "cron" && cronExpr) {
    return describeCronExpr(cronExpr)
  }
  if (scheduleType === "once" && runAt) {
    return "单次定时"
  }
  return scheduleType
}

async function isSessionLiveRunning(repoId: string, sessionId: string | null): Promise<boolean> {
  if (!sessionId) return false
  const clients = runtimeManager.listClients(repoId)
  for (const client of clients) {
    try {
      const statuses = await client.getSessionStatus()
      const st = statuses[sessionId]
      if (st && (st.type === "busy" || st.type === "retry")) {
        return true
      }
    } catch {
      // ignore individual runtime error
    }
  }
  return false
}

async function checkSessionLiveStatus(repoId: string, sessionId: string): Promise<"running" | "error" | "idle"> {
  const clients = runtimeManager.listClients(repoId)
  for (const client of clients) {
    try {
      const statuses = await client.getSessionStatus()
      const st = statuses[sessionId]
      if (!st) continue
      if (st.type === "busy" || st.type === "retry") return "running"
      if (st.type === "error") return "error"
    } catch {
      // ignore
    }
  }
  return "idle"
}

function mapTaskRow(row: {
  task: typeof scheduledTasks.$inferSelect
  repoName: string
  repoRuntimeType: string | null
  customAgentName: string | null
  customAgentRuntimeType: string | null
}): ScheduledTaskDto {
  const t = row.task
  const effectiveRuntimeType = t.runtimeType ?? row.customAgentRuntimeType ?? row.repoRuntimeType ?? "opencode"
  return {
    id: t.id,
    name: t.name,
    description: t.description,
    repoId: t.repoId,
    repoName: row.repoName,
    customAgentId: t.customAgentId,
    customAgentName: row.customAgentName,
    agent: t.agent,
    runtimeType: t.runtimeType,
    effectiveRuntimeType,
    prompt: t.prompt,
    scheduleType: (t.scheduleType === "once" ? "once" : "cron") as ScheduleType,
    cronExpr: t.cronExpr,
    scheduleLabel: buildScheduleLabel(t.scheduleType, t.cronExpr, t.runAt),
    runAt: t.runAt,
    timezone: t.timezone,
    enabled: t.enabled === 1,
    overlapPolicy: (t.overlapPolicy === "allow" ? "allow" : "skip") as OverlapPolicy,
    inboxNotifyPolicy: normalizeInboxNotifyPolicy(t.inboxNotifyPolicy),
    maxConsecutiveFailures: t.maxConsecutiveFailures,
    consecutiveFailures: t.consecutiveFailures,
    createdBy: (t.createdBy === "ai" ? "ai" : "user") as TaskCreator,
    createdBySessionId: t.createdBySessionId,
    lastRunAt: t.lastRunAt,
    lastStatus: (t.lastStatus as TaskRunStatus | null) ?? null,
    lastError: t.lastError,
    lastSessionId: t.lastSessionId,
    nextRunAt: t.nextRunAt,
    runCount: t.runCount,
    createdAt: t.createdAt,
    updatedAt: t.updatedAt,
  }
}

export async function listScheduledTasks(filters?: {
  repoId?: string
  customAgentId?: string
  enabled?: boolean
  createdBy?: TaskCreator
}): Promise<ScheduledTaskDto[]> {
  const conds = []
  if (filters?.repoId) conds.push(eq(scheduledTasks.repoId, filters.repoId))
  if (filters?.customAgentId) conds.push(eq(scheduledTasks.customAgentId, filters.customAgentId))
  if (filters?.enabled !== undefined) conds.push(eq(scheduledTasks.enabled, filters.enabled ? 1 : 0))
  if (filters?.createdBy) conds.push(eq(scheduledTasks.createdBy, filters.createdBy))

  const rows = await db
    .select({
      task: scheduledTasks,
      repoName: repos.name,
      repoRuntimeType: repos.runtimeType,
      customAgentName: customAgents.name,
      customAgentRuntimeType: customAgents.runtimeType,
    })
    .from(scheduledTasks)
    .innerJoin(repos, eq(scheduledTasks.repoId, repos.id))
    .leftJoin(customAgents, eq(scheduledTasks.customAgentId, customAgents.id))
    .where(conds.length > 0 ? and(...conds) : undefined)
    .orderBy(desc(scheduledTasks.enabled), desc(scheduledTasks.updatedAt))

  return rows.map(mapTaskRow)
}

export async function getScheduledTask(id: string): Promise<ScheduledTaskDto | null> {
  const rows = await db
    .select({
      task: scheduledTasks,
      repoName: repos.name,
      repoRuntimeType: repos.runtimeType,
      customAgentName: customAgents.name,
      customAgentRuntimeType: customAgents.runtimeType,
    })
    .from(scheduledTasks)
    .innerJoin(repos, eq(scheduledTasks.repoId, repos.id))
    .leftJoin(customAgents, eq(scheduledTasks.customAgentId, customAgents.id))
    .where(eq(scheduledTasks.id, id))
    .limit(1)

  return rows[0] ? mapTaskRow(rows[0]) : null
}

export async function listScheduledTaskRuns(taskId: string, limit = 30): Promise<ScheduledTaskRunDto[]> {
  const safeLimit = Math.min(Math.max(1, limit), 100)
  const rows = await db
    .select({
      run: scheduledTaskRuns,
      sessionTitle: sessions.title,
    })
    .from(scheduledTaskRuns)
    .leftJoin(sessions, eq(scheduledTaskRuns.sessionId, sessions.id))
    .where(eq(scheduledTaskRuns.taskId, taskId))
    .orderBy(desc(scheduledTaskRuns.startedAt))
    .limit(safeLimit)

  return rows.map((r) => ({
    id: r.run.id,
    taskId: r.run.taskId,
    sessionId: r.run.sessionId,
    sessionTitle: r.sessionTitle ?? null,
    triggerType: (r.run.triggerType === "manual" ? "manual" : "schedule") as "schedule" | "manual",
    status: r.run.status as TaskRunStatus,
    error: r.run.error,
    startedAt: r.run.startedAt,
    finishedAt: r.run.finishedAt,
  }))
}

export async function createScheduledTask(input: CreateScheduledTaskInput): Promise<ScheduledTaskDto> {
  const name = input.name.trim()
  const prompt = input.prompt.trim()
  if (!name) throw new ScheduledTaskError("任务名称不能为空", 400)
  if (!prompt) throw new ScheduledTaskError("执行指令 prompt 不能为空", 400)

  const [repo] = await db.select().from(repos).where(eq(repos.id, input.repoId))
  if (!repo) throw new ScheduledTaskError(`未找到仓库: ${input.repoId}`, 404)

  let customAgentId: string | null = input.customAgentId ?? null
  if (customAgentId) {
    const [agentRow] = await db
      .select({ id: customAgents.id })
      .from(customAgents)
      .where(eq(customAgents.id, customAgentId))
    if (!agentRow) throw new ScheduledTaskError(`未找到智能体: ${customAgentId}`, 404)
    customAgentId = agentRow.id
  }

  let createdBySessionId: string | null = input.createdBySessionId ?? null
  if (createdBySessionId) {
    const [sessRow] = await db.select({ id: sessions.id }).from(sessions).where(eq(sessions.id, createdBySessionId))
    if (!sessRow) createdBySessionId = null
  }

  const timezone = input.timezone?.trim() || getDefaultTimezone()
  const enabled = input.enabled ?? true
  const now = Date.now()
  const { normalizedCron, runAt, nextRunAt } = computeInitialNextRun({
    scheduleType: input.scheduleType,
    cronExpr: input.cronExpr,
    runAt: input.runAt,
    timezone,
    enabled,
    now,
  })

  if (input.scheduleType === "once" && enabled && runAt !== null && runAt < now - 60_000) {
    throw new ScheduledTaskError("单次定时任务的执行时间不能早于当前时间", 400)
  }

  const maxFailures = Math.min(Math.max(1, Math.floor(input.maxConsecutiveFailures ?? 3)), 20)
  const id = crypto.randomUUID()

  await db.insert(scheduledTasks).values({
    id,
    name,
    description: input.description?.trim() ?? "",
    repoId: repo.id,
    customAgentId,
    agent: input.agent?.trim() || null,
    runtimeType: input.runtimeType?.trim() || null,
    prompt,
    scheduleType: input.scheduleType,
    cronExpr: normalizedCron,
    runAt,
    timezone,
    enabled: enabled ? 1 : 0,
    overlapPolicy: input.overlapPolicy === "allow" ? "allow" : "skip",
    inboxNotifyPolicy: normalizeInboxNotifyPolicy(input.inboxNotifyPolicy ?? DEFAULT_INBOX_NOTIFY_POLICY),
    maxConsecutiveFailures: maxFailures,
    consecutiveFailures: 0,
    createdBy: input.createdBy === "ai" ? "ai" : "user",
    createdBySessionId,
    lastRunAt: null,
    lastStatus: null,
    lastError: null,
    lastSessionId: null,
    nextRunAt,
    runCount: 0,
    createdAt: now,
    updatedAt: now,
  })

  const created = await getScheduledTask(id)
  if (!created) throw new ScheduledTaskError("创建定时任务失败", 500)
  logger.info({ taskId: id, name, repoId: repo.id, createdBy: created.createdBy, nextRunAt }, "scheduled task created")
  return created
}

export async function updateScheduledTask(
  id: string,
  patch: UpdateScheduledTaskInput,
): Promise<ScheduledTaskDto | null> {
  const [existing] = await db.select().from(scheduledTasks).where(eq(scheduledTasks.id, id))
  if (!existing) return null

  const nextRepoId = patch.repoId ?? existing.repoId
  if (patch.repoId && patch.repoId !== existing.repoId) {
    const [repo] = await db.select({ id: repos.id }).from(repos).where(eq(repos.id, patch.repoId))
    if (!repo) throw new ScheduledTaskError(`未找到仓库: ${patch.repoId}`, 404)
  }

  const nextCustomAgentId = patch.customAgentId !== undefined ? patch.customAgentId : existing.customAgentId
  if (nextCustomAgentId) {
    const [agentRow] = await db
      .select({ id: customAgents.id })
      .from(customAgents)
      .where(eq(customAgents.id, nextCustomAgentId))
    if (!agentRow) throw new ScheduledTaskError(`未找到智能体: ${nextCustomAgentId}`, 404)
  }

  const nextName = patch.name !== undefined ? patch.name.trim() : existing.name
  const nextPrompt = patch.prompt !== undefined ? patch.prompt.trim() : existing.prompt
  if (!nextName) throw new ScheduledTaskError("任务名称不能为空", 400)
  if (!nextPrompt) throw new ScheduledTaskError("执行指令 prompt 不能为空", 400)

  const nextScheduleType = (patch.scheduleType ?? existing.scheduleType) as ScheduleType
  const nextCronExpr = patch.cronExpr !== undefined ? patch.cronExpr : existing.cronExpr
  const nextRunAtInput = patch.runAt !== undefined ? patch.runAt : existing.runAt
  const nextTimezone = patch.timezone?.trim() || existing.timezone
  const nextEnabled = patch.enabled !== undefined ? patch.enabled : existing.enabled === 1
  const reEnabled = existing.enabled === 0 && nextEnabled

  const now = Date.now()
  const { normalizedCron, runAt, nextRunAt } = computeInitialNextRun({
    scheduleType: nextScheduleType,
    cronExpr: nextCronExpr,
    runAt: nextRunAtInput,
    timezone: nextTimezone,
    enabled: nextEnabled,
    now,
  })

  const maxFailures =
    patch.maxConsecutiveFailures !== undefined
      ? Math.min(Math.max(1, Math.floor(patch.maxConsecutiveFailures)), 20)
      : existing.maxConsecutiveFailures

  await db
    .update(scheduledTasks)
    .set({
      name: nextName,
      description: patch.description !== undefined ? patch.description.trim() : existing.description,
      repoId: nextRepoId,
      customAgentId: nextCustomAgentId,
      agent: patch.agent !== undefined ? patch.agent?.trim() || null : existing.agent,
      runtimeType: patch.runtimeType !== undefined ? patch.runtimeType?.trim() || null : existing.runtimeType,
      prompt: nextPrompt,
      scheduleType: nextScheduleType,
      cronExpr: normalizedCron,
      runAt,
      timezone: nextTimezone,
      enabled: nextEnabled ? 1 : 0,
      overlapPolicy: patch.overlapPolicy ?? existing.overlapPolicy,
      inboxNotifyPolicy:
        patch.inboxNotifyPolicy !== undefined
          ? normalizeInboxNotifyPolicy(patch.inboxNotifyPolicy)
          : normalizeInboxNotifyPolicy(existing.inboxNotifyPolicy),
      maxConsecutiveFailures: maxFailures,
      // Re-enabling a paused task clears its failure counter so it gets a fresh start.
      consecutiveFailures: reEnabled ? 0 : existing.consecutiveFailures,
      lastError: reEnabled ? null : existing.lastError,
      nextRunAt,
      updatedAt: now,
    })
    .where(eq(scheduledTasks.id, id))

  return getScheduledTask(id)
}

export async function deleteScheduledTask(id: string): Promise<boolean> {
  const deleted = await db.delete(scheduledTasks).where(eq(scheduledTasks.id, id)).returning({ id: scheduledTasks.id })
  return deleted.length > 0
}

async function executeScheduledTask(
  taskRow: typeof scheduledTasks.$inferSelect,
  triggerType: "schedule" | "manual",
): Promise<{ run: ScheduledTaskRunDto; sessionId: string | null }> {
  const now = Date.now()
  const runId = crypto.randomUUID()

  // Advance schedule BEFORE launching so slow startups or crashes can never double-fire.
  if (triggerType === "schedule") {
    let nextRunAt: number | null = null
    let nextEnabled = taskRow.enabled
    if (taskRow.scheduleType === "cron" && taskRow.cronExpr) {
      try {
        nextRunAt = computeNextCronRun(normalizeCronExpr(taskRow.cronExpr), now, taskRow.timezone)
      } catch {
        nextRunAt = null
      }
    } else {
      // One-shot tasks disable themselves after firing once.
      nextEnabled = 0
      nextRunAt = null
    }
    await db
      .update(scheduledTasks)
      .set({ nextRunAt, enabled: nextEnabled, updatedAt: now })
      .where(eq(scheduledTasks.id, taskRow.id))
  }

  // Overlap protection: skip scheduled run if previous triggered session is still active.
  if (triggerType === "schedule" && taskRow.overlapPolicy === "skip" && taskRow.lastSessionId) {
    const stillRunning = await isSessionLiveRunning(taskRow.repoId, taskRow.lastSessionId)
    if (stillRunning) {
      const reason = "上次触发的会话仍在运行，跳过本次执行"
      await db.insert(scheduledTaskRuns).values({
        id: runId,
        taskId: taskRow.id,
        sessionId: taskRow.lastSessionId,
        triggerType,
        status: "skipped",
        error: reason,
        startedAt: now,
        finishedAt: now,
      })
      await db
        .update(scheduledTasks)
        .set({ lastRunAt: now, lastStatus: "skipped", lastError: reason, updatedAt: now })
        .where(eq(scheduledTasks.id, taskRow.id))
      logger.info({ taskId: taskRow.id, lastSessionId: taskRow.lastSessionId }, "scheduled task skipped due to overlap")
      return {
        run: {
          id: runId,
          taskId: taskRow.id,
          sessionId: taskRow.lastSessionId,
          sessionTitle: null,
          triggerType,
          status: "skipped",
          error: reason,
          startedAt: now,
          finishedAt: now,
        },
        sessionId: null,
      }
    }
  }

  const sessionTitle = `[定时] ${taskRow.name}`
  const inboxNotifyPolicy = normalizeInboxNotifyPolicy(taskRow.inboxNotifyPolicy)

  try {
    const launched = await launchSession({
      repoId: taskRow.repoId,
      customAgentId: taskRow.customAgentId ?? undefined,
      agent: taskRow.agent ?? undefined,
      runtimeType: taskRow.runtimeType ?? undefined,
      title: sessionTitle,
      message: taskRow.prompt,
      inboxNotifyPolicy,
    })

    const sessionId = launched.session.id
    await db.insert(scheduledTaskRuns).values({
      id: runId,
      taskId: taskRow.id,
      sessionId,
      triggerType,
      status: "running",
      error: null,
      startedAt: now,
      finishedAt: null,
    })

    await db
      .update(scheduledTasks)
      .set({
        lastRunAt: now,
        lastStatus: "running",
        lastError: null,
        lastSessionId: sessionId,
        runCount: taskRow.runCount + 1,
        updatedAt: now,
      })
      .where(eq(scheduledTasks.id, taskRow.id))

    logger.info({ taskId: taskRow.id, sessionId, triggerType }, "scheduled task triggered session")
    return {
      run: {
        id: runId,
        taskId: taskRow.id,
        sessionId,
        sessionTitle,
        triggerType,
        status: "running",
        error: null,
        startedAt: now,
        finishedAt: null,
      },
      sessionId,
    }
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err)
    const finishedAt = Date.now()
    await db.insert(scheduledTaskRuns).values({
      id: runId,
      taskId: taskRow.id,
      sessionId: null,
      triggerType,
      status: "failed",
      error: errMsg,
      startedAt: now,
      finishedAt,
    })

    const transition = computeFailureTransition({
      consecutiveFailures: taskRow.consecutiveFailures,
      maxConsecutiveFailures: taskRow.maxConsecutiveFailures,
      enabled: taskRow.enabled === 1 && !(triggerType === "schedule" && taskRow.scheduleType === "once"),
    })

    await db
      .update(scheduledTasks)
      .set({
        lastRunAt: now,
        lastStatus: "failed",
        lastError: transition.autoPaused
          ? `${errMsg}（连续失败 ${transition.consecutiveFailures} 次，已自动暂停）`
          : errMsg,
        consecutiveFailures: transition.consecutiveFailures,
        enabled: transition.enabled ? 1 : 0,
        nextRunAt: transition.enabled ? undefined : null,
        runCount: taskRow.runCount + 1,
        updatedAt: finishedAt,
      })
      .where(eq(scheduledTasks.id, taskRow.id))

    logger.error(
      {
        err,
        taskId: taskRow.id,
        consecutiveFailures: transition.consecutiveFailures,
        autoPaused: transition.autoPaused,
      },
      "scheduled task execution failed",
    )

    if (triggerType === "manual") {
      if (err instanceof SessionLaunchError) throw new ScheduledTaskError(err.message, err.status)
      throw new ScheduledTaskError(errMsg, 500)
    }

    return {
      run: {
        id: runId,
        taskId: taskRow.id,
        sessionId: null,
        sessionTitle: null,
        triggerType,
        status: "failed",
        error: errMsg,
        startedAt: now,
        finishedAt,
      },
      sessionId: null,
    }
  }
}

export async function triggerScheduledTaskNow(
  id: string,
): Promise<{ run: ScheduledTaskRunDto; sessionId: string | null } | null> {
  const [taskRow] = await db.select().from(scheduledTasks).where(eq(scheduledTasks.id, id))
  if (!taskRow) return null
  return executeScheduledTask(taskRow, "manual")
}

// ---------------------------------------------------------------------------
// Background Scheduler Loop
// ---------------------------------------------------------------------------

const TICK_INTERVAL_MS = 15_000
const MIN_SETTLE_AGE_MS = 10_000

let tickTimer: ReturnType<typeof setInterval> | null = null
let tickInProgress = false
const activeTaskIds = new Set<string>()

/**
 * Reconcile previously launched "running" task runs once their underlying
 * session has settled into idle or error.
 */
async function reconcileRunningTaskRuns(): Promise<void> {
  const runningRows = await db
    .select({
      run: scheduledTaskRuns,
      task: scheduledTasks,
    })
    .from(scheduledTaskRuns)
    .innerJoin(scheduledTasks, eq(scheduledTaskRuns.taskId, scheduledTasks.id))
    .where(eq(scheduledTaskRuns.status, "running"))

  const now = Date.now()
  for (const { run, task } of runningRows) {
    // Allow a brief grace window right after launch before treating an idle runtime as finished.
    if (now - run.startedAt < MIN_SETTLE_AGE_MS) continue

    if (!run.sessionId) {
      await db
        .update(scheduledTaskRuns)
        .set({ status: "failed", error: "会话不存在", finishedAt: now })
        .where(eq(scheduledTaskRuns.id, run.id))
      continue
    }

    const live = await checkSessionLiveStatus(task.repoId, run.sessionId)
    if (live === "running") continue

    let finalStatus: "succeeded" | "failed" = live === "error" ? "failed" : "succeeded"
    let errorMsg: string | null = live === "error" ? "会话执行出错" : null

    if (finalStatus === "succeeded") {
      // Cross-check inbox_states and recent runtime error cache (covers tasks with inboxNotifyPolicy = "never").
      const [inboxRow] = await db
        .select({ eventType: inboxStates.eventType, previewText: inboxStates.previewText })
        .from(inboxStates)
        .where(eq(inboxStates.sessionId, run.sessionId))
        .limit(1)
      if (inboxRow?.eventType === "error") {
        finalStatus = "failed"
        errorMsg = inboxRow.previewText || "会话执行出错"
      } else {
        const recentErr = getRecentSessionError(run.sessionId)
        if (recentErr !== null) {
          finalStatus = "failed"
          errorMsg = recentErr || "会话执行出错"
        }
      }
    }

    await db
      .update(scheduledTaskRuns)
      .set({ status: finalStatus, error: errorMsg, finishedAt: now })
      .where(eq(scheduledTaskRuns.id, run.id))

    if (finalStatus === "succeeded") {
      await db
        .update(scheduledTasks)
        .set({
          ...(task.lastSessionId === run.sessionId ? { lastStatus: "succeeded", lastError: null } : {}),
          consecutiveFailures: 0,
          updatedAt: now,
        })
        .where(eq(scheduledTasks.id, task.id))
    } else {
      const transition = computeFailureTransition({
        consecutiveFailures: task.consecutiveFailures,
        maxConsecutiveFailures: task.maxConsecutiveFailures,
        enabled: task.enabled === 1,
      })
      const annotatedError = transition.autoPaused
        ? `${errorMsg ?? "执行失败"}（连续失败 ${transition.consecutiveFailures} 次，已自动暂停）`
        : errorMsg
      await db
        .update(scheduledTasks)
        .set({
          ...(task.lastSessionId === run.sessionId ? { lastStatus: "failed", lastError: annotatedError } : {}),
          consecutiveFailures: transition.consecutiveFailures,
          enabled: transition.enabled ? 1 : 0,
          ...(transition.enabled ? {} : { nextRunAt: null }),
          updatedAt: now,
        })
        .where(eq(scheduledTasks.id, task.id))
    }
  }
}

export async function runScheduledTasksTick(): Promise<void> {
  if (tickInProgress) return
  tickInProgress = true
  try {
    await reconcileRunningTaskRuns().catch((err) => logger.warn({ err }, "failed to reconcile running scheduled tasks"))

    const now = Date.now()
    const dueTasks = await db
      .select()
      .from(scheduledTasks)
      .where(
        and(eq(scheduledTasks.enabled, 1), isNotNull(scheduledTasks.nextRunAt), lte(scheduledTasks.nextRunAt, now)),
      )

    for (const task of dueTasks) {
      if (activeTaskIds.has(task.id)) continue
      activeTaskIds.add(task.id)
      // Launch sequentially/safely without blocking other due tasks indefinitely.
      void executeScheduledTask(task, "schedule")
        .catch((err) => logger.error({ err, taskId: task.id }, "unexpected scheduled task tick error"))
        .finally(() => activeTaskIds.delete(task.id))
    }
  } finally {
    tickInProgress = false
  }
}

export function startScheduledTaskEngine(): void {
  if (tickTimer) return
  logger.info({ intervalMs: TICK_INTERVAL_MS }, "starting scheduled task engine")
  tickTimer = setInterval(() => {
    void runScheduledTasksTick()
  }, TICK_INTERVAL_MS)
  // Run an initial check shortly after startup so overdue tasks don't wait a full tick.
  setTimeout(() => {
    void runScheduledTasksTick()
  }, 3_000)
}

export function stopScheduledTaskEngine(): void {
  if (!tickTimer) return
  clearInterval(tickTimer)
  tickTimer = null
  logger.info("scheduled task engine stopped")
}
