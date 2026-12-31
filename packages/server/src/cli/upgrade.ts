import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  chmodSync,
  createReadStream,
  createWriteStream,
  existsSync,
  lstatSync,
  mkdirSync,
  realpathSync,
  renameSync,
  rmSync,
  unlinkSync,
} from "node:fs"
import http, { type IncomingMessage } from "node:http"
import https from "node:https"
import { dirname, join } from "node:path"
import { APP_VERSION } from "../lib/version"

const REPO = "kinminghao/fourth-spark"
export const MAX_DOWNLOAD_REDIRECTS = 10
export const DEFAULT_DOWNLOAD_TIMEOUT_MS = 60_000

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

/**
 * Validate archive path entries (from `tar -tzf`) and optional verbose mode
 * listing (from `tar -tvzf`) to reject Zip Slip (`..`), absolute paths, and
 * symlink / hardlink entries before extraction.
 */
export function validateTarArchiveEntries(pathsOutput: string, verboseOutput?: string): void {
  const paths = pathsOutput
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)

  for (const entryPath of paths) {
    if (entryPath.includes("\0")) {
      throw new Error(`Refusing unsafe archive entry containing NUL byte`)
    }
    if (entryPath.startsWith("/") || entryPath.startsWith("\\") || /^[A-Za-z]:/.test(entryPath)) {
      throw new Error(`Refusing unsafe absolute archive path: ${entryPath}`)
    }
    const segments = entryPath.split(/[\\/]+/)
    if (segments.includes("..")) {
      throw new Error(`Refusing unsafe path-traversal archive entry: ${entryPath}`)
    }
  }

  if (verboseOutput) {
    for (const rawLine of verboseOutput.split(/\r?\n/)) {
      const line = rawLine.trim()
      if (!line) continue
      const typeChar = line[0]
      if (typeChar === "l" || typeChar === "h") {
        throw new Error(`Refusing unsafe symlink/hardlink archive entry: ${line}`)
      }
    }
  }
}

function validateTarArchiveFile(archivePath: string): void {
  const pathsOut = execFileSync("tar", ["-tzf", archivePath], {
    stdio: "pipe",
    encoding: "utf-8",
    timeout: 30_000,
  })
  const verboseOut = execFileSync("tar", ["-tvzf", archivePath], {
    stdio: "pipe",
    encoding: "utf-8",
    timeout: 30_000,
  })
  validateTarArchiveEntries(pathsOut, verboseOut)
}

/**
 * Resolve and validate a redirect target URL, forbidding HTTPS -> HTTP
 * downgrades and non-HTTP(S) schemes.
 */
