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
// Database-backed service operations (with injectable store for testing)
// ---------------------------------------------------------------------------

export interface CommanderConfigStore {
  findConfig(id: string): Promise<CommanderConfigRecord | null>
  upsertConfig(record: CommanderConfigRecord): Promise<void>
  hasAgent(agentId: string): Promise<boolean>
  resolveActorPeerId(explicit?: string | null): Promise<string | null>
  notifyChanged?: () => void
  now?: () => number
}

async function resolveDefaultAgentIdWithStore(store: CommanderConfigStore, configId: string): Promise<string | null> {
  const candidates = configId === COMMANDER_AGENT_ID ? [COMMANDER_AGENT_ID] : [configId, COMMANDER_AGENT_ID]
  for (const candidate of candidates) {
    if (await store.hasAgent(candidate)) return candidate
  }
  return null
}

async function resolveLocalActorPeerId(explicit?: string | null): Promise<string | null> {
  if (explicit !== undefined) return cleanNullableString(explicit)
  try {
    const self = await getLocalPeerIdentity()
    return self.peerId
  } catch {
    return null
  }
}

export function createCommanderConfigService(store: CommanderConfigStore) {
  /**
   * Read Commander config without mutating the database on cache/row miss.
   * Returning in-memory defaults prevents a fresh or newly upgraded peer from
   * writing a default row with `updatedAt = Date.now()` that would overwrite an
   * older peer's customized config during initial LWW federation sync.
   */
  async function getCommanderConfigFromStore(id: string = DEFAULT_COMMANDER_CONFIG_ID): Promise<CommanderConfigRecord> {
    const configId = id.trim() || DEFAULT_COMMANDER_CONFIG_ID

    const existing = await store.findConfig(configId)
    if (existing) {
      if (!existing.agentId) {
        const resolvedAgentId = await resolveDefaultAgentIdWithStore(store, configId)
        if (resolvedAgentId) {
          return { ...existing, agentId: resolvedAgentId }
        }
      }
      return existing
    }

    const agentId = await resolveDefaultAgentIdWithStore(store, configId)
    return createDefaultCommanderConfig(configId, { agentId, updatedByPeerId: null, now: 0 })
  }

  /**
   * Persist an explicit Commander config update (inserting the row on first write).
   */
  async function updateCommanderConfigInStore(
    patch: CommanderConfigPatch,
    id: string = DEFAULT_COMMANDER_CONFIG_ID,
  ): Promise<CommanderConfigRecord> {
    const configId = id.trim() || DEFAULT_COMMANDER_CONFIG_ID

    if (typeof patch.agentId === "string" && patch.agentId.trim()) {
      const targetAgentId = patch.agentId.trim()
      if (!(await store.hasAgent(targetAgentId))) {
        throw new CommanderError(`未找到指定的指挥官 Agent (${targetAgentId})`, 404)
      }
    }

    const now = store.now ? store.now() : Date.now()
    const [existing, updatedByPeerId] = await Promise.all([
      store.findConfig(configId),
      store.resolveActorPeerId(patch.updatedByPeerId),
    ])

    let base: CommanderConfigRecord
    if (existing) {
      if (!existing.agentId) {
        const resolvedAgentId = await resolveDefaultAgentIdWithStore(store, configId)
        base = resolvedAgentId ? { ...existing, agentId: resolvedAgentId } : existing
      } else {
        base = existing
      }
    } else {
      const agentId = await resolveDefaultAgentIdWithStore(store, configId)
      base = createDefaultCommanderConfig(configId, { agentId, updatedByPeerId, now })
    }

    const merged = mergeCommanderConfigUpdate(base, { ...patch, updatedByPeerId }, now)
    await store.upsertConfig(merged)
    store.notifyChanged?.()
    return merged
  }

  return {
    getCommanderConfig: getCommanderConfigFromStore,
    updateCommanderConfig: updateCommanderConfigInStore,
  }
}

const dbCommanderConfigStore: CommanderConfigStore = {
  async findConfig(id) {
    const [row] = await db.select().from(commanderConfig).where(eq(commanderConfig.id, id)).limit(1)
    return row ? toCommanderConfigRecord(row) : null
  },
  async upsertConfig(record) {
    await db
      .insert(commanderConfig)
      .values(record)
      .onConflictDoUpdate({
        target: commanderConfig.id,
        set: {
          agentId: record.agentId,
          repoScope: record.repoScope,
          routingPolicy: record.routingPolicy,
          governancePolicy: record.governancePolicy,
          updatedByPeerId: record.updatedByPeerId,
          updatedAt: record.updatedAt,
        },
      })
  },
  async hasAgent(agentId) {
    const [agent] = await db
      .select({ id: customAgents.id })
      .from(customAgents)
      .where(eq(customAgents.id, agentId))
      .limit(1)
    return Boolean(agent)
  },
  resolveActorPeerId: resolveLocalActorPeerId,
  notifyChanged: () => notifyAssetChanged("commander_config"),
}

const defaultCommanderConfigService = createCommanderConfigService(dbCommanderConfigStore)

export async function getCommanderConfig(id: string = DEFAULT_COMMANDER_CONFIG_ID): Promise<CommanderConfigRecord> {
  return defaultCommanderConfigService.getCommanderConfig(id)
}

export async function updateCommanderConfig(
  patch: CommanderConfigPatch,
  id: string = DEFAULT_COMMANDER_CONFIG_ID,
): Promise<CommanderConfigRecord> {
  return defaultCommanderConfigService.updateCommanderConfig(patch, id)
}
