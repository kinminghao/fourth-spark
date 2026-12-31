import { type ChildProcess, spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { createReadStream, existsSync, statSync } from "node:fs"
import { join, resolve } from "node:path"
import type { Readable } from "node:stream"
import {
  type DesktopDbMode,
  type DesktopEventEnvelope,
  DesktopProtocolLineParser,
  formatDesktopShutdownCommand,
  MigrateProtocolLineParser,
} from "../shared/desktop-protocol"
import type {
  CliInstallResult,
  DockerMigrationProgress,
  DockerMigrationResult,
  EngineAdapter,
  EngineAdapterEvent,
  EngineCapabilities,
  EngineErrorInfo,
  EngineLogLocation,
  EngineReadyInfo,
  EngineStartOptions,
  EngineStatusSnapshot,
  WslPreflightResult,
} from "../shared/engine-types"
import { DEFAULT_PREFERRED_PORT } from "./desktop-config"
import { pickLocalPort } from "./port-picker"
import {
  assertValidWslDistroName,
  createDefaultExecWslFn,
  decodeWslOutput,
  detectWslEnvironment,
  type ExecWslFn,
  resolveWslExecutablePath,
} from "./wsl-detector"

export const MAX_WSL_STDERR_TAIL_LINES = 80
export const DEFAULT_WSL_SYNC_TIMEOUT_MS = 60_000
export const DEFAULT_WSL_HEALTH_PROBE_TIMEOUT_MS = 3_000
export const DEFAULT_WSL_SHUTDOWN_TIMEOUT_MS = 12_000
export const DEFAULT_WSL_MIGRATION_SHUTDOWN_TIMEOUT_MS = 10_000
export const DEFAULT_WSL_EOF_TIMEOUT_MS = 5_000
export const DEFAULT_WSL_KILL_TIMEOUT_MS = 2_000

const SHA256_HEX_RE = /^[0-9a-f]{64}$/
const VALID_DB_MODES = new Set<DesktopDbMode>(["embedded", "external", "docker"])

// Compile-time static POSIX shell scripts executed inside WSL (zero parameter interpolation)
export const STATIC_WSL_PROBE_SCRIPT = [
  'arch="$(uname -m 2>/dev/null || echo unknown)"',
  'uid="$(id -u 2>/dev/null || echo unknown)"',
  'bin="$HOME/.fourth-spark/bin/fourth-spark"',
  'sha_file="$HOME/.fourth-spark/bin/.bundled-sha256"',
  'cur_sha=""',
  'if [ -x "$bin" ] && [ -f "$sha_file" ]; then cur_sha="$(tr -d \'\\r\\n \' < "$sha_file" 2>/dev/null || true)"; fi',
  'printf \'__FS_WSL_PROBE__\\t%s\\t%s\\t%s\\n\' "$arch" "$uid" "$cur_sha"',
].join("; ")

export const STATIC_WSL_SYNC_SCRIPT = [
  "set -eu",
  'expected="$1"',
  'dir="$HOME/.fourth-spark/bin"',
  'mkdir -p "$dir"',
  'tmp="$dir/fourth-spark.tmp.$$"',
  'sha_tmp="$dir/.bundled-sha256.tmp.$$"',
  'trap \'rm -f "$tmp" "$sha_tmp"\' EXIT',
  'cat > "$tmp"',
  'if command -v sha256sum >/dev/null 2>&1; then actual="$(sha256sum "$tmp" | awk \'{print $1}\')"; ' +
    'elif command -v shasum >/dev/null 2>&1; then actual="$(shasum -a 256 "$tmp" | awk \'{print $1}\')"; ' +
    'elif command -v openssl >/dev/null 2>&1; then actual="$(openssl dgst -sha256 "$tmp" | awk \'{print $NF}\')"; ' +
    'else echo "NO_SHA256_TOOL" >&2; exit 22; fi',
  'if [ "$actual" != "$expected" ]; then echo "SHA256_MISMATCH expected=$expected actual=$actual" >&2; exit 23; fi',
  'chmod 0755 "$tmp"',
  'mv -f "$tmp" "$dir/fourth-spark"',
  'printf \'%s\\n\' "$actual" > "$sha_tmp"',
  'mv -f "$sha_tmp" "$dir/.bundled-sha256"',
  "trap - EXIT",
].join("\n")

export const STATIC_WSL_SERVE_SCRIPT = [
  'PATH="$HOME/.fourth-spark/bin:$HOME/.local/bin:$HOME/.bun/bin:$HOME/.opencode/bin:$HOME/.cargo/bin:/usr/local/bin:$PATH"',
  "export PATH",
  'exec "$HOME/.fourth-spark/bin/fourth-spark" "$@"',
].join("; ")

export const STATIC_WSL_MIGRATE_SCRIPT = [
  'PATH="$HOME/.fourth-spark/bin:$HOME/.local/bin:$HOME/.bun/bin:$HOME/.opencode/bin:$HOME/.cargo/bin:/usr/local/bin:/usr/bin:$PATH"',
  "export PATH",
  "export FOURTH_SPARK_MANAGED_BY_DESKTOP=1",
  "export FOURTH_SPARK_NO_UPDATE_CHECK=1",
  'exec "$HOME/.fourth-spark/bin/fourth-spark" "$@"',
].join("; ")

export const STATIC_WSL_IP_SCRIPT = [
  "ip_addr=\"$(ip -4 -o addr show dev eth0 scope global 2>/dev/null | awk '{print $4}' | cut -d/ -f1 | head -n1)\"",
  'if [ -z "$ip_addr" ]; then ip_addr="$(ip -4 -o addr show scope global 2>/dev/null | awk \'$2 !~ /^(lo|docker|br-|veth)/ {print $4}\' | cut -d/ -f1 | head -n1)"; fi',
  "printf '__FS_WSL_IP__\\t%s\\n' \"$ip_addr\"",
].join("; ")

export const STATIC_WSL_RUNTIME_READ_SCRIPT = [
  'f="$HOME/.fourth-spark/runtime.json"',
  'if [ ! -f "$f" ]; then exit 0; fi',
  'cat "$f"',
].join("; ")

export const STATIC_WSL_PID_CHECK_SCRIPT =
  'kill -0 "$1" 2>/dev/null && printf "__FS_PID_ALIVE__\\t1\\n" || printf "__FS_PID_ALIVE__\\t0\\n"'

export const STATIC_WSL_LOG_PATH_SCRIPT = 'mkdir -p "$HOME/.fourth-spark/logs" && wslpath -w "$HOME/.fourth-spark/logs"'

export const STATIC_WSL_CLI_INSTALL_SCRIPT = [
  "set -eu",
  'bin="$HOME/.fourth-spark/bin/fourth-spark"',
  'link_dir="$HOME/.local/bin"',
  'link="$link_dir/fourth-spark"',
  'mkdir -p "$link_dir"',
  'if [ -e "$link" ] && [ ! -L "$link" ]; then printf \'__FS_WSL_CLI__\\tSKIPPED\\t%s\\t%s\\n\' "$bin" "$link"; exit 0; fi',
  'ln -sfn "$bin" "$link"',
  "in_path=0",
  'if sh -lc \'case ":$PATH:" in *":$HOME/.local/bin:"*|*":$HOME/.fourth-spark/bin:"*) exit 0 ;; *) exit 1 ;; esac\' 2>/dev/null; then in_path=1; fi',
  'printf \'__FS_WSL_CLI__\\tOK\\t%s\\t%s\\t%s\\n\' "$bin" "$link" "$in_path"',
].join("\n")

export interface ProbedWslInstance {
  url: string
  host: string
  port: number
  pid: number
  version: string
  dbMode: DesktopDbMode
  pgPort: number | null
  networkMode: "localhost" | "wsl-eth0-fallback"
}

export interface WslProbeInfo {
  arch: string
  uid: string
  currentSha: string
}

export interface WslBridgeAdapterOptions {
  /** Override path to the bundled Linux `fourth-spark` binary. */
  binaryPath?: string
  /** Electron `process.resourcesPath` when packaged. */
  resourcesPath?: string
  /** Monorepo root directory for dev fallback. */
  devRepoRoot?: string
  env?: Record<string, string | undefined>
  platform?: NodeJS.Platform
  syncTimeoutMs?: number
  healthProbeTimeoutMs?: number
  shutdownTimeoutMs?: number
  migrationShutdownTimeoutMs?: number
  eofTimeoutMs?: number
  killTimeoutMs?: number
  /** Dependency injection hooks for headless cross-platform unit tests. */
  detectWslFn?: (configuredDistro?: string | null) => Promise<WslPreflightResult>
  execWslFn?: ExecWslFn
  spawnFn?: typeof spawn
  fetchFn?: typeof fetch
  pickPortFn?: (preferredPort: number) => Promise<number>
  probeExistingFn?: (distro: string) => Promise<ProbedWslInstance | null>
  computeSha256Fn?: (filePath: string) => Promise<{ sha256: string; size: number }>
  createReadStreamFn?: (filePath: string) => Readable
}

interface ShaCacheEntry {
  filePath: string
  size: number
  mtimeMs: number
  sha256: string
}

export function normalizeWslArch(rawArch: string): "x64" | "arm64" | null {
  const lower = rawArch.trim().toLowerCase()
  if (lower === "x86_64" || lower === "amd64") return "x64"
  if (lower === "aarch64" || lower === "arm64") return "arm64"
  return null
}

export function isValidWslFallbackIpv4(ip: string): boolean {
  const trimmed = ip.trim()
  const parts = trimmed.split(".")
  if (parts.length !== 4) return false
  const nums: number[] = []
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return false
    if (part.length > 1 && part.startsWith("0")) return false
    const value = Number(part)
    if (!Number.isInteger(value) || value < 0 || value > 255) return false
    nums.push(value)
  }
  if (nums[0] === 0 || nums[0] === 127) return false
  if (trimmed === "0.0.0.0") return false
  return true
}

