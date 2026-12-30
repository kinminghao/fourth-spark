import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { eq, inArray } from "drizzle-orm"
import { db } from "../db/index"
import { settings } from "../db/schema"
import { childEnv } from "../lib/child-env"
import { logger } from "../middleware/logger"
import { getRuntimeInfo, RUNTIME_INFO, type RuntimeInfo } from "./runtime-capabilities"

const execFileAsync = promisify(execFile)

export const SETTING_RUNTIME_ENABLED_OVERRIDES = "runtime_enabled_overrides"
export const SETTING_DEFAULT_RUNTIME = "default_runtime"

const PROBE_CACHE_TTL_MS = 30_000
const PROBE_TIMEOUT_MS = 3_000

const RUNTIME_BINARIES: Record<string, { defaultBin: string; envVar?: string }> = {
  opencode: { defaultBin: "opencode", envVar: "FOURTH_SPARK_OPENCODE_BIN" },
  "claude-code": { defaultBin: "claude", envVar: "FOURTH_SPARK_CLAUDE_BIN" },
  antigravity: { defaultBin: "agy", envVar: "FOURTH_SPARK_AGY_BIN" },
  codex: { defaultBin: "codex", envVar: "FOURTH_SPARK_CODEX_BIN" },
}

export type RuntimeProbeResult = {
  installed: boolean
  version?: string
  versionSupported: boolean
  versionWarning?: string
}

export type RuntimeStatusInfo = RuntimeInfo &
  RuntimeProbeResult & {
    enabled: boolean
    userDisabled: boolean
    available: boolean
  }

export type RuntimeCatalogResponse = {
  runtimes: RuntimeStatusInfo[]
  defaultRuntime: string | null
  preferredDefaultRuntime: string | null
}

export type RuntimeSettingsSnapshot = {
  enabledOverrides: Record<string, boolean>
  preferredDefaultRuntime: string | null
}

export type RuntimeProbeFn = (runtime: RuntimeInfo) => Promise<RuntimeProbeResult>

export type RuntimeDiscoveryDeps = {
  probe?: RuntimeProbeFn
  readSettings?: () => Promise<RuntimeSettingsSnapshot>
  writeEnabledOverrides?: (overrides: Record<string, boolean>) => Promise<void>
  writePreferredDefault?: (runtimeId: string | null) => Promise<void>
  now?: () => number
  cacheTtlMs?: number
}

// ---------------------------------------------------------------------------
// Semver comparison helpers
// ---------------------------------------------------------------------------

const SEMVER_RE = /(\d+)\.(\d+)(?:\.(\d+))?/

export function parseSemver(raw: string): [number, number, number] | null {
  const match = SEMVER_RE.exec(raw)
  if (!match) return null
  return [Number(match[1]), Number(match[2]), Number(match[3] ?? 0)]
}

export function isVersionLessThan(raw: string, minimum: string): boolean {
  const current = parseSemver(raw)
  const min = parseSemver(minimum)
  if (!current || !min) return false
  if (current[0] !== min[0]) return current[0] < min[0]
  if (current[1] !== min[1]) return current[1] < min[1]
  return current[2] < min[2]
}

// ---------------------------------------------------------------------------
// Default binary probing & DB settings I/O
// ---------------------------------------------------------------------------

export function resolveRuntimeBinary(runtimeId: string): string {
  const spec = RUNTIME_BINARIES[runtimeId]
  if (!spec) return runtimeId
  if (spec.envVar) {
    const override = process.env[spec.envVar]?.trim()
    if (override) return override
  }
  return spec.defaultBin
}

export async function defaultProbeRuntime(runtime: RuntimeInfo): Promise<RuntimeProbeResult> {
  const binary = resolveRuntimeBinary(runtime.id)
  try {
    const { stdout, stderr } = await execFileAsync(binary, ["--version"], {
      timeout: PROBE_TIMEOUT_MS,
      env: childEnv(),
    })
    const combined = `${stdout ?? ""}\n${stderr ?? ""}`.trim()
    const firstLine = combined.split(/\r?\n/)[0]?.trim() || undefined
    if (runtime.minVersion && firstLine && isVersionLessThan(firstLine, runtime.minVersion)) {
      return {
        installed: true,
        version: firstLine,
        versionSupported: false,
        versionWarning: `${runtime.name} 版本过低（当前 ${firstLine}，需要 >= ${runtime.minVersion}）`,
      }
    }
    return {
      installed: true,
      ...(firstLine ? { version: firstLine } : {}),
      versionSupported: true,
    }
  } catch {
    return {
      installed: false,
      versionSupported: false,
    }
  }
}

export function parseEnabledOverrides(raw: string | undefined): Record<string, boolean> {
  if (!raw?.trim()) return {}
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {}
    const out: Record<string, boolean> = {}
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === "boolean") out[k] = v
    }
    return out
  } catch {
    return {}
  }
}

