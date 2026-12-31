import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs"
import { isAbsolute, join, relative } from "node:path"
import { runGit } from "./git-runner"
import { parseGitUrl } from "./git-url"

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface RepoRecord {
  id: string
  name: string
  gitUrl: string
  localPath: string
  runtimeType: string | null
  status: string
}

export interface RepoSummary {
  exists: boolean
  branch: string | null
  techStack: string[]
  summary: string | null
  hasReadme: boolean
  hasAgentsMd: boolean
  agentsMdFile: string | null
  readmeFile: string | null
}

export interface RepoPackageInfo {
  path: string
  name: string | null
  description: string | null
}

export interface RepoOverview extends RepoSummary {
  topLevelEntries: string[]
  packages: RepoPackageInfo[]
  recentCommits: string[]
  readmeExcerpt: string | null
  agentsMdExcerpt: string | null
}

export interface RepoCatalogEntry {
  id: string
  name: string
  isCurrent: boolean
  localPath: string
  gitUrl: string
  host: string | null
  owner: string | null
  repo: string | null
  branch: string | null
  status: string
  runtimeType: string | null
  techStack: string[]
  summary: string | null
  hasReadme: boolean
  hasAgentsMd: boolean
}

// ---------------------------------------------------------------------------
// Cache
// ---------------------------------------------------------------------------

const SUMMARY_CACHE_TTL_MS = 30_000
const summaryCache = new Map<string, { expiresAt: number; value: RepoSummary }>()

export function clearRepoDiscoveryCache(): void {
  summaryCache.clear()
}

// ---------------------------------------------------------------------------
// Text / Markdown helpers
// ---------------------------------------------------------------------------

const MAX_SUMMARY_LENGTH = 200
const MAX_DOC_EXCERPT_CHARS = 3_000
const MAX_READ_BYTES = 64 * 1024

function isInsideRepoRoot(repoRoot: string, filePath: string): string | null {
  try {
    const realRoot = realpathSync(repoRoot)
    const realTarget = realpathSync(filePath)
    const rel = relative(realRoot, realTarget)
    if (rel.startsWith("..") || isAbsolute(rel)) return null
    return realTarget
  } catch {
    return null
  }
}

function safeReadHead(filePath: string, repoRoot: string, maxBytes = MAX_READ_BYTES): string | null {
  try {
    const realTarget = isInsideRepoRoot(repoRoot, filePath)
    if (!realTarget) return null
    const stat = statSync(realTarget)
    if (!stat.isFile()) return null
    const raw = readFileSync(realTarget, "utf-8")
    return raw.length > maxBytes ? raw.slice(0, maxBytes) : raw
  } catch {
    return null
  }
}

