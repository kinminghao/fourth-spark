import { type ComponentPropsWithoutRef, useContext, useMemo, useState } from "react"
import ReactMarkdown, { type Components, type ExtraProps } from "react-markdown"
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
import {
  type AnnotatableBlockType,
  buildTableCellMetaLookup,
  cleanTableCellMarkdown,
  extractMarkdownHeadings,
  findSectionHeading,
  type HastPosition,
  makeBlockKey,
  sliceMarkdownByPosition,
} from "../lib/review-comments"
import { useToastStore } from "../stores/toast-store"
import { AnnotatableBlock } from "./AnnotatableBlock"
import { AnnotatableTableCell, TableAnnotationContext } from "./AnnotatableTableCell"
import { ImageLightbox, PreviewableImage } from "./Attachments"
import { FilePreviewModal } from "./FilePreviewContent"
import { MarkdownTable } from "./MarkdownTable"
import { MarkdownPre, REHYPE_HIGHLIGHT_OPTIONS } from "./MermaidBlock"

export interface MarkdownAnnotationContext {
  sessionId: string
  messageId: string
  partIndex: number
  disabled?: boolean
}

export interface MarkdownContentProps {
  children: string
  fileContext?: MarkdownFileContext
  annotationContext?: MarkdownAnnotationContext
  highlight?: boolean
}

type HastLikeNode = {
  type?: string
  tagName?: string
  value?: string
  position?: HastPosition
  children?: HastLikeNode[]
}

function getHastPosition(node?: HastLikeNode): HastPosition | undefined {
  if (!node) return undefined
  if (node.position?.start && node.position?.end) return node.position
  const firstChild = node.children?.[0]
  if (firstChild?.position?.start && firstChild?.position?.end) return firstChild.position
  return undefined
}

function extractHastText(node?: HastLikeNode): string {
  if (!node) return ""
  if (typeof node.value === "string") return node.value
  if (!Array.isArray(node.children)) return ""
  return node.children.map(extractHastText).join("")
}

