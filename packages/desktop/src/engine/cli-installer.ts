import {
  accessSync,
  chmodSync,
  constants,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import type { CliInstallResult, CliInstallSkippedTarget } from "../shared/engine-types"
import { getDesktopDataDir } from "./desktop-config"
import { isDirInPath } from "./shell-path"

export const CLI_META_FILENAME = ".desktop-cli-meta.json"

export interface DesktopCliMeta {
  bundledVersion: string
  installedAt: string
  sourcePath: string
}

export interface InstallCliOptions {
  sourceBinaryPath: string
  bundledVersion: string
  dataDir?: string
  homeDir?: string
  platform?: NodeJS.Platform
  env?: Record<string, string | undefined>
  /** Current resolved PATH string used to check whether CLI is directly runnable. */
  resolvedPath?: string
  /** Override system symlink dir (defaults to /usr/local/bin on macOS). */
  systemBinDir?: string
  /** Optional target mode: "user" skips system dir, "system" attempts /usr/local/bin too. */
  target?: "user" | "system"
}

export function getInstalledCliPath(dataDir?: string, env?: Record<string, string | undefined>): string {
  const dir = dataDir ?? getDesktopDataDir(env)
  return join(dir, "bin", "fourth-spark")
}

export function getInstalledCliMetaPath(dataDir?: string, env?: Record<string, string | undefined>): string {
  const dir = dataDir ?? getDesktopDataDir(env)
  return join(dir, "bin", CLI_META_FILENAME)
}

export function readInstalledCliMeta(
  dataDir?: string,
  env?: Record<string, string | undefined>,
): DesktopCliMeta | null {
  const metaPath = getInstalledCliMetaPath(dataDir, env)
  if (!existsSync(metaPath)) return null
  try {
    const parsed = JSON.parse(readFileSync(metaPath, "utf-8")) as Partial<DesktopCliMeta>
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      typeof parsed.bundledVersion === "string" &&
      typeof parsed.installedAt === "string" &&
      typeof parsed.sourcePath === "string"
    ) {
      return {
        bundledVersion: parsed.bundledVersion,
        installedAt: parsed.installedAt,
        sourcePath: parsed.sourcePath,
      }
    }
    return null
  } catch {
    return null
  }
}

