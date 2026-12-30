import { sql } from "drizzle-orm"
import { drizzle } from "drizzle-orm/postgres-js"
import postgres from "postgres"
import * as schema from "../../src/db/schema"

const DEFAULT_TEST_DATABASE_URL = "postgresql://fourth_spark:fourth_spark@localhost:5460/fourth_spark_test"

export function assertTestDatabaseName(dbName: string): void {
  if (!dbName || !dbName.endsWith("_test")) {
    throw new Error(
      `Refusing destructive test DB operation against non-test database "${dbName || "(unknown)"}". Database name must end with "_test".`,
    )
  }
}

export function assertTestDatabaseUrl(urlString: string): string {
  let dbName = ""
  try {
    dbName = new URL(urlString).pathname.replace(/^\/+/, "")
  } catch {
    throw new Error(`Invalid test database URL: ${urlString}`)
  }
  assertTestDatabaseName(dbName)
  return urlString
}

const TEST_DATABASE_URL = assertTestDatabaseUrl(process.env.TEST_DATABASE_URL ?? DEFAULT_TEST_DATABASE_URL)

let testClient: ReturnType<typeof postgres> | null = null

export function getTestDb() {
  if (!testClient) {
    testClient = postgres(TEST_DATABASE_URL, {
      max: 5,
      idle_timeout: 10,
      connect_timeout: 5,
    })
  }
  return drizzle(testClient, { schema })
}

export async function closeTestDb() {
  if (testClient) {
    await testClient.end()
    testClient = null
  }
}

const TRUNCATE_ORDER = [
  schema.todos,
  schema.parts,
  schema.messages,
  schema.sessionLinks,
  schema.issueTags,
  schema.prIssueLinks,
  schema.issueComments,
  schema.customAgentFragments,
  schema.agentMemories,
  schema.workspaces,
  schema.sessions,
  schema.pullRequests,
  schema.issues,
  schema.milestones,
  schema.tags,
  schema.promptFragments,
  schema.commanderConfig,
  schema.commanderRepoProfiles,
  schema.customAgents,
  schema.gitHosts,
  schema.settings,
  schema.repos,
]

export async function truncateAll(db: Pick<ReturnType<typeof getTestDb>, "execute">) {
  const result = (await db.execute(sql`SELECT current_database() AS db_name`)) as unknown as
    | Array<{ db_name?: unknown }>
    | { rows?: Array<{ db_name?: unknown }> }
  const rows = Array.isArray(result) ? result : (result?.rows ?? [])
  const currentDb = typeof rows[0]?.db_name === "string" ? rows[0].db_name : ""
  assertTestDatabaseName(currentDb)

  for (const table of TRUNCATE_ORDER) {
    await db.execute(sql`TRUNCATE TABLE ${table} CASCADE`)
  }
}
