import { describe, expect, test } from "bun:test"
import { sortCrossRepoSessions } from "../../../src/routes/run"

describe("sortCrossRepoSessions", () => {
  test("pins come first ordered by pinnedAt desc, then updatedAt desc", () => {
    const sorted = sortCrossRepoSessions([
      { id: "s1", time: { updated: 100 } },
      { id: "s2", pinnedAt: 50, time: { updated: 10 } },
      { id: "s3", time: { updated: 300 } },
      { id: "s4", pinnedAt: 80, time: { updated: 5 } },
      { id: "s5", time: { created: 200 } },
    ])

    expect(sorted.map((s) => s.id)).toEqual(["s4", "s2", "s3", "s5", "s1"])
  })
})
