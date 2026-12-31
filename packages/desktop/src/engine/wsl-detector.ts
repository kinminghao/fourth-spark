import { execFile, spawn } from "node:child_process"
import { existsSync } from "node:fs"
import type { WslActionResult, WslDistroInfo, WslNotInstalledReason, WslPreflightResult } from "../shared/engine-types"

export const DEFAULT_WSL_DETECT_TIMEOUT_MS = 5_000

/**
 * Strict allowlist pattern for WSL distro names passed to PowerShell / wsl.exe.
 * Requires leading alphanumeric char to block option injection (e.g. "-evil", "--exec")
 * and path traversal / shell metacharacters / control characters.
 */
export const SAFE_WSL_DISTRO_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

function hasControlCharacter(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) {
      return true
    }
  }
  return false
}

export function isValidWslDistroName(distro: string): boolean {
  if (typeof distro !== "string" || distro.length === 0 || distro.length > 128) {
    return false
  }
  if (distro.startsWith("-") || hasControlCharacter(distro)) {
    return false
  }
  return SAFE_WSL_DISTRO_NAME_RE.test(distro)
}

/**
 * Validate a WSL distribution name before passing it to `wsl.exe -d <distro>`
 * or PowerShell elevation scripts. Rejects empty strings, leading hyphens
 * (option injection like `-u` / `--exec`), control characters, and unsafe chars.
 */
export function assertValidWslDistroName(distro: string): string {
  if (!isValidWslDistroName(distro)) {
    const sanitizedPreview = String(distro)
      .slice(0, 64)
      .replace(/[^\x20-\x7e]/g, "?")
    throw new Error(`Invalid or unsafe WSL distribution name: "${sanitizedPreview}"`)
  }
  return distro
}

export const ALLOWED_INSTALL_DISTROS: ReadonlySet<string> = new Set([
  "Ubuntu",
  "Ubuntu-24.04",
  "Ubuntu-22.04",
  "Debian",
])

// Compile-time static PowerShell scripts: dynamic values are NEVER interpolated
// into -Command; they are passed exclusively via environment variables.
export const PS_ELEVATED_INSTALL_SCRIPT =
  "Start-Process -FilePath 'wsl.exe' -Verb RunAs -ArgumentList @('--install', '-d', $env:FOURTH_SPARK_WSL_DISTRO)"

export const PS_ELEVATED_SET_VERSION_SCRIPT =
  "Start-Process -FilePath 'wsl.exe' -Verb RunAs -ArgumentList @('--set-version', $env:FOURTH_SPARK_WSL_DISTRO, '2')"

const SYSTEM_DISTRO_PATTERNS: RegExp[] = [
  /^docker-desktop(-.+)?$/i,
  /^rancher-desktop(-.+)?$/i,
  /^podman-machine(-.+)?$/i,
  /^orbstack$/i,
  /^colima(-.+)?$/i,
  /^lima-.+$/i,
]

const VIRTUALIZATION_DISABLED_RE =
  /0x80370102|HCS_E_HYPERV_NOT_INSTALLED|Virtual Machine Platform|虚拟机平台|enable virtualization in the BIOS|BIOS.*virtualization/i

const KERNEL_UPDATE_REQUIRED_RE = /0x800701bc|WSL 2 requires an update to its kernel|内核组件更新/i

const NO_INSTALLED_DISTROS_RE =
  /has no installed distributions|no installed distributions|没有已安装的分发|没有安装的分发|インストールされているディストリビューションはありません/i

const FEATURE_DISABLED_RE =
  /Windows Subsystem for Linux is not installed|not installed|未安装|optional component|可选组件|unrecognized|invalid command line option|无效的命令行选项|0x8007019e|WslRegisterDistribution/i

export interface WslExecResult {
  stdout: Buffer | string
  stderr: Buffer | string
  exitCode: number | null
  errorCode?: string
  errorMessage?: string
}

export type ExecWslFn = (args: string[], timeoutMs: number) => Promise<WslExecResult>

export interface DetectWslOptions {
  configuredDistro?: string | null
  env?: Record<string, string | undefined>
  platform?: NodeJS.Platform
  timeoutMs?: number
  execWslFn?: ExecWslFn
}

export interface PowerShellInvocation {
  command: string
  args: string[]
  envOverrides: Record<string, string>
  displayCommand: string
}

export function resolveWslExecutablePath(
  env: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform === "win32") {
    const systemRoot = env.SystemRoot?.trim() || env.SYSTEMROOT?.trim() || "C:\\Windows"
    const candidate = `${systemRoot}\\System32\\wsl.exe`
    if (existsSync(candidate)) {
      return candidate
    }
  }
  return "wsl.exe"
}

