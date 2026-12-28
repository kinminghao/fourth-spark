import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test"
import { act, type ReactElement } from "react"
import { createRoot, type Root } from "react-dom/client"
import { AssignTaskModal } from "../../src/components/AssignTaskModal"
import { extractClipboardFiles } from "../../src/components/Attachments"
import type { CustomAgent, Repo, Session } from "../../src/lib/api-client"
import * as api from "../../src/lib/api-client"
import { useCustomAgentStore } from "../../src/stores/custom-agent-store"
import { useInboxStore } from "../../src/stores/inbox-store"
import { useRepoStore } from "../../src/stores/repo-store"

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

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 25))
  })
}

const sampleRepo: Repo = {
  id: "repo-1",
  name: "kinminghao/fourth-spark",
  gitUrl: "git@github.com:kinminghao/fourth-spark.git",
  localPath: "/code/fourth-spark",
  port: null,
  status: "running",
  running: true,
  branch: "main",
  worktreeEnabled: false,
  capabilities: {
    todo: true,
    revert: true,
    subSessions: true,
    models: true,
    mcp: true,
    customAgents: true,
    multiSession: true,
    questions: true,
    permission: true,
    systemPrompt: true,
    automation: true,
    instructionFile: true,
    attachments: true,
  },
  createdAt: 0,
  updatedAt: 0,
}

const sampleAgent: CustomAgent = {
  id: "agent-1",
  name: "默认助手",
  description: "通用助手",
  baseAgent: "default",
  runtimeType: "antigravity",
  model: null,
  variant: null,
  systemPrompt: null,
  isSystem: 1,
  fragments: [],
  createdAt: 0,
  updatedAt: 0,
}

let createSessionSpy: ReturnType<typeof spyOn> | null = null
let loadInboxSpy: ReturnType<typeof spyOn> | null = null

beforeEach(() => {
  localStorage.clear()
  useRepoStore.setState({ repos: [sampleRepo], activeRepoId: sampleRepo.id, loading: false, loadError: null })
  useCustomAgentStore.setState({ agents: [sampleAgent], loaded: true })
  useInboxStore.setState({ items: [] })
  loadInboxSpy = spyOn(useInboxStore.getState(), "loadInbox").mockResolvedValue(undefined)
})

afterEach(() => {
  createSessionSpy?.mockRestore()
  createSessionSpy = null
  loadInboxSpy?.mockRestore()
  loadInboxSpy = null
  for (let view = mounted.pop(); view; view = mounted.pop()) {
    act(() => {
      view.root.unmount()
    })
    view.container.remove()
  }
})

describe("extractClipboardFiles", () => {
  test("extracts files from clipboardData.items when clipboardData.files is empty", () => {
    const img = new File(["png"], "clip.png", { type: "image/png" })
    const dt = {
      files: [],
      items: [{ kind: "file", getAsFile: () => img }],
    } as unknown as DataTransfer

    expect(extractClipboardFiles(dt)).toEqual([img])
  })
})

describe("AssignTaskModal image paste support", () => {
  test("pastes an image into dispatch modal, renders preview, and sends files to createSession", async () => {
    const calls: unknown[][] = []
    createSessionSpy = spyOn(api, "createSession").mockImplementation(async (...args: unknown[]) => {
      calls.push(args)
      return { id: "sess-created-1" } as Session
    })

    let closed = false
    const { container } = render(<AssignTaskModal open onClose={() => (closed = true)} />)

    const submitBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("后台派发"),
    ) as HTMLButtonElement | undefined
    expect(submitBtn?.disabled).toBe(true)

    const textarea = container.querySelector("#assign-instruction") as HTMLTextAreaElement | null
    expect(textarea).not.toBeNull()

    // Dispatch a paste event carrying an image file
    const file = new File([new Uint8Array([137, 80, 78, 71])], "screenshot.png", { type: "image/png" })
    const pasteEvent = new Event("paste", { bubbles: true, cancelable: true }) as unknown as ClipboardEvent
    Object.defineProperty(pasteEvent, "clipboardData", {
      value: { files: [file], items: [] },
    })

    act(() => {
      textarea?.dispatchEvent(pasteEvent)
    })
    await flush()

    // Thumbnail appears and submit becomes enabled even without text
    const previewImg = container.querySelector('img[alt="screenshot.png"]')
    expect(previewImg).not.toBeNull()
    expect(submitBtn?.disabled).toBe(false)

    // Submit dispatches with files payload (8th argument of createSession)
    act(() => {
      submitBtn?.click()
    })
    await flush()

    expect(calls).toHaveLength(1)
    const files = calls[0]?.[7] as Array<{ mime: string; url: string; filename?: string }> | undefined
    expect(files).toHaveLength(1)
    expect(files?.[0]?.mime).toBe("image/png")
    expect(files?.[0]?.filename).toBe("screenshot.png")
    expect(files?.[0]?.url.startsWith("data:image/png;base64,")).toBe(true)
    expect(closed).toBe(true)
  })
})
