import {
  closeSync,
  existsSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  statSync,
} from "node:fs"
import { extname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { runGit } from "./git-runner"

// ---------------------------------------------------------------------------
// Sensitive file & directory guardrails
// ---------------------------------------------------------------------------

const SENSITIVE_DIR_SEGMENTS = new Set([
  ".git",
  ".ssh",
  ".aws",
  ".gnupg",
  ".gpg",
  ".kube",
  ".azure",
  ".password-store",
  ".secrets",
  ".credentials",
])

const SENSITIVE_EXACT_FILENAMES = new Set([
  ".env",
  ".npmrc",
  ".netrc",
  ".pypirc",
  ".dockercfg",
  "id_rsa",
  "id_ed25519",
  "id_ecdsa",
  "id_dsa",
  "htpasswd",
  ".htpasswd",
])

const SENSITIVE_EXTENSIONS = new Set([".pem", ".key", ".p12", ".pfx", ".jks", ".keystore"])

const SAFE_ENV_SUFFIX_RE = /^\.env\.(example|sample|template|dist|defaults|schema)$/i
const SENSITIVE_SECRET_FILE_RE = /^(credentials|secrets?)(\..+)?$/i
const SAFE_TEMPLATE_SUFFIX_RE = /\.(example|sample|template|dist|defaults|schema)(\.[^.]+)?$/i

const NOISE_DIRS = new Set([".git", "node_modules", ".DS_Store"])

export function isSensitivePath(relPath: string): boolean {
  const normalized = relPath.replace(/\\/g, "/").replace(/^\/+/, "")
  if (!normalized) return false

  const segments = normalized.split("/").filter(Boolean)
  for (const seg of segments) {
    if (SENSITIVE_DIR_SEGMENTS.has(seg.toLowerCase())) return true
  }

  const base = segments[segments.length - 1] ?? ""
  const lower = base.toLowerCase()

  if (SENSITIVE_EXACT_FILENAMES.has(lower)) return true
  if (lower.startsWith(".env.") && !SAFE_ENV_SUFFIX_RE.test(lower)) return true

  const ext = extname(lower)
  if (SENSITIVE_EXTENSIONS.has(ext)) return true

  if (SENSITIVE_SECRET_FILE_RE.test(lower) && !SAFE_TEMPLATE_SUFFIX_RE.test(lower)) {
    return true
  }

  return false
}

// ---------------------------------------------------------------------------
// Safe path resolution inside a registered repository
// ---------------------------------------------------------------------------

export function resolveSafeRepoPath(repoRoot: string, inputPath?: string): { absPath: string; relPath: string } {
  if (!existsSync(repoRoot)) {
    throw new Error(`Repository directory does not exist on disk: ${repoRoot}`)
  }

  const realRoot = realpathSync(repoRoot)
  const raw = (inputPath ?? "").trim().replace(/\\/g, "/")

  if (!raw || raw === "." || raw === "./") {
    return { absPath: realRoot, relPath: "" }
  }

  if (raw.includes("\0")) {
    throw new Error("Invalid path: contains null byte")
  }

  if (isAbsolute(raw) || /^[a-zA-Z]:/.test(raw)) {
    throw new Error("Path must be relative to the repository root")
  }

  const segments = raw.split("/").filter(Boolean)
  if (segments.some((s) => s === "..")) {
    throw new Error("Path traversal ('..') is not allowed")
  }

  const candidate = resolve(realRoot, raw)
  const relFromRoot = relative(realRoot, candidate)
  if (relFromRoot.startsWith("..") || isAbsolute(relFromRoot)) {
    throw new Error("Path escapes repository root")
  }

  const normalizedRel = relFromRoot.replace(/\\/g, "/")
  if (isSensitivePath(normalizedRel)) {
    throw new Error(`Access denied: "${normalizedRel}" is a protected/sensitive file`)
  }

  if (!existsSync(candidate)) {
    throw new Error(`Path not found in repository: "${normalizedRel}"`)
  }

  // Resolve symlinks and re-verify containment inside realRoot
  const realTarget = realpathSync(candidate)
  if (realTarget !== realRoot && !realTarget.startsWith(`${realRoot}${sep}`)) {
    throw new Error("Symlink escapes repository root")
  }

  const realRel = relative(realRoot, realTarget).replace(/\\/g, "/")
  if (isSensitivePath(realRel)) {
    throw new Error(`Access denied: "${normalizedRel}" points to a protected/sensitive file`)
  }

  return { absPath: realTarget, relPath: normalizedRel }
}

// ---------------------------------------------------------------------------
// File listing
// ---------------------------------------------------------------------------

export interface RepoFileEntry {
  path: string
  type: "file" | "dir"
}

export interface ListRepoFilesOptions {
  path?: string
  query?: string
  maxDepth?: number
  limit?: number
}

export interface ListRepoFilesResult {
  basePath: string
  entries: RepoFileEntry[]
  total: number
  truncated: boolean
}

function collectFilesWalk(
  dirAbs: string,
  realRoot: string,
  currentDepth: number,
  maxDepth: number,
  entries: RepoFileEntry[],
  maxCollect: number,
): void {
  if (entries.length >= maxCollect) return
  let names: string[]
  try {
    names = readdirSync(dirAbs)
  } catch {
    return
  }

  const dirs: Array<{ name: string; abs: string; rel: string }> = []
  const files: Array<{ rel: string }> = []

  for (const name of names) {
    if (NOISE_DIRS.has(name)) continue
    const abs = join(dirAbs, name)
    const rel = relative(realRoot, abs).replace(/\\/g, "/")
    if (isSensitivePath(rel)) continue

    let st: ReturnType<typeof lstatSync>
    try {
      st = lstatSync(abs)
    } catch {
      continue
    }
    if (st.isSymbolicLink()) continue

    if (st.isDirectory()) {
      dirs.push({ name, abs, rel })
    } else if (st.isFile()) {
      files.push({ rel })
    }
  }

  dirs.sort((a, b) => a.name.localeCompare(b.name))
  files.sort((a, b) => a.rel.localeCompare(b.rel))

  for (const d of dirs) {
    if (entries.length >= maxCollect) return
    entries.push({ path: d.rel, type: "dir" })
    if (currentDepth < maxDepth) {
      collectFilesWalk(d.abs, realRoot, currentDepth + 1, maxDepth, entries, maxCollect)
    }
  }
  for (const f of files) {
    if (entries.length >= maxCollect) return
    entries.push({ path: f.rel, type: "file" })
  }
}

function getAllTrackedFiles(localPath: string): string[] | null {
  const res = runGit(["ls-files"], localPath, { timeout: 5_000 })
  if (!res.ok) return null
  if (!res.stdout) return []
  return res.stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => Boolean(line) && !isSensitivePath(line))
}