export function resolveWslLinuxBinaryPath(options: {
  binaryPath?: string
  resourcesPath?: string
  devRepoRoot?: string
  env?: Record<string, string | undefined>
  wslArch: "x64" | "arm64"
}): string | null {
  const env = options.env ?? process.env
  const fileName = `fourth-spark-linux-${options.wslArch}`

  // 1. Explicit option or FOURTH_SPARK_SIDECAR_BIN env override
  const envBin = options.binaryPath?.trim() || env.FOURTH_SPARK_SIDECAR_BIN?.trim()
  if (envBin) {
    const resolved = resolve(envBin)
    if (existsSync(resolved)) {
      return resolved
    }
  }

  // 2. Packaged Windows app resource: <resourcesPath>/bin/fourth-spark-linux-<arch>
  if (options.resourcesPath) {
    const packagedBin = join(options.resourcesPath, "bin", fileName)
    if (existsSync(packagedBin)) {
      return packagedBin
    }
  }

  // 3. Development staged or compiled Linux binary
  if (options.devRepoRoot) {
    const stagedBin = join(
      options.devRepoRoot,
      "packages",
      "desktop",
      "build",
      "staged-bin",
      `win-${options.wslArch}`,
      fileName,
    )
    if (existsSync(stagedBin)) {
      return stagedBin
    }
    const compiledBin = join(options.devRepoRoot, "dist", `bun-linux-${options.wslArch}`, "fourth-spark")
    if (existsSync(compiledBin)) {
      return compiledBin
    }
  }

  return null
}

export function parseWslProbeOutput(text: string): WslProbeInfo | null {
  const lines = text.replace(/\r\n?/g, "\n").split("\n")
  for (const line of lines) {
    if (!line.startsWith("__FS_WSL_PROBE__\t")) continue
    const parts = line.split("\t")
    if (parts.length < 4) continue
    return {
      arch: parts[1].trim(),
      uid: parts[2].trim(),
      currentSha: parts[3].trim().toLowerCase(),
    }
  }
  return null
}

export function parseWslIpOutput(text: string): string | null {
  const lines = text.replace(/\r\n?/g, "\n").split("\n")
  for (const line of lines) {
    if (!line.startsWith("__FS_WSL_IP__\t")) continue
    const candidate = line.slice("__FS_WSL_IP__\t".length).trim()
    if (isValidWslFallbackIpv4(candidate)) {
      return candidate
    }
  }
  return null
}

function buildWslChildEnv(baseEnv: Record<string, string | undefined>, extraOrigin?: string): NodeJS.ProcessEnv {
  const nextEnv: NodeJS.ProcessEnv = { ...baseEnv, WSL_UTF8: "1" }
  // Never leak Windows host data-dir path into WSL Linux ext4 storage
  delete nextEnv.FOURTH_SPARK_DATA_DIR
  if (extraOrigin) {
    const existingExtra = baseEnv.EXTRA_ORIGINS?.trim()
    nextEnv.EXTRA_ORIGINS = existingExtra ? `${existingExtra},${extraOrigin}` : extraOrigin
    const existingWslEnv = baseEnv.WSLENV?.trim()
    const wslEnvTokens = existingWslEnv ? existingWslEnv.split(":").filter(Boolean) : []
    if (!wslEnvTokens.some((tok) => tok === "EXTRA_ORIGINS" || tok.startsWith("EXTRA_ORIGINS/"))) {
      wslEnvTokens.push("EXTRA_ORIGINS")
    }
    nextEnv.WSLENV = wslEnvTokens.join(":")
  }
  return nextEnv
}

export class WslBridgeAdapter implements EngineAdapter {
  readonly mode = "wsl" as const
  readonly capabilities: EngineCapabilities = {
    canRestart: true,
    canOpenLocalLogs: true,
    canInstallCli: true,
    canMigrateFromDocker: true,
    supportsPgProgress: true,
  }

  private readonly options: WslBridgeAdapterOptions
  private readonly listeners = new Set<(event: EngineAdapterEvent) => void>()
  private status: EngineStatusSnapshot

  private child: ChildProcess | null = null
  private childExitPromise: Promise<void> | null = null
  private readonly childStopPromises = new WeakMap<ChildProcess, Promise<void>>()
  private stopInFlight: Promise<void> | null = null
  private migrationChild: ChildProcess | null = null
  private migrationExitPromise: Promise<void> | null = null
  private migrationStopInFlight: Promise<void> | null = null
  private migrationAborted = false
  private stoppingIntentionally = false
  private attachedExisting = false
  private startSeq = 0
  private activeAbort: (() => void) | null = null
  private activeDistro: string | null = null
  private activeNetworkMode: "localhost" | "wsl-eth0-fallback" | null = null
  private lastPreflight: WslPreflightResult | null = null
  private shaCache: ShaCacheEntry | null = null
  private stderrTail: string[] = []
  private stderrBuffer = ""
  private lastProtocolError: EngineErrorInfo | null = null

  constructor(options: WslBridgeAdapterOptions = {}) {
    this.options = options
    this.status = {
      mode: "wsl",
      state: "idle",
      capabilities: { ...this.capabilities },
      updatedAt: Date.now(),
    }
  }

  getStatus(): EngineStatusSnapshot {
    return {
      ...this.status,
      capabilities: { ...this.capabilities },
      ...(this.status.ready ? { ready: { ...this.status.ready } } : {}),
      ...(this.status.error
        ? {
            error: {
              ...this.status.error,
              ...(this.status.error.stderrTail ? { stderrTail: [...this.status.error.stderrTail] } : {}),
              ...(this.status.error.wslPreflight ? { wslPreflight: { ...this.status.error.wslPreflight } } : {}),
            },
          }
        : {}),
    }
  }

  getActiveDistro(): string | null {
    return this.activeDistro
  }

  getNetworkMode(): "localhost" | "wsl-eth0-fallback" | null {
    return this.activeNetworkMode
  }

  getLastPreflight(): WslPreflightResult | null {
    return this.lastPreflight
  }

  onEvent(listener: (event: EngineAdapterEvent) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  async detectEnvironment(configuredDistro?: string | null): Promise<WslPreflightResult> {
    const result = this.options.detectWslFn
      ? await this.options.detectWslFn(configuredDistro)
      : await detectWslEnvironment({
          configuredDistro,
          env: this.options.env,
          platform: this.options.platform,
          execWslFn: this.options.execWslFn,
        })
    this.lastPreflight = result
    return result
  }

  async getLogLocation(): Promise<EngineLogLocation | null> {
    let distro = this.activeDistro
    if (!distro) {
      const preflight = await this.detectEnvironment()
      distro = preflight.selectedDistro
    }
    if (!distro) return null
    assertValidWslDistroName(distro)

    const execWsl = this.getExecWsl()
    const res = await execWsl(["-d", distro, "--", "sh", "-c", STATIC_WSL_LOG_PATH_SCRIPT], 5_000)
    if (res.exitCode !== 0) return null

    const out = Buffer.isBuffer(res.stdout) ? decodeWslOutput(res.stdout) : res.stdout
    const lines = out
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean)
    const dir = lines.find((l) => l.startsWith("\\\\")) ?? lines.at(-1)
    if (!dir) return null

    const sep = dir.includes("\\") ? "\\" : "/"
    return {
      dir,
      file: `${dir.replace(/[\\/]+$/, "")}${sep}server.log`,
    }
  }

