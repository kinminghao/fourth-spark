import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  assertNoDatabaseDowngrade,
  DatabaseDowngradeError,
  DEFAULT_DATABASE_URL,
  type JournalEntry,
  loadMigrations,
  makeIdempotent,
  parseMigrationSequence,
  resolveDatabaseUrl,
} from "../../../src/db/migrate"

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function writeFakeMigrationDir(dir: string, entries: JournalEntry[], sqlByTag: Record<string, string>): void {
  mkdirSync(join(dir, "meta"), { recursive: true })
  writeFileSync(join(dir, "meta", "_journal.json"), JSON.stringify({ version: "7", dialect: "postgresql", entries }))
  for (const [tag, sql] of Object.entries(sqlByTag)) {
    writeFileSync(join(dir, `${tag}.sql`), sql)
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe("resolveDatabaseUrl", () => {
  test("reads databaseUrl dynamically without top-level freeze", () => {
    const env: Record<string, string | undefined> = {}
    expect(resolveDatabaseUrl(undefined, env)).toBe(DEFAULT_DATABASE_URL)

    env.DATABASE_URL = "postgresql://u:p@127.0.0.1:5499/dynamic_db"
    expect(resolveDatabaseUrl(undefined, env)).toBe("postgresql://u:p@127.0.0.1:5499/dynamic_db")

    expect(resolveDatabaseUrl("postgresql://u:p@127.0.0.1:6000/explicit_db", env)).toBe(
      "postgresql://u:p@127.0.0.1:6000/explicit_db",
    )
  })
})

describe("loadMigrations priority", () => {
  test("prefers explicit MIGRATIONS_DIR over embedded and fallback disk", async () => {
    const envDir = makeTempDir("fs-mig-env-")
    const embeddedDir = makeTempDir("fs-mig-emb-")
    const assetsDir = makeTempDir("fs-mig-assets-")
    const fallbackDir = join(assetsDir, "drizzle")

    writeFakeMigrationDir(envDir, [{ idx: 0, tag: "0000_from_env" }], { "0000_from_env": "SELECT 1;" })
    writeFakeMigrationDir(embeddedDir, [{ idx: 0, tag: "0000_from_embedded" }], { "0000_from_embedded": "SELECT 2;" })
    writeFakeMigrationDir(fallbackDir, [{ idx: 0, tag: "0000_from_fallback" }], { "0000_from_fallback": "SELECT 3;" })

    const loaded = await loadMigrations({
      env: { MIGRATIONS_DIR: envDir, FOURTH_SPARK_ASSETS_DIR: assetsDir },
      embeddedJournal: join(embeddedDir, "meta", "_journal.json"),
      embeddedSql: { "0000_from_embedded": join(embeddedDir, "0000_from_embedded.sql") },
    })

    expect(loaded.source).toBe("env-disk")
    expect(loaded.entries.map((e) => e.tag)).toEqual(["0000_from_env"])
    expect(await loaded.readSql("0000_from_env")).toBe("SELECT 1;")
  })

  test("returns none when explicit MIGRATIONS_DIR is missing _journal.json (does not fall through)", async () => {
    const emptyEnvDir = makeTempDir("fs-mig-empty-")
    const embeddedDir = makeTempDir("fs-mig-emb-")
    writeFakeMigrationDir(embeddedDir, [{ idx: 0, tag: "0000_from_embedded" }], { "0000_from_embedded": "SELECT 2;" })

    const loaded = await loadMigrations({
      env: { MIGRATIONS_DIR: emptyEnvDir },
      embeddedJournal: join(embeddedDir, "meta", "_journal.json"),
      embeddedSql: { "0000_from_embedded": join(embeddedDir, "0000_from_embedded.sql") },
    })

    expect(loaded.source).toBe("none")
    expect(loaded.entries).toEqual([])
  })

  test("prefers embedded migrations over fallback join(assetsDir, 'drizzle')", async () => {
    const embeddedDir = makeTempDir("fs-mig-emb-")
    const assetsDir = makeTempDir("fs-mig-assets-")
    const fallbackDir = join(assetsDir, "drizzle")

    writeFakeMigrationDir(
      embeddedDir,
      [
        { idx: 0, tag: "0000_embedded_a" },
        { idx: 1, tag: "0001_embedded_b" },
      ],
      {
        "0000_embedded_a": "CREATE TABLE a (id text);",
        "0001_embedded_b": "CREATE TABLE b (id text);",
      },
    )
    writeFakeMigrationDir(fallbackDir, [{ idx: 0, tag: "0000_from_fallback" }], { "0000_from_fallback": "SELECT 3;" })

    const loaded = await loadMigrations({
      env: { FOURTH_SPARK_ASSETS_DIR: assetsDir },
      embeddedJournal: join(embeddedDir, "meta", "_journal.json"),
      embeddedSql: {
        "0000_embedded_a": join(embeddedDir, "0000_embedded_a.sql"),
        "0001_embedded_b": join(embeddedDir, "0001_embedded_b.sql"),
      },
    })

    expect(loaded.source).toBe("embedded")
    expect(loaded.entries.map((e) => e.tag)).toEqual(["0000_embedded_a", "0001_embedded_b"])
    expect(await loaded.readSql("0001_embedded_b")).toBe("CREATE TABLE b (id text);")
    expect(await loaded.readSql("9999_missing")).toBeNull()
  })

  test("falls back to join(assetsDir, 'drizzle') when embedded journal is null", async () => {
    const assetsDir = makeTempDir("fs-mig-assets-")
    const fallbackDir = join(assetsDir, "drizzle")
    writeFakeMigrationDir(fallbackDir, [{ idx: 0, tag: "0000_from_fallback" }], { "0000_from_fallback": "SELECT 3;" })

    const loaded = await loadMigrations({
      env: { FOURTH_SPARK_ASSETS_DIR: assetsDir },
      embeddedJournal: null,
      embeddedSql: {},
    })

    expect(loaded.source).toBe("fallback-disk")
    expect(loaded.entries.map((e) => e.tag)).toEqual(["0000_from_fallback"])
    expect(await loaded.readSql("0000_from_fallback")).toBe("SELECT 3;")
  })
})

describe("database downgrade protection", () => {
  const currentJournal: JournalEntry[] = [
    { idx: 0, tag: "0000_cute_hemingway" },
    { idx: 1, tag: "0001_add-repos-table" },
    { idx: 2, tag: "0002_tearful_gorilla_man" },
  ]

  test("parseMigrationSequence extracts 4+ digit prefixes and ignores non-standard hashes", () => {
    expect(parseMigrationSequence("0000_cute_hemingway")).toBe(0)
    expect(parseMigrationSequence("0001_add-repos-table")).toBe(1)
    expect(parseMigrationSequence("0022_commander_profiles_and_config")).toBe(22)
    expect(parseMigrationSequence("10000_future_scale")).toBe(10000)
    expect(parseMigrationSequence("0023-hyphen-tag")).toBe(23)

    // Non-standard / legacy SHA-256 / test noise
    expect(parseMigrationSequence("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855")).toBeNull()
    expect(parseMigrationSequence("manual_fix")).toBeNull()
    expect(parseMigrationSequence("test_noise")).toBeNull()
    expect(parseMigrationSequence("123_short_prefix")).toBeNull()
    expect(parseMigrationSequence("")).toBeNull()
  })

  test("allows empty, older, and up-to-date databases", () => {
    expect(() => assertNoDatabaseDowngrade(currentJournal, [])).not.toThrow()
    expect(() => assertNoDatabaseDowngrade(currentJournal, [{ id: 1, hash: "0000_cute_hemingway" }])).not.toThrow()
    expect(() =>
      assertNoDatabaseDowngrade(currentJournal, [
        { id: 1, hash: "0000_cute_hemingway" },
        { id: 2, hash: "0001_add-repos-table" },
        { id: 3, hash: "0002_tearful_gorilla_man" },
      ]),
    ).not.toThrow()
  })

  test("blocks startup when database contains higher-sequence migrations", () => {
    expect(() =>
      assertNoDatabaseDowngrade(currentJournal, [
        { id: 1, hash: "0000_cute_hemingway" },
        { id: 2, hash: "0001_add-repos-table" },
        { id: 3, hash: "0002_tearful_gorilla_man" },
        { id: 4, hash: "0003_new_feature" },
        { id: 5, hash: "0004_another_feature" },
      ]),
    ).toThrow(DatabaseDowngradeError)

    try {
      assertNoDatabaseDowngrade(currentJournal, [{ id: 1, hash: "0005_far_future" }])
      throw new Error("expected DatabaseDowngradeError")
    } catch (err) {
      expect(err).toBeInstanceOf(DatabaseDowngradeError)
      const downgradeErr = err as DatabaseDowngradeError
      expect(downgradeErr.newerMigrations).toEqual(["0005_far_future"])
      expect(downgradeErr.maxSupportedTag).toBe("0002_tearful_gorilla_man")
      expect(downgradeErr.message).toContain("0005_far_future")
      expect(downgradeErr.message).toContain("0002_tearful_gorilla_man")
    }
  })

  test("blocks unknown same-max-sequence migration applied after latest known migration", () => {
    expect(() =>
      assertNoDatabaseDowngrade(currentJournal, [
        { id: 1, hash: "0000_cute_hemingway" },
        { id: 2, hash: "0001_add-repos-table" },
        { id: 3, hash: "0002_tearful_gorilla_man" },
        { id: 4, hash: "0002_divergent_newer_schema" },
      ]),
    ).toThrow(DatabaseDowngradeError)
  })

  test("ignores legacy SHA-256 hashes, test noise, and older historical renamed tags", () => {
    expect(() =>
      assertNoDatabaseDowngrade(currentJournal, [
        { id: 1, hash: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855" },
        { id: 2, hash: "0000_cute_hemingway" },
        { id: 3, hash: "0001_legacy_renamed_table" },
        { id: 4, hash: "0001_add-repos-table" },
        { id: 5, hash: "0002_tearful_gorilla_man" },
        { id: 6, hash: "test_seed_noise" },
        { id: 7, hash: "123_short" },
      ]),
    ).not.toThrow()
  })
})

describe("makeIdempotent", () => {
  test("rewrites DDL statements idempotently", () => {
    expect(makeIdempotent('CREATE TABLE "foo" (id text);')).toBe('CREATE TABLE IF NOT EXISTS "foo" (id text);')
    expect(makeIdempotent('ALTER TABLE "foo" ADD COLUMN "bar" text;')).toBe(
      'ALTER TABLE "foo" ADD COLUMN IF NOT EXISTS "bar" text;',
    )
    expect(makeIdempotent('CREATE UNIQUE INDEX "idx" ON "foo" ("bar");')).toBe(
      'CREATE UNIQUE INDEX IF NOT EXISTS "idx" ON "foo" ("bar");',
    )
  })
})