async function readSettingsFromDb(): Promise<RuntimeSettingsSnapshot> {
  try {
    const rows = await db
      .select({ key: settings.key, value: settings.value })
      .from(settings)
      .where(inArray(settings.key, [SETTING_RUNTIME_ENABLED_OVERRIDES, SETTING_DEFAULT_RUNTIME]))
    const map = new Map(rows.map((r) => [r.key, r.value]))
    const preferredRaw = map.get(SETTING_DEFAULT_RUNTIME)?.trim()
    return {
      enabledOverrides: parseEnabledOverrides(map.get(SETTING_RUNTIME_ENABLED_OVERRIDES)),
      preferredDefaultRuntime: preferredRaw && getRuntimeInfo(preferredRaw) ? preferredRaw : null,
    }
  } catch (err) {
    logger.debug({ err }, "failed to read runtime settings from DB; falling back to defaults")
    return { enabledOverrides: {}, preferredDefaultRuntime: null }
  }
}

async function writeEnabledOverridesToDb(overrides: Record<string, boolean>): Promise<void> {
  const now = Date.now()
  const value = JSON.stringify(overrides)
  await db
    .insert(settings)
    .values({ key: SETTING_RUNTIME_ENABLED_OVERRIDES, value, updatedAt: now })
    .onConflictDoUpdate({ target: settings.key, set: { value, updatedAt: now } })
}

async function writePreferredDefaultToDb(runtimeId: string | null): Promise<void> {
  if (!runtimeId) {
    await db.delete(settings).where(eq(settings.key, SETTING_DEFAULT_RUNTIME))
    return
  }
  const now = Date.now()
  await db
    .insert(settings)
    .values({ key: SETTING_DEFAULT_RUNTIME, value: runtimeId, updatedAt: now })
    .onConflictDoUpdate({ target: settings.key, set: { value: runtimeId, updatedAt: now } })
}

// ---------------------------------------------------------------------------
// Pure resolution helpers
// ---------------------------------------------------------------------------

export function combineRuntimeStatus(
  info: RuntimeInfo,
  probe: RuntimeProbeResult,
  enabledOverrides: Record<string, boolean>,
): RuntimeStatusInfo {
  const userDisabled = enabledOverrides[info.id] === false
  const usable = probe.installed && probe.versionSupported
  const enabled = usable && !userDisabled
  return {
    ...info,
    installed: probe.installed,
    ...(probe.version ? { version: probe.version } : {}),
    versionSupported: probe.versionSupported,
    ...(probe.versionWarning ? { versionWarning: probe.versionWarning } : {}),
    enabled,
    userDisabled,
    available: enabled,
  }
}

export function resolveDefaultRuntime(
  runtimes: readonly RuntimeStatusInfo[],
  preferredDefaultRuntime: string | null,
): string | null {
  if (preferredDefaultRuntime) {
    const preferred = runtimes.find((r) => r.id === preferredDefaultRuntime)
    if (preferred?.available) return preferred.id
  }
  const firstAvailable = runtimes.find((r) => r.available)
  return firstAvailable?.id ?? null
}

// ---------------------------------------------------------------------------
// Service factory (injectable for unit testing) + default singleton
// ---------------------------------------------------------------------------

export interface RuntimeDiscoveryService {
  getCatalog(options?: { refresh?: boolean }): Promise<RuntimeCatalogResponse>
  setRuntimeEnabled(runtimeId: string, enabled: boolean): Promise<RuntimeCatalogResponse>
  setPreferredDefault(runtimeId: string | null): Promise<RuntimeCatalogResponse>
  getAvailableRuntimeIds(options?: { refresh?: boolean }): Promise<string[]>
  getCachedAvailableRuntimeIds(): string[] | null
  getCachedCatalog(): RuntimeCatalogResponse | null
  invalidateProbeCache(): void
}

export class RuntimeDiscoveryError extends Error {
  readonly status: number

  constructor(message: string, status = 400) {
    super(message)
    this.name = "RuntimeDiscoveryError"
    this.status = status
  }
}

