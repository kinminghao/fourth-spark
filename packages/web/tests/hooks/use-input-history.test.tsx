import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test"
import { act, type ReactElement, useRef, useState } from "react"
import { createRoot, type Root } from "react-dom/client"
import { InputBar } from "../../src/components/InputBar"
import { useInputHistory } from "../../src/hooks/use-input-history"
import { useDraftStore } from "../../src/stores/draft-store"
import { useInputHistoryStore } from "../../src/stores/input-history-store"
import { useRepoStore } from "../../src/stores/repo-store"
import { useSessionStore } from "../../src/stores/session-store"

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

async function flushPromises(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 10))
  })
}

function setTextareaValue(textarea: HTMLTextAreaElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set
  act(() => {
    setter?.call(textarea, value)
    textarea.dispatchEvent(new Event("input", { bubbles: true }))
  })
}

function pressKey(
  target: HTMLElement,
  key: string,
  opts: { altKey?: boolean; shiftKey?: boolean; ctrlKey?: boolean; metaKey?: boolean; isComposing?: boolean } = {},
): KeyboardEvent {
  const event = new KeyboardEvent("keydown", {
    key,
    altKey: opts.altKey ?? false,
    shiftKey: opts.shiftKey ?? false,
    ctrlKey: opts.ctrlKey ?? false,
    metaKey: opts.metaKey ?? false,
    bubbles: true,
    cancelable: true,
  })
  if (opts.isComposing) {
    Object.defineProperty(event, "isComposing", { value: true })
  }
  act(() => {
    target.dispatchEvent(event)
  })
  return event
}

function Harness({ resetKey = "s1" }: { resetKey?: string }) {
  const [value, setValue] = useState("")
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const history = useInputHistory({
    value,
    onChange: setValue,
    textareaRef,
    resetKey,
  })

  return (
    <div>
      <textarea
        ref={textareaRef}
        value={value}
        onChange={(e) => {
          setValue(e.target.value)
          history.resetNavigation()
        }}
        onKeyDown={(e) => {
          if (history.handleKeyDown(e)) return
          if (e.key === "Enter" && !e.shiftKey) {
            e.preventDefault()
            history.record(value)
            setValue("")
          }
        }}
      />
      <span data-testid="hint">{history.shortcutHint}</span>
    </div>
  )
}

beforeEach(() => {
  localStorage.clear()
  useInputHistoryStore.getState().clear()
  useDraftStore.setState({ drafts: {} })
})

afterEach(() => {
  while (mounted.length > 0) {
    const view = mounted.pop()
    if (!view) continue
    act(() => view.root.unmount())
    view.container.remove()
  }
  globalThis.fetch = originalFetch
})

