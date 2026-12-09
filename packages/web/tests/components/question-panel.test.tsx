import { afterEach, describe, expect, mock, test } from "bun:test"
import { act, type ReactElement } from "react"
import { createRoot, type Root } from "react-dom/client"
import type { Message, MessagePart } from "../../src/lib/api-client"
import {
  formatAskQuestionReply,
  getQuestions,
  isQuestionPendingInMessages,
  isQuestionTool,
} from "../../src/lib/message-parts"
import { useRepoStore } from "../../src/stores/repo-store"
import { useSessionStore } from "../../src/stores/session-store"

globalThis.IS_REACT_ACT_ENVIRONMENT = true

const { QuestionPanel } = await import("../../src/components/QuestionPanel")
const initialSendMessage = useSessionStore.getState().sendMessage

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
  useRepoStore.setState({ activeRepoId: null })
  useSessionStore.setState({
    activeSessionId: null,
    messages: {},
    sessions: [],
    sessionStatuses: {},
    sendMessage: initialSendMessage,
  })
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

  test("renders allow-and-persist option and its persisted completion label", () => {
    const questionsWithPersist = [
      {
        question: "Allow run_command: git push origin main?",
        header: "Permission",
        options: [
          { id: "allow", label: "Allow", kind: "allow_once" },
          {
            id: "__fs_allow_and_persist__",
            label: "允许并加入 settings.json",
            description: "写入 settings.json：git push",
            kind: "allow_always",
          },
          { id: "deny", label: "Deny", kind: "reject_once" },
        ],
        multiple: false,
      },
    ]

    const pendingContainer = render(
      <QuestionPanel
        part={permissionPart({
          input: { questions: questionsWithPersist },
          state: { status: "pending", input: { questions: questionsWithPersist } },
        })}
      />,
    )
    expect(button(pendingContainer, "允许并加入 settings.json")?.disabled).toBe(false)
    expect(pendingContainer.textContent).toContain("写入 settings.json：git push")

    const completedContainer = render(
      <QuestionPanel
        part={permissionPart({
          input: { questions: questionsWithPersist },
          state: {
            status: "completed",
            input: { questions: questionsWithPersist },
            output: {
              outcome: { outcome: "selected", optionId: "allow" },
              persistedToSettings: true,
              persistedTarget: "git push",
            },
            resolution: "user",
          },
        })}
      />,
    )
    expect(completedContainer.textContent).toContain("已允许并写入 settings.json（git push）")
    expect(button(completedContainer, "允许并加入 settings.json")?.disabled).toBe(true)
  })
})

