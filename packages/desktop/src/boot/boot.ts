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
}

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
  const pgProgressPct = getEl<HTMLSpanElement>("pg-progress-pct")
  const pgProgressBar = getEl<HTMLDivElement>("pg-progress-bar")
  const phaseList = getEl<HTMLOListElement>("phase-list")
  const bootOpenRemoteBtn = getEl<HTMLButtonElement>("boot-open-remote-btn")
  const bootOpenLogsBtn = getEl<HTMLButtonElement>("boot-open-logs-btn")

  const errorView = getEl<HTMLElement>("error-view")
  const errorTitle = getEl<HTMLHeadingElement>("error-title")
  const errorCode = getEl<HTMLElement>("error-code")
  const errorAdvice = getEl<HTMLParagraphElement>("error-advice")
  const errorRawMessage = getEl<HTMLParagraphElement>("error-raw-message")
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

  versionEl.textContent = `v${api.appVersion}`

  const params = new URLSearchParams(window.location.search)
  const initialView = params.get("view")
  const loadErrorParam = params.get("loadError")

  let showRemotePanel = initialView === "remote"
  let currentGuideUrl: string | null = null
  let latestSnapshot: EngineStatusSnapshot | null = null
  let currentConfig: DesktopPublicConfig | null = null

  const showOnly = (active: "boot" | "error" | "remote") => {
    bootView.classList.toggle("hidden", active !== "boot")
    errorView.classList.toggle("hidden", active !== "error")
    remoteView.classList.toggle("hidden", active !== "remote")
  }

  const renderPhases = (mode: EngineMode, activePhase?: EngineBootPhase) => {
    const steps = getPhasesForMode(mode)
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
        attachExistingBtn.textContent = `直接连接到运行中的本地实例 (${err.existingInstanceUrl})`
      }

      retryBtn.classList.toggle("hidden", !snapshot.capabilities.canRestart)
      switchLocalBtn.classList.toggle("hidden", snapshot.mode !== "remote")
      errorOpenLogsBtn.classList.toggle("hidden", !snapshot.capabilities.canOpenLocalLogs)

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
      attachExistingBtn.classList.add("hidden")
      retryBtn.classList.toggle("hidden", !snapshot.capabilities.canRestart)
      switchLocalBtn.classList.toggle("hidden", snapshot.mode !== "remote")
      errorOpenLogsBtn.classList.toggle("hidden", !snapshot.capabilities.canOpenLocalLogs)
      openGuideBtn.classList.add("hidden")
      stderrDetails.classList.add("hidden")
      showOnly("error")
      return
    }

    showOnly("boot")

    if (snapshot.mode === "remote") {
      bootHeadline.textContent = "正在连接远程服务器..."
    } else if (snapshot.state === "ready") {
      bootHeadline.textContent = "服务已就绪，正在进入工作台..."
    } else {
      bootHeadline.textContent = "正在启动 Fourth Spark..."
    }

    bootMessage.textContent = snapshot.message || "正在初始化运行环境..."

    if (snapshot.capabilities.supportsPgProgress && snapshot.phase === "pg_download") {
      const pct = snapshot.progress !== undefined ? Math.max(0, Math.min(100, snapshot.progress)) : 0
      pgProgressBox.classList.remove("hidden")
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

  retryBtn.addEventListener("click", () => {
    showRemotePanel = false
    showOnly("boot")
    bootHeadline.textContent = "正在重试启动..."
    void api.restartEngine().catch(() => undefined)
  })

  attachExistingBtn.addEventListener("click", () => {
    showRemotePanel = false
    showOnly("boot")
    bootHeadline.textContent = "正在连接本地运行中的实例..."
    void api.switchToLocalMode({ attachIfRunning: true }).catch(() => undefined)
  })

  const handleSwitchLocal = () => {
    showRemotePanel = false
    showOnly("boot")
    bootHeadline.textContent = "正在切换至本地托管引擎..."
    void api.switchToLocalMode().catch(() => undefined)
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
