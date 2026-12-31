import { randomBytes } from "node:crypto"
import { hostname, networkInterfaces, platform } from "node:os"
import { eq, inArray } from "drizzle-orm"
import { type RuntimeCatalogResponse, runtimeDiscovery } from "../../core/runtime-discovery"
import { db } from "../../db/index"
import { type PeerCapabilities, type PeerSyncScope, settings } from "../../db/schema"
import { APP_VERSION, getServerPort } from "../config"
import { runtimeHealthTracker } from "../runtime-health"
import { DEFAULT_SYNC_SCOPE, normalizePeerUrl, type PeerSelfInfo } from "./types"

export const SETTING_PEER_SELF_ID = "peer_self_id"
export const SETTING_PEER_SELF_NAME = "peer_self_name"
export const SETTING_PEER_PAIR_TOKEN = "peer_pair_token"
export const SETTING_PEER_ADVERTISED_URL = "peer_advertised_url"
export const SETTING_PEER_SYNC_SCOPE = "peer_sync_scope"
export const SETTING_PEER_SELF_TAGS = "peer_self_tags"
export const SETTING_PEER_SELF_DESCRIPTION = "peer_self_description"

const IDENTITY_KEYS = [
  SETTING_PEER_SELF_ID,
  SETTING_PEER_SELF_NAME,
  SETTING_PEER_PAIR_TOKEN,
  SETTING_PEER_ADVERTISED_URL,
  SETTING_PEER_SYNC_SCOPE,
  SETTING_PEER_SELF_TAGS,
  SETTING_PEER_SELF_DESCRIPTION,
] as const

export function normalizePeerTags(raw: readonly string[] | null | undefined): string[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const result: string[] = []
  for (const item of raw) {
    if (typeof item !== "string") continue
    const cleaned = item.trim().toLowerCase().slice(0, 40)
    if (!cleaned || seen.has(cleaned)) continue
    seen.add(cleaned)
    result.push(cleaned)
    if (result.length >= 20) break
  }
  return result
}

function parsePeerTags(raw: string | undefined | null): string[] {
  if (!raw) return []
  try {
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? normalizePeerTags(parsed) : []
  } catch {
    return []
  }
}

function defaultPeerName(): string {
  const raw = hostname() || "fourth-spark"
  return raw.replace(/\.local$/i, "")
}

export function generatePairToken(): string {
  return randomBytes(16).toString("hex")
}

/**
 * Detect Tailscale IPv4 (100.64.0.0/10 CGNAT range) and local LAN addresses for easy copy-paste pairing.
 */
export function detectTailscaleUrls(port = getServerPort()): string[] {
  const tailscaleIps: string[] = []
  const lanIps: string[] = []
  try {
    const ifaces = networkInterfaces()
    for (const entries of Object.values(ifaces)) {
      if (!entries) continue
      for (const entry of entries) {
        if (entry.internal) continue
        if (entry.family === "IPv4") {
          const parts = entry.address.split(".").map(Number)
          if (parts.length === 4 && parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127) {
            tailscaleIps.push(`http://${entry.address}:${port}`)
          } else if (
            parts.length === 4 &&
            (parts[0] === 10 ||
              (parts[0] === 192 && parts[1] === 168) ||
              (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31))
          ) {
            lanIps.push(`http://${entry.address}:${port}`)
          }
        }
      }
    }
  } catch {
    // ignore network interface inspection errors
  }

  const host = defaultPeerName()
  const urls: string[] = [...new Set(tailscaleIps)]
  if (host && /^[a-zA-Z0-9._-]+$/.test(host)) {
    urls.push(`http://${host}:${port}`)
  }
  for (const ip of lanIps) {
    if (!urls.includes(ip)) urls.push(ip)
  }
  return urls
}

