import { execFileSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { existsSync, mkdirSync, writeFileSync } from "node:fs"
import { join, resolve, sep } from "node:path"
import { and, desc, eq } from "drizzle-orm"
import { getDataDir } from "../cli/log-path"
import { isSessionConfigRuntime } from "../core/runtime-capabilities"
import { db } from "../db/index"
import { commanderApprovals, customAgents, repos, sessions as sessionsTable } from "../db/schema"
import { logger } from "../middleware/logger"
import { DEFAULT_VARIANT } from "./config"
import { applyInboxAction, recordInboxEvent, truncatePreview } from "./inbox-service"
import { getSessionClient, getSessionRuntimeType } from "./session-runtime"

export const COMMANDER_WORKSPACE_ID = "__commander__"
export const COMMANDER_WORKSPACE_NAME = "指挥官控制室"
export const COMMANDER_WORKSPACE_KIND = "commander"
const DEFAULT_COMMANDER_WORKSPACE_KEY = "system-commander"

export type AgentRole = "worker" | "commander"
export type RiskLevel = "L0" | "L1" | "L2" | "L3"
export type ApprovalGateType = "plan" | "escalation" | "merge" | "external"
export type ApprovalStatus = "pending" | "approved" | "rejected" | "cancelled"

export const VALID_AGENT_ROLES = new Set<AgentRole>(["worker", "commander"])
export const VALID_RISK_LEVELS = new Set<RiskLevel>(["L0", "L1", "L2", "L3"])
export const VALID_GATE_TYPES = new Set<ApprovalGateType>(["plan", "escalation", "merge", "external"])

const GATE_LABELS: Record<ApprovalGateType, string> = {
  plan: "方案签字",
  escalation: "熔断升级",
  merge: "合入验收",
  external: "外部发布",
}

export interface CommanderApprovalApiItem {
  id: string
  sessionId: string
  repoId: string
  gateType: ApprovalGateType
  riskLevel: RiskLevel
  title: string
  summary: string
  evidence: string[]
  risks: string[]
  options: string[]
  relatedDelegationIds: string[]
  relatedPrUrl: string | null
  status: ApprovalStatus
  decisionNote: string | null
  decidedOption: string | null
  createdAt: number
  updatedAt: number
  decidedAt: number | null
}

export interface CreateApprovalParams {
  sessionId: string
  repoId?: string
  gateType: ApprovalGateType
  riskLevel?: RiskLevel
  title: string
  summary: string
  evidence?: string[]
  risks?: string[]
  options?: string[]
  relatedDelegationIds?: string[]
  relatedPrUrl?: string | null
}

export interface DecideApprovalParams {
  decision: "approved" | "rejected" | "cancelled"
  note?: string
  selectedOption?: string
}

export class CommanderError extends Error {
  readonly status: number

  constructor(message: string, status = 400) {
    super(message)
    this.name = "CommanderError"
    this.status = status
  }
}

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

export function isCommanderWorkspaceId(repoId: string | null | undefined): boolean {
  return repoId === COMMANDER_WORKSPACE_ID
}

export function getCommanderWorkspaceDir(env: Record<string, string | undefined> = process.env): string {
  return join(getDataDir(env), "commander")
}

export function sanitizeCommanderWorkspaceKey(agentId?: string | null): string {
  const raw = agentId?.trim() ?? ""
  if (!raw) return DEFAULT_COMMANDER_WORKSPACE_KEY
  const sanitized = raw
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/^[.-]+|[.-]+$/g, "")
    .slice(0, 80)
  if (!sanitized || sanitized === "." || sanitized === "..") {
    return DEFAULT_COMMANDER_WORKSPACE_KEY
  }
  return sanitized
}

export function getCommanderAgentWorkspaceDir(
  agentId?: string | null,
  env: Record<string, string | undefined> = process.env,
): string {
  const baseDir = resolve(getCommanderWorkspaceDir(env))
  const key = sanitizeCommanderWorkspaceKey(agentId)
  const target = resolve(baseDir, key)
  if (!target.startsWith(`${baseDir}${sep}`)) {
    return join(baseDir, DEFAULT_COMMANDER_WORKSPACE_KEY)
  }
  return target
}

export function normalizeAgentRole(raw: string | null | undefined): AgentRole {
  return raw === "commander" ? "commander" : "worker"
}

