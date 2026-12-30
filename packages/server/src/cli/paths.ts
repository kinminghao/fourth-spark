import { execFileSync, execSync } from "node:child_process"
import { existsSync, mkdirSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join, resolve } from "node:path"
import postgres from "postgres"
import { ACCOUNT_LOCK_FILE, ACCOUNT_LOG_FILE, DATA_DIR, LOG_DIR } from "./log-path"

export { ACCOUNT_LOCK_FILE, ACCOUNT_LOG_FILE, DATA_DIR }

const MIN_OPENCODE_VERSION = "1.4.0"
const DEFAULT_DATABASE_URL = "postgresql://fourth_spark:fourth_spark@localhost:5460/fourth_spark"

export const PID_FILE = join(DATA_DIR, "fourth-spark.pid")
export const LOG_FILE = process.env.FOURTH_SPARK_LOG_FILE ?? join(LOG_DIR, "server.log")

export const ACCOUNT_PID_FILE = join(DATA_DIR, "account.pid")
export const ACCOUNT_PORT_FILE = join(DATA_DIR, "account.port")

/** Single log file size cap in bytes (5 MB). */
export const MAX_LOG_BYTES = 5 * 1024 * 1024

export function ensureDataDir(): void {
  mkdirSync(LOG_DIR, { recursive: true })
}

export function isProcessRunning(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

export function findDockerCompose(): string | null {
  const binaryDir = dirname(resolve(process.execPath))
  const nearBinary = resolve(binaryDir, "docker-compose.yml")
  if (existsSync(nearBinary)) return nearBinary

  const inCwd = resolve("docker-compose.yml")
  if (existsSync(inCwd)) return inCwd

  return null
}

export function getDockerComposeCmd(): string[] | null {
  try {
    execSync("docker compose version", { stdio: "pipe" })
    return ["docker", "compose"]
  } catch {
    try {
      execSync("docker-compose version", { stdio: "pipe" })
      return ["docker-compose"]
    } catch {
      return null
    }
  }
}

// ---------------------------------------------------------------------------
// Pre-flight dependency check — call before starting the server.
// Exits with a clear error listing if any critical dependency is missing.
// ---------------------------------------------------------------------------

type DependencyCheckOptions = {
  checkRuntimes?: boolean
}

async function loadConfiguredRuntimes(): Promise<string[] | null> {
  let sql: ReturnType<typeof postgres> | undefined
  try {
    sql = postgres(process.env.DATABASE_URL ?? DEFAULT_DATABASE_URL, { max: 1, connect_timeout: 2 })
    const rows = await sql<{ runtime_type: string }[]>`select distinct runtime_type from repos`
    return rows.map((row) => row.runtime_type)
  } catch {
    return null
  } finally {
    if (sql) await sql.end({ timeout: 1 }).catch(() => {})
  }
}

function isVersionTooOld(raw: string, minimum: string): boolean {
  const parts = raw.split(".").map(Number)
  const min = minimum.split(".").map(Number)
  return (
    parts[0] < min[0] ||
    (parts[0] === min[0] && parts[1] < min[1]) ||
    (parts[0] === min[0] && parts[1] === min[1] && (parts[2] ?? 0) < (min[2] ?? 0))
  )
}

function checkOpenCode(errors: string[]): void {
  try {
    const raw = execSync("opencode --version", { stdio: "pipe" }).toString().trim()
    if (isVersionTooOld(raw, MIN_OPENCODE_VERSION)) {
      errors.push(
        `OpenCode CLI version ${raw} is too old (requires >= ${MIN_OPENCODE_VERSION})\n` +
          "  Upgrade: https://opencode.ai/docs",
      )
    }
  } catch {
    errors.push("OpenCode CLI is not installed (required for agent runtime)\n" + "  Install: https://opencode.ai/docs")
  }
}

function checkAntigravity(errors: string[]): void {
  try {
    execFileSync(process.env.FOURTH_SPARK_AGY_BIN ?? "agy", ["--version"], { stdio: "pipe" })
  } catch {
    errors.push(
      "Antigravity CLI (agy) is not installed (required by an Antigravity repo)\n" +
        "  Install: https://antigravity.google/docs/cli/",
    )
  }
}

function checkCodex(errors: string[]): void {
  try {
    execFileSync(process.env.FOURTH_SPARK_CODEX_BIN ?? "codex", ["--version"], { stdio: "pipe" })
  } catch {
    errors.push(
      "Codex CLI (codex) is not installed (required by a Codex repo)\n" + "  Install: https://github.com/openai/codex",
    )
  }
}

function checkClaudeCode(errors: string[]): void {
  try {
    execFileSync(process.env.FOURTH_SPARK_CLAUDE_BIN ?? "claude", ["--version"], { stdio: "pipe" })
  } catch {
    errors.push(
      "Claude Code CLI (claude) is not installed (required by a Claude Code repo)\n" +
        "  Install: https://docs.anthropic.com/en/docs/claude-code/overview",
    )
  }
}

export async function ensureDependencies(options: DependencyCheckOptions = {}): Promise<void> {
  const errors: string[] = []

  try {
    execSync("git --version", { stdio: "pipe" })
  } catch {
    errors.push("git is not installed\n" + "  Install: https://git-scm.com/downloads")
  }

  if (!process.env.DATABASE_URL) {
    let dockerOk = false
    try {
      execSync("docker --version", { stdio: "pipe" })
      dockerOk = true
    } catch {
      errors.push(
        "Docker is not installed (required for PostgreSQL)\n" +
          "  Install: https://docs.docker.com/get-docker/\n" +
          "  Or set DATABASE_URL to use an external PostgreSQL",
      )
    }

    if (dockerOk && !getDockerComposeCmd()) {
      errors.push(
        "Docker Compose is not available\n" +
          "  Usually included with Docker Desktop\n" +
          "  Or set DATABASE_URL to use an external PostgreSQL",
      )
    }
  }

  let configuredRuntimes: string[] | null = null
  if (options.checkRuntimes !== false) {
    configuredRuntimes = await loadConfiguredRuntimes()
  }
  const runtimes = configuredRuntimes ?? (options.checkRuntimes !== false ? ["opencode"] : [])

  if (runtimes.includes("opencode")) checkOpenCode(errors)
  if (runtimes.includes("antigravity")) checkAntigravity(errors)
  if (runtimes.includes("codex")) checkCodex(errors)
  if (runtimes.includes("claude-code")) checkClaudeCode(errors)

  if (errors.length > 0) {
    console.error("Cannot start: missing required dependencies\n")
    for (const msg of errors) {
      console.error(`  ✗ ${msg}`)
    }
    console.error()
    process.exit(1)
  }

  if (runtimes.includes("opencode")) {
    try {
      const configPath = join(homedir(), ".config", "opencode", "opencode.json")
      if (existsSync(configPath)) {
        const config = JSON.parse(readFileSync(configPath, "utf-8"))
        const plugins: string[] = Array.isArray(config.plugin) ? config.plugin : []
        const hasOmo = plugins.some((p) => p.startsWith("oh-my-openagent") || p.startsWith("oh-my-opencode"))
        if (!hasOmo) {
          console.info(
            "\n  💡 Recommended: install oh-my-openagent for enhanced Agent capabilities\n" +
              "     https://github.com/code-yeongyu/oh-my-openagent\n" +
              "     Install: bunx oh-my-openagent install\n",
          )
        }
      }
    } catch {}
  }
}
