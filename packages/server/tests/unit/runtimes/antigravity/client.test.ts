import { afterEach, describe, expect, test } from "bun:test"
import { RuntimeError } from "../../../../src/core/runtime-types"
import { AntigravityClient } from "../../../../src/runtimes/antigravity/client"

const originalBinary = process.env.FOURTH_SPARK_AGY_BIN

afterEach(() => {
  if (originalBinary === undefined) delete process.env.FOURTH_SPARK_AGY_BIN
  else process.env.FOURTH_SPARK_AGY_BIN = originalBinary
})

describe("AntigravityClient", () => {
  test("is human-driven-only and exposes empty capability surfaces", async () => {
    const client = new AntigravityClient("/tmp")
    expect(client.automationAllowed).toBe(false)
    expect(await client.getTodos("missing")).toEqual([])
    expect(await client.listAgents()).toEqual([])
    expect(await client.getProviders()).toEqual({ all: [] })
    expect(await client.listQuestions()).toEqual([])
  })

  test("returns a clear 503 when the agy binary is missing", async () => {
    process.env.FOURTH_SPARK_AGY_BIN = "/nonexistent/fourth-spark-agy-test"
    const client = new AntigravityClient("/tmp")

    let error: unknown
    try {
      await client.createSession({ title: "test" })
    } catch (err) {
      error = err
    }

    expect(error).toBeInstanceOf(RuntimeError)
    expect((error as RuntimeError).status).toBe(503)
    expect((error as RuntimeError).message).toContain("Failed to start Antigravity CLI")
  })

  test("rejects revert with 501", async () => {
    const client = new AntigravityClient("/tmp")
    let error: unknown
    try {
      await client.revert("session", "message")
    } catch (err) {
      error = err
    }
    expect(error).toBeInstanceOf(RuntimeError)
    expect((error as RuntimeError).status).toBe(501)
  })
})
