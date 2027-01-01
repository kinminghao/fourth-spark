import { AlertTriangle, Check, Info, X } from "lucide-react"
import { useEffect, useRef, useState } from "react"
import { useNavigate } from "react-router-dom"
import { TOAST_DURATION_MS, TOAST_EXIT_MS } from "../lib/constants"
import { selectActiveRepoName, useRepoStore } from "../stores/repo-store"
import { useSessionStore } from "../stores/session-store"
import { type Toast, type ToastVariant, useToastStore } from "../stores/toast-store"

type RenderToast = Toast & { exiting?: boolean }

function ToastIcon({ variant }: { variant: ToastVariant }) {
  switch (variant) {
    case "success":
      return <Check className="h-3 w-3" strokeWidth={2.5} />
    case "warning":
      return <AlertTriangle className="h-3 w-3" />
    case "error":
      return <X className="h-3 w-3" strokeWidth={2.5} />
    default:
      return <Info className="h-3 w-3" />
  }
}

const VARIANT_CLASSES: Record<ToastVariant, { badge: string; bar: string }> = {
  info: { badge: "bg-status-info-bg text-status-info-fg", bar: "bg-status-info-solid" },
  success: { badge: "bg-status-success-bg text-status-success-fg", bar: "bg-status-success-solid" },
  warning: { badge: "bg-status-warning-bg text-status-warning-fg", bar: "bg-status-warning-solid" },
  error: { badge: "bg-status-error-bg text-status-error-fg", bar: "bg-status-error-solid" },
}

export function ToastContainer() {
  const toasts = useToastStore((s) => s.toasts)
  const removeToast = useToastStore((s) => s.removeToast)
  const setActiveSession = useSessionStore((s) => s.setActiveSession)
  const activeRepoId = useRepoStore((s) => s.activeRepoId)
  const repoName = useRepoStore(selectActiveRepoName)
  const navigate = useNavigate()

  const handleClick = (t: RenderToast) => {
    removeToast(t.id)
    if (t.sessionId && activeRepoId) {
      void setActiveSession(activeRepoId, t.sessionId)
      navigate(`/${encodeURIComponent(repoName!)}/run`)
    }
  }

  // Local mirror so a toast can play its exit animation after the store drops it.
  const [rendered, setRendered] = useState<RenderToast[]>([])
  const exitTimers = useRef(new Map<string, ReturnType<typeof setTimeout>>())

  useEffect(() => {
    const liveIds = new Set(toasts.map((t) => t.id))
    setRendered((prev) => {
      let next = prev.map((r) => (liveIds.has(r.id) || r.exiting ? r : { ...r, exiting: true }))
      for (const t of toasts) {
        if (!next.some((r) => r.id === t.id)) next = [...next, { ...t }]
      }
      return next
    })
  }, [toasts])

  useEffect(() => {
    const timers = exitTimers.current
    for (const r of rendered) {
      if (r.exiting && !timers.has(r.id)) {
        timers.set(
          r.id,
          setTimeout(() => {
            timers.delete(r.id)
            setRendered((cur) => cur.filter((x) => x.id !== r.id))
          }, TOAST_EXIT_MS),
        )
      }
    }
  }, [rendered])

  useEffect(() => {
    const timers = exitTimers.current
    return () => timers.forEach(clearTimeout)
  }, [])

  if (rendered.length === 0) return null

  return (
    <div
      className="pointer-events-none fixed top-4 right-4 z-50 flex w-[calc(100%-2rem)] max-w-sm flex-col"
      role="status"
      aria-live="polite"
      aria-atomic="false"
    >
      {rendered.map((t) => {
        const cfg = VARIANT_CLASSES[t.variant]
        return (
          <div
            key={t.id}
            className="grid w-full transition-[grid-template-rows] duration-300 ease-out"
            style={{ gridTemplateRows: t.exiting ? "0fr" : "1fr" }}
          >
            <div className="min-h-0 overflow-hidden">
              <div
                role="status"
                onClick={() => handleClick(t)}
                style={{
                  animation: `${t.exiting ? "toast-out" : "toast-in"} 0.25s cubic-bezier(0.22,1,0.36,1) forwards`,
                }}
                className="fs-popover pointer-events-auto relative mb-2 flex cursor-pointer items-start gap-2.5 overflow-hidden rounded-xl px-3.5 py-3 transition-colors hover:border-line-hard"
              >
                <span
                  aria-hidden="true"
                  className={`mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-lg ${cfg.badge}`}
                >
                  <ToastIcon variant={t.variant} />
                </span>
                <p className="min-w-0 flex-1 text-xs leading-relaxed break-words text-fg">{t.message}</p>
                {t.action && !t.exiting && (
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation()
                      removeToast(t.id)
                      t.action?.onClick()
                    }}
                    className="shrink-0 rounded-md border border-strong bg-action-secondary px-2 py-0.5 text-[11px] font-medium text-action-on-secondary transition-colors hover:border-focus hover:text-link"
                  >
                    {t.action.label}
                  </button>
                )}
                {t.persistent && !t.exiting && (
                  <button
                    type="button"
                    aria-label="关闭"
                    onClick={(e) => {
                      e.stopPropagation()
                      removeToast(t.id)
                    }}
                    className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-md text-fg-4 transition-colors hover:bg-elevated hover:text-fg"
                  >
                    <X className="h-3 w-3" />
                  </button>
                )}
                {!t.exiting && !t.persistent && (
                  <span
                    aria-hidden="true"
                    className={`absolute bottom-0 left-0 h-0.5 w-full origin-left ${cfg.bar}`}
                    style={{ animation: `toast-progress ${TOAST_DURATION_MS}ms linear forwards` }}
                  />
                )}
              </div>
            </div>
          </div>
        )
      })}
    </div>
  )
}
