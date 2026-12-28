import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { act, type ReactElement } from "react"
import { createRoot, type Root } from "react-dom/client"
import { InputBar } from "../../src/components/InputBar"
import { SessionConversationBody } from "../../src/components/SessionConversationBody"
import { SessionDecisionView } from "../../src/components/SessionDecisionView"
import type { Message } from "../../src/lib/api-client"
import { useReviewCommentStore } from "../../src/stores/review-comment-store"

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

function setTextareaValue(textarea: HTMLTextAreaElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")?.set
  setter?.call(textarea, value)
  textarea.dispatchEvent(new Event("input", { bubbles: true }))
}

beforeEach(() => {
  window.localStorage.clear()
  useReviewCommentStore.setState({
    commentsBySession: {},
    activeComposerBlockKey: null,
    annotationMode: false,
  })
})

afterEach(() => {
  for (let view = mounted.pop(); view; view = mounted.pop()) {
    act(() => {
      view.root.unmount()
    })
    view.container.remove()
  }
})

const longDeliveryMessages: Message[] = [
  { id: "u1", role: "user", parts: [{ type: "text", text: "给我一个设计方案" }] },
  {
    id: "a1",
    role: "assistant",
    parts: [
      {
        type: "text",
        text: [
          "## 一、数据模型",
          "",
          "这里采用本地存储保存草稿。",
          "",
          "> 注意：引用块内部不应重复出现批注按钮。",
          "",
          "- 第一条：支持段落批注",
          "- 第二条：发送后折叠管理",
        ].join("\n"),
      },
    ],
  },
]

describe("Inbox paragraph comments workflow", () => {
  test("does NOT enable paragraph comments by default or in transcript mode", () => {
    const { container: defaultContainer } = render(
      <SessionDecisionView sessionId="s1" messages={longDeliveryMessages} todos={[]} onOpenTranscript={() => {}} />,
    )
    expect(defaultContainer.querySelectorAll('button[aria-label="批注此段"]')).toHaveLength(0)

    const { container: transcriptContainer } = render(
      <SessionConversationBody
        sessionId="s1"
        messages={longDeliveryMessages}
        todos={[]}
        mode="transcript"
        onModeChange={() => {}}
        enableParagraphComments
      />,
    )
    expect(transcriptContainer.querySelectorAll('button[aria-label="批注此段"]')).toHaveLength(0)
  })

  test("annotates paragraphs in Inbox decision view, batches them on send, and folds them after sending", async () => {
    const sentPayloads: string[] = []

    const { container } = render(
      <div>
        <SessionDecisionView
          sessionId="s1"
          messages={longDeliveryMessages}
          todos={[]}
          enableParagraphComments
          onOpenTranscript={() => {}}
        />
        <InputBar
          repoId="r1"
          sessionId="s1"
          messages={longDeliveryMessages}
          status="idle"
          enableParagraphComments
          annotationMessageId="a1"
          onSend={async (content) => {
            sentPayloads.push(content)
            return true
          }}
        />
      </div>,
    )

    // Blocks: h2 + p + blockquote (1, NOT 2) + 2 li = 5 annotatable blocks
    const triggers = Array.from(container.querySelectorAll('button[aria-label="批注此段"]')) as HTMLButtonElement[]
    expect(triggers).toHaveLength(5)

    // Comment on the paragraph ("这里采用本地存储保存草稿。")
    act(() => {
      triggers[1].click()
    })
    const composer1 = container.querySelector('textarea[aria-label="输入段落批注"]') as HTMLTextAreaElement
    expect(composer1).not.toBeNull()
    act(() => {
      setTextareaValue(composer1, "需要限制最大缓存会话数")
    })
    const saveBtn1 = Array.from(container.querySelectorAll("button")).find((b) => b.textContent?.includes("保存批注"))
    act(() => {
      saveBtn1?.click()
    })

    // Comment on the first list item
    const triggersAfterFirst = Array.from(
      container.querySelectorAll('button[aria-label="批注此段"]'),
    ) as HTMLButtonElement[]
    act(() => {
      triggersAfterFirst[3].click()
    })
    const composer2 = container.querySelector('textarea[aria-label="输入段落批注"]') as HTMLTextAreaElement
    act(() => {
      setTextareaValue(composer2, "列表项也要带定位按钮")
    })
    const saveBtn2 = Array.from(container.querySelectorAll("button")).find((b) => b.textContent?.includes("保存批注"))
    act(() => {
      saveBtn2?.click()
    })

    // Tray shows 2 pending comments
    expect(container.textContent).toContain("待发批注 (2)")

    // Add an optional overall note in InputBar and click "汇总发送"
    const mainInput = container.querySelector('textarea[placeholder*="已批注的 2 处内容"]') as HTMLTextAreaElement
    expect(mainInput).not.toBeNull()
    act(() => {
      setTextareaValue(mainInput, "请按这两点修改后重新输出")
    })

    const sendAllBtn = Array.from(container.querySelectorAll("button")).find((b) => b.textContent?.includes("汇总发送"))
    expect(sendAllBtn).toBeDefined()
    await act(async () => {
      sendAllBtn?.click()
    })

    expect(sentPayloads).toHaveLength(1)
    expect(sentPayloads[0]).toContain("一、数据模型")
    expect(sentPayloads[0]).toContain("这里采用本地存储保存草稿。")
    expect(sentPayloads[0]).toContain("需要限制最大缓存会话数")
    expect(sentPayloads[0]).toContain("第一条：支持段落批注")
    expect(sentPayloads[0]).toContain("列表项也要带定位按钮")
    expect(sentPayloads[0]).toContain("请按这两点修改后重新输出")

    // After sending: pending tray is gone and sent comments are collapsed
    expect(container.textContent).not.toContain("待发批注")
    expect(container.textContent).toContain("已发批注 (2)")
    // Collapsed by default: the sent comment body inside the collapsed tray is hidden until expanded
    const sentToggle = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("已发批注 (2)"),
    )
    expect(sentToggle?.getAttribute("aria-expanded")).toBe("false")

    // Expand sent comments manager and toggle resolved state
    act(() => {
      sentToggle?.click()
    })
    expect(sentToggle?.getAttribute("aria-expanded")).toBe("true")
    const resolveBtn = container.querySelector('button[aria-label="标为已核对"]') as HTMLButtonElement
    expect(resolveBtn).not.toBeNull()
    act(() => {
      resolveBtn.click()
    })
    expect(container.textContent).toContain("已核对 1/2")
  })
})