function cleanInlineMarkdown(text: string): string {
  return text
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "") // inline images
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1") // markdown links → label
    .replace(/`([^`]+)`/g, "$1") // inline code
    .replace(/\*\*([^*]+)\*\*/g, "$1") // bold
    .replace(/__([^_]+)__/g, "$1")
    .replace(/\*([^*]+)\*/g, "$1") // italic
    .replace(/<\/?[^>]+>/g, "") // inline HTML tags
    .replace(/\s+/g, " ")
    .trim()
}

function isSkippableMarkdownLine(trimmed: string): boolean {
  if (!trimmed) return true
  if (/^#{1,6}\s/.test(trimmed)) return true // heading
  if (/^([-*_])\1{2,}$/.test(trimmed)) return true // horizontal rule
  if (/^\|/.test(trimmed)) return true // markdown table
  if (/^!\[/.test(trimmed) || /^\[!\[/.test(trimmed)) return true // badge / image line
  if (/^<[^>]+>$/.test(trimmed)) return true // standalone HTML tag (e.g. <div align="center">, <p>, <img .../>)
  if (/^<img\b/i.test(trimmed) || /^<a\b.*<img\b/i.test(trimmed)) return true // HTML badge
  if (/^<!--.*-->$/.test(trimmed)) return true
  return false
}

/**
 * Extract the first concise prose paragraph from a Markdown document (README / AGENTS.md),
 * skipping frontmatter, headings, badges, HTML blocks, tables, and fenced code blocks.
 */
export function extractFirstProseParagraph(markdown: string, maxLength = MAX_SUMMARY_LENGTH): string | null {
  if (!markdown) return null

  // Strip YAML frontmatter if present
  let content = markdown.replace(/^\uFEFF/, "")
  if (content.startsWith("---\n") || content.startsWith("---\r\n")) {
    const endIdx = content.indexOf("\n---", 3)
    if (endIdx !== -1) {
      content = content.slice(endIdx + 4)
    }
  }

  // Strip multi-line HTML comments
  content = content.replace(/<!--[\s\S]*?-->/g, "")

  const lines = content.split(/\r?\n/)
  let inCodeFence = false
  const collected: string[] = []
  let blockquoteFallback: string | null = null

  for (const rawLine of lines) {
    const trimmed = rawLine.trim()

    if (/^(`{3,}|~{3,})/.test(trimmed)) {
      inCodeFence = !inCodeFence
      if (collected.length > 0) break
      continue
    }
    if (inCodeFence) continue

    // Blockquote lines (e.g. `> A multi-repo AI agent orchestrator`) can be a tagline fallback
    if (trimmed.startsWith(">")) {
      if (collected.length > 0) break
      const quoteBody = cleanInlineMarkdown(trimmed.replace(/^>+\s*/, ""))
      if (quoteBody.length >= 6 && !blockquoteFallback) {
        blockquoteFallback = quoteBody
      }
      continue
    }

    if (isSkippableMarkdownLine(trimmed)) {
      if (collected.length > 0) break
      continue
    }

    // Bullet list items before any prose: skip if we haven't started collecting, or stop if we have
    if (/^[-*+]\s+/.test(trimmed) || /^\d+\.\s+/.test(trimmed)) {
      if (collected.length > 0) break
      continue
    }

    const cleaned = cleanInlineMarkdown(trimmed)
    if (!cleaned) {
      if (collected.length > 0) break
      continue
    }

    collected.push(cleaned)
    if (collected.join(" ").length >= maxLength) break
  }

  const result = collected.length > 0 ? collected.join(" ") : blockquoteFallback
  if (!result) return null
  if (result.length <= maxLength) return result
  return `${result.slice(0, maxLength - 1).trimEnd()}…`
}

function truncateExcerpt(content: string | null, maxChars = MAX_DOC_EXCERPT_CHARS): string | null {
  if (!content) return null
  const trimmed = content.trim()
  if (!trimmed) return null
  if (trimmed.length <= maxChars) return trimmed
  return `${trimmed.slice(0, maxChars).trimEnd()}\n\n... (truncated, ${trimmed.length} chars total)`
}

// ---------------------------------------------------------------------------
// Manifest & tech stack detection
// ---------------------------------------------------------------------------

const README_CANDIDATES = ["README.md", "README.zh-CN.md", "README.zh.md", "readme.md", "README.txt", "README"]
const AGENTS_MD_CANDIDATES = ["AGENTS.md", "CLAUDE.md", ".claude/CLAUDE.md"]

const FRAMEWORK_DEPS: ReadonlyArray<[string, string]> = [
  ["typescript", "TypeScript"],
  ["react", "React"],
  ["next", "Next.js"],
  ["vue", "Vue"],
  ["nuxt", "Nuxt"],
  ["svelte", "Svelte"],
  ["vite", "Vite"],
  ["hono", "Hono"],
  ["express", "Express"],
  ["fastify", "Fastify"],
  ["@nestjs/core", "NestJS"],
  ["tailwindcss", "Tailwind CSS"],
  ["drizzle-orm", "Drizzle"],
  ["prisma", "Prisma"],
  ["electron", "Electron"],
  ["@capacitor/core", "Capacitor"],
]

interface PackageJsonLite {
  name?: string
  description?: string
  workspaces?: unknown
  dependencies?: Record<string, string>
  devDependencies?: Record<string, string>
}

function readPackageJson(dir: string, repoRoot = dir): PackageJsonLite | null {
  const raw = safeReadHead(join(dir, "package.json"), repoRoot, 32 * 1024)
  if (!raw) return null
  try {
    return JSON.parse(raw) as PackageJsonLite
  } catch {
    return null
  }
}

function readTomlDescription(filePath: string, repoRoot: string): string | null {
  const raw = safeReadHead(filePath, repoRoot, 16 * 1024)
  if (!raw) return null
  const match = raw.match(/^\s*description\s*=\s*"([^"\n]+)"/m)
  const desc = match?.[1]?.trim()
  return desc && desc.length >= 3 ? desc : null
}

function findFirstExisting(localPath: string, candidates: readonly string[]): string | null {
  for (const name of candidates) {
    if (existsSync(join(localPath, name))) return name
  }
  return null
}

const MONOREPO_DIRS = ["packages", "apps", "services"]

