import type { McpServer } from "@modelcontextprotocol/server"
import { z } from "zod"
import { isCommanderSession, isCommanderWorkspaceId } from "../../lib/commander-service"
import {
  cancelDelegatedTask,
  type DelegationApiItem,
  dispatchDelegatedTask,
  followupDelegatedTask,
  getDelegation,
  getDelegationOutput,
  listClusterNodes,
  listDelegations,
  MAX_DELEGATION_DEPTH,
  MCP_WAIT_DEFAULT_TIMEOUT_SECONDS,
  MCP_WAIT_MAX_TIMEOUT_SECONDS,
  respondToDelegatedInput,
  waitForDelegations,
} from "../../lib/delegation-service"
import { logger } from "../../middleware/logger"
import { errorResult, resolveSessionId, textResult } from "./helpers"

export interface RegisterDelegationToolsOptions {
  isCommander?: boolean
}

const COMMANDER_DISPATCH_INSTRUCTION =
  "Sub-task started asynchronously with auto_wake_parent=true. If you have more independent sub-tasks for this batch, dispatch them now; otherwise briefly inform the user what was dispatched and END YOUR TURN immediately. NEVER run shell sleep, timers, or polling loops — Fourth Spark will automatically wake this Commander session once delegated tasks finish (or need attention) so you can verify evidence and report back."

const COMMANDER_FOLLOWUP_INSTRUCTION =
  "Follow-up sent and sub-task is running again with auto_wake_parent=true. NEVER run shell sleep, timers, or polling loops — end your turn and wait for Fourth Spark to automatically wake you once the delegated task finishes."

const MCP_PROMPT_PREVIEW_LEN = 200

export type McpDelegationItem = Omit<DelegationApiItem, "prompt"> & {
  promptChars: number
  promptPreview: string
}

/**
 * Compact MCP representation of a delegation record.
 * Strips the full multi-KB `prompt` echo so MCP tool responses stay well under
 * runtime inline limits (avoiding spill-to-disk `output.txt` + extra read turns)
 * while retaining every operational, contract, artifact, and summary field.
 */
export function formatDelegationForMcp(item: DelegationApiItem): McpDelegationItem {
  const { prompt, ...rest } = item
  const compact = prompt.replace(/\s+/g, " ").trim()
  const promptPreview =
    compact.length > MCP_PROMPT_PREVIEW_LEN ? `${compact.slice(0, MCP_PROMPT_PREVIEW_LEN - 1)}…` : compact
  return {
    ...rest,
    promptChars: prompt.length,
    promptPreview,
  }
}

export function clampMcpWaitTimeoutSeconds(raw?: number): number {
  const requested = typeof raw === "number" && Number.isFinite(raw) ? raw : MCP_WAIT_DEFAULT_TIMEOUT_SECONDS
  return Math.min(Math.max(Math.trunc(requested), 5), MCP_WAIT_MAX_TIMEOUT_SECONDS)
}

