import { describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { resolve } from "node:path"

const INSTALL_SCRIPT = resolve(import.meta.dir, "../../../../../scripts/install.sh")

describe("scripts/install.sh", () => {
  test("passes bash -n and sh -n syntax checks", () => {
    const bashCheck = spawnSync("bash", ["-n", INSTALL_SCRIPT], { encoding: "utf-8" })
    expect(bashCheck.status).toBe(0)

    const shCheck = spawnSync("sh", ["-n", INSTALL_SCRIPT], { encoding: "utf-8" })
    expect(shCheck.status).toBe(0)
  })

  test("--dry-run prints resolved platform, archive URL, SHA256SUMS.txt, and default install path", () => {
    const res = spawnSync("bash", [INSTALL_SCRIPT, "--dry-run"], {
      encoding: "utf-8",
      env: { ...process.env, FOURTH_SPARK_REPO: "acme/fourth-spark" },
    })

    expect(res.status).toBe(0)
    expect(res.stdout).toContain("Repository:   acme/fourth-spark")
    expect(res.stdout).toMatch(/Platform:\s+(darwin|linux)-(arm64|x64)/)
    expect(res.stdout).toContain("https://github.com/acme/fourth-spark/releases/latest/download/fourth-spark-")
    expect(res.stdout).toContain("SHA256SUMS.txt")
    expect(res.stdout).toContain("/.fourth-spark/bin/fourth-spark")
  })

  test("--dry-run supports --version, --dir, and --canary flags", () => {
    const pinned = spawnSync(
      "bash",
      [INSTALL_SCRIPT, "--dry-run", "--version", "0.9.1", "--dir", "/tmp/fs-custom-bin"],
      { encoding: "utf-8" },
    )
    expect(pinned.status).toBe(0)
    expect(pinned.stdout).toContain("Release tag:  v0.9.1")
    expect(pinned.stdout).toContain("/releases/download/v0.9.1/fourth-spark-")
    expect(pinned.stdout).toContain("Install path: /tmp/fs-custom-bin/fourth-spark")

    const canary = spawnSync("bash", [INSTALL_SCRIPT, "--dry-run", "--canary"], { encoding: "utf-8" })
    expect(canary.status).toBe(0)
    expect(canary.stdout).toContain("Channel:      canary")
    expect(canary.stdout).toContain("Release tag:  <latest-canary>")
  })
})
