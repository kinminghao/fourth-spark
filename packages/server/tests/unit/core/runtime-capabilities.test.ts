import { describe, expect, test } from "bun:test"
import { capabilitiesFor, type RUNTIME_INFO } from "../../../src/core/runtime-capabilities"
import { createRuntimeDiscoveryService } from "../../../src/core/runtime-discovery"
import { createRuntimeRoutes } from "../../../src/routes/runtimes"

describe("runtime capabilities", () => {
  test("returns the Antigravity capability profile", () => {
    expect(capabilitiesFor("antigravity")).toMatchObject({
      todo: false,
      revert: false,
      subSessions: false,
      models: true,
      mcp: false,
      customAgents: true,
      multiSession: true,
      questions: true,
      permission: true,
      systemPrompt: true,
      automation: false,
      instructionFile: false,
      attachments: true,
      queueing: true,
      sessionConfig: true,
      costTracking: false,
      issueContext: false,
    })
  })

  test("returns the Codex capability profile", () => {
    expect(capabilitiesFor("codex")).toMatchObject({
      todo: true,
      revert: true,
      subSessions: false,
      models: true,
      mcp: true,
      customAgents: true,
      multiSession: true,
      questions: true,
      permission: true,
      systemPrompt: true,
      automation: false,
      instructionFile: true,
      attachments: true,
      queueing: true,
      sessionConfig: true,
      costTracking: false,
      issueContext: true,
    })
  })

  test("returns the Claude Code capability profile", () => {
    expect(capabilitiesFor("claude-code")).toMatchObject({
      todo: true,
      revert: false,
      subSessions: false,
      models: true,
      mcp: true,
      customAgents: true,
      multiSession: true,
      questions: true,
      permission: true,
      systemPrompt: true,
      automation: false,
      instructionFile: true,
      attachments: true,
      queueing: true,
      sessionConfig: true,
      costTracking: true,
      issueContext: true,
    })
  })

  test("keeps the existing runtime defaults", () => {
    expect(capabilitiesFor("opencode")).toMatchObject({
      revert: true,
      automation: true,
      mcp: true,
      attachments: true,
      queueing: true,
      sessionConfig: false,
      costTracking: true,
    })
    expect(capabilitiesFor(undefined).revert).toBe(true)
    expect(capabilitiesFor("unknown").automation).toBe(true)
  })

  test("exposes the runtime catalog over HTTP with install links and status fields", async () => {
    const service = createRuntimeDiscoveryService({
      probe: async (rt) => ({
        installed: rt.id === "claude-code",
        ...(rt.id === "claude-code" ? { version: "2.1.196" } : {}),
        versionSupported: rt.id === "claude-code",
      }),
      readSettings: async () => ({ enabledOverrides: {}, preferredDefaultRuntime: null }),
    })
    const response = await createRuntimeRoutes(service).request("/")
    const body = (await response.json()) as {
      runtimes: Array<(typeof RUNTIME_INFO)[number] & { installed: boolean; enabled: boolean; available: boolean }>
      defaultRuntime: string | null
    }
    expect(response.status).toBe(200)
    expect(body.defaultRuntime).toBe("claude-code")
    expect(body.runtimes.map((runtime) => runtime.id)).toEqual(["opencode", "claude-code", "antigravity", "codex"])
    for (const rt of body.runtimes) {
      expect(rt.installUrl).toMatch(/^https:\/\//)
      expect(rt.shortLabel.length).toBeGreaterThan(0)
      expect(typeof rt.installed).toBe("boolean")
      expect(typeof rt.enabled).toBe("boolean")
      expect(typeof rt.available).toBe("boolean")
    }
  })
})