export function listRepoFiles(localPath: string, opts?: ListRepoFilesOptions): ListRepoFilesResult {
  const limit = Math.min(Math.max(Math.floor(opts?.limit ?? 100), 1), 500)
  const { absPath, relPath } = resolveSafeRepoPath(localPath, opts?.path)

  const st = statSync(absPath)
  if (!st.isDirectory()) {
    return {
      basePath: relPath,
      entries: [{ path: relPath, type: "file" }],
      total: 1,
      truncated: false,
    }
  }

  const query = opts?.query?.trim().toLowerCase() ?? ""

  if (query) {
    const tokens = query.split(/\s+/).filter(Boolean)
    const tracked = getAllTrackedFiles(localPath)
    let allFiles: string[]
    if (tracked !== null) {
      const prefix = relPath ? `${relPath}/` : ""
      allFiles = prefix ? tracked.filter((f) => f.startsWith(prefix)) : tracked
    } else {
      const walked: RepoFileEntry[] = []
      collectFilesWalk(absPath, realpathSync(localPath), 1, 8, walked, 5_000)
      allFiles = walked.filter((e) => e.type === "file").map((e) => e.path)
    }

    const matched: RepoFileEntry[] = []
    for (const filePath of allFiles) {
      const lower = filePath.toLowerCase()
      if (tokens.every((t) => lower.includes(t))) {
        matched.push({ path: filePath, type: "file" })
      }
    }

    const truncated = matched.length > limit
    return {
      basePath: relPath,
      entries: matched.slice(0, limit),
      total: matched.length,
      truncated,
    }
  }

  const maxDepth = Math.min(Math.max(Math.floor(opts?.maxDepth ?? 2), 1), 5)
  const collected: RepoFileEntry[] = []
  collectFilesWalk(absPath, realpathSync(localPath), 1, maxDepth, collected, limit + 1)

  const truncated = collected.length > limit
  return {
    basePath: relPath,
    entries: collected.slice(0, limit),
    total: truncated ? limit : collected.length,
    truncated,
  }
}

