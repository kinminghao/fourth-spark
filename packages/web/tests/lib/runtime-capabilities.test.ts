import { describe, expect, test } from "bun:test"
import type { Repo, RuntimeCapabilities, RuntimeInfo } from "../../src/lib/api-client"
import { resolveCapabilities } from "../../src/lib/runtime-capabilities"

const OPENCODE: RuntimeCapabilities = {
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
}

const ANTIGRAVITY: RuntimeCapabilities = {
  todo: false,
  revert: false,
  subSessions: false,
  models: true,
  mcp: false,
  customAgents: false,
  multiSession: false,
  questions: true,
  permission: true,
  systemPrompt: false,
  automation: false,
  instructionFile: false,
}

const runtimes: RuntimeInfo[] = [
  { id: "opencode", name: "OpenCode", capabilities: OPENCODE },
  { id: "antigravity", name: "Antigravity", capabilities: ANTIGRAVITY },
]

const repo: Repo = {
  id: "repo-1",
  name: "repo",
  gitUrl: "git@example.com:repo.git",
  localPath: "/tmp/repo",
  port: null,
  status: "active",
  running: true,
  branch: null,
  worktreeEnabled: false,
  runtimeType: "opencode",
  capabilities: OPENCODE,
  createdAt: 0,
  updatedAt: 0,
}

describe("resolveCapabilities", () => {
  test("prefers the session runtime over the repo runtime", () => {
    expect(resolveCapabilities("antigravity", repo, runtimes)).toEqual(ANTIGRAVITY)
  })

  test("falls back to the repo capabilities without a session runtime", () => {
    expect(resolveCapabilities(undefined, repo, runtimes)).toEqual(OPENCODE)
  })

  test("falls back to repo capabilities when the runtime is not in the catalog", () => {
    expect(resolveCapabilities("unknown", repo, runtimes)).toEqual(OPENCODE)
  })

  test("resolves a known runtime even without a repo", () => {
    expect(resolveCapabilities("antigravity", undefined, runtimes)).toEqual(ANTIGRAVITY)
  })
})