function discoverSubPackages(localPath: string): RepoPackageInfo[] {
  const result: RepoPackageInfo[] = []
  for (const container of MONOREPO_DIRS) {
    const containerPath = join(localPath, container)
    if (!existsSync(containerPath)) continue
    let entries: string[]
    try {
      entries = readdirSync(containerPath)
    } catch {
      continue
    }
    for (const entry of entries.sort()) {
      if (entry.startsWith(".")) continue
      const full = join(containerPath, entry)
      try {
        if (!statSync(full).isDirectory()) continue
      } catch {
        continue
      }
      const pkg = readPackageJson(full, localPath)
      result.push({
        path: `${container}/${entry}`,
        name: typeof pkg?.name === "string" ? pkg.name : null,
        description: typeof pkg?.description === "string" && pkg.description.trim() ? pkg.description.trim() : null,
      })
      if (result.length >= 20) return result
    }
  }
  return result
}

function detectTechStack(localPath: string, rootPkg: PackageJsonLite | null): string[] {
  const stack = new Set<string>()

  if (rootPkg) {
    if (existsSync(join(localPath, "bun.lock")) || existsSync(join(localPath, "bun.lockb"))) {
      stack.add("Bun")
    } else if (existsSync(join(localPath, "pnpm-lock.yaml"))) {
      stack.add("Node.js/pnpm")
    } else if (existsSync(join(localPath, "yarn.lock"))) {
      stack.add("Node.js/Yarn")
    } else {
      stack.add("Node.js")
    }

    const collectDeps = (pkg: PackageJsonLite | null) => {
      if (!pkg) return
      const deps = { ...pkg.dependencies, ...pkg.devDependencies }
      for (const [depName, label] of FRAMEWORK_DEPS) {
        if (depName in deps) stack.add(label)
      }
    }

    collectDeps(rootPkg)

    // For monorepos, inspect up to 8 direct workspace packages for frameworks
    if (rootPkg.workspaces || existsSync(join(localPath, "packages")) || existsSync(join(localPath, "apps"))) {
      for (const sub of discoverSubPackages(localPath).slice(0, 8)) {
        collectDeps(readPackageJson(join(localPath, sub.path), localPath))
      }
    }
  }

  if (existsSync(join(localPath, "tsconfig.json"))) stack.add("TypeScript")
  if (existsSync(join(localPath, "go.mod"))) stack.add("Go")
  if (existsSync(join(localPath, "pyproject.toml")) || existsSync(join(localPath, "requirements.txt"))) {
    stack.add("Python")
  }
  if (existsSync(join(localPath, "Cargo.toml"))) stack.add("Rust")
  if (
    existsSync(join(localPath, "pom.xml")) ||
    existsSync(join(localPath, "build.gradle")) ||
    existsSync(join(localPath, "build.gradle.kts"))
  ) {
    stack.add("Java/JVM")
  }
  if (existsSync(join(localPath, "Gemfile"))) stack.add("Ruby")
  if (existsSync(join(localPath, "composer.json"))) stack.add("PHP")
  if (existsSync(join(localPath, "Package.swift"))) stack.add("Swift")
  if (
    existsSync(join(localPath, "Dockerfile")) ||
    existsSync(join(localPath, "docker-compose.yml")) ||
    existsSync(join(localPath, "compose.yml"))
  ) {
    stack.add("Docker")
  }

  return [...stack].slice(0, 10)
}

function getRepoBranch(localPath: string): string | null {
  const res = runGit(["rev-parse", "--abbrev-ref", "HEAD"], localPath, { timeout: 3_000 })
  return res.ok && res.stdout ? res.stdout : null
}

function getRecentCommits(localPath: string, count = 5): string[] {
  const res = runGit(["log", `-n`, String(count), "--format=%h %ad %s", "--date=short"], localPath, { timeout: 3_000 })
  if (!res.ok || !res.stdout) return []
  return res.stdout
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
}

const IGNORED_TOP_LEVEL = new Set([".git", "node_modules", ".DS_Store", ".env", ".env.local"])

function listTopLevelEntries(localPath: string, limit = 60): string[] {
  let names: string[]
  try {
    names = readdirSync(localPath)
  } catch {
    return []
  }

  const dirs: string[] = []
  const files: string[] = []
  for (const name of names) {
    if (IGNORED_TOP_LEVEL.has(name)) continue
    if (name.startsWith(".env.") && !/^\.env\.(example|sample|template|dist|defaults)$/i.test(name)) continue
    try {
      const st = statSync(join(localPath, name))
      if (st.isDirectory()) dirs.push(`${name}/`)
      else files.push(name)
    } catch {
      // skip unreadable entry
    }
  }
  dirs.sort()
  files.sort()
  return [...dirs, ...files].slice(0, limit)
}

