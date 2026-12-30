import { eq } from "drizzle-orm"
import { db } from "../db/index"
import {
  type CommanderRepoProfileStatus,
  type CommanderRepoProfileStructured,
  commanderRepoProfiles,
} from "../db/schema"
import { CommanderError } from "./commander-service"
import { type ClusterNodeInfo, listClusterNodes, normalizeGitUrlForMatch } from "./delegation-service"
import { getLocalPeerIdentity } from "./peers/identity"
import { notifyAssetChanged, recordSyncTombstone } from "./peers/sync-engine"
import { parseQualifiedId } from "./peers/types"

export const DEFAULT_DOMAIN_GROUP = "uncategorized"

export const VALID_PROFILE_STATUSES = new Set<CommanderRepoProfileStatus>([
  "empty",
  "refreshing",
  "ready",
  "stale",
  "failed",
])

export type PartialCommanderRepoProfileStructured = {
  positioning?: {
    summary?: string
    ownership?: string
    stage?: string
  }
  capabilities?: string[]
  nonGoals?: string[]
  techStack?: string[]
  envConstraints?: string[]
  relations?: {
    upstream?: string[]
    downstream?: string[]
    protocols?: string[]
  }
  verifyCommands?: {
    build?: string
    test?: string
    lint?: string
    sources?: string[]
  }
  redlines?: {
    highRiskPaths?: string[]
    collaborationRules?: string[]
  }
}

