import { randomBytes } from "node:crypto"
import { hostname, networkInterfaces, platform } from "node:os"
import { eq, inArray } from "drizzle-orm"
import { db } from "../../db/index"
import { type PeerCapabilities, type PeerSyncScope, settings } from "../../db/schema"
import { APP_VERSION, PORT } from "../config"
import { runtimeManager } from "../process-manager"
import { DEFAULT_SYNC_SCOPE, normalizePeerUrl, type PeerSelfInfo } from "./types"

export const SETTING_PEER_SELF_ID = "peer_self_id"
export const SETTING_PEER_SELF_NAME = "peer_self_name"
export const SETTING_PEER_PAIR_TOKEN = "peer_pair_token"
export const SETTING_PEER_ADVERTISED_URL = "peer_advertised_url"
export const SETTING_PEER_SYNC_SCOPE = "peer_sync_scope"

const IDENTITY_KEYS = [
  SETTING_PEER_SELF_ID,
  SETTING_PEER_SELF_NAME,
  SETTING_PEER_PAIR_TOKEN,
  SETTING_PEER_ADVERTISED_URL,
  SETTING_PEER_SYNC_SCOPE,
] as const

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
export function detectTailscaleUrls(port = PORT): string[] {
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
    return {
      customAgents: typeof parsed.customAgents === "boolean" ? parsed.customAgents : DEFAULT_SYNC_SCOPE.customAgents,
      promptFragments:
        typeof parsed.promptFragments === "boolean" ? parsed.promptFragments : DEFAULT_SYNC_SCOPE.promptFragments,
      agentMemories:
        typeof parsed.agentMemories === "boolean" ? parsed.agentMemories : DEFAULT_SYNC_SCOPE.agentMemories,
      agentsMd: typeof parsed.agentsMd === "boolean" ? parsed.agentsMd : DEFAULT_SYNC_SCOPE.agentsMd,
      settings: typeof parsed.settings === "boolean" ? parsed.settings : DEFAULT_SYNC_SCOPE.settings,
      gitHosts: typeof parsed.gitHosts === "boolean" ? parsed.gitHosts : DEFAULT_SYNC_SCOPE.gitHosts,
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

  cachedIdentity = {
    peerId,
    peerName,
    pairToken,
    advertisedUrl,
    syncScope,
  }
  return cachedIdentity
}

export function getLocalCapabilities(): PeerCapabilities {
  return {
    runtimes: runtimeManager.listProviders().map((p) => p.id),
    version: APP_VERSION,
    hostname: defaultPeerName(),
    platform: platform(),
  }
}

export async function getLocalPeerIdentity(): Promise<PeerSelfInfo> {
  const id = await ensureIdentityLoaded()
  const caps = getLocalCapabilities()
  const detectedUrls = detectTailscaleUrls(PORT)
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
    const merged: PeerSyncScope = {
      ...current.syncScope,
      ...patch.syncScope,
    }
    await upsertSetting(SETTING_PEER_SYNC_SCOPE, JSON.stringify(merged))
    current.syncScope = merged
  }

  return getLocalPeerIdentity()
}
