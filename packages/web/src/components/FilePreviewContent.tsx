import { ExternalLink, X } from "lucide-react"
import { type ReactNode, useEffect, useState } from "react"
import ReactMarkdown from "react-markdown"
import rehypeHighlight from "rehype-highlight"
import remarkGfm from "remark-gfm"
import {
  getNewTabPreviewUrl,
  HTML_PREVIEW_EXTS,
  IMAGE_PREVIEW_EXTS,
  PDF_PREVIEW_EXTS,
  type PreviewFileInfo,
  type StandalonePreviewContext,
} from "../lib/markdown-links"
import { MarkdownTable } from "./MarkdownTable"
import { MarkdownPre, REHYPE_HIGHLIGHT_OPTIONS } from "./MermaidBlock"

const MD_PREVIEW_EXT = ".md"
const HTML_IFRAME_SANDBOX = "allow-scripts allow-popups allow-popups-to-escape-sandbox"

export function FilePreviewContent({
  file,
  showHeader = true,
  fileContext,
  renderMarkdown,
}: {
  file: PreviewFileInfo
  showHeader?: boolean
  fileContext?: StandalonePreviewContext
  renderMarkdown?: (content: string, file: PreviewFileInfo) => ReactNode
}) {
  const ext = file.ext.toLowerCase()
  const isHtml = HTML_PREVIEW_EXTS.has(ext)
  const isPdf = PDF_PREVIEW_EXTS.has(ext)
  const isImage = IMAGE_PREVIEW_EXTS.has(ext)
  const needsTextFetch = !isHtml && !isPdf && !isImage
  const newTabUrl = getNewTabPreviewUrl(file, fileContext)

  const [textContent, setTextContent] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)

  useEffect(() => {
    if (!needsTextFetch) {
      setTextContent(null)
      setError(null)
      setLoading(false)
      return
    }
    let cancelled = false
    setLoading(true)
    setTextContent(null)
    setError(null)
    fetch(file.url)
      .then(async (res) => {
        if (!res.ok) {
          let message = `加载失败 (${res.status})`
          try {
            const data = (await res.json()) as { error?: string }
            if (data?.error) message = data.error
          } catch {
            // ignore non-JSON error body
          }
          throw new Error(message)
        }
        return res.text()
      })
      .then((text) => {
        if (!cancelled) setTextContent(text)
      })
      .catch((err) => {
        if (!cancelled) setError(err instanceof Error ? err.message : "加载失败")
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [file.url, needsTextFetch])

  return (
    <div className="flex h-full min-h-0 flex-col">
      {showHeader && (
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-line bg-surface/80 px-3 py-1.5 text-xs">
          <span className="min-w-0 truncate font-mono text-fg-3" title={file.path ?? file.name}>
            {file.path ?? file.name}
          </span>
          <a
            href={newTabUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="flex shrink-0 items-center gap-1 rounded-md border border-strong bg-action-secondary px-2 py-0.5 text-[11px] text-action-on-secondary transition-colors hover:border-focus hover:text-link"
          >
            <span>在新标签页打开</span>
            <ExternalLink className="h-3 w-3" />
          </a>
        </div>
      )}

      <div className="min-h-0 flex-1 overflow-hidden">
        {isHtml ? (
          <iframe
            src={file.url}
            sandbox={HTML_IFRAME_SANDBOX}
            title={file.name}
            className="h-full w-full border-0 bg-brand-white"
          />
        ) : isPdf ? (
          <iframe src={file.url} title={file.name} className="h-full w-full border-0 bg-brand-white" />
        ) : isImage ? (
          <div className="flex h-full items-center justify-center overflow-auto bg-base p-6">
            <img
              src={file.url}
              alt={file.name}
              className="max-h-full max-w-full rounded-lg border border-line object-contain shadow-sm"
            />
          </div>
        ) : loading ? (
          <p className="p-8 text-center font-mono text-sm text-fg-5">加载中…</p>
        ) : error ? (
          <p className="p-8 text-center font-mono text-xs text-danger">{error}</p>
        ) : ext === MD_PREVIEW_EXT ? (
          <div className="h-full overflow-y-auto">
            <div className="markdown-body mx-auto max-w-4xl p-6 leading-relaxed">
              {renderMarkdown ? (
                renderMarkdown(textContent ?? "", file)
              ) : (
                <ReactMarkdown
                  remarkPlugins={[remarkGfm]}
                  rehypePlugins={[[rehypeHighlight, REHYPE_HIGHLIGHT_OPTIONS]]}
                  components={{ pre: MarkdownPre, table: MarkdownTable }}
                >
                  {textContent ?? ""}
                </ReactMarkdown>
              )}
            </div>
          </div>
        ) : (
          <pre className="h-full overflow-auto whitespace-pre-wrap p-6 font-mono text-xs leading-relaxed text-fg-2">
            {textContent}
          </pre>
        )}
      </div>
    </div>
  )
}

export function FilePreviewModal({
  file,
  onClose,
  fileContext,
  renderMarkdown,
}: {
  file: PreviewFileInfo
  onClose: () => void
  fileContext?: StandalonePreviewContext
  renderMarkdown?: (content: string, file: PreviewFileInfo) => ReactNode
}) {
  const newTabUrl = getNewTabPreviewUrl(file, fileContext)
  useEffect(() => {
    // Capture phase + preventDefault so RunView's Escape-to-abort skips this keypress
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape") return
      event.preventDefault()
      onClose()
    }
    window.addEventListener("keydown", onKeyDown, true)
    return () => window.removeEventListener("keydown", onKeyDown, true)
  }, [onClose])

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={file.name}
      onClick={onClose}
      className="fs-backdrop fixed inset-0 z-50 flex items-center justify-center bg-surface-scrim/70 p-4 backdrop-blur-sm sm:p-6"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="flex h-[85vh] w-full max-w-5xl flex-col overflow-hidden rounded-xl border border-line bg-base shadow-2xl"
      >
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-line bg-surface px-4 py-2.5 text-xs">
          <span className="min-w-0 truncate font-mono font-medium text-fg-2" title={file.path ?? file.name}>
            {file.path ?? file.name}
          </span>
          <div className="flex shrink-0 items-center gap-2">
            <a
              href={newTabUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="flex items-center gap-1 rounded-md border border-strong bg-action-secondary px-2 py-1 text-[11px] text-action-on-secondary transition-colors hover:border-focus hover:text-link"
            >
              <span>在新标签页打开</span>
              <ExternalLink className="h-3 w-3" />
            </a>
            <button
              type="button"
              onClick={onClose}
              aria-label="关闭预览"
              className="flex h-7 w-7 items-center justify-center rounded-md text-fg-4 transition-colors hover:bg-elevated hover:text-fg"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>
        <div className="min-h-0 flex-1 overflow-hidden">
          <FilePreviewContent
            file={file}
            showHeader={false}
            fileContext={fileContext}
            renderMarkdown={renderMarkdown}
          />
        </div>
      </div>
    </div>
  )
}
