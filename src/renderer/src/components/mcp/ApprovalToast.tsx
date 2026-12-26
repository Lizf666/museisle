/**
 * Floating approval prompt for sensitive incoming local MCP tool requests.
 */

import { Check, Compass, ShieldAlert, User, X } from 'lucide-react'
import { useAppStore } from '@/store/useAppStore'

export function ApprovalToast() {
  const pendingApprovals = useAppStore((s) => s.pendingApprovals)
  const resolveMcpApproval = useAppStore((s) => s.resolveMcpApproval)

  if (pendingApprovals.length === 0) return null

  return (
    <div className="fixed right-4 bottom-4 z-50 flex w-[380px] max-w-[calc(100vw-2rem)] flex-col gap-2.5">
      {pendingApprovals.slice(0, 3).map((req) => {
        const isDelegate = req.toolName === 'delegate_task'
        return (
          <div
            key={req.id}
            className="animate-toast-in rounded-2xl border border-status-attention/40 bg-surface p-4 shadow-toast"
          >
            <div className="flex items-start justify-between gap-2">
              <div className="flex items-center gap-2">
                <div className="grid size-8 shrink-0 place-items-center rounded-xl bg-status-attention/15 text-status-attention-ink">
                  <ShieldAlert className="size-4" />
                </div>
                <div>
                  <div className="text-[13px] font-semibold text-ink">外部 MCP 请求派发审批</div>
                  <div className="text-[11px] text-ink-muted">
                    来源：{req.clientName || '外部客户端 (Claude Code / Codex)'}
                  </div>
                </div>
              </div>
              <span className="rounded-md bg-sunken px-1.5 py-0.5 font-mono text-[10.5px] text-ink-secondary">
                {req.toolName}
              </span>
            </div>

            <div className="mt-3 flex items-center gap-1.5 rounded-lg bg-main px-2.5 py-1.5 text-[12px] text-ink-secondary">
              {isDelegate ? (
                <>
                  <Compass className="size-3.5 text-accent-500" />
                  <span>目标：内置协调者 (Orchestrator) 拆解派发</span>
                </>
              ) : (
                <>
                  <User className="size-3.5 text-accent-500" />
                  <span>目标直连 Muse：{req.accountName || req.accountId || '未知账号'}</span>
                </>
              )}
            </div>

            <div className="mt-2 max-h-24 overflow-y-auto rounded-lg border border-line bg-sunken/70 p-2.5 text-[12px] leading-5 text-ink">
              {req.promptPreview || req.fullPrompt}
            </div>

            <div className="mt-3 flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => void resolveMcpApproval(req.id, 'denied')}
                className="press inline-flex items-center gap-1 rounded-xl border border-line-strong px-3 py-1.5 text-[12px] font-medium text-ink-secondary hover:bg-status-error/10 hover:text-status-error-ink"
              >
                <X className="size-3.5" />
                拒绝
              </button>
              <button
                type="button"
                onClick={() => void resolveMcpApproval(req.id, 'approved')}
                className="press inline-flex items-center gap-1 rounded-xl bg-accent-600 px-3.5 py-1.5 text-[12px] font-medium text-accent-fg hover:bg-accent-700"
              >
                <Check className="size-3.5" />
                批准执行
              </button>
            </div>
          </div>
        )
      })}
    </div>
  )
}
