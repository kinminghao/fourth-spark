import { AlertTriangle, Check, Code2, Copy, Eye, Maximize2, X, ZoomIn, ZoomOut } from "lucide-react"
import { Children, type ComponentPropsWithoutRef, isValidElement, type ReactNode, useEffect, useState } from "react"
import { useThemeStore } from "../stores/theme-store"

export type MermaidTheme = "light" | "dark"
export type MermaidRenderer = (code: string, theme: MermaidTheme) => Promise<string>

export const REHYPE_HIGHLIGHT_OPTIONS = {
  plainText: ["mermaid"],
}

let mermaidSeq = 0
let mermaidModulePromise: Promise<typeof import("mermaid")> | null = null
let renderQueue: Promise<void> = Promise.resolve()
let customRenderer: MermaidRenderer | null = null

function loadMermaid() {
  if (!mermaidModulePromise) {
    mermaidModulePromise = import("mermaid")
  }
  return mermaidModulePromise
}

function normalizeMermaidColor(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return ""
  if (/^#[0-9a-f]{3,8}$/i.test(trimmed)) return trimmed
  const rgbMatch = /^rgba?\(\s*(\d{1,3})\s*[,\s]\s*(\d{1,3})\s*[,\s]\s*(\d{1,3})/i.exec(trimmed)
  if (rgbMatch) {
    const hex = [rgbMatch[1], rgbMatch[2], rgbMatch[3]]
      .map((channel) =>
        Math.max(0, Math.min(255, Number(channel)))
          .toString(16)
          .padStart(2, "0"),
      )
      .join("")
    return `#${hex}`
  }
  return ""
}

function readThemeTokenMap(theme: MermaidTheme, varNames: readonly string[]): Record<string, string> {
  const result: Record<string, string> = {}
  if (typeof window === "undefined" || typeof document === "undefined") return result

  const root = document.documentElement
  const currentAttr = root.getAttribute("data-theme")
  const systemDark =
    typeof window.matchMedia === "function" && window.matchMedia("(prefers-color-scheme: dark)").matches
  const activeTheme: MermaidTheme =
    currentAttr === "dark" || currentAttr === "light" ? currentAttr : systemDark ? "dark" : "light"

  let target: Element = root
  let probe: HTMLSpanElement | null = null
  if (activeTheme !== theme) {
    probe = document.createElement("span")
    probe.setAttribute("data-theme", theme)
    probe.style.display = "none"
    root.appendChild(probe)
    target = probe
  }

  try {
    const computed = window.getComputedStyle(target)
    for (const varName of varNames) {
      const value = computed.getPropertyValue(varName).trim()
      if (value) result[varName] = value
    }
  } finally {
    probe?.remove()
  }

  return result
}

function buildMermaidThemeVariables(theme: MermaidTheme): Record<string, string | boolean> {
  const tokenMap = readThemeTokenMap(theme, [
    "--surface-canvas",
    "--surface-panel",
    "--surface-elevated",
    "--surface-selected",
    "--text-primary",
    "--text-secondary",
    "--text-muted",
    "--border-default",
    "--border-strong",
    "--border-selected",
    "--status-info-background",
    "--status-info-border",
    "--status-info-foreground",
    "--font-ui",
  ])

  const vars: Record<string, string | boolean> = {
    darkMode: theme === "dark",
  }

  const assignColor = (key: string, cssVar: string) => {
    const resolved = normalizeMermaidColor(tokenMap[cssVar] ?? "")
    if (resolved) vars[key] = resolved
  }

  assignColor("background", "--surface-canvas")
  assignColor("mainBkg", "--surface-elevated")
  assignColor("primaryColor", "--surface-selected")
  assignColor("primaryTextColor", "--text-primary")
  assignColor("primaryBorderColor", "--border-selected")
  assignColor("secondaryColor", "--surface-panel")
  assignColor("secondaryTextColor", "--text-secondary")
  assignColor("secondaryBorderColor", "--border-default")
  assignColor("tertiaryColor", "--surface-elevated")
  assignColor("tertiaryTextColor", "--text-primary")
  assignColor("tertiaryBorderColor", "--border-strong")
  assignColor("lineColor", "--border-strong")
  assignColor("defaultLinkColor", "--border-strong")
  assignColor("textColor", "--text-primary")
  assignColor("nodeBorder", "--border-strong")
  assignColor("nodeTextColor", "--text-primary")
  assignColor("clusterBkg", "--surface-panel")
  assignColor("clusterBorder", "--border-default")
  assignColor("titleColor", "--text-primary")
  assignColor("edgeLabelBackground", "--surface-canvas")
  assignColor("actorBkg", "--surface-elevated")
  assignColor("actorBorder", "--border-selected")
  assignColor("actorTextColor", "--text-primary")
  assignColor("signalColor", "--text-secondary")
  assignColor("signalTextColor", "--text-primary")
  assignColor("labelBoxBkgColor", "--surface-panel")
  assignColor("labelBoxBorderColor", "--border-default")
  assignColor("labelTextColor", "--text-primary")
  assignColor("noteBkgColor", "--status-info-background")
  assignColor("noteBorderColor", "--status-info-border")
  assignColor("noteTextColor", "--status-info-foreground")

  if (tokenMap["--font-ui"]) {
    vars.fontFamily = tokenMap["--font-ui"]
  }

  return vars
}

function defaultRenderMermaid(code: string, theme: MermaidTheme): Promise<string> {
  const run = async () => {
    const mod = await loadMermaid()
    const mermaid = mod.default
    const id = `fs-mermaid-${++mermaidSeq}`
    mermaid.initialize({
      startOnLoad: false,
      securityLevel: "strict",
      theme: "base",
      themeVariables: buildMermaidThemeVariables(theme),
      suppressErrorRendering: true,
    })
    try {
      const { svg } = await mermaid.render(id, code)
      return svg
    } finally {
      if (typeof document !== "undefined") {
        document.getElementById(`d${id}`)?.remove()
      }
    }
  }

  const next = renderQueue.then(run, run)
  renderQueue = next.then(
    () => undefined,
    () => undefined,
  )
  return next
}

export function setMermaidRendererForTest(renderer: MermaidRenderer | null): void {
  customRenderer = renderer
}

function renderMermaidSvg(code: string, theme: MermaidTheme): Promise<string> {
  return (customRenderer ?? defaultRenderMermaid)(code, theme)
}

function extractText(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node)
  if (Array.isArray(node)) return node.map(extractText).join("")
  if (isValidElement<{ children?: ReactNode }>(node)) {
    return extractText(node.props.children)
  }
  return ""
}

export function extractMermaidCode(children: ReactNode): string | null {
  const list = Children.toArray(children)
  if (list.length !== 1) return null
  const only = list[0]
  if (!isValidElement<{ className?: string; children?: ReactNode }>(only)) return null
  const className = only.props.className ?? ""
  if (!/\blanguage-mermaid\b/i.test(className)) return null
  const text = extractText(only.props.children).replace(/\n$/, "")
  return text.trim() ? text : null
}

function MermaidLightbox({ svg, onClose }: { svg: string; onClose: () => void }) {
  const [zoom, setZoom] = useState(1)

  useEffect(() => {
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape") return
      event.preventDefault()
      event.stopPropagation()
      onClose()
    }
    window.addEventListener("keydown", onKeyDown, true)
    return () => window.removeEventListener("keydown", onKeyDown, true)
  }, [onClose])

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Mermaid 图表预览"
      onClick={onClose}
      className="fs-backdrop fixed inset-0 z-[60] flex flex-col items-center justify-center bg-surface-scrim/75 p-4 backdrop-blur-sm sm:p-6"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="flex h-[90vh] w-full max-w-6xl flex-col overflow-hidden rounded-xl border border-line bg-base shadow-2xl"
      >
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-line bg-surface px-4 py-2 text-xs">
          <span className="font-mono font-medium text-fg-2">Mermaid 图表</span>
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => setZoom((z) => Math.max(0.5, Number((z - 0.25).toFixed(2))))}
              aria-label="缩小"
              title="缩小"
              className="flex h-7 w-7 items-center justify-center rounded-md text-fg-4 transition-colors hover:bg-elevated hover:text-fg"
            >
              <ZoomOut className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={() => setZoom(1)}
              title="重置缩放"
              className="rounded-md px-2 py-1 font-mono text-[11px] tabular-nums text-fg-3 transition-colors hover:bg-elevated hover:text-fg"
            >
              {Math.round(zoom * 100)}%
            </button>
            <button
              type="button"
              onClick={() => setZoom((z) => Math.min(3, Number((z + 0.25).toFixed(2))))}
              aria-label="放大"
              title="放大"
              className="flex h-7 w-7 items-center justify-center rounded-md text-fg-4 transition-colors hover:bg-elevated hover:text-fg"
            >
              <ZoomIn className="h-3.5 w-3.5" />
            </button>
            <div className="mx-1 h-4 w-px bg-line" />
            <button
              type="button"
              onClick={onClose}
              aria-label="关闭图表预览"
              className="flex h-7 w-7 items-center justify-center rounded-md text-fg-4 transition-colors hover:bg-elevated hover:text-fg"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>
        <div className="min-h-0 flex-1 overflow-auto p-6">
          <div
            className="md-mermaid-svg md-mermaid-lightbox mx-auto origin-top-left transition-transform duration-150"
            style={{ width: `${Math.round(zoom * 100)}%` }}
            // biome-ignore lint/security/noDangerouslySetInnerHtml: SVG is generated by Mermaid with securityLevel="strict"
            dangerouslySetInnerHTML={{ __html: svg }}
          />
        </div>
      </div>
    </div>
  )
}

