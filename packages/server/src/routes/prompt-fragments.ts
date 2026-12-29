import { asc, eq, isNull, or } from "drizzle-orm"
import { Hono } from "hono"
import { z } from "zod"
import { db } from "../db/index"
import { promptFragments } from "../db/schema"
import { notifyAssetChanged, recordSyncTombstone } from "../lib/peers/sync-engine"
import { MAX_CONTENT_LENGTH, MAX_NAME_LENGTH, parseBody } from "../lib/validation"

const CreateFragmentBody = z.object({
  name: z.string().min(1).max(MAX_NAME_LENGTH),
  content: z.string().max(MAX_CONTENT_LENGTH).optional(),
})

const UpdateFragmentBody = z.object({
  name: z.string().max(MAX_NAME_LENGTH).optional(),
  content: z.string().max(MAX_CONTENT_LENGTH).optional(),
  sortOrder: z.number().int().optional(),
})

export const globalFragments = new Hono()

globalFragments.get("/", async (c) => {
  const rows = await db
    .select()
    .from(promptFragments)
    .where(isNull(promptFragments.repoId))
    .orderBy(asc(promptFragments.sortOrder), asc(promptFragments.createdAt))
  return c.json(rows)
})

globalFragments.post("/", async (c) => {
  const [body, err] = await parseBody(c, CreateFragmentBody)
  if (err) return err

  const now = Date.now()
  const row = {
    id: crypto.randomUUID(),
    name: body.name.trim(),
    content: body.content ?? "",
    repoId: null,
    sortOrder: 0,
    createdAt: now,
    updatedAt: now,
  }
  await db.insert(promptFragments).values(row)
  notifyAssetChanged("prompt_fragment")
  return c.json(row, 201)
})

globalFragments.put("/:id", async (c) => {
  const id = c.req.param("id")
  const [body, err] = await parseBody(c, UpdateFragmentBody)
  if (err) return err

  const updates: Record<string, unknown> = { updatedAt: Date.now() }
  if (body.name !== undefined) updates.name = body.name.trim()
  if (body.content !== undefined) updates.content = body.content
  if (body.sortOrder !== undefined) updates.sortOrder = body.sortOrder

  await db.update(promptFragments).set(updates).where(eq(promptFragments.id, id))
  const [row] = await db.select().from(promptFragments).where(eq(promptFragments.id, id))
  if (!row) return c.json({ error: "not found" }, 404)
  if (row.repoId === null) notifyAssetChanged("prompt_fragment")
  return c.json(row)
})

globalFragments.delete("/:id", async (c) => {
  const id = c.req.param("id")
  const [existing] = await db
    .select({ repoId: promptFragments.repoId })
    .from(promptFragments)
    .where(eq(promptFragments.id, id))
  await db.delete(promptFragments).where(eq(promptFragments.id, id))
  if (existing && existing.repoId === null) {
    await recordSyncTombstone("prompt_fragment", id)
    notifyAssetChanged("prompt_fragment")
  }
  return c.json({ ok: true })
})

export const repoFragments = new Hono()

repoFragments.get("/", async (c) => {
  const repoId = c.req.param("repoId")!
  const rows = await db
    .select()
    .from(promptFragments)
    .where(or(isNull(promptFragments.repoId), eq(promptFragments.repoId, repoId)))
    .orderBy(asc(promptFragments.sortOrder), asc(promptFragments.createdAt))
  return c.json(rows)
})
