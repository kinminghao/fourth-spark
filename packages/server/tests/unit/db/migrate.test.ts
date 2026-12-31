import { afterEach, describe, expect, test } from "bun:test"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { EMBEDDED_PG_VERSION } from "../../../src/db/embedded-pg"
import {
  assertNoDatabaseDowngrade,
  createPreMigrateBackup,
  DatabaseDowngradeError,
  DEFAULT_DATABASE_URL,
  type JournalEntry,
  loadMigrations,
  makeIdempotent,
  parseMigrationSequence,
  prunePreMigrateBackups,
  redactDatabaseUrlCredentials,
  resolveDatabaseUrl,
  resolvePgDumpBin,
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

describe("pre-migration backup & rolling retention", () => {
  test("resolvePgDumpBin prefers explicit pgBinDir, then embedded runtime, then PATH", () => {
    const dataDir = makeTempDir("fs-mig-pgdump-data-")
    const explicitBin = makeTempDir("fs-mig-pgdump-explicit-")
    const embeddedBin = join(dataDir, "pg", "runtime", EMBEDDED_PG_VERSION, "bin")
    mkdirSync(embeddedBin, { recursive: true })

    writeFileSync(join(explicitBin, "pg_dump"), "#!/bin/sh\n")
    writeFileSync(join(embeddedBin, "postgres"), "#!/bin/sh\n")
    writeFileSync(join(embeddedBin, "pg_dump"), "#!/bin/sh\n")

    expect(
      resolvePgDumpBin({
        pgBinDir: explicitBin,
        dataDir,
        env: {},
        whichFn: () => "/usr/bin/pg_dump",
      }),
    ).toBe(join(explicitBin, "pg_dump"))

    expect(
      resolvePgDumpBin({
        dataDir,
        env: {},
        whichFn: () => "/usr/bin/pg_dump",
      }),
    ).toBe(join(embeddedBin, "pg_dump"))

    const emptyDataDir = makeTempDir("fs-mig-pgdump-empty-")
    expect(
      resolvePgDumpBin({
        dataDir: emptyDataDir,
        env: {},
        whichFn: () => "/usr/local/bin/pg_dump",
      }),
    ).toBe("/usr/local/bin/pg_dump")

    expect(
      resolvePgDumpBin({
        dataDir: emptyDataDir,
        env: {},
        whichFn: () => null,
      }),
    ).toBeNull()
  })

  test("prunePreMigrateBackups keeps the 5 newest snapshots and ignores unrelated files", () => {
    const backupDir = makeTempDir("fs-mig-prune-")
    const baseTime = Date.now() - 100_000

    for (let i = 1; i <= 7; i++) {
      const p = join(backupDir, `pre-migrate-0.5.0-2026-01-0${i}T00-00-00Z.dump`)
      writeFileSync(p, `dump-${i}`)
      const t = new Date(baseTime + i * 1000)
      utimesSync(p, t, t)
    }
    const unrelated = join(backupDir, "docker-migrate-manual.dump")
    writeFileSync(unrelated, "keep-me")

    const pruned = prunePreMigrateBackups(backupDir, 5)
    expect(pruned.length).toBe(2)

    const remaining = readdirSync(backupDir).sort()
    expect(remaining).toEqual([
      "docker-migrate-manual.dump",
      "pre-migrate-0.5.0-2026-01-03T00-00-00Z.dump",
      "pre-migrate-0.5.0-2026-01-04T00-00-00Z.dump",
      "pre-migrate-0.5.0-2026-01-05T00-00-00Z.dump",
      "pre-migrate-0.5.0-2026-01-06T00-00-00Z.dump",
      "pre-migrate-0.5.0-2026-01-07T00-00-00Z.dump",
    ])
  })

  test("createPreMigrateBackup runs pg_dump -Fc and enforces 5-backup retention", () => {
    const dataDir = makeTempDir("fs-mig-bkp-")
    const fakeBin = makeTempDir("fs-mig-bin-")
    const pgDumpPath = join(fakeBin, "pg_dump")
    writeFileSync(pgDumpPath, "#!/bin/sh\nexit 0\n")
    chmodSync(pgDumpPath, 0o755)

    const backupDir = join(dataDir, "backups")
    mkdirSync(backupDir, { recursive: true })
    const oldTime = Date.now() - 60_000
    for (let i = 1; i <= 5; i++) {
      const p = join(backupDir, `pre-migrate-0.4.0-2026-01-0${i}.dump`)
      writeFileSync(p, "old")
      const t = new Date(oldTime + i * 1000)
      utimesSync(p, t, t)
    }

    const calls: Array<{ file: string; args: string[] }> = []
    const res = createPreMigrateBackup("postgresql://fourth_spark@127.0.0.1:5460/fourth_spark", {
      pgBinDir: fakeBin,
      dataDir,
      version: "0.5.0",
      timestamp: "2026-12-31T12-00-00Z",
      execFileSyncFn: (file, args) => {
        calls.push({ file, args })
        const outIdx = args.indexOf("-f")
        if (outIdx !== -1 && args[outIdx + 1]) {
          writeFileSync(args[outIdx + 1], "PGDMP-fake-custom-archive")
        }
      },
    })

    expect(res.warning).toBeUndefined()
    expect(res.backupPath).toBe(join(backupDir, "pre-migrate-0.5.0-2026-12-31T12-00-00Z.dump"))
    expect(existsSync(res.backupPath!)).toBe(true)
    expect(calls).toEqual([
      {
        file: pgDumpPath,
        args: ["-Fc", "-f", res.backupPath!, "postgresql://fourth_spark@127.0.0.1:5460/fourth_spark"],
      },
    ])
    expect(res.pruned.length).toBe(1)
    expect(readdirSync(backupDir).length).toBe(5)
    expect(statSync(backupDir).mode & 0o777).toBe(0o700)
    expect(statSync(res.backupPath!).mode & 0o777).toBe(0o600)
  })

  test("createPreMigrateBackup redacts DATABASE_URL passwords on pg_dump failure", () => {
    const dataDir = makeTempDir("fs-mig-redact-")
    const fakeBin = makeTempDir("fs-mig-redact-bin-")
    writeFileSync(join(fakeBin, "pg_dump"), "#!/bin/sh\nexit 1\n")
    chmodSync(join(fakeBin, "pg_dump"), 0o755)

    const secretUrl = "postgresql://admin:Sup3rS3cret!Pass@db.internal:5432/fourth_spark"
    const res = createPreMigrateBackup(secretUrl, {
      pgBinDir: fakeBin,
      dataDir,
      version: "0.5.0",
      timestamp: "2026-12-31T12-00-00Z",
      execFileSyncFn: () => {
        const err = new Error(`Command failed: pg_dump -Fc ${secretUrl}`) as Error & { stderr?: string }
        err.stderr = `pg_dump: error: connection to ${secretUrl} failed (password=Sup3rS3cret!Pass)`
        throw err
      },
    })

    expect(res.backupPath).toBeNull()
    expect(res.warning).toBeDefined()
    expect(res.warning).not.toContain("Sup3rS3cret!Pass")
    expect(res.warning).toContain("postgresql://admin:***@db.internal:5432/fourth_spark")
    expect(res.warning).toContain("password=***")
    // Partial dump file must be removed
    expect(readdirSync(join(dataDir, "backups"))).toEqual([])
  })

  test("redactDatabaseUrlCredentials scrubs postgres/postgresql URLs and keyword passwords", () => {
    expect(redactDatabaseUrlCredentials("connect postgres://u:my%20pass@127.0.0.1:5432/app failed")).toBe(
      "connect postgres://u:***@127.0.0.1:5432/app failed",
    )
    expect(redactDatabaseUrlCredentials("host=localhost password='secret value' dbname=test")).toBe(
      "host=localhost password=*** dbname=test",
    )
  })

  test("createPreMigrateBackup warns without blocking when pg_dump is unavailable", () => {
    const dataDir = makeTempDir("fs-mig-nobin-")
    const res = createPreMigrateBackup("postgresql://fourth_spark@127.0.0.1:5460/fourth_spark", {
      dataDir,
      env: {},
      whichFn: () => null,
    })

    expect(res.backupPath).toBeNull()
    expect(res.pruned).toEqual([])
    expect(res.warning).toContain("pg_dump not found")
  })
})