export function normalizeRiskLevel(raw: string | null | undefined, fallback: RiskLevel = "L1"): RiskLevel {
  if (!raw) return fallback
  const upper = raw.trim().toUpperCase()
  return VALID_RISK_LEVELS.has(upper as RiskLevel) ? (upper as RiskLevel) : fallback
}

export function normalizeGateType(raw: string | null | undefined): ApprovalGateType {
  if (!raw) return "plan"
  const lower = raw.trim().toLowerCase()
  return VALID_GATE_TYPES.has(lower as ApprovalGateType) ? (lower as ApprovalGateType) : "plan"
}

export function formatApprovalInboxPreview(params: {
  gateType: ApprovalGateType
  riskLevel: RiskLevel
  title: string
}): string {
  const gateLabel = GATE_LABELS[params.gateType] ?? params.gateType
  return truncatePreview(`[审批 · ${gateLabel} · ${params.riskLevel}] ${params.title}`)
}

export function buildApprovalDecisionPrompt(params: {
  approval: Pick<CommanderApprovalApiItem, "id" | "gateType" | "riskLevel" | "title">
  decision: "approved" | "rejected" | "cancelled"
  selectedOption?: string | null
  note?: string | null
}): string {
  const gateLabel = GATE_LABELS[params.approval.gateType] ?? params.approval.gateType
  const statusLabel =
    params.decision === "approved"
      ? "APPROVED（人类已批准）"
      : params.decision === "rejected"
        ? "REJECTED（人类已打回，需按意见调整）"
        : "CANCELLED（人类已取消该请求）"

  const lines = [
    "[HUMAN APPROVAL DECISION]",
    `Approval ID: ${params.approval.id}`,
    `Gate: ${params.approval.gateType} (${gateLabel}) | Risk: ${params.approval.riskLevel}`,
    `Title: ${params.approval.title}`,
    `Decision: ${statusLabel}`,
  ]
  if (params.selectedOption?.trim()) {
    lines.push(`Selected Option: ${params.selectedOption.trim()}`)
  }
  if (params.note?.trim()) {
    lines.push(`Human Feedback: ${params.note.trim()}`)
  }
  if (params.decision === "approved") {
    lines.push("Proceed with the approved action cleanly. Continue enforcing acceptance criteria and human gates.")
  } else if (params.decision === "rejected") {
    lines.push(
      "Do NOT proceed with the rejected action. Incorporate the human feedback, adjust your plan or follow up with workers, and only re-request approval when ready.",
    )
  } else {
    lines.push("Stop the pending path and summarize current clean state to the user if needed.")
  }
  lines.push("[/HUMAN APPROVAL DECISION]")
  return lines.join("\n")
}

// ---------------------------------------------------------------------------
// Virtual Commander Control Room Workspace
// ---------------------------------------------------------------------------

const CONTROL_ROOM_README = `# Fourth Spark Commander Control Room

This directory is the isolated control-room workspace for Fourth Spark's global Commander Agent.

- **No business repository source code lives here.**
- Inspect business repositories via read-only MCP tools (\`list_repos\`, \`get_repo_overview\`, \`search_repo_code\`, \`read_repo_file\`).
- Delegate code changes and execution to business repositories via \`dispatch_task\`, then end your turn and wait for automatic wake-up once delegated tasks complete (**never run \`sleep\` or polling loops**).
- Surface plan sign-offs, escalations, merges, and external side-effects to the human via \`request_human_approval\`.
`

const CONTROL_ROOM_GITIGNORE = `opencode.json
scratch/
reports/
.DS_Store
`

function buildCommanderAgentReadme(agentKey: string, agentName?: string | null): string {
  const label = agentName?.trim() ? `${agentName.trim()} (\`${agentKey}\`)` : `\`${agentKey}\``
  return `# Fourth Spark Commander Control Room — ${label}

This directory is the isolated execution PWD for Commander ${label}.

- **No business repository source code lives here.**
- Inspect business repositories via read-only MCP tools (\`list_repo_profiles\`, \`get_repo_profile\`, \`list_repos\`, \`get_repo_overview\`, \`search_repo_code\`, \`read_repo_file\`).
- Delegate code changes and execution to business repositories via \`dispatch_task\`, then end your turn and wait for automatic wake-up once delegated tasks complete (**never run \`sleep\` or polling loops**).
- Surface plan sign-offs, escalations, merges, and external side-effects to the human via \`request_human_approval\`.

## Directory Layout

- \`scratch/\` — temporary notes, checklists, or throwaway analysis scripts
- \`reports/\` — cross-repo decision briefs, synthesis summaries, and review artifacts
`
}

