import { Hono } from "hono"
import { z } from "zod"
import { RuntimeDiscoveryError, type RuntimeDiscoveryService, runtimeDiscovery } from "../core/runtime-discovery"
import { parseBody } from "../lib/validation"

const ToggleRuntimeBody = z.object({
  enabled: z.boolean(),
})

const SetDefaultRuntimeBody = z.object({
  runtimeId: z.string().min(1).nullable(),
})

export function createRuntimeRoutes(service: RuntimeDiscoveryService = runtimeDiscovery): Hono {
  const routes = new Hono()

  routes.get("/", async (c) => {
    const refresh = c.req.query("refresh") === "1" || c.req.query("refresh") === "true"
    const catalog = await service.getCatalog({ refresh })
    return c.json(catalog)
  })

  routes.put("/default", async (c) => {
    const [body, err] = await parseBody(c, SetDefaultRuntimeBody)
    if (err) return err
    try {
      const catalog = await service.setPreferredDefault(body.runtimeId)
      return c.json(catalog)
    } catch (e) {
      if (e instanceof RuntimeDiscoveryError) {
        return c.json({ error: e.message }, e.status as 400 | 404)
      }
      throw e
    }
  })

  routes.patch("/:id", async (c) => {
    const id = c.req.param("id")
    const [body, err] = await parseBody(c, ToggleRuntimeBody)
    if (err) return err
    try {
      const catalog = await service.setRuntimeEnabled(id, body.enabled)
      return c.json(catalog)
    } catch (e) {
      if (e instanceof RuntimeDiscoveryError) {
        return c.json({ error: e.message }, e.status as 400 | 404)
      }
      throw e
    }
  })

  return routes
}

export const runtimeRoutes = createRuntimeRoutes()
