import { describe, expect, test } from "bun:test"
import {
  ALL_SEARCH_CATEGORIES,
  computeRecencyBonus,
  escapeLikePattern,
  extractSnippet,
  parseSearchScopes,
  parseSearchTokens,
  scoreFilePath,
  scoreTextMatch,
  shouldSearchFullText,
} from "../../../src/lib/search-service"

describe("parseSearchTokens", () => {
  test("returns empty tokens for blank input", () => {
    expect(parseSearchTokens("")).toEqual({ raw: "", tokens: [], numberHint: null })
    expect(parseSearchTokens("   ")).toEqual({ raw: "", tokens: [], numberHint: null })
  })

  test("splits, lowercases, dedupes tokens and extracts #number hint", () => {
    expect(parseSearchTokens("  Fix  #42   Sidebar fix ")).toEqual({
      raw: "Fix  #42   Sidebar fix",
      tokens: ["fix", "#42", "sidebar"],
      numberHint: 42,
    })
  })

  test("extracts bare numeric token as numberHint and caps token count", () => {
    const parsed = parseSearchTokens("108 a b c d e f g h i j")
    expect(parsed.numberHint).toBe(108)
    expect(parsed.tokens).toHaveLength(8)
  })
})

describe("parseSearchScopes", () => {
  test("defaults to all categories when omitted, all, or invalid", () => {
    expect(parseSearchScopes(undefined).size).toBe(ALL_SEARCH_CATEGORIES.length)
    expect(parseSearchScopes("all").size).toBe(ALL_SEARCH_CATEGORIES.length)
    expect(parseSearchScopes("unknown").size).toBe(ALL_SEARCH_CATEGORIES.length)
  })

  test("parses comma-separated subset of categories", () => {
    const scopes = parseSearchScopes("issues, pulls, invalid")
    expect([...scopes].sort()).toEqual(["issues", "pulls"])
  })
})

describe("escapeLikePattern", () => {
  test("escapes backslashes, percent signs, and underscores", () => {
    expect(escapeLikePattern("a_b%c\\d")).toBe("a\\_b\\%c\\\\d")
  })
})

describe("extractSnippet", () => {
  test("returns undefined when text is empty or token does not match", () => {
    expect(extractSnippet(null, ["auth"])).toBeUndefined()
    expect(extractSnippet("hello world", ["missing"])).toBeUndefined()
  })

  test("extracts normalized excerpt centered around matched token", () => {
    const longText = `${"prefix ".repeat(15)}important auth middleware bug${" suffix".repeat(15)}`
    const snippet = extractSnippet(longText, ["auth"], 60)
    expect(snippet).toBeDefined()
    expect(snippet).toContain("auth middleware")
    expect(snippet?.startsWith("…")).toBe(true)
    expect(snippet?.endsWith("…")).toBe(true)
  })

  test("returns truncated prefix when tokens list is empty", () => {
    const snippet = extractSnippet("line1\n\nline2   line3", [], 12)
    expect(snippet).toBe("line1 line2…")
  })
})

describe("computeRecencyBonus", () => {
  test("decays bonus smoothly by age", () => {
    const now = 1_700_000_000_000
    expect(computeRecencyBonus(now - 1000, now)).toBe(10)
    expect(computeRecencyBonus(now - 3 * 86_400_000, now)).toBe(6)
    expect(computeRecencyBonus(now - 14 * 86_400_000, now)).toBe(3)
    expect(computeRecencyBonus(now - 60 * 86_400_000, now)).toBe(0)
  })
})

describe("scoreTextMatch", () => {
  test("ranks exact issue number higher than body match", () => {
    const now = 1_700_000_000_000
    const byNumber = scoreTextMatch("Fix sidebar layout", ["#42"], {
      number: 42,
      numberHint: 42,
      updatedAt: now,
      nowMs: now,
    })
    const byBody = scoreTextMatch("Unrelated title", ["#42"], {
      number: 99,
      numberHint: 42,
      body: "References #42 in body",
      updatedAt: now,
      nowMs: now,
    })

    expect(byNumber.matchSource).toBe("number")
    expect(byBody.matchSource).toBe("body")
    expect(byNumber.score).toBeGreaterThan(byBody.score)
  })

  test("ranks title prefix above title substring above secondary meta", () => {
    const now = 1_700_000_000_000
    const prefix = scoreTextMatch("auth token refresh", ["auth"], { updatedAt: now, nowMs: now })
    const substr = scoreTextMatch("fix auth token refresh", ["auth"], { updatedAt: now, nowMs: now })
    const metaOnly = scoreTextMatch("fix login", ["auth"], { secondary: "label:auth", updatedAt: now, nowMs: now })

    expect(prefix.score).toBeGreaterThan(substr.score)
    expect(substr.score).toBeGreaterThan(metaOnly.score)
  })
})

describe("shouldSearchFullText", () => {
  test("skips empty queries and single ASCII chars in global mode", () => {
    expect(shouldSearchFullText(parseSearchTokens(""), false)).toBe(false)
    expect(shouldSearchFullText(parseSearchTokens("a"), false)).toBe(false)
    expect(shouldSearchFullText(parseSearchTokens("ab"), false)).toBe(true)
  })

  test("allows single CJK character or explicit scope", () => {
    expect(shouldSearchFullText(parseSearchTokens("锁"), false)).toBe(true)
    expect(shouldSearchFullText(parseSearchTokens("a"), true)).toBe(true)
  })
})

describe("scoreFilePath", () => {
  test("ranks exact filename > prefix > path substring and supports initials", () => {
    const exact = scoreFilePath("packages/web/src/components/CommandPalette.tsx", "fourth-spark", [
      "commandpalette.tsx",
    ])
    const prefix = scoreFilePath("packages/web/src/components/CommandPalette.tsx", "fourth-spark", ["command"])
    const dirMatch = scoreFilePath("packages/web/src/command/helper.ts", "fourth-spark", ["command"])
    const initials = scoreFilePath("packages/web/src/components/CommandPalette.tsx", "fourth-spark", ["cp"])
    const miss = scoreFilePath("packages/web/src/App.tsx", "fourth-spark", ["nonexistent"])

    expect(exact).not.toBeNull()
    expect(prefix).not.toBeNull()
    expect(dirMatch).not.toBeNull()
    expect(initials).not.toBeNull()
    expect(miss).toBeNull()
    if (exact === null || prefix === null || dirMatch === null) {
      throw new Error("Expected file path scores to be non-null")
    }
    expect(exact).toBeGreaterThan(prefix)
    expect(prefix).toBeGreaterThan(dirMatch)
  })
})