  async installCliToWslPath(distroOverride?: string | null): Promise<CliInstallResult> {
    try {
      let requestedDistro: string | null = null
      if (distroOverride !== undefined && distroOverride !== null) {
        // Validate raw input before trimming so control chars (e.g. "\n") or leading "-" are rejected
        requestedDistro = assertValidWslDistroName(distroOverride)
      }

      const preflight = await this.detectEnvironment(requestedDistro ?? this.activeDistro ?? null)
      const targetDistro = requestedDistro
        ? (preflight.wsl2Distros.find((d) => d.name === requestedDistro)?.name ?? null)
        : preflight.selectedDistro

      if (!targetDistro) {
        return {
          ok: false,
          binaryPath: "",
          symlinks: [],
          inPath: false,
          error: requestedDistro
            ? `指定的 WSL2 发行版 (${requestedDistro}) 不存在或不是运行在 WSL 2 的用户发行版。`
            : "未检测到可用的 WSL2 发行版，请先完成 WSL2 环境配置。",
        }
      }

      const distro = assertValidWslDistroName(targetDistro)
      const probe = await this.probeWslRuntime(distro)
      const normalizedArch = normalizeWslArch(probe.arch)
      if (!normalizedArch) {
        return {
          ok: false,
          binaryPath: "",
          symlinks: [],
          inPath: false,
          error: `当前 WSL 发行版架构 (${probe.arch}) 暂不支持安装内置 CLI。`,
        }
      }

      const sourceBin = resolveWslLinuxBinaryPath({
        binaryPath: this.options.binaryPath,
        resourcesPath: this.options.resourcesPath,
        devRepoRoot: this.options.devRepoRoot,
        env: this.options.env,
        wslArch: normalizedArch,
      })
      if (!sourceBin) {
        return {
          ok: false,
          binaryPath: "",
          symlinks: [],
          inPath: false,
          error: `未找到内置 Linux (${normalizedArch}) 引擎二进制文件。`,
        }
      }

      const { sha256, size } = await this.computeLocalSha256(sourceBin)
      if (probe.currentSha !== sha256) {
        await this.syncBinaryToWsl(distro, sourceBin, sha256, size, this.startSeq, {
          emitStatusProgress: false,
          bindActiveAbort: false,
        })
      }

      const execWsl = this.getExecWsl()
      const res = await execWsl(["-d", distro, "--", "sh", "-c", STATIC_WSL_CLI_INSTALL_SCRIPT], 10_000)
      const stdoutText = Buffer.isBuffer(res.stdout) ? decodeWslOutput(res.stdout) : res.stdout
      const stderrText = Buffer.isBuffer(res.stderr) ? decodeWslOutput(res.stderr) : res.stderr

      if (res.exitCode !== 0) {
        return {
          ok: false,
          binaryPath: "~/.fourth-spark/bin/fourth-spark",
          symlinks: [],
          inPath: false,
          error: stderrText.trim() || `WSL CLI 安装失败 (exit=${res.exitCode ?? "unknown"})`,
        }
      }

      const cliLine = stdoutText
        .split("\n")
        .map((l) => l.trim())
        .find((l) => l.startsWith("__FS_WSL_CLI__\t"))

      if (!cliLine) {
        return {
          ok: false,
          binaryPath: "~/.fourth-spark/bin/fourth-spark",
          symlinks: [],
          inPath: false,
          error: "WSL CLI 安装脚本未返回有效状态",
        }
      }

      const parts = cliLine.split("\t")
      const statusToken = parts[1]
      const binPath = parts[2] || "~/.fourth-spark/bin/fourth-spark"
      const linkPath = parts[3] || "~/.local/bin/fourth-spark"

      if (statusToken === "SKIPPED") {
        return {
          ok: true,
          binaryPath: binPath,
          symlinks: [],
          inPath: false,
          skippedTargets: [
            {
              path: linkPath,
              reason: "目标已存在非软链文件，为避免误覆盖已跳过",
            },
          ],
          pathExportHint: 'export PATH="$HOME/.fourth-spark/bin:$PATH"',
        }
      }

      const inPath = parts[4] === "1"
      return {
        ok: true,
        binaryPath: binPath,
        symlinks: [linkPath],
        inPath,
        ...(!inPath ? { pathExportHint: 'export PATH="$HOME/.local/bin:$PATH"' } : {}),
      }
    } catch (err) {
      return {
        ok: false,
        binaryPath: "",
        symlinks: [],
        inPath: false,
        error: err instanceof Error ? err.message : String(err),
      }
    }
  }

  async start(startOptions: EngineStartOptions = {}): Promise<EngineReadyInfo> {
    if (this.status.state === "ready" && this.status.ready) {
      return { ...this.status.ready }
    }
    if (this.child || this.stopInFlight) {
      await this.stop("RESTART")
    }

    const seq = ++this.startSeq
    const assertNotAborted = () => {
      if (seq !== this.startSeq) {
        throw createCodeError("START_ABORTED", "WSL2 引擎启动已取消")
      }
    }

    this.stderrTail = []
    this.stderrBuffer = ""
    this.lastProtocolError = null
    this.stoppingIntentionally = false
    this.attachedExisting = false
    this.activeNetworkMode = null

    // Stage 1: WSL2 preflight detection
    this.updateStatus({
      mode: "wsl",
      state: "starting",
      phase: "wsl_check",
      message: "正在检测 Windows WSL2 环境与发行版...",
    })

    const preflight = await this.detectEnvironment(startOptions.wslDistro ?? null)
    assertNotAborted()

    if (preflight.code !== "WSL_READY" || !preflight.selectedDistro) {
      const error = buildPreflightErrorInfo(preflight)
      this.updateStatus({ mode: "wsl", state: "error", phase: "wsl_check", error })
      throw createEngineError(error)
    }

    const distro = assertValidWslDistroName(preflight.selectedDistro)
    this.activeDistro = distro

    if (preflight.fallbackFromMissingDistro) {
      this.updateStatus({
        mode: "wsl",
        state: "starting",
        phase: "wsl_check",
        message: `原配置发行版 ${preflight.fallbackFromMissingDistro} 不可用，已自动回退到 ${distro}`,
      })
    }

    // Optional attach-if-running mode: connect directly to a healthy external WSL CLI instance
    if (startOptions.attachIfRunning) {
      const existing = await this.probeExistingWslInstance(distro)
      assertNotAborted()
      if (existing) {
        this.attachedExisting = true
        this.activeNetworkMode = existing.networkMode
        const ready: EngineReadyInfo = {
          mode: "wsl",
          url: existing.url,
          version: existing.version,
          host: existing.host,
          port: existing.port,
          pid: existing.pid,
          attachedExisting: true,
          wslDistro: distro,
          networkMode: existing.networkMode,
          db: {
            mode: existing.dbMode,
            host: existing.pgPort ? "127.0.0.1" : null,
            port: existing.pgPort,
            version: null,
          },
        }
        this.updateStatus({
          mode: "wsl",
          state: "ready",
          message: `已连接到 WSL (${distro}) 中运行中的实例 (${existing.url})`,
          ready,
        })
        return ready
      }
    }

    // Stage 2: Merged WSL probe (arch + uid + bundled sha256)
    this.updateStatus({
      mode: "wsl",
      state: "starting",
      phase: "wsl_sync",
      message: `正在检查 WSL (${distro}) 架构与引擎版本...`,
    })

    const probe = await this.probeWslRuntime(distro)
    assertNotAborted()

    const normalizedArch = normalizeWslArch(probe.arch)
    if (!normalizedArch) {
      const error: EngineErrorInfo = {
        code: "WSL_ARCH_UNSUPPORTED",
        message: `当前 WSL 发行版 (${distro}) 架构为 ${probe.arch}，暂不受内置 Linux 引擎支持。请切换到 x64 WSL2 发行版或使用远程服务器模式。`,
        fatal: true,
      }
      this.updateStatus({ mode: "wsl", state: "error", phase: "wsl_sync", error })
      throw createEngineError(error)
    }

    const sourceBinary = resolveWslLinuxBinaryPath({
      binaryPath: this.options.binaryPath,
      resourcesPath: this.options.resourcesPath,
      devRepoRoot: this.options.devRepoRoot,
      env: this.options.env,
      wslArch: normalizedArch,
    })

    if (!sourceBinary) {
      const error: EngineErrorInfo =
        normalizedArch !== "x64"
          ? {
              code: "WSL_ARCH_UNSUPPORTED",
              message: `当前 WSL 发行版 (${distro}) 为 ${probe.arch} 架构，当前安装包仅内置 x64 Linux 引擎。请切换到 x64 发行版或远程服务器模式。`,
              fatal: true,
            }
          : {
              code: "SIDECAR_NOT_FOUND",
              message: "未找到内置 Linux (x64) fourth-spark 引擎二进制文件，请重新安装 Fourth Spark 桌面版。",
              fatal: true,
            }
      this.updateStatus({ mode: "wsl", state: "error", phase: "wsl_sync", error })
      throw createEngineError(error)
    }

    if (probe.uid === "0") {
      const error: EngineErrorInfo = {
        code: "ROOT_NOT_ALLOWED",
        message:
          `WSL 发行版 (${distro}) 当前默认用户为 root (uid=0)，PostgreSQL 禁止以 root 运行。` +
          `请在 WSL 的 /etc/wsl.conf 中配置 [user] default=<你的普通用户名>，并在 Windows 终端执行 wsl --terminate ${distro} 后重试。`,
        fatal: true,
      }
      this.updateStatus({ mode: "wsl", state: "error", phase: "wsl_sync", error })
      throw createEngineError(error)
    }

    // Stage 3: Idempotent streaming SHA-256 sync into WSL ext4
    const { sha256: localSha256, size: localSize } = await this.computeLocalSha256(sourceBinary)
    assertNotAborted()

    if (probe.currentSha !== localSha256) {
      await this.syncBinaryToWsl(distro, sourceBinary, localSha256, localSize, seq, {
        emitStatusProgress: true,
        bindActiveAbort: true,
      })
      assertNotAborted()
    } else {
      this.updateStatus({
        mode: "wsl",
        state: "starting",
        phase: "wsl_sync",
        progress: 100,
        message: `WSL (${distro}) 引擎二进制已是最新版本，跳过同步`,
      })
    }

    // Stage 4: Start resident WSL engine on 127.0.0.1 and verify Windows->WSL reachability
    const preferredPort = startOptions.preferredPort ?? DEFAULT_PREFERRED_PORT
    const chosenPort = this.options.pickPortFn
      ? await this.options.pickPortFn(preferredPort)
      : await pickLocalPort({ preferredPort })
    assertNotAborted()

    const primaryReady = await this.launchWslServeWithPortRetry(distro, "127.0.0.1", chosenPort, seq)
    assertNotAborted()

    const localhostUrl = `http://127.0.0.1:${primaryReady.port}`
    const localhostHealthy = await this.probeHostHealth(localhostUrl, seq)
    assertNotAborted()

    if (localhostHealthy) {
      this.activeNetworkMode = "localhost"
      const finalReady: EngineReadyInfo = {
        ...primaryReady,
        mode: "wsl",
        host: "127.0.0.1",
        url: localhostUrl,
        wslDistro: distro,
        networkMode: "localhost",
      }
      this.updateStatus({
        mode: "wsl",
        state: "ready",
        ready: finalReady,
        message: `WSL2 (${distro}) 引擎已就绪 (${localhostUrl})`,
      })
      return finalReady
    }

    // Stage 5: localhostForwarding unreachable -> fallback to exact WSL eth0 IPv4 (NEVER 0.0.0.0!)
    this.updateStatus({
      mode: "wsl",
      state: "starting",
      phase: "http_start",
      message: `无法通过 127.0.0.1 访问 WSL2，正在探测 ${distro} 虚拟网卡地址降级连接...`,
    })

    const wslIp = await this.probeWslIpv4(distro)
    assertNotAborted()

    // Stop the first 127.0.0.1 instance cleanly without invalidating startSeq
    await this.stopChildProcess("WSL_NETWORK_FALLBACK")
    assertNotAborted()

    if (!wslIp) {
      const error: EngineErrorInfo = {
        code: "WSL_NETWORK_UNREACHABLE",
        message:
          `WSL2 (${distro}) 引擎已启动，但 Windows 宿主无法通过 127.0.0.1 访问，且未能获取有效的 WSL eth0 IPv4 地址。` +
          "请检查 %USERPROFILE%\\.wslconfig 中的 localhostForwarding 设置或防火墙规则，或切换到远程服务器模式。",
        fatal: true,
        stderrTail: this.getStderrTail(),
      }
      this.updateStatus({ mode: "wsl", state: "error", error })
      throw createEngineError(error)
    }

    const fallbackReady = await this.launchWslServeWithPortRetry(distro, wslIp, chosenPort, seq)
    assertNotAborted()

    const fallbackUrl = `http://${wslIp}:${fallbackReady.port}`
    const fallbackHealthy = await this.probeHostHealth(fallbackUrl, seq)
    assertNotAborted()

    if (fallbackHealthy) {
      this.activeNetworkMode = "wsl-eth0-fallback"
      const finalReady: EngineReadyInfo = {
        ...fallbackReady,
        mode: "wsl",
        host: wslIp,
        url: fallbackUrl,
        wslDistro: distro,
        networkMode: "wsl-eth0-fallback",
      }
      this.updateStatus({
        mode: "wsl",
        state: "ready",
        ready: finalReady,
        message: `WSL2 (${distro}) 引擎已就绪 (${fallbackUrl} · eth0 降级模式)`,
      })
      return finalReady
    }

    await this.stopChildProcess("WSL_NETWORK_UNREACHABLE")
    const error: EngineErrorInfo = {
      code: "WSL_NETWORK_UNREACHABLE",
      message:
        `WSL2 (${distro}) 引擎已启动，但 Windows 宿主既无法访问 127.0.0.1:${primaryReady.port}，` +
        `也无法访问 ${fallbackUrl}。请检查本机防火墙、VPN 分流或 .wslconfig 网络配置。`,
      fatal: true,
      stderrTail: this.getStderrTail(),
    }
    this.updateStatus({ mode: "wsl", state: "error", error })
    throw createEngineError(error)
  }

