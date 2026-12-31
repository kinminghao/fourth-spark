import { afterEach, describe, expect, test } from "bun:test"
import { execFileSync, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readlinkSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

const INSTALL_SCRIPT = resolve(import.meta.dir, "../../../../../scripts/install.sh")

function currentPlatformAsset(): string {
  const os = process.platform === "darwin" ? "darwin" : "linux"
  const arch = process.arch === "arm64" ? "arm64" : "x64"
  return `fourth-spark-${os}-${arch}.tar.gz`
}

describe("scripts/install.sh", () => {
  const tempDirs: string[] = []

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("passes bash -n and sh -n syntax checks", () => {
    const bashCheck = spawnSync("bash", ["-n", INSTALL_SCRIPT], { encoding: "utf-8" })
    expect(bashCheck.status).toBe(0)

    const shCheck = spawnSync("sh", ["-n", INSTALL_SCRIPT], { encoding: "utf-8" })
    expect(shCheck.status).toBe(0)
  })

  test("--dry-run prints resolved platform, archive URL, SHA256SUMS.txt, and default install path", () => {
    const res = spawnSync("bash", [INSTALL_SCRIPT, "--dry-run"], {
      encoding: "utf-8",
      env: { ...process.env, FOURTH_SPARK_REPO: "acme/fourth-spark", FOURTH_SPARK_INSTALL_DIR: "" },
    })

    expect(res.status).toBe(0)
    expect(res.stdout).toContain("Repository:   acme/fourth-spark")
    expect(res.stdout).toMatch(/Platform:\s+(darwin|linux)-(arm64|x64)/)
    expect(res.stdout).toContain("https://github.com/acme/fourth-spark/releases/latest/download/fourth-spark-")
    expect(res.stdout).toContain("SHA256SUMS.txt")
    expect(res.stdout).toContain("/.fourth-spark/bin/fourth-spark")
  })

  test("--dry-run supports --version, --dir (skips symlink), and --canary flags", () => {
    const pinned = spawnSync(
      "bash",
      [INSTALL_SCRIPT, "--dry-run", "--version", "0.9.1", "--dir", "/tmp/fs-custom-bin"],
      { encoding: "utf-8" },
    )
    expect(pinned.status).toBe(0)
    expect(pinned.stdout).toContain("Release tag:  v0.9.1")
    expect(pinned.stdout).toContain("/releases/download/v0.9.1/fourth-spark-")
    expect(pinned.stdout).toContain("Install path: /tmp/fs-custom-bin/fourth-spark")
    expect(pinned.stdout).toContain("Symlink:      skipped (custom install directory)")

    const canary = spawnSync("bash", [INSTALL_SCRIPT, "--dry-run", "--canary"], { encoding: "utf-8" })
    expect(canary.status).toBe(0)
    expect(canary.stdout).toContain("Channel:      canary")
    expect(canary.stdout).toContain("Release tag:  <latest-canary>")
  })

  test("P1 custom --dir does NOT create/overwrite ~/.local/bin symlink, while default dir creates absolute symlink", async () => {
    const work = mkdtempSync(join(tmpdir(), "fs-install-e2e-"))
    tempDirs.push(work)

    const fakeHome = join(work, "home")
    const localBin = join(fakeHome, ".local", "bin")
    const customDir = join(work, "custom-bin")
    const stageDir = join(work, "stage")
    mkdirSync(localBin, { recursive: true })
    mkdirSync(stageDir, { recursive: true })

    // Build a tiny fake executable binary archive
    const fakeBin = join(stageDir, "fourth-spark")
    writeFileSync(fakeBin, '#!/usr/bin/env sh\necho "fourth-spark 0.99.0-test"\n')
    chmodSync(fakeBin, 0o755)

    const assetName = currentPlatformAsset()
    const archivePath = join(work, assetName)
    execFileSync("tar", ["czf", archivePath, "-C", stageDir, "fourth-spark"])
    const archiveBuffer = execFileSync("cat", [archivePath])
    const sha = createHash("sha256").update(archiveBuffer).digest("hex")
    // Include CRLF to verify \r stripping in lookup_expected_sha256
    const sumsContent = `${sha}  ${assetName}\r\n`

    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const pathname = new URL(req.url).pathname
        if (pathname === `/${assetName}`) return new Response(archiveBuffer)
        if (pathname === "/SHA256SUMS.txt") return new Response(sumsContent)
        return new Response("not found", { status: 404 })
      },
    })

    const runInstall = async (extraArgs: string[], extraEnv: Record<string, string>) => {
      const proc = Bun.spawn(["sh", INSTALL_SCRIPT, ...extraArgs], {
        env: { ...process.env, ...extraEnv },
        stdout: "pipe",
        stderr: "pipe",
      })
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ])
      return { stdout, stderr, exitCode }
    }

    try {
      const baseUrl = `http://127.0.0.1:${server.port}`

      // 1) Custom --dir must NOT touch ~/.local/bin/fourth-spark
      const customRes = await runInstall(["--dir", customDir], {
        HOME: fakeHome,
        FOURTH_SPARK_DOWNLOAD_BASE_URL: baseUrl,
        FOURTH_SPARK_INSTALL_DIR: "",
      })
      expect(customRes.exitCode).toBe(0)
      expect(existsSync(join(customDir, "fourth-spark"))).toBe(true)
      expect(existsSync(join(localBin, "fourth-spark"))).toBe(false)
      expect(customRes.stdout).toContain("fourth-spark 0.99.0-test")

      // 2) Custom FOURTH_SPARK_INSTALL_DIR env var must also NOT touch ~/.local/bin/fourth-spark
      const envDir = join(work, "env-custom-bin")
      const envRes = await runInstall([], {
        HOME: fakeHome,
        FOURTH_SPARK_DOWNLOAD_BASE_URL: baseUrl,
        FOURTH_SPARK_INSTALL_DIR: envDir,
      })
      expect(envRes.exitCode).toBe(0)
      expect(existsSync(join(envDir, "fourth-spark"))).toBe(true)
      expect(existsSync(join(localBin, "fourth-spark"))).toBe(false)

      // 3) Default install dir creates absolute symlink in ~/.local/bin/fourth-spark
      const defaultRes = await runInstall([], {
        HOME: fakeHome,
        FOURTH_SPARK_DOWNLOAD_BASE_URL: baseUrl,
        FOURTH_SPARK_INSTALL_DIR: "",
      })
      expect(defaultRes.exitCode).toBe(0)
      const symlinkPath = join(localBin, "fourth-spark")
      expect(lstatSync(symlinkPath).isSymbolicLink()).toBe(true)
      const linkTarget = readlinkSync(symlinkPath)
      expect(linkTarget.startsWith("/")).toBe(true)
      expect(linkTarget.endsWith("/.fourth-spark/bin/fourth-spark")).toBe(true)
    } finally {
      server.stop(true)
    }
  })
})
