import { Hono } from "hono"
import { z } from "zod"
import { DEFAULT_ACCOUNT_PROVIDER, getAccountProvider } from "../lib/account-providers"
import { removeAccount } from "../lib/account-store"
import { switchToAccount } from "../lib/account-switcher"
import { addApiKeyAccount } from "../lib/api-key-onboard"
import { collectUsage, retagActiveInCache } from "../lib/claude-usage"
import { parseBody } from "../lib/validation"
import { collectAntigravityUsage } from "../runtimes/antigravity/usage"
import { collectClaudeCodeUsage } from "../runtimes/claude-code/usage"
import { collectCodexUsage } from "../runtimes/codex/usage"

const SwitchAccountBody = z.object({
  accountId: z.string().min(1),
  provider: z.string().min(1).optional(),
})
const AddAccountBody = z.object({
  provider: z.string().min(1),
  key: z.string().min(1),
})

function isRegisteredAccountProvider(id: string): boolean {
  try {
    getAccountProvider(id)
    return true
  } catch {
    return false
  }
}

export const usageRoutes = new Hono()

usageRoutes.get("/", async (c) => {
  const provider = c.req.query("provider") ?? DEFAULT_ACCOUNT_PROVIDER
  if (!isRegisteredAccountProvider(provider)) {
    return c.json({ error: `unknown account provider: ${provider}` }, 400)
  }
  const result = await collectUsage(provider)
  return c.json(result)
})

usageRoutes.get("/claude-code", async (c) => {
  const refreshParam = c.req.query("refresh")
  const forceRefresh = refreshParam === "1" || refreshParam === "true"
  const result = await collectClaudeCodeUsage({ forceRefresh })
  return c.json(result)
})

usageRoutes.get("/antigravity", async (c) => {
  const refreshParam = c.req.query("refresh")
  const forceRefresh = refreshParam === "1" || refreshParam === "true"
  const result = await collectAntigravityUsage({ forceRefresh })
  return c.json(result)
})

usageRoutes.get("/codex", async (c) => {
  const refreshParam = c.req.query("refresh")
  const forceRefresh = refreshParam === "1" || refreshParam === "true"
  const result = await collectCodexUsage({ forceRefresh })
  return c.json(result)
})

usageRoutes.post("/switch", async (c) => {
  const [body, err] = await parseBody(c, SwitchAccountBody)
  if (err) return err
  const provider = body.provider ?? DEFAULT_ACCOUNT_PROVIDER
  if (!isRegisteredAccountProvider(provider)) {
    return c.json({ error: `unknown account provider: ${provider}` }, 400)
  }

  try {
    await switchToAccount(provider, body.accountId)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return c.json({ error: msg }, 400)
  }
  const result = retagActiveInCache(provider, body.accountId) ?? (await collectUsage(provider))
  return c.json(result)
})

usageRoutes.post("/accounts", async (c) => {
  const [body, err] = await parseBody(c, AddAccountBody)
  if (err) return err
  if (!isRegisteredAccountProvider(body.provider)) {
    return c.json({ error: `unknown account provider: ${body.provider}` }, 400)
  }
  const result = await addApiKeyAccount(body.provider, body.key)
  if (!result.ok) {
    const status = result.reason === "unreachable" || result.reason === "unexpected" ? 502 : 400
    return c.json(result, status)
  }
  return c.json(result)
})

usageRoutes.delete("/accounts/:id", async (c) => {
  const id = c.req.param("id")
  const result = await removeAccount(id)
  if (!result.ok) {
    return c.json({ error: result.reason }, 400)
  }
  return c.json(result)
})
