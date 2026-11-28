import { mkdir, readFile, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { eq } from "drizzle-orm"
import { Hono } from "hono"
import { z } from "zod"
import { db } from "../db/index"
import { repos } from "../db/schema"
import { globalOpencodeConfigDir } from "../lib/opencode-config"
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

const INSTRUCTION_FILES: Record<string, { fileName: string; globalDir: string }> = {
  opencode: { fileName: "AGENTS.md", globalDir: globalOpencodeConfigDir() },
  "claude-code": { fileName: "CLAUDE.md", globalDir: join(homedir(), ".claude") },
}

const INSTRUCTION_SYMLINK_DISABLED = new Set(["antigravity"])

function instructionConfig(runtimeType?: string | null) {
  return INSTRUCTION_FILES[runtimeType ?? "opencode"] ?? INSTRUCTION_FILES.opencode
}

export function instructionFileName(runtimeType?: string | null): string {
  return instructionConfig(runtimeType).fileName
}

export function instructionSymlinkEnabled(runtimeType?: string | null): boolean {
  return !INSTRUCTION_SYMLINK_DISABLED.has(runtimeType ?? "")
}

const DEFAULT_GLOBAL_PATH = join(globalOpencodeConfigDir(), "AGENTS.md")

// ---------------------------------------------------------------------------
// Global AGENTS.md — mount at /api/agents-md
// ---------------------------------------------------------------------------
export const globalAgentsMd = new Hono()

globalAgentsMd.get("/", async (c) => {
  const rt = c.req.query("runtimeType")
  if (rt && !instructionSymlinkEnabled(rt)) {
    return c.json({ error: "Instruction files are not supported by the Antigravity runtime" }, 403)
  }
  const globalPath = rt ? join(instructionConfig(rt).globalDir, instructionConfig(rt).fileName) : DEFAULT_GLOBAL_PATH
  return c.json({ content: await safeRead(globalPath) })
})

globalAgentsMd.put("/", async (c) => {
  const [body, err] = await parseBody(c, UpdateGlobalAgentsMdBody)
  if (err) return err
  if (!instructionSymlinkEnabled(body.runtimeType)) {
    return c.json({ error: "Instruction files are not supported by the Antigravity runtime" }, 403)
  }
  const cfg = instructionConfig(body.runtimeType)
  await safeWrite(join(cfg.globalDir, cfg.fileName), body.content)
  return c.json({ ok: true })
})

// ---------------------------------------------------------------------------
// Repo-scoped instruction file — mount at /api/repos
// ---------------------------------------------------------------------------
export const repoAgentsMd = new Hono()

repoAgentsMd.get("/:id/agents-md", async (c) => {
  const [repo] = await db
    .select()
    .from(repos)
    .where(eq(repos.id, c.req.param("id")))
  if (!repo) return c.json({ error: "Repo not found" }, 404)
  if (!instructionSymlinkEnabled(repo.runtimeType)) {
    return c.json({ error: "Instruction files are not supported by the Antigravity runtime" }, 403)
  }
  const fileName = instructionFileName(repo.runtimeType)
  return c.json({ content: await safeRead(join(repo.localPath, fileName)) })
})

repoAgentsMd.put("/:id/agents-md", async (c) => {
  const [repo] = await db
    .select()
    .from(repos)
    .where(eq(repos.id, c.req.param("id")))
  if (!repo) return c.json({ error: "Repo not found" }, 404)
  if (!instructionSymlinkEnabled(repo.runtimeType)) {
    return c.json({ error: "Instruction files are not supported by the Antigravity runtime" }, 403)
  }
  const [body, err] = await parseBody(c, UpdateRepoAgentsMdBody)
  if (err) return err
  const fileName = instructionFileName(repo.runtimeType)
  await writeFile(join(repo.localPath, fileName), body.content, "utf-8")
  return c.json({ ok: true })
})
