import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  buildApprovalDecisionPrompt,
  COMMANDER_WORKSPACE_ID,
  ensureCommanderAgentWorkspace,
  formatApprovalInboxPreview,
  getCommanderAgentWorkspaceDir,
  getCommanderWorkspaceDir,
  isCommanderWorkspaceId,
  normalizeAgentRole,
  normalizeGateType,
  normalizeRiskLevel,
  sanitizeCommanderWorkspaceKey,
} from "../../../src/lib/commander-service"
import { buildMcpInstructions } from "../../../src/lib/repo-discovery"
import { COMMANDER_SYSTEM_PROMPT } from "../../../src/lib/system-agents"

const tempDirs: string[] = []
afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe("commander-service pure helpers", () => {
  test("recognizes commander workspace ID and builds isolated directory path", () => {
    expect(isCommanderWorkspaceId(COMMANDER_WORKSPACE_ID)).toBe(true)
    expect(isCommanderWorkspaceId("repo-123")).toBe(false)
    expect(isCommanderWorkspaceId(null)).toBe(false)
    expect(getCommanderWorkspaceDir({})).toEndWith("/.fourth-spark/commander")
    expect(getCommanderWorkspaceDir({ FOURTH_SPARK_DATA_DIR: "/tmp/custom-spark-data" })).toBe(
      "/tmp/custom-spark-data/commander",
    )
  })

  test("isolates each commander into its own sanitized control-room PWD and blocks path traversal", () => {
    const env = { FOURTH_SPARK_DATA_DIR: "/tmp/custom-spark-data" }
    expect(getCommanderAgentWorkspaceDir(undefined, env)).toBe("/tmp/custom-spark-data/commander/system-commander")
    expect(getCommanderAgentWorkspaceDir("system-commander", env)).toBe(
      "/tmp/custom-spark-data/commander/system-commander",
    )
    expect(getCommanderAgentWorkspaceDir("agent_frontend-lead", env)).toBe(
      "/tmp/custom-spark-data/commander/agent_frontend-lead",
    )

    // Path traversal / unsafe inputs are safely sanitized inside the commander base directory
    expect(sanitizeCommanderWorkspaceKey("..")).toBe("system-commander")
    expect(sanitizeCommanderWorkspaceKey("../etc/passwd")).toBe("etc-passwd")
    expect(getCommanderAgentWorkspaceDir("../../outside", env)).toStartWith("/tmp/custom-spark-data/commander/")
    expect(getCommanderAgentWorkspaceDir("///", env)).toBe("/tmp/custom-spark-data/commander/system-commander")
  })

  test("ensureCommanderAgentWorkspace scaffolds isolated PWD with boundary files and preserves user edits", () => {
    const dataDir = mkdtempSync(join(tmpdir(), "fs-cmd-pwd-"))
    tempDirs.push(dataDir)
    const env = { FOURTH_SPARK_DATA_DIR: dataDir }

    const dir = ensureCommanderAgentWorkspace("agent-infra", {
      agentName: "基础设施指挥官",
      env,
      initGitBoundary: true,
    })

    expect(dir).toBe(join(dataDir, "commander", "agent-infra"))
    expect(existsSync(join(dir, "scratch"))).toBe(true)
    expect(existsSync(join(dir, "reports"))).toBe(true)
    expect(existsSync(join(dir, "README.md"))).toBe(true)
    expect(existsSync(join(dir, "AGENTS.md"))).toBe(true)
    expect(existsSync(join(dir, "CLAUDE.md"))).toBe(true)
    expect(existsSync(join(dir, ".gitignore"))).toBe(true)
    expect(existsSync(join(dir, ".git"))).toBe(true)

    expect(readFileSync(join(dir, "README.md"), "utf-8")).toContain("基础设施指挥官")
    expect(readFileSync(join(dir, "AGENTS.md"), "utf-8")).toContain("Never run shell `sleep`")
    expect(readFileSync(join(dir, "CLAUDE.md"), "utf-8")).toContain("Do not traverse upward")
    expect(readFileSync(join(dir, ".gitignore"), "utf-8")).toContain("opencode.json")

    // Re-running must never overwrite user-customized control room instructions
    writeFileSync(join(dir, "AGENTS.md"), "# Custom Commander Rules\n", "utf-8")
    const dirAgain = ensureCommanderAgentWorkspace("agent-infra", { agentName: "基础设施指挥官", env })
    expect(dirAgain).toBe(dir)
    expect(readFileSync(join(dir, "AGENTS.md"), "utf-8")).toBe("# Custom Commander Rules\n")
  })

  test("normalizes agent roles, risk levels, and gate types safely", () => {
    expect(normalizeAgentRole("commander")).toBe("commander")
    expect(normalizeAgentRole("worker")).toBe("worker")
    expect(normalizeAgentRole("unknown")).toBe("worker")
    expect(normalizeAgentRole(undefined)).toBe("worker")

    expect(normalizeRiskLevel("l3")).toBe("L3")
    expect(normalizeRiskLevel("L0")).toBe("L0")
    expect(normalizeRiskLevel("invalid", "L2")).toBe("L2")

    expect(normalizeGateType("PLAN")).toBe("plan")
    expect(normalizeGateType("escalation")).toBe("escalation")
    expect(normalizeGateType("merge")).toBe("merge")
    expect(normalizeGateType("external")).toBe("external")
    expect(normalizeGateType("bogus")).toBe("plan")
  })

  test("formats crisp Inbox preview strings for each gate type", () => {
    expect(
      formatApprovalInboxPreview({
        gateType: "plan",
        riskLevel: "L2",
        title: "跨仓库重构认证协议方案",
      }),
    ).toBe("[审批 · 方案签字 · L2] 跨仓库重构认证协议方案")

    expect(
      formatApprovalInboxPreview({
        gateType: "escalation",
        riskLevel: "L3",
        title: "单测连续 3 轮失败需人工介入",
      }),
    ).toBe("[审批 · 熔断升级 · L3] 单测连续 3 轮失败需人工介入")
  })

  test("builds structured human approval decision prompts for approved/rejected/cancelled", () => {
    const approved = buildApprovalDecisionPrompt({
      approval: {
        id: "apr_123456",
        gateType: "merge",
        riskLevel: "L3",
        title: "合并 PR #42 到 main",
      },
      decision: "approved",
      selectedOption: "Squash Merge",
      note: "已检查 UI 细节，可以合并",
    })
    expect(approved).toContain("[HUMAN APPROVAL DECISION]")
    expect(approved).toContain("apr_123456")
    expect(approved).toContain("APPROVED（人类已批准）")
    expect(approved).toContain("Selected Option: Squash Merge")
    expect(approved).toContain("Human Feedback: 已检查 UI 细节，可以合并")
    expect(approved).toContain("Proceed with the approved action cleanly")

    const rejected = buildApprovalDecisionPrompt({
      approval: {
        id: "apr_999",
        gateType: "plan",
        riskLevel: "L2",
        title: "数据库表拆分方案",
      },
      decision: "rejected",
      note: "不要拆成独立表，直接复用 custom_agents",
    })
    expect(rejected).toContain("REJECTED（人类已打回，需按意见调整）")
    expect(rejected).toContain("Do NOT proceed with the rejected action")
    expect(rejected).toContain("不要拆成独立表，直接复用 custom_agents")
  })

  test("buildMcpInstructions renders Commander Control Room guidance and approval tools", () => {
    const text = buildMcpInstructions(
      COMMANDER_WORKSPACE_ID,
      [
        {
          id: "repo-1",
          name: "fourth-spark",
          isCurrent: false,
          localPath: "/tmp/fourth-spark",
          gitUrl: "https://github.com/example/fourth-spark.git",
          host: "github.com",
          owner: "example",
          repo: "fourth-spark",
          branch: "main",
          status: "active",
          runtimeType: "opencode",
          techStack: ["Bun", "TypeScript"],
          summary: "AI Agent platform",
          hasReadme: true,
          hasAgentsMd: true,
        },
      ],
      undefined,
      { isCommander: true },
    )

    expect(text).toContain("Commander Control Room")
    expect(text).toContain("Do NOT edit business repository files directly")
    expect(text).toContain("request_human_approval")
    expect(text).toContain("list_pending_approvals")
    expect(text).toContain("acceptance_criteria")
    expect(text).toContain("auto_wake_parent=true")
  })

  test("COMMANDER_SYSTEM_PROMPT enforces light reconnaissance and async wake-up without sleep/polling", () => {
    expect(COMMANDER_SYSTEM_PROMPT).toContain("轻勘探")
    expect(COMMANDER_SYSTEM_PROMPT).toContain("auto_wake_parent=true")
    expect(COMMANDER_SYSTEM_PROMPT).toContain("禁止执行 `sleep`")
    expect(COMMANDER_SYSTEM_PROMPT).not.toContain("wait_for_tasks")
    expect(COMMANDER_SYSTEM_PROMPT).toContain("默认不要手动填写 `runtime_type`")
    expect(COMMANDER_SYSTEM_PROMPT).toContain("list_agents")
    expect(COMMANDER_SYSTEM_PROMPT).toContain("system-default")
    expect(COMMANDER_SYSTEM_PROMPT).toContain("respond_delegated_input")
    expect(COMMANDER_SYSTEM_PROMPT).toContain("git merge")
    expect(COMMANDER_SYSTEM_PROMPT).toContain("git rebase")
  })
})