export function parseSyncScope(raw: string | undefined | null): PeerSyncScope {
  if (!raw) return { ...DEFAULT_SYNC_SCOPE }
  try {
    const parsed = JSON.parse(raw) as Partial<PeerSyncScope>
    const legacyCommanderAssets =
      typeof parsed.commanderAssets === "boolean" ? parsed.commanderAssets : DEFAULT_SYNC_SCOPE.commanderConfig
    const commanderConfig = typeof parsed.commanderConfig === "boolean" ? parsed.commanderConfig : legacyCommanderAssets
    const commanderProfiles =
      typeof parsed.commanderProfiles === "boolean" ? parsed.commanderProfiles : legacyCommanderAssets
    return {
      customAgents: typeof parsed.customAgents === "boolean" ? parsed.customAgents : DEFAULT_SYNC_SCOPE.customAgents,
      promptFragments:
        typeof parsed.promptFragments === "boolean" ? parsed.promptFragments : DEFAULT_SYNC_SCOPE.promptFragments,
      agentMemories:
        typeof parsed.agentMemories === "boolean" ? parsed.agentMemories : DEFAULT_SYNC_SCOPE.agentMemories,
      agentsMd: typeof parsed.agentsMd === "boolean" ? parsed.agentsMd : DEFAULT_SYNC_SCOPE.agentsMd,
      settings: typeof parsed.settings === "boolean" ? parsed.settings : DEFAULT_SYNC_SCOPE.settings,
      gitHosts: typeof parsed.gitHosts === "boolean" ? parsed.gitHosts : DEFAULT_SYNC_SCOPE.gitHosts,
      commanderConfig,
      commanderProfiles,
      commanderAssets: commanderConfig && commanderProfiles,
    }
  } catch {
    return { ...DEFAULT_SYNC_SCOPE }
  }
}

async function upsertSetting(key: string, value: string): Promise<void> {
  const now = Date.now()
  await db
    .insert(settings)
    .values({ key, value, updatedAt: now })
    .onConflictDoUpdate({ target: settings.key, set: { value, updatedAt: now } })
}

let cachedIdentity: {
  peerId: string
  peerName: string
  pairToken: string
  advertisedUrl: string | null
  syncScope: PeerSyncScope
  tags: string[]
  description: string
} | null = null

export function invalidateIdentityCache(): void {
  cachedIdentity = null
}

async function ensureIdentityLoaded() {
  if (cachedIdentity) return cachedIdentity

  const rows = await db
    .select()
    .from(settings)
    .where(inArray(settings.key, [...IDENTITY_KEYS]))
  const map = new Map(rows.map((r) => [r.key, r.value]))

  let peerId = map.get(SETTING_PEER_SELF_ID)?.trim()
  if (!peerId) {
    peerId = crypto.randomUUID()
    await upsertSetting(SETTING_PEER_SELF_ID, peerId)
  }

  let peerName = map.get(SETTING_PEER_SELF_NAME)?.trim()
  if (!peerName) {
    peerName = defaultPeerName()
    await upsertSetting(SETTING_PEER_SELF_NAME, peerName)
  }

  let pairToken = map.get(SETTING_PEER_PAIR_TOKEN)?.trim()
  if (!pairToken) {
    pairToken = generatePairToken()
    await upsertSetting(SETTING_PEER_PAIR_TOKEN, pairToken)
  }

  const advertisedUrl = map.get(SETTING_PEER_ADVERTISED_URL)?.trim() || null
  const syncScope = parseSyncScope(map.get(SETTING_PEER_SYNC_SCOPE))
  const tags = parsePeerTags(map.get(SETTING_PEER_SELF_TAGS))
  const description = map.get(SETTING_PEER_SELF_DESCRIPTION)?.trim() ?? ""

  cachedIdentity = {
    peerId,
    peerName,
    pairToken,
    advertisedUrl,
    syncScope,
    tags,
    description,
  }
  return cachedIdentity
}

export function getLocalCapabilities(catalogOverride?: RuntimeCatalogResponse | null): PeerCapabilities {
  const catalog = catalogOverride ?? runtimeDiscovery.getCachedCatalog()
  if (catalog) {
    const runtimeHealth = runtimeHealthTracker.buildLocalRuntimeHealth(catalog, cachedIdentity?.peerId)
    const runtimes = catalog.runtimes.filter((r) => r.installed && r.enabled).map((r) => r.id)
    return {
      runtimes,
      runtimeHealth,
      version: APP_VERSION,
      hostname: defaultPeerName(),
      platform: platform(),
      tags: cachedIdentity ? [...cachedIdentity.tags] : [],
      description: cachedIdentity?.description ?? "",
    }
  }

  const discovered = runtimeDiscovery.getCachedAvailableRuntimeIds()
  return {
    runtimes: discovered ?? [],
    version: APP_VERSION,
    hostname: defaultPeerName(),
    platform: platform(),
    tags: cachedIdentity ? [...cachedIdentity.tags] : [],
    description: cachedIdentity?.description ?? "",
  }
}