export function createRuntimeDiscoveryService(deps: RuntimeDiscoveryDeps = {}): RuntimeDiscoveryService {
  const probeFn = deps.probe ?? defaultProbeRuntime
  const readSettings = deps.readSettings ?? readSettingsFromDb
  const writeEnabledOverrides = deps.writeEnabledOverrides ?? writeEnabledOverridesToDb
  const writePreferredDefault = deps.writePreferredDefault ?? writePreferredDefaultToDb
  const nowFn = deps.now ?? (() => Date.now())
  const cacheTtlMs = deps.cacheTtlMs ?? PROBE_CACHE_TTL_MS

  let cachedProbes: Map<string, RuntimeProbeResult> | null = null
  let cachedProbesAt = 0
  let inflightProbe: Promise<Map<string, RuntimeProbeResult>> | null = null
  let cachedAvailableIds: string[] | null = null
  let cachedCatalog: RuntimeCatalogResponse | null = null

  async function ensureProbes(refresh = false): Promise<Map<string, RuntimeProbeResult>> {
    const now = nowFn()
    if (!refresh && cachedProbes && now - cachedProbesAt < cacheTtlMs) {
      return cachedProbes
    }
    if (!refresh && inflightProbe) return inflightProbe

    const promise = (async () => {
      const entries = await Promise.all(RUNTIME_INFO.map(async (rt) => [rt.id, await probeFn(rt)] as const))
      const map = new Map<string, RuntimeProbeResult>(entries)
      cachedProbes = map
      cachedProbesAt = nowFn()
      return map
    })()

    inflightProbe = promise
    try {
      return await promise
    } finally {
      if (inflightProbe === promise) inflightProbe = null
    }
  }

  function buildCatalog(
    probes: Map<string, RuntimeProbeResult>,
    snapshot: RuntimeSettingsSnapshot,
  ): RuntimeCatalogResponse {
    const runtimes = RUNTIME_INFO.map((info) => {
      const probe = probes.get(info.id) ?? { installed: false, versionSupported: false }
      return combineRuntimeStatus(info, probe, snapshot.enabledOverrides)
    })
    cachedAvailableIds = runtimes.filter((r) => r.available).map((r) => r.id)
    const defaultRuntime = resolveDefaultRuntime(runtimes, snapshot.preferredDefaultRuntime)
    const catalog: RuntimeCatalogResponse = {
      runtimes,
      defaultRuntime,
      preferredDefaultRuntime: snapshot.preferredDefaultRuntime,
    }
    cachedCatalog = catalog
    return catalog
  }

  return {
    async getCatalog(options?: { refresh?: boolean }): Promise<RuntimeCatalogResponse> {
      const [probes, snapshot] = await Promise.all([ensureProbes(options?.refresh === true), readSettings()])
      return buildCatalog(probes, snapshot)
    },

    async setRuntimeEnabled(runtimeId: string, enabled: boolean): Promise<RuntimeCatalogResponse> {
      const info = getRuntimeInfo(runtimeId)
      if (!info) {
        throw new RuntimeDiscoveryError(`未知的执行引擎: ${runtimeId}`, 404)
      }
      const [probes, snapshot] = await Promise.all([ensureProbes(enabled), readSettings()])
      const probe = probes.get(runtimeId) ?? { installed: false, versionSupported: false }
      if (enabled) {
        if (!probe.installed) {
          throw new RuntimeDiscoveryError(`${info.name} 尚未安装，请先按照官方文档完成安装后重新检测`, 400)
        }
        if (!probe.versionSupported) {
          throw new RuntimeDiscoveryError(probe.versionWarning ?? `${info.name} 版本不满足要求，请先升级`, 400)
        }
      }

      const nextOverrides = { ...snapshot.enabledOverrides }
      if (enabled) {
        delete nextOverrides[runtimeId]
      } else {
        nextOverrides[runtimeId] = false
      }
      await writeEnabledOverrides(nextOverrides)

      return buildCatalog(probes, {
        ...snapshot,
        enabledOverrides: nextOverrides,
      })
    },

    async setPreferredDefault(runtimeId: string | null): Promise<RuntimeCatalogResponse> {
      const [probes, snapshot] = await Promise.all([ensureProbes(false), readSettings()])
      if (runtimeId !== null) {
        const info = getRuntimeInfo(runtimeId)
        if (!info) {
          throw new RuntimeDiscoveryError(`未知的执行引擎: ${runtimeId}`, 404)
        }
        const probe = probes.get(runtimeId) ?? { installed: false, versionSupported: false }
        const status = combineRuntimeStatus(info, probe, snapshot.enabledOverrides)
        if (!status.available) {
          throw new RuntimeDiscoveryError(`${info.name} 当前未安装或已停用，无法设为默认引擎`, 400)
        }
      }
      await writePreferredDefault(runtimeId)
      return buildCatalog(probes, {
        ...snapshot,
        preferredDefaultRuntime: runtimeId,
      })
    },

    async getAvailableRuntimeIds(options?: { refresh?: boolean }): Promise<string[]> {
      const catalog = await this.getCatalog(options)
      return catalog.runtimes.filter((r) => r.available).map((r) => r.id)
    },

    getCachedAvailableRuntimeIds(): string[] | null {
      return cachedAvailableIds ? [...cachedAvailableIds] : null
    },

    getCachedCatalog(): RuntimeCatalogResponse | null {
      if (!cachedCatalog) return null
      return {
        ...cachedCatalog,
        runtimes: cachedCatalog.runtimes.map((r) => ({ ...r })),
      }
    },

    invalidateProbeCache(): void {
      cachedProbes = null
      cachedProbesAt = 0
      cachedCatalog = null
    },
  }
}

export const runtimeDiscovery = createRuntimeDiscoveryService()
