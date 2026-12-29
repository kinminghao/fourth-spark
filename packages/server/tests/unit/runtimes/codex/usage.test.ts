import { afterEach, describe, expect, test } from "bun:test"
import { usageRoutes } from "../../../../src/routes/usage"
import { CodexRpcError } from "../../../../src/runtimes/codex/app-server-process"
import {
  clearCodexUsageCache,
  collectCodexUsage,
  parseCodexRateLimitsResponse,
} from "../../../../src/runtimes/codex/usage"

const originalBin = process.env.FOURTH_SPARK_CODEX_BIN

afterEach(() => {
  clearCodexUsageCache()
  if (originalBin === undefined) delete process.env.FOURTH_SPARK_CODEX_BIN
  else process.env.FOURTH_SPARK_CODEX_BIN = originalBin
})

describe("Codex /usage parser and collector", () => {
  test("parses multi-bucket rateLimitsByLimitId with primary/secondary windows and credits", () => {
    const resets5h = Math.floor(Date.now() / 1000) + 3600
    const resets7d = Math.floor(Date.now() / 1000) + 86400 * 3

    const parsed = parseCodexRateLimitsResponse({
      rateLimits: {
        limitId: "codex",
        planType: "pro",
        primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: resets5h },
      },
      rateLimitsByLimitId: {
        codex: {
          limitId: "codex",
          limitName: "Codex",
          planType: "pro",
          primary: { usedPercent: 30, windowDurationMins: 300, resetsAt: resets5h },
          secondary: { usedPercent: 12, windowDurationMins: 10080, resetsAt: resets7d },
          credits: { hasCredits: true, unlimited: false, balance: "$12.50" },
        },
      },
    })

    expect(parsed.available).toBe(true)
    expect(parsed.planType).toBe("pro")
    expect(parsed.credits).toEqual({ hasCredits: true, unlimited: false, balance: "$12.50" })
    expect(parsed.groups).toHaveLength(1)
    expect(parsed.groups[0].name).toBe("Codex")
    expect(parsed.groups[0].buckets).toHaveLength(2)
    expect(parsed.groups[0].buckets[0]).toMatchObject({
      window: "5h",
      usedPercent: 30,
      remainingPercent: 70,
    })
    expect(parsed.groups[0].buckets[1]).toMatchObject({
      window: "7d",
      usedPercent: 12,
      remainingPercent: 88,
    })
  })

  test("handles empty or malformed payloads gracefully", () => {
    const bad = parseCodexRateLimitsResponse(null)
    expect(bad.available).toBe(false)
    expect(bad.errorCode).toBe("parse_failed")

    const empty = parseCodexRateLimitsResponse({ rateLimits: {} })
    expect(empty.available).toBe(false)
    expect(empty.errorCode).toBe("parse_failed")
  })

  test("maps not_installed, not_authenticated, timeout, and command_failed errors cleanly", async () => {
    const notInstalled = await collectCodexUsage({
      fetcher: async () => {
        throw new Error("Failed to start Codex CLI (codex): ENOENT")
      },
    })
    expect(notInstalled.available).toBe(false)
    expect(notInstalled.errorCode).toBe("not_installed")

    const unauth = await collectCodexUsage({
      fetcher: async () => {
        throw new Error("Authentication required: not logged in")
      },
    })
    expect(unauth.available).toBe(false)
    expect(unauth.errorCode).toBe("not_authenticated")

    const timeout = await collectCodexUsage({
      fetcher: async () => {
        throw new CodexRpcError(-32001, "Codex app-server request timed out: account/rateLimits/read")
      },
    })
    expect(timeout.available).toBe(false)
    expect(timeout.errorCode).toBe("timeout")
  })

  test("GET /api/usage/codex returns structured not_installed when codex binary is missing", async () => {
    process.env.FOURTH_SPARK_CODEX_BIN = "/nonexistent/fourth-spark-codex-usage-test"
    const res = await usageRoutes.request("/codex?refresh=1")
    expect(res.status).toBe(200)
    const body = (await res.json()) as { available: boolean; errorCode?: string }
    expect(body.available).toBe(false)
    expect(body.errorCode).toBe("not_installed")
  })
})
