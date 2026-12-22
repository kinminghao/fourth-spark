import { describe, expect, test } from "bun:test"
import { classifyMarkdownHref, markdownUrlTransform } from "../../src/lib/markdown-links"

describe("markdownUrlTransform", () => {
  test("preserves https, mailto, file, relative, and anchor URLs", () => {
    expect(markdownUrlTransform("https://example.com/a")).toBe("https://example.com/a")
    expect(markdownUrlTransform("mailto:a@b.com")).toBe("mailto:a@b.com")
    expect(markdownUrlTransform("file:///Users/demo/page-01.png")).toBe("file:///Users/demo/page-01.png")
    expect(markdownUrlTransform("./docs/report.html")).toBe("./docs/report.html")
    expect(markdownUrlTransform("#section-1")).toBe("#section-1")
  })

  test("blocks javascript, vbscript, and data URLs", () => {
    expect(markdownUrlTransform("javascript:alert(1)")).toBe("")
    expect(markdownUrlTransform("JAVASCRIPT:alert(1)")).toBe("")
    expect(markdownUrlTransform("data:text/html,<script>alert(1)</script>")).toBe("")
    expect(markdownUrlTransform("vbscript:msgbox(1)")).toBe("")
  })
})

describe("classifyMarkdownHref", () => {
  const ctx = {
    repoId: "repo-1",
    sessionId: "sess-1",
    projectRoot: "/Users/demo/org_review",
  }

  test("resolves file:// image inside projectRoot to path-based session file URL", () => {
    const res = classifyMarkdownHref("file:///Users/demo/org_review/.lark-slides/screenshots/page-01-v13.png", ctx)
    expect(res.kind).toBe("local-image")
    if (res.kind === "local-image") {
      expect(res.name).toBe("page-01-v13.png")
      expect(res.ext).toBe(".png")
      expect(res.url).toBe("/api/repos/repo-1/sessions/sess-1/files/.lark-slides/screenshots/page-01-v13.png")
    }
  })

  test("resolves file:// HTML and PDF outside projectRoot to query-based session file URL", () => {
    const html = classifyMarkdownHref("file:///Users/demo/other-repo/report%20v1.html#L10", ctx)
    expect(html.kind).toBe("local-file")
    if (html.kind === "local-file") {
      expect(html.name).toBe("report v1.html")
      expect(html.ext).toBe(".html")
      expect(html.hash).toBe("#L10")
      expect(html.url).toBe("/api/repos/repo-1/sessions/sess-1/file?path=%2FUsers%2Fdemo%2Fother-repo%2Freport+v1.html")
    }

    const pdf = classifyMarkdownHref("file:///Users/demo/org_review/out/page-01.pdf", ctx)
    expect(pdf.kind).toBe("local-file")
    if (pdf.kind === "local-file") {
      expect(pdf.ext).toBe(".pdf")
      expect(pdf.url).toBe("/api/repos/repo-1/sessions/sess-1/files/out/page-01.pdf")
    }
  })

  test("resolves relative paths with optional baseDir", () => {
    const res = classifyMarkdownHref("./charts/perf.html", { ...ctx, baseDir: "docs/reports" })
    expect(res.kind).toBe("local-file")
    if (res.kind === "local-file") {
      expect(res.localPath).toBe("docs/reports/charts/perf.html")
      expect(res.url).toBe("/api/repos/repo-1/sessions/sess-1/files/docs/reports/charts/perf.html")
    }
  })

  test("handles external URLs, anchors, and unsupported local files", () => {
    expect(classifyMarkdownHref("https://feishu.cn/slides/abc", ctx)).toEqual({
      kind: "external",
      href: "https://feishu.cn/slides/abc",
    })
    expect(classifyMarkdownHref("#summary", ctx)).toEqual({
      kind: "anchor",
      href: "#summary",
    })

    const zip = classifyMarkdownHref("file:///Users/demo/org_review/dist/bundle.zip", ctx)
    expect(zip.kind).toBe("local-unsupported")

    const noSession = classifyMarkdownHref("file:///Users/demo/org_review/out/page.png", {})
    expect(noSession.kind).toBe("local-unsupported")
  })
})
