import { Hono } from "hono"
import { getWorkOverview, getWorkProjectItems, isValidWorkViewId, listWorkViewItems } from "../lib/work-service"

export const workRoutes = new Hono()

workRoutes.get("/overview", async (c) => {
  const overview = await getWorkOverview()
  return c.json(overview)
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
