import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  buildCodexSessionConfig,
  CODEX_AUTO_APPROVE_MODE_ID,
  isCodexConfigCacheFresh,
  mergePersistedCodexConfig,
  parseModelListResponse,
  readCodexConfigCache,
  readCodexConfigCacheEntry,
  resolveCodexModePreset,
  writeCodexConfigCache,
} from "../../../../src/runtimes/codex/config-cache"

const tempDirs: string[] = []

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe("codex config-cache", () => {
  test("parses model/list response and filters hidden models", () => {
    const parsed = parseModelListResponse({
      data: [
        {
          id: "gpt-5.5",
          model: "gpt-5.5",
          displayName: "GPT-5.5",
          description: "Frontier coding model",
          hidden: false,
          isDefault: true,
          defaultReasoningEffort: "medium",
          supportedReasoningEfforts: [
            { reasoningEffort: "low", description: "Fast" },
            { reasoningEffort: "medium", description: "Balanced" },
            { reasoningEffort: "high", description: "Deep" },
          ],
        },
        {
          id: "internal-hidden",
          model: "internal-hidden",
          hidden: true,
        },
      ],
    })

    expect(parsed).toHaveLength(1)
    expect(parsed[0].id).toBe("gpt-5.5")
    expect(parsed[0].supportedReasoningEfforts?.map((e) => e.reasoningEffort)).toEqual(["low", "medium", "high"])
  })

  test("builds SessionConfig with model, thought_level, and mode options", () => {
    const models = parseModelListResponse({
      data: [
        {
          id: "gpt-5.5",
          model: "gpt-5.5",
          displayName: "GPT-5.5",
          isDefault: true,
          defaultReasoningEffort: "high",
          supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "high" }],
        },
      ],
    })

    const cfg = buildCodexSessionConfig(models, { mode: CODEX_AUTO_APPROVE_MODE_ID })
    const byId = new Map(
      (cfg.configOptions as Array<{ id: string; currentValue: string; options: Array<{ value: string }> }>).map(
        (opt) => [opt.id, opt],
      ),
    )
    expect(byId.get("model")?.currentValue).toBe("gpt-5.5")
    expect(byId.get("thought_level")?.currentValue).toBe("high")
    expect(byId.get("thought_level")?.options.map((o) => o.value)).toEqual(["low", "high"])
    expect(byId.get("mode")?.currentValue).toBe("bypass")
    expect(byId.get("mode")?.options.map((o) => o.value)).toEqual(["on-request", "untrusted", "read-only", "bypass"])
  })

  test("resolves mode presets accurately", () => {
    expect(resolveCodexModePreset("on-request")).toMatchObject({
      sandbox: "workspace-write",
      approvalPolicy: "on-request",
      autoApprove: false,
    })
    expect(resolveCodexModePreset("untrusted")).toMatchObject({
      sandbox: "workspace-write",
      approvalPolicy: "untrusted",
      autoApprove: false,
    })
    expect(resolveCodexModePreset("read-only")).toMatchObject({
      sandbox: "read-only",
      approvalPolicy: "on-request",
      autoApprove: false,
    })
    expect(resolveCodexModePreset("bypass")).toMatchObject({
      sandbox: "workspace-write",
      approvalPolicy: "on-request",
      autoApprove: true,
    })
    expect(resolveCodexModePreset("unknown").id).toBe("on-request")
  })

  test("persists config cache to disk and merges persisted session values", async () => {
    const dir = mkdtempSync(join(tmpdir(), "codex-config-cache-"))
    tempDirs.push(dir)
    const cachePath = join(dir, "codex-config-cache.json")

    const initial = buildCodexSessionConfig(
      [
        {
          id: "gpt-5.5",
          model: "gpt-5.5",
          displayName: "GPT-5.5",
          isDefault: true,
          defaultReasoningEffort: "medium",
          supportedReasoningEfforts: [
            { reasoningEffort: "low" },
            { reasoningEffort: "medium" },
            { reasoningEffort: "high" },
          ],
        },
      ],
      {},
    )
    await writeCodexConfigCache(initial, cachePath)

    const loaded = await readCodexConfigCache(cachePath)
    expect(loaded).not.toBeNull()

    const merged = mergePersistedCodexConfig({ modelId: "gpt-5.5", thoughtLevel: "high", mode: "bypass" }, loaded)
    const byId = new Map(
      (merged.configOptions as Array<{ id: string; currentValue: string }>).map((opt) => [opt.id, opt]),
    )
    expect(byId.get("model")?.currentValue).toBe("gpt-5.5")
    expect(byId.get("thought_level")?.currentValue).toBe("high")
    expect(byId.get("mode")?.currentValue).toBe("bypass")
  })

  test("validates cache freshness against TTL and CLI version changes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "codex-config-ttl-"))
    tempDirs.push(dir)
    const cachePath = join(dir, "codex-config-cache.json")
    const cfg = buildCodexSessionConfig([{ id: "gpt-6.3-astra", model: "gpt-6.3-astra", isDefault: true }], {})

    await writeCodexConfigCache(cfg, cachePath, { cliVersion: "0.180.0" })
    const entry = await readCodexConfigCacheEntry(cachePath)
    expect(entry?.cliVersion).toBe("0.180.0")
    const baseUpdatedAt = entry?.updatedAt ?? 0

    // Fresh when version matches and within TTL
    expect(
      isCodexConfigCacheFresh(entry, { now: baseUpdatedAt + 1_000, ttlMs: 60_000, currentCliVersion: "0.180.0" }),
    ).toBe(true)
    // Stale when TTL elapsed
    expect(
      isCodexConfigCacheFresh(entry, { now: baseUpdatedAt + 60_000, ttlMs: 60_000, currentCliVersion: "0.180.0" }),
    ).toBe(false)
    // Stale when CLI version upgraded
    expect(
      isCodexConfigCacheFresh(entry, { now: baseUpdatedAt + 1_000, ttlMs: 60_000, currentCliVersion: "0.181.0" }),
    ).toBe(false)
    // Legacy cache without cliVersion is stale when currentCliVersion is known
    const legacyEntry = { config: cfg, updatedAt: Date.now() }
    expect(isCodexConfigCacheFresh(legacyEntry, { ttlMs: 60_000, currentCliVersion: "0.180.0" })).toBe(false)
    expect(isCodexConfigCacheFresh(legacyEntry, { ttlMs: 60_000 })).toBe(true)
  })
})
