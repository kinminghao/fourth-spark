import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { usageRoutes } from "../../../../src/routes/usage"
import {
  type AgyUsageCommandOutput,
  collectAntigravityUsage,
  invalidateAntigravityUsageCache,
  parseAntigravityUsageOutput,
  runAgyUsageCommand,
} from "../../../../src/runtimes/antigravity/usage"

const SAMPLE_AGY_USAGE_JSON = JSON.stringify({
  conversation_id: "",
  status: "SUCCESS",
  response:
    "Gemini Models\tWeekly Limit Remaining\t89%\t2026-12-13T03:11:59Z\nGemini Models\tFive Hour Limit Remaining\t95%\t2026-12-06T19:20:09Z\n",
  duration_seconds: 0,
  num_turns: 0,
  command: {
    name: "usage",
    data: {
      description: "Within each group, models share a weekly limit and a 5-hour limit.",
      groups: [
        {
          name: "Gemini Models",
          description: "Models within this group: Gemini 4 Neon, Gemini 4 Carbon",
          buckets: [
            {
              id: "gemini-weekly",
              name: "Weekly Limit Remaining",
              description: "You have used some of your weekly limit.",
              window: "weekly",
              remaining_fraction: 0.8912,
              reset_time: "2026-12-13T03:11:59Z",
            },
            {
              id: "gemini-5h",
              name: "Five Hour Limit Remaining",
              window: "5h",
              remaining_fraction: 0.9474,
              reset_time: "2026-12-06T19:20:09Z",
            },
          ],
        },
        {
          name: "Claude and GPT models",
          description: "Models within this group: Claude Opus 5.5, Claude Sonnet 5.5",
          buckets: [
            {
              id: "3p-weekly",
              name: "Weekly Limit Remaining",
              window: "weekly",
              remaining_fraction: 1,
              reset_time: "1970-01-01T00:00:00Z",
            },
            {
              id: "3p-5h",
              name: "Five Hour Limit Remaining",
              window: "5h",
              remaining_fraction: 1,
              reset_time: "1970-01-01T00:00:00Z",
            },
          ],
        },
      ],
    },
  },
})

