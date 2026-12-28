import { afterEach, describe, expect, test } from "bun:test"
import { act, type ReactElement } from "react"
import { createRoot, type Root } from "react-dom/client"
import { MarkdownContent } from "../../src/components/MarkdownContent"
import { setMermaidRendererForTest } from "../../src/components/MermaidBlock"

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

async function flushMicrotasks() {
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
  })
}

afterEach(() => {
  setMermaidRendererForTest(null)
  for (let view = mounted.pop(); view; view = mounted.pop()) {
    act(() => {
      view.root.unmount()
    })
    view.container.remove()
  }
})

describe("MermaidBlock in MarkdownContent", () => {
  test("renders mermaid fenced code blocks as SVG while keeping normal code blocks as pre/code", async () => {
    const calls: Array<{ code: string; theme: string }> = []
    setMermaidRendererForTest(async (code, theme) => {
      calls.push({ code, theme })
      return `<svg data-diagram="ok"><text>${code.split("\n")[0]}</text></svg>`
    })

    const md = [
      "```mermaid",
      "flowchart TB",
      '  A["开始"] --> B["结束"]',
      "```",
      "",
      "```ts",
      "const x = 1",
      "```",
    ].join("\n")

    const { container } = render(<MarkdownContent>{md}</MarkdownContent>)
    await flushMicrotasks()

    expect(calls).toHaveLength(1)
    expect(calls[0]?.code).toBe('flowchart TB\n  A["开始"] --> B["结束"]')

    const block = container.querySelector('[data-testid="mermaid-block"]')
    expect(block).not.toBeNull()
    expect(block?.querySelector('svg[data-diagram="ok"]')).not.toBeNull()

    // Normal TS code block stays a plain <pre><code>
    const normalCode = container.querySelector("pre > code.language-ts")
    expect(normalCode).not.toBeNull()
    expect(normalCode?.textContent).toContain("const x = 1")
  })

  test("toggles between diagram view, source view, and zoomed lightbox", async () => {
    setMermaidRendererForTest(async () => '<svg data-diagram="zoom"><rect width="10" height="10" /></svg>')

    const { container } = render(<MarkdownContent>{"```mermaid\ngraph LR\n  A --> B\n```"}</MarkdownContent>)
    await flushMicrotasks()

    const block = container.querySelector('[data-testid="mermaid-block"]')
    expect(block?.querySelector('svg[data-diagram="zoom"]')).not.toBeNull()

    // Switch to source view
    const sourceBtn = Array.from(block?.querySelectorAll("button") ?? []).find((b) => b.textContent?.includes("源码"))
    expect(sourceBtn).toBeDefined()
    act(() => {
      sourceBtn?.click()
    })
    expect(block?.querySelector("pre.md-mermaid-source")?.textContent).toContain("graph LR")
    expect(block?.querySelector('svg[data-diagram="zoom"]')).toBeNull()

    // Switch back to diagram view
    const diagramBtn = Array.from(block?.querySelectorAll("button") ?? []).find((b) => b.textContent?.includes("图表"))
    expect(diagramBtn).toBeDefined()
    act(() => {
      diagramBtn?.click()
    })
    expect(block?.querySelector('svg[data-diagram="zoom"]')).not.toBeNull()

    // Open lightbox
    const expandBtn = block?.querySelector('button[aria-label="放大查看 Mermaid 图表"]') as HTMLButtonElement | null
    expect(expandBtn).not.toBeNull()
    act(() => {
      expandBtn?.click()
    })
    const dialog = container.querySelector('[role="dialog"][aria-label="Mermaid 图表预览"]')
    expect(dialog).not.toBeNull()
    expect(dialog?.querySelector('svg[data-diagram="zoom"]')).not.toBeNull()

    // Close lightbox
    const closeBtn = dialog?.querySelector('button[aria-label="关闭图表预览"]') as HTMLButtonElement | null
    act(() => {
      closeBtn?.click()
    })
    expect(container.querySelector('[role="dialog"][aria-label="Mermaid 图表预览"]')).toBeNull()
  })

  test("falls back gracefully to source code with warning when mermaid rendering fails", async () => {
    setMermaidRendererForTest(async () => {
      throw new Error("Syntax error in text")
    })

    const { container } = render(<MarkdownContent>{"```mermaid\ninvalid syntax\n```"}</MarkdownContent>)
    await flushMicrotasks()

    const block = container.querySelector('[data-testid="mermaid-block"]')
    expect(block?.textContent).toContain("Mermaid 渲染失败")
    expect(block?.textContent).toContain("Syntax error in text")
    expect(block?.querySelector("pre.md-mermaid-source")?.textContent).toBe("invalid syntax")
  })
})
