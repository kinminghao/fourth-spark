import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import {
  computeFileSha256,
  detectInstallMethod,
  downloadFile,
  formatUpgradeCompleteMessage,
  isNewer,
  parseSha256Sums,
  validateRedirectUrl,
  validateTarArchiveEntries,
  verifyArchiveChecksum,
} from "../../../src/cli/upgrade"

describe("cli upgrade post-replace migration contract", () => {
  test("instructs the user to restart the server to apply database migrations", () => {
    expect(formatUpgradeCompleteMessage("0.21.0")).toBe(
      "Upgraded to 0.21.0. Restart the server to apply database migrations.",
    )
  })

  test("upgrade.ts does not invoke runMigrations in the old process and avoids execSync string interpolation", () => {
    const upgradeSource = readFileSync(resolve(import.meta.dir, "../../../src/cli/upgrade.ts"), "utf-8")
    expect(upgradeSource).not.toContain("runMigrations")
    expect(upgradeSource).not.toContain("../db/migrate")
    expect(upgradeSource).not.toContain("execSync(")
    expect(upgradeSource).toContain("execFileSync(")
    expect(upgradeSource).toContain("lstatSync(")
  })
})

describe("cli upgrade SHA-256 verification, security guards, and semver", () => {
  let tempDir: string

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "fs-upgrade-test-"))
  })

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true })
  })

  test("parseSha256Sums handles standard, binary-star, and ./ prefix formats", () => {
    const hashA = "a".repeat(64)
    const hashB = "B".repeat(64)
    const sums = parseSha256Sums(
      [
        "# comment line",
        `${hashA}  fourth-spark-darwin-arm64.tar.gz`,
        `${hashB} *./fourth-spark-linux-x64.tar.gz`,
        "invalid line",
      ].join("\n"),
    )

    expect(sums.get("fourth-spark-darwin-arm64.tar.gz")).toBe(hashA)
    expect(sums.get("fourth-spark-linux-x64.tar.gz")).toBe(hashB.toLowerCase())
    expect(sums.size).toBe(2)
  })

  test("verifyArchiveChecksum succeeds when SHA-256 matches", async () => {
    const archivePath = join(tempDir, "fourth-spark-darwin-arm64.tar.gz")
    const payload = Buffer.from("fake-release-archive-bytes")
    writeFileSync(archivePath, payload)
    const expected = createHash("sha256").update(payload).digest("hex")

    expect(await computeFileSha256(archivePath)).toBe(expected)

    const result = await verifyArchiveChecksum(
      archivePath,
      "fourth-spark-darwin-arm64.tar.gz",
      `${expected}  fourth-spark-darwin-arm64.tar.gz\n`,
    )
    expect(result).toEqual({ verified: true, expected, actual: expected })
  })

  test("verifyArchiveChecksum rejects mismatched digest and missing asset entry", async () => {
    const archivePath = join(tempDir, "fourth-spark-linux-x64.tar.gz")
    writeFileSync(archivePath, "tampered-bytes")
    const wrongHash = "0".repeat(64)

    await expect(
      verifyArchiveChecksum(
        archivePath,
        "fourth-spark-linux-x64.tar.gz",
        `${wrongHash}  fourth-spark-linux-x64.tar.gz\n`,
      ),
    ).rejects.toThrow("SHA-256 checksum mismatch")

    await expect(
      verifyArchiveChecksum(
        archivePath,
        "fourth-spark-linux-x64.tar.gz",
        `${wrongHash}  fourth-spark-darwin-arm64.tar.gz\n`,
      ),
    ).rejects.toThrow("not found in SHA256SUMS.txt")
  })

  test("verifyArchiveChecksum warns and continues when legacy release has no SHA256SUMS.txt", async () => {
    const archivePath = join(tempDir, "fourth-spark-darwin-arm64.tar.gz")
    writeFileSync(archivePath, "legacy-bytes")
    const warnings: string[] = []

    const result = await verifyArchiveChecksum(archivePath, "fourth-spark-darwin-arm64.tar.gz", null, {
      onWarn: (msg) => warnings.push(msg),
    })

    expect(result).toEqual({ verified: false })
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain("SHA256SUMS.txt")
  })

  test("P1 validateRedirectUrl blocks HTTPS -> HTTP downgrade and non-HTTP schemes", () => {
    expect(validateRedirectUrl("https://github.com/a/b", "https://objects.githubusercontent.com/c")).toBe(
      "https://objects.githubusercontent.com/c",
    )
    expect(validateRedirectUrl("https://github.com/a/b", "/other/path")).toBe("https://github.com/other/path")

    expect(() => validateRedirectUrl("https://github.com/a/b", "http://evil.example/c")).toThrow(
      "Refusing insecure HTTPS -> HTTP redirect downgrade",
    )
    expect(() => validateRedirectUrl("https://github.com/a/b", "file:///etc/passwd")).toThrow("unsupported protocol")
  })

  test("P1 validateTarArchiveEntries rejects path traversal, absolute paths, and symlinks", () => {
    expect(() =>
      validateTarArchiveEntries("./fourth-spark\n./public/index.html\n", "-rwxr-xr-x 0/0 123 ./fourth-spark\n"),
    ).not.toThrow()

    expect(() => validateTarArchiveEntries("../outside\n")).toThrow("path-traversal")
    expect(() => validateTarArchiveEntries("/etc/passwd\n")).toThrow("absolute")
    expect(() => validateTarArchiveEntries("C:\\Windows\\evil.exe\n")).toThrow("absolute")
    expect(() => validateTarArchiveEntries("./fourth-spark\n", "lrwxr-xr-x 0/0 0 ./fourth-spark -> /bin/sh\n")).toThrow(
      "symlink/hardlink",
    )
    expect(() =>
      validateTarArchiveEntries("./fourth-spark\n", "hrw-r--r-- 0/0 0 ./fourth-spark link to /etc/passwd\n"),
    ).toThrow("symlink/hardlink")
  })

  test("P1 isNewer handles SemVer pre-release (-canary.N) comparisons accurately", () => {
    expect(isNewer("0.21.0-canary.10", "0.21.0-canary.2")).toBe(true)
    expect(isNewer("0.21.0-canary.2", "0.21.0-canary.10")).toBe(false)
    expect(isNewer("0.21.0", "0.21.0-canary.5")).toBe(true)
    expect(isNewer("0.21.0-canary.5", "0.21.0")).toBe(false)
    expect(isNewer("0.21.0", "0.21.0")).toBe(false)
    expect(isNewer("0.21.1", "0.21.0")).toBe(true)
    expect(isNewer("0.20.9", "0.21.0")).toBe(false)
    expect(isNewer("0.21.0", "dev")).toBe(true)
    expect(isNewer("0.21.0-canary.1", "0.20.4-5-ga801ea4")).toBe(true)
  })

  test("P1 downloadFile enforces maxRedirects and removes partial dest file on failure", async () => {
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const url = new URL(req.url)
        if (url.pathname === "/loop") {
          return new Response(null, { status: 302, headers: { location: "/loop" } })
        }
        return new Response("hello-upgrade-payload", { status: 200 })
      },
    })

    try {
      const okDest = join(tempDir, "ok.bin")
      await downloadFile(`http://127.0.0.1:${server.port}/ok`, okDest)
      expect(readFileSync(okDest, "utf-8")).toBe("hello-upgrade-payload")

      const failDest = join(tempDir, "loop.bin")
      await expect(downloadFile(`http://127.0.0.1:${server.port}/loop`, failDest, { maxRedirects: 2 })).rejects.toThrow(
        "Too many redirects",
      )
      expect(existsSync(failDest)).toBe(false)
    } finally {
      server.stop(true)
    }
  })

  test("detectInstallMethod distinguishes npm vs standalone manual install", () => {
    expect(detectInstallMethod({ FOURTH_SPARK_ASSETS_DIR: "/usr/lib/node_modules/fourth-spark" }, "/usr/bin/fs")).toBe(
      "npm",
    )
    expect(detectInstallMethod({}, "/Users/test/.fourth-spark/bin/fourth-spark")).toBe("manual")
  })
})