describe("Antigravity /usage parser and collector", () => {
  const originalBin = process.env.FOURTH_SPARK_AGY_BIN
  const originalDataDir = process.env.FOURTH_SPARK_DATA_DIR
  const tempDirs: string[] = []

  beforeEach(() => {
    invalidateAntigravityUsageCache()
  })

  afterEach(() => {
    invalidateAntigravityUsageCache()
    if (originalBin === undefined) {
      delete process.env.FOURTH_SPARK_AGY_BIN
    } else {
      process.env.FOURTH_SPARK_AGY_BIN = originalBin
    }
    if (originalDataDir === undefined) {
      delete process.env.FOURTH_SPARK_DATA_DIR
    } else {
      process.env.FOURTH_SPARK_DATA_DIR = originalDataDir
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()
      if (dir) rmSync(dir, { recursive: true, force: true })
    }
  })

  test("parses structured agy usage JSON and strips epoch-0 reset_time", () => {
    const result = parseAntigravityUsageOutput(SAMPLE_AGY_USAGE_JSON, 1_700_000_000_000)
    expect(result.available).toBe(true)
    expect(result.fetchedAt).toBe(1_700_000_000_000)
    expect(result.description).toContain("weekly limit")
    expect(result.groups).toHaveLength(2)

    const gemini = result.groups[0]
    expect(gemini.name).toBe("Gemini Models")
    expect(gemini.buckets[0]).toMatchObject({
      id: "gemini-weekly",
      window: "weekly",
      remainingPercent: 89,
      usedPercent: 11,
      resetTime: "2026-12-13T03:11:59.000Z",
    })
    expect(gemini.buckets[1]).toMatchObject({
      id: "gemini-5h",
      window: "5h",
      remainingPercent: 95,
      usedPercent: 5,
      resetTime: "2026-12-06T19:20:09.000Z",
    })

    const thirdParty = result.groups[1]
    expect(thirdParty.buckets[0].remainingPercent).toBe(100)
    expect(thirdParty.buckets[0].resetTime).toBeUndefined()
    expect(thirdParty.buckets[1].resetTime).toBeUndefined()
  })

  test("extracts JSON even when CLI prints log lines before payload", () => {
    const noisy = `I1206 info startup\nW1206 warning\n${SAMPLE_AGY_USAGE_JSON}\n`
    const result = parseAntigravityUsageOutput(noisy, 100)
    expect(result.available).toBe(true)
    expect(result.groups).toHaveLength(2)
  })

  test("handles invalid JSON and non-SUCCESS status cleanly", () => {
    const badJson = parseAntigravityUsageOutput("not json at all", 100)
    expect(badJson.available).toBe(false)
    expect(badJson.errorCode).toBe("parse_failed")

    const authErr = parseAntigravityUsageOutput(
      JSON.stringify({ status: "ERROR", error: "Authentication required" }),
      100,
    )
    expect(authErr.available).toBe(false)
    expect(authErr.errorCode).toBe("not_authenticated")
  })

  test("caches successful results, supports forceRefresh, and deduplicates inflight calls", async () => {
    let calls = 0
    let currentTime = 10_000
    const runner = async (): Promise<AgyUsageCommandOutput> => {
      calls += 1
      await Bun.sleep(10)
      return { exitCode: 0, stdout: SAMPLE_AGY_USAGE_JSON, stderr: "" }
    }

    // Concurrent calls share a single inflight execution
    const [a, b] = await Promise.all([
      collectAntigravityUsage({ runner, now: () => currentTime }),
      collectAntigravityUsage({ runner, now: () => currentTime }),
    ])
    expect(calls).toBe(1)
    expect(a.available).toBe(true)
    expect(b.available).toBe(true)

    // Subsequent call within TTL hits cache
    currentTime += 5_000
    const cached = await collectAntigravityUsage({ runner, now: () => currentTime, ttlMs: 30_000 })
    expect(calls).toBe(1)
    expect(cached.groups).toHaveLength(2)

    // forceRefresh bypasses cache
    const refreshed = await collectAntigravityUsage({
      runner,
      now: () => currentTime,
      ttlMs: 30_000,
      forceRefresh: true,
    })
    expect(calls).toBe(2)
    expect(refreshed.available).toBe(true)

    // TTL expiry refetches automatically
    currentTime += 35_000
    await collectAntigravityUsage({ runner, now: () => currentTime, ttlMs: 30_000 })
    expect(calls).toBe(3)
  })

  test("maps not_installed, not_authenticated, and timeout without caching errors", async () => {
    let calls = 0
    const missing = await collectAntigravityUsage({
      runner: async () => {
        calls += 1
        return { exitCode: null, stdout: "", stderr: "", spawnErrorCode: "ENOENT", spawnErrorMessage: "ENOENT" }
      },
    })
    expect(missing.available).toBe(false)
    expect(missing.errorCode).toBe("not_installed")

    const unauth = await collectAntigravityUsage({
      runner: async () => {
        calls += 1
        return { exitCode: 1, stdout: "", stderr: "Error: not signed in" }
      },
    })
    expect(unauth.available).toBe(false)
    expect(unauth.errorCode).toBe("not_authenticated")

    const timedOut = await collectAntigravityUsage({
      runner: async () => {
        calls += 1
        return { exitCode: null, stdout: "", stderr: "", timedOut: true }
      },
    })
    expect(timedOut.available).toBe(false)
    expect(timedOut.errorCode).toBe("timeout")
    expect(calls).toBe(3)
  })

  test("GET /api/usage/antigravity returns structured not_installed when agy binary is missing", async () => {
    process.env.FOURTH_SPARK_AGY_BIN = "/nonexistent-fourth-spark-agy-binary"
    const res = await usageRoutes.request("/antigravity?refresh=1")
    expect(res.status).toBe(200)
    const body = (await res.json()) as { available: boolean; errorCode?: string; groups: unknown[] }
    expect(body.available).toBe(false)
    expect(body.errorCode).toBe("not_installed")
    expect(body.groups).toEqual([])
  })

  test("runAgyUsageCommand runs in dataDir cwd and escalates SIGTERM to SIGKILL on stubborn timeout", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fs-agy-usage-test-"))
    tempDirs.push(dir)
    const cwdCapturePath = join(dir, "cwd.txt")
    const sigtermMarkerPath = join(dir, "got-sigterm.txt")
    const binPath = join(dir, "stubborn-agy.sh")

    writeFileSync(
      binPath,
      [
        "#!/bin/sh",
        `trap 'printf "sigterm-ignored" > "${sigtermMarkerPath}"' TERM`,
        `pwd > "${cwdCapturePath}"`,
        "while :; do",
        "  sleep 1",
        "done",
        "",
      ].join("\n"),
    )
    chmodSync(binPath, 0o755)

    process.env.FOURTH_SPARK_AGY_BIN = binPath
    process.env.FOURTH_SPARK_DATA_DIR = dir

    const t0 = Date.now()
    const result = await collectAntigravityUsage({
      forceRefresh: true,
      timeoutMs: 800,
      runner: (timeoutMs) => runAgyUsageCommand(timeoutMs, { sigkillGraceMs: 200 }),
    })
    const elapsed = Date.now() - t0

    expect(result.available).toBe(false)
    expect(result.errorCode).toBe("timeout")
    expect(elapsed).toBeGreaterThanOrEqual(950)
    expect(elapsed).toBeLessThan(4_000)
    expect(realpathSync((await Bun.file(cwdCapturePath).text()).trim())).toBe(realpathSync(dir))
    expect(await Bun.file(sigtermMarkerPath).text()).toBe("sigterm-ignored")
  })
})
