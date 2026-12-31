import { afterEach, describe, expect, test } from "bun:test"
import { closeDb, db, getCurrentDbUrl, getDb, initDb, isDbInitialized } from "../../../src/db/index"

const originalDatabaseUrl = process.env.DATABASE_URL

afterEach(async () => {
  await closeDb()
  if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL
  else process.env.DATABASE_URL = originalDatabaseUrl
})

describe("db/index lazy Proxy and initDb/closeDb", () => {
  test("does not initialize on closeDb reset and ignores thenable probe", async () => {
    await closeDb()
    expect(isDbInitialized()).toBe(false)
    expect(getCurrentDbUrl()).toBeNull()

    // Returning `db` from an async function probes `.then` — must NOT trigger init
    expect((db as unknown as { then?: unknown }).then).toBeUndefined()
    expect(isDbInitialized()).toBe(false)
  })

  test("lazily reads process.env.DATABASE_URL on first Proxy property access", async () => {
    await closeDb()
    process.env.DATABASE_URL = "postgresql://fourth_spark@127.0.0.1:5991/lazy_test"

    // Accessing a method via the Proxy initializes using the current env var
    expect(typeof db.select).toBe("function")
    expect(isDbInitialized()).toBe(true)
    expect(getCurrentDbUrl()).toBe("postgresql://fourth_spark@127.0.0.1:5991/lazy_test")
  })

  test("initDb explicitly binds URL and closeDb cleanly resets state", async () => {
    const urlA = "postgresql://fourth_spark@127.0.0.1:5992/db_a"
    const urlB = "postgresql://fourth_spark@127.0.0.1:5993/db_b"

    const first = initDb(urlA)
    expect(isDbInitialized()).toBe(true)
    expect(getCurrentDbUrl()).toBe(urlA)
    expect(getDb()).toBe(first)

    // Re-calling with same URL reuses instance
    expect(initDb(urlA)).toBe(first)

    // Switching URL replaces pool
    const second = initDb(urlB)
    expect(second).not.toBe(first)
    expect(getCurrentDbUrl()).toBe(urlB)
    expect(getDb()).toBe(second)

    await closeDb()
    expect(isDbInitialized()).toBe(false)
    expect(getCurrentDbUrl()).toBeNull()
  })
})
