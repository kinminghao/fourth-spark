import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import {
  computeFileSha256,
  detectInstallMethod,
  formatUpgradeCompleteMessage,
  parseSha256Sums,
  verifyArchiveChecksum,
} from "../../../src/cli/upgrade"

describe("cli upgrade post-replace migration contract", () => {
  test("instructs the user to restart the server to apply database migrations", () => {
    expect(formatUpgradeCompleteMessage("0.21.0")).toBe(
      "Upgraded to 0.21.0. Restart the server to apply database migrations.",
    )
  })

  test("upgrade.ts does not invoke runMigrations in the old process (avoids stale $bunfs manifest)", () => {
    const upgradeSource = readFileSync(resolve(import.meta.dir, "../../../src/cli/upgrade.ts"), "utf-8")
    expect(upgradeSource).not.toContain("runMigrations")
    expect(upgradeSource).not.toContain("../db/migrate")
  })
})

describe("cli upgrade SHA-256 verification and install detection", () => {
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

  test("detectInstallMethod distinguishes npm vs standalone manual install", () => {
    expect(detectInstallMethod({ FOURTH_SPARK_ASSETS_DIR: "/usr/lib/node_modules/fourth-spark" }, "/usr/bin/fs")).toBe(
      "npm",
    )
    expect(detectInstallMethod({}, "/Users/test/.fourth-spark/bin/fourth-spark")).toBe("manual")
  })
})
