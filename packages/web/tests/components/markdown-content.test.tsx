import { afterEach, describe, expect, test } from "bun:test"
import { act, type ReactElement } from "react"
import { createRoot, type Root } from "react-dom/client"
import { MarkdownContent } from "../../src/components/MarkdownContent"
import type { PreviewFileInfo } from "../../src/lib/markdown-links"

globalThis.IS_REACT_ACT_ENVIRONMENT = true

type Mounted = { container: HTMLDivElement; root: Root }
const mounted: Mounted[] = []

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

afterEach(() => {
  for (let view = mounted.pop(); view; view = mounted.pop()) {
    act(() => {
      view.root.unmount()
    })
    view.container.remove()
  }
})

describe("MarkdownContent", () => {
  test("turns file:// image link into clickable lightbox preview and file:// html link into onPreviewFile callback", () => {
    const opened: PreviewFileInfo[] = []
    const md = [
      "- 截图：[page-01-v13.png](file:///Users/demo/org_review/.lark-slides/screenshots/page-01-v13.png)",
      "- 报告：[report.html](file:///Users/demo/org_review/docs/report.html)",
      "- 外部：[飞书链接](https://potentia.feishu.cn/slides/abc)",
      "- 危险：[xss](javascript:alert(1))",
    ].join("\n")

    const { container } = render(
      <MarkdownContent
        fileContext={{
          repoId: "repo-1",
          sessionId: "sess-1",
          projectRoot: "/Users/demo/org_review",
          onPreviewFile: (info) => opened.push(info),
        }}
      >
        {md}
      </MarkdownContent>,
    )

    const links = Array.from(container.querySelectorAll("a"))
    const imgLink = links.find((a) => a.textContent === "page-01-v13.png")
    const htmlLink = links.find((a) => a.textContent === "report.html")
    const extLink = links.find((a) => a.textContent === "飞书链接")

    expect(imgLink).toBeDefined()
    expect(imgLink?.getAttribute("href")).toBe(
      "/api/repos/repo-1/sessions/sess-1/files/.lark-slides/screenshots/page-01-v13.png",
    )

    expect(htmlLink).toBeDefined()
    expect(htmlLink?.getAttribute("href")).toBe("/api/repos/repo-1/sessions/sess-1/files/docs/report.html")

    expect(extLink).toBeDefined()
    expect(extLink?.getAttribute("href")).toBe("https://potentia.feishu.cn/slides/abc")
    expect(extLink?.getAttribute("target")).toBe("_blank")

    // javascript: link must not produce an anchor with javascript: href
    const xssLink = links.find((a) => a.textContent === "xss")
    expect(xssLink).toBeUndefined()

    // Clicking image link opens ImageLightbox dialog
    act(() => {
      imgLink?.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }))
    })
    const dialog = container.querySelector('[role="dialog"]')
    expect(dialog).not.toBeNull()
    expect(dialog?.querySelector("img")?.getAttribute("src")).toBe(
      "/api/repos/repo-1/sessions/sess-1/files/.lark-slides/screenshots/page-01-v13.png",
    )

    // Clicking HTML link invokes onPreviewFile
    act(() => {
      htmlLink?.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }))
    })
    expect(opened).toHaveLength(1)
    expect(opened[0]).toEqual({
      url: "/api/repos/repo-1/sessions/sess-1/files/docs/report.html",
      name: "report.html",
      ext: ".html",
      path: "/Users/demo/org_review/docs/report.html",
    })
  })

  test("opens fallback modal when clicking HTML link without onPreviewFile", () => {
    const { container } = render(
      <MarkdownContent
        fileContext={{
          repoId: "repo-1",
          sessionId: "sess-1",
          projectRoot: "/Users/demo/org_review",
        }}
      >
        {"查看 [demo.html](./demo.html)"}
      </MarkdownContent>,
    )

    const link = container.querySelector("a")
    expect(link?.getAttribute("href")).toBe("/api/repos/repo-1/sessions/sess-1/files/demo.html")

    act(() => {
      link?.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }))
    })
    const iframe = container.querySelector("iframe")
    expect(iframe).not.toBeNull()
    expect(iframe?.getAttribute("src")).toBe("/api/repos/repo-1/sessions/sess-1/files/demo.html")
    expect(iframe?.getAttribute("sandbox")).toContain("allow-scripts")
  })
})
