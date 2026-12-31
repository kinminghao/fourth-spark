import type { DesktopPublicConfig, EngineBootPhase, EngineMode, EngineStatusSnapshot } from "../shared/engine-types"
import type { FourthSparkDesktopApi } from "../shared/ipc-channels"

declare global {
  interface Window {
    fourthSparkDesktop?: FourthSparkDesktopApi
  }
}

interface PhaseStepDef {
  id: EngineBootPhase
  label: string
}

const LOCAL_PHASES: PhaseStepDef[] = [
  { id: "pg_download", label: "准备嵌入式 PostgreSQL 16 运行时" },
  { id: "pg_init", label: "初始化本地数据库目录" },
  { id: "pg_start", label: "启动嵌入式 PostgreSQL 16" },
  { id: "migrate", label: "应用数据库迁移" },
  { id: "http_start", label: "启动 Fourth Spark 本地服务" },
]

const REMOTE_PHASES: PhaseStepDef[] = [{ id: "connecting", label: "连接并校验远程 Fourth Spark 服务" }]

const WSL_PHASES: PhaseStepDef[] = [
  { id: "wsl_check", label: "检测 Windows WSL2 环境" },
  { id: "wsl_sync", label: "同步 WSL 内核引擎二进制" },
  ...LOCAL_PHASES,
]

const MIGRATION_PHASES: PhaseStepDef[] = [
  { id: "db_migrating", label: "从旧版 Docker 容器导出并升级数据" },
  { id: "pg_start", label: "重新启动嵌入式 PostgreSQL 16" },
  { id: "http_start", label: "重启并恢复 Fourth Spark 工作台" },
]

interface DiagnosticHint {
  title: string
  advice: string
  guideUrl?: string
}

