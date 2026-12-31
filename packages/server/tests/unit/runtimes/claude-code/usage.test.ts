import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { resolve } from "node:path"
import { usageRoutes } from "../../../../src/routes/usage"
import {
  type ClaudeStatusCommandOutput,
  clearClaudeCodeUsageCache,
  collectClaudeCodeUsage,
  getClaudeCredentialsFilePath,
  getClaudeKeychainServiceName,
  parseClaudeCodeUsageResponse,
  parseClaudeStoredCredential,
} from "../../../../src/runtimes/claude-code/usage"

const LOGGED_IN_STATUS = JSON.stringify({
  loggedIn: true,
  authMethod: "claude.ai",
  email: "dev@example.com",
  orgName: "Acme Org",
  subscriptionType: "max",
})

const FULL_USAGE_PAYLOAD = {
  five_hour: { utilization: 32.4, resets_at: "2026-12-31T18:00:00Z" },
  seven_day: { utilization: 64.7, resets_at: "2027-01-05T00:00:00Z" },
  seven_day_sonnet: { utilization: 20, resets_at: "2027-01-05T00:00:00Z" },
  seven_day_opus: { utilization: 55.2, resets_at: "2027-01-05T00:00:00Z" },
  seven_day_oauth_apps: { utilization: 10, resets_at: "2027-01-05T00:00:00Z" },
  limits: [
    {
      kind: "weekly_scoped",
      percent: 42.6,
      resets_at: "2027-01-06T00:00:00Z",
      scope: { model: { display_name: "Claude Opus 4.5" } },
    },
    {
      kind: "other_kind",
      percent: 99,
      scope: { model: { display_name: "Ignored" } },
    },
  ],
  extra_usage: {
    is_enabled: true,
    monthly_limit: 5000,
    used_credits: 1250,
    utilization: 25,
    currency: "USD",
  },
}

