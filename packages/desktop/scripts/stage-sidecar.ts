import { execFileSync } from "node:child_process"
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import {
  readBinaryHeader,
  type SidecarTargetArch,
  type SidecarTargetOs,
  verifySidecarBinaryHeader,
} from "./binary-header"

const scriptDir = dirname(fileURLToPath(import.meta.url))
const desktopDir = resolve(scriptDir, "..")

interface StageArgs {
  binary?: string
  archive?: string
  os: SidecarTargetOs
  arch: SidecarTargetArch
}

function normalizeTargetOs(rawOs: string | undefined): SidecarTargetOs | null {
  switch (rawOs?.trim().toLowerCase()) {
    case "darwin":
    case "mac":
      return "darwin"
    case "linux":
      return "linux"
    case "win":
    case "win32":
    case "windows":
      return "win"
    default:
      return null
  }
}

function parseArgs(argv: string[]): StageArgs {
  let binary: string | undefined
  let archive: string | undefined
  let rawOs: string | undefined
  let rawArch: string | undefined

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === "--binary" && argv[i + 1]) {
      binary = argv[++i]
    } else if (arg.startsWith("--binary=")) {
      binary = arg.slice("--binary=".length)
    } else if (arg === "--archive" && argv[i + 1]) {
      archive = argv[++i]
    } else if (arg.startsWith("--archive=")) {
      archive = arg.slice("--archive=".length)
    } else if (arg === "--os" && argv[i + 1]) {
      rawOs = argv[++i]
    } else if (arg.startsWith("--os=")) {
      rawOs = arg.slice("--os=".length)
    } else if (arg === "--arch" && argv[i + 1]) {
      rawArch = argv[++i]
    } else if (arg.startsWith("--arch=")) {
      rawArch = arg.slice("--arch=".length)
    }
  }

  if (!binary && !archive) {
    throw new Error(
      "Usage: stage-sidecar.ts (--binary <path> | --archive <tar.gz>) --os <darwin|linux|win> --arch <arm64|x64>",
    )
  }
  if (binary && archive) {
    throw new Error("Specify either --binary or --archive, not both")
  }

  const normalizedOs = normalizeTargetOs(rawOs)
  if (!normalizedOs) {
    throw new Error(`Invalid --os "${rawOs ?? ""}". Expected darwin (mac), linux, or win (win32/windows).`)
  }
  if (rawArch !== "arm64" && rawArch !== "x64") {
    throw new Error(`Invalid --arch "${rawArch ?? ""}". Expected arm64 or x64.`)
  }

  return {
    binary: binary ? resolve(binary) : undefined,
    archive: archive ? resolve(archive) : undefined,
    os: normalizedOs,
    arch: rawArch,
  }
}

function toElectronBuilderOsKey(os: SidecarTargetOs): "mac" | "linux" | "win" {
  // electron-builder expands `${os}` to `platform.buildConfigurationKey` ("mac" | "linux" | "win")
  return os === "darwin" ? "mac" : os
}

function resolveTarExecutable(): string {
  if (process.platform === "win32") {
    // Prefer Windows built-in bsdtar (handles C:\ paths natively, unlike Git Bash GNU tar)
    const systemRoot = process.env.SystemRoot?.trim() || process.env.SYSTEMROOT?.trim() || "C:\\Windows"
    const winTar = `${systemRoot}\\System32\\tar.exe`
    if (existsSync(winTar)) {
      return winTar
    }
  }
  return "tar"
}

function main(): void {
  const args = parseArgs(process.argv.slice(2))
  const ebOs = toElectronBuilderOsKey(args.os)
  const destDir = join(desktopDir, "build", "staged-bin", `${ebOs}-${args.arch}`)
  const destFilename = args.os === "win" ? `fourth-spark-linux-${args.arch}` : "fourth-spark"
  const destPath = join(destDir, destFilename)

  let sourceBinary: string
  let tempExtractDir: string | null = null

  try {
    if (args.binary) {
      if (!existsSync(args.binary)) {
        throw new Error(`Sidecar binary not found: ${args.binary}`)
      }
      sourceBinary = args.binary
    } else if (args.archive) {
      if (!existsSync(args.archive)) {
        throw new Error(`Sidecar archive not found: ${args.archive}`)
      }
      tempExtractDir = mkdtempSync(join(tmpdir(), "fs-stage-sidecar-"))
      const tarBin = resolveTarExecutable()
      execFileSync(tarBin, ["-xzf", args.archive, "-C", tempExtractDir], { stdio: "inherit" })
      const candidate = join(tempExtractDir, "fourth-spark")
      if (!existsSync(candidate)) {
        throw new Error(`Archive ${args.archive} did not contain top-level "fourth-spark" executable`)
      }
      sourceBinary = candidate
    } else {
      throw new Error("Missing sidecar source")
    }

    const stat = statSync(sourceBinary)
    if (!stat.isFile() || stat.size < 1024) {
      throw new Error(`Invalid sidecar binary at ${sourceBinary} (size=${stat.size})`)
    }

    mkdirSync(destDir, { recursive: true })
    copyFileSync(sourceBinary, destPath)

    let modeLabel = "ntfs"
    if (process.platform !== "win32") {
      chmodSync(destPath, 0o755)
      const mode = statSync(destPath).mode & 0o777
      if (mode !== 0o755) {
        throw new Error(`Failed to set mode 0755 on ${destPath} (got 0${mode.toString(8)})`)
      }
      modeLabel = "0755"
    }

    const header = readBinaryHeader(destPath, 64)
    const verified = verifySidecarBinaryHeader(header, args.os, args.arch)
    console.log(
      `Staged sidecar: ${destPath} (${(stat.size / (1024 * 1024)).toFixed(1)} MB, ${modeLabel}, ${verified.format} ${verified.arch})`,
    )
  } finally {
    if (tempExtractDir) {
      rmSync(tempExtractDir, { recursive: true, force: true })
    }
  }
}

main()