// ---------------------------------------------------------------------------
// Public extractors
// ---------------------------------------------------------------------------

export function extractRepoSummary(localPath: string, opts?: { bypassCache?: boolean }): RepoSummary {
  const now = Date.now()
  if (!opts?.bypassCache) {
    const cached = summaryCache.get(localPath)
    if (cached && cached.expiresAt > now) {
      return cached.value
    }
  }

  if (!existsSync(localPath)) {
    const missing: RepoSummary = {
      exists: false,
      branch: null,
      techStack: [],
      summary: null,
      hasReadme: false,
      hasAgentsMd: false,
      agentsMdFile: null,
      readmeFile: null,
    }
    return missing
  }

  const rootPkg = readPackageJson(localPath)
  const readmeFile = findFirstExisting(localPath, README_CANDIDATES)
  const agentsMdFile = findFirstExisting(localPath, AGENTS_MD_CANDIDATES)
  const techStack = detectTechStack(localPath, rootPkg)
  const branch = getRepoBranch(localPath)

  // Summary extraction priority:
  // 1. package.json description
  // 2. README first prose paragraph
  // 3. AGENTS.md / CLAUDE.md first prose paragraph
  // 4. Cargo.toml / pyproject.toml description
  let summary: string | null = null
  if (typeof rootPkg?.description === "string" && rootPkg.description.trim().length >= 3) {
    summary = rootPkg.description.trim().slice(0, MAX_SUMMARY_LENGTH)
  }
  if (!summary && readmeFile) {
    const readmeText = safeReadHead(join(localPath, readmeFile), localPath, 32 * 1024)
    if (readmeText) summary = extractFirstProseParagraph(readmeText)
  }
  if (!summary && agentsMdFile) {
    const agentsText = safeReadHead(join(localPath, agentsMdFile), localPath, 32 * 1024)
    if (agentsText) summary = extractFirstProseParagraph(agentsText)
  }
  if (!summary && existsSync(join(localPath, "Cargo.toml"))) {
    summary = readTomlDescription(join(localPath, "Cargo.toml"), localPath)
  }
  if (!summary && existsSync(join(localPath, "pyproject.toml"))) {
    summary = readTomlDescription(join(localPath, "pyproject.toml"), localPath)
  }

  const value: RepoSummary = {
    exists: true,
    branch,
    techStack,
    summary,
    hasReadme: Boolean(readmeFile),
    hasAgentsMd: Boolean(agentsMdFile),
    agentsMdFile,
    readmeFile,
  }

  summaryCache.set(localPath, { expiresAt: now + SUMMARY_CACHE_TTL_MS, value })
  return value
}

export function extractRepoOverview(localPath: string): RepoOverview {
  const base = extractRepoSummary(localPath)
  if (!base.exists) {
    return {
      ...base,
      topLevelEntries: [],
      packages: [],
      recentCommits: [],
      readmeExcerpt: null,
      agentsMdExcerpt: null,
    }
  }

  const readmeExcerpt = base.readmeFile
    ? truncateExcerpt(safeReadHead(join(localPath, base.readmeFile), localPath, MAX_READ_BYTES))
    : null
  const agentsMdExcerpt = base.agentsMdFile
    ? truncateExcerpt(safeReadHead(join(localPath, base.agentsMdFile), localPath, MAX_READ_BYTES))
    : null

  return {
    ...base,
    topLevelEntries: listTopLevelEntries(localPath),
    packages: discoverSubPackages(localPath),
    recentCommits: getRecentCommits(localPath, 5),
    readmeExcerpt,
    agentsMdExcerpt,
  }
}

export function buildRepoCatalog(records: readonly RepoRecord[], currentRepoId: string): RepoCatalogEntry[] {
  return records.map((r) => {
    const remote = parseGitUrl(r.gitUrl)
    const info = extractRepoSummary(r.localPath)
    return {
      id: r.id,
      name: r.name,
      isCurrent: r.id === currentRepoId,
      localPath: r.localPath,
      gitUrl: r.gitUrl,
      host: remote?.host ?? null,
      owner: remote?.owner ?? null,
      repo: remote?.repo ?? null,
      branch: info.branch,
      status: r.status,
      runtimeType: r.runtimeType,
      techStack: info.techStack,
      summary: info.summary,
      hasReadme: info.hasReadme,
      hasAgentsMd: info.hasAgentsMd,
    }
  })
}

