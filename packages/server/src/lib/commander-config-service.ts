import { eq } from "drizzle-orm"
import { db } from "../db/index"
import {
  type CommanderGovernancePolicy,
  type CommanderRepoScope,
  type CommanderRoutingPolicy,
  commanderConfig,
  customAgents,
} from "../db/schema"
import { CommanderError } from "./commander-service"
import { getLocalPeerIdentity } from "./peers/identity"
import { notifyAssetChanged } from "./peers/sync-engine"
import { COMMANDER_AGENT_ID } from "./system-agents"

export const DEFAULT_COMMANDER_CONFIG_ID = COMMANDER_AGENT_ID

export const DEFAULT_FALLBACK_ORDER = ["antigravity", "claude-code", "codex", "opencode"] as const

export const DEFAULT_REPO_SCOPE: CommanderRepoScope = {
  mode: "all",
}

export const DEFAULT_ROUTING_POLICY: CommanderRoutingPolicy = {
  byRiskLevel: {},
  fallbackOrder: [...DEFAULT_FALLBACK_ORDER],
  maxConcurrencyPerNode: 4,
}

export const DEFAULT_GOVERNANCE_POLICY: CommanderGovernancePolicy = {
  defaultMaxRounds: 3,
  requirePlanApprovalForL3: true,
  globalRedlines: [],
}

export interface CommanderConfigRecord {
  id: string
  agentId: string | null
  repoScope: CommanderRepoScope
  routingPolicy: CommanderRoutingPolicy
  governancePolicy: CommanderGovernancePolicy
  updatedByPeerId: string | null
  createdAt: number
  updatedAt: number
}

export interface CommanderConfigPatch {
  agentId?: string | null
  repoScope?: Partial<CommanderRepoScope>
  routingPolicy?: {
    byRiskLevel?: Partial<CommanderRoutingPolicy["byRiskLevel"]>
    fallbackOrder?: string[]
    maxConcurrencyPerNode?: number
  }
  governancePolicy?: Partial<CommanderGovernancePolicy>
  updatedByPeerId?: string | null
}

// ---------------------------------------------------------------------------
// Pure normalization & merge helpers
// ---------------------------------------------------------------------------

function cleanStringList(values: readonly string[] | null | undefined): string[] {
  if (!Array.isArray(values)) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of values) {
    if (typeof item !== "string") continue
    const trimmed = item.trim()
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push(trimmed)
  }
  return out
}

function cleanNullableString(value: string | null | undefined): string | null {
  if (value == null) return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback
  const rounded = Math.trunc(value)
  if (rounded < min) return min
  if (rounded > max) return max
  return rounded
}

export function normalizeRepoScope(raw: Partial<CommanderRepoScope> | null | undefined): CommanderRepoScope {
  const mode = raw?.mode === "include" || raw?.mode === "exclude" ? raw.mode : "all"
  if (mode === "all") {
    return { mode: "all" }
  }
  const repoKeys = cleanStringList(raw?.repoKeys)
  const domains = cleanStringList(raw?.domains)
  return {
    mode,
    ...(repoKeys.length > 0 ? { repoKeys } : {}),
    ...(domains.length > 0 ? { domains } : {}),
  }
}

export function normalizeRoutingPolicy(
  raw: CommanderConfigPatch["routingPolicy"] | CommanderRoutingPolicy | null | undefined,
): CommanderRoutingPolicy {
  const byRiskRaw = raw?.byRiskLevel ?? {}
  const byRiskLevel: CommanderRoutingPolicy["byRiskLevel"] = {}
  for (const level of ["L0", "L1", "L2", "L3"] as const) {
    if (level in byRiskRaw) {
      byRiskLevel[level] = cleanNullableString(byRiskRaw[level])
    }
  }

  const cleanedFallback = cleanStringList(raw?.fallbackOrder)
  const fallbackOrder = cleanedFallback.length > 0 ? cleanedFallback : [...DEFAULT_FALLBACK_ORDER]
  const maxConcurrencyPerNode = clampInt(
    raw?.maxConcurrencyPerNode,
    DEFAULT_ROUTING_POLICY.maxConcurrencyPerNode,
    1,
    64,
  )

  return {
    byRiskLevel,
    fallbackOrder,
    maxConcurrencyPerNode,
  }
}