export function resolvePowerShellExecutablePath(
  env: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform === "win32") {
    const systemRoot = env.SystemRoot?.trim() || env.SYSTEMROOT?.trim() || "C:\\Windows"
    const candidate = `${systemRoot}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`
    if (existsSync(candidate)) {
      return candidate
    }
  }
  return "powershell.exe"
}

/**
 * Decode raw output from `wsl.exe`, handling UTF-16LE BOM, UTF-16BE BOM,
 * UTF-8 BOM, BOM-less UTF-16LE (including mixed CJK + ASCII localized Windows),
 * and standard UTF-8. Strips BOM/NUL and normalizes line endings to `\n`.
 */
export function decodeWslOutput(buf: Buffer | Uint8Array): string {
  if (!buf || buf.length === 0) return ""
  const buffer = Buffer.isBuffer(buf) ? buf : Buffer.from(buf)

  let text: string
  // 1. UTF-16LE BOM (FF FE)
  if (buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xfe) {
    text = buffer.subarray(2).toString("utf16le")
  }
  // 2. UTF-16BE BOM (FE FF)
  else if (buffer.length >= 2 && buffer[0] === 0xfe && buffer[1] === 0xff) {
    const bodyLen = buffer.length - 2
    const evenBodyLen = bodyLen - (bodyLen % 2)
    const swapped = Buffer.from(buffer.subarray(2, 2 + evenBodyLen))
    swapped.swap16()
    text = swapped.toString("utf16le")
  }
  // 3. UTF-8 BOM (EF BB BF)
  else if (buffer.length >= 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf) {
    text = buffer.subarray(3).toString("utf-8")
  }
  // 4. BOM-less UTF-16LE heuristic (compatible with English and CJK Windows)
  else if (looksLikeUtf16Le(buffer)) {
    const evenLen = buffer.length - (buffer.length % 2)
    text = buffer.subarray(0, evenLen).toString("utf16le")
  }
  // 5. Default UTF-8
  else {
    text = buffer.toString("utf-8")
  }

  return text
    .replace(/^\uFEFF/, "")
    .replaceAll("\u0000", "")
    .replace(/\r\n?/g, "\n")
}

function looksLikeUtf16Le(buf: Buffer): boolean {
  if (buf.length < 2) return false
  const sampleBytes = Math.min(buf.length, 512)
  const pairs = Math.floor(sampleBytes / 2)
  if (pairs === 0) return false

  let oddNulls = 0
  let evenNulls = 0
  for (let i = 0; i < pairs * 2; i += 2) {
    if (buf[i] === 0x00) evenNulls++
    if (buf[i + 1] === 0x00) oddNulls++
  }

  // Pure ASCII UTF-16LE has ~100% oddNulls; CJK + ASCII ("\r\n", ":", " ", "2", "Ubuntu")
  // still has oddNulls >= 2 with zero evenNulls (or strongly skewed >= 3x).
  if (oddNulls >= 2 && evenNulls === 0) return true
  return oddNulls >= 2 && oddNulls >= evenNulls * 3 && oddNulls / pairs >= 0.1
}

export function isSystemWslDistro(name: string): boolean {
  const trimmed = name.trim()
  if (!trimmed) return true
  return SYSTEM_DISTRO_PATTERNS.some((pattern) => pattern.test(trimmed))
}

/**
 * Parse `wsl.exe -l -v` output without relying on localized header text.
 * Recognizes default `*` marker, distro name, localized state, and version (1 or 2).
 */
export function parseWslListVerbose(rawText: string): WslDistroInfo[] {
  const distros: WslDistroInfo[] = []
  const lines = rawText.replace(/\r\n?/g, "\n").split("\n")

  // Primary: column-aligned output with >= 2 spaces between NAME and STATE
  const primaryRe = /^\s*(\*)?\s*(.+?)\s{2,}(\S+)\s+([12])\s*$/
  // Fallback: very long single-token distro name touching STATE with 1 space (strictly 3 columns)
  const fallbackRe = /^\s*(\*)?\s*([^\s:]+)\s+([^\s:]+)\s+([12])\s*$/

  for (const rawLine of lines) {
    const line = rawLine.trimEnd()
    if (!line.trim()) continue

    const match = primaryRe.exec(line) ?? fallbackRe.exec(line)
    if (!match) continue

    const isDefault = Boolean(match[1])
    const name = match[2].trim()
    const state = match[3].trim()
    const version = Number(match[4]) as 1 | 2

    if (!name || !state || (version !== 1 && version !== 2)) continue
    // Ignore malformed or option-like names (e.g. leading "-" or control chars)
    if (!isValidWslDistroName(name)) continue

    distros.push({
      name,
      state,
      version,
      isDefault,
      isSystem: isSystemWslDistro(name),
    })
  }

  return distros
}

