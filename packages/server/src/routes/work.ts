import { Hono } from "hono"
import { z } from "zod"
import { parseBody } from "../lib/validation"
import {
  getWorkOverview,
  getWorkProjectItems,
  isValidWorkViewId,
  listWorkViewItems,
  saveWorkProjectOrder,
} from "../lib/work-service"

const ProjectOrderBody = z.object({
  repoIds: z.array(z.string().min(1)).max(500),
})

export const workRoutes = new Hono()

workRoutes.get("/overview", async (c) => {
  const overview = await getWorkOverview()
  return c.json(overview)
})

workRoutes.put("/projects/order", async (c) => {
  const [body, err] = await parseBody(c, ProjectOrderBody)
  if (err) return err
  const repoIds = await saveWorkProjectOrder(body.repoIds)
  return c.json({ ok: true, repoIds })
})

workRoutes.get("/projects/:repoId/items", async (c) => {
  const repoId = c.req.param("repoId")
  const rawLimit = Number(c.req.query("limit") ?? 6)
  const limit = Number.isFinite(rawLimit) ? rawLimit : 6
  const data = await getWorkProjectItems(repoId, limit)
  if (!data) return c.json({ error: "Repository not found" }, 404)
  return c.json(data)
})

workRoutes.get("/views/:viewId", async (c) => {
  const viewId = c.req.param("viewId")
  if (!isValidWorkViewId(viewId)) {
    return c.json({ error: "Invalid work view" }, 400)
  }
  const repoId = c.req.query("repoId") || undefined
  const agentId = c.req.query("agentId") || undefined
  const q = c.req.query("q") || undefined
  const state = c.req.query("state") || undefined
  const rawLimit = c.req.query("limit")
  const rawOffset = c.req.query("offset")
  const limit = rawLimit ? Number(rawLimit) : undefined
  const offset = rawOffset ? Number(rawOffset) : undefined

  const res = await listWorkViewItems(viewId, {
    repoId,
    agentId,
    q,
    state,
    limit: limit && Number.isFinite(limit) ? limit : undefined,
    offset: offset && Number.isFinite(offset) ? offset : undefined,
  })
  return c.json(res)
})
