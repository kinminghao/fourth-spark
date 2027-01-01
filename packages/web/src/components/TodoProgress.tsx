import clsx from "clsx"
import { ArrowRight, CheckCircle2, ChevronRight, Circle, Loader2, XCircle } from "lucide-react"
import { useState } from "react"
import type { Todo } from "../lib/api-client"
import { countCompletedTodos, normalizeTodoStatus, type TodoStatus } from "../lib/message-parts"

function TodoStatusIcon({ status }: { status: TodoStatus }) {
  switch (status) {
    case "completed":
      return <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-success" />
    case "in_progress":
      return <Loader2 className="mt-0.5 h-3.5 w-3.5 shrink-0 animate-spin text-status-running-fg" />
    case "cancelled":
      return <XCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-fg-4" />
    default:
      return <Circle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-fg-4" />
  }
}

function activeLabel(todos: Todo[]): string {
  const active = todos.find((todo) => normalizeTodoStatus(todo.status) === "in_progress")
  if (active) return active.content
  const pending = todos.find((todo) => normalizeTodoStatus(todo.status) === "pending")
  if (pending) return pending.content
  return "全部步骤已完成"
}

function ProgressPill({ completed, total }: { completed: number; total: number }) {
  const pct = total > 0 ? Math.round((completed / total) * 100) : 0
  return (
    <span className="flex shrink-0 items-center gap-2">
      <span className="h-1.5 w-16 overflow-hidden rounded-full bg-elevated">
        <span
          className="block h-full rounded-full bg-status-success-solid transition-[width] duration-300"
          style={{ width: `${pct}%` }}
        />
      </span>
      <span className="font-mono text-[11px] tabular-nums text-fg-4">
        {completed}/{total}
      </span>
    </span>
  )
}

export function TodoProgressCompact({ todos, onClick }: { todos: Todo[]; onClick?: () => void }) {
  if (todos.length === 0) return null

  const total = todos.length
  const completed = countCompletedTodos(todos)

  return (
    <div className="fs-card overflow-hidden rounded-xl transition-colors hover:border-line-hard">
      <button
        type="button"
        onClick={onClick}
        className="flex w-full items-center gap-2.5 px-3.5 py-2.5 text-left text-xs transition-colors hover:bg-elevated/45"
      >
        <ProgressPill completed={completed} total={total} />
        <span className="min-w-0 flex-1 truncate text-fg-2">{activeLabel(todos)}</span>
        <span className="inline-flex shrink-0 items-center gap-1 font-mono text-[11px] text-fg-4">
          详情
          <ArrowRight className="h-3 w-3" />
        </span>
      </button>
    </div>
  )
}

export function TodoProgress({ todos }: { todos: Todo[] }) {
  const [expanded, setExpanded] = useState(false)

  if (todos.length === 0) return null

  const total = todos.length
  const completed = countCompletedTodos(todos)

  return (
    <div className="fs-card overflow-hidden rounded-xl">
      <button
        type="button"
        onClick={() => setExpanded((value) => !value)}
        className="flex w-full items-center gap-2.5 px-3.5 py-2.5 text-left text-xs transition-colors hover:bg-elevated/45"
      >
        <ProgressPill completed={completed} total={total} />
        <span className="min-w-0 flex-1 truncate text-fg-2">{activeLabel(todos)}</span>
        <ChevronRight
          className={clsx("h-3.5 w-3.5 shrink-0 text-fg-4 transition-transform duration-150", expanded && "rotate-90")}
        />
      </button>

      {expanded && (
        <ul className="space-y-1.5 border-t border-line/80 bg-base/60 px-3.5 py-2.5">
          {todos.map((todo) => {
            const status = normalizeTodoStatus(todo.status)
            const done = status === "completed" || status === "cancelled"
            return (
              <li key={todo.id} className="flex items-start gap-2 text-xs">
                <TodoStatusIcon status={status} />
                <span className={clsx("leading-5", done ? "text-fg-4 line-through" : "text-fg-2")}>{todo.content}</span>
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )
}