function isRunningState(state: string): boolean {
  const lower = state.trim().toLowerCase()
  return lower === "running" || state.trim() === "正在运行" || state.trim() === "実行中"
}

export function selectTargetWslDistro(
  wsl2Distros: WslDistroInfo[],
  configuredDistro?: string | null,
): { selectedDistro: string | null; fallbackFromMissingDistro?: string } {
  const trimmedConfigured = configuredDistro?.trim() || null
  if (wsl2Distros.length === 0) {
    return {
      selectedDistro: null,
      ...(trimmedConfigured ? { fallbackFromMissingDistro: trimmedConfigured } : {}),
    }
  }

  if (trimmedConfigured) {
    const exactMatch = wsl2Distros.find((d) => d.name === trimmedConfigured)
    if (exactMatch) {
      return { selectedDistro: exactMatch.name }
    }
    const ciMatch = wsl2Distros.find((d) => d.name.toLowerCase() === trimmedConfigured.toLowerCase())
    if (ciMatch) {
      return { selectedDistro: ciMatch.name }
    }
  }

  const chosen =
    wsl2Distros.find((d) => d.isDefault) ?? wsl2Distros.find((d) => isRunningState(d.state)) ?? wsl2Distros[0]

  return {
    selectedDistro: chosen.name,
    ...(trimmedConfigured ? { fallbackFromMissingDistro: trimmedConfigured } : {}),
  }
}

export function createDefaultExecWslFn(
  env: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform,
): ExecWslFn {
  const wslExe = resolveWslExecutablePath(env, platform)
  return (args: string[], timeoutMs: number): Promise<WslExecResult> => {
    return new Promise((resolvePromise) => {
      execFile(
        wslExe,
        args,
        {
          encoding: "buffer",
          timeout: timeoutMs,
          maxBuffer: 4 * 1024 * 1024,
          windowsHide: true,
          env: { ...env, WSL_UTF8: "1" },
        },
        (err, stdout, stderr) => {
          const errObj = err as (NodeJS.ErrnoException & { code?: string | number; killed?: boolean }) | null
          const exitCode =
            errObj === null ? 0 : typeof errObj.code === "number" ? errObj.code : errObj.killed ? -1 : null
          const errorCode = errObj && typeof errObj.code === "string" ? errObj.code : undefined
          resolvePromise({
            stdout: Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout ?? ""),
            stderr: Buffer.isBuffer(stderr) ? stderr : Buffer.from(stderr ?? ""),
            exitCode,
            errorCode,
            errorMessage: errObj?.message,
          })
        },
      )
    })
  }
}

function decodeExecText(res: WslExecResult): string {
  const out = Buffer.isBuffer(res.stdout) ? decodeWslOutput(res.stdout) : res.stdout
  const err = Buffer.isBuffer(res.stderr) ? decodeWslOutput(res.stderr) : res.stderr
  return [out.trim(), err.trim()].filter(Boolean).join("\n")
}

function classifyNotInstalledReason(combinedText: string): WslNotInstalledReason | null {
  if (VIRTUALIZATION_DISABLED_RE.test(combinedText)) {
    return "virtualization_disabled"
  }
  if (KERNEL_UPDATE_REQUIRED_RE.test(combinedText)) {
    return "kernel_update_required"
  }
  if (FEATURE_DISABLED_RE.test(combinedText)) {
    return "feature_disabled"
  }
  return null
}

/**
 * Inspect the host Windows WSL2 environment and classify into one of four
 * preflight states: WSL_NOT_INSTALLED, WSL_NO_DISTRO, WSL_VERSION_1_ONLY, WSL_READY.
 */
