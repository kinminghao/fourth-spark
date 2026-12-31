import { mkdir, readFile, stat, writeFile } from "node:fs/promises"
import { dirname } from "node:path"
import { asc, eq, gt, inArray, isNull } from "drizzle-orm"
import { db } from "../../db/index"
import {
  type AgentRuntimeConfigs,
  agentMemories,
  type CommanderGovernancePolicy,
  type CommanderRepoProfileStatus,
  type CommanderRepoProfileStructured,
  type CommanderRepoScope,
  type CommanderRoutingPolicy,
  commanderConfig,
  commanderRepoProfiles,
  customAgentFragments,
  customAgents,
  gitHosts,
  type MemoryVersion,
  type PeerSyncScope,
  peers as peersTable,
  promptFragments,
  sessions as sessionsTable,
  settings,
  syncTombstones,
} from "../../db/schema"
import { logger } from "../../middleware/logger"
import { globalInstructionPath } from "../../routes/agents-md"
import {
  ANTIGRAVITY_BLACKLIST_SETTING_KEY,
  invalidateCommandBlacklistCache,
} from "../../runtimes/antigravity/blacklist"
import { getLocalPeerIdentity, getPeerSyncScope } from "./identity"
import { type PeerRow, peerManager } from "./peer-manager"
import type { PeerSyncEntityType, PeerSyncSummary } from "./types"

const SYNC_RUNTIMES = ["opencode", "claude-code", "antigravity", "codex"] as const
const AGENTS_MD_TS_PREFIX = "sync_agents_md_ts:"

/**
 * Settings key prefixes that are strictly machine-local or account/credential-related
 * and MUST NEVER be synchronized across peers.
 */
const LOCAL_ONLY_SETTING_PREFIXES = [
  "peer_",
  "sync_",
  "cloud_",
  "worker_",
  "account_",
  "auth_",
  "oauth_",
  "lease_",
] as const

const LOCAL_ONLY_SETTING_KEYS = new Set<string>(["work_project_order"])

export function isSyncableSettingKey(key: string): boolean {
  if (!key) return false
  if (LOCAL_ONLY_SETTING_KEYS.has(key)) return false
  for (const prefix of LOCAL_ONLY_SETTING_PREFIXES) {
    if (key.startsWith(prefix)) return false
  }
  return true
}

export interface SyncPromptFragmentPayload {
  id: string
  name: string
  content: string
  sortOrder: number
  createdAt: number
  updatedAt: number
}

export interface SyncCustomAgentPayload {
  id: string
  name: string
  description: string
  role?: string
  runtimeType: string | null
  baseAgent: string
  model: string | null
  variant: string | null
  mode: string | null
  runtimeConfigs?: AgentRuntimeConfigs
  systemPrompt: string
  systemPromptPosition: number
  isSystem: number
  memoryEnabled: number
  memoryModel: string | null
  sortOrder: number
  createdAt: number
  updatedAt: number
  fragmentIds: string[]
}

export interface SyncAgentMemoryPayload {
  id: string
  customAgentId: string
  sessionId: string | null
  mergedFrom: string[] | null
  content: string
  category: string
  importance: number
  supersededBy: string | null
  history: MemoryVersion[]
  createdAt: number
  updatedAt: number
}

export interface SyncGitHostPayload {
  id: string
  host: string
  platform: string
  name: string
  token: string
  createdAt: number
  updatedAt: number
}

export interface SyncSettingPayload {
  key: string
  value: string
  updatedAt: number
}

export interface SyncAgentsMdPayload {
  runtimeType: string
  content: string
  updatedAt: number
}

export interface SyncCommanderRepoProfilePayload {
  repoKey: string
  displayName: string
  gitUrl: string | null
  domainGroup: string
  summaryOneLiner: string | null
  structuredData: CommanderRepoProfileStructured | null
  profileMarkdown: string | null
  humanNotes: string
  pinnedFields: string[]
  status: CommanderRepoProfileStatus
  analyzedCommitSha: string | null
  analyzedBranch: string | null
  analyzedPeerId: string | null
  analyzedAt: number | null
  lastDelegationId: string | null
  lastError: string | null
  updatedByPeerId: string | null
  createdAt: number
  updatedAt: number
}

export interface SyncCommanderConfigPayload {
  id: string
  agentId: string | null
  repoScope: CommanderRepoScope
  routingPolicy: CommanderRoutingPolicy
  governancePolicy: CommanderGovernancePolicy
  updatedByPeerId: string | null
  createdAt: number
  updatedAt: number
}

export interface SyncTombstonePayload {
  entityType: string
  entityId: string
  deletedAt: number
  deletedByPeerId: string | null
}

export interface SyncDeltaPayload {
  sourcePeerId: string
  sourcePeerName: string
  exportedAt: number
  since: number
  promptFragments: SyncPromptFragmentPayload[]
  customAgents: SyncCustomAgentPayload[]
  agentMemories: SyncAgentMemoryPayload[]
  gitHosts: SyncGitHostPayload[]
  settings: SyncSettingPayload[]
  agentsMd: SyncAgentsMdPayload[]
  commanderRepoProfiles?: SyncCommanderRepoProfilePayload[]
  commanderConfigs?: SyncCommanderConfigPayload[]
  tombstones: SyncTombstonePayload[]
}

export interface SyncApplyResult {
  applied: number
  conflictsResolved: number
  details: PeerSyncSummary["details"]
  changedEntities: string[]
}

/**
 * Deterministic LWW tie-breaker: newer `updatedAt` wins; exact tie resolves by peerId lexicographic order.
 */
export function incomingWinsLww(
  incomingUpdatedAt: number,
  localUpdatedAt: number,
  incomingPeerId: string,
  localPeerId: string,
): boolean {
  if (incomingUpdatedAt !== localUpdatedAt) {
    return incomingUpdatedAt > localUpdatedAt
  }
  return incomingPeerId > localPeerId
}

/**
 * Merge two memory version histories by deduplicating `(ts, action, content)` and sorting chronologically.
 */
export function mergeMemoryHistory(
  localHistory: readonly MemoryVersion[] | null | undefined,
  incomingHistory: readonly MemoryVersion[] | null | undefined,
): MemoryVersion[] {
  const seen = new Set<string>()
  const merged: MemoryVersion[] = []
  for (const item of [...(localHistory ?? []), ...(incomingHistory ?? [])]) {
    if (!item) continue
    const key = `${item.ts}|${item.action}|${item.content}`
    if (seen.has(key)) continue
    seen.add(key)
    merged.push(item)
  }
  merged.sort((a, b) => a.ts - b.ts)
  return merged
}

export interface CommanderAssetsSyncStore {
  getProfile(repoKey: string): Promise<SyncCommanderRepoProfilePayload | null>
  upsertProfile(profile: SyncCommanderRepoProfilePayload): Promise<void>
  deleteProfile(repoKey: string): Promise<void>
  getConfig(id: string): Promise<SyncCommanderConfigPayload | null>
  upsertConfig(config: SyncCommanderConfigPayload): Promise<void>
  deleteConfig(id: string): Promise<void>
  hasAgent(agentId: string): Promise<boolean>
}

