import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { extname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { eq } from "drizzle-orm"
import type { Hono } from "hono"
import { db } from "../../db/index"
import { repos as reposTable, sessions as sessionsTable } from "../../db/schema"
import { workspaceManager } from "../../lib/workspace-manager"

// ---------------------------------------------------------------------------
// Session file preview — previewable extension allowlist
// ---------------------------------------------------------------------------

/** Extensions shown in the sidebar changed-files preview panel. */
export const PREVIEWABLE_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".svg",
  ".bmp",
  ".ico",
  ".html",
  ".htm",
  ".pdf",
  ".md",
  ".txt",
  ".log",
])

/** Superset of extensions allowed to be served when linked from reports or HTML assets. */
export const SERVABLE_MIME_MAP: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".bmp": "image/bmp",
  ".ico": "image/x-icon",
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".pdf": "application/pdf",
  ".md": "text/markdown; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".log": "text/plain; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".yaml": "text/plain; charset=utf-8",
  ".yml": "text/plain; charset=utf-8",
  ".toml": "text/plain; charset=utf-8",
  ".ts": "text/plain; charset=utf-8",
  ".tsx": "text/plain; charset=utf-8",
  ".jsx": "text/plain; charset=utf-8",
  ".py": "text/plain; charset=utf-8",
  ".sh": "text/plain; charset=utf-8",
  ".sql": "text/plain; charset=utf-8",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
}

export const PREVIEW_MIME_MAP: Record<string, string> = SERVABLE_MIME_MAP

export const HTML_EXTS = new Set([".html", ".htm"])
export const SVG_EXTS = new Set([".svg"])
export const PDF_EXTS = new Set([".pdf"])

const SENSITIVE_PATH_SEGMENTS = new Set([
  ".git",
  ".ssh",
  ".gnupg",
  ".gpg",
  ".aws",
  ".azure",
  ".kube",
  ".docker",
  ".password-store",
  ".credentials",
  ".secrets",
])

export function isSensitivePath(filePath: string): boolean {
  const segments = filePath.split(/[/\\]+/).filter(Boolean)
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]
    const lower = seg.toLowerCase()
    if (SENSITIVE_PATH_SEGMENTS.has(lower)) return true
    if (i === segments.length - 1 && (lower === ".env" || lower.startsWith(".env."))) {
      return true
    }
  }
  return false
}

export function isServableExtension(ext: string): boolean {
  return Object.hasOwn(SERVABLE_MIME_MAP, ext.toLowerCase())
}

function isInsideRoot(root: string, candidate: string): boolean {
  const rel = relative(root, candidate)
  return Boolean(rel) && !rel.startsWith("..") && !isAbsolute(rel)
}

export interface ResolvedPreviewFile {
  absolutePath: string
  relPath: string
  rootPath: string
  ext: string
  isPrimaryRoot: boolean
}

/**
 * Resolve a requested relative or absolute file path against an ordered list of
 * allowed root directories. Enforces extension allowlist, sensitive path blocklist,
 * symlink rejection, and realpath containment.
 */
export function resolveAllowedFilePath(
  requestedPath: string,
  roots: ReadonlyArray<{ path: string; isPrimary: boolean }>,
): { ok: true; file: ResolvedPreviewFile } | { ok: false; status: 400 | 403 | 404; error: string } {
  const trimmed = requestedPath.trim()
  if (!trimmed) {
    return { ok: false, status: 400, error: "File path required" }
  }

  const ext = extname(trimmed).toLowerCase()
  if (!isServableExtension(ext)) {
    return { ok: false, status: 403, error: "File type not allowed for preview" }
  }

  if (isSensitivePath(trimmed)) {
    return { ok: false, status: 403, error: "Access to sensitive path not allowed" }
  }

  const requestedIsAbs = isAbsolute(trimmed)
  let sawTraversal = false
  let sawSymlink = false

  for (const root of roots) {
    if (!root.path || !existsSync(root.path)) continue
    let realRoot: string
    try {
      realRoot = realpathSync(root.path)
    } catch {
      continue
    }

    let candidateAbs: string
    if (requestedIsAbs) {
      candidateAbs = resolve(trimmed)
      // Match against either raw root path or realRoot (handles macOS /var -> /private/var)
      const inRaw = isInsideRoot(resolve(root.path), candidateAbs)
      const inReal = isInsideRoot(realRoot, candidateAbs)
      if (!inRaw && !inReal) {
        continue
      }
    } else {
      candidateAbs = resolve(root.path, trimmed)
      if (!isInsideRoot(resolve(root.path), candidateAbs)) {
        sawTraversal = true
        continue
      }
    }

    if (!existsSync(candidateAbs)) continue

    let stat: ReturnType<typeof lstatSync>
    try {
      stat = lstatSync(candidateAbs)
    } catch {
      continue
    }

    if (stat.isSymbolicLink()) {
      sawSymlink = true
      continue
    }
    if (!stat.isFile()) {
      continue
    }

    // Ensure parent directories didn't escape the allowed root via symlink
    let realFile: string
    try {
      realFile = realpathSync(candidateAbs)
    } catch {
      continue
    }
    if (!isInsideRoot(realRoot, realFile)) {
      sawSymlink = true
      continue
    }

    const relPath = relative(realRoot, realFile).split(sep).join("/")
    if (isSensitivePath(relPath)) {
      return { ok: false, status: 403, error: "Access to sensitive path not allowed" }
    }

    return {
      ok: true,
      file: {
        absolutePath: realFile,
        relPath,
        rootPath: realRoot,
        ext,
        isPrimaryRoot: root.isPrimary,
      },
    }
  }

  if (sawSymlink) {
    return { ok: false, status: 403, error: "Symlinks not allowed" }
  }
  if (sawTraversal) {
    return { ok: false, status: 403, error: "Path traversal not allowed" }
  }
  if (requestedIsAbs) {
    return { ok: false, status: 403, error: "Path outside allowed directories or not found" }
  }
  return { ok: false, status: 404, error: "File not found" }
}

