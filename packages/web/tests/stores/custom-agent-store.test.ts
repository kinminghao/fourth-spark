import { describe, expect, test } from "bun:test"
import { isCollaboratorAgent } from "../../src/stores/custom-agent-store"

describe("isCollaboratorAgent", () => {
  test("includes user-created agents (0) and interactive system agents like 默认助手 (1)", () => {
    expect(isCollaboratorAgent({ isSystem: 0 })).toBe(true)
    expect(isCollaboratorAgent({ isSystem: 1 })).toBe(true)
  })

  test("excludes internal utility agents (2) and background memory agents (3)", () => {
    expect(isCollaboratorAgent({ isSystem: 2 })).toBe(false)
    expect(isCollaboratorAgent({ isSystem: 3 })).toBe(false)
  })
})