const VALID_SYNC_PROFILE_STATUSES = new Set<CommanderRepoProfileStatus>([
  "empty",
  "refreshing",
  "ready",
  "stale",
  "failed",
])

function normalizeSyncProfileStatus(raw: string | null | undefined): CommanderRepoProfileStatus {
  if (raw && VALID_SYNC_PROFILE_STATUSES.has(raw as CommanderRepoProfileStatus)) {
    return raw as CommanderRepoProfileStatus
  }
  return "empty"
}

/**
 * Determine whether an incoming commander repo profile should overwrite a local row.
 * - Never applies transient `refreshing` payloads from remote peers.
 * - Protects a locally `refreshing` row from same-or-older incoming timestamps.
 * - Otherwise enforces deterministic LWW via `incomingWinsLww`.
 */
export function shouldApplyCommanderProfileSync(
  local: Pick<SyncCommanderRepoProfilePayload, "status" | "updatedAt"> | null | undefined,
  incoming: Pick<SyncCommanderRepoProfilePayload, "status" | "updatedAt">,
  sourcePeerId: string,
  localPeerId: string,
): { apply: boolean; conflict: boolean } {
  if (incoming.status === "refreshing") {
    return { apply: false, conflict: false }
  }
  if (!local) {
    return { apply: true, conflict: false }
  }
  if (local.status === "refreshing" && incoming.updatedAt <= local.updatedAt) {
    return { apply: false, conflict: false }
  }
  if (incomingWinsLww(incoming.updatedAt, local.updatedAt, sourcePeerId, localPeerId)) {
    return { apply: true, conflict: local.updatedAt !== incoming.updatedAt }
  }
  return { apply: false, conflict: false }
}

async function applyCommanderRepoProfilesToStore(params: {
  store: CommanderAssetsSyncStore
  profiles: readonly SyncCommanderRepoProfilePayload[] | undefined
  isTombstoned: (entityType: string, entityId: string, updatedAt: number) => boolean
  sourcePeerId: string
  localPeerId: string
}): Promise<{ applied: number; conflictsResolved: number }> {
  let applied = 0
  let conflictsResolved = 0
  if (!Array.isArray(params.profiles)) return { applied, conflictsResolved }

  for (const prof of params.profiles) {
    if (!prof || typeof prof.repoKey !== "string" || !prof.repoKey.trim()) continue
    const status = normalizeSyncProfileStatus(prof.status)
    if (status === "refreshing") continue
    if (params.isTombstoned("commander_repo_profile", prof.repoKey, prof.updatedAt)) continue

    const existing = await params.store.getProfile(prof.repoKey)
    const decision = shouldApplyCommanderProfileSync(
      existing,
      { status, updatedAt: prof.updatedAt },
      params.sourcePeerId,
      params.localPeerId,
    )
    if (!decision.apply) continue

    if (decision.conflict) conflictsResolved += 1
    await params.store.upsertProfile({
      repoKey: prof.repoKey,
      displayName: prof.displayName || prof.repoKey,
      gitUrl: prof.gitUrl ?? null,
      domainGroup: prof.domainGroup || "uncategorized",
      summaryOneLiner: prof.summaryOneLiner ?? null,
      structuredData: prof.structuredData ?? null,
      profileMarkdown: prof.profileMarkdown ?? null,
      humanNotes: typeof prof.humanNotes === "string" ? prof.humanNotes : "",
      pinnedFields: Array.isArray(prof.pinnedFields) ? prof.pinnedFields : [],
      status,
      analyzedCommitSha: prof.analyzedCommitSha ?? null,
      analyzedBranch: prof.analyzedBranch ?? null,
      analyzedPeerId: prof.analyzedPeerId ?? null,
      analyzedAt: prof.analyzedAt ?? null,
      lastDelegationId: prof.lastDelegationId ?? null,
      lastError: prof.lastError ?? null,
      updatedByPeerId: prof.updatedByPeerId ?? params.sourcePeerId,
      createdAt: existing ? Math.min(existing.createdAt, prof.createdAt) : prof.createdAt,
      updatedAt: prof.updatedAt,
    })
    applied += 1
  }

  return { applied, conflictsResolved }
}

async function applyCommanderConfigsToStore(params: {
  store: CommanderAssetsSyncStore
  configs: readonly SyncCommanderConfigPayload[] | undefined
  isTombstoned: (entityType: string, entityId: string, updatedAt: number) => boolean
  sourcePeerId: string
  localPeerId: string
}): Promise<{ applied: number; conflictsResolved: number }> {
  let applied = 0
  let conflictsResolved = 0
  if (!Array.isArray(params.configs)) return { applied, conflictsResolved }

  for (const cfg of params.configs) {
    if (!cfg || typeof cfg.id !== "string" || !cfg.id.trim()) continue
    if (params.isTombstoned("commander_config", cfg.id, cfg.updatedAt)) continue

    const existing = await params.store.getConfig(cfg.id)
    const shouldApply =
      !existing || incomingWinsLww(cfg.updatedAt, existing.updatedAt, params.sourcePeerId, params.localPeerId)
    if (!shouldApply) continue

    if (existing && existing.updatedAt !== cfg.updatedAt) conflictsResolved += 1
    const safeAgentId = cfg.agentId && (await params.store.hasAgent(cfg.agentId)) ? cfg.agentId : null
    await params.store.upsertConfig({
      id: cfg.id,
      agentId: safeAgentId,
      repoScope: cfg.repoScope ?? { mode: "all" },
      routingPolicy: cfg.routingPolicy ?? {
        byRiskLevel: {},
        fallbackOrder: ["antigravity", "claude-code", "codex", "opencode"],
        maxConcurrencyPerNode: 4,
      },
      governancePolicy: cfg.governancePolicy ?? {
        defaultMaxRounds: 3,
        requirePlanApprovalForL3: true,
        globalRedlines: [],
      },
      updatedByPeerId: cfg.updatedByPeerId ?? params.sourcePeerId,
      createdAt: existing ? Math.min(existing.createdAt, cfg.createdAt) : cfg.createdAt,
      updatedAt: cfg.updatedAt,
    })
    applied += 1
  }

  return { applied, conflictsResolved }
}

async function applyCommanderAssetTombstoneToStore(
  store: CommanderAssetsSyncStore,
  tomb: SyncTombstonePayload,
): Promise<"commander_repo_profile" | "commander_config" | null> {
  if (tomb.entityType === "commander_repo_profile") {
    const existing = await store.getProfile(tomb.entityId)
    if (existing && tomb.deletedAt > existing.updatedAt) {
      await store.deleteProfile(tomb.entityId)
      return "commander_repo_profile"
    }
  } else if (tomb.entityType === "commander_config") {
    const existing = await store.getConfig(tomb.entityId)
    if (existing && tomb.deletedAt > existing.updatedAt) {
      await store.deleteConfig(tomb.entityId)
      return "commander_config"
    }
  }
  return null
}

