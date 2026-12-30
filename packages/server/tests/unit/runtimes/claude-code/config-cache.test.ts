import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  buildClaudeSessionConfig,
  CLAUDE_AUTO_APPROVE_MODE_ID,
  CLAUDE_CONFIG_CACHE_TTL_MS,
  isClaudeConfigCacheFresh,
  mergePersistedClaudeConfig,
  parseClaudeModels,
  readClaudeConfigCache,
  readClaudeConfigCacheEntry,
  resolveClaudeModePreset,
  writeClaudeConfigCache,
} from "../../../../src/runtimes/claude-code/config-cache"

const tempDirs: string[] = []

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe("claude-code config-cache", () => {
  test("parses initialize models payload accurately", () => {
    const parsed = parseClaudeModels([
      {
        value: "default",
        displayName: "Default (recommended)",
        description: "Opus 4.7",
        supportsEffort: true,
        supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
      },
      {
        value: "sonnet",
        displayName: "Sonnet",
        description: "Sonnet 4.6",
        supportsEffort: true,
        supportedEffortLevels: ["low", "medium", "high"],
      },
      {
        value: "haiku",
        displayName: "Haiku",
        supportsEffort: false,
      },
      { invalid: true },
    ])

    expect(parsed).toHaveLength(3)
    expect(parsed[0]).toMatchObject({
      value: "default",
      displayName: "Default (recommended)",
      supportsEffort: true,
      supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
    })
    expect(parsed[2]).toMatchObject({
      value: "haiku",
      displayName: "Haiku",
      supportsEffort: false,
    })
  })

  test("builds SessionConfig with model, thought_level, and mode options", () => {
    const models = parseClaudeModels([
      {
        value: "default",
        displayName: "Default",
        supportsEffort: true,
        supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
      },
      {
        value: "sonnet",
        displayName: "Sonnet",
        supportsEffort: true,
        supportedEffortLevels: ["low", "medium", "high"],
      },
    ])

    const cfg = buildClaudeSessionConfig(models, {
      model: "sonnet",
      effort: "high",
      mode: CLAUDE_AUTO_APPROVE_MODE_ID,
    })

    const byId = new Map(
      (cfg.configOptions as Array<{ id: string; currentValue: string; options: Array<{ value: string }> }>).map(
        (opt) => [opt.id, opt],
      ),
    )

    expect(byId.get("model")?.currentValue).toBe("sonnet")
    expect(byId.get("model")?.options.map((o) => o.value)).toEqual(["default", "sonnet"])
    expect(byId.get("thought_level")?.currentValue).toBe("high")
    expect(byId.get("thought_level")?.options.map((o) => o.value)).toEqual(["low", "medium", "high"])
    expect(byId.get("mode")?.currentValue).toBe("bypass")
    expect(byId.get("mode")?.options.map((o) => o.value)).toEqual(["default", "acceptEdits", "plan", "auto", "bypass"])
  })

  test("resolves mode presets accurately", () => {
    expect(resolveClaudeModePreset("default")).toMatchObject({
      id: "default",
      permissionMode: "default",
      autoApprove: false,
    })
    expect(resolveClaudeModePreset("acceptEdits")).toMatchObject({
      id: "acceptEdits",
      permissionMode: "acceptEdits",
      autoApprove: false,
    })
    expect(resolveClaudeModePreset("plan")).toMatchObject({
      id: "plan",
      permissionMode: "plan",
      autoApprove: false,
    })
    expect(resolveClaudeModePreset("auto")).toMatchObject({
      id: "auto",
      permissionMode: "auto",
      autoApprove: false,
    })
    expect(resolveClaudeModePreset("bypass")).toMatchObject({
      id: "bypass",
      permissionMode: "default",
      autoApprove: true,
    })
    expect(resolveClaudeModePreset("unknown").id).toBe("default")
  })

  test("persists config cache with cliVersion and validates freshness TTL + version", async () => {
    const dir = mkdtempSync(join(tmpdir(), "claude-config-cache-"))
    tempDirs.push(dir)
    const cachePath = join(dir, "claude-code-config-cache.json")

    const initial = buildClaudeSessionConfig(
      [
        {
          value: "default",
          displayName: "Default",
          supportsEffort: true,
          supportedEffortLevels: ["low", "medium", "high", "max"],
        },
      ],
      {},
    )

    await writeClaudeConfigCache(initial, cachePath, { cliVersion: "2.1.196 (Claude Code)" })

    const entry = await readClaudeConfigCacheEntry(cachePath)
    expect(entry).not.toBeNull()
    expect(entry?.cliVersion).toBe("2.1.196 (Claude Code)")
    expect(isClaudeConfigCacheFresh(entry, { currentCliVersion: "2.1.196 (Claude Code)" })).toBe(true)
    expect(isClaudeConfigCacheFresh(entry, { currentCliVersion: "2.2.0 (Claude Code)" })).toBe(false)
    expect(
      isClaudeConfigCacheFresh(entry, {
        currentCliVersion: "2.1.196 (Claude Code)",
        now: (entry?.updatedAt ?? 0) + CLAUDE_CONFIG_CACHE_TTL_MS + 1,
      }),
    ).toBe(false)

    const loaded = await readClaudeConfigCache(cachePath)
    expect(loaded).not.toBeNull()

    const merged = mergePersistedClaudeConfig({ modelId: "sonnet", thoughtLevel: "max", mode: "bypass" }, loaded)
    const byId = new Map(
      (merged.configOptions as Array<{ id: string; currentValue: string; options: Array<{ value: string }> }>).map(
        (opt) => [opt.id, opt],
      ),
    )
    expect(byId.get("model")?.currentValue).toBe("sonnet")
    expect(byId.get("model")?.options.some((o) => o.value === "sonnet")).toBe(true)
    expect(byId.get("thought_level")?.currentValue).toBe("max")
    expect(byId.get("mode")?.currentValue).toBe("bypass")
  })
})