function buildCommanderAgentInstructionsFile(agentKey: string, agentName?: string | null): string {
  const label = agentName?.trim() ? `${agentName.trim()} (${agentKey})` : agentKey
  return `# Commander Control Room Instructions (${label})

You are operating inside an isolated Fourth Spark Commander control room directory — NOT inside a business repository.

- Never edit business repository source code directly; delegate all code changes via \`dispatch_task\` with clear \`repo\`, \`risk_level\`, \`acceptance_criteria\`, and \`max_rounds\`.
- After dispatching sub-tasks (or follow-ups), briefly summarize the dispatched list and **end your turn immediately**. Never run shell \`sleep\`, timers, or polling loops; Fourth Spark automatically wakes you when delegated tasks finish or need attention.
- Keep temporary working files under \`./scratch/\` and durable briefs under \`./reports/\`.
- Do not traverse upward into parent Fourth Spark runtime data directories (logs, database, credentials, or server configs).
`
}

export interface EnsureCommanderAgentWorkspaceOptions {
  agentName?: string | null
  env?: Record<string, string | undefined>
  initGitBoundary?: boolean
}

/**
 * Ensure an isolated execution PWD exists for a specific Commander agent at
 * `<DATA_DIR>/commander/<sanitizedAgentId>/` with `scratch/`, `reports/`,
 * `README.md`, `AGENTS.md`, `CLAUDE.md`, `.gitignore`, and a lightweight `.git`
 * root boundary that stops CLI runtimes from walking up into `~/.fourth-spark/` or `~`.
 */
export function ensureCommanderAgentWorkspace(
  agentId?: string | null,
  opts?: EnsureCommanderAgentWorkspaceOptions,
): string {
  const agentKey = sanitizeCommanderWorkspaceKey(agentId)
  const localPath = getCommanderAgentWorkspaceDir(agentKey, opts?.env)
  try {
    mkdirSync(join(localPath, "scratch"), { recursive: true })
    mkdirSync(join(localPath, "reports"), { recursive: true })

    const files: Array<[string, string]> = [
      ["README.md", buildCommanderAgentReadme(agentKey, opts?.agentName)],
      ["AGENTS.md", buildCommanderAgentInstructionsFile(agentKey, opts?.agentName)],
      ["CLAUDE.md", buildCommanderAgentInstructionsFile(agentKey, opts?.agentName)],
      [".gitignore", CONTROL_ROOM_GITIGNORE],
    ]
    for (const [filename, content] of files) {
      const target = join(localPath, filename)
      if (!existsSync(target)) {
        writeFileSync(target, content, "utf-8")
      }
    }

    if (opts?.initGitBoundary !== false && !existsSync(join(localPath, ".git"))) {
      try {
        execFileSync("git", ["init", "-q"], { cwd: localPath, stdio: "ignore", timeout: 5_000 })
      } catch (gitErr) {
        logger.debug({ err: gitErr, localPath }, "skipped git boundary init for commander control room")
      }
    }
  } catch (err) {
    logger.warn({ err, localPath, agentKey }, "failed to initialize per-commander control room directory")
  }
  return localPath
}

export async function ensureCommanderWorkspace(): Promise<typeof repos.$inferSelect> {
  const localPath = getCommanderWorkspaceDir()
  try {
    mkdirSync(localPath, { recursive: true })
    const readmePath = join(localPath, "README.md")
    if (!existsSync(readmePath)) {
      writeFileSync(readmePath, CONTROL_ROOM_README, "utf-8")
    }
  } catch (err) {
    logger.warn({ err, localPath }, "failed to initialize commander control room directory")
  }
  // Ensure the default global commander also has its dedicated isolated PWD ready.
  ensureCommanderAgentWorkspace(DEFAULT_COMMANDER_WORKSPACE_KEY, { agentName: "总指挥官" })

  const [existing] = await db.select().from(repos).where(eq(repos.id, COMMANDER_WORKSPACE_ID)).limit(1)
  if (existing) {
    if (
      existing.kind !== COMMANDER_WORKSPACE_KIND ||
      existing.localPath !== localPath ||
      existing.worktreeEnabled !== 0
    ) {
      const now = Date.now()
      const [updated] = await db
        .update(repos)
        .set({
          kind: COMMANDER_WORKSPACE_KIND,
          localPath,
          worktreeEnabled: 0,
          updatedAt: now,
        })
        .where(eq(repos.id, COMMANDER_WORKSPACE_ID))
        .returning()
      return updated ?? existing
    }
    return existing
  }

  const now = Date.now()
  const row: typeof repos.$inferInsert = {
    id: COMMANDER_WORKSPACE_ID,
    name: COMMANDER_WORKSPACE_NAME,
    gitUrl: "",
    localPath,
    runtimeType: "opencode",
    status: "inactive",
    worktreeEnabled: 0,
    kind: COMMANDER_WORKSPACE_KIND,
    createdAt: now,
    updatedAt: now,
  }
  await db.insert(repos).values(row).onConflictDoNothing()
  const [created] = await db.select().from(repos).where(eq(repos.id, COMMANDER_WORKSPACE_ID)).limit(1)
  return created ?? (row as typeof repos.$inferSelect)
}

