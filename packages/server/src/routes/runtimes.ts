import { Hono } from "hono"
import { RUNTIME_INFO } from "../core/runtime-capabilities"

export const runtimeRoutes = new Hono()

runtimeRoutes.get("/", (c) => {
  return c.json({ runtimes: RUNTIME_INFO, defaultRuntime: "opencode" })
})
