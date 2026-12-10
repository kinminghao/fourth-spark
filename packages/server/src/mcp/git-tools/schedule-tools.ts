import type { McpServer } from "@modelcontextprotocol/server"
import { asc, eq } from "drizzle-orm"
import { z } from "zod"
import { db } from "../../db/index"
import { customAgents, repos } from "../../db/schema"
import { getDefaultTimezone } from "../../lib/cron"
import {
  createScheduledTask,
  deleteScheduledTask,
  listScheduledTaskRuns,
  listScheduledTasks,
  triggerScheduledTaskNow,
  updateScheduledTask,
} from "../../lib/scheduled-task-service"
import { logger } from "../../middleware/logger"
import { errorResult, textResult } from "./helpers"

async function resolveRepoId(repoIdOrName: string | undefined, defaultRepoId: string): Promise<string> {
  const input = repoIdOrName?.trim()
  if (!input) return defaultRepoId
  const all = await db.select({ id: repos.id, name: repos.name }).from(repos)
  const byId = all.find((r) => r.id === input)
  if (byId) return byId.id
  const lower = input.toLowerCase()
  const byExactName = all.find((r) => r.name.toLowerCase() === lower)
  if (byExactName) return byExactName.id
  const byShortName = all.find((r) => {
    const idx = r.name.lastIndexOf("/")
    const short = idx >= 0 ? r.name.slice(idx + 1) : r.name
    return short.toLowerCase() === lower
  })
  if (byShortName) return byShortName.id
  throw new Error(`Repository not found: "${input}". Call list_repos to see available repositories.`)
}

async function resolveCustomAgentId(
  agentIdOrName: string | undefined,
): Promise<{ customAgentId: string | null; baseAgentFallback: string | null }> {
  const input = agentIdOrName?.trim()
  if (!input) return { customAgentId: null, baseAgentFallback: null }
  const all = await db
    .select({ id: customAgents.id, name: customAgents.name, isSystem: customAgents.isSystem })
    .from(customAgents)
  const byId = all.find((a) => a.id === input)
  if (byId) return { customAgentId: byId.id, baseAgentFallback: null }
  const lower = input.toLowerCase()
  const byName = all.find((a) => a.name.toLowerCase() === lower)
  if (byName) return { customAgentId: byName.id, baseAgentFallback: null }
  throw new Error(`Agent not found: "${input}". Call list_agents to see available agents.`)
}

function parseRunAt(runAt?: string | number, delaySeconds?: number): number | null {
  if (typeof delaySeconds === "number" && Number.isFinite(delaySeconds) && delaySeconds > 0) {
    return Date.now() + Math.floor(delaySeconds * 1000)
  }
  if (typeof runAt === "number" && Number.isFinite(runAt)) {
    return runAt < 1_000_000_000_000 ? Math.floor(runAt * 1000) : Math.floor(runAt)
  }
  if (typeof runAt === "string" && runAt.trim()) {
    const num = Number(runAt.trim())
    if (Number.isFinite(num) && num > 0) {
      return num < 1_000_000_000_000 ? Math.floor(num * 1000) : Math.floor(num)
    }
    const parsed = Date.parse(runAt.trim())
    if (!Number.isNaN(parsed)) return parsed
    throw new Error(
      `Invalid run_at timestamp: "${runAt}". Use ISO-8601 (e.g. "2026-12-10T18:00:00+08:00") or epoch ms.`,
    )
  }
  return null
}