export function isCommanderAssetEntityType(entityType: string): boolean {
  return entityType === "commander_repo_profile" || entityType === "commander_config"
}

export type CommanderSyncScopeView = Partial<
  Pick<PeerSyncScope, "commanderConfig" | "commanderProfiles" | "commanderAssets">
>

export function resolveCommanderSyncFlags(scope: CommanderSyncScopeView): {
  commanderConfig: boolean
  commanderProfiles: boolean
} {
  const legacy = typeof scope.commanderAssets === "boolean" ? scope.commanderAssets : true
  return {
    commanderConfig: typeof scope.commanderConfig === "boolean" ? scope.commanderConfig : legacy,
    commanderProfiles: typeof scope.commanderProfiles === "boolean" ? scope.commanderProfiles : legacy,
  }
}

export function isTombstoneAllowedByScope(entityType: string, scope: CommanderSyncScopeView): boolean {
  const flags = resolveCommanderSyncFlags(scope)
  if (entityType === "commander_repo_profile" && !flags.commanderProfiles) {
    return false
  }
  if (entityType === "commander_config" && !flags.commanderConfig) {
    return false
  }
  return true
}

export function filterSyncTombstonesByScope<T extends { entityType: string }>(
  tombstones: readonly T[],
  scope: CommanderSyncScopeView,
): T[] {
  return tombstones.filter((t) => isTombstoneAllowedByScope(t.entityType, scope))
}

/**
 * Injectable Commander assets sync processor (profiles + configs + tombstones).
 * Used directly by unit tests and via the Drizzle store adapter inside `applySyncDelta`.
 */
export async function applyCommanderAssetsDelta(params: {
  store: CommanderAssetsSyncStore
  tombstones: Map<string, number>
  incomingProfiles?: readonly SyncCommanderRepoProfilePayload[]
  incomingConfigs?: readonly SyncCommanderConfigPayload[]
  incomingTombstones?: readonly SyncTombstonePayload[]
  sourcePeerId: string
  localPeerId: string
  enabled?: boolean
  syncConfig?: boolean
  syncProfiles?: boolean
}): Promise<{
  profilesApplied: number
  configsApplied: number
  tombstonesApplied: number
  conflictsResolved: number
  changedEntities: string[]
}> {
  const baseEnabled = params.enabled ?? true
  const syncProfiles = params.syncProfiles ?? baseEnabled
  const syncConfig = params.syncConfig ?? baseEnabled
  const changedSet = new Set<string>()
  let profilesApplied = 0
  let configsApplied = 0
  let tombstonesApplied = 0
  let conflictsResolved = 0

  const isTombstoned = (entityType: string, entityId: string, updatedAt: number): boolean => {
    const deletedAt = params.tombstones.get(`${entityType}:${entityId}`)
    return deletedAt !== undefined && deletedAt >= updatedAt
  }

  if (syncProfiles) {
    const profRes = await applyCommanderRepoProfilesToStore({
      store: params.store,
      profiles: params.incomingProfiles,
      isTombstoned,
      sourcePeerId: params.sourcePeerId,
      localPeerId: params.localPeerId,
    })
    profilesApplied += profRes.applied
    conflictsResolved += profRes.conflictsResolved
    if (profRes.applied > 0) changedSet.add("commander_repo_profile")
  }

  if (syncConfig) {
    const cfgRes = await applyCommanderConfigsToStore({
      store: params.store,
      configs: params.incomingConfigs,
      isTombstoned,
      sourcePeerId: params.sourcePeerId,
      localPeerId: params.localPeerId,
    })
    configsApplied += cfgRes.applied
    conflictsResolved += cfgRes.conflictsResolved
    if (cfgRes.applied > 0) changedSet.add("commander_config")
  }

  if (Array.isArray(params.incomingTombstones)) {
    for (const tomb of params.incomingTombstones) {
      if (!isCommanderAssetEntityType(tomb.entityType)) continue
      if (!isTombstoneAllowedByScope(tomb.entityType, { commanderConfig: syncConfig, commanderProfiles: syncProfiles }))
        continue
      const key = `${tomb.entityType}:${tomb.entityId}`
      const localDeletedAt = params.tombstones.get(key)
      if (localDeletedAt !== undefined && localDeletedAt >= tomb.deletedAt) continue
      params.tombstones.set(key, tomb.deletedAt)

      const deletedEntity = await applyCommanderAssetTombstoneToStore(params.store, tomb)
      if (deletedEntity) {
        tombstonesApplied += 1
        changedSet.add(deletedEntity)
      }
    }
  }

  return {
    profilesApplied,
    configsApplied,
    tombstonesApplied,
    conflictsResolved,
    changedEntities: Array.from(changedSet),
  }
}

function createDbCommanderAssetsStore(): CommanderAssetsSyncStore {
  return {
    async getProfile(repoKey) {
      const [row] = await db.select().from(commanderRepoProfiles).where(eq(commanderRepoProfiles.repoKey, repoKey))
      if (!row) return null
      return {
        repoKey: row.repoKey,
        displayName: row.displayName,
        gitUrl: row.gitUrl ?? null,
        domainGroup: row.domainGroup,
        summaryOneLiner: row.summaryOneLiner ?? null,
        structuredData: row.structuredData ?? null,
        profileMarkdown: row.profileMarkdown ?? null,
        humanNotes: row.humanNotes,
        pinnedFields: row.pinnedFields ?? [],
        status: normalizeSyncProfileStatus(row.status),
        analyzedCommitSha: row.analyzedCommitSha ?? null,
        analyzedBranch: row.analyzedBranch ?? null,
        analyzedPeerId: row.analyzedPeerId ?? null,
        analyzedAt: row.analyzedAt ?? null,
        lastDelegationId: row.lastDelegationId ?? null,
        lastError: row.lastError ?? null,
        updatedByPeerId: row.updatedByPeerId ?? null,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
      }
    },
    async upsertProfile(profile) {
      await db
        .insert(commanderRepoProfiles)
        .values(profile)
        .onConflictDoUpdate({
          target: commanderRepoProfiles.repoKey,
          set: {
            displayName: profile.displayName,
            gitUrl: profile.gitUrl,
            domainGroup: profile.domainGroup,
            summaryOneLiner: profile.summaryOneLiner,
            structuredData: profile.structuredData,
            profileMarkdown: profile.profileMarkdown,
            humanNotes: profile.humanNotes,
            pinnedFields: profile.pinnedFields,
            status: profile.status,
            analyzedCommitSha: profile.analyzedCommitSha,
            analyzedBranch: profile.analyzedBranch,
            analyzedPeerId: profile.analyzedPeerId,
            analyzedAt: profile.analyzedAt,
            lastDelegationId: profile.lastDelegationId,
            lastError: profile.lastError,
            updatedByPeerId: profile.updatedByPeerId,
            updatedAt: profile.updatedAt,
          },
        })
    },
    async deleteProfile(repoKey) {
      await db.delete(commanderRepoProfiles).where(eq(commanderRepoProfiles.repoKey, repoKey))
    },
    async getConfig(id) {
      const [row] = await db.select().from(commanderConfig).where(eq(commanderConfig.id, id))
      if (!row) return null
      return {
        id: row.id,
        agentId: row.agentId ?? null,
        repoScope: row.repoScope,
        routingPolicy: row.routingPolicy,
        governancePolicy: row.governancePolicy,
        updatedByPeerId: row.updatedByPeerId ?? null,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
      }
    },
    async upsertConfig(config) {
      await db
        .insert(commanderConfig)
        .values(config)
        .onConflictDoUpdate({
          target: commanderConfig.id,
          set: {
            agentId: config.agentId,
            repoScope: config.repoScope,
            routingPolicy: config.routingPolicy,
            governancePolicy: config.governancePolicy,
            updatedByPeerId: config.updatedByPeerId,
            updatedAt: config.updatedAt,
          },
        })
    },
    async deleteConfig(id) {
      await db.delete(commanderConfig).where(eq(commanderConfig.id, id))
    },
    async hasAgent(agentId) {
      const [row] = await db.select({ id: customAgents.id }).from(customAgents).where(eq(customAgents.id, agentId))
      return Boolean(row)
    },
  }
}