// ---------------------------------------------------------------------------
// Dynamic MCP Server Instructions
// ---------------------------------------------------------------------------

const MAX_REPOS_IN_INSTRUCTIONS = 30
const MAX_NODES_IN_INSTRUCTIONS = 12

export interface ClusterNodeInstructionSummary {
  peerId: string
  peerName: string
  isLocal: boolean
  platform: string
  tags: readonly string[]
  description: string
  runtimes: readonly string[]
  runningCount: number
  runtimeHealth?: Readonly<
    Record<
      string,
      {
        health?: string
        installed?: boolean
        enabled?: boolean
      }
    >
  >
  repos: ReadonlyArray<{ name: string }>
}

export interface DomainGroupCount {
  domain: string
  count: number
}

export interface CommanderFleetSummary {
  totalLogicalRepos: number
  domainCounts: readonly DomainGroupCount[]
}

export interface AgentInstructionSummary {
  id: string
  name: string
  description: string
  role: string
  isDefault?: boolean
  runtimeType?: string | null
  model?: string | null
  mode?: string | null
  runtimeConfigs?: Record<
    string,
    { baseAgent?: string | null; model?: string | null; variant?: string | null; mode?: string | null } | undefined
  > | null
  repoId?: string | null
  memoryEnabled?: boolean
  activeMemoryCount?: number
  fragmentNames?: readonly string[]
  hasSystemPrompt?: boolean
  systemPromptPreview?: string | null
}

export interface BuildMcpInstructionsOptions {
  isCommander?: boolean
  fleetSummary?: CommanderFleetSummary
  collaboratorAgents?: readonly AgentInstructionSummary[]
}

const MAX_AGENTS_IN_INSTRUCTIONS = 12

function formatCollaboratorAgentLine(agent: AgentInstructionSummary): string {
  const tags: string[] = []
  if (agent.isDefault) tags.push("default")
  tags.push(`runtime: ${agent.runtimeType || "auto"}`)

  const configuredRuntimes = agent.runtimeConfigs ? Object.entries(agent.runtimeConfigs) : []
  const activeCfg = agent.runtimeType ? agent.runtimeConfigs?.[agent.runtimeType] : undefined
  const model = activeCfg?.model || agent.model
  const mode = activeCfg?.mode || agent.mode
  if (model) tags.push(`model: ${model}`)
  if (mode) tags.push(`mode: ${mode}`)
  if (!agent.runtimeType && configuredRuntimes.length > 0) {
    tags.push(`profiles: ${configuredRuntimes.map(([rt]) => rt).join("/")}`)
  }
  if (agent.fragmentNames && agent.fragmentNames.length > 0) {
    const shownFrags = agent.fragmentNames.slice(0, 3).join(", ")
    const suffix = agent.fragmentNames.length > 3 ? ` +${agent.fragmentNames.length - 3}` : ""
    tags.push(`fragments: ${shownFrags}${suffix}`)
  }
  if (agent.memoryEnabled) {
    const count = agent.activeMemoryCount ?? 0
    tags.push(count > 0 ? `memory: ${count}` : "memory: on")
  }
  if (agent.repoId) tags.push(`repo: ${agent.repoId}`)

  const rawDetail = agent.description?.trim() || agent.systemPromptPreview?.trim() || ""
  const compactDetail = rawDetail.replace(/\s+/g, " ")
  const detail =
    compactDetail.length > 90 ? ` — ${compactDetail.slice(0, 89)}…` : compactDetail ? ` — ${compactDetail}` : ""

  return `- **${agent.name}** (\`${agent.id}\`) [${tags.join(" | ")}]${detail}`
}

function buildCollaboratorAgentLines(collaboratorAgents?: readonly AgentInstructionSummary[]): string[] {
  if (!collaboratorAgents || collaboratorAgents.length === 0) return []
  const workers = collaboratorAgents.filter((a) => a.role !== "commander")
  if (workers.length === 0) return []

  const shown = workers.slice(0, MAX_AGENTS_IN_INSTRUCTIONS)
  const lines = [
    "",
    `Collaborator Worker Agents (${workers.length} available — pass \`agent\` in \`dispatch_task\` to choose a specialist; omit \`agent\` to auto-assign the default worker \`system-default\`; call \`list_agents\` for full prompts & runtime configs):`,
    ...shown.map(formatCollaboratorAgentLine),
  ]
  if (workers.length > MAX_AGENTS_IN_INSTRUCTIONS) {
    lines.push(
      `- ... and ${workers.length - MAX_AGENTS_IN_INSTRUCTIONS} more worker agents. Call \`list_agents\` for the complete roster.`,
    )
  }
  return lines
}

