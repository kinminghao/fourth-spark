import { describe, expect, test } from "bun:test"
import { assertTestDatabaseName, assertTestDatabaseUrl, truncateAll } from "../../helpers/db"

describe("test DB safety guard", () => {
  test("rejects non-_test database names and URLs", () => {
    expect(() => assertTestDatabaseName("fourth_spark")).toThrow(/non-test database/i)
    expect(() => assertTestDatabaseName("")).toThrow(/non-test database/i)
    expect(() => assertTestDatabaseUrl("postgresql://fourth_spark:fourth_spark@localhost:5460/fourth_spark")).toThrow(
      /non-test database/i,
    )
    expect(assertTestDatabaseUrl("postgresql://fourth_spark:fourth_spark@localhost:5460/fourth_spark_test")).toContain(
      "fourth_spark_test",
    )
  })

  test("truncateAll refuses to execute any TRUNCATE when current_database() is not *_test", async () => {
    let calls = 0
    const fakeProdDb = {
      execute: async () => {
        calls += 1
        return [{ db_name: "fourth_spark" }]
      },
    }
    await expect(truncateAll(fakeProdDb as never)).rejects.toThrow(/non-test database "fourth_spark"/i)
    // Only the SELECT current_database() check ran — ZERO TRUNCATE statements executed!
    expect(calls).toBe(1)
  })

  test("truncateAll proceeds when current_database() ends with _test", async () => {
    let calls = 0
    const fakeTestDb = {
      execute: async () => {
        calls += 1
        return [{ db_name: "fourth_spark_test" }]
      },
    }
    await truncateAll(fakeTestDb as never)
    expect(calls).toBeGreaterThan(1)
  })
})
