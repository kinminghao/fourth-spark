import { randomUUID } from "node:crypto"
import type { CommanderRepoProfileStructured } from "../db/schema"
import { logger } from "../middleware/logger"
import { getCommanderConfig } from "./commander-config-service"
import {
  type CommanderRepoInstance,
  type CommanderRepoProfileView,
  computeCanonicalRepoKey,
  listRepoProfiles,
  matchRepoProfile,
  normalizeStructuredData,
  type PartialCommanderRepoProfileStructured,
  setProfileStatus,
  upsertMachineProfile,
} from "./commander-repo-profile-service"
import { COMMANDER_WORKSPACE_ID, CommanderError } from "./commander-service"
import {
  type ClusterNodeInfo,
  cancelDelegatedTask,
  dispatchDelegatedTask,
  listClusterNodes,
  waitForDelegations,
} from "./delegation-service"
import { resolveStaticNodeRuntimeHealth } from "./runtime-health"

export const DEFAULT_MAX_CONCURRENCY_PER_NODE = 4
export const MAX_REFRESH_JOB_HISTORY = 50
export const DEFAULT_EXPLORATION_WAIT_TIMEOUT_MS = 600_000
export const DEFAULT_EXPLORATION_WAIT_POLL_MS = 2_500

export type ProfileRefreshMode = "single" | "missing" | "stale" | "all"
export type RefreshJobStatus = "running" | "completed" | "failed"
export type RefreshJobItemStatus = "queued" | "running" | "succeeded" | "failed" | "skipped"

export interface StartProfileRefreshInput {
  mode?: ProfileRefreshMode
  repo?: string
  force?: boolean
}

export interface RefreshJobItem {
  repoKey: string
  displayName: string
  targetPeerId: string | null
  targetPeerName: string | null
  targetRepoId: string | null
  status: RefreshJobItemStatus
  delegationId: string | null
  error: string | null
  startedAt: number | null
  finishedAt: number | null
}

export interface RefreshJobSnapshot {
  id: string
  mode: ProfileRefreshMode
  status: RefreshJobStatus
  total: number
  completed: number
  succeeded: number
  failed: number
  skipped: number
  items: RefreshJobItem[]
  startedAt: number
  finishedAt: number | null
}

export interface ParsedRepoProfileExploration {
  profileMarkdown: string
  domainGroup?: string
  summaryOneLiner: string | null
  analyzedBranch: string | null
  analyzedCommitSha: string | null
  structuredData: CommanderRepoProfileStructured
  source: "json+markdown" | "markdown_fallback"
}

export type ParseRepoProfileExplorationResult =
  | { ok: true; data: ParsedRepoProfileExploration }
  | { ok: false; error: string }

export interface CommanderProfileExplorerDeps {
  listRepoProfiles?: typeof listRepoProfiles
  listClusterNodes?: typeof listClusterNodes
  getCommanderConfig?: typeof getCommanderConfig
  setProfileStatus?: typeof setProfileStatus
  upsertMachineProfile?: typeof upsertMachineProfile
  dispatchDelegatedTask?: typeof dispatchDelegatedTask
  waitForDelegations?: typeof waitForDelegations
  cancelDelegatedTask?: typeof cancelDelegatedTask
  now?: () => number
  waitTimeoutMs?: number
  waitPollMs?: number
  maxJobHistory?: number
}

// ---------------------------------------------------------------------------
// 1. Built-in L0 Exploration Prompt Template
// ---------------------------------------------------------------------------

export function buildRepoProfileExplorationPrompt(
  repoName: string,
  options?: { gitUrl?: string | null; repoKey?: string | null },
): string {
  const safeName = repoName.trim() || "target-repo"
  const metaLines: string[] = [`目标仓库：\`${safeName}\``]
  if (options?.repoKey?.trim()) metaLines.push(`逻辑标识：\`${options.repoKey.trim()}\``)
  if (options?.gitUrl?.trim()) metaLines.push(`Git 地址：\`${options.gitUrl.trim()}\``)

  return [
    `请对仓库「${safeName}」执行一次**严格只读（L0）**的仓库画像盘点，并按下方固定格式输出结构化画像。`,
    "",
    ...metaLines,
    "",
    "### 严格约束（L0 只读）",
    "- **严禁**修改、创建、删除任何文件，**严禁**执行 `git commit` / `git push` / 数据库写入 / 安装依赖等会产生副作用的操作。",
    "- 如某项信息在仓库中无法确认，请如实写「未在仓库中明确」，切勿编造。",
    "- 请控制正文简明凝练（建议总长度控制在 3000 字以内），确保末尾 JSON 块完整不被截断。",
    "",
    "### 盘点步骤",
    "1. 读取 `README*`、`AGENTS.md`、`CLAUDE.md`、`CONTRIBUTING.md`（若存在）。",
    "2. 检查构建与环境配置文件（如 `package.json`、`pyproject.toml`、`go.mod`、`Cargo.toml`、`Makefile`、`Dockerfile`、`.github/workflows/*` 等）。",
    "3. 浏览顶层目录与核心入口文件，识别模块边界、上下游通信协议与高危目录（如数据库迁移、鉴权、基础设施脚本）。",
    "4. 执行只读 Git 命令获取基线信息：`git rev-parse --abbrev-ref HEAD`、`git rev-parse --short HEAD`（或完整 SHA）、`git log -n 10 --oneline`。",
    "",
    "### 输出格式（必须严格包含以下 6 节中文 Markdown，末尾附 1 个 JSON 代码块）",
    "",
    "## 1. 一句话定位与归属",
    "- 一句话定位：<该仓库的核心职责与价值>",
    "- 归属与阶段：<团队/业务域与当前演进阶段>",
    "- 基线版本：分支 `<branch>`，提交 `<commit_sha>`",
    "",
    "## 2. 核心能力与职责边界",
    "- **核心能力**：",
    "  - <能力要点 1>",
    "- **非目标 / 职责边界**：",
    "  - <明确不负责的范围>",
    "",
    "## 3. 技术栈与运行环境",
    "- **技术栈**：<语言、框架、核心库、存储等>",
    "- **运行环境约束**：<OS/硬件/Node/Bun/Python/数据库版本/环境变量依赖>",
    "",
    "## 4. 跨仓上下游与外部依赖",
    "- **上游依赖**：<依赖的仓库或外部服务>",
    "- **下游消费方**：<调用或消费本仓产物的系统>",
    "- **通信协议 / 接口**：<HTTP/gRPC/MCP/MQ/CLI 等>",
    "",
    "## 5. 机械验收命令",
    "- **Build**：`<构建命令>`",
    "- **Test**：`<测试命令>`",
    "- **Lint / Typecheck**：`<检查命令>`",
    "- **命令来源**：`<package.json / Makefile / CI 等>`",
    "",
    "## 6. 高危红线与协作规范",
    "- **高危路径**：<修改需谨慎或需人工审批的目录/文件>",
    "- **协作规范**：<分支策略、提交规范、禁止事项>",
    "",
    "最后请在回复**最末尾**附上一个合法、可直接 `JSON.parse` 的 ` ```json ` 代码块（不要包含注释或尾逗号），包含如下字段：",
    "```json",
    "{",
    '  "domainGroup": "业务域分组英文或中文短名，如 platform / backend / frontend / infra",',
    '  "summaryOneLiner": "一句话定位总结",',
    '  "analyzedBranch": "当前分支名，如 main",',
    '  "analyzedCommitSha": "当前 HEAD commit SHA",',
    '  "positioning": {',
    '    "summary": "一句话定位",',
    '    "ownership": "归属团队或负责人",',
    '    "stage": "production / active / beta / prototype"',
    "  },",
    '  "capabilities": ["核心能力1", "核心能力2"],',
    '  "nonGoals": ["非目标1"],',
    '  "techStack": ["TypeScript", "Bun"],',
    '  "envConstraints": ["PostgreSQL 16", "macOS / Linux"],',
    '  "relations": {',
    '    "upstream": ["上游依赖1"],',
    '    "downstream": ["下游系统1"],',
    '    "protocols": ["HTTP", "MCP"]',
    "  },",
    '  "verifyCommands": {',
    '    "build": "构建命令（可选）",',
    '    "test": "测试命令（可选）",',
    '    "lint": "lint 或 typecheck 命令（可选）",',
    '    "sources": ["package.json"]',
    "  },",
    '  "redlines": {',
    '    "highRiskPaths": ["packages/server/drizzle/"],',
    '    "collaborationRules": ["禁止直接 push 到 main"]',
    "  }",
    "}",
    "```",
  ].join("\n")
}

