import { execSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  chmodSync,
  createReadStream,
  existsSync,
  mkdirSync,
  realpathSync,
  renameSync,
  rmSync,
  unlinkSync,
} from "node:fs"
import type { IncomingMessage } from "node:http"
import { dirname, join } from "node:path"
import { APP_VERSION } from "../lib/version"

const REPO = "kinminghao/fourth-spark"

const PLATFORM_MAP: Record<string, string> = {
  "darwin-x64": "fourth-spark-darwin-x64",
  "darwin-arm64": "fourth-spark-darwin-arm64",
  "linux-x64": "fourth-spark-linux-x64",
  "linux-arm64": "fourth-spark-linux-arm64",
  "win32-x64": "fourth-spark-windows-x64",
}

interface GithubRelease {
  tag_name: string
  assets: { name: string; browser_download_url: string }[]
}

export type InstallMethod = "npm" | "manual"

/**
 * Parse a `SHA256SUMS.txt` file (standard `sha256sum` / `shasum -a 256` format)
 * into a map of `filename -> lowercase sha256 hex`.
 */
export function parseSha256Sums(content: string): Map<string, string> {
  const checksums = new Map<string, string>()
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith("#")) continue
    const match = /^([a-fA-F0-9]{64})\s+\*?(.+)$/.exec(line)
    if (!match) continue
    const hash = match[1].toLowerCase()
    const rawName = match[2].trim().replace(/^\.\//, "")
    checksums.set(rawName, hash)
  }
  return checksums
}

/**
 * Stream-compute the SHA-256 hex digest of a local file.
 */
export async function computeFileSha256(filePath: string): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    const hash = createHash("sha256")
    const stream = createReadStream(filePath)
    stream.on("data", (chunk) => hash.update(chunk))
    stream.on("end", () => resolvePromise(hash.digest("hex")))
    stream.on("error", reject)
  })
}

export interface ChecksumVerifyResult {
  verified: boolean
  expected?: string
  actual?: string
}

/**
 * Verify a downloaded release archive against `SHA256SUMS.txt`.
 * - If `checksumsText` is `null` (legacy release without `SHA256SUMS.txt`),
 *   emits a warning and returns `{ verified: false }`.
 * - If `checksumsText` is provided, the target `assetName` MUST be present and
 *   its SHA-256 digest MUST match, otherwise throws an error.
 */
export async function verifyArchiveChecksum(
  archivePath: string,
  assetName: string,
  checksumsText: string | null,
  options: { onWarn?: (msg: string) => void } = {},
): Promise<ChecksumVerifyResult> {
  if (checksumsText === null) {
    options.onWarn?.("Warning: SHA256SUMS.txt not found in release; skipping SHA-256 verification.")
    return { verified: false }
  }

  const checksums = parseSha256Sums(checksumsText)
  const expected = checksums.get(assetName)
  if (!expected) {
    throw new Error(`SHA-256 verification failed: "${assetName}" not found in SHA256SUMS.txt`)
  }

  const actual = (await computeFileSha256(archivePath)).toLowerCase()
  if (actual !== expected) {
    throw new Error(`SHA-256 checksum mismatch for ${assetName}: expected ${expected}, got ${actual}`)
  }

  return { verified: true, expected, actual }
}

export async function upgradeCommand(args: string[]): Promise<void> {
  const force = args.includes("--force")
  const canary = args.includes("--canary")

  console.log(`current version: ${APP_VERSION}`)
  if (canary) console.log(`channel:         canary`)
  console.log("")

  const latest = canary ? await fetchLatestPreRelease() : await fetchLatestRelease()
  if (!latest) {
    console.error(
      canary
        ? "No canary release found. Check your network connection."
        : "Failed to check for updates. Check your network connection.",
    )
    process.exit(1)
  }

  const latestVersion = latest.tag_name.replace(/^v/, "")
  console.log(`latest ${canary ? "canary" : "version"}:  ${latestVersion}`)
  console.log("")

  if (!force && !isNewer(latestVersion, APP_VERSION)) {
    console.log("Already up to date.")
    return
  }

  const method = detectInstallMethod()

  if (method === "npm") {
    console.log("Updating via npm...")
    console.log("")
    try {
      execSync("npm update -g fourth-spark", { stdio: "inherit" })
    } catch (_err) {
      console.error("npm update failed. You may need to run with sudo:")
      console.error("")
      console.error("  sudo npm update -g fourth-spark")
      process.exit(1)
    }
    console.log("")
    console.log(`Upgraded to latest. Restart the server to apply.`)
    return
  }

  const key = `${process.platform}-${process.arch}`
  const assetPrefix = PLATFORM_MAP[key]
  if (!assetPrefix) {
    console.error(`Unsupported platform: ${key}`)
    process.exit(1)
  }

  const isWindows = process.platform === "win32"
  const ext = isWindows ? "zip" : "tar.gz"
  const assetName = `${assetPrefix}.${ext}`
  const asset = latest.assets.find((a) => a.name === assetName)
  if (!asset) {
    console.error(`Release ${latest.tag_name} has no asset for ${key}`)
    process.exit(1)
  }

  const binaryPath = realpathSync(process.execPath)
  const binaryDir = dirname(binaryPath)
  const tmpFile = join(binaryDir, `_upgrade-${process.pid}-${Date.now()}.${ext}`)
  const extractDir = join(binaryDir, `_upgrade-extract-${process.pid}-${Date.now()}`)
  const backupPath = `${binaryPath}.bak`

  try {
    console.log(`Downloading ${latest.tag_name} for ${key}...`)
    await downloadFile(asset.browser_download_url, tmpFile)

    const checksumAsset = latest.assets.find((a) => a.name === "SHA256SUMS.txt")
    const checksumsText = checksumAsset ? await fetchText(checksumAsset.browser_download_url) : null
    const verifyResult = await verifyArchiveChecksum(tmpFile, assetName, checksumsText, {
      onWarn: (msg) => console.warn(msg),
    })
    if (verifyResult.verified) {
      console.log(`SHA-256 verified (${verifyResult.actual?.slice(0, 12)}...)`)
    }

    console.log("Replacing binary...")
    mkdirSync(extractDir, { recursive: true })
    if (isWindows) {
      execSync(`powershell -Command "Expand-Archive -Path '${tmpFile}' -DestinationPath '${extractDir}' -Force"`)
    } else {
      execSync(`tar xzf "${tmpFile}" -C "${extractDir}"`, { stdio: "pipe" })
    }

    const binName = isWindows ? "fourth-spark.exe" : "fourth-spark"
    const extractedBin = join(extractDir, binName)
    if (!existsSync(extractedBin)) {
      throw new Error(`Extracted archive does not contain ${binName}`)
    }
    if (!isWindows) {
      chmodSync(extractedBin, 0o755)
    }

    try {
      if (existsSync(backupPath)) unlinkSync(backupPath)
      renameSync(binaryPath, backupPath)
      renameSync(extractedBin, binaryPath)
      if (!isWindows) {
        chmodSync(binaryPath, 0o755)
      }
      unlinkSync(backupPath)
    } catch (err) {
      console.error("Upgrade failed, rolling back...")
      if (existsSync(backupPath)) {
        try {
          renameSync(backupPath, binaryPath)
        } catch {}
      }
      throw err
    }
  } finally {
    try {
      rmSync(tmpFile, { force: true })
    } catch {}
    try {
      rmSync(extractDir, { recursive: true, force: true })
    } catch {}
  }

  console.log("")
  console.log(formatUpgradeCompleteMessage(latestVersion))
}

