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

export interface SettingsRouteDeps {
  db?: Pick<typeof db, "select" | "insert" | "delete">
  recordSyncTombstone?: typeof recordSyncTombstone
  notifyAssetChanged?: typeof notifyAssetChanged
}

export function createSettingsRoutes(deps: SettingsRouteDeps = {}) {
  const database = deps.db ?? db
  const recordTombstone = deps.recordSyncTombstone ?? recordSyncTombstone
  const notifyChanged = deps.notifyAssetChanged ?? notifyAssetChanged
  const app = new Hono()

  app.get("/", async (c) => {
    const rows = await database.select().from(settings)
    const map: Record<string, string> = {}
    for (const row of rows) map[row.key] = row.value
    return c.json(map)
  })

  app.put("/:key", async (c) => {
    const key = c.req.param("key")
    const [body, err] = await parseBody(c, UpdateSettingBody)
    if (err) return err
    const now = Date.now()
    await database
      .insert(settings)
      .values({ key, value: body.value, updatedAt: now })
      .onConflictDoUpdate({ target: settings.key, set: { value: body.value, updatedAt: now } })
    if (key === ANTIGRAVITY_BLACKLIST_SETTING_KEY) {
      invalidateCommandBlacklistCache()
    }
    if (isSyncableSettingKey(key)) {
      notifyChanged("setting")
    }
    return c.json({ ok: true })
  })

  app.delete("/:key", async (c) => {
    const key = c.req.param("key")
    await database.delete(settings).where(eq(settings.key, key))
    if (key === ANTIGRAVITY_BLACKLIST_SETTING_KEY) {
      invalidateCommandBlacklistCache()
    }
    if (isSyncableSettingKey(key)) {
      await recordTombstone("setting", key)
      notifyChanged("setting")
    }
    return c.json({ ok: true })
  })

  return app
}

export const settingsRoutes = createSettingsRoutes()
