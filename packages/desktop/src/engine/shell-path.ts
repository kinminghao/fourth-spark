import { spawn } from "node:child_process"
import { homedir } from "node:os"
import { basename, delimiter, join, resolve } from "node:path"

export const SHELL_PATH_MARKER = "__FS_PATH__"
export const SHELL_ENV_MARKER = "__FS_ENV__"
export const DEFAULT_SHELL_PROBE_TIMEOUT_MS = 3_000

/**
 * Whitelisted non-secret network, TLS, locale, and CLI override environment
 * variables probed alongside `PATH` from the user's login shell on macOS/Linux.
 */
export const PROBED_SHELL_ENV_KEYS = [
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
  "no_proxy",
  "SSL_CERT_FILE",
  "NODE_EXTRA_CA_CERTS",
  "REQUESTS_CA_BUNDLE",
  "LANG",
  "LC_ALL",
  "FOURTH_SPARK_AGY_BIN",
] as const

const PROBED_SHELL_ENV_KEY_SET = new Set<string>(PROBED_SHELL_ENV_KEYS)

export interface ResolvedShellEnv {
  path: string
  env: Record<string, string>
}

const POSIX_COMPATIBLE_SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "mksh", "ash"])

/**
 * Select a POSIX-compatible shell for probing login PATH.
 * Non-POSIX user shells (`fish`, `csh`, `tcsh`, `nu`, `nushell`, `elvish`, etc.)
 * do not support POSIX `printf ... "$PATH"` syntax or `-ilc` reliably, so we
 * fall back to `/bin/zsh` on macOS or `/bin/sh` on Linux.
 */
export function resolveProbeShell(shellEnv: string | undefined, platform: NodeJS.Platform = process.platform): string {
  const fallback = platform === "darwin" ? "/bin/zsh" : "/bin/sh"
  const candidate = shellEnv?.trim()
  if (!candidate) return fallback
  const name = basename(candidate).toLowerCase()
  return POSIX_COMPATIBLE_SHELLS.has(name) ? candidate : fallback
}

export interface ShellProbeResult {
  stdout: string
  timedOut: boolean
  exitCode: number | null
}

export type ShellPathExecutor = (shell: string, args: string[], timeoutMs: number) => Promise<ShellProbeResult>

export interface ResolveShellPathOptions {
  env?: Record<string, string | undefined>
  platform?: NodeJS.Platform
  homeDir?: string
  timeoutMs?: number
  execShell?: ShellPathExecutor
}

export function getDefaultFallbackPathEntries(homeDir: string, platform: NodeJS.Platform = process.platform): string[] {
  const userEntries = [
    join(homeDir, ".fourth-spark", "bin"),
    join(homeDir, ".local", "bin"),
    join(homeDir, ".bun", "bin"),
    join(homeDir, ".cargo", "bin"),
    join(homeDir, ".opencode", "bin"),
  ]

  if (platform === "darwin") {
    return [
      ...userEntries,
      "/opt/homebrew/bin",
      "/opt/homebrew/sbin",
      "/usr/local/bin",
      "/usr/local/sbin",
      "/usr/bin",
      "/bin",
      "/usr/sbin",
      "/sbin",
    ]
  }

  return [...userEntries, "/usr/local/bin", "/usr/local/sbin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"]
}

export function getDockerPathEntries(homeDir: string, platform: NodeJS.Platform = process.platform): string[] {
  if (platform === "darwin") {
    return [
      "/Applications/Docker.app/Contents/Resources/bin",
      "/opt/homebrew/bin",
      "/usr/local/bin",
      join(homeDir, ".docker", "bin"),
    ]
  }
  if (platform === "linux") {
    return ["/usr/local/bin", "/usr/bin"]
  }
  return []
}

export function appendDockerBinaryPaths(
  basePath: string | undefined,
  options?: { homeDir?: string; platform?: NodeJS.Platform; sep?: ":" | ";" },
): string {
  const platform = options?.platform ?? process.platform
  const homeDir = options?.homeDir ?? homedir()
  const sep = options?.sep ?? delimiter
  const dockerEntries = getDockerPathEntries(homeDir, platform)
  return mergePathLists([basePath, dockerEntries.join(sep)], sep)
}

export function extractMarkedShellPath(output: string): string | null {
  const firstIdx = output.indexOf(SHELL_PATH_MARKER)
  if (firstIdx === -1) return null
  const start = firstIdx + SHELL_PATH_MARKER.length
  const secondIdx = output.indexOf(SHELL_PATH_MARKER, start)
  if (secondIdx === -1) return null
  const extracted = output.slice(start, secondIdx).trim()
  return extracted.length > 0 ? extracted : null
}

export function buildShellEnvProbeCommand(keys: readonly string[] = PROBED_SHELL_ENV_KEYS): string {
  const envFormat = keys.map((key) => `${key}=%s\\n`).join("")
  const envArgs = keys.map((key) => `"\${${key}:-}"`).join(" ")
  return `printf "${SHELL_PATH_MARKER}%s${SHELL_PATH_MARKER}" "\${PATH:-}"; printf "${SHELL_ENV_MARKER}${envFormat}${SHELL_ENV_MARKER}" ${envArgs}`
}