// ---------------------------------------------------------------------------
// 2. Bidirectional Output Parser (JSON + Markdown, with Markdown Fallback)
// ---------------------------------------------------------------------------

const KNOWN_JSON_KEYS = new Set([
  "domainGroup",
  "summaryOneLiner",
  "analyzedBranch",
  "analyzedCommitSha",
  "positioning",
  "capabilities",
  "nonGoals",
  "techStack",
  "envConstraints",
  "relations",
  "verifyCommands",
  "redlines",
])

interface FencedBlock {
  start: number
  end: number
  lang: string
  content: string
}

function cleanOptString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function cleanNullString(value: unknown): string | null {
  const s = cleanOptString(value)
  return s ?? null
}

function coerceStringList(value: unknown): string[] {
  if (Array.isArray(value)) {
    const out: string[] = []
    const seen = new Set<string>()
    for (const item of value) {
      if (typeof item !== "string") continue
      const trimmed = item.trim()
      if (!trimmed || seen.has(trimmed)) continue
      seen.add(trimmed)
      out.push(trimmed)
    }
    return out
  }
  if (typeof value === "string") {
    return splitInlineItems(value)
  }
  return []
}

function splitInlineItems(raw: string): string[] {
  const cleaned = stripMarkdownEmphasis(raw).trim()
  if (!cleaned || /^(?:无|暂无|none|n\/a|未明确|未在仓库中明确|-)$/i.test(cleaned)) {
    return []
  }
  const parts = cleaned
    .split(/[、,，;；｜|]+|\s+\/\s+/)
    .map((s) => s.replace(/^`+|`+$/g, "").trim())
    .filter((s) => s.length > 0 && !/^(?:无|暂无|none|n\/a)$/i.test(s))

  const seen = new Set<string>()
  const out: string[] = []
  for (const p of parts) {
    if (!seen.has(p)) {
      seen.add(p)
      out.push(p)
    }
  }
  return out
}

function stripMarkdownEmphasis(text: string): string {
  return text
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .trim()
}

function extractBacktickOrValue(raw: string): string | undefined {
  const trimmed = raw.trim()
  if (!trimmed || /^(?:无|暂无|none|n\/a|未配置|未明确|未在仓库中明确)$/i.test(stripMarkdownEmphasis(trimmed))) {
    return undefined
  }
  const tickMatch = trimmed.match(/`([^`]+)`/)
  if (tickMatch?.[1]?.trim()) {
    return tickMatch[1].trim()
  }
  const cleaned = stripMarkdownEmphasis(trimmed)
  return cleaned.length > 0 ? cleaned : undefined
}

function findFencedBlocks(text: string): FencedBlock[] {
  const regex = /```([^\n]*)\n([\s\S]*?)```/g
  const blocks: FencedBlock[] = []
  for (let match = regex.exec(text); match !== null; match = regex.exec(text)) {
    blocks.push({
      start: match.index,
      end: match.index + match[0].length,
      lang: (match[1] ?? "").trim().toLowerCase(),
      content: (match[2] ?? "").trim(),
    })
  }
  return blocks
}

function tryParseJsonObject(raw: string): Record<string, unknown> | null {
  const attempts = [raw, raw.replace(/,\s*([}\]])/g, "$1")]
  for (const candidate of attempts) {
    try {
      const parsed: unknown = JSON.parse(candidate)
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const obj = parsed as Record<string, unknown>
        const hasKnownKey = Object.keys(obj).some((k) => KNOWN_JSON_KEYS.has(k))
        if (hasKnownKey) return obj
      }
    } catch {
      // try next attempt
    }
  }
  return null
}

function stripTrailingMetadataBlock(text: string, block: FencedBlock): string {
  const before = text.slice(0, block.start)
  const after = text.slice(block.end)

  // Clean up an optional standalone metadata heading or divider immediately before the JSON fence
  const beforeLines = before.split("\n")
  while (beforeLines.length > 0 && beforeLines[beforeLines.length - 1].trim() === "") {
    beforeLines.pop()
  }
  if (beforeLines.length > 0) {
    const lastLine = beforeLines[beforeLines.length - 1].trim()
    if (
      /^(?:#{1,6}\s*(?:结构化元数据|JSON\s*元数据|元数据|Metadata|Structured\s*Metadata)\s*|---+|\*\*\*+|(?:结构化元数据|JSON\s*元数据|元数据)[：:]\s*)$/i.test(
        lastLine,
      )
    ) {
      beforeLines.pop()
    }
  }

  const combined = [beforeLines.join("\n").trimEnd(), after.trimStart()].filter(Boolean).join("\n\n")
  return combined.replace(/\n{3,}/g, "\n\n").trim()
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value))
}

interface MarkdownFallbackExtract {
  domainGroup?: string
  summaryOneLiner: string | null
  analyzedBranch: string | null
  analyzedCommitSha: string | null
  structuredData: CommanderRepoProfileStructured
  recognizedSections: number
  headingCount: number
  extractedFieldCount: number
}

type SectionKind = "positioning" | "capabilities" | "tech" | "relations" | "verify" | "redlines" | "other"

function classifySectionHeading(heading: string): SectionKind {
  const h = heading.toLowerCase()
  if (/定位|归属|概览|简介|positioning|overview/.test(h)) return "positioning"
  if (/能力|职责|边界|非目标|功能|capabilit|non-?goal/.test(h)) return "capabilities"
  if (/技术栈|运行环境|环境约束|tech|stack|environment/.test(h)) return "tech"
  if (/上下游|外部依赖|跨仓|关系|relation|upstream|downstream/.test(h)) return "relations"
  if (/验收|命令|verify|command/.test(h)) return "verify"
  if (/红线|高危|协作规范|约束|禁忌|redline|rule/.test(h)) return "redlines"
  return "other"
}

function parseLabelledLine(line: string): { label: string; value: string } | null {
  const stripped = line.replace(/^\s*(?:[-*+]|\d+[.)])\s+/, "").trim()
  const match = stripped.match(/^(?:\*\*|__)?([^：:*_`]{1,30}?)(?:\*\*|__)?\s*[：:]\s*(.*)$/)
  if (!match) return null
  return {
    label: match[1].trim(),
    value: match[2].trim(),
  }
}

