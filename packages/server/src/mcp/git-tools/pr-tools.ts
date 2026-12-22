import type { McpServer } from "@modelcontextprotocol/server"
import { eq } from "drizzle-orm"
import { z } from "zod"
import { db } from "../../db/index"
import { issueComments, pullRequests } from "../../db/schema"
import { recordPrInboxEvent } from "../../lib/inbox-service"
import { logger } from "../../middleware/logger"
import {
  commentToDb,
  errorResult,
  getClientForRepo,
  linkSessionTarget,
  prToDb,
  renameWorkspaceBranch,
  resolveRepoId,
  textResult,
} from "./helpers"

const repoParamSchema = z
  .string()
  .optional()
  .describe("Target repository ID or name (defaults to current repository; call list_repos to discover sibling repos)")

export function registerPrTools(server: McpServer, repoId: string, sessionId?: string): void {
  // ── list_pull_requests ────────────────────────────────────────────────────
  server.registerTool(
    "list_pull_requests",
    {
      description:
        "List pull requests from the Git platform (GitHub/Gitea/GitLab) for the current or a sibling repository",
      inputSchema: z.object({
        repo: repoParamSchema,
        state: z.enum(["open", "closed", "all"]).optional().describe("Filter by PR state, defaults to 'open'"),
        page: z.number().int().positive().optional().describe("Page number for pagination"),
        limit: z.number().int().positive().max(100).optional().describe("Max PRs per page, defaults to 50"),
      }),
    },
    async ({ repo: repoRef, state, page, limit }) => {
      try {
        const targetRepoId = await resolveRepoId(repoRef, repoId)
        const { client } = await getClientForRepo(targetRepoId)
        const prs = await client.listPullRequests({ state, page, limit })
        return textResult(prs)
      } catch (err) {
        return errorResult(err instanceof Error ? err.message : String(err))
      }
    },
  )

  // ── get_pull_request ─────────────────────────────────────────────────────
  server.registerTool(
    "get_pull_request",
    {
      description:
        "Get a single pull request by number (defaults to current repository, or pass 'repo' for a sibling repo)",
      inputSchema: z.object({
        repo: repoParamSchema,
        pr_number: z.number().int().positive().describe("Pull request number"),
      }),
    },
    async ({ repo: repoRef, pr_number }) => {
      try {
        const targetRepoId = await resolveRepoId(repoRef, repoId)
        const { client } = await getClientForRepo(targetRepoId)
        const pr = await client.getPullRequest(pr_number)
        return textResult(pr)
      } catch (err) {
        return errorResult(err instanceof Error ? err.message : String(err))
      }
    },
  )

  // ── create_pull_request ──────────────────────────────────────────────────
  server.registerTool(
    "create_pull_request",
    {
      description:
        "Create a pull request (defaults to current repository, or pass 'repo' for a sibling repo). If issue_number is provided, the PR body will include 'Closes #N' to auto-close the issue on merge, and a comment linking the PR will be added to the issue.",
      inputSchema: z.object({
        repo: repoParamSchema,
        title: z.string().describe("PR title"),
        body: z.string().optional().describe("PR body (Markdown)"),
        head: z.string().describe("Source branch name"),
        base: z.string().describe("Target branch name (e.g. 'main')"),
        issue_number: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("Issue number to link — adds 'Closes #N' and comments on the issue"),
      }),
    },
    async ({ repo: repoRef, title, body, head, base, issue_number }) => {
      try {
        const targetRepoId = await resolveRepoId(repoRef, repoId)
        const { client } = await getClientForRepo(targetRepoId)

        if (targetRepoId === repoId) {
          await renameWorkspaceBranch(repoId, head, sessionId)
        }

        let prBody = body ?? ""
        if (issue_number) {
          const closeRef = `Closes #${issue_number}`
          prBody = prBody ? `${prBody}\n\n${closeRef}` : closeRef
        }

        const pr = await client.createPullRequest({ title, body: prBody, head, base })
        logger.info({ repoId: targetRepoId, prNumber: pr.number, issue_number }, "MCP: created pull request")

        const prValues = prToDb(targetRepoId, pr)
        const { id: _prId, createdAt: _prCreatedAt, ...prUpdateSet } = prValues
        await db.insert(pullRequests).values(prValues).onConflictDoUpdate({ target: pullRequests.id, set: prUpdateSet })

        await linkSessionTarget(repoId, "pr", prValues.id, sessionId)
        void recordPrInboxEvent({
          repoId: targetRepoId,
          prId: prValues.id,
          eventType: "pr_opened",
          previewText: `Agent 提交了 PR #${pr.number}（${head} → ${base}）: ${title}`,
        })

        if (issue_number) {
          try {
            await client.createComment(issue_number, `PR #${pr.number} created: ${pr.html_url}`)
          } catch (commentErr) {
            logger.warn(
              { repoId: targetRepoId, issue_number, err: commentErr },
              "MCP: failed to comment on linked issue",
            )
          }
        }

        return textResult(pr)
      } catch (err) {
        return errorResult(err instanceof Error ? err.message : String(err))
      }
    },
  )

  // ── list_pr_comments ──────────────────────────────────────────────────────
  server.registerTool(
    "list_pr_comments",
    {
      description:
        "List comments on a pull request (defaults to current repository, or pass 'repo' for a sibling repo)",
      inputSchema: z.object({
        repo: repoParamSchema,
        pr_number: z.number().int().positive().describe("Pull request number"),
      }),
    },
    async ({ repo: repoRef, pr_number }) => {
      try {
        const targetRepoId = await resolveRepoId(repoRef, repoId)
        const { client } = await getClientForRepo(targetRepoId)
        const comments = await client.listComments(pr_number)
        return textResult(comments)
      } catch (err) {
        return errorResult(err instanceof Error ? err.message : String(err))
      }
    },
  )

  // ── create_pr_comment ──────────────────────────────────────────────────
  server.registerTool(
    "create_pr_comment",
    {
      description:
        "Add a comment to a pull request (defaults to current repository, or pass 'repo' for a sibling repo)",
      inputSchema: z.object({
        repo: repoParamSchema,
        pr_number: z.number().int().positive().describe("Pull request number"),
        body: z.string().describe("Comment body (Markdown)"),
      }),
    },
    async ({ repo: repoRef, pr_number, body }) => {
      try {
        const targetRepoId = await resolveRepoId(repoRef, repoId)
        const { client } = await getClientForRepo(targetRepoId)
        const comment = await client.createComment(pr_number, body)
        const values = commentToDb(targetRepoId, pr_number, comment)
        await db.insert(issueComments).values(values).onConflictDoNothing()
        logger.info({ repoId: targetRepoId, prNumber: pr_number }, "MCP: created PR comment")
        void recordPrInboxEvent({
          repoId: targetRepoId,
          prId: `${targetRepoId}_pr_${pr_number}`,
          eventType: "pr_comment",
          previewText: `Agent 评论了 PR #${pr_number}: ${body}`,
        })
        return textResult({ ok: true, repoId: targetRepoId, pr_number })
      } catch (err) {
        return errorResult(err instanceof Error ? err.message : String(err))
      }
    },
  )

  // ── merge_pull_request ───────────────────────────────────────────────────
  server.registerTool(
    "merge_pull_request",
    {
      description: "Merge a pull request by number (defaults to current repository, or pass 'repo' for a sibling repo)",
      inputSchema: z.object({
        repo: repoParamSchema,
        pr_number: z.number().int().positive().describe("Pull request number"),
      }),
    },
    async ({ repo: repoRef, pr_number }) => {
      try {
        const targetRepoId = await resolveRepoId(repoRef, repoId)
        const { client } = await getClientForRepo(targetRepoId)
        await client.mergePullRequest(pr_number)
        const prId = `${targetRepoId}_pr_${pr_number}`
        await db
          .update(pullRequests)
          .set({ state: "closed", mergedAt: Date.now(), updatedAt: Date.now() })
          .where(eq(pullRequests.id, prId))
        logger.info({ repoId: targetRepoId, prNumber: pr_number }, "MCP: merged pull request")
        return textResult({ ok: true, repoId: targetRepoId, pr_number })
      } catch (err) {
        return errorResult(err instanceof Error ? err.message : String(err))
      }
    },
  )
}
