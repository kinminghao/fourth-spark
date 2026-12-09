import { describe, expect, test } from "bun:test"
import type { MessagePart } from "../../src/lib/api-client"
import { classifyPart, getPermissionResolution } from "../../src/lib/message-parts"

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

describe("getPermissionResolution", () => {
  test("returns null while the permission is pending", () => {
    expect(getPermissionResolution(permissionPart())).toBeNull()
  })

  test("maps an allowed option", () => {
    expect(
      getPermissionResolution(
        permissionPart({
          state: {
            status: "completed",
            output: { outcome: { outcome: "selected", optionId: "allow" } },
            resolution: "user",
          },
        }),
      ),
    ).toMatchObject({ status: "allowed", label: "已允许：Allow", optionId: "allow" })
  })

  test("maps a denied option", () => {
    expect(
      getPermissionResolution(
        permissionPart({
          state: {
            status: "completed",
            output: { outcome: { outcome: "selected", optionId: "deny" } },
            resolution: "user",
          },
        }),
      ),
    ).toMatchObject({ status: "denied", label: "已拒绝：Deny", optionId: "deny" })
  })

  test("marks a timeout as an automatic rejection", () => {
    expect(
      getPermissionResolution(
        permissionPart({
          state: {
            status: "completed",
            output: { outcome: { outcome: "selected", optionId: "deny" } },
            resolution: "timeout",
          },
        }),
      ),
    ).toMatchObject({ status: "timeout", label: "已超时（自动拒绝：Deny）", optionId: "deny" })
  })

  test("maps aborted and cancelled outcomes", () => {
    expect(
      getPermissionResolution(
        permissionPart({
          state: { status: "completed", resolution: "aborted" },
          output: { outcome: { outcome: "selected", optionId: "deny" } },
        }),
      ),
    ).toMatchObject({ status: "cancelled", label: "已取消" })

    expect(
      getPermissionResolution(
        permissionPart({
          state: { status: "completed" },
          output: { outcome: { outcome: "cancelled" } },
        }),
      ),
    ).toMatchObject({ status: "cancelled", label: "已取消" })
  })

  test("maps a failed permission", () => {
    expect(
      getPermissionResolution(permissionPart({ state: { status: "error", error: "permission failed" } })),
    ).toMatchObject({ status: "error", label: "失败" })
  })

  test("ignores non-permission questions", () => {
    const part = permissionPart()
    part.input = { questions: [{ ...questions[0], header: "Question" }] }
    expect(getPermissionResolution(part)).toBeNull()
  })

  test("falls back to ended when a completed permission has no output", () => {
    expect(getPermissionResolution(permissionPart({ state: { status: "completed" } }))).toMatchObject({
      status: "ended",
      label: "已结束",
    })
  })

  test("FIX-11: classifies tool-invocation as tool even when toolName is absent", () => {
    expect(classifyPart({ id: "t1", type: "tool-invocation" })).toBe("tool")
    expect(classifyPart({ id: "t2", type: "tool_invocation" })).toBe("tool")
  })
})
