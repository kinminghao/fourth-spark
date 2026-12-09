import { existsSync, lstatSync, readFileSync } from "node:fs"
import { extname, isAbsolute, relative, resolve } from "node:path"
import { eq } from "drizzle-orm"
import type { Hono } from "hono"
import { db } from "../../db/index"
import { repos as reposTable, sessions as sessionsTable } from "../../db/schema"
import { workspaceManager } from "../../lib/workspace-manager"

// ---------------------------------------------------------------------------
// Session file preview — previewable extension allowlist
// ---------------------------------------------------------------------------

export const PREVIEWABLE_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".svg",
  ".html",
  ".htm",
  ".md",
  ".txt",
  ".log",
])

export const PREVIEW_MIME_MAP: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".log": "text/plain; charset=utf-8",
}

export const HTML_EXTS = new Set([".html", ".htm"])

export interface SessionFileDiff {
  path: string
  diff: string
  additions: number
  deletions: number
  untracked?: boolean
  truncated?: boolean
  empty?: boolean
}

const MAX_DIFF_LINES = 600
const MAX_DIFF_BYTES = 64 * 1024
const MAX_UNTRACKED_BYTES = 128 * 1024

export function countDiffStats(diff: string): { additions: number; deletions: number } {
  let additions = 0
  let deletions = 0
  for (const line of diff.split("\n")) {
    if (line.startsWith("+") && !line.startsWith("+++")) additions += 1
    else if (line.startsWith("-") && !line.startsWith("---")) deletions += 1
  }
  return { additions, deletions }
}

export function clipDiffOutput(
  raw: string,
  maxLines = MAX_DIFF_LINES,
  maxBytes = MAX_DIFF_BYTES,
): { text: string; truncated: boolean } {
  let text = raw
  let truncated = false
  const lines = text.split("\n")
  if (lines.length > maxLines) {
    text = lines.slice(0, maxLines).join("\n")
    truncated = true
  }
  if (Buffer.byteLength(text, "utf8") > maxBytes) {
    text = Buffer.from(text, "utf8").subarray(0, maxBytes).toString("utf8")
    truncated = true
  }
  return { text, truncated }
}

function runGitReadOnly(args: string[], cwd: string): { ok: boolean; stdout: string } {
  const proc = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" })
  return {
    ok: proc.exitCode === 0,
    stdout: proc.stdout.toString(),
  }
}

export async function resolveSessionWorkspace(sessionId: string) {
  const [session] = await db
    .select({ workspaceId: sessionsTable.workspaceId })
    .from(sessionsTable)
    .where(eq(sessionsTable.id, sessionId))
  if (!session?.workspaceId) return null
  return workspaceManager.get(session.workspaceId)
}

async function resolveDiffRoot(
  repoId: string | undefined,
  sessionId: string,
): Promise<{ cwd: string; baseBranch?: string } | null> {
  const ws = await resolveSessionWorkspace(sessionId)
  if (ws && existsSync(ws.localPath)) {
    return { cwd: ws.localPath, baseBranch: ws.baseBranch }
  }
  if (!repoId) return null
  const [repo] = await db.select({ localPath: reposTable.localPath }).from(reposTable).where(eq(reposTable.id, repoId))
  if (repo?.localPath && existsSync(repo.localPath)) {
    return { cwd: repo.localPath }
  }
  return null
}

