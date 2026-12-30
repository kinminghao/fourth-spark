import { afterEach, describe, expect, test } from "bun:test"
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createClaudeCodeProvider } from "../../../../src/runtimes/claude-code/provider"

const originalBin = process.env.FOURTH_SPARK_CLAUDE_BIN
const tempDirs: string[] = []

afterEach(() => {
  if (originalBin === undefined) delete process.env.FOURTH_SPARK_CLAUDE_BIN
  else process.env.FOURTH_SPARK_CLAUDE_BIN = originalBin
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe("createClaudeCodeProvider", () => {
  test("declares external credential channel and disabled automation", () => {
    const provider = createClaudeCodeProvider(4000)
    expect(provider.id).toBe("claude-code")
    expect(provider.credentialChannel).toBe("external")
    expect(provider.automationAllowed).toBe(false)
    expect(provider.accountProvider).toBeUndefined()
  })

  test("initializes, reports healthy, and tears down cleanly with available binary", async () => {
    const dir = mkdtempSync(join(tmpdir(), "claude-provider-test-"))
    tempDirs.push(dir)
    const binPath = join(dir, "fake-claude")
    writeFileSync(binPath, "#!/bin/sh\necho '2.1.196 (Claude Code)'\n")
    chmodSync(binPath, 0o755)
    process.env.FOURTH_SPARK_CLAUDE_BIN = binPath

    const provider = createClaudeCodeProvider(4000)
    expect(provider.isReady("repo-1")).toBe(false)

    await provider.initialize("repo-1", dir)
    expect(provider.isReady("repo-1")).toBe(true)
    expect(provider.getClient("repo-1")).not.toBeNull()

    const health = await provider.healthCheck("repo-1")
    expect(health.reachable).toBe(true)
    expect(health.details?.version).toBe("2.1.196 (Claude Code)")

    await provider.teardown("repo-1")
    expect(provider.isReady("repo-1")).toBe(false)
    expect(provider.getClient("repo-1")).toBeNull()
  })

  test("reports unreachable when claude binary is missing", async () => {
    process.env.FOURTH_SPARK_CLAUDE_BIN = "/nonexistent/claude-bin"
    const provider = createClaudeCodeProvider(4000)

    await expect(provider.initialize("repo-1", "/tmp")).rejects.toThrow("Claude Code CLI (claude) is not installed")
    const health = await provider.healthCheck("repo-1")
    expect(health.reachable).toBe(false)
  })
})