const ERROR_DIAGNOSTICS: Record<string, DiagnosticHint> = {
  MISSING_DEPENDENCY: {
    title: "缺少必需依赖（git）",
    advice: "未检测到 git 命令。macOS 请在终端运行 xcode-select --install 安装命令行工具，Linux 请安装 git 后重试。",
    guideUrl: "https://git-scm.com/downloads",
  },
  INSTANCE_LOCKED: {
    title: "已有本地 Fourth Spark 实例正在运行",
    advice: "检测到另一个本地 Fourth Spark 实例正在使用当前数据目录。您可以直接连接到该实例，或切换到远程服务器。",
  },
  DOWNLOAD_FAILED: {
    title: "嵌入式 PostgreSQL 下载失败",
    advice:
      "无法下载嵌入式 PostgreSQL 16 运行时。请检查网络或代理设置，或配置环境变量 FOURTH_SPARK_PG_MIRROR / 切换到远程服务器。",
  },
  CHECKSUM_MISMATCH: {
    title: "嵌入式 PostgreSQL 校验失败",
    advice: "下载的 PostgreSQL 压缩包 SHA-256 校验未通过，已自动中止以保证安全。请重试或检查网络镜像配置。",
  },
  BINARY_INCOMPATIBLE: {
    title: "系统环境不兼容内置 PostgreSQL",
    advice:
      "当前系统的 glibc 或操作系统版本与内置 PostgreSQL 二进制不兼容。可设置 FOURTH_SPARK_PG_BIN_DIR 指向本机 PostgreSQL 16，或使用 DATABASE_URL / 远程模式。",
  },
  INVALID_BIN_DIR: {
    title: "FOURTH_SPARK_PG_BIN_DIR 配置无效",
    advice: "自定义 PostgreSQL 二进制目录无效或缺少必需可执行文件（initdb / postgres / pg_ctl）。",
  },
  DATABASE_DOWNGRADE: {
    title: "检测到数据库版本高于当前应用",
    advice: "为防止数据损坏，已阻止旧版本应用启动较新 Schema 的数据库。请升级 Fourth Spark 到最新版本后重试。",
  },
  ROOT_NOT_ALLOWED: {
    title: "不能以 root 身份启动嵌入式 PostgreSQL",
    advice: "PostgreSQL 禁止以 uid 0 运行。请使用普通用户启动桌面应用，或连接外部 DATABASE_URL / 远程服务器。",
  },
  UNSUPPORTED_PLATFORM: {
    title: "当前平台暂不支持内置嵌入式 PostgreSQL",
    advice: "可通过设置 DATABASE_URL 连接外置 PostgreSQL，或切换到远程服务器模式。",
  },
  PGDATA_LOCKED: {
    title: "数据库目录正被占用",
    advice: "嵌入式 PostgreSQL 数据目录存在锁文件或残留进程。请查看日志并确认没有冲突的 postgres 进程后重试。",
  },
  INITDB_FAILED: {
    title: "数据库初始化失败",
    advice: "初始化本地 PostgreSQL 16 目录失败，请展开下方错误输出或打开日志目录排查权限与磁盘空间。",
  },
  START_TIMEOUT: {
    title: "嵌入式 PostgreSQL 启动超时",
    advice: "本地数据库未能在预期时间内就绪，请检查本机资源占用、防火墙或查看详细日志后重试。",
  },
  START_FAILED: {
    title: "嵌入式 PostgreSQL 启动失败",
    advice: "嵌入式数据库进程异常退出，请查看下方错误输出或打开日志目录排查原因。",
  },
  REMOTE_URL_INVALID: {
    title: "远程服务器地址格式无效",
    advice: "请输入以 http:// 或 https:// 开头的完整 Fourth Spark 服务地址。",
  },
  REMOTE_UNREACHABLE: {
    title: "无法连接到远程服务器",
    advice: "请确认远程地址、端口、TLS 证书及网络（局域网 / Tailscale）连通性，或切回本地托管引擎。",
  },
  SIDECAR_NOT_FOUND: {
    title: "未找到内置引擎二进制",
    advice: "应用包内缺少 fourth-spark 引擎可执行文件，请重新安装 Fourth Spark 桌面版。",
  },
  SIDECAR_EXITED_UNEXPECTEDLY: {
    title: "本地引擎异常退出",
    advice: "本地 fourth-spark 进程意外终止。请展开错误输出或打开日志目录排查问题，也可一键重试。",
  },
  WSL_NOT_INSTALLED: {
    title: "需要启用 Windows WSL2",
    advice:
      "Fourth Spark Windows 版通过 WSL2 运行 Linux 内核与嵌入式 PostgreSQL 16。点击下方一键安装 WSL2 与 Ubuntu，或直接连接远程 Fourth Spark 服务器。",
    guideUrl: "https://learn.microsoft.com/windows/wsl/install",
  },
  WSL_NO_DISTRO: {
    title: "尚未安装可用的 WSL2 发行版",
    advice:
      "WSL2 已就绪，但未找到可用的 Linux 用户发行版（已自动忽略 docker-desktop 等容器系统发行版）。可一键安装 Ubuntu 24.04，或切换到远程服务器模式。",
    guideUrl: "https://learn.microsoft.com/windows/wsl/install",
  },
  WSL_VERSION_1_ONLY: {
    title: "检测到发行版仅运行在 WSL 1",
    advice:
      "Fourth Spark 嵌入式 PostgreSQL 16 需要完整 Linux 内核（WSL 2）。请点击下方一键升级现有发行版到 WSL 2，或使用管理员终端运行升级命令后重新检测。",
    guideUrl: "https://learn.microsoft.com/windows/wsl/basic-commands#set-wsl-version-to-1-or-2",
  },
  WSL_ARCH_UNSUPPORTED: {
    title: "WSL 发行版架构暂不受支持",
    advice:
      "当前 Windows 安装包内置 x64 Linux 引擎，暂不支持当前 WSL 发行版的 CPU 架构。请切换到 x64 WSL2 发行版，或连接远程服务器。",
  },
  WSL_NETWORK_UNREACHABLE: {
    title: "Windows 宿主无法访问 WSL2 引擎端口",
    advice:
      "WSL2 内核已启动，但 127.0.0.1 与 eth0 虚拟网卡均不可达。请检查防火墙/VPN 分流或在 %USERPROFILE%\\.wslconfig 中启用 localhostForwarding=true / networkingMode=mirrored。",
  },
  WSL_SYNC_FAILED: {
    title: "同步引擎二进制到 WSL2 失败",
    advice: "无法将内置 fourth-spark 引擎同步到 WSL2 文件系统。请检查 WSL 磁盘剩余空间与 sha256sum 工具后重试。",
  },
  DOCKER_UNAVAILABLE: {
    title: "无法连接 Docker 服务",
    advice:
      "未检测到可用的 Docker 命令或 Docker Desktop 未启动。请先启动 Docker Desktop 并等待就绪后点击“重试迁移”，或点击“直接启动应用”继续使用。",
  },
  CONTAINER_NOT_FOUND: {
    title: "未找到旧版 Docker 容器或数据卷",
    advice:
      "未找到 fourth-spark-db 容器或 fourth-spark_pgdata 数据卷。请确认旧版容器或数据卷仍存在于本机 Docker 中，或点击“直接启动应用”继续使用。",
  },
  CONTAINER_START_FAILED: {
    title: "无法临时启动旧版 Docker 容器",
    advice:
      "无法临时启动旧版容器或用于导出数据卷的临时 PostgreSQL 16 容器。请检查 Docker Desktop 日志、镜像与容器状态后重试迁移，或直接启动应用。",
  },
  DUMP_FAILED: {
    title: "导出旧版 Docker 数据失败",
    advice:
      "从旧版 Docker 容器导出数据快照时失败。请展开下方错误输出检查数据库状态与磁盘空间后重试迁移，或直接启动应用。",
  },
  RESTORE_FAILED: {
    title: "恢复数据到嵌入式 PostgreSQL 失败",
    advice:
      "将旧版快照恢复到内置 PostgreSQL 16 时发生异常（原有内置库已自动留底备份，原 Docker 数据未被改动）。请查看错误输出或日志排查。",
  },
  MIGRATION_FAILED: {
    title: "自动升级旧版数据库表结构失败",
    advice:
      "旧版数据迁移或自动升级表结构至当前版本时失败（若旧库版本高于当前应用也会触发保护）。请查看错误输出或日志排查后重试。",
  },
  VERIFICATION_FAILED: {
    title: "数据表完整性校验未通过",
    advice: "导入完成后检测到部分旧版数据表缺失，已中止自动切换以保障数据安全。请查看下方错误输出与备份目录排查原因。",
  },
}