describe("Antigravity ask_question recognition and submission", () => {
  const askQuestionPart: MessagePart = {
    id: "antigravity-ask-1",
    type: "tool-invocation",
    toolName: "Ask_question",
    input: {
      questions: [
        {
          is_multi_select: false,
          options: ["(Recommended) Control Plane + 真 Flyte/Ray 执行层", "纯 V1 试用版栈"],
          question: "在 octopus-dev 上希望怎么接执行层？",
        },
        {
          is_multi_select: false,
          options: ["(Recommended) 集群内轻量 PostgreSQL + Redpanda", "接入外部服务"],
          question: "PostgreSQL 和 Kafka 怎么配置？",
        },
      ],
    },
    state: {
      status: "queued",
      input: {
        questions: [
          {
            is_multi_select: false,
            options: ["(Recommended) Control Plane + 真 Flyte/Ray 执行层", "纯 V1 试用版栈"],
            question: "在 octopus-dev 上希望怎么接执行层？",
          },
          {
            is_multi_select: false,
            options: ["(Recommended) 集群内轻量 PostgreSQL + Redpanda", "接入外部服务"],
            question: "PostgreSQL 和 Kafka 怎么配置？",
          },
        ],
      },
    },
  }

  test("normalizes ask_question string[] options and is_multi_select", () => {
    expect(isQuestionTool(askQuestionPart)).toBe(true)
    const parsed = getQuestions(askQuestionPart)
    expect(parsed).toEqual([
      {
        question: "在 octopus-dev 上希望怎么接执行层？",
        multiple: false,
        options: [{ label: "(Recommended) Control Plane + 真 Flyte/Ray 执行层" }, { label: "纯 V1 试用版栈" }],
      },
      {
        question: "PostgreSQL 和 Kafka 怎么配置？",
        multiple: false,
        options: [{ label: "(Recommended) 集群内轻量 PostgreSQL + Redpanda" }, { label: "接入外部服务" }],
      },
    ])
    expect(
      formatAskQuestionReply(parsed ?? [], [["(Recommended) Control Plane + 真 Flyte/Ray 执行层"], ["接入外部服务"]]),
    ).toBe(
      "1. 在 octopus-dev 上希望怎么接执行层？\n答：(Recommended) Control Plane + 真 Flyte/Ray 执行层\n\n2. PostgreSQL 和 Kafka 怎么配置？\n答：接入外部服务",
    )
  })

  test("renders multi-question ask_question card and submits formatted answers via sendMessage", async () => {
    const sentMessages: Array<{ repoId: string; content: string }> = []
    const mockSend = mock(async (repoId: string, content: string) => {
      sentMessages.push({ repoId, content })
      return true
    })

    useRepoStore.setState({ activeRepoId: "repo-1" })
    useSessionStore.setState({
      activeSessionId: "sess-1",
      sessions: [{ id: "sess-1", title: "Octopus", runtimeType: "antigravity" }],
      messages: {
        "sess-1": [{ id: "msg-1", role: "assistant", parts: [askQuestionPart] }],
      },
      sessionStatuses: { "sess-1": "idle" },
      sendMessage: mockSend,
    })

    const container = render(<QuestionPanel part={askQuestionPart} messageId="msg-1" />)
    expect(container.textContent).toContain("等待回复")
    expect(container.textContent).toContain("(0/2)")
    expect(button(container, "取消")).toBeUndefined()

    const submitBtn = button(container, "提交回答")
    expect(submitBtn?.disabled).toBe(true)

    act(() => {
      button(container, "纯 V1 试用版栈")?.click()
      button(container, "接入外部服务")?.click()
    })
    expect(container.textContent).toContain("(2/2)")
    expect(button(container, "提交回答")?.disabled).toBe(false)

    act(() => {
      button(container, "提交回答")?.click()
    })
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10))
    })

    expect(sentMessages).toEqual([
      {
        repoId: "repo-1",
        content:
          "1. 在 octopus-dev 上希望怎么接执行层？\n答：纯 V1 试用版栈\n\n2. PostgreSQL 和 Kafka 怎么配置？\n答：接入外部服务",
      },
    ])
  })

  test("marks ask_question as already answered when followed by a subsequent user message", () => {
    const transcript: Message[] = [
      { id: "msg-1", role: "assistant", parts: [askQuestionPart] },
      { id: "msg-2", role: "user", parts: [{ id: "p-2", type: "text", content: "都选 1" }] },
    ]
    expect(isQuestionPendingInMessages(transcript, 0, askQuestionPart)).toBe(false)

    useRepoStore.setState({ activeRepoId: "repo-1" })
    useSessionStore.setState({
      activeSessionId: "sess-1",
      messages: { "sess-1": transcript },
    })

    const container = render(<QuestionPanel part={askQuestionPart} messageId="msg-1" />)
    expect(container.textContent).toContain("已回复")
    expect(button(container, "纯 V1 试用版栈")?.disabled).toBe(true)
    expect(button(container, "提交回答")).toBeUndefined()
  })

  test("supports single multi-select ask_question without premature auto-submit", () => {
    const multiPart: MessagePart = {
      id: "antigravity-ask-multi",
      type: "tool-invocation",
      toolName: "ask_question",
      input: {
        questions: [
          {
            question: "需要启用哪些组件？",
            is_multi_select: true,
            options: ["PostgreSQL", "Redpanda", "Traefik"],
          },
        ],
      },
      state: { status: "pending" },
    }

    const container = render(<QuestionPanel part={multiPart} />)
    expect(container.textContent).toContain("多选")
    expect(button(container, "提交回答")?.disabled).toBe(true)

    act(() => {
      button(container, "PostgreSQL")?.click()
      button(container, "Redpanda")?.click()
    })
    expect(button(container, "提交回答")?.disabled).toBe(false)
  })
})