function atomicCopyExecutable(sourcePath: string, destPath: string): void {
  mkdirSync(dirname(destPath), { recursive: true })
  const tmpPath = `${destPath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  try {
    copyFileSync(sourcePath, tmpPath)
    chmodSync(tmpPath, 0o755)
    renameSync(tmpPath, destPath)
  } catch (err) {
    try {
      unlinkSync(tmpPath)
    } catch {
      // best-effort cleanup
    }
    throw err
  }
}

function atomicWriteJson(filePath: string, data: unknown): void {
  mkdirSync(dirname(filePath), { recursive: true })
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  try {
    writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o644 })
    renameSync(tmpPath, filePath)
  } catch (err) {
    try {
      unlinkSync(tmpPath)
    } catch {
      // best-effort cleanup
    }
    throw err
  }
}

/**
 * Safely create or replace a symlink at `linkPath -> targetPath`.
 * Refuses to overwrite an existing non-symlink regular file or directory.
 */
function ensureSafeSymlink(
  targetPath: string,
  linkPath: string,
): { created: boolean; skipped?: CliInstallSkippedTarget } {
  mkdirSync(dirname(linkPath), { recursive: true })
  try {
    const stat = lstatSync(linkPath)
    if (!stat.isSymbolicLink()) {
      return {
        created: false,
        skipped: {
          path: linkPath,
          reason: "Target already exists as a regular file or directory (refusing to overwrite)",
        },
      }
    }
    unlinkSync(linkPath)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code !== "ENOENT") {
      return {
        created: false,
        skipped: {
          path: linkPath,
          reason: err instanceof Error ? err.message : String(err),
        },
      }
    }
  }

  symlinkSync(targetPath, linkPath)
  return { created: true }
}

export function shellQuotePosix(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

/**
 * Build a POSIX-safe manual sudo command that guards against overwriting an
 * existing regular file and uses `ln -sfn` so symlinks to directories are never
 * dereferenced.
 */
export function buildSafeSystemSymlinkCommand(destBinary: string, systemBinLink: string): string {
  const qSrc = shellQuotePosix(destBinary)
  const qDst = shellQuotePosix(systemBinLink)
  const qDir = shellQuotePosix(dirname(systemBinLink))
  return `sudo sh -c 'if [ ! -e "$2" ] || [ -L "$2" ]; then mkdir -p "$3" && ln -sfn "$1" "$2"; else echo "Refusing to overwrite existing regular file: $2" >&2; exit 1; fi' -- ${qSrc} ${qDst} ${qDir}`
}

/**
 * Build `osascript` argv for macOS elevated symlink creation using `on run argv`
 * and AppleScript's `quoted form of`, completely eliminating AppleScript/shell
 * string interpolation vulnerabilities.
 */
export function buildMacElevatedSymlinkOsascriptArgs(sourceBinary: string, linkPath: string): string[] {
  const targetDir = dirname(linkPath)
  return [
    "-e",
    "on run argv",
    "-e",
    "set srcPath to item 1 of argv",
    "-e",
    "set dstPath to item 2 of argv",
    "-e",
    "set dstDir to item 3 of argv",
    "-e",
    'set shellCmd to "if [ ! -e " & quoted form of dstPath & " ] || [ -L " & quoted form of dstPath & " ]; then mkdir -p " & quoted form of dstDir & " && ln -sfn " & quoted form of srcPath & " " & quoted form of dstPath & "; else echo \'Refusing to overwrite existing regular file\' >&2; exit 1; fi"',
    "-e",
    "do shell script shellCmd with administrator privileges",
    "-e",
    "end run",
    "--",
    sourceBinary,
    linkPath,
    targetDir,
  ]
}

function isWritableDirectory(dirPath: string): boolean {
  try {
    const stat = lstatSync(dirPath)
    if (!stat.isDirectory()) return false
    accessSync(dirPath, constants.W_OK)
    return true
  } catch {
    return false
  }
}

/**
 * Atomically copy the bundled `fourth-spark` single binary into
 * `~/.fourth-spark/bin/fourth-spark` (0755) and wire PATH symlinks.
 *
 * IMPORTANT: Never symlinks directly into `.app/Contents/Resources` or an
 * AppImage FUSE mount, so `fourth-spark upgrade` and AppImage unmounts remain
 * completely safe.
 */
export function installCliFromBundledBinary(options: InstallCliOptions): CliInstallResult {
  const platform = options.platform ?? process.platform
  const env = options.env ?? process.env
  const homeDir = options.homeDir ?? env.HOME ?? homedir()
  const dataDir = options.dataDir ?? getDesktopDataDir(env)
  const destBinary = getInstalledCliPath(dataDir, env)
  const metaPath = getInstalledCliMetaPath(dataDir, env)

  if (!existsSync(options.sourceBinaryPath)) {
    return {
      ok: false,
      binaryPath: destBinary,
      symlinks: [],
      inPath: false,
      error: `Bundled fourth-spark binary not found at ${options.sourceBinaryPath}`,
    }
  }

  try {
    atomicCopyExecutable(options.sourceBinaryPath, destBinary)
    atomicWriteJson(metaPath, {
      bundledVersion: options.bundledVersion,
      installedAt: new Date().toISOString(),
      sourcePath: options.sourceBinaryPath,
    } satisfies DesktopCliMeta)
  } catch (err) {
    return {
      ok: false,
      binaryPath: destBinary,
      symlinks: [],
      inPath: false,
      error: err instanceof Error ? err.message : String(err),
    }
  }

  const symlinks: string[] = []
  const skippedTargets: CliInstallSkippedTarget[] = []
  let needsElevation = false
  let elevationCommand: string | undefined

  // Always link ~/.local/bin/fourth-spark -> ~/.fourth-spark/bin/fourth-spark
  const localBinLink = join(homeDir, ".local", "bin", "fourth-spark")
  try {
    const localRes = ensureSafeSymlink(destBinary, localBinLink)
    if (localRes.created) {
      symlinks.push(localBinLink)
    } else if (localRes.skipped) {
      skippedTargets.push(localRes.skipped)
    }
  } catch (err) {
    skippedTargets.push({
      path: localBinLink,
      reason: err instanceof Error ? err.message : String(err),
    })
  }

  // On macOS, also link /usr/local/bin/fourth-spark when safe and writable (unless target === "user")
  if (platform === "darwin" && options.target !== "user") {
    const systemBinDir = options.systemBinDir ?? "/usr/local/bin"
    const systemBinLink = join(systemBinDir, "fourth-spark")

    // P1-1: Check for an existing regular file/directory BEFORE checking directory writability
    // so elevated installation never bypasses the non-overwrite invariant.
    let blockedByExistingRegularFile = false
    try {
      const existingStat = lstatSync(systemBinLink)
      if (!existingStat.isSymbolicLink()) {
        blockedByExistingRegularFile = true
        skippedTargets.push({
          path: systemBinLink,
          reason: "Target already exists as a regular file or directory (refusing to overwrite)",
        })
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (code !== "ENOENT" && code !== "ENOTDIR") {
        // Unreadable/permission-restricted parent dir; allow writability check below to handle elevation.
      }
    }

    if (!blockedByExistingRegularFile) {
      if (isWritableDirectory(systemBinDir)) {
        try {
          const sysRes = ensureSafeSymlink(destBinary, systemBinLink)
          if (sysRes.created) {
            symlinks.push(systemBinLink)
          } else if (sysRes.skipped) {
            skippedTargets.push(sysRes.skipped)
          }
        } catch (err) {
          skippedTargets.push({
            path: systemBinLink,
            reason: err instanceof Error ? err.message : String(err),
          })
        }
      } else {
        needsElevation = true
        elevationCommand = buildSafeSystemSymlinkCommand(destBinary, systemBinLink)
      }
    }
  }

  const pathValue = options.resolvedPath ?? env.PATH ?? ""
  const candidateDirs = [dirname(destBinary), ...symlinks.map((link) => dirname(link))]
  const inPath = candidateDirs.some((dir) => isDirInPath(dir, pathValue))

  return {
    ok: true,
    binaryPath: destBinary,
    symlinks,
    inPath,
    ...(needsElevation ? { needsElevation, elevationCommand } : {}),
    ...(!inPath ? { pathExportHint: 'export PATH="$HOME/.fourth-spark/bin:$PATH"' } : {}),
    ...(skippedTargets.length > 0 ? { skippedTargets } : {}),
    version: options.bundledVersion,
  }
}

function parseSimpleSemver(version: string): [number, number, number] | null {
  const cleaned = version.trim().replace(/^v/, "").split("-")[0]
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(cleaned)
  if (!match) return null
  return [Number(match[1]), Number(match[2]), Number(match[3])]
}

export function isNewerSemver(candidate: string, current: string): boolean {
  const a = parseSimpleSemver(candidate)
  const b = parseSimpleSemver(current)
  if (!a || !b) return false
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] > b[i]
  }
  return false
}

/**
 * If the user previously installed the CLI via Desktop and the Desktop app was
 * updated to a newer version, refresh `~/.fourth-spark/bin/fourth-spark`.
 */
export function syncInstalledCliIfNeeded(options: {
  sourceBinaryPath: string
  bundledVersion: string
  dataDir?: string
  env?: Record<string, string | undefined>
}): boolean {
  const destBinary = getInstalledCliPath(options.dataDir, options.env)
  const meta = readInstalledCliMeta(options.dataDir, options.env)
  if (!meta || !existsSync(destBinary) || !existsSync(options.sourceBinaryPath)) {
    return false
  }
  if (!isNewerSemver(options.bundledVersion, meta.bundledVersion)) {
    return false
  }
  try {
    atomicCopyExecutable(options.sourceBinaryPath, destBinary)
    atomicWriteJson(getInstalledCliMetaPath(options.dataDir, options.env), {
      bundledVersion: options.bundledVersion,
      installedAt: new Date().toISOString(),
      sourcePath: options.sourceBinaryPath,
    } satisfies DesktopCliMeta)
    return true
  } catch {
    return false
  }
}
