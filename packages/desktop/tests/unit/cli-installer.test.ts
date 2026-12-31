import { afterEach, describe, expect, test } from "bun:test"
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  installCliFromBundledBinary,
  isNewerSemver,
  readInstalledCliMeta,
  syncInstalledCliIfNeeded,
} from "../../src/engine/cli-installer"

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "fs-cli-installer-test-"))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe("cli-installer", () => {
  test("atomically copies binary (never symlinks to source) and links ~/.local/bin on Linux", () => {
    const root = makeTempDir()
    const appBundleDir = join(root, "AppMount", "resources", "bin")
    const sourceBin = join(appBundleDir, "fourth-spark")
    const dataDir = join(root, "data")
    const homeDir = join(root, "home")

    mkdirSync(appBundleDir, { recursive: true })
    writeFileSync(sourceBin, "#!/bin/sh\necho fourth-spark 0.21.0\n", { mode: 0o644 })

    const result = installCliFromBundledBinary({
      sourceBinaryPath: sourceBin,
      bundledVersion: "0.21.0",
      dataDir,
      homeDir,
      platform: "linux",
      resolvedPath: `${join(homeDir, ".local", "bin")}:/usr/bin`,
    })

    expect(result.ok).toBe(true)
    expect(result.inPath).toBe(true)
    expect(result.pathExportHint).toBeUndefined()

    const destStat = lstatSync(result.binaryPath)
    expect(destStat.isFile()).toBe(true)
    expect(destStat.isSymbolicLink()).toBe(false)
    expect(statSync(result.binaryPath).mode & 0o777).toBe(0o755)

    // Remove the simulated AppImage FUSE mount — installed CLI must stay intact!
    rmSync(join(root, "AppMount"), { recursive: true, force: true })
    expect(readFileSync(result.binaryPath, "utf-8")).toContain("fourth-spark 0.21.0")

    const localLink = join(homeDir, ".local", "bin", "fourth-spark")
    expect(result.symlinks).toContain(localLink)
    expect(lstatSync(localLink).isSymbolicLink()).toBe(true)
    expect(readlinkSync(localLink)).toBe(result.binaryPath)

    const meta = readInstalledCliMeta(dataDir)
    expect(meta?.bundledVersion).toBe("0.21.0")
    expect(meta?.sourcePath).toBe(sourceBin)
  })

  test("refuses to overwrite an existing regular file at symlink target", () => {
    const root = makeTempDir()
    const sourceBin = join(root, "fourth-spark-src")
    const dataDir = join(root, "data")
    const homeDir = join(root, "home")
    const existingLocalFile = join(homeDir, ".local", "bin", "fourth-spark")

    writeFileSync(sourceBin, "new-binary", { mode: 0o755 })
    mkdirSync(join(homeDir, ".local", "bin"), { recursive: true })
    writeFileSync(existingLocalFile, "user-custom-binary", { mode: 0o755 })

    const result = installCliFromBundledBinary({
      sourceBinaryPath: sourceBin,
      bundledVersion: "0.21.0",
      dataDir,
      homeDir,
      platform: "linux",
      resolvedPath: "/usr/bin",
    })

    expect(result.ok).toBe(true)
    expect(result.symlinks).toEqual([])
    expect(result.skippedTargets).toHaveLength(1)
    expect(result.skippedTargets?.[0].path).toBe(existingLocalFile)
    expect(readFileSync(existingLocalFile, "utf-8")).toBe("user-custom-binary")
    expect(result.inPath).toBe(false)
    expect(result.pathExportHint).toContain("$HOME/.fourth-spark/bin")
  })

  test("handles macOS writable and non-writable /usr/local/bin", () => {
    const root = makeTempDir()
    const sourceBin = join(root, "fourth-spark-src")
    const dataDir = join(root, "data")
    const homeDir = join(root, "home")
    const writableSysDir = join(root, "usr-local-bin")
    mkdirSync(writableSysDir, { recursive: true })
    writeFileSync(sourceBin, "mac-binary", { mode: 0o755 })

    // Writable system dir creates symlink without elevation
    const resWritable = installCliFromBundledBinary({
      sourceBinaryPath: sourceBin,
      bundledVersion: "0.21.0",
      dataDir,
      homeDir,
      platform: "darwin",
      systemBinDir: writableSysDir,
      resolvedPath: `${writableSysDir}:/usr/bin`,
    })
    expect(resWritable.ok).toBe(true)
    expect(resWritable.needsElevation).toBeUndefined()
    expect(resWritable.symlinks).toContain(join(writableSysDir, "fourth-spark"))

    // Non-existent / non-writable system dir sets needsElevation + elevationCommand
    const readonlySysDir = join(root, "readonly-sys-bin")
    mkdirSync(readonlySysDir, { recursive: true })
    chmodSync(readonlySysDir, 0o555)
    try {
      const resReadonly = installCliFromBundledBinary({
        sourceBinaryPath: sourceBin,
        bundledVersion: "0.21.0",
        dataDir,
        homeDir,
        platform: "darwin",
        systemBinDir: readonlySysDir,
        resolvedPath: "/usr/bin",
      })
      expect(resReadonly.ok).toBe(true)
      expect(resReadonly.needsElevation).toBe(true)
      expect(resReadonly.elevationCommand).toContain("sudo ln -sf")
    } finally {
      chmodSync(readonlySysDir, 0o755)
    }
  })

  test("syncInstalledCliIfNeeded updates only when bundled version is newer", () => {
    const root = makeTempDir()
    const srcV1 = join(root, "src-v1")
    const srcV2 = join(root, "src-v2")
    const dataDir = join(root, "data")
    const homeDir = join(root, "home")

    writeFileSync(srcV1, "v1-payload", { mode: 0o755 })
    writeFileSync(srcV2, "v2-payload", { mode: 0o755 })

    const installed = installCliFromBundledBinary({
      sourceBinaryPath: srcV1,
      bundledVersion: "0.21.0",
      dataDir,
      homeDir,
      platform: "linux",
    })
    expect(installed.ok).toBe(true)

    expect(isNewerSemver("0.22.0", "0.21.0")).toBe(true)
    expect(isNewerSemver("0.21.0", "0.21.0")).toBe(false)
    expect(isNewerSemver("0.20.9", "0.21.0")).toBe(false)

    // Same version does not rewrite
    expect(syncInstalledCliIfNeeded({ sourceBinaryPath: srcV2, bundledVersion: "0.21.0", dataDir })).toBe(false)
    expect(readFileSync(installed.binaryPath, "utf-8")).toBe("v1-payload")

    // Newer version updates atomically
    expect(syncInstalledCliIfNeeded({ sourceBinaryPath: srcV2, bundledVersion: "0.22.0", dataDir })).toBe(true)
    expect(readFileSync(installed.binaryPath, "utf-8")).toBe("v2-payload")
    expect(readInstalledCliMeta(dataDir)?.bundledVersion).toBe("0.22.0")
  })
})