export function normalizeGovernancePolicy(
  raw: Partial<CommanderGovernancePolicy> | null | undefined,
): CommanderGovernancePolicy {
  return {
    defaultMaxRounds: clampInt(raw?.defaultMaxRounds, DEFAULT_GOVERNANCE_POLICY.defaultMaxRounds, 1, 20),
    requirePlanApprovalForL3:
      typeof raw?.requirePlanApprovalForL3 === "boolean"
        ? raw.requirePlanApprovalForL3
        : DEFAULT_GOVERNANCE_POLICY.requirePlanApprovalForL3,
    globalRedlines: cleanStringList(raw?.globalRedlines),
  }
}

export function createDefaultCommanderConfig(
  id: string = DEFAULT_COMMANDER_CONFIG_ID,
  options?: { agentId?: string | null; updatedByPeerId?: string | null; now?: number },
): CommanderConfigRecord {
  const now = options?.now ?? Date.now()
  return {
    id,
    agentId: options?.agentId ?? null,
    repoScope: { ...DEFAULT_REPO_SCOPE },
    routingPolicy: {
      byRiskLevel: {},
      fallbackOrder: [...DEFAULT_FALLBACK_ORDER],
      maxConcurrencyPerNode: DEFAULT_ROUTING_POLICY.maxConcurrencyPerNode,
    },
    governancePolicy: {
      defaultMaxRounds: DEFAULT_GOVERNANCE_POLICY.defaultMaxRounds,
      requirePlanApprovalForL3: DEFAULT_GOVERNANCE_POLICY.requirePlanApprovalForL3,
      globalRedlines: [],
    },
    updatedByPeerId: cleanNullableString(options?.updatedByPeerId),
    createdAt: now,
    updatedAt: now,
  }
}

type CommanderConfigRow = typeof commanderConfig.$inferSelect

export function toCommanderConfigRecord(row: CommanderConfigRow): CommanderConfigRecord {
  return {
    id: row.id,
    agentId: row.agentId ?? null,
    repoScope: normalizeRepoScope(row.repoScope),
    routingPolicy: normalizeRoutingPolicy(row.routingPolicy),
    governancePolicy: normalizeGovernancePolicy(row.governancePolicy),
    updatedByPeerId: row.updatedByPeerId ?? null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }
}

export function mergeCommanderConfigUpdate(
  existing: CommanderConfigRecord,
  patch: CommanderConfigPatch,
  now = Date.now(),
): CommanderConfigRecord {
  const nextRepoScope =
    patch.repoScope !== undefined
      ? normalizeRepoScope({
          mode: patch.repoScope.mode ?? existing.repoScope.mode,
          repoKeys: patch.repoScope.repoKeys !== undefined ? patch.repoScope.repoKeys : existing.repoScope.repoKeys,
          domains: patch.repoScope.domains !== undefined ? patch.repoScope.domains : existing.repoScope.domains,
        })
      : existing.repoScope

  const nextRoutingPolicy =
    patch.routingPolicy !== undefined
      ? normalizeRoutingPolicy({
          byRiskLevel: {
            ...existing.routingPolicy.byRiskLevel,
            ...(patch.routingPolicy.byRiskLevel ?? {}),
          },
          fallbackOrder:
            patch.routingPolicy.fallbackOrder !== undefined
              ? patch.routingPolicy.fallbackOrder
              : existing.routingPolicy.fallbackOrder,
          maxConcurrencyPerNode:
            patch.routingPolicy.maxConcurrencyPerNode !== undefined
              ? patch.routingPolicy.maxConcurrencyPerNode
              : existing.routingPolicy.maxConcurrencyPerNode,
        })
      : existing.routingPolicy

  const nextGovernancePolicy =
    patch.governancePolicy !== undefined
      ? normalizeGovernancePolicy({
          defaultMaxRounds:
            patch.governancePolicy.defaultMaxRounds !== undefined
              ? patch.governancePolicy.defaultMaxRounds
              : existing.governancePolicy.defaultMaxRounds,
          requirePlanApprovalForL3:
            patch.governancePolicy.requirePlanApprovalForL3 !== undefined
              ? patch.governancePolicy.requirePlanApprovalForL3
              : existing.governancePolicy.requirePlanApprovalForL3,
          globalRedlines:
            patch.governancePolicy.globalRedlines !== undefined
              ? patch.governancePolicy.globalRedlines
              : existing.governancePolicy.globalRedlines,
        })
      : existing.governancePolicy

  return {
    id: existing.id,
    agentId: patch.agentId !== undefined ? cleanNullableString(patch.agentId) : existing.agentId,
    repoScope: nextRepoScope,
    routingPolicy: nextRoutingPolicy,
    governancePolicy: nextGovernancePolicy,
    updatedByPeerId:
      patch.updatedByPeerId !== undefined ? cleanNullableString(patch.updatedByPeerId) : existing.updatedByPeerId,
    createdAt: existing.createdAt,
    updatedAt: now,
  }
}

