import clsx from "clsx"
import { AlertTriangle, Brain, ChevronRight, Paperclip, Pause, Play, Square, Volume2 } from "lucide-react"
import { useEffect, useMemo, useState } from "react"
import { useSpeechPlayback } from "../hooks/use-speech-playback"
import type { Message, MessagePart } from "../lib/api-client"
import { epochToDate, relativeTime } from "../lib/date-utils"
import type { MarkdownFileContext } from "../lib/markdown-links"
import { classifyPart, getPartText, isQuestionTool } from "../lib/message-parts"
import { extractSpeakableMessageText } from "../lib/speech/speakable-text"
import { PreviewableImage } from "./Attachments"
import { MarkdownContent } from "./MarkdownContent"
import { QuestionPanel } from "./QuestionPanel"
import { ToolCallPanel } from "./ToolCallPanel"

function ThinkingBlock({ text }: { text: string }) {
  const [open, setOpen] = useState(false)
  return (
    <div className="my-1.5 rounded-lg border border-line/70 bg-surface/50">
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        className="flex w-full items-center gap-1.5 px-2.5 py-1.5 font-mono text-xs text-fg-4 transition-colors hover:text-fg-2"
      >
        <ChevronRight className={clsx("h-3 w-3 shrink-0 transition-transform duration-150", open && "rotate-90")} />
        <Brain className="h-3 w-3 shrink-0 text-status-running-fg" />
        <span>thinking</span>
      </button>
      {open && (
        <div className="border-t border-line/60 px-3 py-2 font-mono text-xs italic leading-relaxed whitespace-pre-wrap text-fg-3">
          {text}
        </div>
      )}
    </div>
  )
}

function ThinkingIndicator() {
  const [elapsed, setElapsed] = useState(0)
  useEffect(() => {
    const start = Date.now()
    const timer = setInterval(() => {
      setElapsed(Math.floor((Date.now() - start) / 1000))
    }, 1000)
    return () => clearInterval(timer)
  }, [])

  return (
    <div className="my-1.5 inline-flex items-center gap-1.5 rounded-lg border border-line/70 bg-surface/60 px-2.5 py-1 font-mono text-xs text-fg-4">
      <Brain className="h-3 w-3 shrink-0 animate-pulse text-status-running-fg" />
      <span>thinking</span>
      {elapsed > 0 && <span className="tabular-nums text-fg-5">{elapsed}s</span>}
    </div>
  )
}

function AttachmentView({ part, className }: { part: MessagePart; className?: string }) {
  if (!part.url) {
    return null
  }
  if (!part.mime?.startsWith("image/")) {
    return (
      <div className="flex items-center gap-1.5 font-mono text-xs text-fg-5">
        <Paperclip className="h-3 w-3 shrink-0" />
        <span>{part.filename ?? part.mime ?? "attachment"}</span>
      </div>
    )
  }
  return (
    <PreviewableImage
      url={part.url}
      label={part.filename ?? "attachment"}
      className={clsx("object-contain", className ?? "max-h-80")}
    />
  )
}

function PartView({
  part,
  messageId,
  isStreaming,
  repoId,
  sessionId,
  fileContext,
  messagesOverride,
  onQuestionResolved,
}: {
  part: MessagePart
  messageId?: string
  isStreaming?: boolean
  repoId?: string
  sessionId?: string
  fileContext?: MarkdownFileContext
  messagesOverride?: readonly Message[]
  onQuestionResolved?: () => void
}) {
  const kind = classifyPart(part)
  switch (kind) {
    case "text": {
      const text = getPartText(part)
      if (!text.trim()) {
        return null
      }
      return (
        <div className="markdown-body leading-relaxed">
          <MarkdownContent fileContext={fileContext}>{text}</MarkdownContent>
        </div>
      )
    }
    case "thinking": {
      const text = getPartText(part)
      if (!text.trim()) {
        return isStreaming ? <ThinkingIndicator /> : null
      }
      return <ThinkingBlock text={text} />
    }
    case "tool":
      if (isQuestionTool(part)) {
        return (
          <QuestionPanel
            part={part}
            messageId={messageId}
            repoId={repoId}
            sessionId={sessionId}
            messagesOverride={messagesOverride}
            onResolved={onQuestionResolved}
          />
        )
      }
      return <ToolCallPanel part={part} />
    case "file":
      return <AttachmentView part={part} />
    default:
      return null
  }
}

const SPEECH_CONTROL_CLASS = "flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] transition-colors"

function SpeechButton({ messageId, text, disabled }: { messageId: string; text: string; disabled?: boolean }) {
  const { supported, playing, paused, play, pause, resume, stop } = useSpeechPlayback({
    ownerId: messageId,
    text,
    enabled: !disabled,
  })
  if (!supported || !text.trim()) {
    return null
  }

  if (playing || paused) {
    return (
      <div className="ml-auto flex items-center gap-1">
        <button
          type="button"
          aria-label={paused ? "继续朗读" : "暂停朗读"}
          aria-pressed={paused}
          title={paused ? "继续朗读" : "暂停朗读"}
          onClick={paused ? resume : pause}
          className={clsx(SPEECH_CONTROL_CLASS, "text-status-success-fg hover:bg-status-success-bg")}
        >
          {paused ? <Play className="h-3 w-3 fill-current" /> : <Pause className="h-3 w-3 fill-current" />}
          <span>{paused ? "继续" : "暂停"}</span>
        </button>
        <button
          type="button"
          aria-label="停止朗读"
          title="停止朗读"
          onClick={stop}
          className={clsx(SPEECH_CONTROL_CLASS, "text-status-success-fg hover:bg-status-success-bg")}
        >
          <Square className="h-3 w-3 fill-current" />
          <span>停止</span>
        </button>
      </div>
    )
  }

  return (
    <button
      type="button"
      aria-label="朗读回复"
      aria-pressed={false}
      title={disabled ? "回复完成后可朗读" : "朗读回复"}
      disabled={disabled}
      onClick={play}
      className={clsx(
        "ml-auto",
        SPEECH_CONTROL_CLASS,
        "text-fg-4 hover:bg-elevated hover:text-fg",
        disabled && "cursor-not-allowed opacity-40 hover:bg-transparent",
      )}
    >
      <Volume2 className="h-3 w-3" />
      <span>朗读</span>
    </button>
  )
}