  async stop(reason = "DESKTOP_SHUTDOWN"): Promise<void> {
    // Preempt any in-flight wsl_check / wsl_sync / health probe immediately
    this.startSeq++
    if (this.activeAbort) {
      const abort = this.activeAbort
      this.activeAbort = null
      try {
        abort()
      } catch {
        // ignore
      }
    }

    if (this.migrationStopInFlight) {
      await this.migrationStopInFlight
    } else if (this.migrationChild && this.migrationExitPromise) {
      await this.stopMigrationChild(reason)
    }

    if (this.stopInFlight) {
      return this.stopInFlight
    }

    // Never terminate an externally-started WSL CLI instance in attached mode!
    if (this.attachedExisting && !this.child) {
      this.attachedExisting = false
      this.updateStatus({
        mode: "wsl",
        state: "stopped",
        message: "已断开与 WSL 运行中实例的连接",
      })
      return
    }

    if (!this.child || !this.childExitPromise) {
      this.updateStatus({
        mode: "wsl",
        state: "stopped",
        message: "WSL2 引擎已停止",
      })
      return
    }

    this.updateStatus({
      mode: "wsl",
      state: "stopping",
      message: `正在优雅停止 WSL2 引擎 (${reason})...`,
    })

    this.stopInFlight = this.stopChildProcess(reason).finally(() => {
      this.stopInFlight = null
      this.updateStatus({
        mode: "wsl",
        state: "stopped",
        message: "WSL2 引擎已停止",
      })
    })

    return this.stopInFlight
  }

  private async stopMigrationChild(reason: string): Promise<void> {
    if (this.migrationStopInFlight) {
      return this.migrationStopInFlight
    }
    const child = this.migrationChild
    const exitPromise = this.migrationExitPromise
    if (!child || !exitPromise) {
      return
    }

    this.migrationAborted = true
    this.updateStatus({
      mode: "wsl",
      state: "stopping",
      message: `正在中止 WSL2 数据迁移并等待清理完成 (${reason})...`,
    })

    const shutdownTimeoutMs = this.options.migrationShutdownTimeoutMs ?? DEFAULT_WSL_MIGRATION_SHUTDOWN_TIMEOUT_MS
    const killTimeoutMs = this.options.killTimeoutMs ?? DEFAULT_WSL_KILL_TIMEOUT_MS

    this.migrationStopInFlight = (async () => {
      try {
        // Stage 1: Close stdin so Linux-side EOF Watchdog inside WSL triggers clean embedded PG / lock / Docker teardown
        try {
          if (child.stdin && !child.stdin.destroyed) {
            child.stdin.end()
          }
        } catch {
          // ignore
        }

        if (await waitWithTimeout(exitPromise, shutdownTimeoutMs)) {
          return
        }

        // Stage 2: Timeout fallback — terminate wsl.exe process
        try {
          child.kill()
        } catch {
          // ignore
        }

        await waitWithTimeout(exitPromise, killTimeoutMs)
      } finally {
        if (this.migrationChild === child) {
          this.migrationChild = null
          this.migrationExitPromise = null
        }
        this.migrationStopInFlight = null
      }
    })()

    return this.migrationStopInFlight
  }