describe("useInputHistory", () => {
  test("cycles history with Alt/Option+ArrowUp and ArrowDown while preserving unsent draft", () => {
    useInputHistoryStore.getState().record("first command")
    useInputHistoryStore.getState().record("second command")
    useInputHistoryStore.getState().record("third command")

    const { container } = render(<Harness />)
    const textarea = container.querySelector("textarea") as HTMLTextAreaElement

    setTextareaValue(textarea, "draft in progress")

    const up1 = pressKey(textarea, "ArrowUp", { altKey: true })
    expect(up1.defaultPrevented).toBe(true)
    expect(textarea.value).toBe("third command")

    pressKey(textarea, "ArrowUp", { altKey: true })
    expect(textarea.value).toBe("second command")

    pressKey(textarea, "ArrowUp", { altKey: true })
    expect(textarea.value).toBe("first command")

    // Clamps at oldest entry
    const upClamped = pressKey(textarea, "ArrowUp", { altKey: true })
    expect(upClamped.defaultPrevented).toBe(true)
    expect(textarea.value).toBe("first command")

    pressKey(textarea, "ArrowDown", { altKey: true })
    expect(textarea.value).toBe("second command")

    pressKey(textarea, "ArrowDown", { altKey: true })
    expect(textarea.value).toBe("third command")

    // Returning past newest restores unsent draft
    pressKey(textarea, "ArrowDown", { altKey: true })
    expect(textarea.value).toBe("draft in progress")

    // Pressing down again keeps draft intact
    const downIdle = pressKey(textarea, "ArrowDown", { altKey: true })
    expect(downIdle.defaultPrevented).toBe(true)
    expect(textarea.value).toBe("draft in progress")
  })

  test("ignores plain arrows, extra modifier keys, and IME composing state", () => {
    useInputHistoryStore.getState().record("saved entry")

    const { container } = render(<Harness />)
    const textarea = container.querySelector("textarea") as HTMLTextAreaElement
    setTextareaValue(textarea, "line 1\nline 2")

    expect(pressKey(textarea, "ArrowUp").defaultPrevented).toBe(false)
    expect(pressKey(textarea, "ArrowDown").defaultPrevented).toBe(false)
    expect(pressKey(textarea, "ArrowUp", { altKey: true, shiftKey: true }).defaultPrevented).toBe(false)
    expect(pressKey(textarea, "ArrowUp", { altKey: true, ctrlKey: true }).defaultPrevented).toBe(false)
    expect(pressKey(textarea, "ArrowUp", { altKey: true, metaKey: true }).defaultPrevented).toBe(false)
    expect(pressKey(textarea, "ArrowUp", { altKey: true, isComposing: true }).defaultPrevented).toBe(false)
    expect(textarea.value).toBe("line 1\nline 2")
  })

  test("treats manual edit after recall as new unsent draft", () => {
    useInputHistoryStore.getState().record("older")
    useInputHistoryStore.getState().record("latest")

    const { container } = render(<Harness />)
    const textarea = container.querySelector("textarea") as HTMLTextAreaElement

    pressKey(textarea, "ArrowUp", { altKey: true })
    expect(textarea.value).toBe("latest")

    // User edits the recalled prompt
    setTextareaValue(textarea, "latest edited")

    // Next Alt+Up saves edited text as draft and recalls latest again
    pressKey(textarea, "ArrowUp", { altKey: true })
    expect(textarea.value).toBe("latest")

    // Alt+Down restores the edited text without losing changes
    pressKey(textarea, "ArrowDown", { altKey: true })
    expect(textarea.value).toBe("latest edited")
  })

  test("resets navigation state when resetKey changes", () => {
    useInputHistoryStore.getState().record("entry-a")
    useInputHistoryStore.getState().record("entry-b")

    const view = render(<Harness resetKey="session-1" />)
    const textarea = view.container.querySelector("textarea") as HTMLTextAreaElement

    setTextareaValue(textarea, "session-1 draft")
    pressKey(textarea, "ArrowUp", { altKey: true })
    expect(textarea.value).toBe("entry-b")

    act(() => {
      view.root.render(<Harness resetKey="session-2" />)
    })

    // After switching resetKey, Alt+Down should not restore session-1's draft
    pressKey(textarea, "ArrowDown", { altKey: true })
    expect(textarea.value).toBe("entry-b")
  })

  test("integrates with InputBar to record sent messages and share history across instances", async () => {
    globalThis.fetch = mock(
      async () => new Response(JSON.stringify({}), { status: 200, headers: { "Content-Type": "application/json" } }),
    ) as unknown as typeof fetch

    useRepoStore.setState({ activeRepoId: "repo-1" })
    useSessionStore.setState({
      activeSessionId: "sess-1",
      sessions: [{ id: "sess-1", title: "Session 1", runtimeType: "opencode" }],
      sessionStatuses: { "sess-1": "idle" },
      messages: {},
    })

    const sent: string[] = []
    const onSend = mock(async (content: string) => {
      sent.push(content)
      return true
    })

    const { container } = render(<InputBar repoId="repo-1" sessionId="sess-1" status="idle" onSend={onSend} />)
    await flushPromises()

    const textarea = container.querySelector("textarea") as HTMLTextAreaElement
    setTextareaValue(textarea, "check test coverage")
    pressKey(textarea, "Enter")
    await flushPromises()

    expect(sent).toEqual(["check test coverage"])
    expect(textarea.value).toBe("")
    expect(useInputHistoryStore.getState().entries).toEqual(["check test coverage"])

    // Recall in another InputBar instance (e.g. Inbox reply box)
    const { container: inboxContainer } = render(
      <InputBar repoId="repo-2" sessionId="sess-2" status="idle" onSend={onSend} />,
    )
    await flushPromises()

    const inboxTextarea = inboxContainer.querySelector("textarea") as HTMLTextAreaElement
    pressKey(inboxTextarea, "ArrowUp", { altKey: true })
    expect(inboxTextarea.value).toBe("check test coverage")
    expect(useDraftStore.getState().drafts["sess-2"]).toBe("check test coverage")
  })
})
