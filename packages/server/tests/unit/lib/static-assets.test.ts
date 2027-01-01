import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  normalizeAssetPathname,
  resolveContentType,
  resolveStaticAssetSource,
  serveStaticRequest,
} from "../../../src/lib/static-assets"

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe("static-assets resolution priority", () => {
  test("prefers explicit STATIC_DIR (with index.html) over embedded and fallback disk", () => {
    const envDir = makeTempDir("fs-static-env-")
    const assetsDir = makeTempDir("fs-assets-")
    const fallbackPublic = join(assetsDir, "public")
    mkdirSync(fallbackPublic, { recursive: true })
    writeFileSync(join(envDir, "index.html"), "<html>env</html>")
    writeFileSync(join(fallbackPublic, "index.html"), "<html>fallback</html>")

    const source = resolveStaticAssetSource({
      env: { STATIC_DIR: envDir, FOURTH_SPARK_ASSETS_DIR: assetsDir },
      hasEmbeddedWeb: true,
      embeddedWebAssets: { "/index.html": "/$bunfs/root/index.html" },
    })

    expect(source).toEqual({ mode: "disk", dir: envDir, reason: "env" })
  })

  test("falls through to embedded assets with a warning when explicit STATIC_DIR has no index.html", () => {
    const emptyEnvDir = makeTempDir("fs-static-empty-")
    const embedded = { "/index.html": "/$bunfs/root/index.html" }
    const warnings: Array<{ message: string; meta?: Record<string, unknown> }> = []

    const source = resolveStaticAssetSource({
      env: { STATIC_DIR: emptyEnvDir },
      hasEmbeddedWeb: true,
      embeddedWebAssets: embedded,
      onWarn: (message, meta) => warnings.push({ message, meta }),
    })

    expect(source).toEqual({ mode: "embedded", assets: embedded })
    expect(warnings).toHaveLength(1)
    expect(warnings[0]?.message).toContain("STATIC_DIR")
    expect(warnings[0]?.message).toContain("index.html")
    expect(warnings[0]?.meta?.staticDir).toBe(emptyEnvDir)
  })

  test("prefers embedded assets over fallback join(ASSETS_DIR, 'public')", () => {
    const assetsDir = makeTempDir("fs-assets-")
    const fallbackPublic = join(assetsDir, "public")
    mkdirSync(fallbackPublic, { recursive: true })
    writeFileSync(join(fallbackPublic, "index.html"), "<html>fallback</html>")

    const embedded = { "/index.html": "/$bunfs/root/index.html" }
    const source = resolveStaticAssetSource({
      env: { FOURTH_SPARK_ASSETS_DIR: assetsDir },
      hasEmbeddedWeb: true,
      embeddedWebAssets: embedded,
    })

    expect(source).toEqual({ mode: "embedded", assets: embedded })
  })

  test("falls back to join(ASSETS_DIR, 'public') when embedded assets are absent", () => {
    const assetsDir = makeTempDir("fs-assets-")
    const fallbackPublic = join(assetsDir, "public")
    mkdirSync(fallbackPublic, { recursive: true })
    writeFileSync(join(fallbackPublic, "index.html"), "<html>fallback</html>")

    const source = resolveStaticAssetSource({
      env: { FOURTH_SPARK_ASSETS_DIR: assetsDir },
      hasEmbeddedWeb: false,
      embeddedWebAssets: {},
    })

    expect(source).toEqual({ mode: "disk", dir: fallbackPublic, reason: "fallback" })
  })

  test("returns none when no static assets exist anywhere", () => {
    const emptyAssetsDir = makeTempDir("fs-assets-empty-")

    const source = resolveStaticAssetSource({
      env: { FOURTH_SPARK_ASSETS_DIR: emptyAssetsDir },
      hasEmbeddedWeb: false,
      embeddedWebAssets: {},
    })

    expect(source).toEqual({ mode: "none" })
  })
})