export function MermaidBlock({ code }: { code: string }) {
  const theme = useThemeStore((s) => s.resolved)
  const [svg, setSvg] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [showSource, setShowSource] = useState(false)
  const [copied, setCopied] = useState(false)
  const [expanded, setExpanded] = useState(false)

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setError(null)
    renderMermaidSvg(code, theme)
      .then((rendered) => {
        if (cancelled) return
        setSvg(rendered)
        setError(null)
      })
      .catch((err: unknown) => {
        if (cancelled) return
        const message = err instanceof Error ? err.message : String(err)
        setError(message || "Mermaid 语法解析失败")
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [code, theme])

  const handleCopy = () => {
    if (typeof navigator === "undefined" || !navigator.clipboard?.writeText) return
    void navigator.clipboard.writeText(code).then(() => {
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    })
  }

  const showingSource = showSource || Boolean(error && !svg)

  return (
    <>
      <div className="md-mermaid-card" data-testid="mermaid-block">
        <div className="md-mermaid-header">
          <span className="font-mono text-[11px] font-medium uppercase tracking-wide text-fg-4">mermaid</span>
          <div className="flex items-center gap-1">
            {svg && (
              <button
                type="button"
                onClick={() => setShowSource((prev) => !prev)}
                className="md-mermaid-btn"
                title={showingSource ? "查看图表" : "查看源码"}
              >
                {showingSource ? <Eye className="h-3 w-3" /> : <Code2 className="h-3 w-3" />}
                <span>{showingSource ? "图表" : "源码"}</span>
              </button>
            )}
            <button type="button" onClick={handleCopy} className="md-mermaid-btn" title="复制 Mermaid 源码">
              {copied ? <Check className="h-3 w-3 text-status-success-fg" /> : <Copy className="h-3 w-3" />}
              <span>{copied ? "已复制" : "复制"}</span>
            </button>
            {svg && !showingSource && (
              <button
                type="button"
                onClick={() => setExpanded(true)}
                className="md-mermaid-btn"
                title="放大查看"
                aria-label="放大查看 Mermaid 图表"
              >
                <Maximize2 className="h-3 w-3" />
                <span>放大</span>
              </button>
            )}
          </div>
        </div>

        {error && (
          <div className="flex items-start gap-2 border-b border-status-warning-border/35 bg-status-warning-bg px-3 py-2 text-[11px] text-status-warning-fg">
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span className="min-w-0 break-words">Mermaid 渲染失败，已回退显示源码：{error}</span>
          </div>
        )}

        {showingSource ? (
          <pre className="md-mermaid-source">
            <code>{code}</code>
          </pre>
        ) : svg ? (
          <div className="md-mermaid-body">
            <div
              className="md-mermaid-svg"
              // biome-ignore lint/security/noDangerouslySetInnerHtml: SVG is generated by Mermaid with securityLevel="strict"
              dangerouslySetInnerHTML={{ __html: svg }}
            />
          </div>
        ) : loading ? (
          <div className="px-4 py-8 text-center font-mono text-xs text-fg-5">正在渲染 Mermaid 图表…</div>
        ) : (
          <pre className="md-mermaid-source">
            <code>{code}</code>
          </pre>
        )}
      </div>

      {expanded && svg && <MermaidLightbox svg={svg} onClose={() => setExpanded(false)} />}
    </>
  )
}

export function MarkdownPre({ children, ...props }: ComponentPropsWithoutRef<"pre">) {
  const mermaidCode = extractMermaidCode(children)
  if (mermaidCode !== null) {
    return <MermaidBlock code={mermaidCode} />
  }
  return <pre {...props}>{children}</pre>
}