function extractBulletText(line: string): string | null {
  const match = line.match(/^\s*(?:[-*+]|\d+[.)])\s+(.+)$/)
  if (!match) return null
  const text = stripMarkdownEmphasis(match[1]).trim()
  return text.length > 0 ? text : null
}

function extractFromMarkdown(markdown: string): MarkdownFallbackExtract {
  const lines = markdown.split("\n")
  const sections: Array<{ kind: SectionKind; heading: string; lines: string[] }> = []
  let current: { kind: SectionKind; heading: string; lines: string[] } | null = null
  let headingCount = 0
  let inFence = false

  for (const line of lines) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence
      if (current) current.lines.push(line)
      continue
    }
    if (!inFence) {
      const headingMatch = line.match(/^#{1,6}\s+(.+)$/)
      if (headingMatch) {
        headingCount += 1
        const headingText = headingMatch[1].trim()
        const kind = classifySectionHeading(headingText)
        // Treat sub-headings (### ...) inside a known section as subsection markers if kind === "other"
        if (current && line.startsWith("###") && kind === "other") {
          current.lines.push(line)
        } else {
          current = { kind, heading: headingText, lines: [] }
          sections.push(current)
        }
        continue
      }
    }
    if (current) {
      current.lines.push(line)
    }
  }

  let domainGroup: string | undefined
  let summaryOneLiner: string | null = null
  let analyzedBranch: string | null = null
  let analyzedCommitSha: string | null = null

  const positioning: { summary?: string; ownership?: string; stage?: string } = {}
  const capabilities: string[] = []
  const nonGoals: string[] = []
  const techStack: string[] = []
  const envConstraints: string[] = []
  const upstream: string[] = []
  const downstream: string[] = []
  const protocols: string[] = []
  const verifyCommands: { build?: string; test?: string; lint?: string; sources?: string[] } = {}
  const verifySources: string[] = []
  const highRiskPaths: string[] = []
  const collaborationRules: string[] = []

  // Global lightweight scan for branch & commit sha if present anywhere in header/section 1
  const branchMatch = markdown.match(/(?:分支|branch)\s*[：:\s`]+([a-zA-Z0-9._/-]{1,80})/i)
  if (branchMatch?.[1]) {
    analyzedBranch = branchMatch[1].replace(/[`，,。;；]+$/g, "").trim() || null
  }
  const shaMatch = markdown.match(/(?:提交|commit(?:\s*sha)?|sha)\s*[：:\s`]+([0-9a-f]{7,40})\b/i)
  if (shaMatch?.[1]) {
    analyzedCommitSha = shaMatch[1].trim()
  }

  const recognizedKinds = new Set<SectionKind>()

  for (const sec of sections) {
    if (sec.kind !== "other") recognizedKinds.add(sec.kind)

    if (sec.kind === "positioning") {
      for (const rawLine of sec.lines) {
        const trimmed = rawLine.trim()
        if (!trimmed || trimmed.startsWith("```")) continue
        const labelled = parseLabelledLine(trimmed)
        if (labelled) {
          const l = labelled.label.toLowerCase()
          const v = stripMarkdownEmphasis(labelled.value)
          if (!v) continue
          if (/一句话|定位|summary|简介/.test(l) && !summaryOneLiner) {
            summaryOneLiner = v
            positioning.summary = v
          } else if (/领域|分组|业务域|domain/.test(l) && !domainGroup) {
            domainGroup = v
          } else if (/归属|团队|负责人|owner/.test(l) && !positioning.ownership) {
            positioning.ownership = v
          } else if (/阶段|stage|状态/.test(l) && !positioning.stage) {
            positioning.stage = v
          }
          continue
        }
        if (!summaryOneLiner && !trimmed.startsWith("#")) {
          const bullet = extractBulletText(trimmed) ?? stripMarkdownEmphasis(trimmed)
          if (bullet && !/^(?:基线版本|分支|commit)/i.test(bullet)) {
            summaryOneLiner = bullet
            positioning.summary = bullet
          }
        }
      }
      continue
    }

    if (sec.kind === "capabilities") {
      let bucket: "capabilities" | "nonGoals" = "capabilities"
      for (const rawLine of sec.lines) {
        const trimmed = rawLine.trim()
        if (!trimmed) continue
        if (/^#{3,6}\s+/.test(trimmed)) {
          if (/非目标|不做|边界|不负责|non-?goal/.test(trimmed.toLowerCase())) bucket = "nonGoals"
          else bucket = "capabilities"
          continue
        }
        const labelled = parseLabelledLine(trimmed)
        if (labelled) {
          const l = labelled.label.toLowerCase()
          if (/非目标|不做|边界|不负责|non-?goal/.test(l)) {
            bucket = "nonGoals"
            if (labelled.value) nonGoals.push(...splitInlineItems(labelled.value))
            continue
          }
          if (/核心能力|能力|职责|功能|capabilit/.test(l)) {
            bucket = "capabilities"
            if (labelled.value) capabilities.push(...splitInlineItems(labelled.value))
            continue
          }
        }
        const bullet = extractBulletText(trimmed)
        if (bullet) {
          if (bucket === "nonGoals") nonGoals.push(bullet)
          else capabilities.push(bullet)
        }
      }
      continue
    }

    if (sec.kind === "tech") {
      let bucket: "techStack" | "envConstraints" = "techStack"
      for (const rawLine of sec.lines) {
        const trimmed = rawLine.trim()
        if (!trimmed) continue
        if (/^#{3,6}\s+/.test(trimmed)) {
          if (/运行环境|环境约束|约束|部署|系统|hardware|env|constraint/.test(trimmed.toLowerCase())) {
            bucket = "envConstraints"
          } else {
            bucket = "techStack"
          }
          continue
        }
        const labelled = parseLabelledLine(trimmed)
        if (labelled) {
          const l = labelled.label.toLowerCase()
          if (/运行环境|环境约束|约束|依赖环境|部署|env|constraint/.test(l)) {
            bucket = "envConstraints"
            if (labelled.value) envConstraints.push(...splitInlineItems(labelled.value))
            continue
          }
          if (/技术栈|语言|框架|核心库|tech|stack/.test(l)) {
            bucket = "techStack"
            if (labelled.value) techStack.push(...splitInlineItems(labelled.value))
            continue
          }
        }
        const bullet = extractBulletText(trimmed)
        if (bullet) {
          if (bucket === "envConstraints") envConstraints.push(bullet)
          else techStack.push(...splitInlineItems(bullet))
        }
      }
      continue
    }

    if (sec.kind === "relations") {
      let bucket: "upstream" | "downstream" | "protocols" = "upstream"
      for (const rawLine of sec.lines) {
        const trimmed = rawLine.trim()
        if (!trimmed) continue
        if (/^#{3,6}\s+/.test(trimmed)) {
          const h = trimmed.toLowerCase()
          if (/下游|消费|downstream/.test(h)) bucket = "downstream"
          else if (/协议|接口|通信|protocol/.test(h)) bucket = "protocols"
          else bucket = "upstream"
          continue
        }
        const labelled = parseLabelledLine(trimmed)
        if (labelled) {
          const l = labelled.label.toLowerCase()
          if (/下游|消费|downstream/.test(l)) {
            bucket = "downstream"
            if (labelled.value) downstream.push(...splitInlineItems(labelled.value))
            continue
          }
          if (/协议|接口|通信|protocol/.test(l)) {
            bucket = "protocols"
            if (labelled.value) protocols.push(...splitInlineItems(labelled.value))
            continue
          }
          if (/上游|依赖|upstream/.test(l)) {
            bucket = "upstream"
            if (labelled.value) upstream.push(...splitInlineItems(labelled.value))
            continue
          }
        }
        const bullet = extractBulletText(trimmed)
        if (bullet) {
          if (bucket === "downstream") downstream.push(bullet)
          else if (bucket === "protocols") protocols.push(...splitInlineItems(bullet))
          else upstream.push(bullet)
        }
      }
      continue
    }

    if (sec.kind === "verify") {
      for (const rawLine of sec.lines) {
        const trimmed = rawLine.trim()
        if (!trimmed || trimmed.startsWith("```")) continue
        const labelled = parseLabelledLine(trimmed)
        if (labelled) {
          const l = labelled.label.toLowerCase()
          if (/来源|source/.test(l)) {
            verifySources.push(...splitInlineItems(labelled.value))
          } else if (/构建|build/.test(l) && !verifyCommands.build) {
            const cmd = extractBacktickOrValue(labelled.value)
            if (cmd) verifyCommands.build = cmd
          } else if (/测试|test/.test(l) && !verifyCommands.test) {
            const cmd = extractBacktickOrValue(labelled.value)
            if (cmd) verifyCommands.test = cmd
          } else if (/lint|检查|typecheck|类型/.test(l) && !verifyCommands.lint) {
            const cmd = extractBacktickOrValue(labelled.value)
            if (cmd) verifyCommands.lint = cmd
          }
        }
      }
      continue
    }

    if (sec.kind === "redlines") {
      let bucket: "highRiskPaths" | "collaborationRules" = "collaborationRules"
      for (const rawLine of sec.lines) {
        const trimmed = rawLine.trim()
        if (!trimmed) continue
        if (/^#{3,6}\s+/.test(trimmed)) {
          if (/高危路径|高危目录|敏感|路径|path/.test(trimmed.toLowerCase())) bucket = "highRiskPaths"
          else bucket = "collaborationRules"
          continue
        }
        const labelled = parseLabelledLine(trimmed)
        if (labelled) {
          const l = labelled.label.toLowerCase()
          if (/高危路径|高危目录|敏感路径|高危文件|path/.test(l)) {
            bucket = "highRiskPaths"
            if (labelled.value) highRiskPaths.push(...splitInlineItems(labelled.value))
            continue
          }
          if (/协作规范|红线|规范|禁止|rule/.test(l)) {
            bucket = "collaborationRules"
            if (labelled.value) collaborationRules.push(...splitInlineItems(labelled.value))
            continue
          }
        }
        const bullet = extractBulletText(trimmed)
        if (bullet) {
          if (bucket === "highRiskPaths") highRiskPaths.push(bullet)
          else collaborationRules.push(bullet)
        }
      }
    }
  }

  if (verifySources.length > 0) {
    verifyCommands.sources = verifySources
  }

  const structuredData = normalizeStructuredData({
    positioning,
    capabilities,
    nonGoals,
    techStack,
    envConstraints,
    relations: { upstream, downstream, protocols },
    verifyCommands,
    redlines: { highRiskPaths, collaborationRules },
  }) as CommanderRepoProfileStructured

  let extractedFieldCount = 0
  if (summaryOneLiner) extractedFieldCount += 1
  if (structuredData.capabilities.length > 0) extractedFieldCount += 1
  if (structuredData.nonGoals.length > 0) extractedFieldCount += 1
  if (structuredData.techStack.length > 0) extractedFieldCount += 1
  if (structuredData.envConstraints.length > 0) extractedFieldCount += 1
  if (
    structuredData.relations.upstream.length > 0 ||
    structuredData.relations.downstream.length > 0 ||
    structuredData.relations.protocols.length > 0
  ) {
    extractedFieldCount += 1
  }
  if (structuredData.verifyCommands.build || structuredData.verifyCommands.test || structuredData.verifyCommands.lint) {
    extractedFieldCount += 1
  }
  if (structuredData.redlines.highRiskPaths.length > 0 || structuredData.redlines.collaborationRules.length > 0) {
    extractedFieldCount += 1
  }

  return {
    domainGroup,
    summaryOneLiner,
    analyzedBranch,
    analyzedCommitSha,
    structuredData,
    recognizedSections: recognizedKinds.size,
    headingCount,
    extractedFieldCount,
  }
}

