// ---------------------------------------------------------------------------
// RuntimeManager — top-level orchestrator that owns the set of registered
// RuntimeProviders and routes repo lifecycle calls to the right one. Routes
// consume this manager to obtain a RuntimeClient without caring about which
// runtime backs it.
// ---------------------------------------------------------------------------

import { eq } from "drizzle-orm"
import { db } from "../db/index"
import { repos, settings } from "../db/schema"
import { parseResetMsFromMessage } from "../lib/account-switcher"
import { getWorkerConfig, isWorkerMode, reloadWorkerConfig } from "../lib/config"
import { createLeaseClient, type LeaseClient, type LeaseFailure } from "../lib/lease-client"
import { createLeaseKeeper, type LeaseKeeper } from "../lib/lease-keeper"
import { writeLease } from "../lib/lease-writer"
import { localAccountPool } from "../lib/local-account-pool"
import { sessionMonitor } from "../lib/session-monitor"
import { logger } from "../middleware/logger"
import { getRegistry } from "./registry"
import type { RuntimeClient } from "./runtime-client"
import { needsCredentialPush, type RuntimeHealth, type RuntimeProvider } from "./runtime-provider"
import type { AccountPool, AcquireResult } from "./types"

export interface RuntimeManager {
  registerProvider(provider: RuntimeProvider): void
  listProviders(): RuntimeProvider[]

  start(repoId: string, localPath: string, runtimeId?: string): Promise<RuntimeClient>
  ensureRuntime(repoId: string, localPath: string, runtimeId?: string): Promise<RuntimeClient>
  /** Best-effort initialize companion runtimes (e.g. opencode + antigravity) for a started repo. */
  startCompanionRuntimes(repoId: string, localPath: string, primaryRuntimeId?: string): Promise<string[]>
  stop(repoId: string, runtimeId?: string): Promise<void>
  startAll(): Promise<void>
  stopAll(): Promise<void>
  killAllSync(): void

  getClient(repoId: string | undefined, runtimeId?: string): RuntimeClient | null
  requireClient(repoId: string | undefined, runtimeId?: string): RuntimeClient
  listClients(repoId: string): RuntimeClient[]
  listRunningRuntimes(repoId: string): string[]
  isRunning(repoId: string, runtimeId?: string): boolean
  healthCheck(repoId: string, runtimeId?: string): Promise<RuntimeHealth>
  onClientStarted?(listener: (repoId: string, providerId: string, client: RuntimeClient) => void): () => void

  getHeldAccountId(): string | undefined
  adoptHeldAccount(accountId: string): void
  reloadCloudPool(): Promise<void>
}

// ---------------------------------------------------------------------------
// Cloud lease pool — mirror of the previous process-manager implementation.
// Lives here because the RuntimeManager owns the pool switch during
// startAll/reloadCloudPool. The OpenCodeProvider only cares about spawning
// the runtime process.
// ---------------------------------------------------------------------------

const LEASE_FAILURE_MESSAGES: Record<LeaseFailure["kind"], string> = {
  "no-account": "云端账号池暂无可用账号",
  unreachable: "连不上云端账号池，无法切号",
  "bad-response": "云端账号池返回了无法识别的响应",
  refused: "云端账号池拒绝了本次租借请求",
}

function createLeaseAccountPool(leaseClient: LeaseClient, keeper: LeaseKeeper): AccountPool {
  return {
    async acquire(ctx): Promise<AcquireResult> {
      const outcome = await leaseClient.lease({
        reason: "ratelimit",
        ...(ctx.currentAccountId ? { currentAccountId: ctx.currentAccountId } : {}),
      })
      if (!outcome.ok) {
        return { ok: false, reason: LEASE_FAILURE_MESSAGES[outcome.failure.kind] }
      }
      const { lease } = outcome
      if (lease.expiresAt <= Date.now()) {
        return { ok: false, reason: "stale lease" }
      }
      await writeLease({ access: lease.access, expires: lease.expiresAt, accountId: lease.accountId })
      keeper.adoptAccount(lease.accountId)
      return {
        ok: true,
        accountId: lease.accountId,
        credential: { access: lease.access },
        expiresAt: lease.expiresAt,
      }
    },
    async reportLimit(ctx): Promise<void> {
      const resetsAt = parseResetMsFromMessage(ctx.message)
      await leaseClient.reportRateLimit({
        accountId: ctx.accountId,
        headers: {},
        ...(resetsAt !== undefined ? { resetsAt } : {}),
      })
    },
    async getActiveId(): Promise<string | undefined> {
      return keeper.heldAccountId()
    },
  }
}