export function validateRedirectUrl(fromUrl: string, location: string): string {
  const source = new URL(fromUrl)
  const target = new URL(location, source)
  if (target.protocol !== "https:" && target.protocol !== "http:") {
    throw new Error(`Refusing redirect to unsupported protocol: ${target.protocol}`)
  }
  if (source.protocol === "https:" && target.protocol !== "https:") {
    throw new Error(`Refusing insecure HTTPS -> HTTP redirect downgrade: ${target.toString()}`)
  }
  return target.toString()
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
      execFileSync("npm", ["update", "-g", "fourth-spark"], { stdio: "inherit" })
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
      execFileSync(
        "powershell",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          "Expand-Archive -LiteralPath $args[0] -DestinationPath $args[1] -Force",
          tmpFile,
          extractDir,
        ],
        { stdio: "pipe", timeout: 60_000 },
      )
    } else {
      validateTarArchiveFile(tmpFile)
      execFileSync("tar", ["xzf", tmpFile, "-C", extractDir], { stdio: "pipe", timeout: 60_000 })
    }

    const binName = isWindows ? "fourth-spark.exe" : "fourth-spark"
    const extractedBin = join(extractDir, binName)
    if (!existsSync(extractedBin) || !lstatSync(extractedBin).isFile()) {
      throw new Error(`Extracted archive does not contain a regular ${binName} file`)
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

interface ParsedSemver {
  major: number
  minor: number
  patch: number
  prerelease: string[]
}

function parseSemver(raw: string): ParsedSemver | null {
  const cleaned = raw.trim().replace(/^v/i, "")
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(cleaned)
  if (!match) return null
  return {
    major: Number.parseInt(match[1], 10),
    minor: Number.parseInt(match[2], 10),
    patch: Number.parseInt(match[3], 10),
    prerelease: match[4] ? match[4].split(".") : [],
  }
}

function comparePrerelease(a: string[], b: string[]): number {
  if (a.length === 0 && b.length === 0) return 0
  if (a.length === 0) return 1 // Stable > pre-release
  if (b.length === 0) return -1 // Pre-release < stable

  const len = Math.max(a.length, b.length)
  for (let i = 0; i < len; i++) {
    const segA = a[i]
    const segB = b[i]
    if (segA === undefined) return -1
    if (segB === undefined) return 1
    if (segA === segB) continue

    const aNum = /^\d+$/.test(segA)
    const bNum = /^\d+$/.test(segB)
    if (aNum && bNum) {
      return Number.parseInt(segA, 10) > Number.parseInt(segB, 10) ? 1 : -1
    }
    if (aNum !== bNum) {
      return aNum ? -1 : 1
    }
    return segA > segB ? 1 : -1
  }
  return 0
}

/**
 * SemVer 2.0.0 comparison (including `-canary.N` pre-release identifiers).
 * Dev / git-hash builds always treat any valid release version as newer.
 */
export function isNewer(latest: string, current: string): boolean {
  const parsedLatest = parseSemver(latest)
  const parsedCurrent = parseSemver(current)
  if (!parsedCurrent) return true
  if (!parsedLatest) return false

  if (parsedLatest.major !== parsedCurrent.major) return parsedLatest.major > parsedCurrent.major
  if (parsedLatest.minor !== parsedCurrent.minor) return parsedLatest.minor > parsedCurrent.minor
  if (parsedLatest.patch !== parsedCurrent.patch) return parsedLatest.patch > parsedCurrent.patch
  return comparePrerelease(parsedLatest.prerelease, parsedCurrent.prerelease) > 0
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

export interface DownloadFileOptions {
  maxRedirects?: number
  timeoutMs?: number
}

export function downloadFile(url: string, dest: string, options: DownloadFileOptions = {}): Promise<void> {
  const maxRedirects = options.maxRedirects ?? MAX_DOWNLOAD_REDIRECTS
  const timeoutMs = options.timeoutMs ?? DEFAULT_DOWNLOAD_TIMEOUT_MS

  return new Promise((resolvePromise, rejectPromise) => {
    let settled = false
    let activeReq: ReturnType<typeof https.get> | null = null
    let activeFile: ReturnType<typeof createWriteStream> | null = null

    const finishReject = (err: Error) => {
      if (settled) return
      settled = true
      clearTimeout(overallTimer)
      activeReq?.destroy()
      activeFile?.destroy()
      try {
        rmSync(dest, { force: true })
      } catch {}
      rejectPromise(err)
    }

    const finishResolve = () => {
      if (settled) return
      settled = true
      clearTimeout(overallTimer)
      resolvePromise()
    }

    const overallTimer = setTimeout(() => {
      finishReject(new Error(`Download timed out after ${timeoutMs}ms`))
    }, timeoutMs)

    const follow = (href: string, redirectCount: number) => {
      if (settled) return
      let parsedUrl: URL
      try {
        parsedUrl = new URL(href)
      } catch (err) {
        finishReject(err instanceof Error ? err : new Error(String(err)))
        return
      }
      if (parsedUrl.protocol !== "https:" && parsedUrl.protocol !== "http:") {
        finishReject(new Error(`Unsupported download protocol: ${parsedUrl.protocol}`))
        return
      }

      const mod = parsedUrl.protocol === "https:" ? https : http
      const req = mod.get(href, { headers: { "User-Agent": "fourth-spark-upgrade" } }, (res: IncomingMessage) => {
        const status = res.statusCode ?? 0
        if (status >= 300 && status < 400 && res.headers.location) {
          res.resume()
          if (redirectCount >= maxRedirects) {
            finishReject(new Error(`Too many redirects (exceeded ${maxRedirects})`))
            return
          }
          let nextUrl: string
          try {
            nextUrl = validateRedirectUrl(href, res.headers.location)
          } catch (err) {
            finishReject(err instanceof Error ? err : new Error(String(err)))
            return
          }
          follow(nextUrl, redirectCount + 1)
          return
        }

        if (status !== 200) {
          res.resume()
          finishReject(new Error(`HTTP ${status}`))
          return
        }

        const file = createWriteStream(dest)
        activeFile = file

        res.on("error", (err) => {
          finishReject(err instanceof Error ? err : new Error(String(err)))
        })
        file.on("error", (err) => {
          finishReject(err instanceof Error ? err : new Error(String(err)))
        })
        file.on("finish", () => {
          file.close((closeErr) => {
            if (closeErr) finishReject(closeErr)
            else finishResolve()
          })
        })

        res.pipe(file)
      })

      activeReq = req
      req.setTimeout(timeoutMs, () => {
        finishReject(new Error(`Download socket timed out after ${timeoutMs}ms`))
      })
      req.on("error", (err) => {
        finishReject(err instanceof Error ? err : new Error(String(err)))
      })
    }

    follow(url, 0)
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
