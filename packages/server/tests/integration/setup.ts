const targetUrl =
  process.env.TEST_DATABASE_URL ?? "postgresql://fourth_spark:fourth_spark@localhost:5460/fourth_spark_test"
const dbName = new URL(targetUrl).pathname.replace(/^\/+/, "")
if (!dbName.endsWith("_test")) {
  throw new Error(`Integration tests require a *_test database, got "${dbName}"`)
}
process.env.DATABASE_URL = targetUrl