describe("Claude Code /usage parser and collector", () => {
  const originalBin = process.env.FOURTH_SPARK_CLAUDE_BIN

  beforeEach(() => {
    clearClaudeCodeUsageCache()
  })

  afterEach(() => {
    clearClaudeCodeUsageCache()
    if (originalBin === undefined) {
      delete process.env.FOURTH_SPARK_CLAUDE_BIN
    } else {
      process.env.FOURTH_SPARK_CLAUDE_BIN = originalBin
    }
  })

  test("computes Keychain service name and credentials file path with and without custom config dir", () => {
    expect(getClaudeKeychainServiceName({}, "/Users/tester")).toBe("Claude Code-credentials")
    expect(getClaudeCredentialsFilePath({}, "/Users/tester")).toBe("/Users/tester/.claude/.credentials.json")

    const customDir = "/tmp/custom-claude-dir/"
    const normalized = resolve(customDir)
    const expectedHash = createHash("sha256").update(normalized).digest("hex").slice(0, 8)
    expect(getClaudeKeychainServiceName({ CLAUDE_CONFIG_DIR: customDir }, "/Users/tester")).toBe(
      `Claude Code-credentials-${expectedHash}`,
    )
    expect(getClaudeCredentialsFilePath({ CLAUDE_CONFIG_DIR: customDir }, "/Users/tester")).toBe(
      `${normalized}/.credentials.json`,
    )

    const secureDir = "~/secure-claude"
    const normalizedSecure = resolve("/Users/tester/secure-claude")
    const expectedSecureHash = createHash("sha256").update(normalizedSecure).digest("hex").slice(0, 8)
    expect(
      getClaudeKeychainServiceName(
        { CLAUDE_CONFIG_DIR: customDir, CLAUDE_SECURESTORAGE_CONFIG_DIR: secureDir },
        "/Users/tester",
      ),
    ).toBe(`Claude Code-credentials-${expectedSecureHash}`)
  })

  test("parses local claudeAiOauth credentials JSON safely", () => {
    const parsed = parseClaudeStoredCredential(
      JSON.stringify({
        claudeAiOauth: {
          accessToken: "secret-access-token",
          expiresAt: 1_900_000_000_000,
          subscriptionType: "pro",
        },
      }),
    )
    expect(parsed).toEqual({
      accessToken: "secret-access-token",
      expiresAt: 1_900_000_000_000,
      subscriptionType: "pro",
    })
    expect(parseClaudeStoredCredential("invalid")).toBeNull()
    expect(parseClaudeStoredCredential(JSON.stringify({ other: {} }))).toBeNull()
  })

  test("parses full Anthropic OAuth usage payload including scoped limits and extra_usage", () => {
    const result = parseClaudeCodeUsageResponse(
      FULL_USAGE_PAYLOAD,
      { email: "dev@example.com", orgName: "Acme Org", subscriptionType: "max", authMethod: "claude.ai" },
      1_700_000_000_000,
    )

    expect(result.available).toBe(true)
    expect(result.fetchedAt).toBe(1_700_000_000_000)
    expect(result.email).toBe("dev@example.com")
    expect(result.orgName).toBe("Acme Org")
    expect(result.subscriptionType).toBe("max")
    expect(result.authMethod).toBe("claude.ai")
    expect(result.groups).toHaveLength(2)

    expect(result.groups[0].name).toBe("Claude 订阅额度")
    expect(result.groups[0].buckets).toEqual([
      {
        id: "five_hour",
        name: "5 小时窗口",
        window: "5h",
        remainingFraction: 0.68,
        remainingPercent: 68,
        usedPercent: 32,
        resetTime: "2026-12-31T18:00:00.000Z",
      },
      {
        id: "seven_day",
        name: "每周窗口",
        window: "7d",
        remainingFraction: 0.35,
        remainingPercent: 35,
        usedPercent: 65,
        resetTime: "2027-01-05T00:00:00.000Z",
      },
      {
        id: "seven_day_oauth_apps",
        name: "OAuth 应用（7 天）",
        window: "seven_day_oauth_apps",
        remainingFraction: 0.9,
        remainingPercent: 90,
        usedPercent: 10,
        resetTime: "2027-01-05T00:00:00.000Z",
      },
    ])

    expect(result.groups[1].name).toBe("模型专属窗口")
    expect(result.groups[1].buckets).toHaveLength(3)
    expect(result.groups[1].buckets[0]).toMatchObject({
      id: "seven_day_sonnet",
      remainingPercent: 80,
      usedPercent: 20,
    })
    expect(result.groups[1].buckets[1]).toMatchObject({
      id: "seven_day_opus",
      remainingPercent: 45,
      usedPercent: 55,
    })
    expect(result.groups[1].buckets[2]).toMatchObject({
      name: "Claude Opus 4.5（7 天）",
      remainingPercent: 57,
      usedPercent: 43,
      resetTime: "2027-01-06T00:00:00.000Z",
    })

    expect(result.extraUsage).toEqual({
      isEnabled: true,
      monthlyLimit: 5000,
      usedCredits: 1250,
      utilization: 25,
      currency: "USD",
    })
  })

  test("maps all error codes cleanly without leaking credentials", async () => {
    const now = () => 1_700_000_000_000
    const secretToken = "sk-ant-oat01-super-secret-token"

    // not_installed
    const notInstalled = await collectClaudeCodeUsage({
      now,
      statusRunner: async () => ({
        exitCode: null,
        stdout: "",
        stderr: "",
        spawnErrorCode: "ENOENT",
        spawnErrorMessage: "ENOENT",
      }),
    })
    expect(notInstalled.available).toBe(false)
    expect(notInstalled.errorCode).toBe("not_installed")

    // timeout on auth status
    const statusTimeout = await collectClaudeCodeUsage({
      now,
      statusRunner: async () => ({ exitCode: null, stdout: "", stderr: "", timedOut: true }),
    })
    expect(statusTimeout.available).toBe(false)
    expect(statusTimeout.errorCode).toBe("timeout")

    // not_authenticated even when exitCode === 1 with JSON payload
    const notAuth = await collectClaudeCodeUsage({
      now,
      statusRunner: async () => ({
        exitCode: 1,
        stdout: JSON.stringify({ loggedIn: false, authMethod: "none" }),
        stderr: "",
      }),
    })
    expect(notAuth.available).toBe(false)
    expect(notAuth.errorCode).toBe("not_authenticated")

    // unsupported_auth (e.g. api_key)
    const unsupported = await collectClaudeCodeUsage({
      now,
      statusRunner: async () => ({
        exitCode: 0,
        stdout: JSON.stringify({ loggedIn: true, authMethod: "api_key" }),
        stderr: "",
      }),
    })
    expect(unsupported.available).toBe(false)
    expect(unsupported.errorCode).toBe("unsupported_auth")
    expect(unsupported.authMethod).toBe("api_key")

    // missing credential -> not_authenticated
    const missingCred = await collectClaudeCodeUsage({
      now,
      statusRunner: async () => ({ exitCode: 0, stdout: LOGGED_IN_STATUS, stderr: "" }),
      credentialReader: async () => null,
    })
    expect(missingCred.available).toBe(false)
    expect(missingCred.errorCode).toBe("not_authenticated")
    expect(missingCred.email).toBe("dev@example.com")

    // token_expired
    const expired = await collectClaudeCodeUsage({
      now,
      statusRunner: async () => ({ exitCode: 0, stdout: LOGGED_IN_STATUS, stderr: "" }),
      credentialReader: async () => ({ accessToken: secretToken, expiresAt: now() - 1000 }),
    })
    expect(expired.available).toBe(false)
    expect(expired.errorCode).toBe("token_expired")
    expect(expired.error).not.toContain(secretToken)

    // HTTP 401 -> not_authenticated
    const api401 = await collectClaudeCodeUsage({
      now,
      statusRunner: async () => ({ exitCode: 0, stdout: LOGGED_IN_STATUS, stderr: "" }),
      credentialReader: async () => ({ accessToken: secretToken, expiresAt: now() + 60_000 }),
      usageFetcher: async () => ({ ok: false, status: 401 }),
    })
    expect(api401.available).toBe(false)
    expect(api401.errorCode).toBe("not_authenticated")
    expect(api401.error).not.toContain(secretToken)

    // HTTP 429 -> rate_limited
    const api429 = await collectClaudeCodeUsage({
      now,
      statusRunner: async () => ({ exitCode: 0, stdout: LOGGED_IN_STATUS, stderr: "" }),
      credentialReader: async () => ({ accessToken: secretToken, expiresAt: now() + 60_000 }),
      usageFetcher: async () => ({ ok: false, status: 429 }),
    })
    expect(api429.available).toBe(false)
    expect(api429.errorCode).toBe("rate_limited")

    // API timeout
    const apiTimeout = await collectClaudeCodeUsage({
      now,
      statusRunner: async () => ({ exitCode: 0, stdout: LOGGED_IN_STATUS, stderr: "" }),
      credentialReader: async () => ({ accessToken: secretToken, expiresAt: now() + 60_000 }),
      usageFetcher: async () => ({ ok: false, status: 0, timedOut: true }),
    })
    expect(apiTimeout.available).toBe(false)
    expect(apiTimeout.errorCode).toBe("timeout")

    // HTTP 500 -> command_failed
    const api500 = await collectClaudeCodeUsage({
      now,
      statusRunner: async () => ({ exitCode: 0, stdout: LOGGED_IN_STATUS, stderr: "" }),
      credentialReader: async () => ({ accessToken: secretToken, expiresAt: now() + 60_000 }),
      usageFetcher: async () => ({ ok: false, status: 500 }),
    })
    expect(api500.available).toBe(false)
    expect(api500.errorCode).toBe("command_failed")
    expect(api500.error).not.toContain(secretToken)

    // parse_failed on invalid body
    const parseFailed = await collectClaudeCodeUsage({
      now,
      statusRunner: async () => ({ exitCode: 0, stdout: LOGGED_IN_STATUS, stderr: "" }),
      credentialReader: async () => ({ accessToken: secretToken, expiresAt: now() + 60_000 }),
      usageFetcher: async () => ({ ok: true, status: 200, body: {} }),
    })
    expect(parseFailed.available).toBe(false)
    expect(parseFailed.errorCode).toBe("parse_failed")
  })

  test("caches successful results, supports forceRefresh, and deduplicates inflight calls", async () => {
    let statusCalls = 0
    let fetchCalls = 0
    let currentTime = 50_000

    const statusRunner = async (): Promise<ClaudeStatusCommandOutput> => {
      statusCalls += 1
      await Bun.sleep(10)
      return { exitCode: 0, stdout: LOGGED_IN_STATUS, stderr: "" }
    }
    const credentialReader = async () => ({ accessToken: "valid-token", expiresAt: currentTime + 3_600_000 })
    const usageFetcher = async () => {
      fetchCalls += 1
      return { ok: true, status: 200, body: FULL_USAGE_PAYLOAD }
    }

    // Concurrent calls share a single inflight execution
    const [a, b] = await Promise.all([
      collectClaudeCodeUsage({ statusRunner, credentialReader, usageFetcher, now: () => currentTime }),
      collectClaudeCodeUsage({ statusRunner, credentialReader, usageFetcher, now: () => currentTime }),
    ])
    expect(statusCalls).toBe(1)
    expect(fetchCalls).toBe(1)
    expect(a.available).toBe(true)
    expect(b.available).toBe(true)

    // Within TTL hits cache
    currentTime += 10_000
    const cached = await collectClaudeCodeUsage({
      statusRunner,
      credentialReader,
      usageFetcher,
      now: () => currentTime,
      ttlMs: 30_000,
    })
    expect(statusCalls).toBe(1)
    expect(fetchCalls).toBe(1)
    expect(cached.groups).toHaveLength(2)

    // forceRefresh skips cache
    const refreshed = await collectClaudeCodeUsage({
      statusRunner,
      credentialReader,
      usageFetcher,
      now: () => currentTime,
      ttlMs: 30_000,
      forceRefresh: true,
    })
    expect(statusCalls).toBe(2)
    expect(fetchCalls).toBe(2)
    expect(refreshed.available).toBe(true)

    // TTL expiry refetches
    currentTime += 31_000
    await collectClaudeCodeUsage({
      statusRunner,
      credentialReader,
      usageFetcher,
      now: () => currentTime,
      ttlMs: 30_000,
    })
    expect(statusCalls).toBe(3)
    expect(fetchCalls).toBe(3)
  })

  test("does not cache error results", async () => {
    let calls = 0
    const statusRunner = async (): Promise<ClaudeStatusCommandOutput> => {
      calls += 1
      return { exitCode: 1, stdout: JSON.stringify({ loggedIn: false, authMethod: "none" }), stderr: "" }
    }

    await collectClaudeCodeUsage({ statusRunner })
    await collectClaudeCodeUsage({ statusRunner })
    expect(calls).toBe(2)
  })

  test("default usage fetcher sends required Anthropic OAuth headers without leaking token", async () => {
    const originalFetch = globalThis.fetch
    let capturedUrl = ""
    let capturedHeaders: Record<string, string> = {}
    const secretToken = "sk-ant-oat01-header-check"

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      capturedUrl = String(input)
      const h = new Headers(init?.headers)
      capturedHeaders = Object.fromEntries(h.entries())
      return new Response(JSON.stringify(FULL_USAGE_PAYLOAD), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })
    }) as typeof fetch

    try {
      const result = await collectClaudeCodeUsage({
        forceRefresh: true,
        statusRunner: async () => ({ exitCode: 0, stdout: LOGGED_IN_STATUS, stderr: "" }),
        credentialReader: async () => ({ accessToken: secretToken, expiresAt: Date.now() + 60_000 }),
      })

      expect(result.available).toBe(true)
      expect(capturedUrl).toBe("https://api.anthropic.com/api/oauth/usage")
      expect(capturedHeaders.authorization).toBe(`Bearer ${secretToken}`)
      expect(capturedHeaders["anthropic-beta"]).toBe("oauth-2025-04-20")
      expect(capturedHeaders["content-type"]).toBe("application/json")
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  test("GET /api/usage/claude-code returns structured not_installed when claude binary is missing", async () => {
    process.env.FOURTH_SPARK_CLAUDE_BIN = "/nonexistent-fourth-spark-claude-binary"
    const res = await usageRoutes.request("/claude-code?refresh=1")
    expect(res.status).toBe(200)
    const body = (await res.json()) as { available: boolean; errorCode?: string; groups: unknown[] }
    expect(body.available).toBe(false)
    expect(body.errorCode).toBe("not_installed")
    expect(body.groups).toEqual([])
  })
})