// ---------------------------------------------------------------------------
// Safe file reading
// ---------------------------------------------------------------------------

const MAX_READABLE_FILE_BYTES = 5 * 1024 * 1024 // 5 MB safety limit
const MAX_OUTPUT_CHARS = 64 * 1024 // 64 KB response cap
const BINARY_SNIFF_BYTES = 8 * 1024

export interface ReadRepoFileOptions {
  startLine?: number
  maxLines?: number
}

export interface ReadRepoFileResult {
  path: string
  startLine: number
  endLine: number
  totalLines: number
  truncated: boolean
  nextStartLine: number | null
  content: string
}

function isBinaryFile(absPath: string): boolean {
  let fd: number | undefined
  try {
    fd = openSync(absPath, "r")
    const buf = Buffer.alloc(BINARY_SNIFF_BYTES)
    const bytesRead = readSync(fd, buf, 0, BINARY_SNIFF_BYTES, 0)
    for (let i = 0; i < bytesRead; i++) {
      if (buf[i] === 0) return true
    }
    return false
  } catch {
    return false
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {
        // ignore close error
      }
    }
  }
}

export function readRepoFile(localPath: string, filePath: string, opts?: ReadRepoFileOptions): ReadRepoFileResult {
  if (!filePath?.trim()) {
    throw new Error("A relative file path is required")
  }

  const { absPath, relPath } = resolveSafeRepoPath(localPath, filePath)
  const st = statSync(absPath)
  if (!st.isFile()) {
    throw new Error(`"${relPath || "."}" is a directory, not a file. Use list_repo_files to browse directories.`)
  }
  if (st.size > MAX_READABLE_FILE_BYTES) {
    throw new Error(`File "${relPath}" is too large (${st.size} bytes; max ${MAX_READABLE_FILE_BYTES} bytes)`)
  }
  if (isBinaryFile(absPath)) {
    throw new Error(`File "${relPath}" appears to be binary and cannot be read as text`)
  }

  const raw = readFileSync(absPath, "utf-8")
  const allLines = raw.split(/\r?\n/)
  const totalLines = allLines.length

  const startLine = Math.max(1, Math.floor(opts?.startLine ?? 1))
  const maxLines = Math.min(Math.max(Math.floor(opts?.maxLines ?? 250), 1), 500)

  if (startLine > totalLines) {
    return {
      path: relPath,
      startLine,
      endLine: totalLines,
      totalLines,
      truncated: false,
      nextStartLine: null,
      content: "",
    }
  }

  const selected: string[] = []
  let charCount = 0
  let hitCharLimit = false

  for (let i = startLine - 1; i < Math.min(totalLines, startLine - 1 + maxLines); i++) {
    const line = allLines[i] ?? ""
    if (selected.length > 0 && charCount + line.length + 1 > MAX_OUTPUT_CHARS) {
      hitCharLimit = true
      break
    }
    if (line.length > MAX_OUTPUT_CHARS && selected.length === 0) {
      selected.push(`${line.slice(0, MAX_OUTPUT_CHARS)}…`)
      hitCharLimit = true
      break
    }
    selected.push(line)
    charCount += line.length + 1
  }

  const endLine = startLine + selected.length - 1
  const truncated = endLine < totalLines || hitCharLimit
  const nextStartLine = endLine < totalLines ? endLine + 1 : null

  return {
    path: relPath,
    startLine,
    endLine,
    totalLines,
    truncated,
    nextStartLine,
    content: selected.join("\n"),
  }
}

