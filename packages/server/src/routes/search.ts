import { Hono } from "hono"
import { runGlobalSearch } from "../lib/search-service"

export const searchRoutes = new Hono()

// GET /api/search?q=<query>&scope=<all|sessions,issues,pulls,schedules,memories,fragments>&repoId=<optional>&limit=<optional>
searchRoutes.get("/", async (c) => {
  const q = c.req.query("q") ?? ""
  const scope = c.req.query("scope") || undefined
  const repoId = c.req.query("repoId") || undefined
  const rawLimit = c.req.query("limit")
  const limit = rawLimit !== undefined && rawLimit !== "" ? Number(rawLimit) : undefined

  const result = await runGlobalSearch({
    q,
    scope,
    repoId,
    limit: limit !== undefined && Number.isFinite(limit) ? limit : undefined,
  })
  return c.json(result)
})
