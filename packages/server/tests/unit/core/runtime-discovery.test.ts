import { describe, expect, test } from "bun:test"
import {
  createRuntimeDiscoveryService,
  isVersionLessThan,
  parseSemver,
  type RuntimeProbeResult,
  type RuntimeSettingsSnapshot,
} from "../../../src/core/runtime-discovery"
import { createRuntimeRoutes } from "../../../src/routes/runtimes"

describe("runtime-discovery", () => {
  test("parses semver strings and compares minimum versions accurately", () => {
    expect(parseSemver("1.4.2")).toEqual([1, 4, 2])
    expect(parseSemver("2.1.196 (Claude Code)")).toEqual([2, 1, 196])
    expect(parseSemver("codex-cli 0.180.0")).toEqual([0, 180, 0])
    expect(parseSemver("unknown")).toBeNull()

    expect(isVersionLessThan("1.3.9", "1.4.0")).toBe(true)
    expect(isVersionLessThan("1.4.0", "1.4.0")).toBe(false)
    expect(isVersionLessThan("1.10.0", "1.4.0")).toBe(false)
  })

  test("auto-activates installed runtimes, leaves uninstalled inactive, and resolves dynamic defaultRuntime", async () => {
    const probeMap: Record<string, RuntimeProbeResult> = {
      opencode: { installed: false, versionSupported: false },
      "claude-code": { installed: true, version: "2.1.196 (Claude Code)", versionSupported: true },
      antigravity: { installed: false, versionSupported: false },
      codex: { installed: true, version: "codex-cli 0.180.0", versionSupported: true },
    }
    const stored: RuntimeSettingsSnapshot = {
      enabledOverrides: {},
      preferredDefaultRuntime: null,
    }

    const service = createRuntimeDiscoveryService({
      probe: async (rt) => probeMap[rt.id] ?? { installed: false, versionSupported: false },
      readSettings: async () => ({
        enabledOverrides: { ...stored.enabledOverrides },
        preferredDefaultRuntime: stored.preferredDefaultRuntime,
      }),
      writeEnabledOverrides: async (next) => {
        stored.enabledOverrides = { ...next }
      },
      writePreferredDefault: async (next) => {
        stored.preferredDefaultRuntime = next
      },
    })

    const catalog = await service.getCatalog()
    expect(catalog.defaultRuntime).toBe("claude-code")
    expect(service.getCachedAvailableRuntimeIds()).toEqual(["claude-code", "codex"])

    const byId = new Map(catalog.runtimes.map((r) => [r.id, r]))
    expect(byId.get("opencode")).toMatchObject({ installed: false, enabled: false, available: false })
    expect(byId.get("claude-code")).toMatchObject({ installed: true, enabled: true, available: true })
    expect(byId.get("codex")).toMatchObject({ installed: true, enabled: true, available: true })

    // User sets codex as preferred default
    const withDefault = await service.setPreferredDefault("codex")
    expect(withDefault.defaultRuntime).toBe("codex")
    expect(withDefault.preferredDefaultRuntime).toBe("codex")

    // User disables codex -> default automatically falls back to claude-code
    const afterDisable = await service.setRuntimeEnabled("codex", false)
    expect(afterDisable.defaultRuntime).toBe("claude-code")
    expect(afterDisable.runtimes.find((r) => r.id === "codex")).toMatchObject({
      installed: true,
      enabled: false,
      userDisabled: true,
      available: false,
    })
    expect(service.getCachedAvailableRuntimeIds()).toEqual(["claude-code"])

    // User re-enables codex -> preferred default resumes automatically
    const afterReenable = await service.setRuntimeEnabled("codex", true)
    expect(afterReenable.defaultRuntime).toBe("codex")
    expect(afterReenable.runtimes.find((r) => r.id === "codex")).toMatchObject({
      enabled: true,
      userDisabled: false,
      available: true,
    })
  })

  test("returns defaultRuntime=null when zero runtimes are installed and hot-activates on refresh", async () => {
    let claudeInstalled = false
    const service = createRuntimeDiscoveryService({
      probe: async (rt) =>
        rt.id === "claude-code" && claudeInstalled
          ? { installed: true, version: "2.1.196", versionSupported: true }
          : { installed: false, versionSupported: false },
      readSettings: async () => ({ enabledOverrides: {}, preferredDefaultRuntime: null }),
      writeEnabledOverrides: async () => {},
      writePreferredDefault: async () => {},
    })

    const initial = await service.getCatalog()
    expect(initial.defaultRuntime).toBeNull()
    expect(initial.runtimes.every((r) => !r.available)).toBe(true)

    // User installs Claude Code CLI and clicks refresh without restarting server
    claudeInstalled = true
    const cached = await service.getCatalog({ refresh: false })
    expect(cached.defaultRuntime).toBeNull()

    const refreshed = await service.getCatalog({ refresh: true })
    expect(refreshed.defaultRuntime).toBe("claude-code")
    expect(refreshed.runtimes.find((r) => r.id === "claude-code")?.available).toBe(true)
  })

  test("HTTP routes enforce validation when enabling uninstalled/outdated runtimes or setting invalid defaults", async () => {
    const stored: RuntimeSettingsSnapshot = { enabledOverrides: {}, preferredDefaultRuntime: null }
    const service = createRuntimeDiscoveryService({
      probe: async (rt) => {
        if (rt.id === "opencode") {
          return {
            installed: true,
            version: "1.2.0",
            versionSupported: false,
            versionWarning: "OpenCode 版本过低",
          }
        }
        if (rt.id === "codex") {
          return { installed: true, version: "0.180.0", versionSupported: true }
        }
        return { installed: false, versionSupported: false }
      },
      readSettings: async () => ({
        enabledOverrides: { ...stored.enabledOverrides },
        preferredDefaultRuntime: stored.preferredDefaultRuntime,
      }),
      writeEnabledOverrides: async (next) => {
        stored.enabledOverrides = { ...next }
      },
      writePreferredDefault: async (next) => {
        stored.preferredDefaultRuntime = next
      },
    })

    const app = createRuntimeRoutes(service)

    // Enabling uninstalled antigravity -> 400
    const resUninstalled = await app.request("/antigravity", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled: true }),
    })
    expect(resUninstalled.status).toBe(400)

    // Enabling outdated opencode -> 400
    const resOutdated = await app.request("/opencode", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled: true }),
    })
    expect(resOutdated.status).toBe(400)

    // Unknown runtime -> 404
    const resUnknown = await app.request("/nonexistent", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled: false }),
    })
    expect(resUnknown.status).toBe(404)

    // Setting unavailable runtime as default -> 400
    const resBadDefault = await app.request("/default", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ runtimeId: "antigravity" }),
    })
    expect(resBadDefault.status).toBe(400)

    // Valid toggle off codex -> 200 and default becomes null
    const resDisable = await app.request("/codex", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled: false }),
    })
    expect(resDisable.status).toBe(200)
    const body = (await resDisable.json()) as { defaultRuntime: string | null }
    expect(body.defaultRuntime).toBeNull()
  })
})