// ---------------------------------------------------------------------------
// Default implementation
// ---------------------------------------------------------------------------

const DEFAULT_RUNTIME_ID = "opencode"
const COMPANION_RUNTIMES = ["opencode", "claude-code", "antigravity", "codex"] as const

export type RuntimeManagerOptions = {
  /** Optional predicate checking whether a runtime is installed and enabled by the user. */
  isRuntimeAvailable?: (runtimeId: string) => Promise<boolean> | boolean
  /** Optional startup hook (e.g. warming runtime CLI discovery cache). */
  onStartup?: () => Promise<void> | void
}

export function createDefaultRuntimeManager(options: RuntimeManagerOptions = {}): RuntimeManager {
  const providers = new Map<string, RuntimeProvider>()
  const runtimeClients = new Map<string, { providerId: string; client: RuntimeClient }>()
  const repoDefaultRuntime = new Map<string, string>()
  const clientStartedListeners = new Set<(repoId: string, providerId: string, client: RuntimeClient) => void>()
  let defaultProviderId: string | undefined
  let activeLeaseKeeper: LeaseKeeper | undefined

  function resolveProviderId(runtimeId?: string): string {
    if (runtimeId) return runtimeId
    return defaultProviderId ?? DEFAULT_RUNTIME_ID
  }

  function clientKey(repoId: string, providerId: string): string {
    return `${repoId}:${providerId}`
  }

  function providerFor(repoId: string | undefined, runtimeId?: string): RuntimeProvider | undefined {
    if (!repoId) return undefined
    const providerId = runtimeId ?? repoDefaultRuntime.get(repoId)
    if (!providerId) return undefined
    return providers.get(providerId)
  }

  function registerWithMonitor(
    repoId: string,
    providerId: string,
    provider: RuntimeProvider,
    client: RuntimeClient,
  ): void {
    if (provider.automationAllowed === false) return
    sessionMonitor.register(repoId, providerId, client)
  }

  function registerClient(
    repoId: string,
    providerId: string,
    provider: RuntimeProvider,
    client: RuntimeClient,
    setDefault: boolean,
  ): RuntimeClient {
    runtimeClients.set(clientKey(repoId, providerId), { providerId, client })
    if (setDefault) repoDefaultRuntime.set(repoId, providerId)
    registerWithMonitor(repoId, providerId, provider, client)
    for (const listener of clientStartedListeners) {
      try {
        listener(repoId, providerId, client)
      } catch (err) {
        logger.warn({ err, repoId, providerId }, "runtime clientStarted listener failed")
      }
    }
    return client
  }

  async function startRuntime(
    repoId: string,
    localPath: string,
    runtimeId: string | undefined,
    setDefault: boolean,
  ): Promise<RuntimeClient> {
    const providerId = resolveProviderId(runtimeId)
    const provider = providers.get(providerId)
    if (!provider) throw new Error(`Runtime provider "${providerId}" not registered`)

    const existing = runtimeClients.get(clientKey(repoId, providerId))
    if (existing && provider.isReady(repoId)) {
      if (setDefault) repoDefaultRuntime.set(repoId, providerId)
      return existing.client
    }
    runtimeClients.delete(clientKey(repoId, providerId))

    await provider.initialize(repoId, localPath)

    if (needsCredentialPush(provider)) {
      const accountProvider = provider.accountProvider
      if (!accountProvider) {
        throw new Error(`runtime provider "${provider.id}" requires accountProvider for its runtime-push channel`)
      }
      const { getAccountProvider } = await import("../lib/account-providers")
      const adapter = getAccountProvider(accountProvider).credentialAdapter
      try {
        const auth = await adapter.read()
        if (auth?.access) {
          if (auth.refresh) {
            await provider.credentialWriter.write({
              kind: "full",
              refresh: auth.refresh,
              access: auth.access,
              expires: auth.expires,
            })
          } else if (auth.expires !== undefined) {
            await provider.credentialWriter.write({
              kind: "lease",
              access: auth.access,
              expires: auth.expires,
            })
          }
          logger.info({ repoId, providerId }, "synced active credential to runtime")
        }
      } catch {}
    }

    const client = provider.getClient(repoId)
    if (!client) {
      throw new Error(`Runtime provider "${providerId}" did not produce a client for repo ${repoId}`)
    }

    return registerClient(repoId, providerId, provider, client, setDefault)
  }

  async function attachExistingRuntime(
    repoId: string,
    localPath: string,
    providerId: string,
    setDefault: boolean,
  ): Promise<boolean> {
    const provider = providers.get(providerId)
    if (!provider?.attachExisting) return false
    const existing = runtimeClients.get(clientKey(repoId, providerId))
    if (existing && provider.isReady(repoId)) {
      if (setDefault) repoDefaultRuntime.set(repoId, providerId)
      return true
    }
    const attached = await provider.attachExisting(repoId, localPath)
    if (!attached) return false
    const client = provider.getClient(repoId)
    if (!client) return false
    registerClient(repoId, providerId, provider, client, setDefault)
    return true
  }

  async function stopRuntime(repoId: string, providerId: string): Promise<void> {
    const provider = providers.get(providerId)
    runtimeClients.delete(clientKey(repoId, providerId))
    sessionMonitor.unregister(repoId, providerId)
    if (provider) await provider.teardown(repoId)
    if (repoDefaultRuntime.get(repoId) === providerId) repoDefaultRuntime.delete(repoId)
  }

  const manager: RuntimeManager = {
    registerProvider(provider: RuntimeProvider): void {
      providers.set(provider.id, provider)
      if (!defaultProviderId) defaultProviderId = provider.id
    },

    listProviders(): RuntimeProvider[] {
      return Array.from(providers.values())
    },

    async start(repoId: string, localPath: string, runtimeId?: string): Promise<RuntimeClient> {
      return startRuntime(repoId, localPath, runtimeId, true)
    },

    async ensureRuntime(repoId: string, localPath: string, runtimeId?: string): Promise<RuntimeClient> {
      const existing = manager.getClient(repoId, runtimeId)
      if (existing) return existing
      return startRuntime(repoId, localPath, runtimeId, false)
    },

    async startCompanionRuntimes(repoId: string, localPath: string, primaryRuntimeId?: string): Promise<string[]> {
      const primary = resolveProviderId(primaryRuntimeId)
      const started: string[] = []
      for (const candidate of COMPANION_RUNTIMES) {
        if (candidate === primary) continue
        if (!providers.has(candidate)) continue
        if (options.isRuntimeAvailable) {
          const available = await Promise.resolve(options.isRuntimeAvailable(candidate)).catch(() => false)
          if (!available) continue
        }
        try {
          await manager.ensureRuntime(repoId, localPath, candidate)
          started.push(candidate)
        } catch (err) {
          logger.warn({ err, repoId, runtimeId: candidate }, "companion runtime failed to start (continuing)")
        }
      }
      return started
    },

    async stop(repoId: string, runtimeId?: string): Promise<void> {
      if (runtimeId) {
        await stopRuntime(repoId, runtimeId)
        return
      }
      const providerIds = new Set<string>()
      const prefix = `${repoId}:`
      for (const key of runtimeClients.keys()) {
        if (key.startsWith(prefix)) providerIds.add(key.slice(prefix.length))
      }
      const defaultRuntime = repoDefaultRuntime.get(repoId)
      if (defaultRuntime) providerIds.add(defaultRuntime)
      for (const providerId of providerIds) {
        await stopRuntime(repoId, providerId)
      }
    },

    getClient(repoId: string | undefined, runtimeId?: string): RuntimeClient | null {
      if (!repoId) return null
      const providerId = runtimeId ?? repoDefaultRuntime.get(repoId)
      if (!providerId) return null
      const entry = runtimeClients.get(clientKey(repoId, providerId))
      if (entry) return entry.client
      return providers.get(providerId)?.getClient(repoId) ?? null
    },

    requireClient(repoId: string | undefined, runtimeId?: string): RuntimeClient {
      if (!repoId) throw new Error("Missing repoId")
      const client = manager.getClient(repoId, runtimeId)
      if (!client) throw new Error(`Repo ${repoId} is not running`)
      return client
    },

    listClients(repoId: string): RuntimeClient[] {
      const prefix = `${repoId}:`
      const clients: RuntimeClient[] = []
      for (const [key, entry] of runtimeClients) {
        if (key.startsWith(prefix)) clients.push(entry.client)
      }
      return clients
    },

    listRunningRuntimes(repoId: string): string[] {
      const running: string[] = []
      for (const provider of providers.values()) {
        if (provider.isReady(repoId)) running.push(provider.id)
      }
      return running
    },

    isRunning(repoId: string, runtimeId?: string): boolean {
      if (runtimeId) {
        return providers.get(runtimeId)?.isReady(repoId) ?? false
      }
      for (const provider of providers.values()) {
        if (provider.isReady(repoId)) return true
      }
      return false
    },

    async healthCheck(repoId: string, runtimeId?: string): Promise<RuntimeHealth> {
      const provider = providerFor(repoId, runtimeId)
      if (!provider) return { reachable: false }
      return provider.healthCheck(repoId)
    },

    onClientStarted(listener: (repoId: string, providerId: string, client: RuntimeClient) => void): () => void {
      clientStartedListeners.add(listener)
      return () => {
        clientStartedListeners.delete(listener)
      }
    },

    async startAll(): Promise<void> {
      if (options.onStartup) {
        await Promise.resolve(options.onStartup()).catch((err) =>
          logger.warn({ err }, "runtime manager startup hook failed"),
        )
      }
      if (isWorkerMode()) {
        const cfg = getWorkerConfig()
        if (!cfg) throw new Error("Worker config unavailable despite worker mode being active")
        logger.info({ masterUrl: cfg.masterUrl, workerId: cfg.workerId }, "cloud worker mode: initializing")
        const client = createLeaseClient(cfg.masterUrl, cfg.workerId)
        const healthy = await client.healthCheck()
        if (healthy) logger.info("cloud worker: master health check passed")
        else logger.warn("cloud worker: master health check failed, lease-keeper will retry")

        const keeper = createLeaseKeeper(client)
        activeLeaseKeeper = keeper
        await keeper.startup().catch((err) => logger.warn({ err }, "cloud worker: startup lease failed"))

        getRegistry().accountPool = createLeaseAccountPool(client, keeper)
      }

      const allRepos = await db.select().from(repos)
      logger.info({ count: allRepos.length }, "checking already-running runtimes for repos (on-demand mode)")
      let attachedCount = 0
      for (const repo of allRepos) {
        const defaultId = repo.runtimeType ?? DEFAULT_RUNTIME_ID
        let repoAttached = false
        for (const provider of providers.values()) {
          if (!provider.attachExisting) continue
          try {
            const attached = await attachExistingRuntime(
              repo.id,
              repo.localPath,
              provider.id,
              provider.id === defaultId,
            )
            if (attached) repoAttached = true
          } catch (err) {
            logger.warn({ err, repoId: repo.id, providerId: provider.id }, "failed to attach existing runtime for repo")
          }
        }
        if (repoAttached) {
          attachedCount += 1
          // When an already-running OpenCode process is attached, also prepare
          // available zero-process companion clients (Claude Code, Antigravity, Codex) if enabled.
          for (const companion of ["claude-code", "antigravity", "codex"] as const) {
            if (!providers.has(companion)) continue
            if (options.isRuntimeAvailable) {
              const available = await Promise.resolve(options.isRuntimeAvailable(companion)).catch(() => false)
              if (!available) continue
            }
            await manager.ensureRuntime(repo.id, repo.localPath, companion).catch((err) => {
              logger.warn({ err, repoId: repo.id, runtimeId: companion }, "companion runtime init failed on attach")
            })
          }
          if (repo.status !== "active") {
            await db.update(repos).set({ status: "active", updatedAt: Date.now() }).where(eq(repos.id, repo.id))
          }
        } else if (repo.status === "active") {
          await db.update(repos).set({ status: "inactive", updatedAt: Date.now() }).where(eq(repos.id, repo.id))
        }
      }
      logger.info({ totalRepos: allRepos.length, attachedCount }, "startup runtime reconciliation complete")
      sessionMonitor.start()
    },

    async stopAll(): Promise<void> {
      sessionMonitor.stop()
      if (activeLeaseKeeper) {
        activeLeaseKeeper.dispose()
        activeLeaseKeeper = undefined
      }
      const repoIds = new Set<string>()
      for (const key of runtimeClients.keys()) {
        repoIds.add(key.slice(0, key.lastIndexOf(":")))
      }
      for (const repoId of repoDefaultRuntime.keys()) repoIds.add(repoId)
      for (const repoId of repoIds) {
        const providerIds = new Set<string>()
        const prefix = `${repoId}:`
        for (const key of runtimeClients.keys()) {
          if (key.startsWith(prefix)) providerIds.add(key.slice(prefix.length))
        }
        const defaultRuntime = repoDefaultRuntime.get(repoId)
        if (defaultRuntime) providerIds.add(defaultRuntime)
        for (const providerId of providerIds) {
          await manager.stop(repoId, providerId)
        }
      }
    },

    killAllSync(): void {
      if (activeLeaseKeeper) {
        activeLeaseKeeper.dispose()
        activeLeaseKeeper = undefined
      }
      for (const provider of providers.values()) {
        provider.killAllSync()
      }
      runtimeClients.clear()
      repoDefaultRuntime.clear()
    },

    getHeldAccountId(): string | undefined {
      return activeLeaseKeeper?.heldAccountId()
    },

    adoptHeldAccount(accountId: string): void {
      activeLeaseKeeper?.adoptAccount(accountId)
    },

    async reloadCloudPool(): Promise<void> {
      if (activeLeaseKeeper) {
        activeLeaseKeeper.dispose()
        activeLeaseKeeper = undefined
        logger.info("cloud pool: disposed previous lease-keeper")
      }
      getRegistry().accountPool = localAccountPool

      const getSetting = async (key: string) => {
        const rows = await db.select().from(settings).where(eq(settings.key, key))
        return rows[0]?.value
      }
      await reloadWorkerConfig(getSetting)

      if (!isWorkerMode()) {
        logger.info("cloud pool: switched to local mode")
        return
      }

      const cfg = getWorkerConfig()
      if (!cfg) throw new Error("Worker config unavailable despite worker mode being active")
      logger.info({ masterUrl: cfg.masterUrl, workerId: cfg.workerId }, "cloud pool: reconnecting")
      const client = createLeaseClient(cfg.masterUrl, cfg.workerId)
      const healthy = await client.healthCheck()
      if (healthy) logger.info("cloud pool: master health check passed")
      else logger.warn("cloud pool: master health check failed, lease-keeper will retry")

      const keeper = createLeaseKeeper(client)
      activeLeaseKeeper = keeper
      await keeper.startup().catch((err) => logger.warn({ err }, "cloud pool: startup lease failed"))

      getRegistry().accountPool = createLeaseAccountPool(client, keeper)
      logger.info("cloud pool: reload complete")
    },
  }

  return manager
}
