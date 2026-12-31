import { drizzle, type PostgresJsDatabase } from "drizzle-orm/postgres-js"
import postgres from "postgres"
import * as schema from "./schema"

export const DEFAULT_DATABASE_URL = "postgresql://fourth_spark:fourth_spark@localhost:5460/fourth_spark"

export type Database = PostgresJsDatabase<typeof schema>

let sqlClient: postgres.Sql | null = null
let dbInstance: Database | null = null
let currentUrl: string | null = null

function createConnection(url: string): { client: postgres.Sql; db: Database } {
  const client = postgres(url, {
    max: 10,
    idle_timeout: 20, // Close idle connections after 20s
    max_lifetime: 60 * 30, // Recycle connections every 30 min — survives PG restarts
    connect_timeout: 10, // Fail fast on unreachable DB
  })
  return { client, db: drizzle(client, { schema }) }
}

/**
 * Explicitly initialize (or re-initialize) the shared database connection pool.
 * Must be called once the effective DATABASE_URL is known (e.g., after embedded
 * PostgreSQL starts and binds a dynamic port).
 */
export function initDb(url: string): Database {
  const normalized = url.trim()
  if (!normalized) {
    throw new Error("initDb requires a non-empty PostgreSQL connection URL")
  }
  if (dbInstance && currentUrl === normalized) {
    return dbInstance
  }
  const previousClient = sqlClient
  const { client, db: nextDb } = createConnection(normalized)
  sqlClient = client
  dbInstance = nextDb
  currentUrl = normalized

  if (previousClient) {
    void previousClient.end({ timeout: 5 }).catch(() => undefined)
  }
  return nextDb
}

/**
 * Return the active Drizzle database instance, lazily initializing from
 * `process.env.DATABASE_URL ?? DEFAULT_DATABASE_URL` on first access if
 * `initDb()` has not been called yet.
 */
export function getDb(): Database {
  if (dbInstance) return dbInstance
  const url = process.env.DATABASE_URL?.trim() || DEFAULT_DATABASE_URL
  return initDb(url)
}

/** Return the connection URL of the active pool, or null if not yet initialized. */
export function getCurrentDbUrl(): string | null {
  return currentUrl
}

/** Whether the database pool has been initialized. */
export function isDbInitialized(): boolean {
  return dbInstance !== null
}

/**
 * Gracefully close the active postgres.js connection pool and reset lazy state.
 */
export async function closeDb(): Promise<void> {
  const client = sqlClient
  sqlClient = null
  dbInstance = null
  currentUrl = null
  if (client) {
    await client.end({ timeout: 5 })
  }
}

/**
 * Lazy Proxy over the active Drizzle `db` instance.
 * Preserves 100% compatibility with all 40+ route/service modules and
 * integration tests without opening a connection or freezing DATABASE_URL
 * at module import time.
 */
export const db: Database = new Proxy({} as Database, {
  get(_target, prop) {
    // Prevent treating `db` as a Promise/thenable when returned from async functions.
    if (prop === "then") return undefined
    const instance = getDb()
    const value = Reflect.get(instance, prop, instance)
    return typeof value === "function" ? value.bind(instance) : value
  },
  has(_target, prop) {
    return Reflect.has(getDb(), prop)
  },
  ownKeys() {
    return Reflect.ownKeys(getDb())
  },
  getOwnPropertyDescriptor(_target, prop) {
    return Reflect.getOwnPropertyDescriptor(getDb(), prop)
  },
  getPrototypeOf() {
    return Object.getPrototypeOf(getDb())
  },
})
