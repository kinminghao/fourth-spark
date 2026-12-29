import { eq } from "drizzle-orm"
import { Hono } from "hono"
import { z } from "zod"
import { db } from "../db/index"
import { gitHosts } from "../db/schema"
import { notifyAssetChanged, recordSyncTombstone } from "../lib/peers/sync-engine"
import { parseBody } from "../lib/validation"

const CreateGitHostBody = z.object({
  host: z.string().min(1),
  platform: z.string().optional(),
  name: z.string().min(1),
  token: z.string().min(1),
})

const UpdateGitHostBody = z.object({
  host: z.string().optional(),
  platform: z.string().optional(),
  name: z.string().optional(),
  token: z.string().optional(),
})

export const gitHostRoutes = new Hono()

gitHostRoutes.get("/", async (c) => {
  const rows = await db.select().from(gitHosts)
  return c.json(rows.map((r) => ({ ...r, token: maskToken(r.token) })))
})

gitHostRoutes.post("/", async (c) => {
  const [body, err] = await parseBody(c, CreateGitHostBody)
  if (err) return err
  const now = Date.now()
  const id = crypto.randomUUID()
  const values = {
    id,
    host: body.host.toLowerCase().trim(),
    platform: body.platform ?? "gitea",
    name: body.name.trim(),
    token: body.token.trim(),
    createdAt: now,
    updatedAt: now,
  }
  await db.insert(gitHosts).values(values)
  notifyAssetChanged("git_host")
  return c.json({ ...values, token: maskToken(values.token) }, 201)
})

gitHostRoutes.put("/:id", async (c) => {
  const id = c.req.param("id")
  const [body, err] = await parseBody(c, UpdateGitHostBody)
  if (err) return err

  const updates: Record<string, unknown> = { updatedAt: Date.now() }
  if (body.host) updates.host = body.host.toLowerCase().trim()
  if (body.platform) updates.platform = body.platform
  if (body.name) updates.name = body.name.trim()
  if (body.token) updates.token = body.token.trim()

  await db.update(gitHosts).set(updates).where(eq(gitHosts.id, id))
  const [row] = await db.select().from(gitHosts).where(eq(gitHosts.id, id))
  if (!row) return c.json({ error: "not found" }, 404)
  notifyAssetChanged("git_host")
  return c.json({ ...row, token: maskToken(row.token) })
})

gitHostRoutes.delete("/:id", async (c) => {
  const id = c.req.param("id")
  await db.delete(gitHosts).where(eq(gitHosts.id, id))
  await recordSyncTombstone("git_host", id)
  notifyAssetChanged("git_host")
  return c.json({ ok: true })
})

function maskToken(token: string): string {
  if (token.length <= 8) return "••••••••"
  return `${token.slice(0, 4)}••••${token.slice(-4)}`
}