  async migrateFromDocker(
    onProgress?: (event: DockerMigrationProgress) => void,
    options?: { wslDistro?: string },
  ): Promise<DockerMigrationResult> {
    if (this.migrationChild || this.migrationStopInFlight) {
      await this.stopMigrationChild("RESTART")
    }

    const seq = ++this.startSeq
    const assertNotAborted = () => {
      if (seq !== this.startSeq) {
        throw createCodeError("START_ABORTED", "WSL2 数据迁移已取消")
      }
    }

    this.stderrTail = []
    this.stderrBuffer = ""
    this.migrationAborted = false

    this.updateStatus({
      mode: "wsl",
      state: "starting",
      phase: "db_migrating",
      message: "正在检查 WSL2 环境以准备数据迁移...",
    })

    let requestedDistro: string | null = null
    if (options?.wslDistro !== undefined && options.wslDistro !== null) {
      requestedDistro = assertValidWslDistroName(options.wslDistro)
    }

    let distro = requestedDistro ?? this.activeDistro
    if (!distro) {
      const preflight = await this.detectEnvironment(null)
      assertNotAborted()
      if (preflight.code !== "WSL_READY" || !preflight.selectedDistro) {
        const error = buildPreflightErrorInfo(preflight)
        this.updateStatus({ mode: "wsl", state: "error", phase: "wsl_check", error })
        throw createEngineError(error)
      }
      distro = preflight.selectedDistro
    }

    distro = assertValidWslDistroName(distro)
    this.activeDistro = distro

    // Ensure WSL binary is synced before running db migrate-from-docker
    const probe = await this.probeWslRuntime(distro)
    assertNotAborted()

    const normalizedArch = normalizeWslArch(probe.arch)
    if (!normalizedArch) {
      const error: EngineErrorInfo = {
        code: "WSL_ARCH_UNSUPPORTED",
        message: `当前 WSL 发行版 (${distro}) 架构为 ${probe.arch}，暂不受内置 Linux 引擎支持。`,
        fatal: true,
      }
      this.updateStatus({ mode: "wsl", state: "error", phase: "db_migrating", error })
      throw createEngineError(error)
    }

    if (probe.uid === "0") {
      const error: EngineErrorInfo = {
        code: "ROOT_NOT_ALLOWED",
        message: `WSL 发行版 (${distro}) 当前默认用户为 root (uid=0)，PostgreSQL 禁止以 root 运行。`,
        fatal: true,
      }
      this.updateStatus({ mode: "wsl", state: "error", phase: "db_migrating", error })
      throw createEngineError(error)
    }

    const sourceBinary = resolveWslLinuxBinaryPath({
      binaryPath: this.options.binaryPath,
      resourcesPath: this.options.resourcesPath,
      devRepoRoot: this.options.devRepoRoot,
      env: this.options.env,
      wslArch: normalizedArch,
    })

    if (!sourceBinary) {
      const error: EngineErrorInfo = {
        code: "SIDECAR_NOT_FOUND",
        message: `未找到内置 Linux (${normalizedArch}) fourth-spark 引擎二进制文件。`,
        fatal: true,
      }
      this.updateStatus({ mode: "wsl", state: "error", phase: "db_migrating", error })
      throw createEngineError(error)
    }

    const { sha256: localSha256, size: localSize } = await this.computeLocalSha256(sourceBinary)
    assertNotAborted()

    if (probe.currentSha !== localSha256) {
      await this.syncBinaryToWsl(distro, sourceBinary, localSha256, localSize, seq, {
        emitStatusProgress: true,
        bindActiveAbort: true,
      })
      assertNotAborted()
    }

    this.updateStatus({
      mode: "wsl",
      state: "starting",
      phase: "db_migrating",
      message: `正在 WSL (${distro}) 中执行旧版 Docker 数据迁移...`,
    })

    const baseEnv = this.options.env ?? process.env
    const wslExe = resolveWslExecutablePath(baseEnv, this.options.platform)
    const spawnFn = this.options.spawnFn ?? spawn
    const args = [
      "-d",
      distro,
      "--",
      "sh",
      "-c",
      STATIC_WSL_MIGRATE_SCRIPT,
      "fs-wsl-migrate",
      "db",
      "migrate-from-docker",
      "--json",
    ]

    return new Promise<DockerMigrationResult>((resolveMigrate, rejectMigrate) => {
      let settled = false
      let doneResult: DockerMigrationResult | null = null
      let lastMigrateError: EngineErrorInfo | null = null

      const fail = (error: EngineErrorInfo) => {
        if (settled) return
        settled = true
        if (error.code !== "START_ABORTED") {
          this.updateStatus({ mode: "wsl", state: "error", phase: "db_migrating", error })
        }
        rejectMigrate(createEngineError(error))
      }

      const succeed = (result: DockerMigrationResult) => {
        if (settled) return
        settled = true
        resolveMigrate(result)
      }

      let child: ChildProcess
      try {
        // Keep stdin pipe open so stop() can close stdin to trigger WSL Linux-side EOF watchdog cleanly
        child = spawnFn(wslExe, args, {
          stdio: ["pipe", "pipe", "pipe"],
          env: buildWslChildEnv(baseEnv),
          windowsHide: true,
          shell: false,
        })
      } catch (err) {
        fail({
          code: "MIGRATION_FAILED",
          message: `无法启动 wsl.exe 执行数据迁移：${err instanceof Error ? err.message : String(err)}`,
          fatal: true,
        })
        return
      }

      this.migrationChild = child
      let resolveExit!: () => void
      this.migrationExitPromise = new Promise<void>((r) => {
        resolveExit = r
      })

      child.stdin?.on("error", () => {
        // ignore EPIPE if WSL child exits before stdin closes
      })

      const parser = new MigrateProtocolLineParser({
        onEvent: (event) => {
          if (event.type === "progress") {
            this.updateStatus({
              mode: "wsl",
              state: "starting",
              phase: "db_migrating",
              message: event.message,
            })
            onProgress?.({ step: event.step, message: event.message })
          } else if (event.type === "done" && event.report) {
            doneResult = { report: event.report, message: event.message }
            this.updateStatus({
              mode: "wsl",
              state: "starting",
              phase: "db_migrating",
              message: event.message,
            })
            onProgress?.({ step: "done", message: event.message })
          } else if (event.type === "error") {
            lastMigrateError = {
              code: event.errorCode ?? "MIGRATION_FAILED",
              message: event.message,
              fatal: true,
            }
          }
        },
        onNoiseLine: (line) => {
          this.emit({ type: "log", stream: "stdout", line })
        },
      })

      child.stdout?.on("data", (chunk: Buffer | string) => {
        const text = Buffer.isBuffer(chunk) ? decodeWslOutput(chunk) : chunk
        parser.feed(text)
      })

      // P2-2: Reuse bounded 80-line ring buffer (MAX_WSL_STDERR_TAIL_LINES) instead of unbounded Buffer[] accumulation
      child.stderr?.on("data", (chunk: Buffer | string) => {
        const text = Buffer.isBuffer(chunk) ? decodeWslOutput(chunk) : chunk
        this.appendStderr(text)
      })

      child.on("error", (err) => {
        if (this.migrationChild === child) {
          this.migrationChild = null
          this.migrationExitPromise = null
        }
        resolveExit()
        if (this.migrationAborted || seq !== this.startSeq) {
          fail({
            code: "START_ABORTED",
            message: "WSL2 数据迁移已取消",
            fatal: false,
          })
          return
        }
        fail({
          code: "MIGRATION_FAILED",
          message: `WSL 数据迁移进程启动失败：${err.message}`,
          fatal: true,
        })
      })

      child.on("close", (code, signal) => {
        parser.flush()
        this.flushStderr()

        if (this.migrationChild === child) {
          this.migrationChild = null
          this.migrationExitPromise = null
        }
        resolveExit()

        const stderrLines = this.getStderrTail()

        if (this.migrationAborted || seq !== this.startSeq) {
          fail({
            code: "START_ABORTED",
            message: "WSL2 数据迁移已取消",
            fatal: false,
          })
          return
        }

        if (code === 0 && doneResult) {
          succeed(doneResult)
          return
        }

        if (lastMigrateError) {
          fail({
            ...lastMigrateError,
            ...(stderrLines.length > 0 ? { stderrTail: stderrLines } : {}),
          })
          return
        }

        const detail = signal ? `信号 ${signal}` : `退出码 ${code ?? "unknown"}`
        fail({
          code: "MIGRATION_FAILED",
          message: `在 WSL (${distro}) 中迁移旧版 Docker 数据失败（${detail}）`,
          fatal: true,
          ...(stderrLines.length > 0 ? { stderrTail: stderrLines } : {}),
        })
      })
    })
  }

  /**
   * Three-stage graceful shutdown tailored to wsl.exe HvSocket stdin behavior:
   * 1. Write `{"type":"shutdown"}\n` WITHOUT closing stdin (12s)
   * 2. Close stdin (`stdin.end()`) to trigger Linux EOF Watchdog (5s)
   * 3. Force terminate `child.kill()` (2s)
   */
  private async stopChildProcess(_reason: string): Promise<void> {
    const child = this.child
    const exitPromise = this.childExitPromise
    if (!child || !exitPromise) return

    const existingStop = this.childStopPromises.get(child)
    if (existingStop) {
      return existingStop
    }

    const stopPromise = (async () => {
      this.stoppingIntentionally = true
      const shutdownTimeoutMs = this.options.shutdownTimeoutMs ?? DEFAULT_WSL_SHUTDOWN_TIMEOUT_MS
      const eofTimeoutMs = this.options.eofTimeoutMs ?? DEFAULT_WSL_EOF_TIMEOUT_MS
      const killTimeoutMs = this.options.killTimeoutMs ?? DEFAULT_WSL_KILL_TIMEOUT_MS

      try {
        // Stage 1: Protocol shutdown JSON over stdin (keep stdin open so HvSocket flushes cleanly)
        try {
          if (child.stdin && !child.stdin.destroyed && child.stdin.writable) {
            child.stdin.write(formatDesktopShutdownCommand())
          }
        } catch {
          // stdin might already be closed
        }

        if (await waitWithTimeout(exitPromise, shutdownTimeoutMs)) {
          return
        }

        // Stage 2: Close stdin to trigger Linux PARENT_DISCONNECTED EOF Watchdog
        try {
          if (child.stdin && !child.stdin.destroyed) {
            child.stdin.end()
          }
        } catch {
          // ignore
        }

        if (await waitWithTimeout(exitPromise, eofTimeoutMs)) {
          return
        }

        // Stage 3: Final Win32 TerminateProcess fallback
        try {
          child.kill()
        } catch {
          // ignore
        }

        await waitWithTimeout(exitPromise, killTimeoutMs)
      } finally {
        if (this.child === child) {
          this.child = null
          this.childExitPromise = null
        }
        this.stoppingIntentionally = false
      }
    })()

    this.childStopPromises.set(child, stopPromise)
    return stopPromise
  }

  private async probeWslRuntime(distro: string): Promise<WslProbeInfo> {
    assertValidWslDistroName(distro)
    const execWsl = this.getExecWsl()
    const res = await execWsl(["-d", distro, "--", "sh", "-c", STATIC_WSL_PROBE_SCRIPT], 10_000)
    const stdoutText = Buffer.isBuffer(res.stdout) ? decodeWslOutput(res.stdout) : res.stdout
    const stderrText = Buffer.isBuffer(res.stderr) ? decodeWslOutput(res.stderr) : res.stderr

    const parsed = parseWslProbeOutput(stdoutText)
    if (res.exitCode !== 0 || !parsed) {
      const error: EngineErrorInfo = {
        code: "WSL_SYNC_FAILED",
        message: `无法探测 WSL 发行版 (${distro}) 环境：${stderrText.trim() || res.errorMessage || `exit=${res.exitCode ?? "unknown"}`}`,
        fatal: true,
        ...(stderrText.trim() ? { stderrTail: stderrText.trim().split("\n").slice(-20) } : {}),
      }
      this.updateStatus({ mode: "wsl", state: "error", phase: "wsl_sync", error })
      throw createEngineError(error)
    }
    return parsed
  }

  private async probeWslIpv4(distro: string): Promise<string | null> {
    assertValidWslDistroName(distro)
    const execWsl = this.getExecWsl()
    const res = await execWsl(["-d", distro, "--", "sh", "-c", STATIC_WSL_IP_SCRIPT], 5_000)
    if (res.exitCode !== 0) return null
    const stdoutText = Buffer.isBuffer(res.stdout) ? decodeWslOutput(res.stdout) : res.stdout
    return parseWslIpOutput(stdoutText)
  }