function buildStructuredFromJson(
  obj: Record<string, unknown>,
  mdFallback: MarkdownFallbackExtract,
): {
  domainGroup?: string
  summaryOneLiner: string | null
  analyzedBranch: string | null
  analyzedCommitSha: string | null
  structuredData: CommanderRepoProfileStructured
} {
  const posObj = isRecord(obj.positioning) ? obj.positioning : {}
  const relObj = isRecord(obj.relations) ? obj.relations : {}
  const verObj = isRecord(obj.verifyCommands) ? obj.verifyCommands : {}
  const redObj = isRecord(obj.redlines) ? obj.redlines : {}

  const summaryFromJson = cleanOptString(obj.summaryOneLiner) ?? cleanOptString(posObj.summary)
  const summaryOneLiner = summaryFromJson ?? mdFallback.summaryOneLiner ?? null

  const partial: PartialCommanderRepoProfileStructured = {
    positioning: {
      summary: cleanOptString(posObj.summary) ?? summaryOneLiner ?? mdFallback.structuredData.positioning.summary,
      ownership: cleanOptString(posObj.ownership) ?? mdFallback.structuredData.positioning.ownership,
      stage: cleanOptString(posObj.stage) ?? mdFallback.structuredData.positioning.stage,
    },
    capabilities:
      obj.capabilities !== undefined ? coerceStringList(obj.capabilities) : mdFallback.structuredData.capabilities,
    nonGoals: obj.nonGoals !== undefined ? coerceStringList(obj.nonGoals) : mdFallback.structuredData.nonGoals,
    techStack: obj.techStack !== undefined ? coerceStringList(obj.techStack) : mdFallback.structuredData.techStack,
    envConstraints:
      obj.envConstraints !== undefined
        ? coerceStringList(obj.envConstraints)
        : mdFallback.structuredData.envConstraints,
    relations: {
      upstream:
        relObj.upstream !== undefined
          ? coerceStringList(relObj.upstream)
          : mdFallback.structuredData.relations.upstream,
      downstream:
        relObj.downstream !== undefined
          ? coerceStringList(relObj.downstream)
          : mdFallback.structuredData.relations.downstream,
      protocols:
        relObj.protocols !== undefined
          ? coerceStringList(relObj.protocols)
          : mdFallback.structuredData.relations.protocols,
    },
    verifyCommands: {
      build: cleanOptString(verObj.build) ?? mdFallback.structuredData.verifyCommands.build,
      test: cleanOptString(verObj.test) ?? mdFallback.structuredData.verifyCommands.test,
      lint: cleanOptString(verObj.lint) ?? mdFallback.structuredData.verifyCommands.lint,
      sources:
        verObj.sources !== undefined
          ? coerceStringList(verObj.sources)
          : mdFallback.structuredData.verifyCommands.sources,
    },
    redlines: {
      highRiskPaths:
        redObj.highRiskPaths !== undefined
          ? coerceStringList(redObj.highRiskPaths)
          : mdFallback.structuredData.redlines.highRiskPaths,
      collaborationRules:
        redObj.collaborationRules !== undefined
          ? coerceStringList(redObj.collaborationRules)
          : mdFallback.structuredData.redlines.collaborationRules,
    },
  }

  return {
    domainGroup: cleanOptString(obj.domainGroup) ?? mdFallback.domainGroup,
    summaryOneLiner,
    analyzedBranch: cleanNullString(obj.analyzedBranch) ?? mdFallback.analyzedBranch,
    analyzedCommitSha: cleanNullString(obj.analyzedCommitSha) ?? mdFallback.analyzedCommitSha,
    structuredData: normalizeStructuredData(partial) as CommanderRepoProfileStructured,
  }
}

