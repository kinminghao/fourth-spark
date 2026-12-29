import { eq } from "drizzle-orm"
import { Hono } from "hono"
import { z } from "zod"
import { db } from "../db/index"
import { settings } from "../db/schema"
import { isSyncableSettingKey, notifyAssetChanged, recordSyncTombstone } from "../lib/peers/sync-engine"
import { MAX_SETTING_VALUE_LENGTH, parseBody } from "../lib/validation"
import { ANTIGRAVITY_BLACKLIST_SETTING_KEY, invalidateCommandBlacklistCache } from "../runtimes/antigravity/blacklist"

const UpdateSettingBody = z.object({
  value: z.string().max(MAX_SETTING_VALUE_LENGTH),
})

export const settingsRoutes = new Hono()

settingsRoutes.get("/", async (c) => {
  const rows = await db.select().from(settings)
  const map: Record<string, string> = {}
  for (const row of rows) map[row.key] = row.value
  return c.json(map)
})

settingsRoutes.put("/:key", async (c) => {
  const key = c.req.param("key")
  const [body, err] = await parseBody(c, UpdateSettingBody)
  if (err) return err
  const now = Date.now()
  await db
    .insert(settings)
    .values({ key, value: body.value, updatedAt: now })
    .onConflictDoUpdate({ target: settings.key, set: { value: body.value, updatedAt: now } })
  if (key === ANTIGRAVITY_BLACKLIST_SETTING_KEY) {
    invalidateCommandBlacklistCache()
  }
  if (isSyncableSettingKey(key)) {
    notifyAssetChanged("setting")
  }
  return c.json({ ok: true })
})

settingsRoutes.delete("/:key", async (c) => {
  const key = c.req.param("key")
  await db.delete(settings).where(eq(settings.key, key))
  if (key === ANTIGRAVITY_BLACKLIST_SETTING_KEY) {
    invalidateCommandBlacklistCache()
  }
  if (isSyncableSettingKey(key)) {
    await recordSyncTombstone("setting", key)
    notifyAssetChanged("setting")
  }
  return c.json({ ok: true })
})