export function ExecutionBlock({
  message,
  isStreaming,
  queued,
  repoId,
  sessionId,
  fileContext,
  messagesOverride,
  onQuestionResolved,
}: {
  message: Message
  isStreaming?: boolean
  queued?: boolean
  repoId?: string
  sessionId?: string
  fileContext?: MarkdownFileContext
  messagesOverride?: readonly Message[]
  onQuestionResolved?: () => void
}) {
  const isUser = message.role === "user"
  const parts = message.parts ?? []
  const speakable = useMemo(() => extractSpeakableMessageText(parts), [parts])
  const renderable = parts.filter((part) => classifyPart(part) !== "other")

  if (isUser) {
    const prompt = parts.map(getPartText).join("").trim()
    const attachments = parts.filter((part) => classifyPart(part) === "file")
    const createdAt = message.time?.created
    const timeStr = createdAt
      ? new Date(createdAt * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
      : null
    return (
      <div className="fs-fade-in relative overflow-hidden rounded-xl border border-line/80 bg-surface/85 px-4 py-3 shadow-2xs">
        <span
          aria-hidden="true"
          className="absolute left-0 top-2.5 bottom-2.5 w-0.5 rounded-r bg-status-success-solid"
        />
        <div className="mb-1.5 flex items-center gap-2 font-mono text-[11px]">
          <span className="font-semibold text-status-success-fg">You</span>
          {timeStr && (
            <>
              <span className="text-fg-5">·</span>
              <span className="tabular-nums text-fg-4">{timeStr}</span>
            </>
          )}
          {queued && (
            <span className="inline-flex items-center gap-1 rounded-full bg-status-warning-bg px-2 py-0.5 text-[10px] font-medium text-status-warning-fg ring-1 ring-inset ring-status-warning-border/30">
              <span>queued</span>
            </span>
          )}
        </div>
        <div className="flex items-start gap-2 text-sm">
          <span className="shrink-0 select-none font-mono text-success">❯</span>
          <span className="min-w-0 flex-1 whitespace-pre-wrap break-words leading-relaxed text-fg">
            {prompt || "…"}
          </span>
        </div>
        {attachments.length > 0 && (
          <div className="mt-2.5 flex flex-wrap gap-2 pl-5">
            {attachments.map((part, index) => (
              <AttachmentView key={part.id ?? index} part={part} className="max-h-40" />
            ))}
          </div>
        )}
      </div>
    )
  }

  const agent = message.info?.agent ?? message.agent
  const model = message.info?.modelID ?? message.modelID
  const createdAt = message.time?.created
  const msgError = message.info?.error
  const msgFinish = message.info?.finish

  return (
    <div className="fs-fade-in rounded-xl border border-line/60 bg-base/60 px-4 py-3">
      {(agent || model || createdAt || speakable) && (
        <div className="mb-2 flex min-w-0 items-center gap-1.5 font-mono text-[11px] sm:gap-2">
          {agent && <span className="min-w-0 truncate font-medium text-fg-2">{agent}</span>}
          {agent && model && <span className="shrink-0 text-fg-5">·</span>}
          {model && <span className="min-w-0 truncate text-fg-4">{model}</span>}
          {(agent || model) && createdAt && <span className="shrink-0 text-fg-5">·</span>}
          {createdAt && (
            <span
              className="shrink-0 whitespace-nowrap text-fg-4"
              title={epochToDate(createdAt).toLocaleString("zh-CN")}
            >
              {relativeTime(createdAt)}
            </span>
          )}
          <SpeechButton messageId={message.id} text={speakable} disabled={isStreaming} />
        </div>
      )}
      {msgError && (
        <div className="my-1.5 flex items-start gap-2 rounded-lg border border-status-error-border/40 bg-status-error-bg px-3 py-2 text-xs text-status-error-fg">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <div className="min-w-0">
            <span className="font-semibold">{msgError.name ?? "Error"}</span>
            {msgError.data?.message && <p className="mt-0.5 opacity-85">{msgError.data.message}</p>}
            {msgFinish && msgFinish !== "end" && <p className="mt-0.5 font-mono opacity-70">finish: {msgFinish}</p>}
          </div>
        </div>
      )}
      <div className="space-y-2.5 text-sm text-fg">
        {renderable.length > 0
          ? renderable.map((part, index) => (
              <PartView
                key={part.id ?? part.callID ?? index}
                part={part}
                messageId={message.id}
                isStreaming={isStreaming}
                repoId={repoId}
                sessionId={sessionId}
                fileContext={fileContext}
                messagesOverride={messagesOverride}
                onQuestionResolved={onQuestionResolved}
              />
            ))
          : !msgError &&
            (isStreaming ? (
              <span className="font-mono text-fg-4">…</span>
            ) : (
              <div className="flex items-center gap-1.5 text-xs text-warn">
                <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                <span>空响应 — Agent 未产出任何内容</span>
              </div>
            ))}
      </div>
    </div>
  )
}