// ---------------------------------------------------------------------------
// Cross-repo code search (via git grep)
// ---------------------------------------------------------------------------

export interface CodeSearchTarget {
  id: string
  name: string
  localPath: string
}

export interface CodeSearchMatch {
  repoId: string
  repoName: string
  filePath: string
  line: number
  text: string
}

export interface SearchRepoCodeOptions {
  fileGlob?: string
  regex?: boolean
  caseSensitive?: boolean
  limit?: number
  maxPerRepo?: number
}

export interface SearchRepoCodeResult {
  query: string
  reposSearched: number
  totalMatches: number
  truncated: boolean
  matches: CodeSearchMatch[]
}

const MAX_MATCH_LINE_CHARS = 300

function isValidFileGlob(glob: string): boolean {
  if (!glob || glob.length > 200) return false
  if (glob.includes("\0") || glob.startsWith("-")) return false
  if (glob.includes("..")) return false
  return true
}

export function searchRepoCode(
  targets: readonly CodeSearchTarget[],
  query: string,
  opts?: SearchRepoCodeOptions,
): SearchRepoCodeResult {
  const trimmedQuery = query.trim()
  if (!trimmedQuery) {
    throw new Error("Search query must be non-empty")
  }

  const limit = Math.min(Math.max(Math.floor(opts?.limit ?? 50), 1), 200)
  const maxPerRepo = Math.min(Math.max(Math.floor(opts?.maxPerRepo ?? 20), 1), limit)
  const fileGlob = opts?.fileGlob?.trim()

  if (fileGlob && !isValidFileGlob(fileGlob)) {
    throw new Error(`Invalid file_glob filter: "${fileGlob}"`)
  }

  const matches: CodeSearchMatch[] = []
  let reposSearched = 0
  let truncated = false

  for (const target of targets) {
    if (!existsSync(target.localPath)) continue
    reposSearched++

    const args = ["grep", "-n", "-I", "--no-color", "--max-count=10"]
    if (!opts?.caseSensitive) args.push("-i")
    args.push(opts?.regex ? "-E" : "-F")
    args.push("-e", trimmedQuery)
    if (fileGlob) {
      args.push("--", fileGlob)
    }

    const res = runGit(args, target.localPath, { timeout: 10_000 })
    if (!res.ok || !res.stdout) continue

    let repoCount = 0
    for (const rawLine of res.stdout.split("\n")) {
      if (!rawLine) continue
      // Format: <filePath>:<lineNumber>:<lineContent>
      const firstColon = rawLine.indexOf(":")
      if (firstColon <= 0) continue
      const secondColon = rawLine.indexOf(":", firstColon + 1)
      if (secondColon <= firstColon + 1) continue

      const filePath = rawLine.slice(0, firstColon)
      if (isSensitivePath(filePath)) continue

      const lineNum = Number.parseInt(rawLine.slice(firstColon + 1, secondColon), 10)
      if (!Number.isFinite(lineNum)) continue

      let text = rawLine.slice(secondColon + 1).trimEnd()
      if (text.length > MAX_MATCH_LINE_CHARS) {
        text = `${text.slice(0, MAX_MATCH_LINE_CHARS)}…`
      }

      if (matches.length >= limit || repoCount >= maxPerRepo) {
        truncated = true
        break
      }

      matches.push({
        repoId: target.id,
        repoName: target.name,
        filePath,
        line: lineNum,
        text,
      })
      repoCount++
    }

    if (matches.length >= limit) {
      truncated = true
      break
    }
  }

  return {
    query: trimmedQuery,
    reposSearched,
    totalMatches: matches.length,
    truncated,
    matches,
  }
}