// ---------------------------------------------------------------------------
// Database-backed service operations
// ---------------------------------------------------------------------------

async function resolveDefaultAgentId(configId: string): Promise<string | null> {
  const candidates = configId === COMMANDER_AGENT_ID ? [COMMANDER_AGENT_ID] : [configId, COMMANDER_AGENT_ID]
  for (const candidate of candidates) {
    const [agent] = await db
      .select({ id: customAgents.id })
      .from(customAgents)
      .where(eq(customAgents.id, candidate))
      .limit(1)
    if (agent) return agent.id
  }
  return null
}

async function resolveActorPeerId(explicit?: string | null): Promise<string | null> {
  if (explicit !== undefined) return cleanNullableString(explicit)
  try {
    const self = await getLocalPeerIdentity()
    return self.peerId
  } catch {
    return null
  }
}

export async function getCommanderConfig(id: string = DEFAULT_COMMANDER_CONFIG_ID): Promise<CommanderConfigRecord> {
  const configId = id.trim() || DEFAULT_COMMANDER_CONFIG_ID

  const [existing] = await db.select().from(commanderConfig).where(eq(commanderConfig.id, configId)).limit(1)
  if (existing) {
    const normalized = toCommanderConfigRecord(existing)
    // Seamless compatibility: if agentId was null (e.g., seeded before system-commander existed),
    // link it lazily once the matching custom_agent is available.
    if (!normalized.agentId) {
      const resolvedAgentId = await resolveDefaultAgentId(configId)
      if (resolvedAgentId) {
        await db.update(commanderConfig).set({ agentId: resolvedAgentId }).where(eq(commanderConfig.id, configId))
        return { ...normalized, agentId: resolvedAgentId }
      }
    }
    return normalized
  }

  const [agentId, updatedByPeerId] = await Promise.all([resolveDefaultAgentId(configId), resolveActorPeerId()])
  const defaults = createDefaultCommanderConfig(configId, { agentId, updatedByPeerId })

  await db.insert(commanderConfig).values(defaults).onConflictDoNothing()
  const [created] = await db.select().from(commanderConfig).where(eq(commanderConfig.id, configId)).limit(1)
  return created ? toCommanderConfigRecord(created) : defaults
}

export async function updateCommanderConfig(
  patch: CommanderConfigPatch,
  id: string = DEFAULT_COMMANDER_CONFIG_ID,
): Promise<CommanderConfigRecord> {
  const configId = id.trim() || DEFAULT_COMMANDER_CONFIG_ID
  const current = await getCommanderConfig(configId)

  if (typeof patch.agentId === "string" && patch.agentId.trim()) {
    const targetAgentId = patch.agentId.trim()
    const [agent] = await db
      .select({ id: customAgents.id })
      .from(customAgents)
      .where(eq(customAgents.id, targetAgentId))
      .limit(1)
    if (!agent) {
      throw new CommanderError(`未找到指定的指挥官 Agent (${targetAgentId})`, 404)
    }
  }

  const updatedByPeerId = await resolveActorPeerId(patch.updatedByPeerId)
  const merged = mergeCommanderConfigUpdate(current, { ...patch, updatedByPeerId })

  await db
    .update(commanderConfig)
    .set({
      agentId: merged.agentId,
      repoScope: merged.repoScope,
      routingPolicy: merged.routingPolicy,
      governancePolicy: merged.governancePolicy,
      updatedByPeerId: merged.updatedByPeerId,
      updatedAt: merged.updatedAt,
    })
    .where(eq(commanderConfig.id, configId))

  notifyAssetChanged("commander_config")
  return merged
}
