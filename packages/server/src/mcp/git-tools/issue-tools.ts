import type { McpServer } from "@modelcontextprotocol/server"
import { z } from "zod"
import { db } from "../../db/index"
import { issueComments, issues } from "../../db/schema"
import { getHostInfo } from "../../lib/git-provider"
import { parseGitUrl } from "../../lib/git-url"
import { recordIssueInboxEvent } from "../../lib/inbox-service"
import { extractRepoSummary } from "../../lib/repo-discovery"
import { logger } from "../../middleware/logger"
import {
  commentToDb,
  errorResult,
  getClientForRepo,
  issueToDb,
  linkSessionTarget,
  resolveRepoId,
  resolveRepoRecord,
  textResult,
} from "./helpers"

const repoParamSchema = z
  .string()
  .optional()
  .describe("Target repository ID or name (defaults to current repository; call list_repos to discover sibling repos)")

export function registerIssueTools(server: McpServer, repoId: string, sessionId?: string): void {
  // ── get_repo_info ────────────────────────────────────────────────────────
  server.registerTool(
    "get_repo_info",
    {
      description:
        "Get repository information: local path, owner, repo name, host, platform, git URL, current branch, tech stack, and summary. Defaults to the current repository if 'repo' is omitted.",
      inputSchema: z.object({
        repo: repoParamSchema,
      }),
    },
    async ({ repo: repoRef }) => {
      try {
        const target = await resolveRepoRecord(repoRef, repoId)
        const remote = parseGitUrl(target.gitUrl)
        const hostInfo = remote ? await getHostInfo(remote.host).catch(() => null) : null
        const summary = extractRepoSummary(target.localPath)
        return textResult({
          repoId: target.id,
          name: target.name,
          isCurrent: target.id === repoId,
          localPath: target.localPath,
          gitUrl: target.gitUrl,
          host: remote?.host ?? null,
          owner: remote?.owner ?? null,
          repo: remote?.repo ?? null,
          platform: hostInfo?.platform ?? null,
          branch: summary.branch,
          techStack: summary.techStack,
          summary: summary.summary,
        })
      } catch (err) {
        return errorResult(err instanceof Error ? err.message : String(err))
      }
    },
  )

  // ── list_issues ──────────────────────────────────────────────────────────
  server.registerTool(
    "list_issues",
    {
      description: "List issues from the Git platform (GitHub/Gitea/GitLab) for the current or a sibling repository",
      inputSchema: z.object({
        repo: repoParamSchema,
        state: z.enum(["open", "closed", "all"]).optional().describe("Filter by issue state, defaults to 'open'"),
        page: z.number().int().positive().optional().describe("Page number for pagination"),
        limit: z.number().int().positive().max(100).optional().describe("Max issues per page, defaults to 50"),
      }),
    },
    async ({ repo: repoRef, state, page, limit }) => {
      try {
        const targetRepoId = await resolveRepoId(repoRef, repoId)
        const { client } = await getClientForRepo(targetRepoId)
        const issueList = await client.listIssues({ state, page, limit })
        return textResult(issueList)
      } catch (err) {
        return errorResult(err instanceof Error ? err.message : String(err))
      }
    },
  )

  // ── get_issue ────────────────────────────────────────────────────────────
  server.registerTool(
    "get_issue",
    {
      description: "Get a single issue by number (defaults to current repository, or pass 'repo' for a sibling repo)",
      inputSchema: z.object({
        repo: repoParamSchema,
        number: z.number().int().positive().describe("Issue number"),
      }),
    },
    async ({ repo: repoRef, number }) => {
      try {
        const targetRepoId = await resolveRepoId(repoRef, repoId)
        const { client } = await getClientForRepo(targetRepoId)
        const issue = await client.getIssue(number)
        return textResult(issue)
      } catch (err) {
        return errorResult(err instanceof Error ? err.message : String(err))
      }
    },
  )

  // ── create_issue ─────────────────────────────────────────────────────────
  server.registerTool(
    "create_issue",
    {
      description:
        "Create a new issue on the Git platform (defaults to current repository, or pass 'repo' for a sibling repo)",
      inputSchema: z.object({
        repo: repoParamSchema,
        title: z.string().describe("Issue title"),
        body: z.string().optional().describe("Issue body (Markdown)"),
      }),
    },
    async ({ repo: repoRef, title, body }) => {
      try {
        const targetRepoId = await resolveRepoId(repoRef, repoId)
        const { client } = await getClientForRepo(targetRepoId)
        const issue = await client.createIssue({ title, body })
        const values = issueToDb(targetRepoId, issue)
        await db.insert(issues).values(values).onConflictDoNothing()
        logger.info({ repoId: targetRepoId, issueNumber: issue.number }, "MCP: created issue")
        await linkSessionTarget(repoId, "issue", values.id, sessionId)
        return textResult(issue)
      } catch (err) {
        return errorResult(err instanceof Error ? err.message : String(err))
      }
    },
  )

  // ── update_issue ─────────────────────────────────────────────────────────
  server.registerTool(
    "update_issue",
    {
      description:
        "Update an existing issue (title, body, or state; defaults to current repository, or pass 'repo' for a sibling repo)",
      inputSchema: z.object({
        repo: repoParamSchema,
        number: z.number().int().positive().describe("Issue number"),
        title: z.string().optional().describe("New title"),
        body: z.string().optional().describe("New body (Markdown)"),
        state: z.enum(["open", "closed"]).optional().describe("New state"),
      }),
    },
    async ({ repo: repoRef, number, title, body, state }) => {
      try {
        const targetRepoId = await resolveRepoId(repoRef, repoId)
        const { client } = await getClientForRepo(targetRepoId)
        const issue = await client.updateIssue(number, { title, body, state })
        const values = issueToDb(targetRepoId, issue)
        const { id: _, createdAt: __, ...updateSet } = values
        await db.insert(issues).values(values).onConflictDoUpdate({ target: issues.id, set: updateSet })
        logger.info({ repoId: targetRepoId, issueNumber: number }, "MCP: updated issue")
        void recordIssueInboxEvent({
          repoId: targetRepoId,
          issueId: values.id,
          eventType: "issue_updated",
          previewText: `Agent 更新了 #${number}${state ? `（状态：${state}）` : ""}: ${issue.title}`,
        })
        return textResult(issue)
      } catch (err) {
        return errorResult(err instanceof Error ? err.message : String(err))
      }
    },
  )

  // ── create_comment ───────────────────────────────────────────────────────
  server.registerTool(
    "create_comment",
    {
      description: "Add a comment to an issue (defaults to current repository, or pass 'repo' for a sibling repo)",
      inputSchema: z.object({
        repo: repoParamSchema,
        issue_number: z.number().int().positive().describe("Issue number"),
        body: z.string().describe("Comment body (Markdown)"),
      }),
    },
    async ({ repo: repoRef, issue_number, body }) => {
      try {
        const targetRepoId = await resolveRepoId(repoRef, repoId)
        const { client } = await getClientForRepo(targetRepoId)
        const comment = await client.createComment(issue_number, body)
        const values = commentToDb(targetRepoId, issue_number, comment)
        await db.insert(issueComments).values(values).onConflictDoNothing()
        logger.info({ repoId: targetRepoId, issueNumber: issue_number }, "MCP: created comment")
        void recordIssueInboxEvent({
          repoId: targetRepoId,
          issueId: `${targetRepoId}_${issue_number}`,
          eventType: "issue_comment",
          previewText: `Agent 评论了 #${issue_number}: ${body}`,
        })
        return textResult({ ok: true, repoId: targetRepoId, issue_number })
      } catch (err) {
        return errorResult(err instanceof Error ? err.message : String(err))
      }
    },
  )

  // ── list_comments ────────────────────────────────────────────────────────
  server.registerTool(
    "list_comments",
    {
      description: "List comments on an issue (defaults to current repository, or pass 'repo' for a sibling repo)",
      inputSchema: z.object({
        repo: repoParamSchema,
        issue_number: z.number().int().positive().describe("Issue number"),
      }),
    },
    async ({ repo: repoRef, issue_number }) => {
      try {
        const targetRepoId = await resolveRepoId(repoRef, repoId)
        const { client } = await getClientForRepo(targetRepoId)
        const comments = await client.listComments(issue_number)
        return textResult(comments)
      } catch (err) {
        return errorResult(err instanceof Error ? err.message : String(err))
      }
    },
  )
}
