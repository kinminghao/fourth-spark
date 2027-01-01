import { AlertTriangle, FileText, Loader2, Save } from "lucide-react"
import { useEffect, useState } from "react"
import * as api from "../lib/api-client"
import { Button, ModalShell } from "./ui"

interface Props {
  repoId: string
  repoName: string
  runtimeType?: string | null
  onClose: () => void
}

function repoInstructionMeta(runtimeType?: string | null) {
  switch (runtimeType) {
    case "claude-code":
      return {
        fileName: "CLAUDE.md",
        description: "仅对此仓库生效，Claude Code 会自动从仓库目录加载 CLAUDE.md。",
      }
    case "antigravity":
      return {
        fileName: "AGENTS.md",
        description: "仅对此仓库生效，Antigravity 会自动从仓库目录加载 AGENTS.md。",
      }
    case "codex":
      return {
        fileName: "AGENTS.md",
        description: "仅对此仓库生效，Codex 会自动从仓库目录加载 AGENTS.md。",
      }
    default:
      return {
        fileName: "AGENTS.md",
        description: "仅对此仓库生效，修改后 OpenCode 热加载即时生效。",
      }
  }
}

export function AgentsMdModal({ repoId, repoName, runtimeType, onClose }: Props) {
  const meta = repoInstructionMeta(runtimeType)
  const [content, setContent] = useState("")
  const [saved, setSaved] = useState("")
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    api
      .getRepoAgentsMd(repoId)
      .then((r) => {
        setContent(r.content)
        setSaved(r.content)
        setLoading(false)
      })
      .catch((e) => {
        setError(e instanceof Error ? e.message : String(e))
        setLoading(false)
      })
  }, [repoId])

  const handleSave = async () => {
    setSaving(true)
    setError(null)
    try {
      await api.updateRepoAgentsMd(repoId, content)
      setSaved(content)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
    setSaving(false)
  }

  const dirty = content !== saved

  return (
    <ModalShell
      open
      onClose={onClose}
      size="xl"
      title={`${repoName} — ${meta.fileName}`}
      subtitle={meta.description}
      icon={<FileText className="h-4 w-4" />}
      footer={
        <>
          <Button variant="ghost" size="md" onClick={onClose}>
            关闭
          </Button>
          <Button variant="primary" size="md" onClick={() => void handleSave()} disabled={saving || !dirty}>
            <Save className="h-3.5 w-3.5" />
            {saving ? "保存中…" : "保存"}
          </Button>
        </>
      }
    >
      {error && (
        <div className="mb-3 flex items-start gap-2 rounded-lg border border-status-error-border/35 bg-status-error-bg px-3 py-2 text-xs text-status-error-fg">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span className="min-w-0 break-words">{error}</span>
        </div>
      )}

      {loading ? (
        <div className="flex flex-col items-center gap-2.5 py-16 text-fg-4">
          <Loader2 className="h-5 w-5 animate-spin" />
          <p className="text-xs">加载中…</p>
        </div>
      ) : (
        <textarea
          value={content}
          onChange={(e) => setContent(e.target.value)}
          spellCheck={false}
          className="fs-input h-96 w-full resize-y px-4 py-3 font-mono text-sm leading-relaxed placeholder:text-fg-5"
          placeholder={`# ${meta.fileName}\n\n在此编写该仓库的 Agent 指令…`}
        />
      )}
    </ModalShell>
  )
}
