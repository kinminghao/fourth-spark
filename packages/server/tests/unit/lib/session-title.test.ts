import { describe, expect, test } from "bun:test"
import { deriveSessionTitle, MAX_SESSION_TITLE_LENGTH } from "../../../src/lib/session-title"

describe("deriveSessionTitle", () => {
  test("returns an empty string for blank input", () => {
    expect(deriveSessionTitle("   \n\t  ")).toBe("")
  })

  test("collapses whitespace and newlines", () => {
    expect(deriveSessionTitle("  first\n\n line\twith   spaces  ")).toBe("first line with spaces")
  })

  test("keeps short titles unchanged", () => {
    expect(deriveSessionTitle("你好，帮我看看当前项目")).toBe("你好，帮我看看当前项目")
  })

  test("truncates long titles with an ellipsis", () => {
    const title = deriveSessionTitle("a".repeat(MAX_SESSION_TITLE_LENGTH + 10))
    expect(title).toHaveLength(MAX_SESSION_TITLE_LENGTH)
    expect(title.endsWith("…")).toBe(true)
  })
})