export async function detectWslEnvironment(options: DetectWslOptions = {}): Promise<WslPreflightResult> {
  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform
  const timeoutMs = options.timeoutMs ?? DEFAULT_WSL_DETECT_TIMEOUT_MS
  const execWsl = options.execWslFn ?? createDefaultExecWslFn(env, platform)

  const statusRes = await execWsl(["--status"], timeoutMs)
  if (statusRes.errorCode === "ENOENT") {
    return {
      code: "WSL_NOT_INSTALLED",
      reason: "missing_binary",
      selectedDistro: null,
      allDistros: [],
      userDistros: [],
      wsl2Distros: [],
      wsl1Distros: [],
      recommendedCommand: "wsl --install -d Ubuntu",
      rawStatusOutput: statusRes.errorMessage ?? "wsl.exe not found (ENOENT)",
    }
  }

  const rawStatusOutput = decodeExecText(statusRes)
  if (VIRTUALIZATION_DISABLED_RE.test(rawStatusOutput)) {
    return {
      code: "WSL_NOT_INSTALLED",
      reason: "virtualization_disabled",
      selectedDistro: null,
      allDistros: [],
      userDistros: [],
      wsl2Distros: [],
      wsl1Distros: [],
      recommendedCommand: "wsl --install -d Ubuntu",
      rawStatusOutput,
    }
  }
  if (KERNEL_UPDATE_REQUIRED_RE.test(rawStatusOutput)) {
    return {
      code: "WSL_NOT_INSTALLED",
      reason: "kernel_update_required",
      selectedDistro: null,
      allDistros: [],
      userDistros: [],
      wsl2Distros: [],
      wsl1Distros: [],
      recommendedCommand: "wsl --update",
      rawStatusOutput,
    }
  }

  const listRes = await execWsl(["-l", "-v"], timeoutMs)
  if (listRes.errorCode === "ENOENT") {
    return {
      code: "WSL_NOT_INSTALLED",
      reason: "missing_binary",
      selectedDistro: null,
      allDistros: [],
      userDistros: [],
      wsl2Distros: [],
      wsl1Distros: [],
      recommendedCommand: "wsl --install -d Ubuntu",
      rawStatusOutput,
      rawListOutput: listRes.errorMessage ?? "wsl.exe not found (ENOENT)",
    }
  }

  const rawListOutput = decodeExecText(listRes)
  const combinedOutput = [rawStatusOutput, rawListOutput].filter(Boolean).join("\n")

  if (VIRTUALIZATION_DISABLED_RE.test(combinedOutput)) {
    return {
      code: "WSL_NOT_INSTALLED",
      reason: "virtualization_disabled",
      selectedDistro: null,
      allDistros: [],
      userDistros: [],
      wsl2Distros: [],
      wsl1Distros: [],
      recommendedCommand: "wsl --install -d Ubuntu",
      rawStatusOutput,
      rawListOutput,
    }
  }
  if (KERNEL_UPDATE_REQUIRED_RE.test(combinedOutput)) {
    return {
      code: "WSL_NOT_INSTALLED",
      reason: "kernel_update_required",
      selectedDistro: null,
      allDistros: [],
      userDistros: [],
      wsl2Distros: [],
      wsl1Distros: [],
      recommendedCommand: "wsl --update",
      rawStatusOutput,
      rawListOutput,
    }
  }

  const allDistros = parseWslListVerbose(rawListOutput)
  const userDistros = allDistros.filter((d) => !d.isSystem)
  const wsl2Distros = userDistros.filter((d) => d.version === 2)
  const wsl1Distros = userDistros.filter((d) => d.version === 1)

  if (allDistros.length === 0) {
    // Distinguish "WSL is installed, no distros" from "WSL stub / feature disabled"
    const explicitlyNoDistros = NO_INSTALLED_DISTROS_RE.test(combinedOutput)
    if (!explicitlyNoDistros) {
      const reason = classifyNotInstalledReason(combinedOutput)
      if (reason && statusRes.exitCode !== 0) {
        return {
          code: "WSL_NOT_INSTALLED",
          reason,
          selectedDistro: null,
          allDistros,
          userDistros,
          wsl2Distros,
          wsl1Distros,
          recommendedCommand: reason === "kernel_update_required" ? "wsl --update" : "wsl --install -d Ubuntu",
          rawStatusOutput,
          rawListOutput,
        }
      }
      if (statusRes.exitCode !== 0 && listRes.exitCode !== 0) {
        return {
          code: "WSL_NOT_INSTALLED",
          reason: reason ?? "unknown_error",
          selectedDistro: null,
          allDistros,
          userDistros,
          wsl2Distros,
          wsl1Distros,
          recommendedCommand: "wsl --install -d Ubuntu",
          rawStatusOutput,
          rawListOutput,
        }
      }
    }

    return {
      code: "WSL_NO_DISTRO",
      selectedDistro: null,
      allDistros,
      userDistros,
      wsl2Distros,
      wsl1Distros,
      recommendedCommand: "wsl --install -d Ubuntu-24.04",
      rawStatusOutput,
      rawListOutput,
    }
  }

  if (userDistros.length === 0) {
    // Only infrastructure distros (e.g. docker-desktop / rancher-desktop) exist
    return {
      code: "WSL_NO_DISTRO",
      selectedDistro: null,
      allDistros,
      userDistros,
      wsl2Distros,
      wsl1Distros,
      recommendedCommand: "wsl --install -d Ubuntu-24.04",
      rawStatusOutput,
      rawListOutput,
    }
  }

  if (wsl2Distros.length === 0) {
    const targetWsl1 = wsl1Distros.find((d) => d.isDefault) ?? wsl1Distros[0]
    const recommendedCommand = targetWsl1
      ? SAFE_WSL_DISTRO_NAME_RE.test(targetWsl1.name)
        ? `wsl --set-version ${targetWsl1.name} 2`
        : `wsl --set-version "${targetWsl1.name.replaceAll('"', '\\"')}" 2`
      : "wsl --set-default-version 2"

    return {
      code: "WSL_VERSION_1_ONLY",
      selectedDistro: null,
      allDistros,
      userDistros,
      wsl2Distros,
      wsl1Distros,
      recommendedCommand,
      rawStatusOutput,
      rawListOutput,
    }
  }

  const selection = selectTargetWslDistro(wsl2Distros, options.configuredDistro)
  return {
    code: "WSL_READY",
    selectedDistro: selection.selectedDistro,
    allDistros,
    userDistros,
    wsl2Distros,
    wsl1Distros,
    rawStatusOutput,
    rawListOutput,
    ...(selection.fallbackFromMissingDistro ? { fallbackFromMissingDistro: selection.fallbackFromMissingDistro } : {}),
  }
}

