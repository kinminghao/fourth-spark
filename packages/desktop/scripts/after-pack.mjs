import { execFileSync } from "node:child_process"
import { chmodSync, existsSync, statSync } from "node:fs"
import { join } from "node:path"

const ARCH_NAMES = {
  0: "ia32",
  1: "x64",
  2: "armv7l",
  3: "arm64",
  4: "universal",
}

function expectedFileTokens(platform, arch) {
  if (platform === "darwin") {
    if (arch === "arm64") return ["Mach-O", "arm64"]
    if (arch === "x64") return ["Mach-O", "x86_64"]
  }
  if (platform === "linux") {
    if (arch === "arm64") return ["ELF", "aarch64"]
    if (arch === "x64") return ["ELF", "x86-64"]
  }
  return []
}

/**
 * electron-builder afterPack hook:
 * Verifies that `bin/fourth-spark` exists inside the packaged app resources,
 * has exact `0755` executable permissions, and matches the target OS/arch.
 */
export default async function afterPack(context) {
  const platform = context.electronPlatformName
  const arch =
    typeof context.arch === "number" ? (ARCH_NAMES[context.arch] ?? String(context.arch)) : String(context.arch)

  let resourcesDir
  if (platform === "darwin") {
    const productFilename = context.packager.appInfo.productFilename
    resourcesDir = join(context.appOutDir, `${productFilename}.app`, "Contents", "Resources")
  } else {
    resourcesDir = join(context.appOutDir, "resources")
  }

  const sidecarPath = join(resourcesDir, "bin", "fourth-spark")
  if (!existsSync(sidecarPath)) {
    throw new Error(`[after-pack] Missing sidecar binary at ${sidecarPath}`)
  }

  const initialStat = statSync(sidecarPath)
  if (!initialStat.isFile() || initialStat.size < 1024) {
    throw new Error(`[after-pack] Invalid sidecar binary at ${sidecarPath} (size=${initialStat.size})`)
  }

  chmodSync(sidecarPath, 0o755)
  const finalMode = statSync(sidecarPath).mode & 0o777
  if (finalMode !== 0o755) {
    throw new Error(`[after-pack] Expected mode 0755 on ${sidecarPath}, got 0${finalMode.toString(8)}`)
  }

  const expectedTokens = expectedFileTokens(platform, arch)
  if (expectedTokens.length > 0) {
    const fileOutput = execFileSync("file", ["-b", sidecarPath], { encoding: "utf-8" }).trim()
    for (const token of expectedTokens) {
      if (!fileOutput.toLowerCase().includes(token.toLowerCase())) {
        throw new Error(
          `[after-pack] Architecture/format mismatch for ${platform}-${arch}: expected "${token}" in "${fileOutput}"`,
        )
      }
    }
    console.log(`[after-pack] Verified ${sidecarPath} (0755, ${fileOutput})`)
  } else {
    console.log(`[after-pack] Verified ${sidecarPath} (0755)`)
  }
}
