import { mkdir, readFile, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { eq } from "drizzle-orm"
import { Hono } from "hono"
import { z } from "zod"
import { db } from "../db/index"
import { repos } from "../db/schema"
import { globalOpencodeConfigDir } from "../lib/opencode-config"
import { notifyAssetChanged, recordAgentsMdUpdated } from "../lib/peers/sync-engine"
import { parseBody } from "../lib/validation"

async function safeRead(path: string): Promise<string> {
  try {
    return await readFile(path, "utf-8")
  } catch {
    return ""
  }
}

async function safeWrite(path: string, content: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, content, "utf-8")
}

const UpdateGlobalAgentsMdBody = z.object({
  content: z.string(),
  runtimeType: z.string().optional(),
})

const UpdateRepoAgentsMdBody = z.object({
  content: z.string(),
})

const INSTRUCTION_FILES: Record<string, { fileName: string; globalDir: (home: string) => string }> = {
  opencode: {
    fileName: "AGENTS.md",
    globalDir: (home) => (home === homedir() ? globalOpencodeConfigDir() : join(home, ".config", "opencode")),
  },
  "claude-code": { fileName: "CLAUDE.md", globalDir: (home) => join(home, ".claude") },
  antigravity: { fileName: "AGENTS.md", globalDir: (home) => join(home, ".gemini") },
  codex: { fileName: "AGENTS.md", globalDir: (home) => join(home, ".codex") },
}

const INSTRUCTION_SYMLINK_DISABLED = new Set<string>()

function instructionConfig(runtimeType?: string | null) {
  return INSTRUCTION_FILES[runtimeType ?? "opencode"] ?? INSTRUCTION_FILES.opencode
}

export function instructionFileName(runtimeType?: string | null): string {
  return instructionConfig(runtimeType).fileName
}

export function instructionSymlinkEnabled(runtimeType?: string | null): boolean {
  return !INSTRUCTION_SYMLINK_DISABLED.has(runtimeType ?? "")
}

export function globalInstructionPath(runtimeType?: string | null, homeDir = homedir()): string {
  const cfg = instructionConfig(runtimeType)
  return join(cfg.globalDir(homeDir), cfg.fileName)
}

// ---------------------------------------------------------------------------
// Global AGENTS.md — mount at /api/agents-md
// ---------------------------------------------------------------------------
export interface GlobalAgentsMdDeps {
  recordAgentsMdUpdated?: typeof recordAgentsMdUpdated
  notifyAssetChanged?: typeof notifyAssetChanged
}

export function createGlobalAgentsMdRoute(
  resolvePath: (runtimeType?: string | null) => string = globalInstructionPath,
  deps: GlobalAgentsMdDeps = {},
) {
  const recordUpdated = deps.recordAgentsMdUpdated ?? recordAgentsMdUpdated
  const notifyChanged = deps.notifyAssetChanged ?? notifyAssetChanged
  const app = new Hono()

  app.get("/", async (c) => {
    const rt = c.req.query("runtimeType")
    if (rt && !instructionSymlinkEnabled(rt)) {
      return c.json({ error: `Instruction files are not supported by the ${rt} runtime` }, 403)
    }
    return c.json({ content: await safeRead(resolvePath(rt)) })
  })

  app.put("/", async (c) => {
    const [body, err] = await parseBody(c, UpdateGlobalAgentsMdBody)
    if (err) return err
    if (body.runtimeType && !instructionSymlinkEnabled(body.runtimeType)) {
      return c.json({ error: `Instruction files are not supported by the ${body.runtimeType} runtime` }, 403)
    }
    await safeWrite(resolvePath(body.runtimeType), body.content)
    const rt = body.runtimeType ?? "opencode"
    await recordUpdated(rt)
    notifyChanged("agents_md")
    return c.json({ ok: true })
  })

  return app
}

export const globalAgentsMd = createGlobalAgentsMdRoute()

// ---------------------------------------------------------------------------
// Repo-scoped instruction file — mount at /api/repos
// ---------------------------------------------------------------------------
export interface RepoAgentsMdDeps {
  db?: Pick<typeof db, "select">
}

export function createRepoAgentsMdRoute(deps: RepoAgentsMdDeps = {}) {
  const database = deps.db ?? db
  const app = new Hono()

  app.get("/:id/agents-md", async (c) => {
    const [repo] = await database
      .select()
      .from(repos)
      .where(eq(repos.id, c.req.param("id")))
    if (!repo) return c.json({ error: "Repo not found" }, 404)
    if (!instructionSymlinkEnabled(repo.runtimeType)) {
      return c.json({ error: `Instruction files are not supported by the ${repo.runtimeType} runtime` }, 403)
    }
    const fileName = instructionFileName(repo.runtimeType)
    return c.json({ content: await safeRead(join(repo.localPath, fileName)) })
  })

  app.put("/:id/agents-md", async (c) => {
    const [repo] = await database
      .select()
      .from(repos)
      .where(eq(repos.id, c.req.param("id")))
    if (!repo) return c.json({ error: "Repo not found" }, 404)
    if (!instructionSymlinkEnabled(repo.runtimeType)) {
      return c.json({ error: `Instruction files are not supported by the ${repo.runtimeType} runtime` }, 403)
    }
    const [body, err] = await parseBody(c, UpdateRepoAgentsMdBody)
    if (err) return err
    const fileName = instructionFileName(repo.runtimeType)
    await writeFile(join(repo.localPath, fileName), body.content, "utf-8")
    return c.json({ ok: true })
  })

  return app
}

export const repoAgentsMd = createRepoAgentsMdRoute()
