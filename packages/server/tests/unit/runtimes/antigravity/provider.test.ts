import { afterEach, describe, expect, test } from "bun:test"
import { createAntigravityProvider } from "../../../../src/runtimes/antigravity/provider"

const originalBinary = process.env.FOURTH_SPARK_AGY_BIN

afterEach(() => {
  if (originalBinary === undefined) delete process.env.FOURTH_SPARK_AGY_BIN
  else process.env.FOURTH_SPARK_AGY_BIN = originalBinary
})

describe("AntigravityProvider", () => {
  test("declares an external credential channel and disables automation", () => {
    const provider = createAntigravityProvider()
    expect(provider.id).toBe("antigravity")
    expect(provider.credentialChannel).toBe("external")
    expect(provider.automationAllowed).toBe(false)
  })

  test("initialize fails clearly when agy is unavailable", async () => {
    process.env.FOURTH_SPARK_AGY_BIN = "/nonexistent/fourth-spark-agy-test"
    const provider = createAntigravityProvider()
    let error: unknown
    try {
      await provider.initialize("repo", "/tmp")
    } catch (err) {
      error = err
    }
    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message).toContain("Antigravity CLI (agy) is not installed")
  })
})