export function parseRepoProfileExplorationOutput(rawText: string): ParseRepoProfileExplorationResult {
  if (typeof rawText !== "string" || !rawText.trim()) {
    return { ok: false, error: "探索输出为空，无法解析仓库画像" }
  }

  const normalizedText = rawText.replace(/\r\n/g, "\n").trim()
  const blocks = findFencedBlocks(normalizedText)

  // Prefer the last ```json / ```jsonc block; fall back to the last unlabeled JSON object fence
  let matchedBlock: FencedBlock | null = null
  let parsedJson: Record<string, unknown> | null = null

  for (let i = blocks.length - 1; i >= 0; i--) {
    const b = blocks[i]
    if (b.lang === "json" || b.lang === "jsonc") {
      const parsed = tryParseJsonObject(b.content)
      if (parsed) {
        matchedBlock = b
        parsedJson = parsed
        break
      }
    }
  }

  if (!matchedBlock) {
    for (let i = blocks.length - 1; i >= 0; i--) {
      const b = blocks[i]
      if (b.lang === "" && b.content.startsWith("{") && b.content.endsWith("}")) {
        const parsed = tryParseJsonObject(b.content)
        if (parsed) {
          matchedBlock = b
          parsedJson = parsed
          break
        }
      }
    }
  }

  if (matchedBlock && parsedJson) {
    const profileMarkdown = stripTrailingMetadataBlock(normalizedText, matchedBlock)
    if (!profileMarkdown || profileMarkdown.length < 20) {
      return {
        ok: false,
        error: "探索输出缺少有效的 Markdown 画像正文（仅包含元数据块或正文过短）",
      }
    }
    const mdFallback = extractFromMarkdown(profileMarkdown)
    const built = buildStructuredFromJson(parsedJson, mdFallback)
    return {
      ok: true,
      data: {
        profileMarkdown,
        ...(built.domainGroup ? { domainGroup: built.domainGroup } : {}),
        summaryOneLiner: built.summaryOneLiner,
        analyzedBranch: built.analyzedBranch,
        analyzedCommitSha: built.analyzedCommitSha,
        structuredData: built.structuredData,
        source: "json+markdown",
      },
    }
  }

  // Fallback: pure Markdown parsing without JSON block
  const mdFallback = extractFromMarkdown(normalizedText)
  const hasStructuredMarkdown =
    (mdFallback.recognizedSections >= 1 && mdFallback.extractedFieldCount >= 1) ||
    (mdFallback.headingCount >= 2 && mdFallback.extractedFieldCount >= 1)

  if (!hasStructuredMarkdown) {
    return {
      ok: false,
      error: "探索输出严重缺失：未检测到有效 JSON 元数据块，且缺少可解析的结构化 Markdown 画像章节",
    }
  }

  return {
    ok: true,
    data: {
      profileMarkdown: normalizedText,
      ...(mdFallback.domainGroup ? { domainGroup: mdFallback.domainGroup } : {}),
      summaryOneLiner: mdFallback.summaryOneLiner,
      analyzedBranch: mdFallback.analyzedBranch,
      analyzedCommitSha: mdFallback.analyzedCommitSha,
      structuredData: mdFallback.structuredData,
      source: "markdown_fallback",
    },
  }
}