export async function recordSyncTombstone(
  entityType: Exclude<PeerSyncEntityType, "agents_md">,
  entityId: string,
  deletedAt = Date.now(),
  deletedByPeerId?: string,
): Promise<void> {
  try {
    const actor = deletedByPeerId ?? (await getLocalPeerIdentity()).peerId
    await db
      .insert(syncTombstones)
      .values({
        entityType,
        entityId,
        deletedAt,
        deletedByPeerId: actor,
      })
      .onConflictDoUpdate({
        target: [syncTombstones.entityType, syncTombstones.entityId],
        set: { deletedAt, deletedByPeerId: actor },
      })
  } catch (err) {
    logger.warn({ err, entityType, entityId }, "failed to record sync tombstone")
  }
}

export async function recordAgentsMdUpdated(runtimeType: string, updatedAt = Date.now()): Promise<void> {
  try {
    const key = `${AGENTS_MD_TS_PREFIX}${runtimeType}`
    await db
      .insert(settings)
      .values({ key, value: String(updatedAt), updatedAt })
      .onConflictDoUpdate({ target: settings.key, set: { value: String(updatedAt), updatedAt } })
  } catch (err) {
    logger.warn({ err, runtimeType }, "failed to record global AGENTS.md sync timestamp")
  }
}

async function readGlobalAgentsMdEntry(runtimeType: string): Promise<SyncAgentsMdPayload | null> {
  const filePath = globalInstructionPath(runtimeType)
  let content = ""
  let mtimeMs = 0
  try {
    const [raw, st] = await Promise.all([readFile(filePath, "utf-8"), stat(filePath)])
    content = raw
    mtimeMs = Math.floor(st.mtimeMs)
  } catch {
    return null
  }

  const tsKey = `${AGENTS_MD_TS_PREFIX}${runtimeType}`
  const [tsRow] = await db.select().from(settings).where(eq(settings.key, tsKey))
  const storedTs = tsRow ? Number(tsRow.value) || 0 : 0
  const updatedAt = Math.max(mtimeMs, storedTs)
  if (updatedAt <= 0 && !content) return null
  return { runtimeType, content, updatedAt }
}

/**
 * Export all syncable personal assets modified after `since` (ms epoch).
 */
