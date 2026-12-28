import { getSessionAbsoluteFileUrl, getSessionFileUrl } from "./api-client"
import { getApiBaseUrl } from "./config"

export interface PreviewFileInfo {
  url: string
  name: string
  ext: string
  /** Relative or absolute path for display / resolving nested relative links */
  path?: string
}

export interface MarkdownFileContext {
  repoId?: string | null
  sessionId?: string | null
  projectRoot?: string | null
  /** Optional directory relative to projectRoot when previewing a markdown file */
  baseDir?: string | null
  onPreviewFile?: (info: PreviewFileInfo) => void
}

export const IMAGE_PREVIEW_EXTS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".bmp", ".ico"])
export const HTML_PREVIEW_EXTS = new Set([".html", ".htm"])
export const PDF_PREVIEW_EXTS = new Set([".pdf"])
export const STANDALONE_PREVIEW_EXTS = new Set([".md"])
export const TEXT_PREVIEW_EXTS = new Set([
  ".md",
  ".txt",
  ".log",
  ".csv",
  ".json",
  ".xml",
  ".yaml",
  ".yml",
  ".toml",
  ".css",
  ".js",
  ".mjs",
  ".ts",
  ".tsx",
  ".jsx",
  ".py",
  ".sh",
  ".sql",
])

export function isImageExtension(ext: string): boolean {
  return IMAGE_PREVIEW_EXTS.has(ext.toLowerCase())
}

export function isPreviewableFileExtension(ext: string): boolean {
  const lower = ext.toLowerCase()
  return (
    IMAGE_PREVIEW_EXTS.has(lower) ||
    HTML_PREVIEW_EXTS.has(lower) ||
    PDF_PREVIEW_EXTS.has(lower) ||
    TEXT_PREVIEW_EXTS.has(lower)
  )
}

const SAFE_URL_PROTOCOL = /^(https?|ircs?|mailto|xmpp|file)$/i
const EXTERNAL_URL_PROTOCOL = /^(https?|ircs?|mailto|xmpp):/i
const SCHEME_PREFIX = /^([a-zA-Z][a-zA-Z0-9+.-]*):/

/**
 * Custom urlTransform for react-markdown that preserves `file:` URLs so our
 * custom link/image renderers can rewrite them to session preview endpoints,
 * while continuing to block dangerous schemes like `javascript:` and `data:`.
 */
export function markdownUrlTransform(value: string): string {
  const colon = value.indexOf(":")
  const questionMark = value.indexOf("?")
  const numberSign = value.indexOf("#")
  const slash = value.indexOf("/")

  if (
    colon === -1 ||
    (slash !== -1 && colon > slash) ||
    (questionMark !== -1 && colon > questionMark) ||
    (numberSign !== -1 && colon > numberSign) ||
    SAFE_URL_PROTOCOL.test(value.slice(0, colon))
  ) {
    return value
  }

  return ""
}