export async function isCommanderSession(sessionId?: string | null, repoId?: string | null): Promise<boolean> {
  if (isCommanderWorkspaceId(repoId)) return true
  if (!sessionId) return false
  try {
    const [row] = await db
      .select({
        repoId: sessionsTable.repoId,
        customAgentId: sessionsTable.customAgentId,
      })
      .from(sessionsTable)
      .where(eq(sessionsTable.id, sessionId))
      .limit(1)
    if (!row) return false
    if (isCommanderWorkspaceId(row.repoId)) return true
    if (!row.customAgentId) return false
    const [agent] = await db
      .select({ role: customAgents.role })
      .from(customAgents)
      .where(eq(customAgents.id, row.customAgentId))
      .limit(1)
    return agent?.role === "commander"
  } catch {
    return false
  }
}

// ---------------------------------------------------------------------------
// Approval Gate CRUD & Decision Loop
// ---------------------------------------------------------------------------

type ApprovalRow = typeof commanderApprovals.$inferSelect

function toApprovalApiItem(row: ApprovalRow): CommanderApprovalApiItem {
  return {
    id: row.id,
    sessionId: row.sessionId,
    repoId: row.repoId,
    gateType: normalizeGateType(row.gateType),
    riskLevel: normalizeRiskLevel(row.riskLevel, "L2"),
    title: row.title,
    summary: row.summary,
    evidence: Array.isArray(row.evidence) ? row.evidence : [],
    risks: Array.isArray(row.risks) ? row.risks : [],
    options: Array.isArray(row.options) ? row.options : [],
    relatedDelegationIds: Array.isArray(row.relatedDelegationIds) ? row.relatedDelegationIds : [],
    relatedPrUrl: row.relatedPrUrl ?? null,
    status: (row.status as ApprovalStatus) || "pending",
    decisionNote: row.decisionNote ?? null,
    decidedOption: row.decidedOption ?? null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    decidedAt: row.decidedAt ?? null,
  }
}

export async function createCommanderApproval(params: CreateApprovalParams): Promise<CommanderApprovalApiItem> {
  const title = params.title.trim()
  const summary = params.summary.trim()
  if (!params.sessionId?.trim()) {
    throw new CommanderError("缺少 sessionId", 400)
  }
  if (!title) {
    throw new CommanderError("审批标题 title 不能为空", 400)
  }
  if (!summary) {
    throw new CommanderError("审批简报 summary 不能为空", 400)
  }

  const [sessionRow] = await db
    .select({ id: sessionsTable.id, repoId: sessionsTable.repoId })
    .from(sessionsTable)
    .where(eq(sessionsTable.id, params.sessionId))
    .limit(1)
  if (!sessionRow) {
    throw new CommanderError(`未找到会话 (${params.sessionId})`, 404)
  }

  const repoId = params.repoId?.trim() || sessionRow.repoId || COMMANDER_WORKSPACE_ID
  const gateType = normalizeGateType(params.gateType)
  const riskLevel = normalizeRiskLevel(params.riskLevel, gateType === "external" || gateType === "merge" ? "L3" : "L2")
  const now = Date.now()
  const id = `apr_${randomUUID().replace(/-/g, "").slice(0, 12)}`

  const row: typeof commanderApprovals.$inferInsert = {
    id,
    sessionId: sessionRow.id,
    repoId,
    gateType,
    riskLevel,
    title: title.slice(0, 200),
    summary: summary.slice(0, 4_000),
    evidence: (params.evidence ?? [])
      .map((s) => s.trim())
      .filter(Boolean)
      .slice(0, 20),
    risks: (params.risks ?? [])
      .map((s) => s.trim())
      .filter(Boolean)
      .slice(0, 15),
    options: (params.options ?? [])
      .map((s) => s.trim())
      .filter(Boolean)
      .slice(0, 6),
    relatedDelegationIds: (params.relatedDelegationIds ?? [])
      .map((s) => s.trim())
      .filter(Boolean)
      .slice(0, 20),
    relatedPrUrl: params.relatedPrUrl?.trim() || null,
    status: "pending",
    decisionNote: null,
    decidedOption: null,
    createdAt: now,
    updatedAt: now,
    decidedAt: null,
  }

  await db.insert(commanderApprovals).values(row)

  await recordInboxEvent({
    sessionId: sessionRow.id,
    repoId,
    eventType: "needs_input",
    previewText: formatApprovalInboxPreview({ gateType, riskLevel, title }),
    eventAt: now,
  })

  logger.info({ approvalId: id, sessionId: sessionRow.id, gateType, riskLevel }, "Created commander approval gate")
  return toApprovalApiItem(row as ApprovalRow)
}