export async function exportSyncDelta(since = 0, scopeOverride?: PeerSyncScope): Promise<SyncDeltaPayload> {
  const self = await getLocalPeerIdentity()
  const scope = scopeOverride ?? (await getPeerSyncScope())
  const exportedAt = Date.now()

  const payload: SyncDeltaPayload = {
    sourcePeerId: self.peerId,
    sourcePeerName: self.peerName,
    exportedAt,
    since,
    promptFragments: [],
    customAgents: [],
    agentMemories: [],
    gitHosts: [],
    settings: [],
    agentsMd: [],
    commanderRepoProfiles: [],
    commanderConfigs: [],
    tombstones: [],
  }

  if (scope.promptFragments) {
    const rows = await db
      .select()
      .from(promptFragments)
      .where(isNull(promptFragments.repoId))
      .orderBy(asc(promptFragments.sortOrder), asc(promptFragments.createdAt))
    payload.promptFragments = rows
      .filter((r) => r.updatedAt > since)
      .map((r) => ({
        id: r.id,
        name: r.name,
        content: r.content,
        sortOrder: r.sortOrder,
        createdAt: r.createdAt,
        updatedAt: r.updatedAt,
      }))
  }

  if (scope.customAgents) {
    const agentRows = await db
      .select()
      .from(customAgents)
      .where(isNull(customAgents.repoId))
      .orderBy(asc(customAgents.sortOrder), asc(customAgents.createdAt))
    const filtered = agentRows.filter((a) => a.updatedAt > since)
    if (filtered.length > 0) {
      const ids = filtered.map((a) => a.id)
      const joins = await db
        .select()
        .from(customAgentFragments)
        .where(inArray(customAgentFragments.customAgentId, ids))
        .orderBy(asc(customAgentFragments.position))
      const fragMap = new Map<string, string[]>()
      for (const j of joins) {
        const list = fragMap.get(j.customAgentId) ?? []
        list.push(j.fragmentId)
        fragMap.set(j.customAgentId, list)
      }
      payload.customAgents = filtered.map((a) => ({
        id: a.id,
        name: a.name,
        description: a.description,
        role: a.role ?? "worker",
        runtimeType: a.runtimeType,
        baseAgent: a.baseAgent,
        model: a.model,
        variant: a.variant,
        mode: a.mode,
        runtimeConfigs: a.runtimeConfigs ?? {},
        systemPrompt: a.systemPrompt,
        systemPromptPosition: a.systemPromptPosition,
        isSystem: a.isSystem,
        memoryEnabled: a.memoryEnabled,
        memoryModel: a.memoryModel,
        sortOrder: a.sortOrder,
        createdAt: a.createdAt,
        updatedAt: a.updatedAt,
        fragmentIds: fragMap.get(a.id) ?? [],
      }))
    }
  }

  if (scope.agentMemories) {
    const globalAgents = await db.select({ id: customAgents.id }).from(customAgents).where(isNull(customAgents.repoId))
    const globalAgentIds = globalAgents.map((a) => a.id)
    if (globalAgentIds.length > 0) {
      const memRows = await db.select().from(agentMemories).where(inArray(agentMemories.customAgentId, globalAgentIds))
      payload.agentMemories = memRows
        .filter((m) => m.updatedAt > since)
        .map((m) => ({
          id: m.id,
          customAgentId: m.customAgentId,
          sessionId: m.sessionId ?? null,
          mergedFrom: m.mergedFrom ?? null,
          content: m.content,
          category: m.category,
          importance: m.importance,
          supersededBy: m.supersededBy ?? null,
          history: m.history ?? [],
          createdAt: m.createdAt,
          updatedAt: m.updatedAt,
        }))
    }
  }

  if (scope.gitHosts) {
    const hostRows = await db.select().from(gitHosts)
    payload.gitHosts = hostRows
      .filter((h) => h.updatedAt > since)
      .map((h) => ({
        id: h.id,
        host: h.host,
        platform: h.platform,
        name: h.name,
        token: h.token,
        createdAt: h.createdAt,
        updatedAt: h.updatedAt,
      }))
  }

  if (scope.settings) {
    const settingRows = await db.select().from(settings)
    payload.settings = settingRows
      .filter((s) => isSyncableSettingKey(s.key) && s.updatedAt > since)
      .map((s) => ({ key: s.key, value: s.value, updatedAt: s.updatedAt }))
  }

  if (scope.agentsMd) {
    const mdEntries = await Promise.all(SYNC_RUNTIMES.map((rt) => readGlobalAgentsMdEntry(rt)))
    payload.agentsMd = mdEntries.filter((e): e is SyncAgentsMdPayload => e !== null && e.updatedAt > since)
  }

  const commanderSyncFlags = resolveCommanderSyncFlags(scope)

  if (commanderSyncFlags.commanderProfiles) {
    const profileRows = await db.select().from(commanderRepoProfiles)
    payload.commanderRepoProfiles = profileRows
      .filter((p) => p.updatedAt > since && p.status !== "refreshing")
      .map((p) => ({
        repoKey: p.repoKey,
        displayName: p.displayName,
        gitUrl: p.gitUrl ?? null,
        domainGroup: p.domainGroup,
        summaryOneLiner: p.summaryOneLiner ?? null,
        structuredData: p.structuredData ?? null,
        profileMarkdown: p.profileMarkdown ?? null,
        humanNotes: p.humanNotes,
        pinnedFields: p.pinnedFields ?? [],
        status: normalizeSyncProfileStatus(p.status),
        analyzedCommitSha: p.analyzedCommitSha ?? null,
        analyzedBranch: p.analyzedBranch ?? null,
        analyzedPeerId: p.analyzedPeerId ?? null,
        analyzedAt: p.analyzedAt ?? null,
        lastDelegationId: p.lastDelegationId ?? null,
        lastError: p.lastError ?? null,
        updatedByPeerId: p.updatedByPeerId ?? null,
        createdAt: p.createdAt,
        updatedAt: p.updatedAt,
      }))
  }

  if (commanderSyncFlags.commanderConfig) {
    const configRows = await db.select().from(commanderConfig)
    payload.commanderConfigs = configRows
      .filter((c) => c.updatedAt > since)
      .map((c) => ({
        id: c.id,
        agentId: c.agentId ?? null,
        repoScope: c.repoScope,
        routingPolicy: c.routingPolicy,
        governancePolicy: c.governancePolicy,
        updatedByPeerId: c.updatedByPeerId ?? null,
        createdAt: c.createdAt,
        updatedAt: c.updatedAt,
      }))
  }

  const tombstoneRows =
    since > 0
      ? await db.select().from(syncTombstones).where(gt(syncTombstones.deletedAt, since))
      : await db.select().from(syncTombstones)
  payload.tombstones = filterSyncTombstonesByScope(tombstoneRows, scope).map((t) => ({
    entityType: t.entityType,
    entityId: t.entityId,
    deletedAt: t.deletedAt,
    deletedByPeerId: t.deletedByPeerId ?? null,
  }))

  return payload
}

/**
 * Apply an incoming SyncDeltaPayload idempotently using LWW + tombstones.
 */
