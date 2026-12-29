import { afterEach, describe, expect, test } from "bun:test"
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createCodexProvider } from "../../../../src/runtimes/codex/provider"

const originalBin = process.env.FOURTH_SPARK_CODEX_BIN
const tempDirs: string[] = []

afterEach(() => {
  if (originalBin === undefined) delete process.env.FOURTH_SPARK_CODEX_BIN
  else process.env.FOURTH_SPARK_CODEX_BIN = originalBin
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe("createCodexProvider", () => {
  test("declares external credential channel and disabled automation", () => {
    const provider = createCodexProvider(4000)
    expect(provider.id).toBe("codex")
    expect(provider.credentialChannel).toBe("external")
    expect(provider.automationAllowed).toBe(false)
    expect(provider.accountProvider).toBeUndefined()
  })

  test("initializes, reports healthy, and tears down cleanly with available binary", async () => {
    const dir = mkdtempSync(join(tmpdir(), "codex-provider-test-"))
    tempDirs.push(dir)
    const binPath = join(dir, "fake-codex")
    writeFileSync(binPath, "#!/bin/sh\necho 'codex-cli 0.142.4'\n")
    chmodSync(binPath, 0o755)
    process.env.FOURTH_SPARK_CODEX_BIN = binPath

    const provider = createCodexProvider(4000)
    expect(provider.isReady("repo-1")).toBe(false)

    await provider.initialize("repo-1", dir)
    expect(provider.isReady("repo-1")).toBe(true)
    expect(provider.getClient("repo-1")).not.toBeNull()

    const health = await provider.healthCheck("repo-1")
    expect(health.reachable).toBe(true)
    expect(health.details?.version).toBe("codex-cli 0.142.4")

    await provider.teardown("repo-1")
    expect(provider.isReady("repo-1")).toBe(false)
    expect(provider.getClient("repo-1")).toBeNull()
  })

  test("reports unreachable when codex binary is missing", async () => {
    process.env.FOURTH_SPARK_CODEX_BIN = "/nonexistent/codex-bin"
    const provider = createCodexProvider(4000)

    await expect(provider.initialize("repo-1", "/tmp")).rejects.toThrow("Codex CLI (codex) is not installed")
    const health = await provider.healthCheck("repo-1")
    expect(health.reachable).toBe(false)
  })
})
