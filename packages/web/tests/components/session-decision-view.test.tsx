import { afterEach, describe, expect, test } from "bun:test"
import { act, type ReactElement } from "react"
import { createRoot, type Root } from "react-dom/client"
import { SessionDecisionView } from "../../src/components/SessionDecisionView"
import type { Message } from "../../src/lib/api-client"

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

describe("SessionDecisionView", () => {
  const sampleMessages: Message[] = [
    {
      id: "u1",
      role: "user",
      parts: [{ type: "text", text: "优化导航栏空间" }],
    },
    {
      id: "a1",
      role: "assistant",
      parts: [
        {
          type: "tool",
          id: "t1",
          tool: "edit",
          state: { status: "completed", input: { filePath: "/repo/src/Layout.tsx" }, output: "ok" },
        },
        {
          type: "tool",
          id: "t2",
          tool: "bash",
          state: { status: "completed", input: { command: "bun test" }, output: "181 pass" },
        },
        { type: "text", text: "已完成导航栏空间优化，主区宽度提升 77%。" },
      ],
    },
  ]

  test("renders latest delivery summary, changed files, and collapses execution trail by default", () => {
    let jumpedTo: string | undefined = "not-called"
    const { container } = render(
      <SessionDecisionView
        messages={sampleMessages}
        todos={[]}
        projectRoot="/repo"
        onOpenTranscript={(id) => {
          jumpedTo = id
        }}
      />,
    )

    expect(container.textContent).toContain("已完成导航栏空间优化，主区宽度提升 77%。")
    expect(container.textContent).toContain("src/Layout.tsx")
    expect(container.textContent).toContain("执行轨迹")
    // Accordion collapsed initially: turn row is hidden
    expect(container.textContent).not.toContain("第 1 轮")

    // Expand accordion
    const trailToggle = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("执行轨迹"),
    )
    expect(trailToggle).toBeDefined()
    act(() => {
      trailToggle?.click()
    })
    expect(container.textContent).toContain("第 1 轮")

    // Expand turn 1 (also the latest turn) and verify conclusion reply is shown inside trail
    const turnToggle = Array.from(container.querySelectorAll("button")).find((b) => b.textContent?.includes("第 1 轮"))
    expect(turnToggle).toBeDefined()
    act(() => {
      turnToggle?.click()
    })
    expect(container.textContent).toContain("本轮结论回复（最新）")

    // Jump from turn row to transcript with anchor message id
    const jumpBtn = container.querySelector('button[aria-label="在完整对话中定位第 1 轮"]') as HTMLButtonElement
    act(() => {
      jumpBtn.click()
    })
    expect(jumpedTo).toBe("u1")
  })

  test("surfaces pending questions at the top of the decision view", () => {
    const messagesWithQuestion: Message[] = [
      { id: "u1", role: "user", parts: [{ type: "text", text: "帮我重构" }] },
      {
        id: "a1",
        role: "assistant",
        parts: [
          {
            type: "tool",
            id: "q1",
            tool: "question",
            state: {
              status: "pending",
              input: {
                questions: [{ question: "默认进入决策视图吗？", options: [{ label: "是的" }, { label: "保留原样" }] }],
              },
            },
          },
        ],
      },
    ]

    const { container } = render(
      <SessionDecisionView messages={messagesWithQuestion} todos={[]} onOpenTranscript={() => {}} />,
    )

    expect(container.textContent).toContain("需要你的确认（1）")
    expect(container.textContent).toContain("默认进入决策视图吗？")
  })
})