export function registerScheduleTools(server: McpServer, repoId: string, sessionId?: string): void {
  // ── list_repos ───────────────────────────────────────────────────────────
  server.registerTool(
    "list_repos",
    {
      description:
        "List all registered repositories in Fourth Spark so you can target a specific repo when creating a scheduled task",
      inputSchema: z.object({}),
    },
    async () => {
      try {
        const rows = await db
          .select({
            id: repos.id,
            name: repos.name,
            localPath: repos.localPath,
            runtimeType: repos.runtimeType,
            status: repos.status,
          })
          .from(repos)
          .orderBy(asc(repos.name))
        return textResult({
          currentRepoId: repoId,
          repos: rows,
        })
      } catch (err) {
        return errorResult(String(err))
      }
    },
  )

  // ── list_agents ──────────────────────────────────────────────────────────
  server.registerTool(
    "list_agents",
    {
      description:
        "List all available collaborator Custom Agents in Fourth Spark (id, name, description, runtimeType) for assigning scheduled tasks",
      inputSchema: z.object({}),
    },
    async () => {
      try {
        const rows = await db
          .select({
            id: customAgents.id,
            name: customAgents.name,
            description: customAgents.description,
            runtimeType: customAgents.runtimeType,
            baseAgent: customAgents.baseAgent,
            isSystem: customAgents.isSystem,
          })
          .from(customAgents)
          .where(eq(customAgents.isSystem, 0))
          .orderBy(asc(customAgents.sortOrder), asc(customAgents.name))
        return textResult({
          agents: rows.map((a) => ({
            id: a.id,
            name: a.name,
            description: a.description,
            runtimeType: a.runtimeType,
            baseAgent: a.baseAgent,
          })),
        })
      } catch (err) {
        return errorResult(String(err))
      }
    },
  )

  // ── create_scheduled_task ────────────────────────────────────────────────
  server.registerTool(
    "create_scheduled_task",
    {
      description:
        "Create a recurring (5-field cron) or one-shot scheduled task that automatically launches an Agent in a target repository on schedule. Each trigger creates a fresh independent session whose delivery appears in Inbox.",
      inputSchema: z.object({
        name: z.string().min(1).max(200).describe("Short human-readable task name"),
        description: z.string().max(1000).optional().describe("Optional task description / context"),
        prompt: z.string().min(1).describe("Exact instruction prompt the agent will execute when triggered"),
        repo: z
          .string()
          .optional()
          .describe("Target repository ID or name (defaults to current repository if omitted)"),
        agent: z
          .string()
          .optional()
          .describe("Target Custom Agent ID or name (optional; call list_agents to inspect available collaborators)"),
        runtime_type: z
          .enum(["opencode", "claude-code", "antigravity"])
          .optional()
          .describe("Optional runtime override (otherwise inherits from Agent or Repository default)"),
        schedule_type: z
          .enum(["cron", "once"])
          .optional()
          .describe("Schedule type: 'cron' for recurring or 'once' for one-shot (auto-inferred if omitted)"),
        cron_expr: z
          .string()
          .optional()
          .describe(
            "5-field cron expression '<min> <hour> <dom> <month> <dow>' (e.g. '0 9 * * 1-5' for weekdays at 09:00)",
          ),
        run_at: z
          .union([z.string(), z.number()])
          .optional()
          .describe(
            "One-shot trigger time as ISO-8601 string (e.g. '2026-12-10T18:00:00+08:00') or epoch milliseconds",
          ),
        delay_seconds: z
          .number()
          .positive()
          .optional()
          .describe("Alternative to run_at for one-shot tasks: trigger after N seconds from now"),
        timezone: z
          .string()
          .optional()
          .describe(`IANA timezone for cron evaluation (defaults to server timezone: ${getDefaultTimezone()})`),
        overlap_policy: z
          .enum(["skip", "allow"])
          .optional()
          .describe("Overlap guard when previous session is still running: 'skip' (default) or 'allow'"),
        max_consecutive_failures: z
          .number()
          .int()
          .min(1)
          .max(20)
          .optional()
          .describe("Auto-pause task after N consecutive failures (default 3)"),
      }),
    },
    async (args) => {
      try {
        const targetRepoId = await resolveRepoId(args.repo, repoId)
        const { customAgentId } = await resolveCustomAgentId(args.agent)
        const parsedRunAt = parseRunAt(args.run_at, args.delay_seconds)

        const inferredType =
          args.schedule_type ?? (args.cron_expr?.trim() ? "cron" : parsedRunAt !== null ? "once" : undefined)
        if (!inferredType) {
          return errorResult(
            "Provide either 'cron_expr' (for recurring tasks) or 'run_at' / 'delay_seconds' (for one-shot tasks).",
          )
        }

        const created = await createScheduledTask({
          name: args.name,
          description: args.description,
          repoId: targetRepoId,
          customAgentId,
          runtimeType: args.runtime_type ?? null,
          prompt: args.prompt,
          scheduleType: inferredType,
          cronExpr: inferredType === "cron" ? (args.cron_expr ?? null) : null,
          runAt: inferredType === "once" ? parsedRunAt : null,
          timezone: args.timezone,
          enabled: true,
          overlapPolicy: args.overlap_policy ?? "skip",
          maxConsecutiveFailures: args.max_consecutive_failures ?? 3,
          createdBy: "ai",
          createdBySessionId: sessionId ?? null,
        })

        logger.info(
          { taskId: created.id, repoId: targetRepoId, customAgentId, sessionId },
          "MCP: AI created scheduled task",
        )
        return textResult(created)
      } catch (err) {
        return errorResult(err instanceof Error ? err.message : String(err))
      }
    },
  )

  // ── list_scheduled_tasks ─────────────────────────────────────────────────
  server.registerTool(
    "list_scheduled_tasks",
    {
      description: "List scheduled tasks in Fourth Spark, optionally filtered by repository or enabled state",
      inputSchema: z.object({
        repo: z.string().optional().describe("Optional repository ID or name to filter by"),
        enabled: z.boolean().optional().describe("Filter by enabled (true) or paused (false)"),
      }),
    },
    async ({ repo, enabled }) => {
      try {
        const targetRepoId = repo ? await resolveRepoId(repo, repoId) : undefined
        const tasks = await listScheduledTasks({ repoId: targetRepoId, enabled })
        return textResult({ tasks })
      } catch (err) {
        return errorResult(err instanceof Error ? err.message : String(err))
      }
    },
  )

  // ── update_scheduled_task ────────────────────────────────────────────────
  server.registerTool(
    "update_scheduled_task",
    {
      description: "Update an existing scheduled task (enable/pause, edit schedule, prompt, target repo, or agent)",
      inputSchema: z.object({
        task_id: z.string().min(1).describe("Scheduled task ID"),
        name: z.string().min(1).max(200).optional(),
        description: z.string().max(1000).optional(),
        prompt: z.string().min(1).optional(),
        repo: z.string().optional().describe("New target repository ID or name"),
        agent: z.string().nullable().optional().describe("New target Custom Agent ID or name (or null to clear)"),
        runtime_type: z.enum(["opencode", "claude-code", "antigravity"]).nullable().optional(),
        schedule_type: z.enum(["cron", "once"]).optional(),
        cron_expr: z.string().nullable().optional(),
        run_at: z.union([z.string(), z.number()]).nullable().optional(),
        delay_seconds: z.number().positive().optional(),
        timezone: z.string().optional(),
        enabled: z.boolean().optional().describe("Set false to pause or true to resume"),
        overlap_policy: z.enum(["skip", "allow"]).optional(),
      }),
    },
    async (args) => {
      try {
        const targetRepoId = args.repo ? await resolveRepoId(args.repo, repoId) : undefined
        const customAgentId =
          args.agent === null
            ? null
            : args.agent !== undefined
              ? (await resolveCustomAgentId(args.agent)).customAgentId
              : undefined
        const parsedRunAt =
          args.run_at === null
            ? null
            : args.run_at !== undefined || args.delay_seconds !== undefined
              ? parseRunAt(args.run_at ?? undefined, args.delay_seconds)
              : undefined

        const updated = await updateScheduledTask(args.task_id, {
          name: args.name,
          description: args.description,
          prompt: args.prompt,
          repoId: targetRepoId,
          customAgentId,
          runtimeType: args.runtime_type,
          scheduleType: args.schedule_type,
          cronExpr: args.cron_expr,
          runAt: parsedRunAt,
          timezone: args.timezone,
          enabled: args.enabled,
          overlapPolicy: args.overlap_policy,
        })
        if (!updated) return errorResult(`Scheduled task not found: "${args.task_id}"`)
        return textResult(updated)
      } catch (err) {
        return errorResult(err instanceof Error ? err.message : String(err))
      }
    },
  )

  // ── delete_scheduled_task ────────────────────────────────────────────────
  server.registerTool(
    "delete_scheduled_task",
    {
      description: "Delete a scheduled task by ID",
      inputSchema: z.object({
        task_id: z.string().min(1).describe("Scheduled task ID to delete"),
      }),
    },
    async ({ task_id }) => {
      try {
        const ok = await deleteScheduledTask(task_id)
        if (!ok) return errorResult(`Scheduled task not found: "${task_id}"`)
        return textResult({ ok: true, deletedTaskId: task_id })
      } catch (err) {
        return errorResult(err instanceof Error ? err.message : String(err))
      }
    },
  )

  // ── trigger_scheduled_task ───────────────────────────────────────────────
  server.registerTool(
    "trigger_scheduled_task",
    {
      description: "Trigger a scheduled task immediately without waiting for its next scheduled time",
      inputSchema: z.object({
        task_id: z.string().min(1).describe("Scheduled task ID to run now"),
      }),
    },
    async ({ task_id }) => {
      try {
        const result = await triggerScheduledTaskNow(task_id)
        if (!result) return errorResult(`Scheduled task not found: "${task_id}"`)
        const recentRuns = await listScheduledTaskRuns(task_id, 5)
        return textResult({ ...result, recentRuns })
      } catch (err) {
        return errorResult(err instanceof Error ? err.message : String(err))
      }
    },
  )
}
