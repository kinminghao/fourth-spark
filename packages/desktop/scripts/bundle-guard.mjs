import { closeSync, existsSync, openSync, readFileSync, readSync, realpathSync } from "node:fs"
import { join } from "node:path"

const FORBIDDEN_PATTERNS = [
  { name: "inlined var __dirname", regex: /\bvar\s+__dirname\s*=/ },
  { name: "inlined const __dirname", regex: /\bconst\s+__dirname\s*=/ },
  { name: "inlined let __dirname", regex: /\blet\s+__dirname\s*=/ },
  { name: "inlined var __filename", regex: /\bvar\s+__filename\s*=/ },
  { name: "inlined const __filename", regex: /\bconst\s+__filename\s*=/ },
  { name: "inlined let __filename", regex: /\blet\s+__filename\s*=/ },
]

function expandPathVariants(rawDir) {
  const variants = new Set()
  const candidates = [rawDir]
  try {
    const resolved = realpathSync(rawDir)
    if (resolved !== rawDir) candidates.push(resolved)
  } catch {
    // rawDir may not exist on disk in synthetic unit tests
  }

  for (const dir of candidates) {
    if (!dir) continue
    const posix = dir.replace(/\\/g, "/").replace(/\/+$/, "")
    const win = posix.replace(/\//g, "\\")
    const winEscaped = posix.replace(/\//g, "\\\\")
    if (posix) variants.add(posix)
    if (win) variants.add(win)
    if (winEscaped) variants.add(winEscaped)
  }
  return [...variants]
}

/**
 * Assert that a bundled CJS desktop entry (`main.cjs` / `preload.cjs`) does not
 * contain Bun-inlined `__dirname`/`__filename` declarations or build-machine
 * absolute paths that would break packaged apps at runtime.
 */
export function assertNoInlinedBuildPaths(content, label, buildDirs = []) {
  for (const { name, regex } of FORBIDDEN_PATTERNS) {
    if (regex.test(content)) {
      throw new Error(
        `[bundle-guard] Forbidden ${name} detected in ${label}. Use app.getAppPath() instead of __dirname/__filename.`,
      )
    }
  }

  for (const buildDir of buildDirs) {
    for (const variant of expandPathVariants(buildDir)) {
      if (content.includes(variant)) {
        throw new Error(
          `[bundle-guard] Build-machine absolute path "${variant}" leaked into ${label}. Remove static path inlining.`,
        )
      }
    }
  }
}

/**
 * Verify built desktop CJS bundles on disk (`dist/main.cjs` and `dist/preload.cjs`).
 */
export function verifyBundleFiles(distDir, buildDirs = []) {
  for (const filename of ["main.cjs", "preload.cjs"]) {
    const filePath = join(distDir, filename)
    if (!existsSync(filePath)) {
      throw new Error(`[bundle-guard] Missing expected bundle file: ${filePath}`)
    }
    const content = readFileSync(filePath, "utf-8")
    assertNoInlinedBuildPaths(content, filePath, buildDirs)
  }
}

/**
 * Zero-dependency reader for a single UTF-8 file inside an Electron `.asar` archive.
 */
export function readAsarFile(asarPath, entryPath) {
  const fd = openSync(asarPath, "r")
  try {
    const prefix = Buffer.alloc(16)
    const prefixRead = readSync(fd, prefix, 0, 16, 0)
    if (prefixRead < 16) {
      throw new Error(`[bundle-guard] Truncated ASAR header in ${asarPath}`)
    }

    const headerPicklePayloadSize = prefix.readUInt32LE(4)
    const jsonByteLen = prefix.readUInt32LE(12)
    const jsonBuf = Buffer.alloc(jsonByteLen)
    const jsonRead = readSync(fd, jsonBuf, 0, jsonByteLen, 16)
    if (jsonRead < jsonByteLen) {
      throw new Error(`[bundle-guard] Truncated ASAR JSON table in ${asarPath}`)
    }

    const header = JSON.parse(jsonBuf.toString("utf-8"))
    const segments = entryPath.replace(/^\/+/, "").split("/")
    let node = header
    for (const segment of segments) {
      node = node?.files?.[segment]
      if (!node) {
        throw new Error(`[bundle-guard] Entry "${entryPath}" not found in ${asarPath}`)
      }
    }

    if (typeof node.size !== "number" || node.offset === undefined) {
      throw new Error(`[bundle-guard] Entry "${entryPath}" in ${asarPath} is not a packed file`)
    }

    const dataStart = 8 + headerPicklePayloadSize
    const fileOffset = dataStart + Number(node.offset)
    const contentBuf = Buffer.alloc(node.size)
    const bytesRead = readSync(fd, contentBuf, 0, node.size, fileOffset)
    if (bytesRead < node.size) {
      throw new Error(`[bundle-guard] Truncated read for "${entryPath}" in ${asarPath}`)
    }
    return contentBuf.toString("utf-8")
  } finally {
    closeSync(fd)
  }
}

/**
 * Verify packaged `dist/main.cjs` and `dist/preload.cjs` inside `app.asar`
 * (or unpacked `resources/app/dist/` when ASAR is disabled).
 */
export function verifyPackagedBundles(resourcesDir, buildDirs = []) {
  const asarPath = join(resourcesDir, "app.asar")
  if (existsSync(asarPath)) {
    for (const entry of ["dist/main.cjs", "dist/preload.cjs"]) {
      const content = readAsarFile(asarPath, entry)
      assertNoInlinedBuildPaths(content, `${asarPath}:${entry}`, buildDirs)
    }
    return `asar:${asarPath}`
  }

  const unpackedDist = join(resourcesDir, "app", "dist")
  verifyBundleFiles(unpackedDist, buildDirs)
  return `dir:${unpackedDist}`
}