export function buildCommanderFleetSummary(
  profiles: ReadonlyArray<{ domainGroup?: string | null }>,
): CommanderFleetSummary {
  const counts = new Map<string, number>()
  for (const p of profiles) {
    const raw = p.domainGroup?.trim()
    const key = raw && raw.length > 0 ? raw : "uncategorized"
    counts.set(key, (counts.get(key) ?? 0) + 1)
  }

  const domainCounts: DomainGroupCount[] = [...counts.entries()]
    .map(([domain, count]) => ({ domain, count }))
    .sort((a, b) => {
      const aUncat = a.domain === "uncategorized" || a.domain === "未分类"
      const bUncat = b.domain === "uncategorized" || b.domain === "未分类"
      if (aUncat !== bUncat) return aUncat ? 1 : -1
      if (b.count !== a.count) return b.count - a.count
      return a.domain.localeCompare(b.domain)
    })

  return {
    totalLogicalRepos: profiles.length,
    domainCounts,
  }
}

function countHealthyRuntimes(node: ClusterNodeInstructionSummary): number {
  if (node.runtimeHealth && Object.keys(node.runtimeHealth).length > 0) {
    let healthy = 0
    for (const entry of Object.values(node.runtimeHealth)) {
      if (entry.installed === false || entry.enabled === false) continue
      if (entry.health === "healthy") healthy += 1
    }
    return healthy
  }
  return node.runtimes.length
}

function formatDomainLabel(domain: string): string {
  return domain === "uncategorized" ? "未分类" : domain
}

function buildCommanderLayer0Instructions(
  catalog: readonly RepoCatalogEntry[],
  clusterNodes?: readonly ClusterNodeInstructionSummary[],
  fleetSummary?: CommanderFleetSummary,
  collaboratorAgents?: readonly AgentInstructionSummary[],
): string {
  const fallbackLogicalTotal = (() => {
    if (clusterNodes && clusterNodes.length > 0) {
      const uniqueNames = new Set<string>()
      for (const r of catalog) uniqueNames.add(r.name.toLowerCase())
      for (const n of clusterNodes) {
        for (const r of n.repos) uniqueNames.add(r.name.toLowerCase())
      }
      if (uniqueNames.size > 0) return uniqueNames.size
    }
    return catalog.length
  })()

  const totalLogicalRepos = fleetSummary?.totalLogicalRepos ?? fallbackLogicalTotal
  const domainPart =
    fleetSummary && fleetSummary.domainCounts.length > 0
      ? ` | Domains: ${fleetSummary.domainCounts.map((d) => `${formatDomainLabel(d.domain)}(${d.count})`).join(" · ")}`
      : ""

  const nodeLine =
    clusterNodes && clusterNodes.length > 0
      ? `- Online nodes (${clusterNodes.length}): ${clusterNodes
          .slice(0, MAX_NODES_IN_INSTRUCTIONS)
          .map((n) => `${n.peerName}${n.isLocal ? "[local]" : ""}(${n.platform}, ${countHealthyRuntimes(n)} healthy)`)
          .join(" · ")}`
      : "- Online nodes: call `list_cluster_nodes` to inspect live nodes and runtimes."

  return [
    "You are connected to Fourth Spark's workspace MCP server (`fourth-spark-git`).",
    "",
    "Current workspace: **Commander Control Room** (`__commander__` — isolated global orchestration workspace, NOT bound to any single business repository).",
    "Do NOT edit business repository files directly from this workspace. Inspect repos read-only, delegate execution via `dispatch_task` (specifying target `repo`, `risk_level`, `acceptance_criteria`, and `max_rounds`), and surface human checkpoints via `request_human_approval`.",
    "",
    "Fleet Summary (Layer 0):",
    `- Logical repos: ${totalLogicalRepos}${domainPart}`,
    nodeLine,
    "",
    "Progressive Repository Discovery (on-demand — do NOT bulk-fetch unrelated repos):",
    "- Layer 1 (`list_repo_profiles`): compact fleet directory filterable by `query`, `domain`, `env_tag`, `peer`, `status`. Call only when locating target repos or decomposing cross-repo tasks.",
    "- Layer 2 (`get_repo_profile`): full 6-section repo profile (positioning, capabilities, stack/env, relations, verify commands, redlines, human notes, instances). Call before dispatching work or writing `acceptance_criteria`.",
    "- Maintenance: `refresh_repo_profile` (trigger async L0 exploration), `update_repo_profile_notes` (save redlines/domain/notes in protected human fields).",
    ...buildCollaboratorAgentLines(collaboratorAgents),
    "",
    "Tools (call via `call_mcp_tool` on `fourth-spark-git`):",
    "- Inspect (`peer~<peerId>~<repoId>`): `list_repos`, `get_repo_overview`, `list_repo_files`, `read_repo_file`, `search_repo_code`; local workspace search: `search_workspace`.",
    "- Delegate: `list_cluster_nodes`, `list_agents`, `dispatch_task` (`repo,risk_level,acceptance_criteria[<=600c],context_from,wake_mode,use_worktree`; omit `runtime_type`; `auto_wake_parent=true`, end turn, NEVER run `sleep`/poll), `followup_delegated_task` (`new_phase=true` reuses warm L0), `get_delegated_task` (`include_full_output,section`), `list_delegated_tasks`, `respond_delegated_input`, `cancel_delegated_task`.",
    "- Human Gates: `request_human_approval`, `list_pending_approvals`.",
  ].join("\n")
}