export function extractMarkedShellEnv(output: string): Record<string, string> {
  const firstIdx = output.indexOf(SHELL_ENV_MARKER)
  if (firstIdx === -1) return {}
  const start = firstIdx + SHELL_ENV_MARKER.length
  const secondIdx = output.indexOf(SHELL_ENV_MARKER, start)
  if (secondIdx === -1) return {}

  const payload = output.slice(start, secondIdx)
  const entries = payload.includes("\0") ? payload.split("\0") : payload.split(/\r?\n/)
  const extracted: Record<string, string> = {}

  for (const entry of entries) {
    const eqIdx = entry.indexOf("=")
    if (eqIdx <= 0) continue
    const key = entry.slice(0, eqIdx).trim()
    if (!PROBED_SHELL_ENV_KEY_SET.has(key)) continue
    const value = entry.slice(eqIdx + 1).trim()
    if (!value) continue
    extracted[key] = value
  }
  return extracted
}

function mergeWhitelistedEnv(
  baseEnv: Record<string, string | undefined>,
  probedEnv: Record<string, string>,
): Record<string, string> {
  const merged: Record<string, string> = {}
  for (const key of PROBED_SHELL_ENV_KEYS) {
    const explicit = baseEnv[key]?.trim()
    if (explicit) {
      merged[key] = explicit
    } else if (probedEnv[key]) {
      merged[key] = probedEnv[key]
    }
  }
  return merged
}

export function mergePathLists(pathStrings: Array<string | undefined | null>, sep = delimiter): string {
  const seen = new Set<string>()
  const merged: string[] = []
  for (const raw of pathStrings) {
    if (!raw) continue
    for (const part of raw.split(sep)) {
      const trimmed = part.trim()
      if (!trimmed) continue
      const normalized = trimmed.length > 1 ? trimmed.replace(/\/+$/, "") : trimmed
      if (!seen.has(normalized)) {
        seen.add(normalized)
        merged.push(normalized)
      }
    }
  }
  return merged.join(sep)
}

export function isDirInPath(targetDir: string, pathValue: string | undefined, sep = delimiter): boolean {
  if (!pathValue) return false
  const resolvedTarget = resolve(targetDir)
  for (const part of pathValue.split(sep)) {
    const trimmed = part.trim()
    if (!trimmed) continue
    if (resolve(trimmed) === resolvedTarget) {
      return true
    }
  }
  return false
}

export function defaultShellPathExecutor(shell: string, args: string[], timeoutMs: number): Promise<ShellProbeResult> {
  return new Promise((resolvePromise) => {
    let stdout = ""
    let settled = false
    let timedOut = false

    let child: ReturnType<typeof spawn>
    try {
      child = spawn(shell, args, {
        stdio: ["ignore", "pipe", "ignore"],
        env: {
          ...process.env,
          // Prevent interactive hooks from trying to read TTY or run heavy prompts
          TERM: "dumb",
          DISABLE_AUTO_UPDATE: "true",
        },
      })
    } catch {
      resolvePromise({ stdout: "", timedOut: false, exitCode: null })
      return
    }

    const finish = (exitCode: number | null) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolvePromise({ stdout, timedOut, exitCode })
    }

    const timer = setTimeout(() => {
      timedOut = true
      try {
        child.kill("SIGKILL")
      } catch {
        // ignore kill error
      }
      finish(null)
    }, timeoutMs)

    child.stdout?.on("data", (chunk: Buffer | string) => {
      stdout += typeof chunk === "string" ? chunk : chunk.toString("utf-8")
      // Guard against runaway shell startup scripts flooding stdout
      if (stdout.length > 64 * 1024) {
        try {
          child.kill("SIGKILL")
        } catch {
          // ignore
        }
        finish(null)
      }
    })

    child.on("error", () => finish(null))
    child.on("close", (code) => finish(code))
  })
}

/**
 * Resolve the user's full login-shell `PATH` and whitelisted proxy/TLS/locale
 * environment variables in a single login-shell probe so GUI-launched Electron
 * apps on macOS (Finder/Spotlight) and Linux desktops inherit both CLI paths
 * and shell-configured network settings.
 *
 * Explicit non-empty values in `options.env` always take precedence over values
 * probed from the login shell.
 */
export async function resolveShellEnv(options: ResolveShellPathOptions = {}): Promise<ResolvedShellEnv> {
  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform
  const homeDir = options.homeDir ?? env.HOME ?? homedir()
  const timeoutMs = options.timeoutMs ?? DEFAULT_SHELL_PROBE_TIMEOUT_MS
  const execShell = options.execShell ?? defaultShellPathExecutor

  const fallbackPath = getDefaultFallbackPathEntries(homeDir, platform).join(delimiter)

  if (platform === "win32") {
    return {
      path: mergePathLists([env.PATH, fallbackPath]),
      env: mergeWhitelistedEnv(env, {}),
    }
  }

  const shell = resolveProbeShell(env.SHELL, platform)
  const probeCommand = buildShellEnvProbeCommand()

  let probedPath: string | null = null
  let probedEnv: Record<string, string> = {}
  try {
    const result = await execShell(shell, ["-ilc", probeCommand], timeoutMs)
    if (!result.timedOut) {
      probedPath = extractMarkedShellPath(result.stdout)
      probedEnv = extractMarkedShellEnv(result.stdout)
    }
  } catch {
    probedPath = null
    probedEnv = {}
  }

  return {
    path: mergePathLists([probedPath, env.PATH, fallbackPath]),
    env: mergeWhitelistedEnv(env, probedEnv),
  }
}

/**
 * Resolve the user's full login-shell `PATH` so GUI-launched Electron apps on
 * macOS (Finder/Spotlight) and Linux desktops can discover Homebrew, nvm,
 * bun, git, and installed Agent CLIs (`opencode`, `claude`, `agy`, `codex`).
 */
export async function resolveShellPath(options: ResolveShellPathOptions = {}): Promise<string> {
  const resolved = await resolveShellEnv(options)
  return resolved.path
}
