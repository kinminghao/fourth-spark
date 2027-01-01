import { ExternalLink, FileText, Monitor, Moon, Sun } from "lucide-react"
import { useEffect, useMemo } from "react"
import { useLocation, useNavigate } from "react-router-dom"
import { FilePreviewContent } from "../components/FilePreviewContent"
import { MarkdownContent } from "../components/MarkdownContent"
import {
  buildStandalonePreviewUrl,
  getDirname,
  type PreviewFileInfo,
  parseStandalonePreviewSearch,
} from "../lib/markdown-links"
import { setNotificationHandler } from "../stores/notifications"
import { useThemeStore } from "../stores/theme-store"
import { useToastStore } from "../stores/toast-store"

export function PreviewPage() {
  const location = useLocation()
  const navigate = useNavigate()
  const themePreference = useThemeStore((s) => s.preference)
  const cycleTheme = useThemeStore((s) => s.cycle)

  const parsed = useMemo(() => parseStandalonePreviewSearch(location.search), [location.search])

  useEffect(() => {
    setNotificationHandler(useToastStore.getState().addToast, useToastStore.getState().removeToast)
    const cleanupTheme = useThemeStore.getState().init()
    return () => {
      cleanupTheme()
    }
  }, [])

  useEffect(() => {
    document.title = parsed ? `${parsed.file.name} — Vianes` : "文件预览 — Vianes"
  }, [parsed])

  const ThemeIcon = themePreference === "light" ? Sun : themePreference === "dark" ? Moon : Monitor
  const themeLabel = themePreference === "light" ? "浅色" : themePreference === "dark" ? "深色" : "跟随系统"

  if (!parsed) {
    return (
      <div className="flex h-screen flex-col items-center justify-center gap-3 bg-base px-6 text-center">
        <FileText className="h-8 w-8 text-fg-5" />
        <p className="text-sm font-medium text-fg-2">无法预览该文件</p>
        <p className="max-w-md font-mono text-xs text-fg-4">预览链接缺少有效的文件参数，或目标地址不在允许的范围内。</p>
      </div>
    )
  }

  const { file, repoId, sessionId, projectRoot } = parsed
  const ctx = { repoId, sessionId, projectRoot }

  const handleNestedPreview = (next: PreviewFileInfo) => {
    navigate(buildStandalonePreviewUrl(next, ctx))
  }

  return (
    <div className="flex h-screen flex-col overflow-hidden bg-base">
      <header className="flex shrink-0 items-center justify-between gap-3 border-b border-line bg-surface px-4 py-2.5 text-xs">
        <div className="flex min-w-0 items-center gap-2">
          <FileText className="h-3.5 w-3.5 shrink-0 text-fg-4" />
          <span className="min-w-0 truncate font-mono font-medium text-fg-2" title={file.path ?? file.name}>
            {file.path ?? file.name}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <button
            type="button"
            onClick={cycleTheme}
            title={`切换主题（当前：${themeLabel}）`}
            aria-label={`切换主题（当前：${themeLabel}）`}
            className="flex items-center gap-1 rounded-[7px] border border-strong bg-action-secondary px-2 py-1 text-[11px] text-action-on-secondary transition-colors hover:border-focus hover:bg-action-secondary-hover"
          >
            <ThemeIcon className="h-3 w-3" />
            <span>{themeLabel}</span>
          </button>
          <a
            href={file.url}
            target="_blank"
            rel="noopener noreferrer"
            className="flex items-center gap-1 rounded-[7px] border border-strong bg-action-secondary px-2 py-1 text-[11px] text-action-on-secondary transition-colors hover:border-focus hover:bg-action-secondary-hover"
          >
            <span>查看原文</span>
            <ExternalLink className="h-3 w-3" />
          </a>
        </div>
      </header>
      <main className="min-h-0 flex-1 overflow-hidden">
        <FilePreviewContent
          file={file}
          showHeader={false}
          fileContext={ctx}
          renderMarkdown={(md, currentFile) => (
            <MarkdownContent
              fileContext={{
                repoId,
                sessionId,
                projectRoot,
                baseDir: currentFile.path ? getDirname(currentFile.path) : undefined,
                onPreviewFile: handleNestedPreview,
              }}
            >
              {md}
            </MarkdownContent>
          )}
        />
      </main>
    </div>
  )
}