export interface CommanderRepoProfileRecord {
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

export interface CommanderRepoInstance {
  peerId: string
  peerName: string
  isLocal: boolean
  repoId: string
  qualifiedRepoId: string
  name: string
  gitUrl: string
  localPath: string
  status: string
  runtimeType: string
  platform: string
  tags: string[]
}

export interface CommanderRepoProfileView extends Omit<CommanderRepoProfileRecord, "createdAt" | "updatedAt"> {
  createdAt: number | null
  updatedAt: number | null
  persisted: boolean
  instances: CommanderRepoInstance[]
}

export interface RepoProfileFilter {
  query?: string
  domain?: string
  envTag?: string
  peer?: string
  status?: string
}

export interface MachineProfileUpdateInput {
  repoKey: string
  displayName?: string
  gitUrl?: string | null
  domainGroup?: string
  summaryOneLiner?: string | null
  structuredData?: PartialCommanderRepoProfileStructured | null
  profileMarkdown?: string | null
  status?: CommanderRepoProfileStatus
  analyzedCommitSha?: string | null
  analyzedBranch?: string | null
  analyzedPeerId?: string | null
  analyzedAt?: number | null
  lastDelegationId?: string | null
  lastError?: string | null
  updatedByPeerId?: string | null
  now?: number
  /** Ignored by machine updates — humanNotes can never be overwritten automatically. */
  humanNotes?: string
  /** Ignored by machine updates — pinnedFields can never be overwritten automatically. */
  pinnedFields?: string[]
}

export interface HumanProfilePatch {
  displayName?: string
  domainGroup?: string
  summaryOneLiner?: string | null
  humanNotes?: string
  pinnedFields?: string[]
  profileMarkdown?: string | null
  structuredData?: PartialCommanderRepoProfileStructured | null
  updatedByPeerId?: string | null
}

export interface ImportRepoProfileItem {
  repoKey?: string
  repoId?: string
  peerId?: string | null
  displayName?: string
  gitUrl?: string | null
  domainGroup?: string
  summaryOneLiner?: string | null
  structuredData?: PartialCommanderRepoProfileStructured | null
  profileMarkdown?: string | null
  humanNotes?: string
  pinnedFields?: string[]
  status?: CommanderRepoProfileStatus
  analyzedCommitSha?: string | null
  analyzedBranch?: string | null
  analyzedPeerId?: string | null
  analyzedAt?: number | null
}

export interface ImportRepoProfilesResult {
  imported: number
  created: number
  updated: number
  items: CommanderRepoProfileRecord[]
}

export interface ProfileStatusMeta {
  displayName?: string
  gitUrl?: string | null
  lastDelegationId?: string | null
  lastError?: string | null
  analyzedCommitSha?: string | null
  analyzedBranch?: string | null
  analyzedPeerId?: string | null
  analyzedAt?: number | null
  updatedByPeerId?: string | null
}

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

function cleanOptionalString(value: string | null | undefined): string | undefined {
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function cleanNullableString(value: string | null | undefined): string | null {
  if (value == null) return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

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

export function normalizeProfileStatus(
  raw: string | null | undefined,
  fallback: CommanderRepoProfileStatus = "empty",
): CommanderRepoProfileStatus {
  if (!raw) return fallback
  const lower = raw.trim().toLowerCase()
  return VALID_PROFILE_STATUSES.has(lower as CommanderRepoProfileStatus)
    ? (lower as CommanderRepoProfileStatus)
    : fallback
}

export function deriveDisplayNameFromRepoKey(repoKey: string): string {
  const trimmed = repoKey.trim()
  if (!trimmed) return "unknown"
  if (trimmed.startsWith("local:")) {
    const parts = trimmed.split(":")
    return parts[parts.length - 1] || trimmed
  }
  const segments = trimmed.split("/").filter(Boolean)
  return segments[segments.length - 1] || trimmed
}

/**
 * Compute a canonical cross-node repository key.
 * - Repositories with a gitUrl are deduplicated across HTTPS/SSH/trailing-slash/case variants
 *   via `normalizeGitUrlForMatch`.
 * - Repositories without a gitUrl fall back to `local:<peerId>:<repoId>`.
 */
export function computeCanonicalRepoKey(input: {
  gitUrl?: string | null
  peerId?: string | null
  repoId: string
}): string {
  const sanitizedGitUrl = input.gitUrl?.trim().replace(/\/+$/, "")
  const normalizedGit = normalizeGitUrlForMatch(sanitizedGitUrl)
  if (normalizedGit) return normalizedGit

  const rawInputRepoId = input.repoId.trim()
  const qualified = parseQualifiedId(rawInputRepoId)
  const rawRepoId = qualified ? qualified.innerId : rawInputRepoId
  const peerId = input.peerId?.trim() || qualified?.peerId || "local"
  return `local:${peerId}:${rawRepoId}`
}

export function normalizeStructuredData(
  raw: PartialCommanderRepoProfileStructured | null | undefined,
): CommanderRepoProfileStructured | null {
  if (raw == null || typeof raw !== "object") return null

  const positioning: CommanderRepoProfileStructured["positioning"] = {}
  const summary = cleanOptionalString(raw.positioning?.summary)
  const ownership = cleanOptionalString(raw.positioning?.ownership)
  const stage = cleanOptionalString(raw.positioning?.stage)
  if (summary) positioning.summary = summary
  if (ownership) positioning.ownership = ownership
  if (stage) positioning.stage = stage

  const verifyCommands: CommanderRepoProfileStructured["verifyCommands"] = {}
  const build = cleanOptionalString(raw.verifyCommands?.build)
  const test = cleanOptionalString(raw.verifyCommands?.test)
  const lint = cleanOptionalString(raw.verifyCommands?.lint)
  const sources = cleanStringList(raw.verifyCommands?.sources)
  if (build) verifyCommands.build = build
  if (test) verifyCommands.test = test
  if (lint) verifyCommands.lint = lint
  if (sources.length > 0) verifyCommands.sources = sources

  return {
    positioning,
    capabilities: cleanStringList(raw.capabilities),
    nonGoals: cleanStringList(raw.nonGoals),
    techStack: cleanStringList(raw.techStack),
    envConstraints: cleanStringList(raw.envConstraints),
    relations: {
      upstream: cleanStringList(raw.relations?.upstream),
      downstream: cleanStringList(raw.relations?.downstream),
      protocols: cleanStringList(raw.relations?.protocols),
    },
    verifyCommands,
    redlines: {
      highRiskPaths: cleanStringList(raw.redlines?.highRiskPaths),
      collaborationRules: cleanStringList(raw.redlines?.collaborationRules),
    },
  }
}

type RepoProfileRow = typeof commanderRepoProfiles.$inferSelect

export function toRepoProfileRecord(row: RepoProfileRow): CommanderRepoProfileRecord {
  return {
    repoKey: row.repoKey,
    displayName: row.displayName,
    gitUrl: row.gitUrl ?? null,
    domainGroup: cleanOptionalString(row.domainGroup) ?? DEFAULT_DOMAIN_GROUP,
    summaryOneLiner: row.summaryOneLiner ?? null,
    structuredData: normalizeStructuredData(row.structuredData),
    profileMarkdown: row.profileMarkdown ?? null,
    humanNotes: typeof row.humanNotes === "string" ? row.humanNotes : "",
    pinnedFields: cleanStringList(row.pinnedFields),
    status: normalizeProfileStatus(row.status, "empty"),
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
}

const STRUCTURED_SUB_KEYS = [
  "positioning",
  "capabilities",
  "nonGoals",
  "techStack",
  "envConstraints",
  "relations",
  "verifyCommands",
  "redlines",
] as const

type StructuredSubKey = (typeof STRUCTURED_SUB_KEYS)[number]

function isStructuredSubKeyPinned(pinnedSet: ReadonlySet<string>, key: StructuredSubKey): boolean {
  return pinnedSet.has(`structuredData.${key}`) || pinnedSet.has(key)
}

function mergeStructuredDataWithPins(
  existing: CommanderRepoProfileStructured | null,
  incoming: CommanderRepoProfileStructured | null,
  pinnedSet: ReadonlySet<string>,
): CommanderRepoProfileStructured | null {
  if (pinnedSet.has("structuredData")) {
    return existing
  }
  if (!incoming) {
    // If incoming clears structuredData, still preserve any individually pinned sub-fields
    if (!existing) return null
    const hasPinnedSubKey = STRUCTURED_SUB_KEYS.some((k) => isStructuredSubKeyPinned(pinnedSet, k))
    if (!hasPinnedSubKey) return null
    const merged: CommanderRepoProfileStructured = {
      positioning: {},
      capabilities: [],
      nonGoals: [],
      techStack: [],
      envConstraints: [],
      relations: { upstream: [], downstream: [], protocols: [] },
      verifyCommands: {},
      redlines: { highRiskPaths: [], collaborationRules: [] },
    }
    for (const k of STRUCTURED_SUB_KEYS) {
      if (isStructuredSubKeyPinned(pinnedSet, k)) {
        ;(merged as Record<StructuredSubKey, unknown>)[k] = existing[k]
      }
    }
    return merged
  }
  if (!existing) return incoming

  const merged: CommanderRepoProfileStructured = { ...incoming }
  for (const k of STRUCTURED_SUB_KEYS) {
    if (isStructuredSubKeyPinned(pinnedSet, k)) {
      ;(merged as Record<StructuredSubKey, unknown>)[k] = existing[k]
    }
  }
  return merged
}

/**
 * Pure merge for automated / machine profile refreshes.
 * Hard guarantees:
 * 1. NEVER overwrites `existing.humanNotes`.
 * 2. NEVER overwrites `existing.pinnedFields`.
 * 3. Preserves the existing value for every field listed in `existing.pinnedFields`
 *    (supports top-level fields such as `"domainGroup"`, `"summaryOneLiner"`, `"displayName"`,
 *    `"gitUrl"`, `"profileMarkdown"`, `"structuredData"`, as well as `"structuredData.<subKey>"` / `"<subKey>"`).
 */
export function mergeMachineProfileUpdate(
  existing: CommanderRepoProfileRecord | null | undefined,
  incoming: MachineProfileUpdateInput,
): CommanderRepoProfileRecord {
  const now = incoming.now ?? Date.now()
  const repoKey = existing?.repoKey ?? incoming.repoKey.trim()
  const pinnedFields = existing ? cleanStringList(existing.pinnedFields) : []
  const pinnedSet = new Set(pinnedFields)

  const pickPinned = <T>(field: string, existingVal: T, nextVal: T): T => {
    if (existing && pinnedSet.has(field)) return existingVal
    return nextVal
  }

  const incomingDisplayName = cleanOptionalString(incoming.displayName)
  const displayName = pickPinned(
    "displayName",
    existing?.displayName ?? deriveDisplayNameFromRepoKey(repoKey),
    incomingDisplayName ?? existing?.displayName ?? deriveDisplayNameFromRepoKey(repoKey),
  )

  const nextGitUrl = incoming.gitUrl !== undefined ? cleanNullableString(incoming.gitUrl) : (existing?.gitUrl ?? null)
  const gitUrl = pickPinned("gitUrl", existing?.gitUrl ?? null, nextGitUrl)

  const incomingDomain = cleanOptionalString(incoming.domainGroup)
  const domainGroup = pickPinned(
    "domainGroup",
    existing?.domainGroup ?? DEFAULT_DOMAIN_GROUP,
    incomingDomain ?? existing?.domainGroup ?? DEFAULT_DOMAIN_GROUP,
  )

  const nextSummary =
    incoming.summaryOneLiner !== undefined
      ? cleanNullableString(incoming.summaryOneLiner)
      : (existing?.summaryOneLiner ?? null)
  const summaryOneLiner = pickPinned("summaryOneLiner", existing?.summaryOneLiner ?? null, nextSummary)

  const nextMarkdown =
    incoming.profileMarkdown !== undefined ? (incoming.profileMarkdown ?? null) : (existing?.profileMarkdown ?? null)
  const profileMarkdown = pickPinned("profileMarkdown", existing?.profileMarkdown ?? null, nextMarkdown)

  const existingStructured = normalizeStructuredData(existing?.structuredData)
  const structuredData =
    incoming.structuredData !== undefined
      ? mergeStructuredDataWithPins(existingStructured, normalizeStructuredData(incoming.structuredData), pinnedSet)
      : existingStructured

  const status = normalizeProfileStatus(incoming.status, "ready")
  const analyzedAt =
    incoming.analyzedAt !== undefined ? incoming.analyzedAt : status === "ready" ? now : (existing?.analyzedAt ?? null)

  return {
    repoKey,
    displayName,
    gitUrl,
    domainGroup,
    summaryOneLiner,
    structuredData,
    profileMarkdown,
    // Hard invariant: never overwrite humanNotes or pinnedFields from machine refresh
    humanNotes: existing?.humanNotes ?? "",
    pinnedFields,
    status,
    analyzedCommitSha:
      incoming.analyzedCommitSha !== undefined
        ? cleanNullableString(incoming.analyzedCommitSha)
        : (existing?.analyzedCommitSha ?? null),
    analyzedBranch:
      incoming.analyzedBranch !== undefined
        ? cleanNullableString(incoming.analyzedBranch)
        : (existing?.analyzedBranch ?? null),
    analyzedPeerId:
      incoming.analyzedPeerId !== undefined
        ? cleanNullableString(incoming.analyzedPeerId)
        : (existing?.analyzedPeerId ?? null),
    analyzedAt,
    lastDelegationId:
      incoming.lastDelegationId !== undefined
        ? cleanNullableString(incoming.lastDelegationId)
        : (existing?.lastDelegationId ?? null),
    lastError:
      incoming.lastError !== undefined
        ? cleanNullableString(incoming.lastError)
        : status === "ready" || status === "refreshing"
          ? null
          : (existing?.lastError ?? null),
    updatedByPeerId:
      incoming.updatedByPeerId !== undefined
        ? cleanNullableString(incoming.updatedByPeerId)
        : (existing?.updatedByPeerId ?? null),
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  }
}

function expandPlatformAliases(platform: string): string[] {
  const p = platform.trim().toLowerCase()
  if (!p) return []
  if (p === "darwin") return ["darwin", "macos", "mac", "osx"]
  if (p === "win32") return ["win32", "windows", "win"]
  return [p]
}

function sortInstances(instances: CommanderRepoInstance[]): CommanderRepoInstance[] {
  return [...instances].sort((a, b) => {
    if (a.isLocal !== b.isLocal) return a.isLocal ? -1 : 1
    return a.peerName.localeCompare(b.peerName)
  })
}

export function buildRepoProfileViews(
  persistedRows: readonly CommanderRepoProfileRecord[],
  clusterNodes: readonly ClusterNodeInfo[],
): CommanderRepoProfileView[] {
  const instancesByKey = new Map<string, CommanderRepoInstance[]>()

  for (const node of clusterNodes) {
    for (const repo of node.repos) {
      const repoKey = computeCanonicalRepoKey({
        gitUrl: repo.gitUrl,
        peerId: node.peerId,
        repoId: repo.remoteRepoId || repo.id,
      })
      const list = instancesByKey.get(repoKey) ?? []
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
      instancesByKey.set(repoKey, list)
    }
  }

  const seenKeys = new Set<string>()
  const views: CommanderRepoProfileView[] = []

  for (const row of persistedRows) {
    seenKeys.add(row.repoKey)
    const instances = sortInstances(instancesByKey.get(row.repoKey) ?? [])
    views.push({
      ...row,
      gitUrl: row.gitUrl ?? cleanNullableString(instances.find((i) => i.gitUrl)?.gitUrl),
      persisted: true,
      instances,
    })
  }

  for (const [repoKey, rawInstances] of instancesByKey.entries()) {
    if (seenKeys.has(repoKey)) continue
    const instances = sortInstances(rawInstances)
    const primary = instances[0]
    views.push({
      repoKey,
      displayName: primary?.name || deriveDisplayNameFromRepoKey(repoKey),
      gitUrl: cleanNullableString(instances.find((i) => i.gitUrl)?.gitUrl),
      domainGroup: DEFAULT_DOMAIN_GROUP,
      summaryOneLiner: null,
      structuredData: null,
      profileMarkdown: null,
      humanNotes: "",
      pinnedFields: [],
      status: "empty",
      analyzedCommitSha: null,
      analyzedBranch: null,
      analyzedPeerId: null,
      analyzedAt: null,
      lastDelegationId: null,
      lastError: null,
      updatedByPeerId: null,
      createdAt: null,
      updatedAt: null,
      persisted: false,
      instances,
    })
  }

  views.sort((a, b) => {
    const aUncat = a.domainGroup === DEFAULT_DOMAIN_GROUP ? 1 : 0
    const bUncat = b.domainGroup === DEFAULT_DOMAIN_GROUP ? 1 : 0
    if (aUncat !== bUncat) return aUncat - bUncat
    const domainCmp = a.domainGroup.localeCompare(b.domainGroup)
    if (domainCmp !== 0) return domainCmp
    const updatedDiff = (b.updatedAt ?? 0) - (a.updatedAt ?? 0)
    if (updatedDiff !== 0) return updatedDiff
    return a.displayName.localeCompare(b.displayName)
  })

  return views
}

export function filterRepoProfiles(
  profiles: readonly CommanderRepoProfileView[],
  filter?: RepoProfileFilter,
): CommanderRepoProfileView[] {
  if (!filter) return [...profiles]

  const query = filter.query?.trim().toLowerCase() || ""
  const domain = filter.domain?.trim().toLowerCase() || ""
  const envTag = filter.envTag?.trim().toLowerCase() || ""
  const peer = filter.peer?.trim().toLowerCase() || ""
  const status = filter.status?.trim().toLowerCase() || ""

  return profiles.filter((p) => {
    if (domain && p.domainGroup.toLowerCase() !== domain) return false
    if (status && p.status.toLowerCase() !== status) return false

    if (peer) {
      const peerMatch = p.instances.some((inst) => {
        if (peer === "local" && inst.isLocal) return true
        return inst.peerId.toLowerCase() === peer || inst.peerName.toLowerCase().includes(peer)
      })
      if (!peerMatch) return false
    }

    if (envTag) {
      const candidates: string[] = [...(p.structuredData?.envConstraints ?? []), ...(p.structuredData?.techStack ?? [])]
      for (const inst of p.instances) {
        candidates.push(...inst.tags, ...expandPlatformAliases(inst.platform))
      }
      const envMatch = candidates.some((c) => c.toLowerCase().includes(envTag))
      if (!envMatch) return false
    }

    if (query) {
      const haystacks: string[] = [
        p.repoKey,
        p.displayName,
        p.gitUrl ?? "",
        p.domainGroup,
        p.summaryOneLiner ?? "",
        p.humanNotes,
        p.profileMarkdown ?? "",
        p.structuredData?.positioning?.summary ?? "",
        p.structuredData?.positioning?.ownership ?? "",
        ...(p.structuredData?.capabilities ?? []),
        ...(p.structuredData?.techStack ?? []),
        ...(p.structuredData?.envConstraints ?? []),
        ...p.instances.flatMap((i) => [i.repoId, i.qualifiedRepoId, i.name, i.peerName, i.peerId]),
      ]
      const queryMatch = haystacks.some((h) => h.toLowerCase().includes(query))
      if (!queryMatch) return false
    }

    return true
  })
}

export function matchRepoProfile(
  profiles: readonly CommanderRepoProfileView[],
  identifier: string,
): CommanderRepoProfileView | null {
  const target = identifier.trim()
  if (!target) return null
  const lower = target.toLowerCase()
  const normUrl = normalizeGitUrlForMatch(target.replace(/\/+$/, ""))

  // 1. Exact repoKey (or normalized gitUrl matching repoKey)
  for (const p of profiles) {
    if (p.repoKey === target || p.repoKey.toLowerCase() === lower) return p
    if (normUrl && p.repoKey.toLowerCase() === normUrl) return p
  }

  // 2. Exact qualifiedRepoId on any instance
  for (const p of profiles) {
    if (p.instances.some((i) => i.qualifiedRepoId === target)) return p
  }

  // 3. Exact raw repoId on any instance (also strip peer~ prefix if caller passed qualified form)
  const parsed = parseQualifiedId(target)
  for (const p of profiles) {
    if (
      p.instances.some((i) => {
        if (parsed) return i.peerId === parsed.peerId && i.repoId === parsed.innerId
        return i.repoId === target
      })
    ) {
      return p
    }
  }

  // 4. Exact displayName (case-sensitive then case-insensitive)
  const exactName = profiles.find((p) => p.displayName === target)
  if (exactName) return exactName
  const lowerName = profiles.find((p) => p.displayName.toLowerCase() === lower)
  if (lowerName) return lowerName

  // 5. Instance name match (case-insensitive)
  const instName = profiles.find((p) => p.instances.some((i) => i.name.toLowerCase() === lower))
  if (instName) return instName

  return null
}

// ---------------------------------------------------------------------------
// Database-backed service operations
// ---------------------------------------------------------------------------

async function resolveActorPeerId(explicit?: string | null): Promise<string | null> {
  if (explicit !== undefined) return cleanNullableString(explicit)
  try {
    const self = await getLocalPeerIdentity()
    return self.peerId
  } catch {
    return null
  }
}

export async function listRepoProfiles(filter?: RepoProfileFilter): Promise<CommanderRepoProfileView[]> {
  const [rows, nodes] = await Promise.all([
    db.select().from(commanderRepoProfiles),
    listClusterNodes().catch(() => [] as ClusterNodeInfo[]),
  ])
  const records = rows.map(toRepoProfileRecord)
  const views = buildRepoProfileViews(records, nodes)
  return filterRepoProfiles(views, filter)
}

export async function getRepoProfile(identifier: string): Promise<CommanderRepoProfileView | null> {
  const views = await listRepoProfiles()
  return matchRepoProfile(views, identifier)
}

export async function upsertMachineProfile(input: MachineProfileUpdateInput): Promise<CommanderRepoProfileRecord> {
  const repoKey = input.repoKey.trim()
  if (!repoKey) {
    throw new CommanderError("repoKey 不能为空", 400)
  }

  const updatedByPeerId = await resolveActorPeerId(input.updatedByPeerId)

  const saved = await db.transaction(async (tx) => {
    const [existingRow] = await tx
      .select()
      .from(commanderRepoProfiles)
      .where(eq(commanderRepoProfiles.repoKey, repoKey))
      .limit(1)
      .for("update")

    if (!existingRow) {
      const created = mergeMachineProfileUpdate(null, {
        ...input,
        repoKey,
        updatedByPeerId,
      })
      const inserted = await tx
        .insert(commanderRepoProfiles)
        .values(created)
        .onConflictDoNothing({ target: commanderRepoProfiles.repoKey })
        .returning()

      if (inserted.length > 0) {
        return toRepoProfileRecord(inserted[0])
      }
      // Lost concurrent insert race — lock the newly committed row below and merge cleanly
    }

    const lockedRow =
      existingRow ??
      (
        await tx
          .select()
          .from(commanderRepoProfiles)
          .where(eq(commanderRepoProfiles.repoKey, repoKey))
          .limit(1)
          .for("update")
      )[0]

    const existing = lockedRow ? toRepoProfileRecord(lockedRow) : null
    const merged = mergeMachineProfileUpdate(existing, {
      ...input,
      repoKey,
      updatedByPeerId,
    })

    if (!lockedRow) {
      await tx.insert(commanderRepoProfiles).values(merged)
      return merged
    }

    // Never touch humanNotes / pinnedFields on machine refresh updates
    await tx
      .update(commanderRepoProfiles)
      .set({
        displayName: merged.displayName,
        gitUrl: merged.gitUrl,
        domainGroup: merged.domainGroup,
        summaryOneLiner: merged.summaryOneLiner,
        structuredData: merged.structuredData,
        profileMarkdown: merged.profileMarkdown,
        status: merged.status,
        analyzedCommitSha: merged.analyzedCommitSha,
        analyzedBranch: merged.analyzedBranch,
        analyzedPeerId: merged.analyzedPeerId,
        analyzedAt: merged.analyzedAt,
        lastDelegationId: merged.lastDelegationId,
        lastError: merged.lastError,
        updatedByPeerId: merged.updatedByPeerId,
        updatedAt: merged.updatedAt,
      })
      .where(eq(commanderRepoProfiles.repoKey, repoKey))

    return merged
  })

  if (saved.status !== "refreshing") {
    notifyAssetChanged("commander_repo_profile")
  }
  return saved
}

export async function updateHumanProfile(
  identifier: string,
  patch: HumanProfilePatch,
): Promise<CommanderRepoProfileRecord> {
  const keyInput = identifier.trim()
  if (!keyInput) {
    throw new CommanderError("repoKey 不能为空", 400)
  }

  // Resolve target repoKey & optional cluster view before opening DB transaction
  let targetRepoKey = keyInput
  let matchedView: CommanderRepoProfileView | null = null
  const [probeRow] = await db
    .select({ repoKey: commanderRepoProfiles.repoKey })
    .from(commanderRepoProfiles)
    .where(eq(commanderRepoProfiles.repoKey, keyInput))
    .limit(1)

  if (!probeRow) {
    matchedView = await getRepoProfile(keyInput)
    if (!matchedView) {
      throw new CommanderError(`未找到仓库画像 (${keyInput})`, 404)
    }
    targetRepoKey = matchedView.repoKey
  }

  const now = Date.now()
  const updatedByPeerId = await resolveActorPeerId(patch.updatedByPeerId)

  const applyHumanPatch = (existing: CommanderRepoProfileRecord): CommanderRepoProfileRecord => ({
    ...existing,
    displayName: cleanOptionalString(patch.displayName) ?? existing.displayName,
    domainGroup:
      patch.domainGroup !== undefined
        ? (cleanOptionalString(patch.domainGroup) ?? DEFAULT_DOMAIN_GROUP)
        : existing.domainGroup,
    summaryOneLiner:
      patch.summaryOneLiner !== undefined ? cleanNullableString(patch.summaryOneLiner) : existing.summaryOneLiner,
    humanNotes: patch.humanNotes !== undefined ? patch.humanNotes : existing.humanNotes,
    pinnedFields: patch.pinnedFields !== undefined ? cleanStringList(patch.pinnedFields) : existing.pinnedFields,
    profileMarkdown: patch.profileMarkdown !== undefined ? (patch.profileMarkdown ?? null) : existing.profileMarkdown,
    structuredData:
      patch.structuredData !== undefined ? normalizeStructuredData(patch.structuredData) : existing.structuredData,
    updatedByPeerId,
    updatedAt: now,
  })

  const saved = await db.transaction(async (tx) => {
    const [existingRow] = await tx
      .select()
      .from(commanderRepoProfiles)
      .where(eq(commanderRepoProfiles.repoKey, targetRepoKey))
      .limit(1)
      .for("update")

    if (!existingRow) {
      // Materialize a cluster repo that hasn't been analyzed yet so humans can annotate/pin it immediately
      if (!matchedView) {
        throw new CommanderError(`未找到仓库画像 (${keyInput})`, 404)
      }
      const created: CommanderRepoProfileRecord = {
        repoKey: targetRepoKey,
        displayName: cleanOptionalString(patch.displayName) ?? matchedView.displayName,
        gitUrl: matchedView.gitUrl,
        domainGroup: cleanOptionalString(patch.domainGroup) ?? DEFAULT_DOMAIN_GROUP,
        summaryOneLiner: patch.summaryOneLiner !== undefined ? cleanNullableString(patch.summaryOneLiner) : null,
        structuredData: patch.structuredData !== undefined ? normalizeStructuredData(patch.structuredData) : null,
        profileMarkdown: patch.profileMarkdown !== undefined ? (patch.profileMarkdown ?? null) : null,
        humanNotes: patch.humanNotes ?? "",
        pinnedFields: patch.pinnedFields !== undefined ? cleanStringList(patch.pinnedFields) : [],
        status: "empty",
        analyzedCommitSha: null,
        analyzedBranch: null,
        analyzedPeerId: null,
        analyzedAt: null,
        lastDelegationId: null,
        lastError: null,
        updatedByPeerId,
        createdAt: now,
        updatedAt: now,
      }

      const inserted = await tx
        .insert(commanderRepoProfiles)
        .values(created)
        .onConflictDoNothing({ target: commanderRepoProfiles.repoKey })
        .returning()

      if (inserted.length > 0) {
        return toRepoProfileRecord(inserted[0])
      }
      // Lost concurrent insert race — fall through to lock and update the newly inserted row
    }

    const lockedRow =
      existingRow ??
      (
        await tx
          .select()
          .from(commanderRepoProfiles)
          .where(eq(commanderRepoProfiles.repoKey, targetRepoKey))
          .limit(1)
          .for("update")
      )[0]

    if (!lockedRow) {
      throw new CommanderError(`未找到仓库画像 (${keyInput})`, 404)
    }

    const nextRecord = applyHumanPatch(toRepoProfileRecord(lockedRow))

    await tx
      .update(commanderRepoProfiles)
      .set({
        displayName: nextRecord.displayName,
        domainGroup: nextRecord.domainGroup,
        summaryOneLiner: nextRecord.summaryOneLiner,
        humanNotes: nextRecord.humanNotes,
        pinnedFields: nextRecord.pinnedFields,
        profileMarkdown: nextRecord.profileMarkdown,
        structuredData: nextRecord.structuredData,
        updatedByPeerId: nextRecord.updatedByPeerId,
        updatedAt: nextRecord.updatedAt,
      })
      .where(eq(commanderRepoProfiles.repoKey, nextRecord.repoKey))

    return nextRecord
  })

  notifyAssetChanged("commander_repo_profile")
  return saved
}

export async function importRepoProfiles(
  items: readonly ImportRepoProfileItem[],
  options?: { updatedByPeerId?: string | null },
): Promise<ImportRepoProfilesResult> {
  if (!Array.isArray(items) || items.length === 0) {
    throw new CommanderError("导入列表 items 不能为空", 400)
  }

  const now = Date.now()
  const updatedByPeerId = await resolveActorPeerId(options?.updatedByPeerId)
  let createdCount = 0
  let updatedCount = 0
  const saved: CommanderRepoProfileRecord[] = []

  for (const item of items) {
    const repoKey =
      cleanOptionalString(item.repoKey) ??
      (item.gitUrl || item.repoId
        ? computeCanonicalRepoKey({
            gitUrl: item.gitUrl,
            peerId: item.peerId,
            repoId: item.repoId ?? "",
          })
        : undefined)

    if (!repoKey) {
      throw new CommanderError("导入项缺少 repoKey（或可推导的 gitUrl / repoId）", 400)
    }

    const [existingRow] = await db
      .select()
      .from(commanderRepoProfiles)
      .where(eq(commanderRepoProfiles.repoKey, repoKey))
      .limit(1)

    const existing = existingRow ? toRepoProfileRecord(existingRow) : null
    const hasRichContent = Boolean(
      cleanOptionalString(item.summaryOneLiner) || item.structuredData || cleanOptionalString(item.profileMarkdown),
    )

    const nextRecord: CommanderRepoProfileRecord = {
      repoKey,
      displayName:
        cleanOptionalString(item.displayName) ?? existing?.displayName ?? deriveDisplayNameFromRepoKey(repoKey),
      gitUrl: item.gitUrl !== undefined ? cleanNullableString(item.gitUrl) : (existing?.gitUrl ?? null),
      domainGroup:
        item.domainGroup !== undefined
          ? (cleanOptionalString(item.domainGroup) ?? DEFAULT_DOMAIN_GROUP)
          : (existing?.domainGroup ?? DEFAULT_DOMAIN_GROUP),
      summaryOneLiner:
        item.summaryOneLiner !== undefined
          ? cleanNullableString(item.summaryOneLiner)
          : (existing?.summaryOneLiner ?? null),
      structuredData:
        item.structuredData !== undefined
          ? normalizeStructuredData(item.structuredData)
          : (existing?.structuredData ?? null),
      profileMarkdown:
        item.profileMarkdown !== undefined ? (item.profileMarkdown ?? null) : (existing?.profileMarkdown ?? null),
      humanNotes: item.humanNotes !== undefined ? item.humanNotes : (existing?.humanNotes ?? ""),
      pinnedFields:
        item.pinnedFields !== undefined ? cleanStringList(item.pinnedFields) : (existing?.pinnedFields ?? []),
      status: item.status
        ? normalizeProfileStatus(item.status, existing?.status ?? "ready")
        : (existing?.status ?? (hasRichContent ? "ready" : "empty")),
      analyzedCommitSha:
        item.analyzedCommitSha !== undefined
          ? cleanNullableString(item.analyzedCommitSha)
          : (existing?.analyzedCommitSha ?? null),
      analyzedBranch:
        item.analyzedBranch !== undefined
          ? cleanNullableString(item.analyzedBranch)
          : (existing?.analyzedBranch ?? null),
      analyzedPeerId:
        item.analyzedPeerId !== undefined
          ? cleanNullableString(item.analyzedPeerId)
          : (existing?.analyzedPeerId ?? null),
      analyzedAt: item.analyzedAt !== undefined ? item.analyzedAt : (existing?.analyzedAt ?? null),
      lastDelegationId: existing?.lastDelegationId ?? null,
      lastError: existing?.lastError ?? null,
      updatedByPeerId,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    }

    await db
      .insert(commanderRepoProfiles)
      .values(nextRecord)
      .onConflictDoUpdate({
        target: commanderRepoProfiles.repoKey,
        set: {
          displayName: nextRecord.displayName,
          gitUrl: nextRecord.gitUrl,
          domainGroup: nextRecord.domainGroup,
          summaryOneLiner: nextRecord.summaryOneLiner,
          structuredData: nextRecord.structuredData,
          profileMarkdown: nextRecord.profileMarkdown,
          humanNotes: nextRecord.humanNotes,
          pinnedFields: nextRecord.pinnedFields,
          status: nextRecord.status,
          analyzedCommitSha: nextRecord.analyzedCommitSha,
          analyzedBranch: nextRecord.analyzedBranch,
          analyzedPeerId: nextRecord.analyzedPeerId,
          analyzedAt: nextRecord.analyzedAt,
          updatedByPeerId: nextRecord.updatedByPeerId,
          updatedAt: nextRecord.updatedAt,
        },
      })

    if (existing) updatedCount += 1
    else createdCount += 1
    saved.push(nextRecord)
  }

  if (saved.length > 0) {
    notifyAssetChanged("commander_repo_profile")
  }

  return {
    imported: saved.length,
    created: createdCount,
    updated: updatedCount,
    items: saved,
  }
}

export async function setProfileStatus(
  repoKeyInput: string,
  statusInput: CommanderRepoProfileStatus,
  meta?: ProfileStatusMeta,
): Promise<CommanderRepoProfileRecord> {
  const repoKey = repoKeyInput.trim()
  if (!repoKey) {
    throw new CommanderError("repoKey 不能为空", 400)
  }
  const status = normalizeProfileStatus(statusInput, "empty")
  const now = Date.now()
  const updatedByPeerId = await resolveActorPeerId(meta?.updatedByPeerId)

  const [existingRow] = await db
    .select()
    .from(commanderRepoProfiles)
    .where(eq(commanderRepoProfiles.repoKey, repoKey))
    .limit(1)

  if (existingRow) {
    const existing = toRepoProfileRecord(existingRow)
    const nextRecord: CommanderRepoProfileRecord = {
      ...existing,
      displayName: cleanOptionalString(meta?.displayName) ?? existing.displayName,
      gitUrl: meta?.gitUrl !== undefined ? cleanNullableString(meta.gitUrl) : existing.gitUrl,
      status,
      lastDelegationId:
        meta?.lastDelegationId !== undefined ? cleanNullableString(meta.lastDelegationId) : existing.lastDelegationId,
      lastError:
        meta?.lastError !== undefined
          ? cleanNullableString(meta.lastError)
          : status === "refreshing" || status === "ready"
            ? null
            : existing.lastError,
      analyzedCommitSha:
        meta?.analyzedCommitSha !== undefined
          ? cleanNullableString(meta.analyzedCommitSha)
          : existing.analyzedCommitSha,
      analyzedBranch:
        meta?.analyzedBranch !== undefined ? cleanNullableString(meta.analyzedBranch) : existing.analyzedBranch,
      analyzedPeerId:
        meta?.analyzedPeerId !== undefined ? cleanNullableString(meta.analyzedPeerId) : existing.analyzedPeerId,
      analyzedAt: meta?.analyzedAt !== undefined ? meta.analyzedAt : existing.analyzedAt,
      updatedByPeerId,
      updatedAt: now,
    }

    await db
      .update(commanderRepoProfiles)
      .set({
        displayName: nextRecord.displayName,
        gitUrl: nextRecord.gitUrl,
        status: nextRecord.status,
        lastDelegationId: nextRecord.lastDelegationId,
        lastError: nextRecord.lastError,
        analyzedCommitSha: nextRecord.analyzedCommitSha,
        analyzedBranch: nextRecord.analyzedBranch,
        analyzedPeerId: nextRecord.analyzedPeerId,
        analyzedAt: nextRecord.analyzedAt,
        updatedByPeerId: nextRecord.updatedByPeerId,
        updatedAt: nextRecord.updatedAt,
      })
      .where(eq(commanderRepoProfiles.repoKey, repoKey))

    if (nextRecord.status !== "refreshing") {
      notifyAssetChanged("commander_repo_profile")
    }
    return nextRecord
  }

  const created: CommanderRepoProfileRecord = {
    repoKey,
    displayName: cleanOptionalString(meta?.displayName) ?? deriveDisplayNameFromRepoKey(repoKey),
    gitUrl: cleanNullableString(meta?.gitUrl),
    domainGroup: DEFAULT_DOMAIN_GROUP,
    summaryOneLiner: null,
    structuredData: null,
    profileMarkdown: null,
    humanNotes: "",
    pinnedFields: [],
    status,
    analyzedCommitSha: cleanNullableString(meta?.analyzedCommitSha),
    analyzedBranch: cleanNullableString(meta?.analyzedBranch),
    analyzedPeerId: cleanNullableString(meta?.analyzedPeerId),
    analyzedAt: meta?.analyzedAt ?? null,
    lastDelegationId: cleanNullableString(meta?.lastDelegationId),
    lastError: cleanNullableString(meta?.lastError),
    updatedByPeerId,
    createdAt: now,
    updatedAt: now,
  }

  await db.insert(commanderRepoProfiles).values(created)
  if (created.status !== "refreshing") {
    notifyAssetChanged("commander_repo_profile")
  }
  return created
}

export async function deleteRepoProfile(identifier: string): Promise<{ deleted: boolean; repoKey: string }> {
  const keyInput = identifier.trim()
  if (!keyInput) {
    throw new CommanderError("repoKey 不能为空", 400)
  }

  const deletedRows = await db
    .delete(commanderRepoProfiles)
    .where(eq(commanderRepoProfiles.repoKey, keyInput))
    .returning({ repoKey: commanderRepoProfiles.repoKey })

  if (deletedRows.length > 0) {
    const deletedKey = deletedRows[0].repoKey
    await recordSyncTombstone("commander_repo_profile", deletedKey)
    notifyAssetChanged("commander_repo_profile")
    return { deleted: true, repoKey: deletedKey }
  }

  // Fallback: allow deleting via displayName / repoId / qualifiedRepoId / gitUrl if persisted
  const matched = await getRepoProfile(keyInput)
  if (!matched?.persisted) {
    return { deleted: false, repoKey: keyInput }
  }

  const retryDeleted = await db
    .delete(commanderRepoProfiles)
    .where(eq(commanderRepoProfiles.repoKey, matched.repoKey))
    .returning({ repoKey: commanderRepoProfiles.repoKey })

  if (retryDeleted.length > 0) {
    await recordSyncTombstone("commander_repo_profile", matched.repoKey)
    notifyAssetChanged("commander_repo_profile")
    return { deleted: true, repoKey: matched.repoKey }
  }

  return { deleted: false, repoKey: matched.repoKey }
}
