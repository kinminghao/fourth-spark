import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import {
  createGlobalAgentsMdRoute,
  createRepoAgentsMdRoute,
  globalInstructionPath,
  instructionFileName,
  instructionSymlinkEnabled,
  type RepoAgentsMdDeps,
} from "../../../src/routes/agents-md"

interface MockRepoRow {
  id: string
  localPath: string
  runtimeType: string
}

let mockRepoRows: MockRepoRow[] = []

const mockRecordAgentsMdUpdated = mock(() => Promise.resolve())
const mockNotifyAssetChanged = mock(() => {})

const repoAgentsMd = createRepoAgentsMdRoute({
  db: {
    select: mock(() => ({
      from: mock(() => ({
        where: mock(() => Promise.resolve([...mockRepoRows])),
      })),
    })),
  } as unknown as RepoAgentsMdDeps["db"],
})

describe("agents-md helpers", () => {
  test("resolves instruction file names per runtime", () => {
    expect(instructionFileName("opencode")).toBe("AGENTS.md")
    expect(instructionFileName("antigravity")).toBe("AGENTS.md")
    expect(instructionFileName("claude-code")).toBe("CLAUDE.md")
    expect(instructionFileName(undefined)).toBe("AGENTS.md")
  })

  test("enables instruction symlink for opencode, antigravity, and claude-code", () => {
    expect(instructionSymlinkEnabled("opencode")).toBe(true)
    expect(instructionSymlinkEnabled("antigravity")).toBe(true)
    expect(instructionSymlinkEnabled("claude-code")).toBe(true)
  })

  test("resolves global instruction file paths per runtime", () => {
    expect(globalInstructionPath("opencode")).toBe(join(homedir(), ".config", "opencode", "AGENTS.md"))
    expect(globalInstructionPath("antigravity")).toBe(join(homedir(), ".gemini", "AGENTS.md"))
    expect(globalInstructionPath("claude-code")).toBe(join(homedir(), ".claude", "CLAUDE.md"))
  })
})

describe("agents-md routes (isolated fs + mocked db)", () => {
  let tempDir: string

  beforeEach(() => {
    mockRepoRows = []
    tempDir = mkdtempSync(join(tmpdir(), "fourth-spark-agents-md-"))
  })

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true })
  })

  test("global route reads and writes Antigravity ~/.gemini/AGENTS.md", async () => {
    const app = createGlobalAgentsMdRoute((rt) => globalInstructionPath(rt, tempDir), {
      recordAgentsMdUpdated: mockRecordAgentsMdUpdated,
      notifyAssetChanged: mockNotifyAssetChanged,
    })

    const initial = await app.request("/?runtimeType=antigravity")
    expect(initial.status).toBe(200)
    expect(await initial.json()).toEqual({ content: "" })

    const putRes = await app.request("/", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ runtimeType: "antigravity", content: "# Antigravity Global\n" }),
    })
    expect(putRes.status).toBe(200)
    expect(readFileSync(join(tempDir, ".gemini", "AGENTS.md"), "utf-8")).toBe("# Antigravity Global\n")

    const after = await app.request("/?runtimeType=antigravity")
    expect(after.status).toBe(200)
    expect(await after.json()).toEqual({ content: "# Antigravity Global\n" })
  })

  test("repo route reads and writes AGENTS.md for Antigravity repos", async () => {
    mockRepoRows = [{ id: "repo-agy", localPath: tempDir, runtimeType: "antigravity" }]

    const putRes = await repoAgentsMd.request("/repo-agy/agents-md", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content: "# Repo Rules\n" }),
    })
    expect(putRes.status).toBe(200)
    expect(readFileSync(join(tempDir, "AGENTS.md"), "utf-8")).toBe("# Repo Rules\n")

    const getRes = await repoAgentsMd.request("/repo-agy/agents-md")
    expect(getRes.status).toBe(200)
    expect(await getRes.json()).toEqual({ content: "# Repo Rules\n" })
  })

  test("repo route reads and writes CLAUDE.md for Claude Code repos", async () => {
    mockRepoRows = [{ id: "repo-cc", localPath: tempDir, runtimeType: "claude-code" }]

    const putRes = await repoAgentsMd.request("/repo-cc/agents-md", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content: "# Claude Rules\n" }),
    })
    expect(putRes.status).toBe(200)
    expect(readFileSync(join(tempDir, "CLAUDE.md"), "utf-8")).toBe("# Claude Rules\n")

    const getRes = await repoAgentsMd.request("/repo-cc/agents-md")
    expect(getRes.status).toBe(200)
    expect(await getRes.json()).toEqual({ content: "# Claude Rules\n" })
  })

  test("repo route returns 404 when repo is missing", async () => {
    const res = await repoAgentsMd.request("/missing/agents-md")
    expect(res.status).toBe(404)
  })
})