export async function applySyncDelta(
  payload: SyncDeltaPayload,
  scopeOverride?: PeerSyncScope,
): Promise<SyncApplyResult> {
  const self = await getLocalPeerIdentity()
  const scope = scopeOverride ?? (await getPeerSyncScope())
  const sourcePeerId = payload.sourcePeerId || "remote"

  const details: PeerSyncSummary["details"] = {
    promptFragments: 0,
    customAgents: 0,
    agentMemories: 0,
    gitHosts: 0,
    settings: 0,
    agentsMd: 0,
    commanderRepoProfiles: 0,
    commanderConfigs: 0,
    tombstones: 0,
  }
  let conflictsResolved = 0
  const changedSet = new Set<string>()

  // Load existing local tombstones into a map for fast lookup
  const localTombstones = await db.select().from(syncTombstones)
  const tombMap = new Map<string, number>()
  for (const t of localTombstones) {
    tombMap.set(`${t.entityType}:${t.entityId}`, t.deletedAt)
  }

  const isTombstoned = (entityType: string, entityId: string, updatedAt: number): boolean => {
    const deletedAt = tombMap.get(`${entityType}:${entityId}`)
    return deletedAt !== undefined && deletedAt >= updatedAt
  }

  // 1. Prompt fragments (must precede customAgents so fragment FK bindings succeed)
  if (scope.promptFragments && Array.isArray(payload.promptFragments)) {
    for (const frag of payload.promptFragments) {
      if (isTombstoned("prompt_fragment", frag.id, frag.updatedAt)) continue
      const [existing] = await db.select().from(promptFragments).where(eq(promptFragments.id, frag.id))
      if (!existing) {
        await db.insert(promptFragments).values({
          id: frag.id,
          name: frag.name,
          content: frag.content,
          repoId: null,
          sortOrder: frag.sortOrder,
          createdAt: frag.createdAt,
          updatedAt: frag.updatedAt,
        })
        details.promptFragments += 1
        changedSet.add("prompt_fragment")
      } else if (incomingWinsLww(frag.updatedAt, existing.updatedAt, sourcePeerId, self.peerId)) {
        if (existing.updatedAt !== frag.updatedAt) conflictsResolved += 1
        await db
          .update(promptFragments)
          .set({
            name: frag.name,
            content: frag.content,
            sortOrder: frag.sortOrder,
            updatedAt: frag.updatedAt,
          })
          .where(eq(promptFragments.id, frag.id))
        details.promptFragments += 1
        changedSet.add("prompt_fragment")
      }
    }
  }

  // 2. Custom agents + fragment associations
  if (scope.customAgents && Array.isArray(payload.customAgents)) {
    const validFragRows = await db.select({ id: promptFragments.id }).from(promptFragments)
    const validFragIds = new Set(validFragRows.map((f) => f.id))

    for (const ag of payload.customAgents) {
      if (isTombstoned("custom_agent", ag.id, ag.updatedAt)) continue
      const [existing] = await db.select().from(customAgents).where(eq(customAgents.id, ag.id))
      let applied = false

      if (!existing) {
        await db.insert(customAgents).values({
          id: ag.id,
          name: ag.name,
          description: ag.description ?? "",
          role: ag.role === "commander" ? "commander" : "worker",
          runtimeType: ag.runtimeType ?? null,
          baseAgent: ag.baseAgent,
          model: ag.model ?? null,
          variant: ag.variant ?? null,
          mode: ag.mode ?? null,
          runtimeConfigs: ag.runtimeConfigs ?? {},
          systemPrompt: ag.systemPrompt ?? "",
          systemPromptPosition: ag.systemPromptPosition ?? -1,
          isSystem: ag.isSystem ?? 0,
          memoryEnabled: ag.memoryEnabled ?? 1,
          memoryModel: ag.memoryModel ?? null,
          repoId: null,
          sortOrder: ag.sortOrder ?? 0,
          createdAt: ag.createdAt,
          updatedAt: ag.updatedAt,
        })
        applied = true
      } else if (incomingWinsLww(ag.updatedAt, existing.updatedAt, sourcePeerId, self.peerId)) {
        if (existing.updatedAt !== ag.updatedAt) conflictsResolved += 1
        if (existing.isSystem >= 1) {
          await db
            .update(customAgents)
            .set({
              runtimeType: ag.runtimeType ?? existing.runtimeType,
              model: ag.model ?? existing.model,
              variant: ag.variant ?? existing.variant,
              mode: ag.mode ?? existing.mode,
              runtimeConfigs: ag.runtimeConfigs ?? existing.runtimeConfigs,
              memoryModel: ag.memoryModel ?? existing.memoryModel,
              updatedAt: ag.updatedAt,
            })
            .where(eq(customAgents.id, ag.id))
        } else {
          await db
            .update(customAgents)
            .set({
              name: ag.name,
              description: ag.description ?? "",
              role: ag.role === "commander" ? "commander" : "worker",
              runtimeType: ag.runtimeType ?? null,
              baseAgent: ag.baseAgent,
              model: ag.model ?? null,
              variant: ag.variant ?? null,
              mode: ag.mode ?? null,
              runtimeConfigs: ag.runtimeConfigs ?? existing.runtimeConfigs,
              systemPrompt: ag.systemPrompt ?? "",
              systemPromptPosition: ag.systemPromptPosition ?? -1,
              memoryEnabled: ag.memoryEnabled ?? 1,
              memoryModel: ag.memoryModel ?? null,
              sortOrder: ag.sortOrder ?? 0,
              updatedAt: ag.updatedAt,
            })
            .where(eq(customAgents.id, ag.id))
        }
        applied = true
      }

      if (applied) {
        if (!existing || existing.isSystem === 0) {
          const filteredFragIds = (ag.fragmentIds ?? []).filter((fid) => validFragIds.has(fid))
          await db.delete(customAgentFragments).where(eq(customAgentFragments.customAgentId, ag.id))
          if (filteredFragIds.length > 0) {
            await db
              .insert(customAgentFragments)
              .values(filteredFragIds.map((fid, position) => ({ customAgentId: ag.id, fragmentId: fid, position })))
          }
        }
        details.customAgents += 1
        changedSet.add("custom_agent")
      }
    }
  }

  // 3. Agent memories (sanitize remote sessionId FK & merge history)
  if (scope.agentMemories && Array.isArray(payload.agentMemories)) {
    const existingAgents = await db.select({ id: customAgents.id }).from(customAgents)
    const validAgentIds = new Set(existingAgents.map((a) => a.id))

    const candidateSessionIds = [
      ...new Set(payload.agentMemories.map((m) => m.sessionId).filter((id): id is string => Boolean(id))),
    ]
    const localSessionRows =
      candidateSessionIds.length > 0
        ? await db
            .select({ id: sessionsTable.id })
            .from(sessionsTable)
            .where(inArray(sessionsTable.id, candidateSessionIds))
        : []
    const localSessionIds = new Set(localSessionRows.map((s) => s.id))

    for (const mem of payload.agentMemories) {
      if (!validAgentIds.has(mem.customAgentId)) continue
      if (isTombstoned("agent_memory", mem.id, mem.updatedAt)) continue

      const safeSessionId = mem.sessionId && localSessionIds.has(mem.sessionId) ? mem.sessionId : null
      const [existing] = await db.select().from(agentMemories).where(eq(agentMemories.id, mem.id))

      if (!existing) {
        await db.insert(agentMemories).values({
          id: mem.id,
          customAgentId: mem.customAgentId,
          sessionId: safeSessionId,
          mergedFrom: mem.mergedFrom ?? null,
          content: mem.content,
          category: mem.category ?? "general",
          importance: mem.importance ?? 0.5,
          supersededBy: mem.supersededBy ?? null,
          history: mem.history ?? [],
          createdAt: mem.createdAt,
          updatedAt: mem.updatedAt,
        })
        details.agentMemories += 1
        changedSet.add("agent_memory")
      } else if (incomingWinsLww(mem.updatedAt, existing.updatedAt, sourcePeerId, self.peerId)) {
        if (existing.updatedAt !== mem.updatedAt) conflictsResolved += 1
        const mergedHistory = mergeMemoryHistory(existing.history, mem.history)
        await db
          .update(agentMemories)
          .set({
            content: mem.content,
            category: mem.category ?? existing.category,
            importance: mem.importance ?? existing.importance,
            supersededBy: mem.supersededBy ?? existing.supersededBy,
            mergedFrom: mem.mergedFrom ?? existing.mergedFrom,
            history: mergedHistory,
            updatedAt: mem.updatedAt,
          })
          .where(eq(agentMemories.id, mem.id))
        details.agentMemories += 1
        changedSet.add("agent_memory")
      }
    }
  }

  // 4. Git hosts (handle unique host collision gracefully)
  if (scope.gitHosts && Array.isArray(payload.gitHosts)) {
    for (const host of payload.gitHosts) {
      if (isTombstoned("git_host", host.id, host.updatedAt)) continue
      const normalizedHost = host.host.toLowerCase().trim()
      const [byId] = await db.select().from(gitHosts).where(eq(gitHosts.id, host.id))
      const [byHost] = byId ? [byId] : await db.select().from(gitHosts).where(eq(gitHosts.host, normalizedHost))

      if (!byHost) {
        await db.insert(gitHosts).values({
          id: host.id,
          host: normalizedHost,
          platform: host.platform ?? "gitea",
          name: host.name,
          token: host.token,
          createdAt: host.createdAt,
          updatedAt: host.updatedAt,
        })
        details.gitHosts += 1
        changedSet.add("git_host")
      } else if (incomingWinsLww(host.updatedAt, byHost.updatedAt, sourcePeerId, self.peerId)) {
        if (byHost.updatedAt !== host.updatedAt) conflictsResolved += 1
        await db
          .update(gitHosts)
          .set({
            host: normalizedHost,
            platform: host.platform ?? byHost.platform,
            name: host.name,
            token: host.token,
            updatedAt: host.updatedAt,
          })
          .where(eq(gitHosts.id, byHost.id))
        details.gitHosts += 1
        changedSet.add("git_host")
      }
    }
  }

  // 5. General settings (filtered through syncable key rules)
  if (scope.settings && Array.isArray(payload.settings)) {
    for (const item of payload.settings) {
      if (!isSyncableSettingKey(item.key)) continue
      if (isTombstoned("setting", item.key, item.updatedAt)) continue
      const [existing] = await db.select().from(settings).where(eq(settings.key, item.key))
      if (!existing || incomingWinsLww(item.updatedAt, existing.updatedAt, sourcePeerId, self.peerId)) {
        if (existing && existing.updatedAt !== item.updatedAt) conflictsResolved += 1
        await db
          .insert(settings)
          .values({ key: item.key, value: item.value, updatedAt: item.updatedAt })
          .onConflictDoUpdate({
            target: settings.key,
            set: { value: item.value, updatedAt: item.updatedAt },
          })
        if (item.key === ANTIGRAVITY_BLACKLIST_SETTING_KEY) {
          invalidateCommandBlacklistCache()
        }
        details.settings += 1
        changedSet.add("setting")
      }
    }
  }

  // 6. Global AGENTS.md / CLAUDE.md
  if (scope.agentsMd && Array.isArray(payload.agentsMd)) {
    for (const md of payload.agentsMd) {
      if (!SYNC_RUNTIMES.includes(md.runtimeType as (typeof SYNC_RUNTIMES)[number])) continue
      const local = await readGlobalAgentsMdEntry(md.runtimeType)
      const localTs = local?.updatedAt ?? 0
      if (!local || incomingWinsLww(md.updatedAt, localTs, sourcePeerId, self.peerId)) {
        try {
          const targetPath = globalInstructionPath(md.runtimeType)
          await mkdir(dirname(targetPath), { recursive: true })
          await writeFile(targetPath, md.content, "utf-8")
          await recordAgentsMdUpdated(md.runtimeType, md.updatedAt)
          details.agentsMd += 1
          changedSet.add("agents_md")
        } catch (err) {
          logger.warn({ err, runtimeType: md.runtimeType }, "failed to write synced global instruction file")
        }
      }
    }
  }

  // 6b. Commander repo profiles & config (optional fields for backward compatibility with older peers)
  const commanderStore = createDbCommanderAssetsStore()
  const commanderSyncFlags = resolveCommanderSyncFlags(scope)
  if (commanderSyncFlags.commanderProfiles) {
    const profRes = await applyCommanderRepoProfilesToStore({
      store: commanderStore,
      profiles: payload.commanderRepoProfiles,
      isTombstoned,
      sourcePeerId,
      localPeerId: self.peerId,
    })
    details.commanderRepoProfiles += profRes.applied
    conflictsResolved += profRes.conflictsResolved
    if (profRes.applied > 0) changedSet.add("commander_repo_profile")
  }
  if (commanderSyncFlags.commanderConfig) {
    const cfgRes = await applyCommanderConfigsToStore({
      store: commanderStore,
      configs: payload.commanderConfigs,
      isTombstoned,
      sourcePeerId,
      localPeerId: self.peerId,
    })
    details.commanderConfigs += cfgRes.applied
    conflictsResolved += cfgRes.conflictsResolved
    if (cfgRes.applied > 0) changedSet.add("commander_config")
  }

  // 7. Tombstones (propagate deletes if deletion is newer than local updatedAt)
  if (Array.isArray(payload.tombstones)) {
    for (const tomb of filterSyncTombstonesByScope(payload.tombstones, scope)) {
      const key = `${tomb.entityType}:${tomb.entityId}`
      const localDeletedAt = tombMap.get(key)
      if (localDeletedAt !== undefined && localDeletedAt >= tomb.deletedAt) continue

      await db
        .insert(syncTombstones)
        .values({
          entityType: tomb.entityType,
          entityId: tomb.entityId,
          deletedAt: tomb.deletedAt,
          deletedByPeerId: tomb.deletedByPeerId ?? sourcePeerId,
        })
        .onConflictDoUpdate({
          target: [syncTombstones.entityType, syncTombstones.entityId],
          set: { deletedAt: tomb.deletedAt, deletedByPeerId: tomb.deletedByPeerId ?? sourcePeerId },
        })
      tombMap.set(key, tomb.deletedAt)

      if (tomb.entityType === "custom_agent" && scope.customAgents) {
        const [row] = await db.select().from(customAgents).where(eq(customAgents.id, tomb.entityId))
        if (row && row.isSystem === 0 && row.repoId === null && tomb.deletedAt > row.updatedAt) {
          await db.delete(customAgents).where(eq(customAgents.id, tomb.entityId))
          details.tombstones += 1
          changedSet.add("custom_agent")
        }
      } else if (tomb.entityType === "prompt_fragment" && scope.promptFragments) {
        const [row] = await db.select().from(promptFragments).where(eq(promptFragments.id, tomb.entityId))
        if (row && row.repoId === null && tomb.deletedAt > row.updatedAt) {
          await db.delete(promptFragments).where(eq(promptFragments.id, tomb.entityId))
          details.tombstones += 1
          changedSet.add("prompt_fragment")
        }
      } else if (tomb.entityType === "agent_memory" && scope.agentMemories) {
        const [row] = await db.select().from(agentMemories).where(eq(agentMemories.id, tomb.entityId))
        if (row && tomb.deletedAt > row.updatedAt) {
          await db.delete(agentMemories).where(eq(agentMemories.id, tomb.entityId))
          details.tombstones += 1
          changedSet.add("agent_memory")
        }
      } else if (tomb.entityType === "git_host" && scope.gitHosts) {
        const [row] = await db.select().from(gitHosts).where(eq(gitHosts.id, tomb.entityId))
        if (row && tomb.deletedAt > row.updatedAt) {
          await db.delete(gitHosts).where(eq(gitHosts.id, tomb.entityId))
          details.tombstones += 1
          changedSet.add("git_host")
        }
      } else if (tomb.entityType === "setting" && scope.settings && isSyncableSettingKey(tomb.entityId)) {
        const [row] = await db.select().from(settings).where(eq(settings.key, tomb.entityId))
        if (row && tomb.deletedAt > row.updatedAt) {
          await db.delete(settings).where(eq(settings.key, tomb.entityId))
          details.tombstones += 1
          changedSet.add("setting")
        }
      } else if (
        (tomb.entityType === "commander_repo_profile" && commanderSyncFlags.commanderProfiles) ||
        (tomb.entityType === "commander_config" && commanderSyncFlags.commanderConfig)
      ) {
        const deletedEntity = await applyCommanderAssetTombstoneToStore(commanderStore, tomb)
        if (deletedEntity) {
          details.tombstones += 1
          changedSet.add(deletedEntity)
        }
      }
    }
  }

  const applied =
    details.promptFragments +
    details.customAgents +
    details.agentMemories +
    details.gitHosts +
    details.settings +
    details.agentsMd +
    details.commanderRepoProfiles +
    details.commanderConfigs +
    details.tombstones

  const changedEntities = Array.from(changedSet)
  if (changedEntities.length > 0) {
    peerManager.broadcastChange({
      type: "sync.updated",
      sourcePeerId,
      entities: changedEntities,
      ts: Date.now(),
    })
  }

  return { applied, conflictsResolved, details, changedEntities }
}

