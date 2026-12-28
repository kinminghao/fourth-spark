import { afterEach, describe, expect, test } from "bun:test"
import { act, type ReactElement } from "react"
import { createRoot, type Root } from "react-dom/client"
import { MemoryRouter, Route, Routes } from "react-router-dom"
import { FilePreviewModal } from "../../src/components/FilePreviewContent"
import { setMermaidRendererForTest } from "../../src/components/MermaidBlock"
import {
  buildStandalonePreviewUrl,
  getNewTabPreviewUrl,
  isAllowedPreviewUrl,
  parseStandalonePreviewSearch,
} from "../../src/lib/markdown-links"
import { PreviewPage } from "../../src/pages/PreviewPage"

globalThis.IS_REACT_ACT_ENVIRONMENT = true

type Mounted = { container: HTMLDivElement; root: Root }
const mounted: Mounted[] = []
const originalFetch = globalThis.fetch

function render(ui: ReactElement): Mounted {
  const container = document.createElement("div")
  document.body.appendChild(container)
  const root = createRoot(container)
  act(() => {
    root.render(ui)
  })
  const view = { container, root }
  mounted.push(view)
  return view
}

async function flush() {
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
  })
}

afterEach(() => {
  globalThis.fetch = originalFetch
  setMermaidRendererForTest(null)
  for (let view = mounted.pop(); view; view = mounted.pop()) {
    act(() => {
      view.root.unmount()
    })
    view.container.remove()
  }
})

describe("standalone preview URL helpers", () => {
  test("routes .md files to /preview while keeping .html/.pdf/images direct", () => {
    const mdFile = {
      url: "/api/repos/repo-1/sessions/sess-1/file?path=%2Ftmp%2Fdesign.md",
      name: "design.md",
      ext: ".md",
      path: "/tmp/design.md",
    }
    const mdTabUrl = getNewTabPreviewUrl(mdFile, { repoId: "repo-1", sessionId: "sess-1", projectRoot: "/tmp" })
    expect(mdTabUrl.startsWith("/preview?")).toBe(true)

    const parsed = parseStandalonePreviewSearch(mdTabUrl.slice("/preview".length))
    expect(parsed).toEqual({
      file: mdFile,
      repoId: "repo-1",
      sessionId: "sess-1",
      projectRoot: "/tmp",
    })

    const htmlFile = {
      url: "/api/repos/repo-1/sessions/sess-1/files/report.html",
      name: "report.html",
      ext: ".html",
      path: "report.html",
    }
    expect(getNewTabPreviewUrl(htmlFile)).toBe(htmlFile.url)
  })

  test("infers repoId and sessionId from session file URL when omitted from query", () => {
    const parsed = parseStandalonePreviewSearch(
      "?url=%2Fapi%2Frepos%2Frepo-42%2Fsessions%2Fsess-99%2Ffiles%2Fdocs%2Fguide.md",
    )
    expect(parsed).not.toBeNull()
    expect(parsed?.repoId).toBe("repo-42")
    expect(parsed?.sessionId).toBe("sess-99")
    expect(parsed?.file.name).toBe("guide.md")
    expect(parsed?.file.ext).toBe(".md")
  })

  test("rejects external and dangerous preview URLs", () => {
    expect(isAllowedPreviewUrl("https://evil.example/a.md")).toBe(false)
    expect(isAllowedPreviewUrl("//evil.example/api/a.md")).toBe(false)
    expect(isAllowedPreviewUrl("javascript:alert(1)")).toBe(false)
    expect(parseStandalonePreviewSearch("?url=https%3A%2F%2Fevil.example%2Fa.md")).toBeNull()
  })
})

describe("PreviewPage & FilePreviewModal", () => {
  test("FilePreviewModal points open-in-new-tab to /preview for markdown files", () => {
    globalThis.fetch = (async () => new Response("# Hello", { status: 200 })) as unknown as typeof fetch

    const file = {
      url: "/api/repos/repo-1/sessions/sess-1/files/README.md",
      name: "README.md",
      ext: ".md",
      path: "/repo/README.md",
    }
    const { container } = render(
      <FilePreviewModal
        file={file}
        fileContext={{ repoId: "repo-1", sessionId: "sess-1", projectRoot: "/repo" }}
        onClose={() => {}}
      />,
    )

    const link = Array.from(container.querySelectorAll("a")).find((a) => a.textContent?.includes("在新标签页打开"))
    expect(link).toBeDefined()
    expect(link?.getAttribute("href")?.startsWith("/preview?")).toBe(true)
  })

  test("PreviewPage renders styled Markdown and Mermaid diagrams with raw-file link", async () => {
    globalThis.fetch = (async () =>
      new Response(["# 架构设计", "", "```mermaid", "flowchart TB", "  A --> B", "```"].join("\n"), {
        status: 200,
      })) as unknown as typeof fetch
    setMermaidRendererForTest(async () => '<svg data-diagram="standalone"><g /></svg>')

    const rawUrl = "/api/repos/repo-1/sessions/sess-1/files/docs/arch.md"
    const previewUrl = buildStandalonePreviewUrl(
      { url: rawUrl, name: "arch.md", ext: ".md", path: "/repo/docs/arch.md" },
      { repoId: "repo-1", sessionId: "sess-1", projectRoot: "/repo" },
    )

    const { container } = render(
      <MemoryRouter initialEntries={[previewUrl]}>
        <Routes>
          <Route path="/preview" element={<PreviewPage />} />
        </Routes>
      </MemoryRouter>,
    )
    await flush()

    expect(container.querySelector(".markdown-body h1")?.textContent).toBe("架构设计")
    expect(container.querySelector('svg[data-diagram="standalone"]')).not.toBeNull()

    const rawLink = Array.from(container.querySelectorAll("a")).find((a) => a.textContent?.includes("查看原文"))
    expect(rawLink?.getAttribute("href")).toBe(rawUrl)
  })

  test("PreviewPage shows error state for disallowed URL", () => {
    const { container } = render(
      <MemoryRouter initialEntries={["/preview?url=https%3A%2F%2Fevil.example%2Fsecret.md"]}>
        <Routes>
          <Route path="/preview" element={<PreviewPage />} />
        </Routes>
      </MemoryRouter>,
    )
    expect(container.textContent).toContain("无法预览该文件")
  })
})