describe("static-assets MIME fallback & path normalization", () => {
  test("preserves specific detected Content-Type and falls back only when empty or octet-stream", () => {
    expect(resolveContentType("/assets/app.js", "text/javascript;charset=utf-8")).toBe("text/javascript;charset=utf-8")
    expect(resolveContentType("/assets/app.js", "")).toBe("text/javascript; charset=utf-8")
    expect(resolveContentType("/assets/app.js", undefined)).toBe("text/javascript; charset=utf-8")
    expect(resolveContentType("/fonts/inter.woff2", "application/octet-stream")).toBe("font/woff2")
    expect(resolveContentType("/pkg/core.wasm", "application/octet-stream;charset=utf-8")).toBe("application/wasm")
    expect(resolveContentType("/site.webmanifest", "")).toBe("application/manifest+json")
    expect(resolveContentType("/logo.svg", "application/octet-stream")).toBe("image/svg+xml")
    expect(resolveContentType("/unknown.bin", "application/octet-stream")).toBe("application/octet-stream")
  })

  test("rejects path traversal, backslashes, NUL bytes, and malformed encodings", () => {
    expect(normalizeAssetPathname("/")).toBe("/")
    expect(normalizeAssetPathname("/assets//app.js")).toBe("/assets/app.js")
    expect(normalizeAssetPathname("/../etc/passwd")).toBeNull()
    expect(normalizeAssetPathname("/assets/../../etc/passwd")).toBeNull()
    expect(normalizeAssetPathname("/%2e%2e/etc/passwd")).toBeNull()
    expect(normalizeAssetPathname("/%2e%2e%2findex.html")).toBeNull()
    expect(normalizeAssetPathname("/\\..\\secret")).toBeNull()
    expect(normalizeAssetPathname("/foo%00.png")).toBeNull()
    expect(normalizeAssetPathname("/%E0%A4%A")).toBeNull()
  })
})