// ---------------------------------------------------------------------------
// Bidirectional Sync Orchestration & Debounced Push
// ---------------------------------------------------------------------------

const inFlightSyncs = new Map<string, Promise<PeerSyncSummary>>()

export async function syncWithPeer(peer: PeerRow, options?: { full?: boolean }): Promise<PeerSyncSummary> {
  const existing = inFlightSyncs.get(peer.id)
  if (existing) return existing

  const run = (async (): Promise<PeerSyncSummary> => {
    // Allow 60 seconds of clock skew overlap for incremental syncs (applySyncDelta is idempotent)
    const pullSince = options?.full || !peer.lastSyncAt ? 0 : Math.max(0, peer.lastSyncAt - 60_000)
    const pushSince =
      options?.full || !peer.lastSyncAt ? 0 : Math.max(0, Math.min(peer.lastSyncAt, Date.now()) - 60_000)

    // 1. Pull remote delta and apply locally
    const pullRes = await peerManager.fetchPeerJson<SyncDeltaPayload>(
      peer,
      `/api/peers/internal/sync/export?since=${pullSince}`,
      { timeoutMs: 15_000 },
    )
    if (!pullRes.ok) {
      peerManager.recordSyncResult(peer.id, null, `拉取同步失败：${pullRes.error}`)
      throw new Error(pullRes.error)
    }

    const pullApplied = await applySyncDelta(pullRes.data)

    // 2. Push local delta to remote
    const localDelta = await exportSyncDelta(pushSince)
    const pushRes = await peerManager.fetchPeerJson<SyncApplyResult>(peer, "/api/peers/internal/sync/apply", {
      method: "POST",
      body: JSON.stringify(localDelta),
      timeoutMs: 15_000,
    })
    if (!pushRes.ok) {
      peerManager.recordSyncResult(peer.id, null, `推送同步失败：${pushRes.error}`)
      throw new Error(pushRes.error)
    }

    // Store remote's exportedAt as pull watermark so clock skew never skips remote records
    const pullWatermark =
      typeof pullRes.data.exportedAt === "number" && pullRes.data.exportedAt > 0 ? pullRes.data.exportedAt : Date.now()
    const syncedAt = Date.now()
    await db
      .update(peersTable)
      .set({ lastSyncAt: pullWatermark, updatedAt: syncedAt })
      .where(eq(peersTable.id, peer.id))

    const summary: PeerSyncSummary = {
      syncedAt,
      pulled: pullApplied.applied,
      pushed: pushRes.data.applied,
      conflictsResolved: pullApplied.conflictsResolved + pushRes.data.conflictsResolved,
      details: pullApplied.details,
    }
    peerManager.recordSyncResult(peer.id, summary, null)
    return summary
  })()

  inFlightSyncs.set(peer.id, run)
  try {
    return await run
  } finally {
    inFlightSyncs.delete(peer.id)
  }
}

