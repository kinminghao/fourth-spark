import { describe, expect, mock, test } from "bun:test"
import { createDefaultCommanderConfig, mergeCommanderConfigUpdate } from "../../../src/lib/commander-config-service"
import type {
  CommanderRepoProfileRecord,
  CommanderRepoProfileView,
} from "../../../src/lib/commander-repo-profile-service"
import { CommanderError } from "../../../src/lib/commander-service"
import { createCommanderRoutes } from "../../../src/routes/commander"

function makeSampleProfile(overrides: Partial<CommanderRepoProfileView> = {}): CommanderRepoProfileView {
  return {
    repoKey: "github.com/kinminghao/fourth-spark",
    displayName: "fourth-spark",
    gitUrl: "https://github.com/kinminghao/fourth-spark.git",
    domainGroup: "platform",
    summaryOneLiner: "Multi-agent control plane",
    structuredData: null,
    profileMarkdown: null,
    humanNotes: "Human notes",
    pinnedFields: ["domainGroup"],
    status: "ready",
    analyzedCommitSha: "abc123",
    analyzedBranch: "main",
    analyzedPeerId: "peer-local",
    analyzedAt: 1_700_000_000_000,
    lastDelegationId: null,
    lastError: null,
    updatedByPeerId: "peer-local",
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    persisted: true,
    instances: [],
    ...overrides,
  }
}

