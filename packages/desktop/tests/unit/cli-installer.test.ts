import { afterEach, describe, expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import {
  chmodSync,
  existsSync,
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
  buildMacElevatedSymlinkOsascriptArgs,
  buildSafeSystemSymlinkCommand,
  installCliFromBundledBinary,
  isNewerSemver,
  readInstalledCliMeta,
  shellQuotePosix,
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
      expect(resReadonly.elevationCommand).toContain("ln -sfn")
      expect(resReadonly.elevationCommand).toContain('[ ! -e "$2" ] || [ -L "$2" ]')
    } finally {
      chmodSync(readonlySysDir, 0o755)
    }
  })

  test("P1-1: macOS refuses elevation when non-writable systemBinDir already has a regular file", () => {
    const root = makeTempDir()
    const sourceBin = join(root, "fourth-spark-src")
    const dataDir = join(root, "data")
    const homeDir = join(root, "home")
    const readonlySysDir = join(root, "readonly-sys-bin")
    const existingRegular = join(readonlySysDir, "fourth-spark")

    mkdirSync(readonlySysDir, { recursive: true })
    writeFileSync(sourceBin, "mac-binary", { mode: 0o755 })
    writeFileSync(existingRegular, "preexisting-regular-file", { mode: 0o755 })
    chmodSync(readonlySysDir, 0o555)

    try {
      const res = installCliFromBundledBinary({
        sourceBinaryPath: sourceBin,
        bundledVersion: "0.21.0",
        dataDir,
        homeDir,
        platform: "darwin",
        systemBinDir: readonlySysDir,
        resolvedPath: "/usr/bin",
      })
      expect(res.ok).toBe(true)
      expect(res.needsElevation).toBeUndefined()
      expect(res.elevationCommand).toBeUndefined()
      expect(res.skippedTargets?.some((t) => t.path === existingRegular)).toBe(true)
      expect(readFileSync(existingRegular, "utf-8")).toBe("preexisting-regular-file")
    } finally {
      chmodSync(readonlySysDir, 0o755)
    }
  })

  test("P0-1 & P1-1: shellQuotePosix, elevationCommand, and osascript argv neutralize injection payloads and guard regular files", () => {
    const root = makeTempDir()
    const markerFile = join(root, "pwned")
    const evilDir = join(root, `dir with spaces "q" 'sq' $(touch ${markerFile}) \`touch ${markerFile}\``)
    const srcBin = join(evilDir, "fourth-spark")
    const dstDir = join(root, "dst bin")
    const dstLink = join(dstDir, "fourth-spark")

    mkdirSync(evilDir, { recursive: true })
    writeFileSync(srcBin, "#!/bin/sh\necho ok\n", { mode: 0o755 })

    // 1. osascript argv keeps all -e script lines static and passes raw paths only after "--"
    const osaArgs = buildMacElevatedSymlinkOsascriptArgs(srcBin, dstLink)
    const sepIdx = osaArgs.indexOf("--")
    expect(sepIdx).toBeGreaterThan(0)
    const scriptSection = osaArgs.slice(0, sepIdx).join("\n")
    expect(scriptSection).toContain("on run argv")
    expect(scriptSection).toContain("quoted form of srcPath")
    expect(scriptSection).toContain("quoted form of dstPath")
    expect(scriptSection).toContain("ln -sfn")
    expect(scriptSection).not.toContain(markerFile)
    expect(osaArgs.slice(sepIdx + 1)).toEqual([srcBin, dstLink, dstDir])

    // 2. shellQuotePosix + buildSafeSystemSymlinkCommand executes safely under /bin/sh without command injection
    expect(shellQuotePosix("a'b")).toBe(`'a'\\''b'`)
    const cmd = buildSafeSystemSymlinkCommand(srcBin, dstLink)
    const cmdWithoutSudo = cmd.replace(/^sudo\s+/, "")
    execFileSync("/bin/sh", ["-c", cmdWithoutSudo])
    expect(existsSync(markerFile)).toBe(false)
    expect(lstatSync(dstLink).isSymbolicLink()).toBe(true)
    expect(readlinkSync(dstLink)).toBe(srcBin)

    // 3. Re-running against an existing regular file MUST fail and preserve the regular file
    rmSync(dstLink)
    writeFileSync(dstLink, "do-not-overwrite", { mode: 0o755 })
    expect(() => execFileSync("/bin/sh", ["-c", cmdWithoutSudo], { stdio: "pipe" })).toThrow()
    expect(lstatSync(dstLink).isSymbolicLink()).toBe(false)
    expect(readFileSync(dstLink, "utf-8")).toBe("do-not-overwrite")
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
