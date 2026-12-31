import { logger } from "../middleware/logger"
import { getAccountProvider } from "./account-providers"
import type { RefreshStrategy, UsageResponse } from "./account-providers/types"
import {
  accountsOf,
  applyToken,
  loadAccounts,
  type ProviderId,
  providerOf,
  type StoredAccount,
  saveAccounts,
  withAuthLock,
} from "./auth-files"

export interface AccountUsage {
  id: string
  label: string
  active: boolean
  excluded: boolean
  usage?: UsageResponse
  error?: string
  needsReauth?: boolean
  holders?: string[]
}

export interface UsageResult {
  activeId?: string
  accounts: AccountUsage[]
}

async function refreshUsageAccess(
  provider: ProviderId,
  accountId: string,
  refresh: RefreshStrategy,
): Promise<{ access: string }> {
  return withAuthLock(async () => {
    const file = await loadAccounts()
    const account = file.accounts.find((candidate) => candidate.id === accountId && providerOf(candidate) === provider)
    if (!account) throw new Error("account not found")
    if (!refresh.isStale(account)) return { access: account.access ?? "" }
    const fresh = await refresh.refresh(account.refresh)
    applyToken(account, fresh)
    await saveAccounts(file)
    return { access: fresh.access }
  })
}

async function resolveAccess(
  provider: ProviderId,
  account: StoredAccount,
  isActive: boolean,
  liveAuth: { access?: string; refresh?: string; expires?: number } | undefined,
  refresh: RefreshStrategy,
  skipRefresh = false,
): Promise<{ access?: string; error?: string; needsReauth?: boolean }> {
  if (isActive && liveAuth?.access && liveAuth.expires && liveAuth.expires >= Date.now()) {
    return { access: liveAuth.access }
  }

  if (!refresh.isStale(account)) {
    return { access: account.access }
  }

  if (account.needsReauth) {
    if (account.access && account.expires && account.expires >= Date.now()) {
      return { access: account.access, needsReauth: true }
    }
    return { error: "需重新登录", needsReauth: true }
  }

  if (skipRefresh) {
    if (account.access && account.expires && account.expires > Date.now()) {
      return { access: account.access }
    }
    return { error: "credential expired" }
  }

  try {
    const fresh = await refreshUsageAccess(provider, account.id, refresh)
    return { access: fresh.access }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    logger.warn({ accountId: account.id, error: msg }, "account-usage: token refresh failed")
    return { error: msg }
  }
}

const USAGE_CACHE_TTL_MS = 30_000
const usageCaches = new Map<ProviderId, { result: UsageResult; fetchedAt: number }>()

export async function collectUsage(
  provider: ProviderId,
  options: { skipRefresh?: boolean } = {},
): Promise<UsageResult> {
  const skipRefresh = options.skipRefresh ?? false
  const cached = usageCaches.get(provider)
  if (cached && Date.now() - cached.fetchedAt < USAGE_CACHE_TTL_MS) {
    return cached.result
  }

  const descriptor = getAccountProvider(provider)
  const file = await loadAccounts()
  const pool = accountsOf(file, provider)

  if (!descriptor.usage) {
    const result: UsageResult = {
      activeId: file.activeIds[provider],
      accounts: pool.map((account) => ({
        id: account.id,
        label: account.label,
        active: account.id === file.activeIds[provider],
        excluded: account.excluded ?? false,
        needsReauth: account.needsReauth || undefined,
      })),
    }
    usageCaches.set(provider, { result, fetchedAt: Date.now() })
    return result
  }

  const auth = await descriptor.credentialAdapter.read()

  const results: AccountUsage[] = []

  for (const account of pool) {
    const isActive = account.id === file.activeIds[provider]
    const base: AccountUsage = {
      id: account.id,
      label: account.label,
      active: isActive,
      excluded: account.excluded ?? false,
    }

    const resolved = await resolveAccess(provider, account, isActive, auth, descriptor.refresh, skipRefresh)
    if (resolved.needsReauth) base.needsReauth = true

    if (!resolved.access) {
      results.push({ ...base, error: resolved.error ?? "no access token" })
      continue
    }

    try {
      const usage = await descriptor.usage.fetch(resolved.access)
      results.push({ ...base, usage })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      logger.warn({ accountId: account.id, error: msg }, "account-usage: fetch failed")
      results.push({ ...base, error: msg })
    }
  }

  const result: UsageResult = { activeId: file.activeIds[provider], accounts: results }
  usageCaches.set(provider, { result, fetchedAt: Date.now() })
  return result
}

export function invalidateUsageCache(provider: ProviderId): void {
  usageCaches.delete(provider)
}

export function retagActiveInCache(provider: ProviderId, newActiveId: string): UsageResult | null {
  const cached = usageCaches.get(provider)
  if (!cached) return null
  const updated: UsageResult = {
    activeId: newActiveId,
    accounts: cached.result.accounts.map((a) => ({
      ...a,
      active: a.id === newActiveId || newActiveId.startsWith(a.id),
    })),
  }
  usageCaches.set(provider, { result: updated, fetchedAt: cached.fetchedAt })
  return updated
}