describe("commander config & profile routes", () => {
  test("GET /config and PUT /config validate and update config", async () => {
    let stored = createDefaultCommanderConfig("system-commander", {
      agentId: "system-commander",
      now: 1_700_000_000_000,
    })

    const app = createCommanderRoutes({
      getCommanderConfig: mock(async () => stored),
      updateCommanderConfig: mock(async (patch) => {
        stored = mergeCommanderConfigUpdate(stored, patch, 1_700_000_100_000)
        return stored
      }),
    })

    const getRes = await app.request("/config")
    expect(getRes.status).toBe(200)
    const initial = (await getRes.json()) as typeof stored
    expect(initial.repoScope.mode).toBe("all")
    expect(initial.governancePolicy.defaultMaxRounds).toBe(3)

    const putRes = await app.request("/config", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        routingPolicy: {
          byRiskLevel: { L3: "claude-code" },
          maxConcurrencyPerNode: 8,
        },
        governancePolicy: {
          defaultMaxRounds: 5,
          requirePlanApprovalForL3: true,
          globalRedlines: ["禁止直接操作生产库"],
        },
      }),
    })
    expect(putRes.status).toBe(200)
    const updated = (await putRes.json()) as typeof stored
    expect(updated.routingPolicy.byRiskLevel.L3).toBe("claude-code")
    expect(updated.routingPolicy.maxConcurrencyPerNode).toBe(8)
    expect(updated.governancePolicy.defaultMaxRounds).toBe(5)
    expect(updated.governancePolicy.globalRedlines).toEqual(["禁止直接操作生产库"])

    // Invalid payload rejected by Zod
    const badRes = await app.request("/config", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        routingPolicy: { maxConcurrencyPerNode: 0 },
      }),
    })
    expect(badRes.status).toBe(400)
  })

  test("GET /profiles forwards query filters and returns items + total", async () => {
    const sample = makeSampleProfile()
    const listSpy = mock(async () => [sample])
    const app = createCommanderRoutes({ listRepoProfiles: listSpy })

    const res = await app.request("/profiles?query=spark&domain=platform&envTag=macos&peer=local&status=ready")
    expect(res.status).toBe(200)
    const body = (await res.json()) as { items: CommanderRepoProfileView[]; total: number }
    expect(body.total).toBe(1)
    expect(body.items[0].repoKey).toBe(sample.repoKey)
    expect(listSpy).toHaveBeenCalledWith({
      query: "spark",
      domain: "platform",
      envTag: "macos",
      peer: "local",
      status: "ready",
    })
  })

  test("GET / PATCH / DELETE /profiles/:repoKey decode URL-encoded repoKey with slashes", async () => {
    const sample = makeSampleProfile()
    const getSpy = mock(async (key: string) => (key === sample.repoKey ? sample : null))
    const patchSpy = mock(
      async (
        key: string,
        patch: { humanNotes?: string; pinnedFields?: string[] },
      ): Promise<CommanderRepoProfileRecord> => ({
        ...sample,
        repoKey: key,
        humanNotes: patch.humanNotes ?? sample.humanNotes,
        pinnedFields: patch.pinnedFields ?? sample.pinnedFields,
        createdAt: sample.createdAt ?? 1,
        updatedAt: 1_700_000_200_000,
      }),
    )
    const deleteSpy = mock(async (key: string) => ({ deleted: key === sample.repoKey, repoKey: key }))

    const app = createCommanderRoutes({
      getRepoProfile: getSpy,
      updateHumanProfile: patchSpy,
      deleteRepoProfile: deleteSpy,
    })

    const encodedKey = encodeURIComponent(sample.repoKey)

    const getRes = await app.request(`/profiles/${encodedKey}`)
    expect(getRes.status).toBe(200)
    expect(getSpy).toHaveBeenCalledWith(sample.repoKey)

    const notFoundRes = await app.request("/profiles/github.com%2Fmissing%2Frepo")
    expect(notFoundRes.status).toBe(404)

    const patchRes = await app.request(`/profiles/${encodedKey}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        humanNotes: "更新后的人工说明",
        pinnedFields: ["domainGroup", "summaryOneLiner"],
      }),
    })
    expect(patchRes.status).toBe(200)
    const patched = (await patchRes.json()) as CommanderRepoProfileRecord
    expect(patched.repoKey).toBe(sample.repoKey)
    expect(patched.humanNotes).toBe("更新后的人工说明")
    expect(patched.pinnedFields).toEqual(["domainGroup", "summaryOneLiner"])

    const delRes = await app.request(`/profiles/${encodedKey}`, { method: "DELETE" })
    expect(delRes.status).toBe(200)
    const delBody = (await delRes.json()) as { ok: boolean; deleted: boolean; repoKey: string }
    expect(delBody).toEqual({ ok: true, deleted: true, repoKey: sample.repoKey })

    const delMissingRes = await app.request("/profiles/github.com%2Fmissing%2Frepo", { method: "DELETE" })
    expect(delMissingRes.status).toBe(404)
  })

  test("POST /profiles/import validates batch items and propagates CommanderError status", async () => {
    const importSpy = mock(async (items: Array<{ repoKey?: string }>) => ({
      imported: items.length,
      created: items.length,
      updated: 0,
      items: [],
    }))

    const app = createCommanderRoutes({ importRepoProfiles: importSpy })

    const okRes = await app.request("/profiles/import", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        items: [
          {
            gitUrl: "https://github.com/org/repo-a.git",
            domainGroup: "core",
            summaryOneLiner: "Repo A",
          },
        ],
      }),
    })
    expect(okRes.status).toBe(200)
    const okBody = (await okRes.json()) as { imported: number }
    expect(okBody.imported).toBe(1)

    // Empty items rejected
    const emptyRes = await app.request("/profiles/import", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ items: [] }),
    })
    expect(emptyRes.status).toBe(400)

    // Item missing repoKey/gitUrl/repoId rejected
    const missingKeyRes = await app.request("/profiles/import", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ items: [{ displayName: "orphan" }] }),
    })
    expect(missingKeyRes.status).toBe(400)

    // CommanderError maps to custom status
    const errApp = createCommanderRoutes({
      updateCommanderConfig: mock(async () => {
        throw new CommanderError("Agent not found", 404)
      }),
    })
    const errRes = await errApp.request("/config", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ agentId: "missing-agent" }),
    })
    expect(errRes.status).toBe(404)
  })
})
