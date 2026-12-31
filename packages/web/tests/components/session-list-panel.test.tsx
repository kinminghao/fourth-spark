import { afterEach, describe, expect, mock, test } from "bun:test"
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { MemoryRouter } from "react-router-dom"
import {
  filterAndSortSessions,
  SessionListItem,
  type SessionListItemData,
  sortSessionsPinnedFirst,
} from "../../src/components/SessionListPanel"
import { useDraftStore } from "../../src/stores/draft-store"
import { useToastStore } from "../../src/stores/toast-store"

globalThis.IS_REACT_ACT_ENVIRONMENT = true

type Mounted = { container: HTMLDivElement; root: Root }
const mounted: Mounted[] = []
const originalClipboard = navigator.clipboard

function renderList(node: React.ReactNode): Mounted {
  const container = document.createElement("div")
  document.body.appendChild(container)
  const root = createRoot(container)
  act(() => {
    root.render(
      <MemoryRouter>
        <ul>{node}</ul>
      </MemoryRouter>,
    )
  })
  const view = { container, root }
  mounted.push(view)
  return view
}

afterEach(() => {
  while (mounted.length > 0) {
    const view = mounted.pop()
    if (!view) continue
    act(() => view.root.unmount())
    view.container.remove()
  }
  useDraftStore.setState({ drafts: {} })
  useToastStore.setState({ toasts: [] })
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: originalClipboard,
  })
})

describe("SessionListPanel helpers", () => {
  test("sortSessionsPinnedFirst orders pinned items descending before unpinned items by timestamp", () => {
    const items: SessionListItemData[] = [
      { id: "s1", title: "Old pinned", pinnedAt: 100, timeUpdated: 1000 },
      { id: "s2", title: "Latest unpinned", pinnedAt: null, timeUpdated: 9000 },
      { id: "s3", title: "Newer pinned", pinnedAt: 500, timeUpdated: 2000 },
      { id: "s4", title: "Older unpinned", pinnedAt: null, time: { updated: 3000 } },
    ]

    const sorted = sortSessionsPinnedFirst(items)
    expect(sorted.map((s) => s.id)).toEqual(["s3", "s1", "s2", "s4"])
  })

  test("filterAndSortSessions filters completed items in active mode and matches search across extra fields", () => {
    const items = [
      { id: "a", title: "部署检查", agent: "build", customAgentName: "总指挥官", completedAt: null, timeUpdated: 200 },
      { id: "b", title: "已完成任务", agent: "build", customAgentName: "总指挥官", completedAt: 999, timeUpdated: 500 },
      { id: "c", title: "代码审查", agent: "plan", customAgentName: "安全官", completedAt: null, timeUpdated: 300 },
    ]

    expect(filterAndSortSessions(items, { filter: "active", search: "" }).map((s) => s.id)).toEqual(["c", "a"])
    expect(filterAndSortSessions(items, { filter: "all", search: "" }).map((s) => s.id)).toEqual(["b", "c", "a"])
    expect(
      filterAndSortSessions(items, {
        filter: "all",
        search: "安全官",
        getSearchTexts: (s) => [s.customAgentName],
      }).map((s) => s.id),
    ).toEqual(["c"])
  })
})

describe("SessionListItem interactions", () => {
  test("supports pin, complete, inline rename, copy session JSON, draft preview, and pending badge", async () => {
    const writeText = mock(async (_text: string) => {})
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    })

    const onSelect = mock(() => {})
    const onRename = mock((_title: string) => {})
    const onToggleComplete = mock(() => {})
    const onTogglePin = mock(() => {})

    useDraftStore.getState().setDraft("sess-42", "未发送的草稿内容")

    const view = renderList(
      <SessionListItem
        session={{
          id: "sess-42",
          title: "初始标题",
          runtimeType: "codex",
          timeUpdated: Date.now(),
        }}
        isActive={false}
        status="idle"
        agentLabel="总指挥官"
        pendingBadgeCount={3}
        onSelect={onSelect}
        onRename={onRename}
        onToggleComplete={onToggleComplete}
        onTogglePin={onTogglePin}
      />,
    )

    expect(view.container.textContent).toContain("初始标题")
    expect(view.container.textContent).toContain("未发送的草稿内容")
    expect(view.container.textContent).toContain("3")

    const pinBtn = view.container.querySelector('button[title="置顶"]') as HTMLButtonElement
    const completeBtn = view.container.querySelector('button[title="标记完成"]') as HTMLButtonElement
    const renameBtn = view.container.querySelector('button[title="重命名"]') as HTMLButtonElement
    const copyBtn = view.container.querySelector('button[title="复制 Session JSON"]') as HTMLButtonElement

    expect(pinBtn).toBeTruthy()
    expect(completeBtn).toBeTruthy()
    expect(renameBtn).toBeTruthy()
    expect(copyBtn).toBeTruthy()

    act(() => {
      pinBtn.click()
      completeBtn.click()
      copyBtn.click()
    })

    await act(async () => {
      await Promise.resolve()
    })

    expect(onTogglePin).toHaveBeenCalledTimes(1)
    expect(onToggleComplete).toHaveBeenCalledTimes(1)
    expect(writeText).toHaveBeenCalledWith(JSON.stringify({ id: "sess-42", name: "初始标题" }, null, 2))
    expect(useToastStore.getState().toasts.some((t) => t.message === "已复制 Session JSON")).toBe(true)

    // Inline rename flow
    act(() => {
      renameBtn.click()
    })
    const input = view.container.querySelector('input[type="text"]') as HTMLInputElement
    expect(input).toBeTruthy()
    expect(input.value).toBe("初始标题")

    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set
      setter?.call(input, "重命名后的标题")
      input.dispatchEvent(new Event("input", { bubbles: true }))
    })
    act(() => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }))
    })

    expect(onRename).toHaveBeenCalledWith("重命名后的标题")
  })
})
