import { describe, expect, test } from "bun:test"
import {
  DEFAULT_COMMANDER_RUNTIME_CONFIGS,
  mergeAgentRuntimeConfigs,
  normalizeRuntimeConfigs,
  resolveAgentConfigForRuntime,
} from "../../../src/lib/agent-runtime-config"

describe("agent-runtime-config", () => {
  test("normalizeRuntimeConfigs drops unknown runtimes and empty fields", () => {
    const normalized = normalizeRuntimeConfigs({
      codex: { model: " gpt-5.4 ", mode: "bypass", variant: "   " },
      "claude-code": { mode: "" },
      bogus: { mode: "bypass" },
    })
    expect(normalized).toEqual({
      codex: { model: "gpt-5.4", mode: "bypass" },
    })
  })

  test("Commander agents default to bypass mode on Codex, Claude Code, and Antigravity", () => {
    for (const rt of ["codex", "claude-code", "antigravity"] as const) {
      const resolved = resolveAgentConfigForRuntime({
        agent: { role: "commander", runtimeType: null, runtimeConfigs: {} },
        runtimeType: rt,
      })
      expect(resolved.mode).toBe("bypass")
    }

    // OpenCode does not use SessionConfig mode
    const oc = resolveAgentConfigForRuntime({
      agent: { role: "commander", runtimeType: null, runtimeConfigs: {} },
      runtimeType: "opencode",
    })
    expect(oc.mode).toBeUndefined()
  })

  test("per-runtime runtimeConfigs override legacy flat fields and role defaults independently", () => {
    const agent = {
      role: "commander",
      runtimeType: "opencode",
      baseAgent: "Sisyphus - ultraworker",
      model: "anthropic/claude-opus-4-6",
      variant: "high",
      mode: null,
      runtimeConfigs: {
        codex: { model: "gpt-5.4", variant: "xhigh", mode: "on-request" },
        "claude-code": { model: "claude-opus-4-6", mode: "bypass" },
      },
    }

    const codex = resolveAgentConfigForRuntime({ agent, runtimeType: "codex" })
    expect(codex).toEqual({ model: "gpt-5.4", variant: "xhigh", mode: "on-request" })

    const claude = resolveAgentConfigForRuntime({ agent, runtimeType: "claude-code" })
    expect(claude).toEqual({ model: "claude-opus-4-6", mode: "bypass" })

    const agy = resolveAgentConfigForRuntime({ agent, runtimeType: "antigravity" })
    expect(agy).toEqual({ mode: "bypass" })

    const oc = resolveAgentConfigForRuntime({ agent, runtimeType: "opencode" })
    expect(oc).toEqual({ baseAgent: "Sisyphus - ultraworker", model: "anthropic/claude-opus-4-6", variant: "high" })
  })

  test("delegated background worker tasks default to bypass on SessionConfig runtimes unless overridden", () => {
    const defaultWorker = resolveAgentConfigForRuntime({
      agent: { role: "worker", runtimeType: null, runtimeConfigs: {} },
      runtimeType: "codex",
      isDelegatedTask: true,
    })
    expect(defaultWorker.mode).toBe("bypass")

    const strictWorker = resolveAgentConfigForRuntime({
      agent: { role: "worker", runtimeConfigs: { codex: { mode: "read-only" } } },
      runtimeType: "codex",
      isDelegatedTask: true,
    })
    expect(strictWorker.mode).toBe("read-only")
  })

  test("mergeAgentRuntimeConfigs mirrors legacy single-runtime edits without clobbering other runtimes", () => {
    const merged = mergeAgentRuntimeConfigs(DEFAULT_COMMANDER_RUNTIME_CONFIGS, {
      runtimeType: "codex",
      model: "gpt-5.4",
      variant: "high",
    })
    expect(merged.codex).toEqual({ mode: "bypass", model: "gpt-5.4", variant: "high" })
    expect(merged["claude-code"]).toEqual({ mode: "bypass" })
    expect(merged.antigravity).toEqual({ mode: "bypass" })
  })

  test("does not leak legacy OpenCode baseAgent to Antigravity when runtimeConfigs.antigravity.baseAgent is unset", () => {
    const commanderBoundToAntigravity = {
      role: "commander",
      runtimeType: "antigravity",
      baseAgent: "Sisyphus - ultraworker",
      runtimeConfigs: {
        antigravity: { mode: "bypass" },
      },
    }

    const resolved = resolveAgentConfigForRuntime({
      agent: commanderBoundToAntigravity,
      runtimeType: "antigravity",
      isCommanderWorkspace: true,
    })
    expect(resolved.baseAgent).toBeUndefined()
    expect(resolved.mode).toBe("bypass")

    // Also prevents builtin OpenCode baseAgent leak even without a per-runtime antigravity profile
    const withoutProfile = resolveAgentConfigForRuntime({
      agent: {
        role: "commander",
        runtimeType: "antigravity",
        baseAgent: "Sisyphus - ultraworker",
        runtimeConfigs: {},
      },
      runtimeType: "antigravity",
    })
    expect(withoutProfile.baseAgent).toBeUndefined()

    // Explicit runtimeConfigs.antigravity.baseAgent is still respected
    const withExplicitBaseAgent = resolveAgentConfigForRuntime({
      agent: {
        role: "worker",
        runtimeType: "antigravity",
        baseAgent: "Sisyphus - ultraworker",
        runtimeConfigs: {
          antigravity: { baseAgent: "my-custom-agy-agent", mode: "bypass" },
        },
      },
      runtimeType: "antigravity",
    })
    expect(withExplicitBaseAgent.baseAgent).toBe("my-custom-agy-agent")
  })
})