// ---------------------------------------------------------------------------
// 3. Per-Node Concurrency Limiter
// ---------------------------------------------------------------------------

class PerNodeConcurrencyLimiter {
  private activeByNode = new Map<string, number>()
  private queuesByNode = new Map<string, Array<{ limit: number; resolve: () => void }>>()

  async run<T>(nodeKey: string, limit: number, fn: () => Promise<T>): Promise<T> {
    const safeLimit = Math.max(1, Math.trunc(limit))
    await this.acquire(nodeKey, safeLimit)
    try {
      return await fn()
    } finally {
      this.release(nodeKey)
    }
  }

  private acquire(nodeKey: string, limit: number): Promise<void> {
    const active = this.activeByNode.get(nodeKey) ?? 0
    if (active < limit) {
      this.activeByNode.set(nodeKey, active + 1)
      return Promise.resolve()
    }
    return new Promise<void>((resolve) => {
      const queue = this.queuesByNode.get(nodeKey) ?? []
      queue.push({ limit, resolve })
      this.queuesByNode.set(nodeKey, queue)
    })
  }

  private release(nodeKey: string): void {
    const nextActive = Math.max(0, (this.activeByNode.get(nodeKey) ?? 1) - 1)
    this.activeByNode.set(nodeKey, nextActive)

    const queue = this.queuesByNode.get(nodeKey)
    if (queue && queue.length > 0) {
      while (queue.length > 0) {
        const currentActive = this.activeByNode.get(nodeKey) ?? 0
        const next = queue[0]
        if (currentActive >= next.limit) break
        queue.shift()
        this.activeByNode.set(nodeKey, currentActive + 1)
        next.resolve()
      }
      if (queue.length === 0) {
        this.queuesByNode.delete(nodeKey)
      }
    }

    if ((this.activeByNode.get(nodeKey) ?? 0) === 0 && !this.queuesByNode.has(nodeKey)) {
      this.activeByNode.delete(nodeKey)
    }
  }
}

// ---------------------------------------------------------------------------
// 4. Async Batch Profile Explorer Orchestrator
// ---------------------------------------------------------------------------

interface InternalRefreshJob {
  snapshot: RefreshJobSnapshot
  promise: Promise<RefreshJobSnapshot>
}

interface ResolvedTargetRepo {
  profile: CommanderRepoProfileView
  instance: CommanderRepoInstance | null
}

function cloneJobSnapshot(snapshot: RefreshJobSnapshot): RefreshJobSnapshot {
  return {
    ...snapshot,
    items: snapshot.items.map((item) => ({ ...item })),
  }
}

function buildOnlineInstancesMap(nodes: readonly ClusterNodeInfo[]): Map<string, CommanderRepoInstance[]> {
  const map = new Map<string, CommanderRepoInstance[]>()
  for (const node of nodes) {
    for (const repo of node.repos) {
      const repoKey = computeCanonicalRepoKey({
        gitUrl: repo.gitUrl,
        peerId: node.peerId,
        repoId: repo.remoteRepoId || repo.id,
      })
      const list = map.get(repoKey) ?? []
      list.push({
        peerId: node.peerId,
        peerName: node.peerName,
        isLocal: node.isLocal,
        repoId: repo.remoteRepoId || repo.id,
        qualifiedRepoId: repo.id,
        name: repo.name,
        gitUrl: repo.gitUrl,
        localPath: repo.localPath,
        status: repo.status,
        runtimeType: repo.runtimeType,
        platform: node.platform,
        tags: [...node.tags],
      })
      map.set(repoKey, list)
    }
  }
  return map
}

function getNodeHealthScore(node: ClusterNodeInfo | undefined): number {
  if (!node) return 0
  const healthMap = resolveStaticNodeRuntimeHealth(node)
  let best = 0
  for (const entry of Object.values(healthMap)) {
    if (!entry.installed || !entry.enabled || entry.health === "unavailable") continue
    const rank = entry.health === "healthy" ? 2 : 1
    if (rank > best) best = rank
  }
  return best
}

function pickBestOnlineInstance(
  profile: CommanderRepoProfileView,
  instancesByKey: Map<string, CommanderRepoInstance[]>,
  nodeByPeerId: Map<string, ClusterNodeInfo>,
  assignedCountByPeer: Map<string, number>,
): CommanderRepoInstance | null {
  const fromNodes = instancesByKey.get(profile.repoKey)
  const candidates =
    fromNodes && fromNodes.length > 0 ? fromNodes : profile.instances.filter((inst) => nodeByPeerId.has(inst.peerId))

  if (candidates.length === 0) return null

  const sorted = [...candidates].sort((a, b) => {
    const nodeA = nodeByPeerId.get(a.peerId)
    const nodeB = nodeByPeerId.get(b.peerId)
    const healthDiff = getNodeHealthScore(nodeB) - getNodeHealthScore(nodeA)
    if (healthDiff !== 0) return healthDiff

    const loadA = (nodeA?.runningCount ?? 0) + (assignedCountByPeer.get(a.peerId) ?? 0)
    const loadB = (nodeB?.runningCount ?? 0) + (assignedCountByPeer.get(b.peerId) ?? 0)
    if (loadA !== loadB) return loadA - loadB

    if (a.isLocal !== b.isLocal) return a.isLocal ? -1 : 1
    return a.peerName.localeCompare(b.peerName)
  })

  const chosen = sorted[0]
  assignedCountByPeer.set(chosen.peerId, (assignedCountByPeer.get(chosen.peerId) ?? 0) + 1)
  return chosen
}