export function formatUpgradeCompleteMessage(latestVersion: string): string {
  return `Upgraded to ${latestVersion}. Restart the server to apply database migrations.`
}

async function fetchText(url: string): Promise<string> {
  const res = await fetch(url, {
    headers: { "User-Agent": "fourth-spark-upgrade" },
    redirect: "follow",
    signal: AbortSignal.timeout(15_000),
  })
  if (!res.ok) {
    throw new Error(`Failed to download SHA256SUMS.txt (HTTP ${res.status})`)
  }
  return res.text()
}

async function fetchLatestRelease(): Promise<GithubRelease | null> {
  try {
    const res = await fetch(`https://api.github.com/repos/${REPO}/releases/latest`, {
      headers: { "User-Agent": "fourth-spark-upgrade" },
      signal: AbortSignal.timeout(10_000),
    })
    if (!res.ok) return null
    return (await res.json()) as GithubRelease
  } catch {
    return null
  }
}

async function fetchLatestPreRelease(): Promise<GithubRelease | null> {
  try {
    const res = await fetch(`https://api.github.com/repos/${REPO}/releases?per_page=20`, {
      headers: { "User-Agent": "fourth-spark-upgrade" },
      signal: AbortSignal.timeout(10_000),
    })
    if (!res.ok) return null
    const releases = (await res.json()) as (GithubRelease & { prerelease: boolean })[]
    return releases.find((r) => r.prerelease) ?? null
  } catch {
    return null
  }
}

export function isNewer(latest: string, current: string): boolean {
  if (current === "dev" || !current.includes(".")) return true
  const [aMaj = 0, aMin = 0, aPat = 0] = latest.split(".").map(Number)
  const [bMaj = 0, bMin = 0, bPat = 0] = current.split(".").map(Number)
  if (aMaj !== bMaj) return aMaj > bMaj
  if (aMin !== bMin) return aMin > bMin
  return aPat > bPat
}

export function detectInstallMethod(
  env: Record<string, string | undefined> = process.env,
  execPath: string = process.execPath,
): InstallMethod {
  if (env.FOURTH_SPARK_ASSETS_DIR?.trim()) return "npm"
  try {
    const real = realpathSync(execPath)
    if (real.includes("node_modules")) return "npm"
  } catch {}
  return "manual"
}

function downloadFile(url: string, dest: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const follow = (href: string) => {
      const mod = href.startsWith("https") ? require("node:https") : require("node:http")
      mod
        .get(href, { headers: { "User-Agent": "fourth-spark-upgrade" } }, (res: IncomingMessage) => {
          const status = res.statusCode ?? 0
          if (status >= 300 && status < 400 && res.headers.location) {
            follow(res.headers.location)
            return
          }
          if (status !== 200) {
            reject(new Error(`HTTP ${status}`))
            return
          }
          const { createWriteStream } = require("node:fs")
          const file = createWriteStream(dest)
          res.pipe(file)
          file.on("finish", () => {
            file.close()
            resolve()
          })
          file.on("error", reject)
        })
        .on("error", reject)
    }
    follow(url)
  })
}

export async function checkForUpdates(): Promise<void> {
  try {
    const latest = await fetchLatestRelease()
    if (!latest) return
    const latestVersion = latest.tag_name.replace(/^v/, "")
    if (isNewer(latestVersion, APP_VERSION)) {
      console.log(
        `\x1b[33m→ New version available: ${latestVersion} (current: ${APP_VERSION}). Run 'fourth-spark upgrade' to update.\x1b[0m`,
      )
    }
  } catch {}
}
