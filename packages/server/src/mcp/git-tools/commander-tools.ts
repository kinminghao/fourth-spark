import type { McpServer } from "@modelcontextprotocol/server"
import { z } from "zod"
import { CommanderError, createCommanderApproval, listCommanderApprovals } from "../../lib/commander-service"
import { logger } from "../../middleware/logger"
import { errorResult, resolveSessionId, textResult } from "./helpers"

export function registerCommanderTools(server: McpServer, repoId: string, sessionId?: string): void {
  // ── request_human_approval ───────────────────────────────────────────────
  server.registerTool(
    "request_human_approval",
    {
      description:
        "Submit a structured Human Gate approval card to the user's Commander Inbox when hitting one of the 4 human checkpoints: 'plan' (plan sign-off before big/ambiguous changes), 'escalation' (circuit-breaker tripped / repeated failure / sensitive area), 'merge' (ready to merge to main or UI/UX sign-off), or 'external' (production deploy, data mutation, external notification). Provide a concise 1-minute decision brief with objective evidence and risks, then pause and wait for the human decision.",
      inputSchema: z.object({
        gate_type: z
          .enum(["plan", "escalation", "merge", "external"])
          .describe("Human Gate category: plan | escalation | merge | external"),
        risk_level: z
          .enum(["L0", "L1", "L2", "L3"])
          .optional()
          .describe("Risk tier (L0–L3). Defaults to L3 for merge/external, L2 otherwise."),
        title: z.string().min(1).max(200).describe("Short, clear decision title shown in the Inbox card"),
        summary: z
          .string()
          .min(1)
          .max(4000)
          .describe("Concise 1-minute decision brief: what changed or is proposed, key trade-offs, and recommendation"),
        evidence: z
          .array(z.string().min(1).max(400))
          .max(20)
          .optional()
          .describe("Objective verification evidence (test/build results, diff scope, independent review conclusions)"),
        risks: z
          .array(z.string().min(1).max(400))
          .max(15)
          .optional()
          .describe("Open risks, rollback notes, or caveats the human should know"),
        options: z
          .array(z.string().min(1).max(120))
          .max(6)
          .optional()
          .describe("Optional concrete choices for the human (e.g. ['方案 A：最小改动', '方案 B：重构接口'])"),
        related_delegation_ids: z
          .array(z.string().min(1))
          .max(20)
          .optional()
          .describe("Delegation IDs (del_...) associated with this approval"),
        related_pr_url: z.string().max(500).optional().describe("Optional Pull Request URL for merge/review gates"),
      }),
    },
    async (args) => {
      const resolvedSessionId = await resolveSessionId(repoId, sessionId)
      if (!resolvedSessionId) {
        return errorResult(
          "Cannot resolve active session context for human approval (no busy session or multiple concurrent sessions on this workspace).",
        )
      }
      try {
        const approval = await createCommanderApproval({
          sessionId: resolvedSessionId,
          repoId,
          gateType: args.gate_type,
          riskLevel: args.risk_level,
          title: args.title,
          summary: args.summary,
          evidence: args.evidence,
          risks: args.risks,
          options: args.options,
          relatedDelegationIds: args.related_delegation_ids,
          relatedPrUrl: args.related_pr_url,
        })
        logger.info(
          {
            approvalId: approval.id,
            sessionId: resolvedSessionId,
            gateType: approval.gateType,
            riskLevel: approval.riskLevel,
          },
          "MCP: created commander human approval request",
        )
        return textResult({
          approval,
          instruction:
            "The approval card has been pushed to the user's Commander Inbox. Pause here and wait for the human decision — you will be woken automatically once they approve or reject.",
        })
      } catch (err) {
        if (err instanceof CommanderError) return errorResult(err.message)
        return errorResult(err instanceof Error ? err.message : String(err))
      }
    },
  )

  // ── list_pending_approvals ───────────────────────────────────────────────
  server.registerTool(
    "list_pending_approvals",
    {
      description:
        "List Commander human approval requests for the current session (or across all sessions) along with their latest status and human decision feedback.",
      inputSchema: z.object({
        status: z
          .enum(["pending", "approved", "rejected", "cancelled"])
          .optional()
          .describe("Optional status filter (omit to see all recent approvals for this session)"),
        all_sessions: z
          .boolean()
          .optional()
          .describe("If true, list approvals across all commander sessions instead of only this session"),
      }),
    },
    async (args) => {
      try {
        const resolvedSessionId = args.all_sessions
          ? undefined
          : ((await resolveSessionId(repoId, sessionId)) ?? undefined)
        const items = await listCommanderApprovals({
          status: args.status,
          sessionId: resolvedSessionId,
          limit: 50,
        })
        return textResult({ count: items.length, approvals: items })
      } catch (err) {
        return errorResult(err instanceof Error ? err.message : String(err))
      }
    },
  )
}
