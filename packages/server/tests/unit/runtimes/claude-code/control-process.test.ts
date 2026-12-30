import { afterEach, describe, expect, test } from "bun:test"
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { ClaudeControlProcess } from "../../../../src/runtimes/claude-code/control-process"

const tempDirs: string[] = []

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe("ClaudeControlProcess", () => {
  test("kill() escalates to SIGKILL even after close() already sent SIGTERM", async () => {
    const dir = mkdtempSync(join(tmpdir(), "claude-proc-test-"))
    tempDirs.push(dir)
    const scriptPath = join(dir, "ignore-sigterm.ts")
    writeFileSync(
      scriptPath,
      `#!${process.execPath}
process.on("SIGTERM", () => {})
setInterval(() => {}, 1000)
console.log(JSON.stringify({ type: "ready" }))
`,
    )
    chmodSync(scriptPath, 0o755)

    let readyResolve!: () => void
    const ready = new Promise<void>((r) => {
      readyResolve = r
    })

    const proc = new ClaudeControlProcess({
      cwd: dir,
      binary: scriptPath,
      args: [],
      onEvent: (ev) => {
        if (ev.type === "ready") readyResolve()
      },
    })

    await proc.start()
    await ready
    const pid = proc.pid
    expect(pid).toBeGreaterThan(0)

    // close() sends SIGTERM (ignored by child); kill() must still escalate to SIGKILL
    proc.close()
    await new Promise((r) => setTimeout(r, 80))
    let stillAlive = true
    try {
      if (pid) process.kill(pid, 0)
    } catch {
      stillAlive = false
    }
    expect(stillAlive).toBe(true)

    proc.kill()
    const deadline = Date.now() + 2000
    while (Date.now() < deadline) {
      try {
        if (pid) process.kill(pid, 0)
        await new Promise((r) => setTimeout(r, 20))
      } catch {
        stillAlive = false
        break
      }
    }
    expect(stillAlive).toBe(false)
  })
})
