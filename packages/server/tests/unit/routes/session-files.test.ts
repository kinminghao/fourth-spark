import { afterAll, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  buildPreviewHeaders,
  encodeFileRoutePath,
  isSensitivePath,
  resolveAllowedFilePath,
} from "../../../src/routes/sessions/files"

const sandboxDir = mkdtempSync(join(tmpdir(), "fs-session-files-test-"))
const primaryRoot = join(sandboxDir, "repo-a")
const secondaryRoot = join(sandboxDir, "repo-b")
const outsideDir = join(sandboxDir, "outside")

mkdirSync(join(primaryRoot, ".lark-slides", "screenshots"), { recursive: true })
mkdirSync(join(primaryRoot, "docs"), { recursive: true })
mkdirSync(join(primaryRoot, ".git"), { recursive: true })
mkdirSync(join(secondaryRoot, "out"), { recursive: true })
mkdirSync(outsideDir, { recursive: true })

writeFileSync(join(primaryRoot, ".lark-slides", "screenshots", "page-01.png"), Buffer.from([137, 80, 78, 71]))
writeFileSync(join(primaryRoot, "docs", "report.html"), "<html><body>ok</body></html>")
writeFileSync(join(primaryRoot, "docs", "slides.pdf"), "%PDF-1.4")
writeFileSync(join(primaryRoot, ".env"), "SECRET=1")
writeFileSync(join(primaryRoot, ".env.local"), "SECRET=2")
writeFileSync(join(primaryRoot, ".git", "config.txt"), "[core]")
writeFileSync(join(secondaryRoot, "out", "handoff.png"), Buffer.from([137, 80, 78, 71]))
writeFileSync(join(outsideDir, "secret.txt"), "top secret")
symlinkSync(join(outsideDir, "secret.txt"), join(primaryRoot, "docs", "escape.txt"))

afterAll(() => {
  rmSync(sandboxDir, { recursive: true, force: true })
})

describe("session file preview helpers", () => {
  test("isSensitivePath blocks .git, .ssh, and .env files while allowing normal dot-folders like .lark-slides", () => {
    expect(isSensitivePath(".git/config")).toBe(true)
    expect(isSensitivePath("sub/.ssh/id_rsa.txt")).toBe(true)
    expect(isSensitivePath(".env")).toBe(true)
    expect(isSensitivePath("apps/web/.env.production")).toBe(true)
    expect(isSensitivePath(".lark-slides/screenshots/page-01.png")).toBe(false)
    expect(isSensitivePath("docs/report.html")).toBe(false)
  })

  test("resolveAllowedFilePath serves untracked images, HTML, and PDF inside primary root", () => {
    const roots = [{ path: primaryRoot, isPrimary: true }]

    const png = resolveAllowedFilePath(".lark-slides/screenshots/page-01.png", roots)
    expect(png.ok).toBe(true)
    if (png.ok) {
      expect(png.file.ext).toBe(".png")
      expect(png.file.relPath).toBe(".lark-slides/screenshots/page-01.png")
      expect(png.file.isPrimaryRoot).toBe(true)
    }

    const html = resolveAllowedFilePath("docs/report.html", roots)
    expect(html.ok).toBe(true)
    if (html.ok) {
      expect(html.file.ext).toBe(".html")
    }

    const pdf = resolveAllowedFilePath(join(primaryRoot, "docs", "slides.pdf"), roots)
    expect(pdf.ok).toBe(true)
    if (pdf.ok) {
      expect(pdf.file.ext).toBe(".pdf")
      expect(pdf.file.isPrimaryRoot).toBe(true)
    }
  })

  test("resolveAllowedFilePath supports absolute path in secondary registered repo root", () => {
    const roots = [
      { path: primaryRoot, isPrimary: true },
      { path: secondaryRoot, isPrimary: false },
    ]
    const res = resolveAllowedFilePath(join(secondaryRoot, "out", "handoff.png"), roots)
    expect(res.ok).toBe(true)
    if (res.ok) {
      expect(res.file.isPrimaryRoot).toBe(false)
      expect(res.file.relPath).toBe("out/handoff.png")
    }
  })

  test("resolveAllowedFilePath rejects traversal, symlinks, outside absolute paths, sensitive files, and disallowed extensions", () => {
    const roots = [{ path: primaryRoot, isPrimary: true }]

    const traversal = resolveAllowedFilePath("../outside/secret.txt", roots)
    expect(traversal.ok).toBe(false)
    if (!traversal.ok) expect(traversal.status).toBe(403)

    const outsideAbs = resolveAllowedFilePath(join(outsideDir, "secret.txt"), roots)
    expect(outsideAbs.ok).toBe(false)
    if (!outsideAbs.ok) expect(outsideAbs.status).toBe(403)

    const symlink = resolveAllowedFilePath("docs/escape.txt", roots)
    expect(symlink.ok).toBe(false)
    if (!symlink.ok) expect(symlink.status).toBe(403)

    const gitFile = resolveAllowedFilePath(".git/config.txt", roots)
    expect(gitFile.ok).toBe(false)
    if (!gitFile.ok) expect(gitFile.status).toBe(403)

    const disallowedExt = resolveAllowedFilePath("archive.zip", roots)
    expect(disallowedExt.ok).toBe(false)
    if (!disallowedExt.ok) expect(disallowedExt.status).toBe(403)
  })

  test("buildPreviewHeaders sets sandbox CSP for HTML and SVG, inline disposition for PDF", () => {
    const htmlHeaders = buildPreviewHeaders(".html", "docs/报告 1.html")
    expect(htmlHeaders["Content-Type"]).toBe("text/html; charset=utf-8")
    expect(htmlHeaders["Content-Security-Policy"]).toContain("sandbox")
    expect(htmlHeaders["Content-Security-Policy"]).toContain("allow-scripts")
    expect(htmlHeaders["Content-Security-Policy"]).not.toContain("allow-same-origin")
    expect(htmlHeaders["Content-Disposition"]).toContain("filename*=UTF-8''")

    const svgHeaders = buildPreviewHeaders(".svg", "chart.svg")
    expect(svgHeaders["Content-Security-Policy"]).toBe("sandbox")

    const pdfHeaders = buildPreviewHeaders(".pdf", "slides.pdf")
    expect(pdfHeaders["Content-Type"]).toBe("application/pdf")
    expect(pdfHeaders["Content-Security-Policy"]).toBeUndefined()
    expect(pdfHeaders["Content-Disposition"]).toContain("inline;")
  })

  test("encodeFileRoutePath encodes each segment without encoding slashes", () => {
    expect(encodeFileRoutePath("docs/my report/图 1.png")).toBe("docs/my%20report/%E5%9B%BE%201.png")
  })
})
