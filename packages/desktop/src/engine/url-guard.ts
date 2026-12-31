const ALLOWED_EXTERNAL_PROTOCOLS = new Set(["http:", "https:"])

/**
 * Strict protocol allowlist for opening external links in the OS browser.
 * Only `http:` and `https:` are permitted; all other schemes (`file:`,
 * `javascript:`, `smb:`, `ssh:`, `data:`, `ms-msdt:`, etc.) are blocked.
 */
export function isSafeExternalUrl(rawUrl: string): boolean {
  if (typeof rawUrl !== "string") return false
  const trimmed = rawUrl.trim()
  if (!trimmed) return false
  try {
    const parsed = new URL(trimmed)
    return ALLOWED_EXTERNAL_PROTOCOLS.has(parsed.protocol) && parsed.hostname.length > 0
  } catch {
    return false
  }
}

/**
 * Validate and normalize a user-supplied remote Fourth Spark server URL.
 * Rejects non-HTTP(S) schemes and strips trailing slashes.
 */
export function normalizeRemoteServerUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim()
  if (!trimmed) {
    throw new Error("Remote server URL cannot be empty")
  }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new Error(`Invalid remote server URL: ${rawUrl}`)
  }
  if (!ALLOWED_EXTERNAL_PROTOCOLS.has(parsed.protocol)) {
    throw new Error(`Unsupported remote server protocol: ${parsed.protocol}`)
  }
  if (!parsed.hostname) {
    throw new Error(`Remote server URL must include a hostname: ${rawUrl}`)
  }
  // Remove trailing slash(es) from pathname while keeping non-root paths intact
  const cleanPath = parsed.pathname.replace(/\/+$/, "")
  return `${parsed.origin}${cleanPath}`
}

/**
 * Safely check whether two URLs share the same HTTP(S) origin.
 */
export function isSameOrigin(urlA: string, urlB: string): boolean {
  try {
    const a = new URL(urlA)
    const b = new URL(urlB)
    if (!ALLOWED_EXTERNAL_PROTOCOLS.has(a.protocol) || !ALLOWED_EXTERNAL_PROTOCOLS.has(b.protocol)) {
      return false
    }
    return a.origin === b.origin && a.origin !== "null"
  } catch {
    return false
  }
}

function stripUrlQueryAndHash(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl)
    parsed.search = ""
    parsed.hash = ""
    return parsed.href
  } catch {
    return null
  }
}

/**
 * Check whether an IPC `senderFrame.url` originates from our built-in local
 * `boot.html` (file:// URL). Prevents remote web pages loaded in Remote mode
 * from invoking privileged desktop IPC handlers.
 */
export function isTrustedBootOrigin(senderUrl: string | null | undefined, trustedBootFileUrl: string): boolean {
  if (!senderUrl || !trustedBootFileUrl) return false
  const normalizedSender = stripUrlQueryAndHash(senderUrl)
  const normalizedTrusted = stripUrlQueryAndHash(trustedBootFileUrl)
  if (!normalizedSender || !normalizedTrusted) return false
  try {
    const parsedSender = new URL(normalizedSender)
    const parsedTrusted = new URL(normalizedTrusted)
    if (parsedSender.protocol !== "file:" || parsedTrusted.protocol !== "file:") {
      return false
    }
    return parsedSender.href === parsedTrusted.href
  } catch {
    return false
  }
}

/**
 * Assert that an IPC request came from the trusted local `boot.html`.
 */
export function assertTrustedBootOrigin(senderUrl: string | null | undefined, trustedBootFileUrl: string): void {
  if (!isTrustedBootOrigin(senderUrl, trustedBootFileUrl)) {
    const err = new Error(`Untrusted IPC origin: ${senderUrl ?? "<unknown>"}`)
    ;(err as Error & { code?: string }).code = "UNTRUSTED_IPC_ORIGIN"
    throw err
  }
}

export interface NavigationGuardContext {
  activeEngineUrl?: string | null
  trustedBootFileUrl: string
}

/**
 * Decide whether a top-level BrowserWindow navigation should be allowed inside
 * Electron (`true`) or intercepted (`false`).
 */
export function isAllowedNavigationTarget(targetUrl: string, context: NavigationGuardContext): boolean {
  if (isTrustedBootOrigin(targetUrl, context.trustedBootFileUrl)) {
    return true
  }
  if (context.activeEngineUrl && isSameOrigin(targetUrl, context.activeEngineUrl)) {
    return true
  }
  return false
}
