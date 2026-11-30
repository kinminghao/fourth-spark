import { afterEach, describe, expect, test } from "bun:test"
import { act, type ReactElement } from "react"
import { createRoot, type Root } from "react-dom/client"
import type { MessagePart } from "../../src/lib/api-client"

globalThis.IS_REACT_ACT_ENVIRONMENT = true

const { QuestionPanel } = await import("../../src/components/QuestionPanel")

type Mounted = { container: HTMLDivElement; root: Root }

const mounted: Mounted[] = []

function render(ui: ReactElement): HTMLDivElement {
  const container = document.createElement("div")
  document.body.appendChild(container)
  const root = createRoot(container)
  act(() => {
    root.render(ui)
  })
  mounted.push({ container, root })
  return container
}

afterEach(() => {
  for (const { container, root } of mounted.splice(0)) {
    act(() => {
      root.unmount()
    })
    container.remove()
  }
})

const questions = [
  {
    question: "Allow run_command: pwd?",
    header: "Permission",
    options: [
      { id: "allow", label: "Allow", kind: "allow_once" },
      { id: "deny", label: "Deny", kind: "reject_once" },
    ],
    multiple: false,
  },
]

function permissionPart(part: Partial<MessagePart> = {}): MessagePart {
  return {
    id: "permission-1",
    type: "tool-invocation",
    toolName: "question",
    input: { questions },
    state: { status: "pending", input: { questions } },
    ...part,
  }
}

function button(container: HTMLDivElement, label: string): HTMLButtonElement | undefined {
  return Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find((item) =>
    item.textContent?.includes(label),
  )
}

describe("QuestionPanel permission state", () => {
  test("keeps allow and deny enabled while pending", () => {
    const container = render(<QuestionPanel part={permissionPart()} />)

    expect(container.textContent).toContain("Permission · 等待回复")
    expect(button(container, "Allow")?.disabled).toBe(false)
    expect(button(container, "Deny")?.disabled).toBe(false)
  })

  test("shows the persisted timeout result after completion", () => {
    const container = render(
      <QuestionPanel
        part={permissionPart({
          state: {
            status: "completed",
            output: { outcome: { outcome: "selected", optionId: "deny" } },
            resolution: "timeout",
          },
        })}
      />,
    )

    expect(container.textContent).toContain("已超时（自动拒绝：Deny）")
    expect(button(container, "Allow")?.disabled).toBe(true)
    expect(button(container, "Deny")?.disabled).toBe(true)
  })
})
