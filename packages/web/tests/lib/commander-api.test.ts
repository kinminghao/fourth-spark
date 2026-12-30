import { afterEach, describe, expect, mock, test } from "bun:test"
import {
  deleteCommanderProfile,
  getCommanderConfig,
  getCommanderProfile,
  getCommanderRefreshJob,
  importCommanderProfiles,
  listCommanderNodes,
  listCommanderProfiles,
  listCommanderRefreshJobs,
  probeCommanderNode,
  refreshCommanderProfiles,
  updateCommanderConfig,
  updateCommanderNode,
  updateCommanderProfile,
} from "../../src/lib/api-client"

const originalFetch = globalThis.fetch

afterEach(() => {
  globalThis.fetch = originalFetch
})

function mockFetchJson(payload: unknown = { ok: true }) {
  const calls: Array<{ url: string; method: string; body?: string }> = []
  globalThis.fetch = mock(async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({
      url: String(input),
      method: init?.method ?? "GET",
      body: typeof init?.body === "string" ? init.body : undefined,
    })
    return new Response(JSON.stringify(payload), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    })
  }) as unknown as typeof fetch
  return calls
}

describe("commander api-client", () => {
  test("encodes repoKey with slashes for profile GET / PATCH / DELETE", async () => {
    const calls = mockFetchJson({ ok: true, deleted: true, repoKey: "github.com/acme/web-app" })
    const repoKey = "github.com/acme/web-app"
    const encoded = encodeURIComponent(repoKey)

    await getCommanderProfile(repoKey)
    await updateCommanderProfile(repoKey, {
      domainGroup: "frontend",
      summaryOneLiner: "Web console",
      humanNotes: "Do not auto-deploy on Friday",
      pinnedFields: ["domainGroup", "summaryOneLiner"],
    })
    await deleteCommanderProfile(repoKey)

    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      `GET /api/commander/profiles/${encoded}`,
      `PATCH /api/commander/profiles/${encoded}`,
      `DELETE /api/commander/profiles/${encoded}`,
    ])
    expect(JSON.parse(calls[1]?.body ?? "{}")).toEqual({
      domainGroup: "frontend",
      summaryOneLiner: "Web console",
      humanNotes: "Do not auto-deploy on Friday",
      pinnedFields: ["domainGroup", "summaryOneLiner"],
    })
  })

  test("handles commander config, profile list/import, and refresh jobs endpoints", async () => {
    const calls = mockFetchJson({ items: [], total: 0 })

    await getCommanderConfig()
    await getCommanderConfig("custom-commander")
    await updateCommanderConfig(
      {
        repoScope: { mode: "include", domains: ["platform"] },
        routingPolicy: { maxConcurrencyPerNode: 2 },
      },
      "custom-commander",
    )
    await listCommanderProfiles({ query: "spark", domain: "platform", status: "stale", peer: "peer-1" })
    await importCommanderProfiles([{ repoKey: "github.com/acme/api", displayName: "api" }])
    await refreshCommanderProfiles({ mode: "stale" })
    await listCommanderRefreshJobs()
    await getCommanderRefreshJob("job/123")

    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      "GET /api/commander/config",
      "GET /api/commander/config?id=custom-commander",
      "PUT /api/commander/config?id=custom-commander",
      "GET /api/commander/profiles?query=spark&domain=platform&peer=peer-1&status=stale",
      "POST /api/commander/profiles/import",
      "POST /api/commander/profiles/refresh",
      "GET /api/commander/profiles/refresh-jobs",
      "GET /api/commander/profiles/refresh-jobs/job%2F123",
    ])
    expect(JSON.parse(calls[5]?.body ?? "{}")).toEqual({ mode: "stale" })
  })

  test("handles commander nodes list, probe (with and without runtimeType), and patch", async () => {
    const calls = mockFetchJson({ nodes: [] })

    await listCommanderNodes()
    await probeCommanderNode("peer-mac-1")
    await probeCommanderNode("peer-mac-1", "codex")
    await updateCommanderNode("peer-mac-1", { tags: ["macos", "xcode"], description: "Build Mac" })

    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      "GET /api/commander/nodes",
      "POST /api/commander/nodes/peer-mac-1/probe",
      "POST /api/commander/nodes/peer-mac-1/probe",
      "PATCH /api/commander/nodes/peer-mac-1",
    ])
    expect(calls[1]?.body).toBeUndefined()
    expect(JSON.parse(calls[2]?.body ?? "{}")).toEqual({ runtimeType: "codex" })
    expect(JSON.parse(calls[3]?.body ?? "{}")).toEqual({
      tags: ["macos", "xcode"],
      description: "Build Mac",
    })
  })
})
