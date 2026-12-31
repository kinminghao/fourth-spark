import { execFileSync, execSync } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, realpathSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { DATA_DIR, getDataDir, getLogDir, getLogFile, LOG_DIR } from "./log-path"

export { DATA_DIR, getDataDir, getLogDir, getLogFile, LOG_DIR }

const MIN_OPENCODE_VERSION = "1.4.0"

export function getPidFile(env: Record<string, string | undefined> = process.env): string {
  return join(getDataDir(env), "fourth-spark.pid")
}

export const PID_FILE = getPidFile()
export const LOG_FILE = getLogFile()

/** Single log file size cap in bytes (5 MB). */
export const MAX_LOG_BYTES = 5 * 1024 * 1024

export function ensureDataDir(env: Record<string, string | undefined> = process.env): void {
  mkdirSync(getLogDir(env), { recursive: true })
}

export function isProcessRunning(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === "EPERM") return true
    return false
  }
}

export function resolveBinaryDir(): string {
  try {
    return dirname(realpathSync(process.execPath))
  } catch {
    return dirname(resolve(process.execPath))
  }
}

/**
 * Resolve the directory holding runtime assets (`public/`, `drizzle/`, `docker-compose.yml`).
 * When launched via the npm wrapper (`fourth-spark` + platform optionalDependency binary),
 * `FOURTH_SPARK_ASSETS_DIR` points to the main `fourth-spark` package directory.
 * For standalone binaries (GitHub Release / local builds), falls back to the binary's directory.
 */
export function resolveAssetsDir(): string {
  const fromEnv = process.env.FOURTH_SPARK_ASSETS_DIR?.trim()
  if (fromEnv) return resolve(fromEnv)
  return resolveBinaryDir()
}

export function findDockerCompose(): string | null {
  const inAssets = resolve(resolveAssetsDir(), "docker-compose.yml")
  if (existsSync(inAssets)) return inAssets

  const nearBinary = resolve(resolveBinaryDir(), "docker-compose.yml")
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
// Only `git` is required by default; Docker is only checked when
// `requireDocker: true` (legacy FOURTH_SPARK_DB_MODE=docker).
// ---------------------------------------------------------------------------

export type DependencyCheckOptions = {
  checkRuntimes?: boolean
  requireDocker?: boolean
  throwOnError?: boolean
}

function isVersionTooOld(raw: string, minimum: string): boolean {
  const match = /(\d+)\.(\d+)(?:\.(\d+))?/.exec(raw)
  if (!match) return false
  const parts = [Number(match[1]), Number(match[2]), Number(match[3] ?? 0)]
  const min = minimum.split(".").map(Number)
  return (
    parts[0] < min[0] ||
    (parts[0] === min[0] && parts[1] < min[1]) ||
    (parts[0] === min[0] && parts[1] === min[1] && (parts[2] ?? 0) < (min[2] ?? 0))
  )
}

function detectInstalledRuntimes(): { installed: string[]; warnings: string[] } {
  const installed: string[] = []
  const warnings: string[] = []

  try {
    const raw = execFileSync(process.env.FOURTH_SPARK_OPENCODE_BIN ?? "opencode", ["--version"], {
      stdio: "pipe",
      timeout: 3_000,
    })
      .toString()
      .trim()
    if (isVersionTooOld(raw, MIN_OPENCODE_VERSION)) {
      warnings.push(`OpenCode CLI 版本过低（当前 ${raw}，需要 >= ${MIN_OPENCODE_VERSION}）：https://opencode.ai/docs`)
    } else {
      installed.push("opencode")
    }
  } catch {}

  const optionalChecks: Array<{ id: string; bin: string }> = [
    { id: "claude-code", bin: process.env.FOURTH_SPARK_CLAUDE_BIN ?? "claude" },
    { id: "antigravity", bin: process.env.FOURTH_SPARK_AGY_BIN ?? "agy" },
    { id: "codex", bin: process.env.FOURTH_SPARK_CODEX_BIN ?? "codex" },
  ]
  for (const check of optionalChecks) {
    try {
      execFileSync(check.bin, ["--version"], { stdio: "pipe", timeout: 3_000 })
      installed.push(check.id)
    } catch {}
  }

  return { installed, warnings }
}

export async function ensureDependencies(options: DependencyCheckOptions = {}): Promise<void> {
  const errors: string[] = []

  try {
    execSync("git --version", { stdio: "pipe" })
  } catch {
    errors.push("git is not installed\n" + "  Install: https://git-scm.com/downloads")
  }

  if (options.requireDocker && !process.env.DATABASE_URL) {
    let dockerOk = false
    try {
      execSync("docker --version", { stdio: "pipe" })
      dockerOk = true
    } catch {
      errors.push(
        "Docker is not installed (required when FOURTH_SPARK_DB_MODE=docker)\n" +
          "  Install: https://docs.docker.com/get-docker/\n" +
          "  Or unset FOURTH_SPARK_DB_MODE to use managed embedded PostgreSQL 16",
      )
    }

    if (dockerOk && !getDockerComposeCmd()) {
      errors.push(
        "Docker Compose is not available\n" +
          "  Usually included with Docker Desktop\n" +
          "  Or unset FOURTH_SPARK_DB_MODE to use managed embedded PostgreSQL 16",
      )
    }
  }

  if (errors.length > 0) {
    const summary = `Cannot start: missing required dependencies\n\n${errors.map((m) => `  ✗ ${m}`).join("\n")}`
    if (options.throwOnError) {
      const err = new Error(summary) as Error & { code: string }
      err.code = "MISSING_DEPENDENCY"
      throw err
    }
    console.error("Cannot start: missing required dependencies\n")
    for (const msg of errors) {
      console.error(`  ✗ ${msg}`)
    }
    console.error()
    process.exit(1)
  }

  if (options.checkRuntimes === false) return

  // Non-blocking runtime discovery: Fourth Spark starts cleanly regardless of which CLIs are installed.
  const { installed, warnings } = detectInstalledRuntimes()
  for (const warning of warnings) {
    console.warn(`  ⚠ ${warning}`)
  }
  if (installed.length === 0) {
    console.info(
      "\n  💡 未检测到已安装的执行引擎（OpenCode / Claude Code / Antigravity / Codex）。\n" +
        "     服务将继续启动，你可以在「系统设置 → 执行引擎」中查看各引擎的安装链接并重新检测。\n",
    )
  } else if (installed.includes("opencode")) {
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