export async function syncAllOnlinePeers(options?: {
  full?: boolean
}): Promise<Array<{ peerId: string; peerName: string; ok: boolean; summary?: PeerSyncSummary; error?: string }>> {
  const online = await peerManager.getOnlinePeers("all")
  const results = await Promise.all(
    online.map(async (peer) => {
      try {
        const summary = await syncWithPeer(peer, options)
        return { peerId: peer.id, peerName: peer.name, ok: true, summary }
      } catch (err) {
        return {
          peerId: peer.id,
          peerName: peer.name,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        }
      }
    }),
  )
  return results
}

let pushDebounceTimer: ReturnType<typeof setTimeout> | null = null
let lastPushStartedAt = 0

/**
 * Notify online peers of a local personal asset mutation (debounced 400ms).
 */
export function notifyAssetChanged(_entityType?: PeerSyncEntityType): void {
  if (pushDebounceTimer) return
  pushDebounceTimer = setTimeout(() => {
    pushDebounceTimer = null
    void pushRecentChangesToOnlinePeers()
  }, 400)
}

/**
 * Immediately flush any pending debounced asset push (e.g. before dispatching a session
 * to a remote peer so a freshly created Custom Agent is guaranteed to exist on the peer).
 */
export async function flushPendingAssetPush(): Promise<void> {
  if (!pushDebounceTimer) return
  clearTimeout(pushDebounceTimer)
  pushDebounceTimer = null
  await pushRecentChangesToOnlinePeers()
}

async function pushRecentChangesToOnlinePeers(): Promise<void> {
  try {
    const online = await peerManager.getOnlinePeers("all")
    if (online.length === 0) return

    const since = lastPushStartedAt > 0 ? Math.max(0, lastPushStartedAt - 10_000) : Math.max(0, Date.now() - 60_000)
    lastPushStartedAt = Date.now()

    const delta = await exportSyncDelta(since)
    const hasData =
      delta.promptFragments.length > 0 ||
      delta.customAgents.length > 0 ||
      delta.agentMemories.length > 0 ||
      delta.gitHosts.length > 0 ||
      delta.settings.length > 0 ||
      delta.agentsMd.length > 0 ||
      (delta.commanderRepoProfiles?.length ?? 0) > 0 ||
      (delta.commanderConfigs?.length ?? 0) > 0 ||
      delta.tombstones.length > 0
    if (!hasData) return

    // Never advance `lastSyncAt` here — `lastSyncAt` is the pull watermark from the remote peer.
    await Promise.allSettled(
      online.map((peer) =>
        peerManager.fetchPeerJson<SyncApplyResult>(peer, "/api/peers/internal/sync/apply", {
          method: "POST",
          body: JSON.stringify(delta),
          timeoutMs: 10_000,
        }),
      ),
    )
  } catch (err) {
    logger.debug({ err }, "debounced peer asset push failed")
  }
}

let hooksRegistered = false
export function initAssetSyncHooks(): void {
  if (hooksRegistered) return
  hooksRegistered = true
  peerManager.onPeerOnline((peer) => {
    void syncWithPeer(peer).catch((err) => {
      logger.debug({ err, peerId: peer.id }, "background peer sync failed")
    })
  })
}