export function MarkdownContent({ children, fileContext, annotationContext, highlight = true }: MarkdownContentProps) {
  const [lightbox, setLightbox] = useState<{ url: string; label: string } | null>(null)
  const [modalFile, setModalFile] = useState<PreviewFileInfo | null>(null)

  const repoId = fileContext?.repoId
  const sessionId = fileContext?.sessionId
  const projectRoot = fileContext?.projectRoot
  const baseDir = fileContext?.baseDir
  const onPreviewFile = fileContext?.onPreviewFile

  const annotSessionId = annotationContext?.sessionId
  const annotMessageId = annotationContext?.messageId
  const annotPartIndex = annotationContext?.partIndex ?? 0
  const annotDisabled = annotationContext?.disabled ?? false
  const annotationEnabled = Boolean(annotSessionId && annotMessageId)

  const headings = useMemo(
    () => (annotationEnabled ? extractMarkdownHeadings(children) : []),
    [annotationEnabled, children],
  )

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

    const baseComponents: Components = {
      pre: MarkdownPre,
      table: MarkdownTable,
      a: MarkdownLink,
      img: MarkdownImage,
    }

    if (!annotationEnabled || !annotSessionId || !annotMessageId) {
      return baseComponents
    }

    const targetSessionId = annotSessionId
    const targetMessageId = annotMessageId

    const resolveBlockMeta = (blockType: AnnotatableBlockType, node?: HastLikeNode) => {
      const position = getHastPosition(node)
      const fallbackText = extractHastText(node).trim()
      const quoteMarkdown = sliceMarkdownByPosition(children, position) || fallbackText
      const blockOrder = position?.start?.offset ?? (position?.start?.line ? position.start.line * 1000 : 0)
      const blockKey = makeBlockKey(targetMessageId, annotPartIndex, blockType, position, quoteMarkdown)
      const sectionHeading =
        typeof position?.start?.offset === "number" ? findSectionHeading(headings, position.start.offset) : undefined
      return { blockKey, blockOrder, quoteMarkdown, sectionHeading }
    }

    const wrapBlock = (blockType: AnnotatableBlockType, node: HastLikeNode | undefined, content: React.ReactNode) => {
      const meta = resolveBlockMeta(blockType, node)
      return (
        <AnnotatableBlock
          sessionId={targetSessionId}
          messageId={targetMessageId}
          partIndex={annotPartIndex}
          blockKey={meta.blockKey}
          blockType={blockType}
          blockOrder={meta.blockOrder}
          sectionHeading={meta.sectionHeading}
          quoteMarkdown={meta.quoteMarkdown}
          disabled={annotDisabled}
        >
          {content}
        </AnnotatableBlock>
      )
    }

    function AnnotatableTh({ node, children: cellChildren, ...rest }: ComponentPropsWithoutRef<"th"> & ExtraProps) {
      const tableLookup = useContext(TableAnnotationContext)
      const hastNode = node as HastLikeNode | undefined
      const position = getHastPosition(hastNode)
      const cellMeta = tableLookup?.get(hastNode)
      const rawQuote = sliceMarkdownByPosition(children, position)
      const quoteMarkdown = cleanTableCellMarkdown(rawQuote) || extractHastText(hastNode).trim()
      const blockOrder =
        position?.start?.offset ??
        (position?.start?.line ? position.start.line * 1000 + (position.start.column ?? 0) : 0)
      const fallbackKey = cellMeta ? `${cellMeta.rowIndex}:${cellMeta.colIndex}:${quoteMarkdown}` : quoteMarkdown
      const blockKey = makeBlockKey(targetMessageId, annotPartIndex, "cell", position, fallbackKey)
      const sectionHeading =
        typeof position?.start?.offset === "number" ? findSectionHeading(headings, position.start.offset) : undefined

      return (
        <AnnotatableTableCell
          as="th"
          cellProps={rest}
          sessionId={targetSessionId}
          messageId={targetMessageId}
          partIndex={annotPartIndex}
          blockKey={blockKey}
          blockOrder={blockOrder}
          sectionHeading={sectionHeading}
          cellContext={cellMeta?.contextLabel}
          quoteMarkdown={quoteMarkdown}
          disabled={annotDisabled}
        >
          {cellChildren}
        </AnnotatableTableCell>
      )
    }

    function AnnotatableTd({ node, children: cellChildren, ...rest }: ComponentPropsWithoutRef<"td"> & ExtraProps) {
      const tableLookup = useContext(TableAnnotationContext)
      const hastNode = node as HastLikeNode | undefined
      const position = getHastPosition(hastNode)
      const cellMeta = tableLookup?.get(hastNode)
      const rawQuote = sliceMarkdownByPosition(children, position)
      const quoteMarkdown = cleanTableCellMarkdown(rawQuote) || extractHastText(hastNode).trim()
      const blockOrder =
        position?.start?.offset ??
        (position?.start?.line ? position.start.line * 1000 + (position.start.column ?? 0) : 0)
      const fallbackKey = cellMeta ? `${cellMeta.rowIndex}:${cellMeta.colIndex}:${quoteMarkdown}` : quoteMarkdown
      const blockKey = makeBlockKey(targetMessageId, annotPartIndex, "cell", position, fallbackKey)
      const sectionHeading =
        typeof position?.start?.offset === "number" ? findSectionHeading(headings, position.start.offset) : undefined

      return (
        <AnnotatableTableCell
          as="td"
          cellProps={rest}
          sessionId={targetSessionId}
          messageId={targetMessageId}
          partIndex={annotPartIndex}
          blockKey={blockKey}
          blockOrder={blockOrder}
          sectionHeading={sectionHeading}
          cellContext={cellMeta?.contextLabel}
          quoteMarkdown={quoteMarkdown}
          disabled={annotDisabled}
        >
          {cellChildren}
        </AnnotatableTableCell>
      )
    }

    return {
      ...baseComponents,
      p: ({ node, ...rest }: ComponentPropsWithoutRef<"p"> & ExtraProps) =>
        wrapBlock("p", node as HastLikeNode | undefined, <p {...rest} />),
      h1: ({ node, ...rest }: ComponentPropsWithoutRef<"h1"> & ExtraProps) =>
        wrapBlock("heading", node as HastLikeNode | undefined, <h1 {...rest} />),
      h2: ({ node, ...rest }: ComponentPropsWithoutRef<"h2"> & ExtraProps) =>
        wrapBlock("heading", node as HastLikeNode | undefined, <h2 {...rest} />),
      h3: ({ node, ...rest }: ComponentPropsWithoutRef<"h3"> & ExtraProps) =>
        wrapBlock("heading", node as HastLikeNode | undefined, <h3 {...rest} />),
      h4: ({ node, ...rest }: ComponentPropsWithoutRef<"h4"> & ExtraProps) =>
        wrapBlock("heading", node as HastLikeNode | undefined, <h4 {...rest} />),
      blockquote: ({ node, ...rest }: ComponentPropsWithoutRef<"blockquote"> & ExtraProps) =>
        wrapBlock("blockquote", node as HastLikeNode | undefined, <blockquote {...rest} />),
      pre: ({ node, ...rest }: ComponentPropsWithoutRef<"pre"> & ExtraProps) =>
        wrapBlock("code", node as HastLikeNode | undefined, <MarkdownPre {...rest} />),
      table: ({ node, ...rest }: ComponentPropsWithoutRef<"table"> & ExtraProps) => {
        const hastNode = node as HastLikeNode | undefined
        const lookup = buildTableCellMetaLookup(hastNode)
        return wrapBlock(
          "table",
          hastNode,
          <TableAnnotationContext.Provider value={lookup}>
            <MarkdownTable {...rest} />
          </TableAnnotationContext.Provider>,
        )
      },
      th: AnnotatableTh,
      td: AnnotatableTd,
      li: ({ node, children: liChildren, ...rest }: ComponentPropsWithoutRef<"li"> & ExtraProps) => {
        const meta = resolveBlockMeta("li", node as HastLikeNode | undefined)
        return (
          <AnnotatableBlock
            as="li"
            liProps={rest}
            sessionId={annotSessionId}
            messageId={annotMessageId}
            partIndex={annotPartIndex}
            blockKey={meta.blockKey}
            blockType="li"
            blockOrder={meta.blockOrder}
            sectionHeading={meta.sectionHeading}
            quoteMarkdown={meta.quoteMarkdown}
            disabled={annotDisabled}
          >
            {liChildren}
          </AnnotatableBlock>
        )
      },
    }
  }, [
    repoId,
    sessionId,
    projectRoot,
    baseDir,
    onPreviewFile,
    annotationEnabled,
    annotSessionId,
    annotMessageId,
    annotPartIndex,
    annotDisabled,
    children,
    headings,
  ])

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
