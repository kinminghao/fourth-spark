import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { usageRoutes } from "../../../../src/routes/usage"
import {
  type ClaudeKeychainQueryResult,
  type ClaudeStatusCommandOutput,
  clearClaudeCodeUsageCache,
  collectClaudeCodeUsage,
  getClaudeCredentialsFilePath,
  getClaudeKeychainAccountName,
  getClaudeKeychainServiceName,
  normalizeExpiresAtMs,
  parseClaudeCodeUsageResponse,
  parseClaudeStoredCredential,
  readKeychainCredential,
  resolveClaudeSecureConfigDir,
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

  test("aligns Keychain service, account, and credentials file path with Claude CLI rules", () => {
    // Default storage
    expect(resolveClaudeSecureConfigDir({})).toBeUndefined()
    expect(getClaudeKeychainServiceName({})).toBe("Claude Code-credentials")
    expect(getClaudeCredentialsFilePath({}, "/Users/tester")).toBe("/Users/tester/.claude/.credentials.json")

    // Trailing slash is preserved verbatim (NOT trimmed/resolved)
    const dirWithSlash = "/tmp/custom-claude-dir/"
    const dirWithoutSlash = "/tmp/custom-claude-dir"
    const hashWithSlash = createHash("sha256").update(dirWithSlash).digest("hex").slice(0, 8)
    const hashWithoutSlash = createHash("sha256").update(dirWithoutSlash).digest("hex").slice(0, 8)
    expect(hashWithSlash).not.toBe(hashWithoutSlash)
    expect(getClaudeKeychainServiceName({ CLAUDE_CONFIG_DIR: dirWithSlash })).toBe(
      `Claude Code-credentials-${hashWithSlash}`,
    )
    expect(getClaudeKeychainServiceName({ CLAUDE_CONFIG_DIR: dirWithoutSlash })).toBe(
      `Claude Code-credentials-${hashWithoutSlash}`,
    )
    expect(getClaudeCredentialsFilePath({ CLAUDE_CONFIG_DIR: dirWithSlash }, "/Users/tester")).toBe(
      "/tmp/custom-claude-dir/.credentials.json",
    )

    // NFC normalization is applied without trimming
    const nfdDir = "/tmp/cafe\u0301/"
    const nfcDir = nfdDir.normalize("NFC")
    const nfcHash = createHash("sha256").update(nfcDir).digest("hex").slice(0, 8)
    expect(getClaudeKeychainServiceName({ CLAUDE_CONFIG_DIR: nfdDir })).toBe(`Claude Code-credentials-${nfcHash}`)

    // Explicit empty CLAUDE_SECURESTORAGE_CONFIG_DIR="" overrides CLAUDE_CONFIG_DIR to default storage
    const emptyOverrideEnv = { CLAUDE_CONFIG_DIR: dirWithSlash, CLAUDE_SECURESTORAGE_CONFIG_DIR: "" }
    expect(resolveClaudeSecureConfigDir(emptyOverrideEnv)).toBeUndefined()
    expect(getClaudeKeychainServiceName(emptyOverrideEnv)).toBe("Claude Code-credentials")
    expect(getClaudeCredentialsFilePath(emptyOverrideEnv, "/Users/tester")).toBe(
      "/Users/tester/.claude/.credentials.json",
    )

    // Dual-config: non-empty CLAUDE_SECURESTORAGE_CONFIG_DIR overrides CLAUDE_CONFIG_DIR for BOTH keychain and file fallback
    const dualEnv = { CLAUDE_CONFIG_DIR: "/tmp/claude-a", CLAUDE_SECURESTORAGE_CONFIG_DIR: "/tmp/claude-b/" }
    const dualHash = createHash("sha256").update("/tmp/claude-b/").digest("hex").slice(0, 8)
    expect(getClaudeKeychainServiceName(dualEnv)).toBe(`Claude Code-credentials-${dualHash}`)
    expect(getClaudeCredentialsFilePath(dualEnv, "/Users/tester")).toBe("/tmp/claude-b/.credentials.json")

    // Account name prefers USER env
    expect(getClaudeKeychainAccountName({ USER: "alice" }, "bob")).toBe("alice")
    expect(getClaudeKeychainAccountName({}, "bob")).toBe("bob")
  })

  test("readKeychainCredential strictly requires -a <account> and never falls back to account-less query", async () => {
    const callsWithAccountHit: string[][] = []
    const hit = await readKeychainCredential("Claude Code-credentials-12345678", "alice", async (args) => {
      callsWithAccountHit.push(args)
      return {
        exitCode: 0,
        stdout: JSON.stringify({ claudeAiOauth: { accessToken: "tok-alice", expiresAt: 1_900_000_000_000 } }),
      }
    })
    expect(hit?.accessToken).toBe("tok-alice")
    expect(callsWithAccountHit).toEqual([
      ["find-generic-password", "-a", "alice", "-s", "Claude Code-credentials-12345678", "-w"],
    ])

    // When -a <account> misses, MUST NOT retry without -a (prevents cross-account mixing under same service)
    const callsOnMiss: string[][] = []
    const miss = await readKeychainCredential("Claude Code-credentials-12345678", "alice", async (args) => {
      callsOnMiss.push(args)
      return { exitCode: 44, stdout: "" } as ClaudeKeychainQueryResult
    })
    expect(miss).toBeNull()
    expect(callsOnMiss).toEqual([
      ["find-generic-password", "-a", "alice", "-s", "Claude Code-credentials-12345678", "-w"],
    ])

    // When accountName is missing, returns null without querying Keychain
    let invokedWithoutAccount = false
    const noAccount = await readKeychainCredential("Claude Code-credentials-12345678", undefined, async () => {
      invokedWithoutAccount = true
      return { exitCode: 0, stdout: "" }
    })
    expect(noAccount).toBeNull()
    expect(invokedWithoutAccount).toBe(false)
  })

  test("normalizes expiresAt across Unix seconds, milliseconds, 0, negative, and NaN", () => {
    expect(normalizeExpiresAtMs(1_700_000_000)).toBe(1_700_000_000_000)
    expect(normalizeExpiresAtMs(1_700_000_000_000)).toBe(1_700_000_000_000)
    expect(normalizeExpiresAtMs(0)).toBeUndefined()
    expect(normalizeExpiresAtMs(-100)).toBeUndefined()
    expect(normalizeExpiresAtMs(Number.NaN)).toBeUndefined()
    expect(normalizeExpiresAtMs(Number.POSITIVE_INFINITY)).toBeUndefined()
    expect(normalizeExpiresAtMs("1700000000")).toBeUndefined()
  })

  test("parses local claudeAiOauth credentials JSON safely including Unix-seconds expiresAt", () => {
    const parsedMs = parseClaudeStoredCredential(
      JSON.stringify({
        claudeAiOauth: {
          accessToken: "secret-access-token",
          expiresAt: 1_900_000_000_000,
          subscriptionType: "pro",
        },
      }),
    )
    expect(parsedMs).toEqual({
      accessToken: "secret-access-token",
      expiresAt: 1_900_000_000_000,
      subscriptionType: "pro",
    })

    const parsedSec = parseClaudeStoredCredential(
      JSON.stringify({
        claudeAiOauth: {
          accessToken: "sec-token",
          expiresAt: 1_900_000_000,
        },
      }),
    )
    expect(parsedSec).toEqual({
      accessToken: "sec-token",
      expiresAt: 1_900_000_000_000,
    })

    const parsedZero = parseClaudeStoredCredential(
      JSON.stringify({
        claudeAiOauth: {
          accessToken: "no-expiry-token",
          expiresAt: 0,
        },
      }),
    )
    expect(parsedZero).toEqual({ accessToken: "no-expiry-token" })

    expect(parseClaudeStoredCredential("invalid")).toBeNull()
    expect(parseClaudeStoredCredential(JSON.stringify({ other: {} }))).toBeNull()
  })

  test("handles Unix-seconds expiresAt and 0/NaN expiresAt accurately during collection", async () => {
    const nowMs = 1_700_000_000_000
    const statusRunner = async (): Promise<ClaudeStatusCommandOutput> => ({
      exitCode: 0,
      stdout: LOGGED_IN_STATUS,
      stderr: "",
    })

    // Expired in Unix seconds (< nowMs / 1000)
    const expiredSec = await collectClaudeCodeUsage({
      now: () => nowMs,
      statusRunner,
      credentialReader: async () => ({ accessToken: "tok", expiresAt: Math.floor(nowMs / 1000) - 10 }),
    })
    expect(expiredSec.available).toBe(false)
    expect(expiredSec.errorCode).toBe("token_expired")

    // Valid in Unix seconds (> nowMs / 1000)
    const validSec = await collectClaudeCodeUsage({
      now: () => nowMs,
      forceRefresh: true,
      statusRunner,
      credentialReader: async () => ({ accessToken: "tok", expiresAt: Math.floor(nowMs / 1000) + 60 }),
      usageFetcher: async () => ({ ok: true, status: 200, body: FULL_USAGE_PAYLOAD }),
    })
    expect(validSec.available).toBe(true)

    // expiresAt = 0 or NaN is treated as unset (not expired)
    const zeroExpiry = await collectClaudeCodeUsage({
      now: () => nowMs,
      forceRefresh: true,
      statusRunner,
      credentialReader: async () => ({ accessToken: "tok", expiresAt: 0 }),
      usageFetcher: async () => ({ ok: true, status: 200, body: FULL_USAGE_PAYLOAD }),
    })
    expect(zeroExpiry.available).toBe(true)

    const nanExpiry = await collectClaudeCodeUsage({
      now: () => nowMs,
      forceRefresh: true,
      statusRunner,
      credentialReader: async () => ({ accessToken: "tok", expiresAt: Number.NaN }),
      usageFetcher: async () => ({ ok: true, status: 200, body: FULL_USAGE_PAYLOAD }),
    })
    expect(nanExpiry.available).toBe(true)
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

  test("prevents stale inflight response from overwriting newer forceRefresh cache", async () => {
    const nowMs = 100_000
    let resolveSlow!: () => void
    const slowGate = new Promise<void>((resolve) => {
      resolveSlow = resolve
    })

    const statusRunner = async (): Promise<ClaudeStatusCommandOutput> => ({
      exitCode: 0,
      stdout: LOGGED_IN_STATUS,
      stderr: "",
    })
    const credentialReader = async () => ({ accessToken: "valid-token", expiresAt: nowMs + 3_600_000 })

    // 1. Start slow initial request (returns 90% used -> 10% remaining)
    const slowPromise = collectClaudeCodeUsage({
      now: () => nowMs,
      statusRunner,
      credentialReader,
      usageFetcher: async () => {
        await slowGate
        return { ok: true, status: 200, body: { five_hour: { utilization: 90 } } }
      },
    })

    // 2. Start fast forceRefresh request (returns 20% used -> 80% remaining)
    const fastResult = await collectClaudeCodeUsage({
      now: () => nowMs + 100,
      forceRefresh: true,
      statusRunner,
      credentialReader,
      usageFetcher: async () => ({ ok: true, status: 200, body: { five_hour: { utilization: 20 } } }),
    })
    expect(fastResult.groups[0].buckets[0].remainingPercent).toBe(80)

    // 3. Let the older slow request finish after forceRefresh
    resolveSlow()
    const slowResult = await slowPromise
    expect(slowResult.groups[0].buckets[0].remainingPercent).toBe(10)

    // 4. Subsequent cached read MUST still return the newer forceRefresh data (80%, not 10%)
    const cachedAfter = await collectClaudeCodeUsage({
      now: () => nowMs + 200,
      ttlMs: 30_000,
      statusRunner: async () => {
        throw new Error("should hit cache")
      },
    })
    expect(cachedAfter.groups[0].buckets[0].remainingPercent).toBe(80)
  })

  test("clears cached success when latest request confirms auth/install invalidation", async () => {
    const nowMs = 1_700_000_000_000
    const statusOk = async (): Promise<ClaudeStatusCommandOutput> => ({
      exitCode: 0,
      stdout: LOGGED_IN_STATUS,
      stderr: "",
    })
    const credOk = async () => ({ accessToken: "valid-token", expiresAt: nowMs + 3_600_000 })
    const usageOk = async () => ({ ok: true, status: 200, body: FULL_USAGE_PAYLOAD })

    const invalidationCases: Array<{
      name: string
      expectedCode: string
      opts: Parameters<typeof collectClaudeCodeUsage>[0]
    }> = [
      {
        name: "not_authenticated",
        expectedCode: "not_authenticated",
        opts: {
          statusRunner: async () => ({
            exitCode: 1,
            stdout: JSON.stringify({ loggedIn: false, authMethod: "none" }),
            stderr: "",
          }),
        },
      },
      {
        name: "token_expired",
        expectedCode: "token_expired",
        opts: {
          statusRunner: statusOk,
          credentialReader: async () => ({ accessToken: "old", expiresAt: nowMs - 1000 }),
        },
      },
      {
        name: "unsupported_auth",
        expectedCode: "unsupported_auth",
        opts: {
          statusRunner: async () => ({
            exitCode: 0,
            stdout: JSON.stringify({ loggedIn: true, authMethod: "api_key" }),
            stderr: "",
          }),
        },
      },
      {
        name: "not_installed",
        expectedCode: "not_installed",
        opts: {
          statusRunner: async () => ({
            exitCode: null,
            stdout: "",
            stderr: "",
            spawnErrorCode: "ENOENT",
            spawnErrorMessage: "ENOENT",
          }),
        },
      },
    ]

    for (const c of invalidationCases) {
      clearClaudeCodeUsageCache()
      // 1. Seed valid cache
      const initial = await collectClaudeCodeUsage({
        now: () => nowMs,
        statusRunner: statusOk,
        credentialReader: credOk,
        usageFetcher: usageOk,
      })
      expect(initial.available).toBe(true)

      // 2. Force refresh observes terminal invalidation -> must clear cache
      const invalidated = await collectClaudeCodeUsage({
        now: () => nowMs + 1000,
        forceRefresh: true,
        ...c.opts,
      })
      expect(invalidated.available).toBe(false)
      expect(invalidated.errorCode).toBe(c.expectedCode)

      // 3. Subsequent normal request within TTL MUST NOT return stale cached success
      let rechecked = 0
      const followUp = await collectClaudeCodeUsage({
        now: () => nowMs + 2000,
        ttlMs: 30_000,
        statusRunner: async () => {
          rechecked += 1
          return { exitCode: 1, stdout: JSON.stringify({ loggedIn: false, authMethod: "none" }), stderr: "" }
        },
      })
      expect(rechecked).toBe(1)
      expect(followUp.available).toBe(false)
    }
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

  test("hard-times out hanging claude CLI subprocess without waiting for pipe EOF", async () => {
    const scriptPath = `/tmp/fourth-spark-hang-claude-${process.pid}.sh`
    await Bun.write(scriptPath, "#!/bin/sh\nsleep 10 &\nwait\n")
    const chmod = Bun.spawnSync(["chmod", "+x", scriptPath])
    expect(chmod.exitCode).toBe(0)
    process.env.FOURTH_SPARK_CLAUDE_BIN = scriptPath
    const started = Date.now()
    try {
      const res = await collectClaudeCodeUsage({ forceRefresh: true, timeoutMs: 120 })
      const elapsed = Date.now() - started
      expect(res.available).toBe(false)
      expect(res.errorCode).toBe("timeout")
      expect(elapsed).toBeLessThan(2000)
    } finally {
      try {
        await Bun.file(scriptPath).delete()
      } catch {}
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