export function buildMcpInstructions(
  currentRepoId: string,
  catalog: readonly RepoCatalogEntry[],
  clusterNodes?: readonly ClusterNodeInstructionSummary[],
  opts?: BuildMcpInstructionsOptions,
): string {
  const isCommanderWorkspace = currentRepoId === "__commander__"
  const isCommander = opts?.isCommander || isCommanderWorkspace

  if (isCommanderWorkspace) {
    return buildCommanderLayer0Instructions(catalog, clusterNodes, opts?.fleetSummary, opts?.collaboratorAgents)
  }

  const lines: string[] = [
    "You are connected to Fourth Spark's workspace MCP server (`fourth-spark-git`), which gives you awareness and read/collaboration access across ALL repositories registered in this Fourth Spark instance.",
    "",
  ]

  if (catalog.length === 0) {
    lines.push("No repositories are currently registered. Call `list_repos` to refresh.")
  } else {
    const current = catalog.find((r) => r.id === currentRepoId)
    if (current) {
      lines.push(`Current repository: **${current.name}** (\`${current.localPath}\`)`)
      lines.push("")
    }

    lines.push(`Registered repositories in Fourth Spark (${catalog.length} total):`)
    const shown = catalog.slice(0, MAX_REPOS_IN_INSTRUCTIONS)
    for (const r of shown) {
      const marker = r.isCurrent ? " [CURRENT]" : ""
      const metaParts: string[] = []
      if (r.branch) metaParts.push(`branch: ${r.branch}`)
      if (r.techStack.length > 0) metaParts.push(`stack: ${r.techStack.slice(0, 4).join(", ")}`)
      const metaStr = metaParts.length > 0 ? ` (${metaParts.join(" | ")})` : ""
      const summaryStr = r.summary ? ` — ${r.summary}` : ""
      lines.push(`- **${r.name}**${marker}${metaStr}${summaryStr}`)
      lines.push(`  - path: \`${r.localPath}\` | git: ${r.gitUrl || "N/A"}`)
    }
    if (catalog.length > MAX_REPOS_IN_INSTRUCTIONS) {
      lines.push(
        `- ... and ${catalog.length - MAX_REPOS_IN_INSTRUCTIONS} more repositories. Call \`list_repos\` to see the complete list.`,
      )
    }
  }

  lines.push(
    "",
    "Cross-repository capabilities (no need to ask the user for other project paths):",
    "- Discovery & project concepts: `list_repos`, `get_repo_overview` (returns README/AGENTS.md excerpts, tech stack, directory layout, recent commits, open issue/PR counts), and MCP resources `spark://repos` & `spark://repos/{repo}/overview`.",
    "- Read-only cross-repo inspection (works even when sandboxed to the current repo): `list_repo_files`, `read_repo_file`, `search_repo_code` (grep code across one or all repos), `search_workspace` (search issues, PRs, sessions, files across repos).",
    "- Cross-repo Git platform operations: `get_repo_info`, `list_issues`, `get_issue`, `create_issue`, `update_issue`, `create_comment`, `list_comments`, `list_pull_requests`, `get_pull_request`, `create_pull_request`, `list_pr_comments`, `create_pr_comment`, `merge_pull_request` all default to the current repo and accept an optional `repo` parameter (ID or name) to target a sibling repository.",
    "",
    "Multi-repo & multi-node task delegation (autonomous parallel execution):",
    "- You can decompose work and delegate sub-tasks to other repositories (on this machine or on online peer machines) or specialized Custom Agents using `dispatch_task`.",
    "- Workflow: call `list_cluster_nodes` (and optionally `list_agents`) to see online nodes, capability tags, and repos -> call `dispatch_task` once per independent sub-task (in parallel!, default `auto_wake_parent=true`) -> " +
      (isCommander
        ? "briefly report the dispatched list and end your turn to wait for automatic wake-up once delegated tasks complete (NEVER run `sleep`, timers, or polling loops). Use `list_delegated_tasks` / `get_delegated_task` for one-shot checks, `respond_delegated_input` for child `needs_input` prompts, `followup_delegated_task`, or `cancel_delegated_task` as needed."
        : "for short tasks (<90s) call `wait_for_tasks` (capped at 120s); for longer tasks, report the dispatched list and end your turn to wait for automatic wake-up instead of polling in a loop. Use `list_delegated_tasks` / `get_delegated_task` / `respond_delegated_input` / `followup_delegated_task` / `cancel_delegated_task` as needed."),
    "- Routing: specify `repo` (name, ID, or git URL) and optionally `peer`, `required_tags` (matched against node tags, platform, and runtimes), or `prefer_remote: true` to offload execution to another device. Omit `runtime_type` by default so Fourth Spark routes via the user's configured default runtime and routing policy.",
    "- Contracts & circuit breaking: pass `risk_level` (`L0`–`L3`), `acceptance_criteria` (objective verification checks, each <= 600 chars), `max_rounds` (followup cap, default 3), optional `wake_mode` (`auto` | `batch` | `immediate`), `context_from` (upstream delegation IDs for zero-loss first-hand handoff), and `use_worktree` (fast CoW-hydrated isolated worktree).",
  )

  if (isCommander) {
    lines.push(
      ...buildCollaboratorAgentLines(opts?.collaboratorAgents),
      "",
      "Commander Quick Cheat-Sheet (invoke via `call_mcp_tool` on `fourth-spark-git` — no need to pre-read all schema files):",
      "- `dispatch_task`: `{ title, prompt, repo?, risk_level?, acceptance_criteria?(<=600c/item), context_from?, wake_mode?, use_worktree?, agent?, max_rounds? }`",
      "- `followup_delegated_task`: `{ id, message, new_phase?, risk_level?, title?, acceptance_criteria?, context_from?, wake_mode? }` — prefer `new_phase=true` to promote a warm L0 audit session into L1 coding on the same repo instead of cold-starting a duplicate session.",
      "- `get_delegated_task`: `{ id, include_full_output?, section?, offset?, limit? }` — read archived handoff sections read-only; NEVER follow up a child just to re-fetch truncated text.",
      "- `request_human_approval`: push a structured decision card (gate_type: `plan` | `escalation` | `merge` | `external`, risk_level: `L0`–`L3`, title, 1-minute summary, objective evidence, risks, optional options) to the human's Commander Inbox and pause until they approve or reject.",
      "- `list_pending_approvals`: inspect approval requests and recorded human decisions for this session.",
    )
  }

  if (clusterNodes && clusterNodes.length > 0) {
    lines.push("", `Online cluster nodes (${clusterNodes.length} total):`)
    for (const node of clusterNodes.slice(0, MAX_NODES_IN_INSTRUCTIONS)) {
      const roleTag = node.isLocal ? "[LOCAL]" : "[PEER]"
      const meta: string[] = [node.platform, `load: ${node.runningCount}`]
      if (node.tags.length > 0) meta.push(`tags: ${node.tags.join(", ")}`)
      if (node.runtimes.length > 0) meta.push(`runtimes: ${node.runtimes.join(", ")}`)
      const desc = node.description ? ` — ${node.description}` : ""
      const repoPreview =
        node.repos.length > 0
          ? node.repos
              .slice(0, 8)
              .map((r) => r.name)
              .join(", ") + (node.repos.length > 8 ? ` (+${node.repos.length - 8} more)` : "")
          : "none"
      lines.push(`- **${node.peerName}** ${roleTag} (${meta.join(" | ")})${desc}`)
      lines.push(`  - repos: ${repoPreview}`)
    }
  }

  return lines.join("\n")
}