export function encodeFileRoutePath(relPath: string): string {
  return relPath
    .split("/")
    .filter(Boolean)
    .map((segment) => encodeURIComponent(segment))
    .join("/")
}

export function buildPreviewHeaders(ext: string, relPath: string): Record<string, string> {
  const contentType = SERVABLE_MIME_MAP[ext] || "application/octet-stream"
  const headers: Record<string, string> = {
    "Content-Type": contentType,
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  }

  const fileName = relPath.split("/").pop() || "file"
  const asciiFallback = fileName.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_")
  const encodedName = encodeURIComponent(fileName)

  if (HTML_EXTS.has(ext)) {
    // Opaque origin sandbox: allows interactive scripts/charts & popups while preventing same-origin API/DOM access
    headers["Content-Security-Policy"] = "sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox"
    headers["Content-Disposition"] = `inline; filename="${asciiFallback}"; filename*=UTF-8''${encodedName}`
  } else if (SVG_EXTS.has(ext)) {
    headers["Content-Security-Policy"] = "sandbox"
    headers["Content-Disposition"] = `inline; filename="${asciiFallback}"; filename*=UTF-8''${encodedName}`
  } else if (PDF_EXTS.has(ext)) {
    headers["Content-Disposition"] = `inline; filename="${asciiFallback}"; filename*=UTF-8''${encodedName}`
  }

  return headers
}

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

async function resolvePreviewRoots(
  repoId: string | undefined,
  sessionId: string,
  includeExtendedRoots: boolean,
): Promise<Array<{ path: string; isPrimary: boolean }>> {
  const roots: Array<{ path: string; isPrimary: boolean }> = []
  const seen = new Set<string>()
  const push = (p: string | null | undefined, isPrimary: boolean) => {
    if (!p || !existsSync(p)) return
    const normalized = resolve(p)
    if (seen.has(normalized)) return
    seen.add(normalized)
    roots.push({ path: normalized, isPrimary })
  }

  const ws = await resolveSessionWorkspace(sessionId)
  if (ws) push(ws.localPath, true)

  if (repoId) {
    const [repo] = await db
      .select({ localPath: reposTable.localPath })
      .from(reposTable)
      .where(eq(reposTable.id, repoId))
    push(repo?.localPath, true)
  }

  if (includeExtendedRoots) {
    const allRepos = await db.select({ localPath: reposTable.localPath }).from(reposTable)
    for (const r of allRepos) {
      push(r.localPath, false)
    }
    push(join(homedir(), ".gemini", "antigravity-cli", "brain"), false)
    push(tmpdir(), false)
  }

  return roots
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

  app.get("/:id/file", async (c) => {
    const repoId = c.req.param("repoId")
    const sessionId = c.req.param("id")
    const requestedPath = c.req.query("path")?.trim()
    if (!requestedPath) return c.json({ error: "Query parameter 'path' is required" }, 400)

    const roots = await resolvePreviewRoots(repoId, sessionId, isAbsolute(requestedPath))
    if (roots.length === 0) return c.json({ error: "Session working directory not found" }, 404)

    const resolved = resolveAllowedFilePath(requestedPath, roots)
    if (!resolved.ok) {
      return c.json({ error: resolved.error }, resolved.status)
    }

    // Redirect primary-root HTML to path-based URL so relative subresources (CSS/JS/images) resolve naturally
    if (resolved.file.isPrimaryRoot && HTML_EXTS.has(resolved.file.ext)) {
      const target = c.req.path.replace(/\/file$/, `/files/${encodeFileRoutePath(resolved.file.relPath)}`)
      return c.redirect(target, 302)
    }

    const file = Bun.file(resolved.file.absolutePath)
    if (!(await file.exists())) {
      return c.json({ error: "File not found" }, 404)
    }

    return new Response(file, {
      headers: buildPreviewHeaders(resolved.file.ext, resolved.file.relPath),
    })
  })

  app.get("/:id/files/:path{.+}", async (c) => {
    const repoId = c.req.param("repoId")
    const sessionId = c.req.param("id")
    const rawPath = c.req.param("path")
    if (!rawPath) return c.json({ error: "File path required" }, 400)

    let filePath = rawPath
    try {
      filePath = decodeURIComponent(rawPath)
    } catch {
      // keep rawPath if malformed percent-encoding
    }

    const roots = await resolvePreviewRoots(repoId, sessionId, false)
    if (roots.length === 0) return c.json({ error: "Session working directory not found" }, 404)

    const resolved = resolveAllowedFilePath(filePath, roots)
    if (!resolved.ok) {
      return c.json({ error: resolved.error }, resolved.status)
    }

    const file = Bun.file(resolved.file.absolutePath)
    if (!(await file.exists())) {
      return c.json({ error: "File not found" }, 404)
    }

    return new Response(file, {
      headers: buildPreviewHeaders(resolved.file.ext, resolved.file.relPath),
    })
  })
}
