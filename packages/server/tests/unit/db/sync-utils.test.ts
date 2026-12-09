import { describe, expect, test } from "bun:test"
import { buildSessionUpsert, num, sanitizeForPg, str } from "../../../src/db/sync"

describe("sanitizeForPg", () => {
  test("passes clean strings through", () => {
    expect(sanitizeForPg("hello world")).toBe("hello world")
  })

  test("strips NULL bytes from strings", () => {
    expect(sanitizeForPg("hello\u0000world")).toBe("helloworld")
    expect(sanitizeForPg("\u0000")).toBe("")
  })

  test("strips lone high surrogates", () => {
    // \uD800 without a following low surrogate
    const input = "before\uD800after"
    const result = sanitizeForPg(input) as string
    expect(result).not.toContain("\uD800")
    expect(result).toContain("before")
    expect(result).toContain("after")
  })

  test("preserves valid surrogate pairs (emoji)", () => {
    // 😀 is \uD83D\uDE00 — a valid surrogate pair
    expect(sanitizeForPg("hello 😀")).toBe("hello 😀")
  })

  test("recurses into arrays", () => {
    expect(sanitizeForPg(["a\u0000b", "c"])).toEqual(["ab", "c"])
  })

  test("recurses into objects", () => {
    expect(sanitizeForPg({ key: "val\u0000ue", n: 42 })).toEqual({ key: "value", n: 42 })
  })

  test("recurses into nested structures", () => {
    const input = { a: [{ b: "x\u0000y" }], c: "clean" }
    expect(sanitizeForPg(input)).toEqual({ a: [{ b: "xy" }], c: "clean" })
  })

  test("passes numbers through", () => {
    expect(sanitizeForPg(42)).toBe(42)
  })

  test("passes booleans through", () => {
    expect(sanitizeForPg(true)).toBe(true)
  })

  test("passes null through", () => {
    expect(sanitizeForPg(null)).toBeNull()
  })

  test("passes undefined through", () => {
    expect(sanitizeForPg(undefined)).toBeUndefined()
  })
})

describe("num", () => {
  test("returns number as-is", () => {
    expect(num(42)).toBe(42)
  })

  test("returns fallback for non-number", () => {
    expect(num("not a number")).toBe(0)
    expect(num(null)).toBe(0)
    expect(num(undefined)).toBe(0)
  })

  test("uses custom fallback", () => {
    expect(num("nope", 99)).toBe(99)
  })

  test("clamps negative to 0", () => {
    expect(num(-5)).toBe(0)
  })

  test("returns fallback for NaN", () => {
    expect(num(NaN)).toBe(0)
  })

  test("returns fallback for Infinity", () => {
    expect(num(Infinity)).toBe(0)
    expect(num(-Infinity)).toBe(0)
  })

  test("passes zero through", () => {
    expect(num(0)).toBe(0)
  })
})

describe("str", () => {
  test("returns string as-is", () => {
    expect(str("hello")).toBe("hello")
  })

  test("returns fallback for non-string", () => {
    expect(str(42)).toBe("")
    expect(str(null)).toBe("")
    expect(str(undefined)).toBe("")
    expect(str(true)).toBe("")
  })

  test("uses custom fallback", () => {
    expect(str(null, "default")).toBe("default")
  })

  test("returns empty string as-is", () => {
    expect(str("")).toBe("")
  })
})

describe("buildSessionUpsert (FIX-01 partial metadata preservation)", () => {
  test("omitted fields are excluded from updateSet so existing metadata is never overwritten", () => {
    const { updateSet } = buildSessionUpsert(
      {
        id: "ses-1",
        model: { providerID: "antigravity", modelID: "gemini-4-neon", variant: "high" },
      },
      1_700_000_000_000,
    )
    expect(updateSet).toEqual({
      model: { providerID: "antigravity", modelID: "gemini-4-neon", variant: "high" },
      timeUpdated: 1_700_000_000_000,
    })
    expect("directory" in updateSet).toBe(false)
    expect("tokensInput" in updateSet).toBe(false)
    expect("tokensOutput" in updateSet).toBe(false)
    expect("tokensReasoning" in updateSet).toBe(false)
    expect("tokensCacheRead" in updateSet).toBe(false)
    expect("tokensCacheWrite" in updateSet).toBe(false)
    expect("cost" in updateSet).toBe(false)
    expect("agent" in updateSet).toBe(false)
    expect("parentId" in updateSet).toBe(false)
  })

  test("distinguishes omitted fields, explicit null/empty, and genuine zero values", () => {
    const { updateSet } = buildSessionUpsert(
      {
        id: "ses-1",
        agent: null,
        directory: "",
        cost: 0,
        tokens: { input: 0, output: 120 },
      },
      1_700_000_000_000,
    )
    expect(updateSet).toEqual({
      agent: null,
      directory: null,
      cost: 0,
      tokensInput: 0,
      tokensOutput: 120,
      timeUpdated: 1_700_000_000_000,
    })
    expect("tokensReasoning" in updateSet).toBe(false)
    expect("tokensCacheRead" in updateSet).toBe(false)
    expect("tokensCacheWrite" in updateSet).toBe(false)
    expect("model" in updateSet).toBe(false)
  })

  test("title-only update produces an empty updateSet so manual titles and metadata stay untouched", () => {
    const { insertValues, updateSet } = buildSessionUpsert({ id: "ses-1", title: "Renamed" }, 1_700_000_000_000)
    expect(insertValues.title).toBe("Renamed")
    expect(updateSet).toEqual({})
  })

  test("session list item with explicit time.updated preserves exact timestamp without zeroing tokens", () => {
    const { updateSet } = buildSessionUpsert(
      {
        id: "ses-1",
        title: "Work",
        directory: "/tmp/repo",
        time: { created: 1000, updated: 2000 },
      },
      9999,
    )
    expect(updateSet).toEqual({
      directory: "/tmp/repo",
      timeUpdated: 2000,
    })
  })
})
