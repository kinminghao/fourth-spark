import { existsSync, realpathSync, statSync } from "node:fs"
import { dirname, extname, join, posix, resolve, sep } from "node:path"
import { EMBEDDED_WEB_ASSETS, HAS_EMBEDDED_WEB } from "../generated/embedded-assets"

const FALLBACK_MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".wasm": "application/wasm",
  ".webmanifest": "application/manifest+json",
  ".txt": "text/plain; charset=utf-8",
  ".map": "application/json; charset=utf-8",
}

export type StaticAssetSource =
  | { mode: "disk"; dir: string; reason: "env" | "fallback" }
  | { mode: "embedded"; assets: Record<string, string> }
  | { mode: "none" }

export interface ResolveStaticSourceOptions {
  env?: Record<string, string | undefined>
  execPath?: string
  cwd?: string
  hasEmbeddedWeb?: boolean
  embeddedWebAssets?: Record<string, string>
  onWarn?: (message: string, meta?: Record<string, unknown>) => void
}

export function resolveAssetsDir(
  env: Record<string, string | undefined> = process.env,
  execPath = process.execPath,
  cwd = process.cwd(),
): string {
  const fromEnv = env.FOURTH_SPARK_ASSETS_DIR?.trim()
  if (fromEnv) return resolve(fromEnv)
  try {
    return dirname(realpathSync(execPath))
  } catch {
    return cwd
  }
}

/**
 * Fallback extension MIME lookup, invoked ONLY when Bun.file().type is empty
 * or generic application/octet-stream.
 */
export function resolveContentType(pathname: string, detectedType?: string | null): string | undefined {
  const trimmed = detectedType?.trim() ?? ""
  const normalized = trimmed.toLowerCase()
  if (trimmed && normalized !== "application/octet-stream" && !normalized.startsWith("application/octet-stream;")) {
    return trimmed
  }
  const ext = extname(pathname).toLowerCase()
  return FALLBACK_MIME_TYPES[ext] ?? (trimmed || undefined)
}

/**
 * Normalize a URL pathname for static asset lookup and reject traversal or
 * malformed encodings.
 */
export function normalizeAssetPathname(rawPathname: string): string | null {
  let decoded: string
  try {
    decoded = decodeURIComponent(rawPathname)
  } catch {
    return null
  }

  if (decoded.includes("\0") || decoded.includes("\\")) {
    return null
  }

  if (decoded.split("/").some((segment) => segment === "..")) {
    return null
  }

  const withLeadingSlash = decoded.startsWith("/") ? decoded : `/${decoded}`
  const normalized = posix.normalize(withLeadingSlash)
  if (normalized === ".." || normalized.startsWith("/..")) {
    return null
  }
  return normalized
}

/**
 * Resolve frontend static asset source in strict priority order:
 * 1. Explicit STATIC_DIR env var (when index.html exists in it)
 * 2. Embedded $bunfs web assets (when compiled with web/dist)
 * 3. External fallback directory join(ASSETS_DIR, "public") (when index.html exists)
 * 4. None (server falls back to JSON health placeholder)
 */
export function resolveStaticAssetSource(options: ResolveStaticSourceOptions = {}): StaticAssetSource {
  const env = options.env ?? process.env
  const hasEmbeddedWeb = options.hasEmbeddedWeb ?? HAS_EMBEDDED_WEB
  const embeddedWebAssets = options.embeddedWebAssets ?? EMBEDDED_WEB_ASSETS

  const explicitDir = env.STATIC_DIR?.trim()
  if (explicitDir) {
    const resolvedExplicit = resolve(explicitDir)
    if (existsSync(join(resolvedExplicit, "index.html"))) {
      return { mode: "disk", dir: resolvedExplicit, reason: "env" }
    }
    const warn =
      options.onWarn ??
      ((message: string, meta?: Record<string, unknown>) => {
        console.warn(meta ? `${message} (${JSON.stringify(meta)})` : message)
      })
    warn("STATIC_DIR is set but missing index.html — falling back to embedded or default static assets", {
      staticDir: resolvedExplicit,
    })
  }

  if (hasEmbeddedWeb && Object.hasOwn(embeddedWebAssets, "/index.html") && embeddedWebAssets["/index.html"]) {
    return { mode: "embedded", assets: embeddedWebAssets }
  }

  const assetsDir = resolveAssetsDir(env, options.execPath, options.cwd)
  const fallbackDir = resolve(join(assetsDir, "public"))
  if (existsSync(join(fallbackDir, "index.html"))) {
    return { mode: "disk", dir: fallbackDir, reason: "fallback" }
  }

  return { mode: "none" }
}

function buildAssetHeaders(assetPath: string, detectedType?: string | null): Record<string, string> {
  const headers: Record<string, string> = {}
  const contentType = resolveContentType(assetPath, detectedType)
  if (contentType) {
    headers["Content-Type"] = contentType
  }
  if (assetPath.startsWith("/assets/")) {
    headers["Cache-Control"] = "public, max-age=31536000, immutable"
  } else if (assetPath === "/index.html") {
    headers["Cache-Control"] = "no-cache"
  }
  return headers
}

/**
 * Serve a static asset or SPA fallback response for the given URL pathname.
 */
export async function serveStaticRequest(source: StaticAssetSource, urlPathname: string): Promise<Response | null> {
  if (source.mode === "none") return null

  const normalized = normalizeAssetPathname(urlPathname)
  if (normalized === null) {
    return new Response("Not Found", { status: 404 })
  }

  if (normalized === "/api" || normalized.startsWith("/api/")) {
    return new Response("Not Found", { status: 404 })
  }

  if (normalized === "/.well-known" || normalized.startsWith("/.well-known/")) {
    return new Response("Not Found", { status: 404 })
  }

  const lookupPath = normalized === "/" ? "/index.html" : normalized

  if (source.mode === "embedded") {
    if (Object.hasOwn(source.assets, lookupPath)) {
      const file = Bun.file(source.assets[lookupPath])
      return new Response(file, {
        headers: buildAssetHeaders(lookupPath, file.type),
      })
    }

    return new Response(Bun.file(source.assets["/index.html"]), {
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-cache",
      },
    })
  }

  const rootDir = resolve(source.dir)
  const filePath = resolve(rootDir, lookupPath.slice(1))
  if (filePath !== rootDir && !filePath.startsWith(`${rootDir}${sep}`)) {
    return new Response("Not Found", { status: 404 })
  }

  let realRootDir: string
  try {
    realRootDir = realpathSync(rootDir)
  } catch {
    return new Response("Not Found", { status: 404 })
  }

  if (existsSync(filePath)) {
    let realFilePath: string
    try {
      realFilePath = realpathSync(filePath)
    } catch {
      return new Response("Not Found", { status: 404 })
    }

    if (realFilePath !== realRootDir && !realFilePath.startsWith(`${realRootDir}${sep}`)) {
      return new Response("Not Found", { status: 404 })
    }

    if (statSync(realFilePath).isFile()) {
      const file = Bun.file(realFilePath)
      return new Response(file, {
        headers: buildAssetHeaders(lookupPath, file.type),
      })
    }
  }

  let realIndexPath: string
  try {
    realIndexPath = realpathSync(join(rootDir, "index.html"))
  } catch {
    return new Response("Not Found", { status: 404 })
  }
  if (realIndexPath !== realRootDir && !realIndexPath.startsWith(`${realRootDir}${sep}`)) {
    return new Response("Not Found", { status: 404 })
  }

  return new Response(Bun.file(realIndexPath), {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-cache",
    },
  })
}