/**
 * Construct zero-injection PowerShell UAC elevation args for `wsl --install -d <distro>`.
 */
export function buildWslInstallPowerShellArgs(
  distro: string,
  options?: { env?: Record<string, string | undefined>; platform?: NodeJS.Platform },
): PowerShellInvocation {
  assertValidWslDistroName(distro)
  if (!ALLOWED_INSTALL_DISTROS.has(distro)) {
    throw new Error(`Unsupported or unsafe WSL distro for installation: ${distro}`)
  }

  return {
    command: resolvePowerShellExecutablePath(options?.env, options?.platform),
    args: ["-NoProfile", "-NonInteractive", "-Command", PS_ELEVATED_INSTALL_SCRIPT],
    envOverrides: { FOURTH_SPARK_WSL_DISTRO: distro },
    displayCommand: `wsl --install -d ${distro}`,
  }
}

/**
 * Construct zero-injection PowerShell UAC elevation args for `wsl --set-version <distro> 2`.
 * When `allowedWsl1Distros` is provided, additionally verifies `distro` belongs to that list.
 */
export function buildWslUpgradePowerShellArgs(
  distro: string,
  options?: {
    allowedWsl1Distros?: string[]
    env?: Record<string, string | undefined>
    platform?: NodeJS.Platform
  },
): PowerShellInvocation {
  assertValidWslDistroName(distro)
  if (options?.allowedWsl1Distros && !options.allowedWsl1Distros.includes(distro)) {
    throw new Error(`WSL distro "${distro}" is not in the detected WSL1 distribution list`)
  }

  return {
    command: resolvePowerShellExecutablePath(options?.env, options?.platform),
    args: ["-NoProfile", "-NonInteractive", "-Command", PS_ELEVATED_SET_VERSION_SCRIPT],
    envOverrides: { FOURTH_SPARK_WSL_DISTRO: distro },
    displayCommand: `wsl --set-version ${distro} 2`,
  }
}

export function launchElevatedWslCommand(
  invocation: PowerShellInvocation,
  options?: {
    env?: Record<string, string | undefined>
    spawnFn?: typeof spawn
  },
): WslActionResult {
  const spawnFn = options?.spawnFn ?? spawn
  const env = { ...(options?.env ?? process.env), ...invocation.envOverrides }
  try {
    const child = spawnFn(invocation.command, invocation.args, {
      env,
      detached: true,
      stdio: "ignore",
      windowsHide: true,
      shell: false,
    })
    child.on("error", () => {
      // ignore detached launch error after synchronous check
    })
    child.unref()
    return {
      launched: true,
      displayCommand: invocation.displayCommand,
    }
  } catch (err) {
    return {
      launched: false,
      displayCommand: invocation.displayCommand,
      error: err instanceof Error ? err.message : String(err),
    }
  }
}