function safeDecodeURIComponent(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

function splitPathAndSuffix(raw: string): { pathPart: string; hash: string } {
  const hashIdx = raw.indexOf("#")
  const hash = hashIdx >= 0 ? raw.slice(hashIdx) : ""
  const withoutHash = hashIdx >= 0 ? raw.slice(0, hashIdx) : raw
  const queryIdx = withoutHash.indexOf("?")
  const pathPart = queryIdx >= 0 ? withoutHash.slice(0, queryIdx) : withoutHash
  return { pathPart, hash }
}

function getExtension(filePath: string): string {
  const name = getBasename(filePath)
  const dot = name.lastIndexOf(".")
  if (dot <= 0) return ""
  return name.slice(dot).toLowerCase()
}

export function getBasename(filePath: string): string {
  const clean = filePath.replace(/[\\/]+$/, "")
  const idx = Math.max(clean.lastIndexOf("/"), clean.lastIndexOf("\\"))
  return idx >= 0 ? clean.slice(idx + 1) : clean
}

export function getDirname(filePath: string): string {
  const clean = filePath.replace(/\\/g, "/").replace(/\/+$/, "")
  const idx = clean.lastIndexOf("/")
  return idx >= 0 ? clean.slice(0, idx) : ""
}

function normalizePosixPath(input: string, isAbs: boolean): string {
  const parts = input.replace(/\\/g, "/").split("/")
  const stack: string[] = []
  for (const part of parts) {
    if (!part || part === ".") continue
    if (part === "..") {
      if (stack.length > 0 && stack[stack.length - 1] !== "..") {
        stack.pop()
      } else if (!isAbs) {
        stack.push("..")
      }
    } else {
      stack.push(part)
    }
  }
  return (isAbs ? "/" : "") + stack.join("/")
}

function parseFileUri(href: string): { path: string; hash: string } | null {
  if (!/^file:/i.test(href)) return null
  const { pathPart, hash } = splitPathAndSuffix(href)
  // Strip `file://localhost` or `file://`
  let rawPath = pathPart.replace(/^file:\/\//i, "")
  if (rawPath.toLowerCase().startsWith("localhost/")) {
    rawPath = rawPath.slice("localhost".length)
  }
  // Decode percent-encoded path segments
  const decoded = safeDecodeURIComponent(rawPath)
  if (!decoded) return null
  // Handle Windows drive letter like `/C:/foo` -> `C:/foo`
  const normalized = /^\/[A-Za-z]:\//.test(decoded) ? decoded.slice(1) : decoded
  return { path: normalized, hash }
}

function isAbsoluteLocalPath(p: string): boolean {
  return p.startsWith("/") || /^[A-Za-z]:[\\/]/.test(p)
}

function stripProjectRoot(absPath: string, projectRoot?: string | null): string | null {
  if (!projectRoot) return null
  const normRoot = projectRoot.replace(/\\/g, "/").replace(/\/+$/, "")
  const normAbs = absPath.replace(/\\/g, "/")
  if (normAbs.startsWith(`${normRoot}/`)) {
    return normAbs.slice(normRoot.length + 1)
  }
  return null
}

export type ClassifiedMarkdownLink =
  | { kind: "external"; href: string }
  | { kind: "anchor"; href: string }
  | { kind: "local-image"; url: string; name: string; ext: string; localPath: string; hash: string }
  | { kind: "local-file"; url: string; name: string; ext: string; localPath: string; hash: string }
  | { kind: "local-unsupported"; name: string; ext: string; localPath: string; hash: string }
  | { kind: "unknown"; href: string }

export function classifyMarkdownHref(rawHref: string | undefined, ctx?: MarkdownFileContext): ClassifiedMarkdownLink {
  const href = rawHref?.trim() ?? ""
  if (!href) return { kind: "unknown", href: "" }

  if (href.startsWith("#")) {
    return { kind: "anchor", href }
  }

  if (href.startsWith("//") || EXTERNAL_URL_PROTOCOL.test(href)) {
    return { kind: "external", href }
  }

  let localPath: string | null = null
  let hash = ""

  if (/^file:/i.test(href)) {
    const parsed = parseFileUri(href)
    if (!parsed) return { kind: "unknown", href }
    localPath = parsed.path
    hash = parsed.hash
  } else {
    const schemeMatch = href.match(SCHEME_PREFIX)
    // Ignore unknown URI schemes (e.g., `vscode:`, `cursor:`) except Windows drive letters `C:\...`
    if (schemeMatch && !(schemeMatch[1].length === 1 && /^[A-Za-z]:[\\/]/.test(href))) {
      return { kind: "unknown", href }
    }
    const split = splitPathAndSuffix(href)
    localPath = safeDecodeURIComponent(split.pathPart)
    hash = split.hash
  }

  if (!localPath) return { kind: "unknown", href }

  const isAbs = isAbsoluteLocalPath(localPath)
  const resolvedLocalPath = isAbs
    ? normalizePosixPath(localPath, localPath.startsWith("/"))
    : normalizePosixPath(ctx?.baseDir ? `${ctx.baseDir}/${localPath}` : localPath, false)

  const name = getBasename(resolvedLocalPath)
  const ext = getExtension(resolvedLocalPath)
  const repoId = ctx?.repoId
  const sessionId = ctx?.sessionId

  if (!repoId || !sessionId || !ext || !isPreviewableFileExtension(ext)) {
    return { kind: "local-unsupported", name: name || resolvedLocalPath, ext, localPath: resolvedLocalPath, hash }
  }

  let previewUrl: string
  if (isAbs) {
    const rel = stripProjectRoot(resolvedLocalPath, ctx?.projectRoot)
    previewUrl = rel
      ? getSessionFileUrl(repoId, sessionId, rel)
      : getSessionAbsoluteFileUrl(repoId, sessionId, resolvedLocalPath)
  } else if (resolvedLocalPath.startsWith("..")) {
    if (ctx?.projectRoot) {
      const joinedAbs = normalizePosixPath(`${ctx.projectRoot}/${resolvedLocalPath}`, true)
      previewUrl = getSessionAbsoluteFileUrl(repoId, sessionId, joinedAbs)
    } else {
      return { kind: "local-unsupported", name: name || resolvedLocalPath, ext, localPath: resolvedLocalPath, hash }
    }
  } else {
    previewUrl = getSessionFileUrl(repoId, sessionId, resolvedLocalPath)
  }

  if (isImageExtension(ext)) {
    return { kind: "local-image", url: previewUrl, name, ext, localPath: resolvedLocalPath, hash }
  }

  return { kind: "local-file", url: previewUrl, name, ext, localPath: resolvedLocalPath, hash }
}

const SESSION_FILE_URL_RE = /\/api\/repos\/([^/]+)\/sessions\/([^/]+)\/(?:file(?:\?|$)|files\/)/

export type StandalonePreviewContext = Pick<MarkdownFileContext, "repoId" | "sessionId" | "projectRoot">

export function isAllowedPreviewUrl(rawUrl: string): boolean {
  const url = rawUrl.trim()
  if (!url) return false
  if (url.startsWith("/api/") && !url.startsWith("//")) return true
  const apiBase = getApiBaseUrl()
  if (apiBase && url.startsWith(`${apiBase}/api/`)) return true
  return false
}

export function buildStandalonePreviewUrl(file: PreviewFileInfo, ctx?: StandalonePreviewContext): string {
  const params = new URLSearchParams()
  params.set("url", file.url)
  params.set("name", file.name)
  params.set("ext", file.ext)
  if (file.path) params.set("path", file.path)
  if (ctx?.repoId) params.set("repoId", ctx.repoId)
  if (ctx?.sessionId) params.set("sessionId", ctx.sessionId)
  if (ctx?.projectRoot) params.set("projectRoot", ctx.projectRoot)
  return `/preview?${params.toString()}`
}

export function getNewTabPreviewUrl(file: PreviewFileInfo, ctx?: StandalonePreviewContext): string {
  if (STANDALONE_PREVIEW_EXTS.has(file.ext.toLowerCase()) && isAllowedPreviewUrl(file.url)) {
    return buildStandalonePreviewUrl(file, ctx)
  }
  return file.url
}

export interface ParsedStandalonePreview {
  file: PreviewFileInfo
  repoId?: string
  sessionId?: string
  projectRoot?: string
}

export function parseStandalonePreviewSearch(search: string): ParsedStandalonePreview | null {
  const params = new URLSearchParams(search)
  const rawUrl = params.get("url")?.trim() ?? ""
  if (!isAllowedPreviewUrl(rawUrl)) return null

  const path = params.get("path")?.trim() || undefined
  const inferredSource = path ?? splitPathAndSuffix(rawUrl).pathPart
  const name = params.get("name")?.trim() || getBasename(inferredSource) || "file"
  const rawExt = params.get("ext")?.trim() || getExtension(name) || getExtension(inferredSource)
  const ext = rawExt.toLowerCase()

  let repoId = params.get("repoId")?.trim() || undefined
  let sessionId = params.get("sessionId")?.trim() || undefined
  const projectRoot = params.get("projectRoot")?.trim() || undefined

  if (!repoId || !sessionId) {
    const match = rawUrl.match(SESSION_FILE_URL_RE)
    if (match) {
      repoId = repoId ?? safeDecodeURIComponent(match[1])
      sessionId = sessionId ?? safeDecodeURIComponent(match[2])
    }
  }

  return {
    file: { url: rawUrl, name, ext, path },
    repoId,
    sessionId,
    projectRoot,
  }
}