const MIGRATION_ERROR_CODES = new Set([
  "DOCKER_UNAVAILABLE",
  "CONTAINER_NOT_FOUND",
  "CONTAINER_START_FAILED",
  "DUMP_FAILED",
  "RESTORE_FAILED",
  "MIGRATION_FAILED",
  "VERIFICATION_FAILED",
])

const WSL_PREFLIGHT_ERROR_CODES = new Set(["WSL_NOT_INSTALLED", "WSL_NO_DISTRO", "WSL_VERSION_1_ONLY"])
const SAFE_WSL_DISTRO_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

const MODE_LABELS: Record<EngineMode, string> = {
  local: "本地托管引擎",
  remote: "远程服务器模式",
  wsl: "Windows WSL2 模式",
}

function getEl<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id)
  if (!el) throw new Error(`Missing boot UI element: #${id}`)
  return el as T
}

function getPhasesForMode(mode: EngineMode): PhaseStepDef[] {
  if (mode === "remote") return REMOTE_PHASES
  if (mode === "wsl") return WSL_PHASES
  return LOCAL_PHASES
}

function initBootPage(): void {
  const api = window.fourthSparkDesktop
  if (!api) return

  const versionEl = getEl<HTMLSpanElement>("app-version")
  const modePillEl = getEl<HTMLSpanElement>("mode-pill")

  const bootView = getEl<HTMLElement>("boot-view")
  const bootHeadline = getEl<HTMLDivElement>("boot-headline")
  const bootMessage = getEl<HTMLDivElement>("boot-message")
  const pgProgressBox = getEl<HTMLDivElement>("pg-progress-box")
  const pgProgressLabel = getEl<HTMLSpanElement>("pg-progress-label")
  const pgProgressPct = getEl<HTMLSpanElement>("pg-progress-pct")
  const pgProgressBar = getEl<HTMLDivElement>("pg-progress-bar")
  const pgProgressHint = getEl<HTMLParagraphElement>("pg-progress-hint")
  const phaseList = getEl<HTMLOListElement>("phase-list")
  const bootOpenRemoteBtn = getEl<HTMLButtonElement>("boot-open-remote-btn")
  const bootOpenLogsBtn = getEl<HTMLButtonElement>("boot-open-logs-btn")

  const errorView = getEl<HTMLElement>("error-view")
  const errorTitle = getEl<HTMLHeadingElement>("error-title")
  const errorCode = getEl<HTMLElement>("error-code")
  const errorAdvice = getEl<HTMLParagraphElement>("error-advice")
  const errorRawMessage = getEl<HTMLParagraphElement>("error-raw-message")
  const wslWizardBox = getEl<HTMLDivElement>("wsl-wizard-box")
  const wslDetectedList = getEl<HTMLParagraphElement>("wsl-detected-list")
  const wslCommandBlock = getEl<HTMLDivElement>("wsl-command-block")
  const wslCommandText = getEl<HTMLElement>("wsl-command-text")
  const wslCopyCmdBtn = getEl<HTMLButtonElement>("wsl-copy-cmd-btn")
  const wslActionBtn = getEl<HTMLButtonElement>("wsl-action-btn")
  const wslActionFeedback = getEl<HTMLParagraphElement>("wsl-action-feedback")
  const retryMigrateBtn = getEl<HTMLButtonElement>("retry-migrate-btn")
  const retryBtn = getEl<HTMLButtonElement>("retry-btn")
  const attachExistingBtn = getEl<HTMLButtonElement>("attach-existing-btn")
  const switchRemoteBtn = getEl<HTMLButtonElement>("switch-remote-btn")
  const switchLocalBtn = getEl<HTMLButtonElement>("switch-local-btn")
  const errorOpenLogsBtn = getEl<HTMLButtonElement>("error-open-logs-btn")
  const copyDiagnosticsBtn = getEl<HTMLButtonElement>("copy-diagnostics-btn")
  const openGuideBtn = getEl<HTMLButtonElement>("open-guide-btn")
  const stderrDetails = getEl<HTMLDetailsElement>("stderr-details")
  const stderrOutput = getEl<HTMLPreElement>("stderr-output")

  const remoteView = getEl<HTMLElement>("remote-view")
  const remoteForm = getEl<HTMLFormElement>("remote-form")
  const remoteUrlInput = getEl<HTMLInputElement>("remote-url-input")
  const remoteFormError = getEl<HTMLDivElement>("remote-form-error")
  const remoteConnectBtn = getEl<HTMLButtonElement>("remote-connect-btn")
  const remoteBackLocalBtn = getEl<HTMLButtonElement>("remote-back-local-btn")
  const remoteCancelBtn = getEl<HTMLButtonElement>("remote-cancel-btn")

  const isWin = api.platform === "win32"
  versionEl.textContent = `v${api.appVersion}`
  if (isWin) {
    remoteBackLocalBtn.textContent = "使用 WSL2 托管引擎"
    switchLocalBtn.textContent = "切回 WSL2 托管引擎"
  }

  const params = new URLSearchParams(window.location.search)
  const initialView = params.get("view")
  const loadErrorParam = params.get("loadError")

  let showRemotePanel = initialView === "remote"
  let currentGuideUrl: string | null = null
  let currentWslCommand: string | null = null
  let currentWslAction: { kind: "install"; distro: string } | { kind: "upgrade"; distro: string } | null = null
  let latestSnapshot: EngineStatusSnapshot | null = null
  let currentConfig: DesktopPublicConfig | null = null

  const showOnly = (active: "boot" | "error" | "remote") => {
    bootView.classList.toggle("hidden", active !== "boot")
    errorView.classList.toggle("hidden", active !== "error")
    remoteView.classList.toggle("hidden", active !== "remote")
  }

  const renderPhases = (mode: EngineMode, activePhase?: EngineBootPhase) => {
    const steps = activePhase === "db_migrating" ? MIGRATION_PHASES : getPhasesForMode(mode)
    const activeIndex = activePhase ? steps.findIndex((s) => s.id === activePhase) : -1

    phaseList.textContent = ""
    steps.forEach((step, idx) => {
      const li = document.createElement("li")
      li.className = "phase-item"
      if (activeIndex !== -1) {
        if (idx < activeIndex) li.classList.add("is-done")
        else if (idx === activeIndex) li.classList.add("is-active")
      } else if (idx === 0) {
        li.classList.add("is-active")
      }

      const dot = document.createElement("span")
      dot.className = "phase-dot"
      dot.setAttribute("aria-hidden", "true")

      const label = document.createElement("span")
      label.textContent = step.label

      li.append(dot, label)
      phaseList.appendChild(li)
    })
  }

  const renderSnapshot = (snapshot: EngineStatusSnapshot) => {
    latestSnapshot = snapshot
    modePillEl.textContent = MODE_LABELS[snapshot.mode] ?? snapshot.mode
    bootOpenLogsBtn.classList.toggle("hidden", !snapshot.capabilities.canOpenLocalLogs)

    if (showRemotePanel) {
      remoteCancelBtn.classList.toggle("hidden", !snapshot.ready)
      showOnly("remote")
      return
    }

    if (snapshot.state === "error" && snapshot.error) {
      const err = snapshot.error
      const hint = ERROR_DIAGNOSTICS[err.code] ?? {
        title: "启动遇到异常",
        advice: "请查看下方错误详情或打开日志目录排查问题，也可重试或切换到远程服务器模式。",
      }

      errorTitle.textContent = hint.title
      errorCode.textContent = err.code
      errorAdvice.textContent = hint.advice
      errorRawMessage.textContent = err.message

      const canAttach = Boolean(err.code === "INSTANCE_LOCKED" && err.existingInstanceUrl)
      attachExistingBtn.classList.toggle("hidden", !canAttach)
      if (canAttach && err.existingInstanceUrl) {
        const instanceLabel = snapshot.mode === "wsl" ? "WSL" : "本地"
        attachExistingBtn.textContent = `直接连接到运行中的${instanceLabel}实例 (${err.existingInstanceUrl})`
      }

      const isWslPreflight = WSL_PREFLIGHT_ERROR_CODES.has(err.code)
      const isMigrationError = MIGRATION_ERROR_CODES.has(err.code)
      retryMigrateBtn.classList.toggle("hidden", !(isMigrationError && snapshot.capabilities.canMigrateFromDocker))
      if (isMigrationError) {
        retryBtn.textContent = "直接启动应用"
        retryBtn.className = "btn btn-secondary"
      } else {
        retryBtn.textContent = isWslPreflight ? "重新检测 WSL2" : "重试启动"
        retryBtn.className = "btn btn-primary"
      }
      retryBtn.classList.toggle("hidden", !snapshot.capabilities.canRestart)
      switchLocalBtn.classList.toggle("hidden", snapshot.mode !== "remote")
      errorOpenLogsBtn.classList.toggle("hidden", !snapshot.capabilities.canOpenLocalLogs || isWslPreflight)

      // Render WSL preflight guided wizard when applicable (pure textContent only)
      currentWslCommand = null
      currentWslAction = null
      wslActionFeedback.classList.add("hidden")
      wslActionFeedback.textContent = ""

      if (isWslPreflight) {
        const meta = err.wslPreflight
        wslWizardBox.classList.remove("hidden")

        if (err.code === "WSL_VERSION_1_ONLY" && meta?.wsl1Distros && meta.wsl1Distros.length > 0) {
          wslDetectedList.textContent = `已检测到的 WSL 1 发行版：${meta.wsl1Distros.join("、")}`
          wslDetectedList.classList.remove("hidden")
        } else {
          wslDetectedList.classList.add("hidden")
          wslDetectedList.textContent = ""
        }

        const cmd =
          meta?.recommendedCommand ??
          (err.code === "WSL_NO_DISTRO"
            ? "wsl --install -d Ubuntu-24.04"
            : err.code === "WSL_NOT_INSTALLED"
              ? "wsl --install -d Ubuntu"
              : null)

        if (cmd) {
          currentWslCommand = cmd
          wslCommandText.textContent = cmd
          wslCommandBlock.classList.remove("hidden")
        } else {
          wslCommandBlock.classList.add("hidden")
          wslCommandText.textContent = ""
        }

        if (
          err.code === "WSL_NOT_INSTALLED" &&
          meta?.reason !== "virtualization_disabled" &&
          meta?.reason !== "kernel_update_required"
        ) {
          currentWslAction = { kind: "install", distro: "Ubuntu" }
          wslActionBtn.textContent = "一键安装 WSL2 + Ubuntu"
          wslActionBtn.disabled = false
          wslActionBtn.classList.remove("hidden")
        } else if (err.code === "WSL_NO_DISTRO") {
          currentWslAction = { kind: "install", distro: "Ubuntu-24.04" }
          wslActionBtn.textContent = "一键安装 Ubuntu 24.04"
          wslActionBtn.disabled = false
          wslActionBtn.classList.remove("hidden")
        } else if (err.code === "WSL_VERSION_1_ONLY") {
          const targetWsl1 = meta?.wsl1Distros?.find((name) => SAFE_WSL_DISTRO_NAME_RE.test(name))
          if (targetWsl1) {
            currentWslAction = { kind: "upgrade", distro: targetWsl1 }
            wslActionBtn.textContent = `一键在管理员终端升级 ${targetWsl1} 到 WSL2`
            wslActionBtn.disabled = false
            wslActionBtn.classList.remove("hidden")
          } else {
            wslActionBtn.classList.add("hidden")
          }
        } else {
          wslActionBtn.classList.add("hidden")
        }
      } else {
        wslWizardBox.classList.add("hidden")
      }

      currentGuideUrl = hint.guideUrl ?? null
      openGuideBtn.classList.toggle("hidden", !currentGuideUrl)

      if (err.stderrTail && err.stderrTail.length > 0) {
        stderrOutput.textContent = err.stderrTail.join("\n")
        stderrDetails.classList.remove("hidden")
      } else {
        stderrDetails.classList.add("hidden")
      }

      showOnly("error")
      return
    }

    if (loadErrorParam && snapshot.state === "ready") {
      errorTitle.textContent = "界面加载失败"
      errorCode.textContent = "LOAD_FAILED"
      errorAdvice.textContent = "后端服务已就绪，但加载 Web 页面时出现异常。请点击重试或切换模式。"
      errorRawMessage.textContent = loadErrorParam
      wslWizardBox.classList.add("hidden")
      retryMigrateBtn.classList.add("hidden")
      attachExistingBtn.classList.add("hidden")
      retryBtn.textContent = "重试启动"
      retryBtn.className = "btn btn-primary"
      retryBtn.classList.toggle("hidden", !snapshot.capabilities.canRestart)
      switchLocalBtn.classList.toggle("hidden", snapshot.mode !== "remote")
      errorOpenLogsBtn.classList.toggle("hidden", !snapshot.capabilities.canOpenLocalLogs)
      openGuideBtn.classList.add("hidden")
      stderrDetails.classList.add("hidden")
      showOnly("error")
      return
    }

    showOnly("boot")

    if (snapshot.phase === "db_migrating") {
      bootHeadline.textContent = "正在从旧版 Docker 迁移数据..."
    } else if (snapshot.mode === "remote") {
      bootHeadline.textContent = "正在连接远程服务器..."
    } else if (snapshot.state === "ready") {
      bootHeadline.textContent = "服务已就绪，正在进入工作台..."
    } else if (snapshot.mode === "wsl") {
      bootHeadline.textContent = "正在启动 Fourth Spark (WSL2)..."
    } else {
      bootHeadline.textContent = "正在启动 Fourth Spark..."
    }

    bootMessage.textContent = snapshot.message || "正在初始化运行环境..."

    if (snapshot.capabilities.supportsPgProgress && snapshot.phase === "pg_download") {
      const pct = snapshot.progress !== undefined ? Math.max(0, Math.min(100, snapshot.progress)) : 0
      pgProgressBox.classList.remove("hidden")
      pgProgressLabel.textContent = "下载并校验嵌入式 PostgreSQL 16"
      pgProgressHint.textContent = "首次启动需下载并校验嵌入式 PostgreSQL 16（约 1–3 分钟），完成后后续秒启。"
      pgProgressPct.textContent = `${pct}%`
      pgProgressBar.style.width = `${pct}%`
      const track = pgProgressBar.parentElement
      track?.setAttribute("aria-valuenow", String(pct))
    } else if (snapshot.phase === "wsl_sync" && snapshot.progress !== undefined) {
      const pct = Math.max(0, Math.min(100, snapshot.progress))
      pgProgressBox.classList.remove("hidden")
      pgProgressLabel.textContent = "同步内核引擎到 WSL2"
      pgProgressHint.textContent = "正在通过安全流式管道写入并校验 SHA-256，仅在版本变更时同步一次。"
      pgProgressPct.textContent = `${pct}%`
      pgProgressBar.style.width = `${pct}%`
      const track = pgProgressBar.parentElement
      track?.setAttribute("aria-valuenow", String(pct))
    } else {
      pgProgressBox.classList.add("hidden")
    }

    renderPhases(snapshot.mode, snapshot.phase)
  }

  const openRemoteView = () => {
    showRemotePanel = true
    remoteFormError.classList.add("hidden")
    if (currentConfig?.remoteUrl && !remoteUrlInput.value) {
      remoteUrlInput.value = currentConfig.remoteUrl
    }
    if (latestSnapshot) {
      renderSnapshot(latestSnapshot)
    } else {
      showOnly("remote")
    }
    remoteUrlInput.focus()
  }

  bootOpenRemoteBtn.addEventListener("click", openRemoteView)
  switchRemoteBtn.addEventListener("click", openRemoteView)

  bootOpenLogsBtn.addEventListener("click", () => {
    void api.openLogs()
  })
  errorOpenLogsBtn.addEventListener("click", () => {
    void api.openLogs()
  })

  copyDiagnosticsBtn.addEventListener("click", async () => {
    await api.copyDiagnostics()
    const orig = copyDiagnosticsBtn.textContent
    copyDiagnosticsBtn.textContent = "已复制诊断信息"
    setTimeout(() => {
      copyDiagnosticsBtn.textContent = orig
    }, 2000)
  })

  openGuideBtn.addEventListener("click", () => {
    if (currentGuideUrl) {
      void api.openExternal(currentGuideUrl)
    }
  })

  wslCopyCmdBtn.addEventListener("click", async () => {
    if (!currentWslCommand) return
    try {
      await navigator.clipboard.writeText(currentWslCommand)
      const orig = wslCopyCmdBtn.textContent
      wslCopyCmdBtn.textContent = "已复制"
      setTimeout(() => {
        wslCopyCmdBtn.textContent = orig
      }, 2000)
    } catch {
      wslActionFeedback.textContent = "无法写入剪贴板，请手动选中上方命令复制。"
      wslActionFeedback.classList.remove("hidden")
    }
  })

  wslActionBtn.addEventListener("click", async () => {
    if (!currentWslAction) return
    wslActionBtn.disabled = true
    wslActionFeedback.classList.remove("hidden")
    wslActionFeedback.textContent = "正在请求管理员权限并打开 WSL 操作窗口..."
    try {
      const res =
        currentWslAction.kind === "install"
          ? await api.installWsl({ distro: currentWslAction.distro })
          : await api.upgradeWslDistro(currentWslAction.distro)
      if (res.launched) {
        wslActionFeedback.textContent =
          "已在管理员窗口启动操作。请按终端提示完成安装/升级（首次安装 WSL2 可能需要重启电脑），完成后点击“重新检测 WSL2”。"
      } else {
        wslActionFeedback.textContent = `无法启动管理员窗口：${res.error ?? "未知错误"}。请复制上方命令在管理员 PowerShell 中手动执行。`
      }
    } catch (err) {
      wslActionFeedback.textContent = `启动失败：${err instanceof Error ? err.message : String(err)}`
    } finally {
      wslActionBtn.disabled = false
    }
  })

  retryMigrateBtn.addEventListener("click", () => {
    showRemotePanel = false
    showOnly("boot")
    bootHeadline.textContent = "正在从旧版 Docker 迁移数据..."
    bootMessage.textContent = "正在重新尝试导出并迁移旧版数据..."
    void api.migrateFromDocker().catch(() => undefined)
  })

  retryBtn.addEventListener("click", () => {
    showRemotePanel = false
    showOnly("boot")
    bootHeadline.textContent = isWin ? "正在重新检测 WSL2 并启动..." : "正在重试启动..."
    void api.restartEngine().catch(() => undefined)
  })

  attachExistingBtn.addEventListener("click", () => {
    showRemotePanel = false
    showOnly("boot")
    const isWslMode = latestSnapshot?.mode === "wsl" || isWin
    bootHeadline.textContent = isWslMode ? "正在连接 WSL 运行中的实例..." : "正在连接本地运行中的实例..."
    const call = isWslMode
      ? api.switchToWslMode({ attachIfRunning: true })
      : api.switchToLocalMode({ attachIfRunning: true })
    void call.catch(() => undefined)
  })

  const handleSwitchLocal = () => {
    showRemotePanel = false
    showOnly("boot")
    bootHeadline.textContent = isWin ? "正在切换至 WSL2 托管引擎..." : "正在切换至本地托管引擎..."
    const call = isWin ? api.switchToWslMode() : api.switchToLocalMode()
    void call.catch(() => undefined)
  }

  switchLocalBtn.addEventListener("click", handleSwitchLocal)
  remoteBackLocalBtn.addEventListener("click", handleSwitchLocal)

  remoteCancelBtn.addEventListener("click", async () => {
    showRemotePanel = false
    if (latestSnapshot?.ready?.url) {
      const returned = await api.returnToApp().catch(() => false)
      if (!returned && latestSnapshot) {
        renderSnapshot(latestSnapshot)
      }
    } else if (latestSnapshot) {
      renderSnapshot(latestSnapshot)
    }
  })

  remoteForm.addEventListener("submit", async (event) => {
    event.preventDefault()
    const raw = remoteUrlInput.value.trim()
    if (!raw.startsWith("http://") && !raw.startsWith("https://")) {
      remoteFormError.textContent = "请输入以 http:// 或 https:// 开头的有效地址"
      remoteFormError.classList.remove("hidden")
      return
    }
    remoteFormError.classList.add("hidden")
    remoteConnectBtn.disabled = true
    showRemotePanel = false
    showOnly("boot")
    bootHeadline.textContent = "正在连接远程服务器..."
    bootMessage.textContent = raw
    const snapshotUpdatedAtBefore = latestSnapshot?.updatedAt ?? 0
    try {
      await api.switchToRemoteMode(raw)
    } catch (err) {
      // P2-2: If main rejected synchronously (e.g. invalid URL) before emitting a new error snapshot,
      // return to the remote form with the validation message instead of stalling on the spinner.
      const gotNewErrorSnapshot =
        latestSnapshot?.state === "error" && (latestSnapshot?.updatedAt ?? 0) > snapshotUpdatedAtBefore
      if (!gotNewErrorSnapshot) {
        showRemotePanel = true
        showOnly("remote")
        remoteFormError.textContent = err instanceof Error ? err.message : String(err)
        remoteFormError.classList.remove("hidden")
      }
    } finally {
      remoteConnectBtn.disabled = false
    }
  })

  api.onEngineStatus((snapshot) => {
    renderSnapshot(snapshot)
  })

  void Promise.all([api.getConfig(), api.getEngineStatus()]).then(([config, status]) => {
    currentConfig = config
    if (config.remoteUrl) {
      remoteUrlInput.value = config.remoteUrl
    }
    renderSnapshot(status)
  })
}

initBootPage()
