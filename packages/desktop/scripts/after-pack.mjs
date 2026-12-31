import { chmodSync, existsSync, statSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { readBinaryHeader, verifyIcoHeader, verifySidecarBinaryHeader } from "./binary-header.mjs"
import { verifyPackagedBundles } from "./bundle-guard.mjs"

const scriptDir = dirname(fileURLToPath(import.meta.url))
const desktopDir = resolve(scriptDir, "..")

const ARCH_NAMES = {
  0: "ia32",
  1: "x64",
  2: "armv7l",
  3: "arm64",
  4: "universal",
}

/**
 * electron-builder afterPack hook:
 * Verifies that the bundled sidecar binary exists inside the packaged app resources,
 * has valid magic bytes & architecture (pure 64-byte header check, zero external `file(1)`),
 * enforces POSIX `0755` permissions on non-Windows hosts, and checks `tray/icon.ico` on win32.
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

  const targetOs = platform === "win32" ? "win" : platform
  const sidecarFilename = platform === "win32" ? `fourth-spark-linux-${arch}` : "fourth-spark"
  const sidecarPath = join(resourcesDir, "bin", sidecarFilename)

  if (!existsSync(sidecarPath)) {
    throw new Error(`[after-pack] Missing sidecar binary at ${sidecarPath}`)
  }

  const initialStat = statSync(sidecarPath)
  if (!initialStat.isFile() || initialStat.size < 1024) {
    throw new Error(`[after-pack] Invalid sidecar binary at ${sidecarPath} (size=${initialStat.size})`)
  }

  let modeLabel = "ntfs"
  if (process.platform !== "win32") {
    chmodSync(sidecarPath, 0o755)
    const finalMode = statSync(sidecarPath).mode & 0o777
    if (finalMode !== 0o755) {
      throw new Error(`[after-pack] Expected mode 0755 on ${sidecarPath}, got 0${finalMode.toString(8)}`)
    }
    modeLabel = "0755"
  }

  if (targetOs === "darwin" || targetOs === "linux" || targetOs === "win") {
    const header = readBinaryHeader(sidecarPath, 64)
    const verified = verifySidecarBinaryHeader(header, targetOs, arch)
    console.log(`[after-pack] Verified ${sidecarPath} (${modeLabel}, ${verified.format} ${verified.arch})`)
  } else {
    console.log(`[after-pack] Verified ${sidecarPath} (${modeLabel})`)
  }

  if (platform === "win32") {
    const icoPath = join(resourcesDir, "tray", "icon.ico")
    if (!existsSync(icoPath)) {
      throw new Error(`[after-pack] Missing Windows tray icon at ${icoPath}`)
    }
    const icoHeader = readBinaryHeader(icoPath, 16)
    const icoInfo = verifyIcoHeader(icoHeader)
    console.log(`[after-pack] Verified ${icoPath} (ICO, ${icoInfo.count} images)`)
  }

  const verifiedBundles = verifyPackagedBundles(resourcesDir, [desktopDir])
  console.log(`[after-pack] Verified packaged desktop bundles (${verifiedBundles}, zero inlined __dirname/build paths)`)
}
