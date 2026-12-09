import { describe, expect, test } from "bun:test"
import { clipDiffOutput, countDiffStats } from "../../../src/routes/sessions/files"

describe("session diff helpers", () => {
  test("countDiffStats ignores unified diff file headers and counts additions/deletions accurately", () => {
    const diff = [
      "diff --git a/src/a.ts b/src/a.ts",
      "index 1111111..2222222 100644",
      "--- a/src/a.ts",
      "+++ b/src/a.ts",
      "@@ -1,3 +1,4 @@",
      " const a = 1",
      "-const b = 2",
      "+const b = 3",
      "+const c = 4",
    ].join("\n")

    expect(countDiffStats(diff)).toEqual({ additions: 2, deletions: 1 })
  })

  test("clipDiffOutput truncates by line limit or byte limit", () => {
    const manyLines = Array.from({ length: 10 }, (_, i) => `+line ${i}`).join("\n")
    const clippedLines = clipDiffOutput(manyLines, 4, 10_000)
    expect(clippedLines.truncated).toBe(true)
    expect(clippedLines.text.split("\n")).toHaveLength(4)

    const longText = "a".repeat(200)
    const clippedBytes = clipDiffOutput(longText, 100, 50)
    expect(clippedBytes.truncated).toBe(true)
    expect(Buffer.byteLength(clippedBytes.text, "utf8")).toBeLessThanOrEqual(50)

    const shortResult = clipDiffOutput("+ok", 10, 100)
    expect(shortResult).toEqual({ text: "+ok", truncated: false })
  })
})