describe("serveStaticRequest", () => {
  test("serves embedded assets with caching, SPA fallback, and traversal/API 404 guards", async () => {
    const dir = makeTempDir("fs-embedded-sim-")
    const indexPath = join(dir, "index.html")
    const jsPath = join(dir, "app-hash.js")
    const fontPath = join(dir, "font.woff2")
    writeFileSync(indexPath, "<!doctype html><div id='root'>embedded</div>")
    writeFileSync(jsPath, "console.log('embedded')")
    writeFileSync(fontPath, Buffer.from([0x77, 0x4f, 0x46, 0x32]))

    const source = {
      mode: "embedded" as const,
      assets: {
        "/index.html": indexPath,
        "/assets/app-hash.js": jsPath,
        "/fonts/font.woff2": fontPath,
      },
    }

    const rootRes = await serveStaticRequest(source, "/")
    expect(rootRes?.status).toBe(200)
    expect(rootRes?.headers.get("Cache-Control")).toBe("no-cache")
    expect(await rootRes?.text()).toContain("embedded")

    const assetRes = await serveStaticRequest(source, "/assets/app-hash.js")
    expect(assetRes?.status).toBe(200)
    expect(assetRes?.headers.get("Cache-Control")).toBe("public, max-age=31536000, immutable")
    expect(assetRes?.headers.get("Content-Type")).toContain("javascript")
    expect(await assetRes?.text()).toBe("console.log('embedded')")

    const fontRes = await serveStaticRequest(source, "/fonts/font.woff2")
    expect(fontRes?.status).toBe(200)
    expect(fontRes?.headers.get("Cache-Control")).toBeNull()
    expect(fontRes?.headers.get("Content-Type")).toBe("font/woff2")

    // SPA fallback for client-side route
    const spaRes = await serveStaticRequest(source, "/repos/123/sessions/abc")
    expect(spaRes?.status).toBe(200)
    expect(spaRes?.headers.get("Cache-Control")).toBe("no-cache")
    expect(spaRes?.headers.get("Content-Type")).toContain("text/html")
    expect(await spaRes?.text()).toContain("embedded")

    // API paths must NOT fall back to index.html
    const apiRes = await serveStaticRequest(source, "/api/does-not-exist")
    expect(apiRes?.status).toBe(404)

    // Path traversal must return 404 (not SPA fallback)
    const traversalRes = await serveStaticRequest(source, "/%2e%2e/etc/passwd")
    expect(traversalRes?.status).toBe(404)
  })

  test("serves disk assets safely and rejects sibling-prefix traversal", async () => {
    const parent = makeTempDir("fs-disk-parent-")
    const publicDir = join(parent, "public")
    const siblingDir = join(parent, "public-secret")
    mkdirSync(join(publicDir, "assets"), { recursive: true })
    mkdirSync(siblingDir, { recursive: true })
    writeFileSync(join(publicDir, "index.html"), "<html>disk</html>")
    writeFileSync(join(publicDir, "assets", "main.css"), "body { color: red; }")
    writeFileSync(join(siblingDir, "secret.txt"), "top-secret")

    const source = { mode: "disk" as const, dir: publicDir, reason: "env" as const }

    const cssRes = await serveStaticRequest(source, "/assets/main.css")
    expect(cssRes?.status).toBe(200)
    expect(cssRes?.headers.get("Cache-Control")).toBe("public, max-age=31536000, immutable")
    expect(cssRes?.headers.get("Content-Type")).toContain("text/css")

    const dirRes = await serveStaticRequest(source, "/assets")
    expect(dirRes?.status).toBe(200)
    expect(await dirRes?.text()).toBe("<html>disk</html>")

    const traversalRes = await serveStaticRequest(source, "/../public-secret/secret.txt")
    expect(traversalRes?.status).toBe(404)

    // Symlink pointing outside STATIC_DIR must be rejected with 404 (not served, not SPA fallback)
    symlinkSync(join(siblingDir, "secret.txt"), join(publicDir, "escaped-link.txt"))
    const escapedSymlinkRes = await serveStaticRequest(source, "/escaped-link.txt")
    expect(escapedSymlinkRes?.status).toBe(404)

    // Symlink remaining inside STATIC_DIR continues to work
    symlinkSync(join(publicDir, "assets", "main.css"), join(publicDir, "assets", "alias.css"))
    const internalSymlinkRes = await serveStaticRequest(source, "/assets/alias.css")
    expect(internalSymlinkRes?.status).toBe(200)
    expect(await internalSymlinkRes?.text()).toBe("body { color: red; }")
  })

  test("returns 404 for /.well-known and /.well-known/* in both embedded and disk modes", async () => {
    const dir = makeTempDir("fs-well-known-")
    const indexPath = join(dir, "index.html")
    writeFileSync(indexPath, "<!doctype html><div id='root'>spa</div>")

    const embeddedSource = {
      mode: "embedded" as const,
      assets: { "/index.html": indexPath },
    }
    const diskSource = {
      mode: "disk" as const,
      dir,
      reason: "env" as const,
    }

    for (const source of [embeddedSource, diskSource]) {
      for (const pathname of [
        "/.well-known",
        "/.well-known/oauth-protected-resource",
        "/.well-known/oauth-protected-resource/api/repos/repo-1/mcp/s/sess-1",
      ]) {
        const res = await serveStaticRequest(source, pathname)
        expect(res?.status).toBe(404)
      }
    }
  })

  test("serves Vianes self-hosted woff2 fonts, icons, and site.webmanifest with expected Content-Type in disk and embedded modes", async () => {
    const dir = makeTempDir("fs-vianes-public-")
    mkdirSync(join(dir, "fonts", "licenses"), { recursive: true })
    writeFileSync(join(dir, "index.html"), "<!doctype html><title>Vianes</title>")

    const fixtures: Array<{ route: string; relPath: string; body: Uint8Array | string; expectedMime: string }> = [
      {
        route: "/fonts/Geist.woff2",
        relPath: "fonts/Geist.woff2",
        body: Buffer.from("wOF2"),
        expectedMime: "font/woff2",
      },
      {
        route: "/fonts/GeistMono.woff2",
        relPath: "fonts/GeistMono.woff2",
        body: Buffer.from("wOF2"),
        expectedMime: "font/woff2",
      },
      {
        route: "/fonts/Inter.woff2",
        relPath: "fonts/Inter.woff2",
        body: Buffer.from("wOF2"),
        expectedMime: "font/woff2",
      },
      {
        route: "/fonts/licenses/Inter-OFL.txt",
        relPath: "fonts/licenses/Inter-OFL.txt",
        body: "SIL Open Font License 1.1",
        expectedMime: "text/plain",
      },
      { route: "/favicon.svg", relPath: "favicon.svg", body: "<svg></svg>", expectedMime: "image/svg+xml" },
      { route: "/favicon.ico", relPath: "favicon.ico", body: Buffer.from([0, 0, 1, 0]), expectedMime: "image/x-icon" },
      {
        route: "/favicon-32.png",
        relPath: "favicon-32.png",
        body: Buffer.from([0x89, 0x50, 0x4e, 0x47]),
        expectedMime: "image/png",
      },
      {
        route: "/apple-touch-icon.png",
        relPath: "apple-touch-icon.png",
        body: Buffer.from([0x89, 0x50, 0x4e, 0x47]),
        expectedMime: "image/png",
      },
      {
        route: "/vianes-any-192.png",
        relPath: "vianes-any-192.png",
        body: Buffer.from([0x89, 0x50, 0x4e, 0x47]),
        expectedMime: "image/png",
      },
      {
        route: "/site.webmanifest",
        relPath: "site.webmanifest",
        body: '{"name":"Vianes","theme_color":"#C34718"}',
        expectedMime: "application/manifest+json",
      },
    ]

    const embeddedMap: Record<string, string> = { "/index.html": join(dir, "index.html") }
    for (const f of fixtures) {
      const fullPath = join(dir, f.relPath)
      writeFileSync(fullPath, f.body)
      embeddedMap[f.route] = fullPath
    }

    const sources = [
      { mode: "disk" as const, dir, reason: "env" as const },
      { mode: "embedded" as const, assets: embeddedMap },
    ]

    for (const source of sources) {
      for (const f of fixtures) {
        const res = await serveStaticRequest(source, f.route)
        expect(res?.status).toBe(200)
        expect(res?.headers.get("Content-Type") ?? "").toContain(f.expectedMime)
      }
    }
  })
})
