import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { act, type ReactElement } from "react"
import { createRoot, type Root } from "react-dom/client"
import { ViewModeSwitcher } from "../../src/components/SessionConversationBody"
import { useLayoutStore } from "../../src/stores/layout-store"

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

beforeEach(() => {
  localStorage.clear()
  useLayoutStore.getState().setRunViewMode("decision")
})

afterEach(() => {
  for (let view = mounted.pop(); view; view = mounted.pop()) {
    act(() => {
      view.root.unmount()
    })
    view.container.remove()
  }
})

describe("ViewModeSwitcher and toggleRunViewMode", () => {
  test("toggleRunViewMode flips between decision and transcript and persists to localStorage", () => {
    expect(useLayoutStore.getState().runViewMode).toBe("decision")

    useLayoutStore.getState().toggleRunViewMode()
    expect(useLayoutStore.getState().runViewMode).toBe("transcript")
    expect(localStorage.getItem("fs-run-view-mode")).toBe("transcript")

    useLayoutStore.getState().toggleRunViewMode()
    expect(useLayoutStore.getState().runViewMode).toBe("decision")
    expect(localStorage.getItem("fs-run-view-mode")).toBe("decision")
  })

  test("renders shortcut hint badge and option titles when shortcut prop is provided", () => {
    const changes: string[] = []
    const { container } = render(
      <ViewModeSwitcher mode="decision" shortcut="V" onChange={(mode) => changes.push(mode)} />,
    )

    const kbd = container.querySelector("kbd")
    expect(kbd?.textContent).toBe("V")

    const buttons = Array.from(container.querySelectorAll("button"))
    expect(buttons[0]?.getAttribute("title")).toContain("(V)")
    expect(buttons[1]?.getAttribute("title")).toContain("(V)")

    act(() => {
      buttons[1]?.click()
    })
    expect(changes).toEqual(["transcript"])
  })
})
