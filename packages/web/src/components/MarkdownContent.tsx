import { type ComponentPropsWithoutRef, useMemo, useState } from "react"
import ReactMarkdown, { type Components } from "react-markdown"
import rehypeHighlight from "rehype-highlight"
import remarkGfm from "remark-gfm"
import {
  classifyMarkdownHref,
  getDirname,
  getNewTabPreviewUrl,
  type MarkdownFileContext,
  markdownUrlTransform,
  type PreviewFileInfo,
} from "../lib/markdown-links"
import { useToastStore } from "../stores/toast-store"
import { ImageLightbox, PreviewableImage } from "./Attachments"
import { FilePreviewModal } from "./FilePreviewContent"
import { MarkdownTable } from "./MarkdownTable"
import { MarkdownPre, REHYPE_HIGHLIGHT_OPTIONS } from "./MermaidBlock"

export interface MarkdownContentProps {
  children: string
  fileContext?: MarkdownFileContext
  highlight?: boolean
}

export function MarkdownContent({ children, fileContext, highlight = true }: MarkdownContentProps) {
  const [lightbox, setLightbox] = useState<{ url: string; label: string } | null>(null)
  const [modalFile, setModalFile] = useState<PreviewFileInfo | null>(null)

  const repoId = fileContext?.repoId
  const sessionId = fileContext?.sessionId
  const projectRoot = fileContext?.projectRoot
  const baseDir = fileContext?.baseDir
  const onPreviewFile = fileContext?.onPreviewFile

  const components = useMemo<Components>(() => {
    const ctx: MarkdownFileContext = {
      repoId,
      sessionId,
      projectRoot,
      baseDir,
      onPreviewFile,
    }

    function MarkdownLink({ href, children: linkChildren, title, ...rest }: ComponentPropsWithoutRef<"a">) {
      const target = classifyMarkdownHref(href, ctx)

      if (target.kind === "external") {
        const isMailto = /^mailto:/i.test(target.href)
        return (
          <a
            {...rest}
            href={target.href}
            title={title}
            target={isMailto ? undefined : "_blank"}
            rel={isMailto ? undefined : "noopener noreferrer"}
          >
            {linkChildren}
          </a>
        )
      }

      if (target.kind === "anchor") {
        return (
          <a {...rest} href={target.href} title={title}>
            {linkChildren}
          </a>
        )
      }

      if (target.kind === "local-image") {
        return (
          <a
            {...rest}
            href={target.url}
            title={title ?? `点击预览图片：${target.localPath}`}
            target="_blank"
            rel="noopener noreferrer"
            onClick={(e) => {
              if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return
              e.preventDefault()
              setLightbox({ url: target.url, label: target.name })
            }}
          >
            {linkChildren}
          </a>
        )
      }

      if (target.kind === "local-file") {
        const info: PreviewFileInfo = {
          url: target.url,
          name: target.name,
          ext: target.ext,
          path: target.localPath,
        }
        return (
          <a
            {...rest}
            href={getNewTabPreviewUrl(info, ctx)}
            title={title ?? `点击预览文件：${target.localPath}`}
            target="_blank"
            rel="noopener noreferrer"
            onClick={(e) => {
              if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return
              e.preventDefault()
              if (onPreviewFile) {
                onPreviewFile(info)
              } else {
                setModalFile(info)
              }
            }}
          >
            {linkChildren}
          </a>
        )
      }

      if (target.kind === "local-unsupported") {
        const fullPath = `${target.localPath}${target.hash}`
        return (
          <button
            type="button"
            title={title ?? `本地路径（点击复制）：${fullPath}`}
            onClick={() => {
              if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
                void navigator.clipboard.writeText(fullPath).then(
                  () => useToastStore.getState().addToast(`已复制路径：${target.name}`, "info"),
                  () => useToastStore.getState().addToast(`本地路径：${fullPath}`, "info"),
                )
              } else {
                useToastStore.getState().addToast(`本地路径：${fullPath}`, "info")
              }
            }}
            className="inline cursor-pointer text-left text-accent underline decoration-accent/45 underline-offset-2 transition-colors hover:decoration-accent"
          >
            {linkChildren}
          </button>
        )
      }

      return <span title={title}>{linkChildren}</span>
    }

    function MarkdownImage({ src, alt, title }: ComponentPropsWithoutRef<"img">) {
      const target = classifyMarkdownHref(src, ctx)

      if (target.kind === "local-image") {
        return (
          <PreviewableImage
            url={target.url}
            label={alt || title || target.name}
            className="my-2 max-h-96 object-contain"
          />
        )
      }

      if (target.kind === "external") {
        return (
          <img
            src={target.href}
            alt={alt ?? ""}
            title={title}
            className="my-2 max-h-96 rounded-md border border-line object-contain"
          />
        )
      }

      return null
    }

    return {
      pre: MarkdownPre,
      table: MarkdownTable,
      a: MarkdownLink,
      img: MarkdownImage,
    }
  }, [repoId, sessionId, projectRoot, baseDir, onPreviewFile])

  return (
    <>
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        rehypePlugins={highlight ? [[rehypeHighlight, REHYPE_HIGHLIGHT_OPTIONS]] : undefined}
        urlTransform={markdownUrlTransform}
        components={components}
      >
        {children}
      </ReactMarkdown>
      {lightbox && <ImageLightbox url={lightbox.url} label={lightbox.label} onClose={() => setLightbox(null)} />}
      {modalFile && (
        <FilePreviewModal
          file={modalFile}
          onClose={() => setModalFile(null)}
          fileContext={{ repoId, sessionId, projectRoot }}
          renderMarkdown={(md, nestedFile) => (
            <MarkdownContent
              fileContext={{
                repoId,
                sessionId,
                projectRoot,
                baseDir: nestedFile.path ? getDirname(nestedFile.path) : undefined,
                onPreviewFile: (next) => setModalFile(next),
              }}
            >
              {md}
            </MarkdownContent>
          )}
        />
      )}
    </>
  )
}
