// ---------------------------------------------------------------------------
// Local account store — upsert and remove accounts persisted in
// ~/.config/opencode/claude-accounts.json alongside the shared auth.json.
// Used by local API-key providers such as OpenCode Go.
// ---------------------------------------------------------------------------

import { logger } from "../middleware/logger"
import type { AccountProviderDescriptor, CredentialAdapter } from "./account-providers/types"
import {
  type AccountsFile,
  applyToken,
  loadAccounts,
  type ProviderId,
  providerOf,
  type StoredAccount,
  saveAccounts,
  withAuthLock,
} from "./auth-files"
import { refreshAccountStoreRuntimes } from "./credential-refresh"

export type TokenSet = { refresh: string; access?: string; expires?: number; accountId?: string }

function applyAccountUpsert(
  file: AccountsFile,
  provider: ProviderId,
  id: string,
  label: string,
  token: TokenSet,
  subscription: Record<string, unknown> | undefined,
): boolean {
  const index = file.accounts.findIndex((a) => a.id === id)
  const existing = index >= 0

  let record: StoredAccount
  if (existing) {
    record = file.accounts[index]
    applyToken(record, token)
    if (subscription) record.subscription = subscription
  } else {
    record = {
      id,
      label,
      provider,
      refresh: token.refresh,
      access: token.access,
      expires: token.expires,
      subscription,
    }
    if (token.accountId !== undefined) record.accountId = token.accountId
    file.accounts.push(record)
  }

  file.activeIds[providerOf(record)] = id
  return existing
}

export async function upsertAccountWithCredential(
  provider: ProviderId,
  id: string,
  label: string,
  token: TokenSet,
  subscription?: Record<string, unknown>,
): Promise<boolean> {
  return withAuthLock(async () => {
    const { getAccountProvider } = await import("./account-providers")
    const descriptor = getAccountProvider(provider)
    const adapter = descriptor.credentialAdapter
    const file = await loadAccounts()

    const activeId = file.activeIds[provider]
    if (adapter.kind === "oauth" && activeId && activeId !== id) {
      const liveAuth = await adapter.read()
      if (liveAuth?.refresh) {
        const outIdx = file.accounts.findIndex((a) => a.id === activeId)
        if (outIdx >= 0) {
          applyToken(file.accounts[outIdx], {
            refresh: liveAuth.refresh,
            access: liveAuth.access,
            expires: liveAuth.expires,
            accountId: liveAuth.accountId,
          })
        }
      }
    }

    const existing = applyAccountUpsert(file, provider, id, label, token, subscription)
    await saveAccounts(file)
    await adapter.write({
      kind: "full",
      refresh: token.refresh,
      access: token.access,
      expires: token.expires,
      accountId: token.accountId,
    })
    logger.info({ provider, id, label, existing }, "account-store: account upserted")
    return existing
  })
}

export async function removeAccount(id: string): Promise<{ ok: true; label: string } | { ok: false; reason: string }> {
  const outcome = await withAuthLock(async () => {
    const file = await loadAccounts()
    const index = file.accounts.findIndex((a) => a.id === id)
    const notOk = (reason: string) => ({ result: { ok: false as const, reason }, refreshRuntime: false })
    if (index < 0) return notOk("account not found")
    const provider = providerOf(file.accounts[index])
    const { getAccountProvider } = await import("./account-providers")
    let adapter: CredentialAdapter | undefined
    let descriptor: AccountProviderDescriptor | undefined
    try {
      descriptor = getAccountProvider(provider)
      adapter = descriptor.credentialAdapter
    } catch {
      // Unregistered provider (legacy record): nothing to clear or refresh.
    }
    let removedActiveCredential = false
    if (file.activeIds[provider] === id) {
      if (adapter?.kind !== "api-key" && descriptor?.removableWhenActive !== true) {
        return notOk("cannot remove active account")
      }
      if (adapter) await adapter.clear()
      file.activeIds[provider] = undefined
      removedActiveCredential = true
    }

    const [removed] = file.accounts.splice(index, 1)
    await saveAccounts(file)

    const { invalidateUsageCache } = await import("./claude-usage")
    invalidateUsageCache(provider)

    logger.info({ id, label: removed.label }, "account-store: account removed")
    return {
      result: { ok: true as const, label: removed.label },
      refreshRuntime:
        removedActiveCredential && (adapter?.kind === "api-key" || descriptor?.refreshRuntimesOnSwitch === true),
    }
  })
  if (outcome.refreshRuntime) {
    const { runtimeManager } = await import("./process-manager")
    await refreshAccountStoreRuntimes(runtimeManager.listProviders())
  }
  return outcome.result
}