function selectTargetProfiles(
  profiles: readonly CommanderRepoProfileView[],
  mode: ProfileRefreshMode,
  repoQuery: string | undefined,
  force: boolean,
): CommanderRepoProfileView[] {
  if (mode === "single") {
    const query = repoQuery?.trim()
    if (!query) {
      throw new CommanderError("mode 为 single 时必须指定目标仓库 repo", 400)
    }
    const matched = matchRepoProfile(profiles, query)
    if (!matched) {
      throw new CommanderError(`未找到目标仓库 (${query})`, 404)
    }
    return [matched]
  }

  return profiles.filter((p) => {
    if (!force && p.status === "refreshing") return false
    if (mode === "missing") {
      return p.status === "empty" || p.status === "failed"
    }
    if (mode === "stale") {
      return p.status === "stale"
    }
    // mode === "all"
    return true
  })
}

export class CommanderProfileExplorer {
  private readonly deps: {
    listRepoProfiles: typeof listRepoProfiles
    listClusterNodes: typeof listClusterNodes
    getCommanderConfig: typeof getCommanderConfig
    setProfileStatus: typeof setProfileStatus
    upsertMachineProfile: typeof upsertMachineProfile
    dispatchDelegatedTask: typeof dispatchDelegatedTask
    waitForDelegations: typeof waitForDelegations
    cancelDelegatedTask: typeof cancelDelegatedTask
    now: () => number
  }
  private readonly waitTimeoutMs: number
  private readonly waitPollMs: number
  private readonly maxJobHistory: number
  private readonly limiter = new PerNodeConcurrencyLimiter()
  private readonly jobs = new Map<string, InternalRefreshJob>()

  constructor(deps: CommanderProfileExplorerDeps = {}) {
    this.deps = {
      listRepoProfiles: deps.listRepoProfiles ?? listRepoProfiles,
      listClusterNodes: deps.listClusterNodes ?? listClusterNodes,
      getCommanderConfig: deps.getCommanderConfig ?? getCommanderConfig,
      setProfileStatus: deps.setProfileStatus ?? setProfileStatus,
      upsertMachineProfile: deps.upsertMachineProfile ?? upsertMachineProfile,
      dispatchDelegatedTask: deps.dispatchDelegatedTask ?? dispatchDelegatedTask,
      waitForDelegations: deps.waitForDelegations ?? waitForDelegations,
      cancelDelegatedTask: deps.cancelDelegatedTask ?? cancelDelegatedTask,
      now: deps.now ?? (() => Date.now()),
    }
    this.waitTimeoutMs = deps.waitTimeoutMs ?? DEFAULT_EXPLORATION_WAIT_TIMEOUT_MS
    this.waitPollMs = deps.waitPollMs ?? DEFAULT_EXPLORATION_WAIT_POLL_MS
    this.maxJobHistory = Math.max(1, deps.maxJobHistory ?? MAX_REFRESH_JOB_HISTORY)
  }

  private recordJob(job: InternalRefreshJob): void {
    this.jobs.set(job.snapshot.id, job)
    while (this.jobs.size > this.maxJobHistory) {
      const oldestKey = this.jobs.keys().next().value
      if (!oldestKey) break
      this.jobs.delete(oldestKey)
    }
  }

  getRefreshJob(jobId: string): RefreshJobSnapshot | null {
    const entry = this.jobs.get(jobId)
    return entry ? cloneJobSnapshot(entry.snapshot) : null
  }

  listRefreshJobs(): RefreshJobSnapshot[] {
    const list: RefreshJobSnapshot[] = []
    for (const entry of this.jobs.values()) {
      list.push(cloneJobSnapshot(entry.snapshot))
    }
    return list.reverse()
  }

  async waitForJob(jobId: string): Promise<RefreshJobSnapshot | null> {
    const entry = this.jobs.get(jobId)
    if (!entry) return null
    await entry.promise
    return cloneJobSnapshot(entry.snapshot)
  }

  async startRefresh(input: StartProfileRefreshInput = {}): Promise<RefreshJobSnapshot> {
    const mode: ProfileRefreshMode = input.mode ?? (input.repo?.trim() ? "single" : "missing")
    const force = Boolean(input.force)

    const [profiles, nodes, config] = await Promise.all([
      this.deps.listRepoProfiles(),
      this.deps.listClusterNodes(),
      this.deps.getCommanderConfig().catch(() => null),
    ])

    const selectedProfiles = selectTargetProfiles(profiles, mode, input.repo, force)
    const maxConcurrencyPerNode = Math.max(
      1,
      Math.trunc(config?.routingPolicy?.maxConcurrencyPerNode ?? DEFAULT_MAX_CONCURRENCY_PER_NODE),
    )

    const startedAt = this.deps.now()
    const jobId = `profjob_${randomUUID().replace(/-/g, "").slice(0, 12)}`

    if (selectedProfiles.length === 0) {
      const emptySnapshot: RefreshJobSnapshot = {
        id: jobId,
        mode,
        status: "completed",
        total: 0,
        completed: 0,
        succeeded: 0,
        failed: 0,
        skipped: 0,
        items: [],
        startedAt,
        finishedAt: startedAt,
      }
      this.recordJob({ snapshot: emptySnapshot, promise: Promise.resolve(emptySnapshot) })
      return cloneJobSnapshot(emptySnapshot)
    }

    const nodeByPeerId = new Map(nodes.map((n) => [n.peerId, n]))
    const instancesByKey = buildOnlineInstancesMap(nodes)
    const assignedCountByPeer = new Map<string, number>()

    const resolvedTargets: ResolvedTargetRepo[] = selectedProfiles.map((profile) => ({
      profile,
      instance: pickBestOnlineInstance(profile, instancesByKey, nodeByPeerId, assignedCountByPeer),
    }))

    const items: RefreshJobItem[] = resolvedTargets.map(({ profile, instance }) => {
      if (!instance) {
        return {
          repoKey: profile.repoKey,
          displayName: profile.displayName,
          targetPeerId: null,
          targetPeerName: null,
          targetRepoId: null,
          status: "skipped",
          delegationId: null,
          error: "该仓库当前无在线节点实例，已跳过探索",
          startedAt: null,
          finishedAt: startedAt,
        }
      }
      return {
        repoKey: profile.repoKey,
        displayName: profile.displayName,
        targetPeerId: instance.peerId,
        targetPeerName: instance.peerName,
        targetRepoId: instance.qualifiedRepoId,
        status: "queued",
        delegationId: null,
        error: null,
        startedAt: null,
        finishedAt: null,
      }
    })

    const skippedCount = items.filter((item) => item.status === "skipped").length
    const dispatchablePairs = resolvedTargets
      .map((target, index) => ({ target, item: items[index] }))
      .filter(
        (
          pair,
        ): pair is {
          target: { profile: CommanderRepoProfileView; instance: CommanderRepoInstance }
          item: RefreshJobItem
        } => pair.target.instance !== null,
      )

    const snapshot: RefreshJobSnapshot = {
      id: jobId,
      mode,
      status: dispatchablePairs.length === 0 ? "completed" : "running",
      total: items.length,
      completed: skippedCount,
      succeeded: 0,
      failed: 0,
      skipped: skippedCount,
      items,
      startedAt,
      finishedAt: dispatchablePairs.length === 0 ? startedAt : null,
    }

    if (dispatchablePairs.length === 0) {
      this.recordJob({ snapshot, promise: Promise.resolve(snapshot) })
      return cloneJobSnapshot(snapshot)
    }

    const promise = this.runBatch(snapshot, dispatchablePairs, maxConcurrencyPerNode)
    this.recordJob({ snapshot, promise })
    return cloneJobSnapshot(snapshot)
  }