export function registerFileRoutes(app: Hono): void {
  app.get("/:id/diff", async (c) => {
    const repoId = c.req.param("repoId")
    const sessionId = c.req.param("id")
    const requestedPath = c.req.query("path")?.trim()
    if (!requestedPath) return c.json({ error: "Query parameter 'path' is required" }, 400)

    const root = await resolveDiffRoot(repoId, sessionId)
    if (!root) return c.json({ error: "Session working directory not found" }, 404)

    const candidateRel = isAbsolute(requestedPath) ? relative(root.cwd, requestedPath) : requestedPath
    const absolutePath = resolve(root.cwd, candidateRel)
    const rel = relative(root.cwd, absolutePath)
    if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
      return c.json({ error: "Path traversal not allowed" }, 403)
    }

    if (existsSync(absolutePath)) {
      try {
        if (lstatSync(absolutePath).isSymbolicLink()) {
          return c.json({ error: "Symlinks not allowed" }, 403)
        }
      } catch {
        // ignore
      }
    }

    // 1. Working tree + staged diff against HEAD
    let rawDiff = ""
    const headDiff = runGitReadOnly(["diff", "--no-color", "--unified=3", "HEAD", "--", rel], root.cwd)
    if (headDiff.ok && headDiff.stdout.trim()) {
      rawDiff = headDiff.stdout
    }

    // 2. If clean against HEAD and session has a worktree base branch, diff baseBranch...HEAD
    if (!rawDiff && root.baseBranch) {
      const branchDiff = runGitReadOnly(
        ["diff", "--no-color", "--unified=3", `${root.baseBranch}...HEAD`, "--", rel],
        root.cwd,
      )
      if (branchDiff.ok && branchDiff.stdout.trim()) {
        rawDiff = branchDiff.stdout
      }
    }

    // 3. Untracked new file: synthesize unified diff so newly created files can still be inspected inline
    let untracked = false
    if (!rawDiff && existsSync(absolutePath)) {
      const status = runGitReadOnly(["status", "--porcelain", "--", rel], root.cwd)
      if (status.ok && status.stdout.trimStart().startsWith("??")) {
        try {
          const buf = readFileSync(absolutePath)
          if (buf.length <= MAX_UNTRACKED_BYTES && !buf.includes(0)) {
            const content = buf.toString("utf8")
            const contentLines = content.endsWith("\n") ? content.slice(0, -1).split("\n") : content.split("\n")
            rawDiff = [
              `--- /dev/null`,
              `+++ b/${rel}`,
              `@@ -0,0 +1,${contentLines.length} @@`,
              ...contentLines.map((line) => `+${line}`),
            ].join("\n")
            untracked = true
          }
        } catch {
          // ignore unreadable file
        }
      }
    }

    if (!rawDiff.trim()) {
      const emptyResult: SessionFileDiff = {
        path: rel,
        diff: "",
        additions: 0,
        deletions: 0,
        empty: true,
      }
      return c.json(emptyResult)
    }

    const { additions, deletions } = countDiffStats(rawDiff)
    const { text, truncated } = clipDiffOutput(rawDiff)
    const result: SessionFileDiff = {
      path: rel,
      diff: text,
      additions,
      deletions,
      ...(untracked ? { untracked: true } : {}),
      ...(truncated ? { truncated: true } : {}),
    }
    return c.json(result)
  })
  app.get("/:id/files", async (c) => {
    const sessionId = c.req.param("id")
    const ws = await resolveSessionWorkspace(sessionId)
    if (!ws) return c.json({ error: "Session has no workspace" }, 404)

    const changedFiles = await workspaceManager.getChangedFiles(ws.id)
    const previewable = changedFiles
      .filter((f) => PREVIEWABLE_EXTENSIONS.has(extname(f).toLowerCase()))
      .map((f) => ({ path: f, ext: extname(f).toLowerCase() }))

    return c.json(previewable)
  })

  app.get("/:id/files/:path{.+}", async (c) => {
    const sessionId = c.req.param("id")
    const filePath = c.req.param("path")
    if (!filePath) return c.json({ error: "File path required" }, 400)

    const ws = await resolveSessionWorkspace(sessionId)
    if (!ws) return c.json({ error: "Session has no workspace" }, 404)

    const ext = extname(filePath).toLowerCase()
    if (!PREVIEWABLE_EXTENSIONS.has(ext)) {
      return c.json({ error: "File type not allowed for preview" }, 403)
    }

    const absolutePath = resolve(ws.localPath, filePath)
    const rel = relative(ws.localPath, absolutePath)
    if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
      return c.json({ error: "Path traversal not allowed" }, 403)
    }

    try {
      if (lstatSync(absolutePath).isSymbolicLink()) {
        return c.json({ error: "Symlinks not allowed" }, 403)
      }
    } catch {
      return c.json({ error: "File not found" }, 404)
    }

    const changedFiles = await workspaceManager.getChangedFiles(ws.id)
    if (!changedFiles.includes(rel)) {
      return c.json({ error: "File not in session changeset" }, 403)
    }

    const file = Bun.file(absolutePath)
    if (!(await file.exists())) {
      return c.json({ error: "File not found" }, 404)
    }

    const contentType = PREVIEW_MIME_MAP[ext] || "application/octet-stream"
    const headers: Record<string, string> = {
      "Content-Type": contentType,
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    }

    if (HTML_EXTS.has(ext)) {
      headers["Content-Security-Policy"] = "sandbox"
      headers["Content-Disposition"] = `inline; filename="${rel.split("/").pop()}"`
    }

    return new Response(file, { headers })
  })
}
