import type {
  PeerCapabilities,
  PeerSyncScope,
  RuntimeAuthStatus,
  RuntimeHealthEntry,
  RuntimeHealthLevel,
  RuntimeQuotaStatus,
} from "../../db/schema"

export type {
  PeerCapabilities,
  PeerSyncScope,
  RuntimeAuthStatus,
  RuntimeHealthEntry,
  RuntimeHealthLevel,
  RuntimeQuotaStatus,
}

export const PEER_ID_PREFIX = "peer~"
export const PEER_ID_SEP = "~"

export const PEER_HEADER_FORWARDED = "x-peer-forwarded"
export const PEER_HEADER_TOKEN = "x-peer-token"
export const PEER_HEADER_ID = "x-peer-id"

export const DEFAULT_SYNC_SCOPE: PeerSyncScope = {
  customAgents: true,
  promptFragments: true,
  agentMemories: true,
  agentsMd: true,
  settings: true,
  gitHosts: true,
  commanderConfig: true,
  commanderProfiles: true,
  commanderAssets: true,
}

export type PeerStatus = "online" | "connecting" | "offline" | "auth_error"

export type PeerSyncEntityType =
  | "custom_agent"
  | "prompt_fragment"
  | "agent_memory"
  | "git_host"
  | "setting"
  | "agents_md"
  | "commander_repo_profile"
  | "commander_config"

export interface PeerSelfInfo {
  peerId: string
  peerName: string
  hostname: string
  platform: string
  version: string
  pairToken: string
  advertisedUrl: string | null
  detectedUrls: string[]
  runtimes: string[]
  runtimeHealth?: Record<string, RuntimeHealthEntry>
  tags: string[]
  description: string
  syncScope: PeerSyncScope
}

export interface PeerSyncSummary {
  syncedAt: number
  pulled: number
  pushed: number
  conflictsResolved: number
  details: {
    promptFragments: number
    customAgents: number
    agentMemories: number
    gitHosts: number
    settings: number
    agentsMd: number
    commanderRepoProfiles: number
    commanderConfigs: number
    tombstones: number
  }
}

export interface PeerInfo {
  id: string
  name: string
  url: string
  enabled: boolean
  status: PeerStatus
  latencyMs: number | null
  repoCount: number
  runningCount: number
  capabilities: PeerCapabilities | null
  lastSeenAt: number | null
  lastSyncAt: number | null
  lastError: string | null
  lastSyncError: string | null
  lastSyncSummary: PeerSyncSummary | null
  createdAt: number
  updatedAt: number
}

export interface PeerHandshakeRequest {
  peerId: string
  peerName: string
  url?: string | null
  /** Token expected by the receiver (receiver's pairToken). */
  token: string
  /** Caller's own pairToken so receiver can connect back seamlessly. */
  callerToken: string
  capabilities?: PeerCapabilities
}

export interface PeerHandshakeResponse {
  peerId: string
  peerName: string
  capabilities: PeerCapabilities
  knownPeers?: Array<{ id: string; name: string; url: string }>
}

export interface PeerHeartbeatInfo {
  peerId: string
  peerName: string
  capabilities: PeerCapabilities
  repoCount: number
  runningCount: number
  ts: number
}

/**
 * Qualify a remote entity ID (repoId, taskId, inbox itemKey, etc.) with its owning peerId.
 * Uses `~` (RFC 3986 unreserved) so IDs remain URL-safe without colliding with UUIDs or `:` keys.
 */
export function qualifyId(peerId: string, innerId: string): string {
  if (!peerId || !innerId) return innerId
  if (innerId.startsWith(PEER_ID_PREFIX)) return innerId
  return `${PEER_ID_PREFIX}${peerId}${PEER_ID_SEP}${innerId}`
}

/**
 * Parse a qualified remote ID back into `{ peerId, innerId }`, or `null` if local.
 */
export function parseQualifiedId(value: string | undefined | null): { peerId: string; innerId: string } | null {
  if (!value || !value.startsWith(PEER_ID_PREFIX)) return null
  const rest = value.slice(PEER_ID_PREFIX.length)
  const sepIdx = rest.indexOf(PEER_ID_SEP)
  if (sepIdx <= 0 || sepIdx === rest.length - 1) return null
  const peerId = rest.slice(0, sepIdx)
  const innerId = rest.slice(sepIdx + 1)
  if (!peerId || !innerId) return null
  return { peerId, innerId }
}

export function isQualifiedId(value: string | undefined | null): boolean {
  return parseQualifiedId(value) !== null
}

export function stripPeerPrefix(value: string): string {
  return parseQualifiedId(value)?.innerId ?? value
}

export function normalizePeerUrl(raw: string): string {
  let trimmed = raw.trim()
  if (!trimmed) throw new Error("Peer URL is required")
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
    trimmed = `http://${trimmed}`
  }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new Error(`Invalid Peer URL: ${raw}`)
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("Peer URL must use http:// or https://")
  }
  // Strip trailing slashes and path/query/hash to canonical origin
  return `${parsed.protocol}//${parsed.host}`
}

export function peerHttpToWsUrl(baseUrl: string, path: string): string {
  const normalized = normalizePeerUrl(baseUrl)
  const wsOrigin = normalized.replace(/^http:/i, "ws:").replace(/^https:/i, "wss:")
  return `${wsOrigin}${path.startsWith("/") ? path : `/${path}`}`
}