export async function getLocalPeerIdentity(): Promise<PeerSelfInfo> {
  const [id, catalog] = await Promise.all([
    ensureIdentityLoaded(),
    runtimeDiscovery.getCatalog().catch(() => runtimeDiscovery.getCachedCatalog()),
  ])
  const caps = getLocalCapabilities(catalog)
  const detectedUrls = detectTailscaleUrls(getServerPort())
  return {
    peerId: id.peerId,
    peerName: id.peerName,
    hostname: caps.hostname ?? defaultPeerName(),
    platform: caps.platform ?? platform(),
    version: APP_VERSION,
    pairToken: id.pairToken,
    advertisedUrl: id.advertisedUrl ?? detectedUrls[0] ?? null,
    detectedUrls,
    runtimes: caps.runtimes,
    ...(caps.runtimeHealth ? { runtimeHealth: caps.runtimeHealth } : {}),
    tags: [...id.tags],
    description: id.description,
    syncScope: { ...id.syncScope },
  }
}

export async function getPeerSyncScope(): Promise<PeerSyncScope> {
  const id = await ensureIdentityLoaded()
  return { ...id.syncScope }
}

export async function updateLocalPeerIdentity(patch: {
  peerName?: string
  advertisedUrl?: string | null
  regenerateToken?: boolean
  syncScope?: Partial<PeerSyncScope>
  tags?: string[]
  description?: string
}): Promise<PeerSelfInfo> {
  const current = await ensureIdentityLoaded()

  if (patch.peerName !== undefined) {
    const cleaned = patch.peerName.trim()
    if (!cleaned) throw new Error("设备名称不能为空")
    await upsertSetting(SETTING_PEER_SELF_NAME, cleaned)
    current.peerName = cleaned
  }

  if (patch.advertisedUrl !== undefined) {
    if (patch.advertisedUrl === null || patch.advertisedUrl.trim() === "") {
      await db.delete(settings).where(eq(settings.key, SETTING_PEER_ADVERTISED_URL))
      current.advertisedUrl = null
    } else {
      const normalized = normalizePeerUrl(patch.advertisedUrl)
      await upsertSetting(SETTING_PEER_ADVERTISED_URL, normalized)
      current.advertisedUrl = normalized
    }
  }

  if (patch.regenerateToken) {
    const nextToken = generatePairToken()
    await upsertSetting(SETTING_PEER_PAIR_TOKEN, nextToken)
    current.pairToken = nextToken
  }

  if (patch.syncScope) {
    const nextPatch: Partial<PeerSyncScope> = { ...patch.syncScope }
    if (typeof patch.syncScope.commanderAssets === "boolean") {
      if (patch.syncScope.commanderConfig === undefined) {
        nextPatch.commanderConfig = patch.syncScope.commanderAssets
      }
      if (patch.syncScope.commanderProfiles === undefined) {
        nextPatch.commanderProfiles = patch.syncScope.commanderAssets
      }
    }
    const merged: PeerSyncScope = {
      ...current.syncScope,
      ...nextPatch,
    }
    merged.commanderAssets = merged.commanderConfig && merged.commanderProfiles
    await upsertSetting(SETTING_PEER_SYNC_SCOPE, JSON.stringify(merged))
    current.syncScope = merged
  }

  if (patch.tags !== undefined) {
    const normalizedTags = normalizePeerTags(patch.tags)
    await upsertSetting(SETTING_PEER_SELF_TAGS, JSON.stringify(normalizedTags))
    current.tags = normalizedTags
  }

  if (patch.description !== undefined) {
    const cleanedDesc = patch.description.trim().slice(0, 300)
    await upsertSetting(SETTING_PEER_SELF_DESCRIPTION, cleanedDesc)
    current.description = cleanedDesc
  }

  return getLocalPeerIdentity()
}