  private async runBatch(
    snapshot: RefreshJobSnapshot,
    dispatchablePairs: Array<{
      target: { profile: CommanderRepoProfileView; instance: CommanderRepoInstance }
      item: RefreshJobItem
    }>,
    maxConcurrencyPerNode: number,
  ): Promise<RefreshJobSnapshot> {
    await Promise.all(
      dispatchablePairs.map(({ target, item }) =>
        this.limiter.run(target.instance.peerId, maxConcurrencyPerNode, () =>
          this.refreshSingleRepo(snapshot, target.profile, target.instance, item),
        ),
      ),
    )

    snapshot.finishedAt = this.deps.now()
    snapshot.status = snapshot.failed > 0 && snapshot.succeeded === 0 ? "failed" : "completed"
    return snapshot
  }

  private async refreshSingleRepo(
    snapshot: RefreshJobSnapshot,
    profile: CommanderRepoProfileView,
    instance: CommanderRepoInstance,
    item: RefreshJobItem,
  ): Promise<void> {
    item.status = "running"
    item.startedAt = this.deps.now()

    const failItem = async (reason: string) => {
      const cleanedError = reason.trim() || "画像探索失败"
      item.status = "failed"
      item.error = cleanedError
      item.finishedAt = this.deps.now()
      snapshot.failed += 1
      snapshot.completed += 1
      try {
        await this.deps.setProfileStatus(profile.repoKey, "failed", {
          displayName: profile.displayName,
          gitUrl: profile.gitUrl ?? instance.gitUrl ?? null,
          lastDelegationId: item.delegationId,
          lastError: cleanedError,
        })
      } catch (statusErr) {
        logger.warn(
          { err: statusErr, repoKey: profile.repoKey, jobId: snapshot.id },
          "Failed to persist failed status for repo profile",
        )
      }
    }

    try {
      await this.deps.setProfileStatus(profile.repoKey, "refreshing", {
        displayName: profile.displayName,
        gitUrl: profile.gitUrl ?? instance.gitUrl ?? null,
        lastError: null,
      })

      const prompt = buildRepoProfileExplorationPrompt(profile.displayName, {
        gitUrl: profile.gitUrl ?? instance.gitUrl ?? null,
        repoKey: profile.repoKey,
      })

      const delegation = await this.deps.dispatchDelegatedTask({
        parentSessionId: `profile-refresh:${snapshot.id}`,
        parentRepoId: COMMANDER_WORKSPACE_ID,
        title: `L0 仓库画像探索: ${profile.displayName}`,
        prompt,
        repo: instance.qualifiedRepoId,
        peer: instance.isLocal ? "local" : instance.peerId,
        riskLevel: "L0",
        maxRounds: 2,
        autoWakeParent: false,
      })

      item.delegationId = delegation.id

      const cancelAbandonedDelegation = async (reason: string) => {
        try {
          await this.deps.cancelDelegatedTask(delegation.id)
        } catch (cancelErr) {
          logger.warn(
            { err: cancelErr, delegationId: delegation.id, repoKey: profile.repoKey, jobId: snapshot.id, reason },
            "Failed to cancel abandoned repo profile exploration delegation",
          )
        }
      }

      let waitResult: Awaited<ReturnType<typeof waitForDelegations>>
      try {
        waitResult = await this.deps.waitForDelegations([delegation.id], {
          timeoutMs: this.waitTimeoutMs,
          pollMs: this.waitPollMs,
          returnOnNeedsInput: true,
        })
      } catch (waitErr) {
        await cancelAbandonedDelegation("wait_error")
        throw waitErr
      }

      if (waitResult.timedOut) {
        await cancelAbandonedDelegation("timed_out")
        await failItem("画像探索子任务超时")
        return
      }

      const finalTask = waitResult.tasks[0] ?? delegation
      if (finalTask.status === "failed") {
        await failItem(finalTask.error || "画像探索子任务执行失败")
        return
      }
      if (finalTask.status === "cancelled") {
        await failItem(finalTask.error || "画像探索子任务已取消")
        return
      }
      if (finalTask.status === "needs_input") {
        await cancelAbandonedDelegation("needs_input")
        await failItem("画像探索子任务请求人工输入（L0 只读探索不支持交互阻塞）")
        return
      }
      if (finalTask.status !== "completed") {
        await cancelAbandonedDelegation(`unexpected_status:${finalTask.status}`)
        await failItem(finalTask.error || `画像探索子任务结束于非预期状态: ${finalTask.status}`)
        return
      }

      const parsed = parseRepoProfileExplorationOutput(finalTask.resultSummary ?? "")
      if (!parsed.ok) {
        await failItem(parsed.error)
        return
      }

      await this.deps.upsertMachineProfile({
        repoKey: profile.repoKey,
        displayName: profile.displayName,
        gitUrl: profile.gitUrl ?? instance.gitUrl ?? null,
        ...(parsed.data.domainGroup ? { domainGroup: parsed.data.domainGroup } : {}),
        summaryOneLiner: parsed.data.summaryOneLiner,
        structuredData: parsed.data.structuredData,
        profileMarkdown: parsed.data.profileMarkdown,
        status: "ready",
        analyzedCommitSha: parsed.data.analyzedCommitSha,
        analyzedBranch: parsed.data.analyzedBranch,
        analyzedPeerId: instance.peerId,
        analyzedAt: this.deps.now(),
        lastDelegationId: finalTask.id,
        lastError: null,
      })

      item.status = "succeeded"
      item.error = null
      item.finishedAt = this.deps.now()
      snapshot.succeeded += 1
      snapshot.completed += 1
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      await failItem(msg)
    }
  }
}

export const commanderProfileExplorer = new CommanderProfileExplorer()