  private async computeLocalSha256(filePath: string): Promise<{ sha256: string; size: number }> {
    if (this.options.computeSha256Fn) {
      return this.options.computeSha256Fn(filePath)
    }

    const st = statSync(filePath)
    if (
      this.shaCache &&
      this.shaCache.filePath === filePath &&
      this.shaCache.size === st.size &&
      this.shaCache.mtimeMs === st.mtimeMs
    ) {
      return { sha256: this.shaCache.sha256, size: st.size }
    }

    const sha256 = await new Promise<string>((resolveHash, rejectHash) => {
      const hash = createHash("sha256")
      const stream = this.options.createReadStreamFn
        ? this.options.createReadStreamFn(filePath)
        : createReadStream(filePath)
      stream.on("data", (chunk: Buffer | string) => {
        hash.update(chunk)
      })
      stream.on("error", rejectHash)
      stream.on("end", () => resolveHash(hash.digest("hex")))
    })

    this.shaCache = { filePath, size: st.size, mtimeMs: st.mtimeMs, sha256 }
    return { sha256, size: st.size }
  }

  private async syncBinaryToWsl(
    distro: string,
    sourceBinary: string,
    expectedSha256: string,
    totalBytes: number,
    seq: number,
    syncOptions: { emitStatusProgress: boolean; bindActiveAbort: boolean },
  ): Promise<void> {
    assertValidWslDistroName(distro)
    const { emitStatusProgress, bindActiveAbort } = syncOptions
    if (!SHA256_HEX_RE.test(expectedSha256)) {
      throw createCodeError("WSL_SYNC_FAILED", `非法的 SHA-256 摘要格式: ${expectedSha256}`)
    }

    const baseEnv = this.options.env ?? process.env
    const wslExe = resolveWslExecutablePath(baseEnv, this.options.platform)
    const spawnFn = this.options.spawnFn ?? spawn
    const timeoutMs = this.options.syncTimeoutMs ?? DEFAULT_WSL_SYNC_TIMEOUT_MS

    if (emitStatusProgress) {
      this.updateStatus({
        mode: "wsl",
        state: "starting",
        phase: "wsl_sync",
        progress: 0,
        message: `正在同步内核引擎到 WSL (${distro})...`,
      })
    }

    const args = ["-d", distro, "--", "sh", "-c", STATIC_WSL_SYNC_SCRIPT, "fs-wsl-sync", expectedSha256]

    await new Promise<void>((resolveSync, rejectSync) => {
      let settled = false
      let timedOut = false
      let aborted = false
      let child: ChildProcess
      let readStream: Readable | null = null
      let stderrChunks: Buffer[] = []

      const cleanupAbort = () => {
        if (bindActiveAbort && this.activeAbort === abortSync) {
          this.activeAbort = null
        }
      }

      const fail = (error: EngineErrorInfo) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        cleanupAbort()
        if (emitStatusProgress && error.code !== "START_ABORTED") {
          this.updateStatus({ mode: "wsl", state: "error", phase: "wsl_sync", error })
        }
        rejectSync(createEngineError(error))
      }

      const succeed = () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        cleanupAbort()
        if (emitStatusProgress) {
          this.updateStatus({
            mode: "wsl",
            state: "starting",
            phase: "wsl_sync",
            progress: 100,
            message: `已同步并校验 WSL (${distro}) 引擎二进制`,
          })
        }
        resolveSync()
      }

      try {
        child = spawnFn(wslExe, args, {
          stdio: ["pipe", "pipe", "pipe"],
          env: buildWslChildEnv(baseEnv),
          windowsHide: true,
          shell: false,
        })
      } catch (err) {
        fail({
          code: "WSL_SYNC_FAILED",
          message: `无法启动 wsl.exe 同步进程：${err instanceof Error ? err.message : String(err)}`,
          fatal: true,
        })
        return
      }

      const abortSync = () => {
        aborted = true
        try {
          readStream?.destroy()
        } catch {
          // ignore
        }
        try {
          child.stdin?.end()
        } catch {
          // ignore
        }
        try {
          child.kill()
        } catch {
          // ignore
        }
        fail({
          code: "START_ABORTED",
          message: "WSL2 引擎同步已取消",
          fatal: false,
        })
      }

      if (bindActiveAbort) {
        this.activeAbort = abortSync
      }

      const timer = setTimeout(() => {
        timedOut = true
        try {
          readStream?.destroy()
        } catch {
          // ignore
        }
        try {
          child.stdin?.end()
        } catch {
          // ignore
        }
        try {
          child.kill()
        } catch {
          // ignore
        }
      }, timeoutMs)

      // Guard against uncaught EPIPE when WSL exits early (e.g. disk full)
      child.stdin?.on("error", () => {
        try {
          readStream?.destroy()
        } catch {
          // ignore
        }
      })

      child.stderr?.on("data", (chunk: Buffer | string) => {
        stderrChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf-8"))
      })

      child.on("error", (err) => {
        try {
          readStream?.destroy()
        } catch {
          // ignore
        }
        fail({
          code: "WSL_SYNC_FAILED",
          message: `WSL 引擎同步失败：${err.message}`,
          fatal: true,
        })
      })

      child.on("close", (code, signal) => {
        if (aborted || (bindActiveAbort && seq !== this.startSeq)) {
          fail({
            code: "START_ABORTED",
            message: "WSL2 引擎同步已取消",
            fatal: false,
          })
          return
        }

        const stderrText = decodeWslOutput(Buffer.concat(stderrChunks)).trim()
        stderrChunks = []

        if (timedOut) {
          fail({
            code: "WSL_SYNC_FAILED",
            message: `同步引擎到 WSL (${distro}) 超时（>${Math.round(timeoutMs / 1000)}s）`,
            fatal: true,
            ...(stderrText ? { stderrTail: stderrText.split("\n").slice(-20) } : {}),
          })
          return
        }

        if (code === 0) {
          succeed()
          return
        }

        let detail = stderrText || (signal ? `信号 ${signal}` : `退出码 ${code ?? "unknown"}`)
        if (code === 22 || stderrText.includes("NO_SHA256_TOOL")) {
          detail = `WSL 发行版 (${distro}) 缺少 sha256sum / shasum / openssl 校验工具，请安装 coreutils 后重试。`
        } else if (code === 23 || stderrText.includes("SHA256_MISMATCH")) {
          detail = `同步到 WSL (${distro}) 的引擎二进制 SHA-256 校验不匹配（${stderrText || "SHA256_MISMATCH"}）。`
        }

        fail({
          code: "WSL_SYNC_FAILED",
          message: detail,
          fatal: true,
          ...(stderrText ? { stderrTail: stderrText.split("\n").slice(-20) } : {}),
        })
      })

      // Stream binary file into child.stdin with backpressure and progress reporting
      try {
        readStream = this.options.createReadStreamFn
          ? this.options.createReadStreamFn(sourceBinary)
          : createReadStream(sourceBinary)
      } catch (err) {
        try {
          child.kill()
        } catch {
          // ignore
        }
        fail({
          code: "WSL_SYNC_FAILED",
          message: `无法读取内置引擎二进制：${err instanceof Error ? err.message : String(err)}`,
          fatal: true,
        })
        return
      }

      let bytesSent = 0
      let lastReportedPct = 0

      readStream.on("data", (chunk: Buffer | string) => {
        if (settled || aborted) return
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        bytesSent += buf.length

        if (emitStatusProgress && totalBytes > 0) {
          const pct = Math.min(99, Math.floor((bytesSent * 100) / totalBytes))
          if (pct >= lastReportedPct + 5) {
            lastReportedPct = pct
            this.updateStatus({
              mode: "wsl",
              state: "starting",
              phase: "wsl_sync",
              progress: pct,
              message: `正在同步内核引擎到 WSL (${distro}) (${pct}%)...`,
            })
          }
        }

        if (child.stdin && !child.stdin.destroyed && child.stdin.writable) {
          const ok = child.stdin.write(buf)
          if (!ok) {
            readStream?.pause()
            child.stdin.once("drain", () => {
              if (!settled && !aborted) {
                readStream?.resume()
              }
            })
          }
        }
      })

      readStream.on("end", () => {
        try {
          if (child.stdin && !child.stdin.destroyed) {
            child.stdin.end()
          }
        } catch {
          // ignore
        }
      })

      readStream.on("error", (err) => {
        try {
          child.kill()
        } catch {
          // ignore
        }
        fail({
          code: "WSL_SYNC_FAILED",
          message: `读取引擎二进制流失败：${err.message}`,
          fatal: true,
        })
      })
    })
  }

  private async launchWslServeWithPortRetry(
    distro: string,
    bindHost: string,
    preferredPort: number,
    seq: number,
  ): Promise<EngineReadyInfo> {
    try {
      return await this.spawnWslServerInstance(distro, bindHost, preferredPort, seq)
    } catch (err) {
      const code = (err as Error & { code?: string }).code
      const message = err instanceof Error ? err.message : String(err)
      const stderrJoined = this.stderrTail.join("\n")
      const isPortInUse =
        preferredPort !== 0 &&
        code !== "START_ABORTED" &&
        code !== "INSTANCE_LOCKED" &&
        (/EADDRINUSE|address already in use|port.*in use/i.test(message) ||
          /EADDRINUSE|address already in use/i.test(stderrJoined))

      if (isPortInUse && seq === this.startSeq) {
        this.updateStatus({
          mode: "wsl",
          state: "starting",
          phase: "http_start",
          message: `WSL 端口 ${preferredPort} 已被占用，正在使用自动空闲端口重试...`,
        })
        return this.spawnWslServerInstance(distro, bindHost, 0, seq)
      }
      throw err
    }
  }

  private spawnWslServerInstance(
    distro: string,
    bindHost: string,
    chosenPort: number,
    seq: number,
  ): Promise<EngineReadyInfo> {
    assertValidWslDistroName(distro)
    const baseEnv = this.options.env ?? process.env
    const wslExe = resolveWslExecutablePath(baseEnv, this.options.platform)
    const spawnFn = this.options.spawnFn ?? spawn

    this.stderrTail = []
    this.stderrBuffer = ""
    this.lastProtocolError = null
    this.stoppingIntentionally = false

    const args = [
      "-d",
      distro,
      "--",
      "sh",
      "-c",
      STATIC_WSL_SERVE_SCRIPT,
      "fs-wsl-serve",
      "serve",
      "--host",
      bindHost,
      "--port",
      String(chosenPort),
      "--managed-by-desktop",
      "--no-update-check",
    ]

    const extraOrigin = bindHost !== "127.0.0.1" && chosenPort > 0 ? `http://${bindHost}:${chosenPort}` : undefined
    const spawnEnv = buildWslChildEnv(baseEnv, extraOrigin)

    return new Promise<EngineReadyInfo>((resolveStart, rejectStart) => {
      let settled = false
      const settleReady = (ready: EngineReadyInfo) => {
        if (settled) return
        settled = true
        resolveStart(ready)
      }
      const settleError = (error: EngineErrorInfo) => {
        if (settled) return
        settled = true
        rejectStart(createEngineError(error))
      }

      let child: ChildProcess
      try {
        child = spawnFn(wslExe, args, {
          stdio: ["pipe", "pipe", "pipe"],
          env: spawnEnv,
          windowsHide: true,
          shell: false,
        })
      } catch (err) {
        const error: EngineErrorInfo = {
          code: "SIDECAR_SPAWN_FAILED",
          message: err instanceof Error ? err.message : String(err),
          fatal: true,
        }
        this.updateStatus({ mode: "wsl", state: "error", error })
        settleError(error)
        return
      }

      this.child = child
      child.stdin?.on("error", () => {
        // guard against EPIPE if wsl.exe exits while writing shutdown
      })

      let resolveExit!: () => void
      this.childExitPromise = new Promise<void>((r) => {
        resolveExit = r
      })

      // P1-2: Deduplicate async error finalization across protocol frame & close event
      let errorFinalizationPromise: Promise<EngineErrorInfo> | null = null
      let errorStatusDispatched = false

      const finalizeErrorOnce = (baseError: EngineErrorInfo): Promise<EngineErrorInfo> => {
        if (!errorFinalizationPromise) {
          errorFinalizationPromise = this.finalizeProtocolError(baseError, distro).then((enriched) => {
            if (seq === this.startSeq) {
              this.lastProtocolError = enriched
            }
            return enriched
          })
        }
        return errorFinalizationPromise
      }

      const dispatchFinalizedError = (enriched: EngineErrorInfo, fatal: boolean): void => {
        if (seq !== this.startSeq || this.stoppingIntentionally) {
          return
        }
        if (!errorStatusDispatched) {
          errorStatusDispatched = true
          this.updateStatus({
            mode: "wsl",
            state: "error",
            error: enriched,
          })
        }
        if (fatal) {
          settleError(enriched)
        }
      }

      const parser = new DesktopProtocolLineParser({
        onEvent: (event) => {
          void this.handleProtocolEvent(
            event,
            distro,
            seq,
            settleReady,
            settleError,
            finalizeErrorOnce,
            dispatchFinalizedError,
          )
        },
        onNoiseLine: (line) => {
          this.emit({ type: "log", stream: "stdout", line })
        },
      })

      child.stdout?.on("data", (chunk: Buffer | string) => {
        parser.feed(typeof chunk === "string" ? chunk : chunk.toString("utf-8"))
      })

      child.stderr?.on("data", (chunk: Buffer | string) => {
        this.appendStderr(typeof chunk === "string" ? chunk : chunk.toString("utf-8"))
      })

      child.on("error", (err) => {
        if (this.child === child) {
          this.child = null
        }
        resolveExit()
        if (this.stoppingIntentionally || seq !== this.startSeq) return
        const error: EngineErrorInfo = {
          code: "SIDECAR_SPAWN_FAILED",
          message: err.message,
          fatal: true,
          stderrTail: this.getStderrTail(),
        }
        this.updateStatus({ mode: "wsl", state: "error", error })
        settleError(error)
      })

      child.on("close", (code, signal) => {
        parser.flush()
        this.flushStderr()

        if (this.child === child) {
          this.child = null
        }
        resolveExit()

        if (this.stoppingIntentionally || seq !== this.startSeq) {
          if (!settled) {
            settleError({
              code: "START_ABORTED",
              message: "WSL2 引擎启动已取消",
              fatal: false,
            })
          }
          return
        }

        if (this.lastProtocolError || errorFinalizationPromise) {
          const promise =
            errorFinalizationPromise ?? (this.lastProtocolError ? finalizeErrorOnce(this.lastProtocolError) : null)
          if (promise) {
            void promise.then((enriched) => {
              if (seq !== this.startSeq || this.stoppingIntentionally) {
                settleError({ code: "START_ABORTED", message: "WSL2 引擎启动已取消", fatal: false })
                return
              }
              dispatchFinalizedError(enriched, true)
            })
            return
          }
        }

        const detail = signal ? `信号 ${signal}` : `退出码 ${code ?? "unknown"}`
        const error: EngineErrorInfo = {
          code: "SIDECAR_EXITED_UNEXPECTEDLY",
          message: `WSL2 (${distro}) 引擎异常退出（${detail}）`,
          fatal: true,
          stderrTail: this.getStderrTail(),
        }
        this.updateStatus({ mode: "wsl", state: "error", error })
        settleError(error)
      })
    })
  }

  private async handleProtocolEvent(
    event: DesktopEventEnvelope,
    distro: string,
    seq: number,
    settleReady: (ready: EngineReadyInfo) => void,
    settleError: (error: EngineErrorInfo) => void,
    finalizeErrorOnce: (baseError: EngineErrorInfo) => Promise<EngineErrorInfo>,
    dispatchFinalizedError: (enriched: EngineErrorInfo, fatal: boolean) => void,
  ): Promise<void> {
    if (seq !== this.startSeq || this.stoppingIntentionally) {
      return
    }
    switch (event.type) {
      case "phase": {
        this.updateStatus({
          mode: "wsl",
          state: "starting",
          phase: event.phase,
          progress: event.progress,
          message: event.message,
        })
        return
      }
      case "ready": {
        const ready: EngineReadyInfo = {
          mode: "wsl",
          url: event.url,
          version: event.version,
          host: event.host,
          port: event.port,
          pid: event.pid,
          attachedExisting: false,
          wslDistro: distro,
          db: event.db,
        }
        // Do NOT broadcast `ready` until Windows host verifies HTTP reachability!
        settleReady(ready)
        return
      }
      case "error": {
        const baseError: EngineErrorInfo = {
          code: event.code,
          message: event.message,
          fatal: event.fatal,
          stderrTail: this.getStderrTail(),
        }
        this.lastProtocolError = baseError
        const enriched = await finalizeErrorOnce(baseError)
        // P1-2: Guard against stale async callbacks after preemption/stop
        if (seq !== this.startSeq || this.stoppingIntentionally) {
          settleError({ code: "START_ABORTED", message: "WSL2 引擎启动已取消", fatal: false })
          return
        }
        dispatchFinalizedError(enriched, event.fatal)
        return
      }
      case "stopping": {
        if (this.status.state !== "stopping" && this.status.state !== "stopped") {
          this.updateStatus({
            mode: "wsl",
            state: "stopping",
            message: `正在停止 WSL2 引擎 (${event.reason})...`,
          })
        }
        return
      }
    }
  }

  private async finalizeProtocolError(error: EngineErrorInfo, distro: string): Promise<EngineErrorInfo> {
    const tail = this.getStderrTail()
    let existingInstanceUrl = error.existingInstanceUrl
    if (error.code === "INSTANCE_LOCKED" && !existingInstanceUrl) {
      const existing = await this.probeExistingWslInstance(distro)
      if (existing) {
        existingInstanceUrl = existing.url
      }
    }
    return {
      ...error,
      ...(tail.length > 0 ? { stderrTail: tail } : {}),
      ...(existingInstanceUrl ? { existingInstanceUrl } : {}),
    }
  }

  private async probeHostHealth(baseUrl: string, seq: number, timeoutOverrideMs?: number): Promise<boolean> {
    const fetchFn = this.options.fetchFn ?? fetch
    const timeoutMs = timeoutOverrideMs ?? this.options.healthProbeTimeoutMs ?? DEFAULT_WSL_HEALTH_PROBE_TIMEOUT_MS
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)

    const abortProbe = () => controller.abort()
    this.activeAbort = abortProbe

    try {
      const res = await fetchFn(`${baseUrl}/api/health?fast=1`, {
        signal: controller.signal,
      })
      if (seq !== this.startSeq) return false
      if (!res.ok) return false
      const body = (await res.json()) as { status?: unknown }
      return body?.status === "ok"
    } catch {
      return false
    } finally {
      clearTimeout(timer)
      if (this.activeAbort === abortProbe) {
        this.activeAbort = null
      }
    }
  }

  private async probeExistingWslInstance(distro: string): Promise<ProbedWslInstance | null> {
    assertValidWslDistroName(distro)
    if (this.options.probeExistingFn) {
      return this.options.probeExistingFn(distro)
    }

    const execWsl = this.getExecWsl()
    const res = await execWsl(["-d", distro, "--", "sh", "-c", STATIC_WSL_RUNTIME_READ_SCRIPT], 5_000)
    if (res.exitCode !== 0) return null

    const raw = (Buffer.isBuffer(res.stdout) ? decodeWslOutput(res.stdout) : res.stdout).trim()
    if (!raw) return null

    let parsed: {
      pid?: unknown
      port?: unknown
      host?: unknown
      version?: unknown
      dbMode?: unknown
      pgPort?: unknown
    }
    try {
      parsed = JSON.parse(raw) as typeof parsed
    } catch {
      return null
    }

    if (typeof parsed.pid !== "number" || !Number.isInteger(parsed.pid) || parsed.pid <= 0) return null
    if (typeof parsed.port !== "number" || !Number.isInteger(parsed.port) || parsed.port <= 0 || parsed.port > 65535) {
      return null
    }
    if (typeof parsed.host !== "string" || !parsed.host.trim()) return null
    if (typeof parsed.version !== "string") return null
    if (typeof parsed.dbMode !== "string" || !VALID_DB_MODES.has(parsed.dbMode as DesktopDbMode)) return null

    const pgPort = parsed.pgPort === null || typeof parsed.pgPort === "number" ? parsed.pgPort : null

    // Verify PID is alive INSIDE WSL (Windows process.kill cannot inspect Linux PIDs)
    const pidRes = await execWsl(
      ["-d", distro, "--", "sh", "-c", STATIC_WSL_PID_CHECK_SCRIPT, "fs-wsl-pid", String(parsed.pid)],
      5_000,
    )
    const pidOut = Buffer.isBuffer(pidRes.stdout) ? decodeWslOutput(pidRes.stdout) : pidRes.stdout
    if (!pidOut.includes("__FS_PID_ALIVE__\t1")) {
      return null
    }

    const rawHost = parsed.host.trim()
    const isWildcardOrLoopback =
      rawHost === "127.0.0.1" ||
      rawHost === "localhost" ||
      rawHost === "0.0.0.0" ||
      rawHost === "::" ||
      rawHost === "[::]"

    const candidates: Array<{ host: string; networkMode: "localhost" | "wsl-eth0-fallback" }> = []
    if (isWildcardOrLoopback) {
      candidates.push({ host: "127.0.0.1", networkMode: "localhost" })
      if (rawHost === "0.0.0.0" || rawHost === "::" || rawHost === "[::]") {
        const wslIp = await this.probeWslIpv4(distro)
        if (wslIp) {
          candidates.push({ host: wslIp, networkMode: "wsl-eth0-fallback" })
        }
      }
    } else if (isValidWslFallbackIpv4(rawHost)) {
      candidates.push({ host: rawHost, networkMode: "wsl-eth0-fallback" })
    } else {
      return null
    }

    const fetchFn = this.options.fetchFn ?? fetch
    for (const candidate of candidates) {
      const url = `http://${candidate.host}:${parsed.port}`
      try {
        const healthRes = await fetchFn(`${url}/api/health?fast=1`, {
          signal: AbortSignal.timeout(2_500),
        })
        if (!healthRes.ok) continue
        const body = (await healthRes.json()) as { status?: unknown; version?: unknown }
        if (body?.status !== "ok") continue
        return {
          url,
          host: candidate.host,
          port: parsed.port,
          pid: parsed.pid,
          version: typeof body.version === "string" ? body.version : parsed.version,
          dbMode: parsed.dbMode as DesktopDbMode,
          pgPort,
          networkMode: candidate.networkMode,
        }
      } catch {
        // try next candidate
      }
    }

    return null
  }

  private getExecWsl(): ExecWslFn {
    return this.options.execWslFn ?? createDefaultExecWslFn(this.options.env, this.options.platform)
  }

  private appendStderr(chunk: string): void {
    this.stderrBuffer += chunk
    let idx = this.stderrBuffer.indexOf("\n")
    while (idx !== -1) {
      const line = this.stderrBuffer.slice(0, idx).replace(/\r$/, "")
      this.stderrBuffer = this.stderrBuffer.slice(idx + 1)
      this.pushStderrLine(line)
      idx = this.stderrBuffer.indexOf("\n")
    }
  }

  private flushStderr(): void {
    if (this.stderrBuffer.length > 0) {
      const remaining = this.stderrBuffer.replace(/\r$/, "")
      this.stderrBuffer = ""
      this.pushStderrLine(remaining)
    }
  }

  private pushStderrLine(line: string): void {
    if (!line) return
    this.stderrTail.push(line)
    if (this.stderrTail.length > MAX_WSL_STDERR_TAIL_LINES) {
      this.stderrTail.splice(0, this.stderrTail.length - MAX_WSL_STDERR_TAIL_LINES)
    }
    this.emit({ type: "log", stream: "stderr", line })
  }

  private getStderrTail(): string[] {
    return [...this.stderrTail]
  }

  private updateStatus(partial: Omit<EngineStatusSnapshot, "updatedAt" | "capabilities">): void {
    this.status = {
      ...partial,
      capabilities: { ...this.capabilities },
      updatedAt: Date.now(),
    }
    this.emit({ type: "status", snapshot: this.getStatus() })
  }

  private emit(event: EngineAdapterEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event)
      } catch {
        // isolate listener failures
      }
    }
  }
}