export async function listCommanderApprovals(filters?: {
  status?: ApprovalStatus
  sessionId?: string
  limit?: number
}): Promise<CommanderApprovalApiItem[]> {
  const conditions = []
  if (filters?.status) conditions.push(eq(commanderApprovals.status, filters.status))
  if (filters?.sessionId) conditions.push(eq(commanderApprovals.sessionId, filters.sessionId))

  const rows = await db
    .select()
    .from(commanderApprovals)
    .where(conditions.length > 0 ? and(...conditions) : undefined)
    .orderBy(desc(commanderApprovals.createdAt))
    .limit(filters?.limit ?? 100)

  return rows.map(toApprovalApiItem)
}

export async function getCommanderApproval(id: string): Promise<CommanderApprovalApiItem | null> {
  const [row] = await db.select().from(commanderApprovals).where(eq(commanderApprovals.id, id)).limit(1)
  return row ? toApprovalApiItem(row) : null
}

export async function decideCommanderApproval(
  id: string,
  params: DecideApprovalParams,
): Promise<{ approval: CommanderApprovalApiItem; woken: boolean }> {
  const [existing] = await db.select().from(commanderApprovals).where(eq(commanderApprovals.id, id)).limit(1)
  if (!existing) {
    throw new CommanderError(`未找到审批单 (${id})`, 404)
  }
  if (existing.status !== "pending") {
    throw new CommanderError(`审批单已处于 ${existing.status} 状态，不能重复操作`, 409)
  }

  const now = Date.now()
  const note = params.note?.trim() || null
  const selectedOption = params.selectedOption?.trim() || null

  const [updated] = await db
    .update(commanderApprovals)
    .set({
      status: params.decision,
      decisionNote: note,
      decidedOption: selectedOption,
      decidedAt: now,
      updatedAt: now,
    })
    .where(eq(commanderApprovals.id, id))
    .returning()

  const approval = toApprovalApiItem(updated ?? existing)

  // Wake the Commander session with the structured human decision
  let woken = false
  try {
    const client = await getSessionClient(approval.repoId, approval.sessionId, { load: true })
    if (client) {
      const decisionPrompt = buildApprovalDecisionPrompt({
        approval,
        decision: params.decision,
        selectedOption,
        note,
      })
      const runtimeType = await getSessionRuntimeType(approval.sessionId)
      await client.prompt(
        approval.sessionId,
        decisionPrompt,
        isSessionConfigRuntime(runtimeType) ? {} : { variant: DEFAULT_VARIANT },
      )
      await db
        .update(sessionsTable)
        .set({ completedAt: null, timeUpdated: now })
        .where(eq(sessionsTable.id, approval.sessionId))
      woken = true
    }
  } catch (err) {
    logger.warn(
      { err, approvalId: id, sessionId: approval.sessionId },
      "Failed to wake commander session after approval decision",
    )
  }

  if (woken) {
    void recordInboxEvent({
      sessionId: approval.sessionId,
      repoId: approval.repoId,
      eventType: "running",
      previewText: truncatePreview(
        params.decision === "approved"
          ? `已批准：${approval.title}`
          : params.decision === "rejected"
            ? `已打回：${approval.title}`
            : `已取消：${approval.title}`,
      ),
      eventAt: now,
    })
  } else {
    void applyInboxAction(approval.sessionId, "read").catch(() => {})
  }

  logger.info(
    { approvalId: id, decision: params.decision, woken, sessionId: approval.sessionId },
    "Recorded commander approval decision",
  )

  return { approval, woken }
}