export function registerDelegationTools(
  server: McpServer,
  repoId: string,
  sessionId?: string,
  opts?: RegisterDelegationToolsOptions,
): void {
  const isCommander = opts?.isCommander ?? isCommanderWorkspaceId(repoId)
  // ── list_cluster_nodes ───────────────────────────────────────────────────
  server.registerTool(
    "list_cluster_nodes",
    {
      description:
        "List all online Fourth Spark nodes in the cluster (this local machine + all online Tailscale/LAN peer machines), including each node's platform, capability tags, description, available runtimes, current running load, and registered repositories. Call this before dispatching cross-repo or cross-machine tasks.",
      inputSchema: z.object({}),
    },
    async () => {
      try {
        const nodes = await listClusterNodes()
        return textResult({
          nodeCount: nodes.length,
          maxDelegationDepth: MAX_DELEGATION_DEPTH,
          nodes: nodes.map((n) => ({
            peerId: n.peerId,
            peerName: n.peerName,
            isLocal: n.isLocal,
            platform: n.platform,
            hostname: n.hostname,
            tags: n.tags,
            description: n.description,
            runtimes: n.runtimes,
            runtimeHealth: n.runtimeHealth,
            runningCount: n.runningCount,
            latencyMs: n.latencyMs,
            repos: n.repos.map((r) => ({
              id: r.id,
              name: r.name,
              gitUrl: r.gitUrl,
              status: r.status,
              runtimeType: r.runtimeType,
              worktreeEnabled: r.worktreeEnabled,
            })),
          })),
        })
      } catch (err) {
        return errorResult(err instanceof Error ? err.message : String(err))
      }
    },
  )

  // ── dispatch_task ────────────────────────────────────────────────────────
  server.registerTool(
    "dispatch_task",
    {
      description: isCommander
        ? "Delegate an autonomous sub-task to a repository on the local machine or on a remote peer node, running in its own isolated session (and git worktree when enabled). Returns immediately with a delegation ID so you can dispatch multiple independent sub-tasks in parallel. Once your batch is dispatched, briefly inform the user and END YOUR TURN — NEVER run shell sleep, timers, or polling loops; Fourth Spark automatically wakes this Commander session once delegated tasks complete (or need immediate attention)."
        : "Delegate an autonomous sub-task to a repository on the local machine or on a remote peer node, running in its own isolated session (and git worktree when enabled). Use this to parallelize work across multiple repositories, assign specialized Custom Agents, or offload work to a peer with matching hardware/environment tags (e.g. gpu, linux, macos, docker). Returns immediately with a delegation ID so you can dispatch multiple tasks in parallel and then call wait_for_tasks.",
      inputSchema: z.object({
        title: z.string().min(1).max(160).describe("Short human-readable title for the delegated sub-task"),
        prompt: z
          .string()
          .min(1)
          .describe(
            "Complete, self-contained instructions for the child agent (include all necessary context and acceptance criteria)",
          ),
        repo: z
          .string()
          .optional()
          .describe(
            "Target repository ID, qualified ID (peer~<peerId>~<repoId>), name, or git URL. If omitted, matches the current repository (or its clone on the selected peer/tagged node).",
          ),
        peer: z
          .string()
          .optional()
          .describe(
            "Optional target node selector: 'local' for this machine, or a peer ID / peer display name. Omit for automatic load-aware routing.",
          ),
        required_tags: z
          .array(z.string().min(1).max(40))
          .max(10)
          .optional()
          .describe(
            "Optional capability tags the target node must match (checked against node tags, platform like linux/macos/windows, and runtimes like claude-code/opencode/codex).",
          ),
        prefer_remote: z
          .boolean()
          .optional()
          .describe(
            "When true and the target repo exists on both local and remote nodes, prefer offloading to a remote peer.",
          ),
        agent: z
          .string()
          .optional()
          .describe(
            "Optional collaborator Worker Agent ID or name to execute the sub-task (review Collaborator Worker Agents in instructions or call list_agents to inspect each agent's specialization, runtime, model, fragments, and prompt). If omitted, Fourth Spark automatically assigns the default worker agent (system-default / 默认助手) instead of running a bare unassigned session.",
          ),
        runtime_type: z
          .enum(["opencode", "claude-code", "antigravity", "codex"])
          .optional()
          .describe(
            "Optional runtime override. OMIT this parameter by default so Fourth Spark automatically selects the runtime from the user's commander routingPolicy, target repo default, and live runtimeHealth fallback. Only specify runtime_type when the user explicitly asks for a specific runtime or when switching away from a failed runtime.",
          ),
        auto_wake_parent: z
          .boolean()
          .optional()
          .describe(
            "Whether to notify/wake the parent session automatically when delegated sub-tasks finish (default true).",
          ),
        wake_mode: z
          .enum(["auto", "batch", "immediate"])
          .optional()
          .describe(
            "Wake-up batching policy: 'auto' (default: batch same-tier tasks, but wake early for L0 alongside running L1-L3 or after 90s anti-starvation window), 'batch' (wait for all siblings), or 'immediate' (wake parent as soon as this task finishes).",
          ),
        risk_level: z
          .enum(["L0", "L1", "L2", "L3"])
          .optional()
          .describe(
            "Risk tier for this sub-task: L0=read-only analysis/review, L1=isolated worktree coding/tests (default), L2=low-risk mergeable change, L3=high-risk architecture/UI/DB/security change.",
          ),
        acceptance_criteria: z
          .array(z.string().min(1).max(600))
          .max(20)
          .optional()
          .describe(
            "Concrete, objective verification checks the worker must satisfy and report evidence for (each item <= 600 chars, max 20 items).",
          ),
        max_rounds: z
          .number()
          .int()
          .min(1)
          .max(10)
          .optional()
          .describe("Circuit-breaker cap on followup_delegated_task rounds before escalating to human (default 3)."),
        context_from: z
          .array(z.string().min(1))
          .max(10)
          .optional()
          .describe(
            "Upstream delegation IDs (e.g. ['del_...']) whose full archived handoff reports should be passed directly to this worker for zero-loss first-hand context (no need to copy/paste long upstream details into prompt).",
          ),
        use_worktree: z
          .boolean()
          .optional()
          .describe(
            "Force platform-managed isolated git worktree (with fast CoW dependency pre-hydration) even when repo worktreeEnabled is false. Defaults to auto-enable for local L1-L3 tasks on dirty main working trees.",
          ),
      }),
    },
    async (args) => {
      const resolvedSessionId = await resolveSessionId(repoId, sessionId)
      if (!resolvedSessionId) {
        return errorResult("Cannot dispatch delegated tasks outside an active session context.")
      }
      try {
        const created = await dispatchDelegatedTask({
          parentSessionId: resolvedSessionId,
          parentRepoId: repoId,
          title: args.title,
          prompt: args.prompt,
          repo: args.repo,
          peer: args.peer,
          requiredTags: args.required_tags,
          preferRemote: args.prefer_remote,
          agent: args.agent,
          runtimeType: args.runtime_type,
          autoWakeParent: args.auto_wake_parent,
          wakeMode: args.wake_mode,
          riskLevel: args.risk_level,
          acceptanceCriteria: args.acceptance_criteria,
          maxRounds: args.max_rounds,
          contextFrom: args.context_from,
          useWorktree: args.use_worktree,
        })
        logger.info(
          {
            delegationId: created.id,
            parentSessionId: resolvedSessionId,
            targetPeer: created.targetPeerName,
            targetRepo: created.targetRepoName,
          },
          "MCP: dispatched delegated task",
        )
        const compact = formatDelegationForMcp(created)
        return textResult(
          isCommander && created.autoWakeParent ? { ...compact, instruction: COMMANDER_DISPATCH_INSTRUCTION } : compact,
        )
      } catch (err) {
        return errorResult(err instanceof Error ? err.message : String(err))
      }
    },
  )

  // ── list_delegated_tasks ─────────────────────────────────────────────────
  server.registerTool(
    "list_delegated_tasks",
    {
      description: isCommander
        ? "List sub-tasks delegated from the current session (with live refreshed status, todo progress, and result summaries). Use for one-shot status inspection only — NEVER call this in a sleep/polling loop to wait for running tasks; end your turn and wait for automatic wake-up."
        : "List sub-tasks delegated from the current session (with live refreshed status, todo progress, and result summaries).",
      inputSchema: z.object({
        status: z
          .enum(["running", "needs_input", "completed", "failed", "cancelled"])
          .optional()
          .describe("Optional status filter"),
        all_sessions: z
          .boolean()
          .optional()
          .describe("If true, list recent delegations across all sessions instead of only the current session."),
      }),
    },
    async (args) => {
      try {
        const resolvedSessionId = args.all_sessions ? undefined : await resolveSessionId(repoId, sessionId)
        if (!args.all_sessions && !resolvedSessionId) {
          return textResult({ count: 0, tasks: [] })
        }
        const items = await listDelegations({
          parentSessionId: args.all_sessions ? undefined : (resolvedSessionId ?? undefined),
          status: args.status,
          refresh: true,
        })
        return textResult({ count: items.length, tasks: items.map(formatDelegationForMcp) })
      } catch (err) {
        return errorResult(err instanceof Error ? err.message : String(err))
      }
    },
  )

  // ── get_delegated_task ───────────────────────────────────────────────────
  server.registerTool(
    "get_delegated_task",
    {
      description: isCommander
        ? "Get the latest live status, todo progress, error details, and summary (or full archived handoff output via include_full_output=true / section=...) of a delegated sub-task by ID. Use for one-shot inspection or reading archived sections without waking the child — NEVER poll this in a sleep loop."
        : "Get the latest live status, todo progress, error details, and summary (or full archived handoff output via include_full_output=true / section=...) of a delegated sub-task by ID.",
      inputSchema: z.object({
        id: z.string().min(1).describe("Delegation ID (e.g. 'del_...')"),
        include_full_output: z
          .boolean()
          .optional()
          .describe(
            "When true, return the untruncated archived handoff output (or a specific section/slice) read-only without waking the child session.",
          ),
        section: z
          .string()
          .min(1)
          .max(200)
          .optional()
          .describe(
            "Optional Markdown heading keyword to extract only that section from the archived handoff (implies include_full_output=true).",
          ),
        offset: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe("Optional character start offset when paginating a very long handoff output (default 0)."),
        limit: z
          .number()
          .int()
          .min(200)
          .max(60_000)
          .optional()
          .describe("Optional max characters to return for full output retrieval (default 24000, max 60000)."),
      }),
    },
    async (args) => {
      try {
        const item = await getDelegation(args.id, { refresh: true })
        if (!item) return errorResult(`Delegated task not found: ${args.id}`)
        const compact = formatDelegationForMcp(item)
        if (args.include_full_output || args.section) {
          const fullOutput = await getDelegationOutput(args.id, {
            offset: args.offset,
            limit: args.limit,
            section: args.section,
          })
          return textResult({
            ...compact,
            fullOutput,
          })
        }
        return textResult(compact)
      } catch (err) {
        return errorResult(err instanceof Error ? err.message : String(err))
      }
    },
  )

  // ── wait_for_tasks (worker sessions only; Commander relies on async auto-wake) ──
  if (!isCommander) {
    server.registerTool(
      "wait_for_tasks",
      {
        description:
          "Wait briefly for one or more delegated sub-tasks to finish (completed/failed/cancelled) and return their summaries. Returns early if any task enters 'needs_input'. Capped at 120s per call (default 90s) to stay safely under MCP transport timeouts (~180s). For long-running tasks with auto_wake_parent=true (default), do NOT loop wait_for_tasks — briefly update the user and end your turn to wait for automatic wake-up.",
        inputSchema: z.object({
          ids: z
            .array(z.string().min(1))
            .min(1)
            .max(20)
            .describe("Delegation IDs to wait for (returned by dispatch_task)"),
          timeout_seconds: z
            .number()
            .int()
            .min(5)
            .max(1800)
            .optional()
            .describe(
              `Maximum wait time in seconds for this MCP call (default ${MCP_WAIT_DEFAULT_TIMEOUT_SECONDS}, capped at ${MCP_WAIT_MAX_TIMEOUT_SECONDS} to avoid MCP client timeouts)`,
            ),
        }),
      },
      async (args) => {
        try {
          const effectiveSeconds = clampMcpWaitTimeoutSeconds(args.timeout_seconds)
          const result = await waitForDelegations(args.ids, {
            timeoutMs: effectiveSeconds * 1000,
          })
          const runningWithAutoWake = result.tasks.some((t) => t.status === "running" && t.autoWakeParent)
          const hint = result.timedOut
            ? runningWithAutoWake
              ? "Tasks are still running and have auto_wake_parent=true. Do NOT poll wait_for_tasks in a loop — briefly report current status to the user and end your turn; Fourth Spark will automatically wake you when they finish."
              : "Tasks are still running after the MCP wait window. Check later with get_delegated_task or list_delegated_tasks."
            : undefined
          return textResult({
            ...result,
            tasks: result.tasks.map(formatDelegationForMcp),
            effectiveTimeoutSeconds: effectiveSeconds,
            ...(hint ? { hint } : {}),
          })
        } catch (err) {
          return errorResult(err instanceof Error ? err.message : String(err))
        }
      },
    )
  }

  // ── followup_delegated_task ──────────────────────────────────────────────
  server.registerTool(
    "followup_delegated_task",
    {
      description: isCommander
        ? "Send a follow-up instruction, review feedback, or phase-upgrade transition (e.g. promote a warm L0 audit session into L1 coding via new_phase=true, risk_level='L1') to an existing delegated sub-task session (local or remote) to reuse its warm context. After sending follow-up(s), end your turn and wait for automatic wake-up — NEVER run sleep or polling loops."
        : "Send a follow-up instruction, review feedback, or phase-upgrade transition (new_phase=true) to an existing delegated sub-task session (local or remote) to continue working in its same warm context.",
      inputSchema: z.object({
        id: z.string().min(1).describe("Delegation ID (e.g. 'del_...')"),
        message: z.string().min(1).describe("Follow-up instruction to send to the child agent"),
        new_phase: z
          .boolean()
          .optional()
          .describe(
            "When true, promotes this warm session into a new work phase (e.g. L0 investigation -> L1 coding), resetting followup_count to 0 and injecting an updated contract header.",
          ),
        title: z.string().min(1).max(160).optional().describe("Optional updated task title for the new phase"),
        risk_level: z
          .enum(["L0", "L1", "L2", "L3"])
          .optional()
          .describe("Optional updated risk tier when promoting a session (e.g. 'L0' -> 'L1')"),
        acceptance_criteria: z
          .array(z.string().min(1).max(600))
          .max(20)
          .optional()
          .describe("Optional updated objective verification checks for the new phase (each item <= 600 chars)"),
        max_rounds: z
          .number()
          .int()
          .min(1)
          .max(10)
          .optional()
          .describe("Optional updated followup circuit-breaker cap for the new phase"),
        wake_mode: z
          .enum(["auto", "batch", "immediate"])
          .optional()
          .describe("Optional updated wake-up policy ('auto' | 'batch' | 'immediate')"),
        context_from: z
          .array(z.string().min(1))
          .max(10)
          .optional()
          .describe("Optional sibling/upstream delegation IDs whose archived handoff files should be attached"),
      }),
    },
    async (args) => {
      try {
        const updated = await followupDelegatedTask(args.id, args.message, {
          newPhase: args.new_phase,
          title: args.title,
          riskLevel: args.risk_level,
          acceptanceCriteria: args.acceptance_criteria,
          maxRounds: args.max_rounds,
          wakeMode: args.wake_mode,
          contextFrom: args.context_from,
        })
        const compact = formatDelegationForMcp(updated)
        return textResult(
          isCommander && updated.autoWakeParent ? { ...compact, instruction: COMMANDER_FOLLOWUP_INSTRUCTION } : compact,
        )
      } catch (err) {
        return errorResult(err instanceof Error ? err.message : String(err))
      }
    },
  )

  // ── respond_delegated_input ──────────────────────────────────────────────
  server.registerTool(
    "respond_delegated_input",
    {
      description:
        "Review and resolve a pending permission prompt or clarifying question on a delegated sub-task in 'needs_input' state (local or remote). Use action='reject' (optionally with followup_message) to immediately block unsafe or mistaken worker commands (e.g. git rebase / git push --force) and steer the worker. Use action='approve' for safe non-blacklisted permissions or action='answer' for clarifying questions. Blacklisted high-risk commands cannot be silently approved by Commander without a human-approved approval_id from request_human_approval.",
      inputSchema: z.object({
        id: z.string().min(1).describe("Delegation ID (e.g. 'del_...')"),
        request_id: z
          .string()
          .min(1)
          .optional()
          .describe(
            "Pending request ID (from get_delegated_task pendingRequests or wake prompt). Optional when only one request is pending.",
          ),
        action: z
          .enum(["approve", "reject", "answer"])
          .describe(
            "'reject' to deny the permission/question (always allowed immediately, including blacklisted commands); 'approve' to grant a non-blacklisted permission (or a blacklisted one with approval_id); 'answer' to reply to a clarifying question.",
          ),
        option: z
          .string()
          .min(1)
          .optional()
          .describe("Optional option ID/label for single-choice approve/answer (e.g. 'allow_once', 'accept')."),
        answers: z
          .array(z.array(z.string()))
          .optional()
          .describe("Structured answers array for multi-question clarifying prompts (action='answer')."),
        followup_message: z
          .string()
          .min(1)
          .optional()
          .describe(
            "Optional corrective follow-up instruction sent to the child immediately after rejecting/answering (e.g. 'Do not use git rebase or force push; sync with git merge and normal git push instead').",
          ),
        approval_id: z
          .string()
          .min(1)
          .optional()
          .describe(
            "Approved human gate ID from request_human_approval — required when approving a high-risk blacklisted command.",
          ),
      }),
    },
    async (args) => {
      try {
        const resolvedSessionId = await resolveSessionId(repoId, sessionId)
        const callerIsCommander = resolvedSessionId
          ? await isCommanderSession(resolvedSessionId, repoId).catch(() => false)
          : repoId === "__commander__"
        const result = await respondToDelegatedInput({
          id: args.id,
          requestId: args.request_id,
          action: args.action,
          option: args.option,
          answers: args.answers,
          followupMessage: args.followup_message,
          approvalId: args.approval_id,
          callerIsCommander,
        })
        return textResult({
          ok: true,
          action: result.action,
          resolvedRequest: result.resolvedRequest,
          followupSent: result.followupSent,
          ...(result.followupError ? { followupError: result.followupError } : {}),
          delegation: formatDelegationForMcp(result.delegation),
        })
      } catch (err) {
        return errorResult(err instanceof Error ? err.message : String(err))
      }
    },
  )

  // ── cancel_delegated_task ────────────────────────────────────────────────
  server.registerTool(
    "cancel_delegated_task",
    {
      description: "Abort a running delegated sub-task (local or remote) and mark it as cancelled.",
      inputSchema: z.object({
        id: z.string().min(1).describe("Delegation ID (e.g. 'del_...')"),
      }),
    },
    async (args) => {
      try {
        const cancelled = await cancelDelegatedTask(args.id)
        return textResult(formatDelegationForMcp(cancelled))
      } catch (err) {
        return errorResult(err instanceof Error ? err.message : String(err))
      }
    },
  )
}