function buildPreflightErrorInfo(preflight: WslPreflightResult): EngineErrorInfo {
  const meta = {
    code: preflight.code,
    ...(preflight.reason ? { reason: preflight.reason } : {}),
    ...(preflight.recommendedCommand ? { recommendedCommand: preflight.recommendedCommand } : {}),
    ...(preflight.wsl1Distros.length > 0 ? { wsl1Distros: preflight.wsl1Distros.map((d) => d.name) } : {}),
    ...(preflight.wsl2Distros.length > 0 ? { availableWsl2Distros: preflight.wsl2Distros.map((d) => d.name) } : {}),
  }

  switch (preflight.code) {
    case "WSL_NOT_INSTALLED": {
      let detail = "当前 Windows 系统尚未安装或启用 WSL2。"
      if (preflight.reason === "virtualization_disabled") {
        detail = "未启用虚拟机平台或 BIOS 硬件虚拟化（VT-x / AMD-V），WSL2 无法启动。"
      } else if (preflight.reason === "kernel_update_required") {
        detail = "当前 WSL2 内核需要更新，请运行 wsl --update 后重试。"
      } else if (preflight.reason === "feature_disabled") {
        detail = "Windows 尚未启用“适用于 Linux 的 Windows 子系统”与“虚拟机平台”功能。"
      }
      return {
        code: "WSL_NOT_INSTALLED",
        message: detail,
        fatal: true,
        wslPreflight: meta,
      }
    }
    case "WSL_NO_DISTRO": {
      const hasSystemOnly = preflight.allDistros.length > 0 && preflight.userDistros.length === 0
      const detail = hasSystemOnly
        ? `WSL2 已就绪，但仅检测到容器基础设施发行版（${preflight.allDistros.map((d) => d.name).join(", ")}），未找到可用的 Linux 用户发行版（如 Ubuntu / Debian）。`
        : "WSL2 已就绪，但尚未安装任何 Linux 发行版（推荐安装 Ubuntu 24.04）。"
      return {
        code: "WSL_NO_DISTRO",
        message: detail,
        fatal: true,
        wslPreflight: meta,
      }
    }
    case "WSL_VERSION_1_ONLY": {
      const names = preflight.wsl1Distros.map((d) => d.name).join(", ")
      return {
        code: "WSL_VERSION_1_ONLY",
        message: `检测到已安装的发行版（${names}）均运行在 WSL 1，Fourth Spark 嵌入式 PostgreSQL 16 需要 WSL 2。`,
        fatal: true,
        wslPreflight: meta,
      }
    }
    default:
      return {
        code: "WSL_NOT_INSTALLED",
        message: "无法识别可用的 WSL2 发行版。",
        fatal: true,
        wslPreflight: meta,
      }
  }
}

function createCodeError(code: string, message: string): Error {
  const err = new Error(message)
  ;(err as Error & { code?: string }).code = code
  return err
}

function createEngineError(error: EngineErrorInfo): Error {
  const err = new Error(error.message)
  ;(err as Error & { code?: string; engineError?: EngineErrorInfo }).code = error.code
  ;(err as Error & { code?: string; engineError?: EngineErrorInfo }).engineError = error
  return err
}

function waitWithTimeout(promise: Promise<void>, timeoutMs: number): Promise<boolean> {
  if (timeoutMs <= 0) return Promise.resolve(false)
  return new Promise<boolean>((resolvePromise) => {
    let done = false
    const timer = setTimeout(() => {
      if (!done) {
        done = true
        resolvePromise(false)
      }
    }, timeoutMs)

    promise.then(
      () => {
        if (!done) {
          done = true
          clearTimeout(timer)
          resolvePromise(true)
        }
      },
      () => {
        if (!done) {
          done = true
          clearTimeout(timer)
          resolvePromise(true)
        }
      },
    )
  })
}
