/**
 * Built-in Orchestrator workspace view for decomposing and dispatching tasks to team Muse accounts.
 *
 * Responsibility: render orchestrator header, configuration banner, message stream, composer, and team roster toggle
 * Features: built-in orchestrator, staggered task delegation
 * Depends on: accountGrouping, cn, useAppStore, OrchestratorMessageStream
 */

import { useEffect, useMemo, useRef, useState } from 'react'
import { AlertCircle, Compass, Send, Settings, Square, Trash2, Users } from 'lucide-react'
import type { TaskRecord } from '@shared/types'
import { partitionAccounts } from '@/lib/accountGrouping'
import { cn } from '@/lib/cn'
import { useAppStore } from '@/store/useAppStore'
import { OrchestratorMessageStream, OrchestratorRosterDrawer } from './OrchestratorMessageStream'

function OrchestratorComposer(props: {
  input: string
  streaming: boolean
  onInputChange: (value: string) => void
  onSend: () => void
  onCancel: () => void
}) {
  return (
    <div className="shrink-0 border-t border-line bg-main px-5 py-3">
      <div className="mx-auto flex max-w-3xl items-end gap-2 rounded-2xl border border-line-strong bg-surface p-2 shadow-soft focus-within:border-accent-500">
        <textarea
          rows={2}
          value={props.input}
          onChange={(e) => props.onInputChange(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault()
              props.onSend()
            }
          }}
          placeholder="输入高层目标，按 Enter 发送（Shift+Enter 换行）…"
          className="max-h-36 min-h-[42px] min-w-0 flex-1 resize-none bg-transparent px-2 py-1 text-[13.5px] text-ink placeholder:text-ink-faint"
        />
        {props.streaming ? (
          <button
            type="button"
            onClick={props.onCancel}
            className="press flex h-9 shrink-0 items-center gap-1.5 rounded-xl bg-status-error px-3 text-[12.5px] font-medium text-white hover:opacity-90"
          >
            <Square className="size-3.5 fill-current" />
            停止
          </button>
        ) : (
          <button
            type="button"
            disabled={!props.input.trim()}
            onClick={props.onSend}
            className="press flex h-9 shrink-0 items-center gap-1.5 rounded-xl bg-accent-600 px-3.5 text-[12.5px] font-medium text-accent-fg hover:bg-accent-700 disabled:opacity-40"
          >
            <Send className="size-3.5" />
            发送
          </button>
        )}
      </div>
    </div>
  )
}

export function OrchestratorView() {
  const accounts = useAppStore((s) => s.accounts)
  const runtimeStatus = useAppStore((s) => s.runtimeStatus)
  const settings = useAppStore((s) => s.settings)
  const messages = useAppStore((s) => s.orchestratorMessages)
  const streaming = useAppStore((s) => s.orchestratorStreaming)
  const tasks = useAppStore((s) => s.tasks)
  const sendOrchestratorMessage = useAppStore((s) => s.sendOrchestratorMessage)
  const cancelOrchestratorRun = useAppStore((s) => s.cancelOrchestratorRun)
  const clearOrchestratorHistory = useAppStore((s) => s.clearOrchestratorHistory)
  const openSettings = useAppStore((s) => s.openSettings)

  const [input, setInput] = useState('')
  const [rosterOpen, setRosterOpen] = useState(false)
  const scrollEndRef = useRef<HTMLDivElement>(null)

  const { team: teamAccounts } = useMemo(() => partitionAccounts(accounts), [accounts])
  const taskMap = useMemo(() => {
    const map = new Map<string, TaskRecord>()
    for (const t of tasks) map.set(t.id, t)
    return map
  }, [tasks])
  const accountNameMap = useMemo(() => {
    const map = new Map<string, string>()
    for (const acc of teamAccounts) map.set(acc.id, acc.name)
    return map
  }, [teamAccounts])

  useEffect(() => {
    scrollEndRef.current?.scrollIntoView({ behavior: 'smooth' })
  }, [messages.length, streaming])

  const orchCfg = settings.orchestrator
  const isConfigured = Boolean(orchCfg.baseUrl && orchCfg.model && orchCfg.hasApiKey)

  const handleSend = async () => {
    const text = input.trim()
    if (!text || streaming) return
    setInput('')
    await sendOrchestratorMessage(text)
  }

  return (
    <div className="flex h-full min-w-0 flex-1 flex-col bg-main">
      <header className="flex shrink-0 items-center justify-between gap-3 border-b border-line bg-surface px-5 py-3">
        <div className="flex min-w-0 items-center gap-2.5">
          <div className="grid size-8 shrink-0 place-items-center rounded-xl bg-accent-50 text-accent-600 shadow-hairline">
            <Compass className="size-4.5" />
          </div>
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <h1 className="truncate text-[14.5px] font-semibold text-ink">
                内置协调者 (Orchestrator)
              </h1>
              <span className="rounded-md border border-line bg-sunken px-1.5 py-0.5 font-mono text-[11px] text-ink-secondary">
                {orchCfg.model || '未配置模型'}
              </span>
              {orchCfg.customUserAgent && (
                <span
                  title={`实发 User-Agent: ${orchCfg.customUserAgent}`}
                  className="hidden max-w-[180px] truncate rounded-md border border-line bg-sunken px-1.5 py-0.5 font-mono text-[10.5px] text-ink-muted xl:inline-block"
                >
                  UA: {orchCfg.customUserAgent}
                </span>
              )}
            </div>
            <p className="text-[11.5px] text-ink-muted">
              纯调度模式 · 根据团队 Muse 身份备注、忙闲状态与近期日记拆解委派任务
            </p>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            onClick={() => setRosterOpen((v) => !v)}
            className={cn(
              'press flex h-8 items-center gap-1.5 rounded-lg border px-2.5 text-[12px] font-medium transition-colors',
              rosterOpen
                ? 'border-accent-500/40 bg-accent-50 text-accent-700'
                : 'border-line bg-surface text-ink-secondary hover:border-line-strong hover:text-ink'
            )}
          >
            <Users className="size-3.5" />
            <span>可见协作团队 ({teamAccounts.length})</span>
          </button>

          <button
            type="button"
            title="清空协调者会话"
            disabled={messages.length === 0 || streaming}
            onClick={() => void clearOrchestratorHistory()}
            className="press-icon grid size-8 place-items-center rounded-lg border border-line text-ink-muted hover:bg-hover hover:text-ink disabled:opacity-40"
          >
            <Trash2 className="size-3.5" />
          </button>

          <button
            type="button"
            title="配置协调者模型与自定义 UA"
            onClick={() => openSettings('orchestrator')}
            className="press-icon grid size-8 place-items-center rounded-lg border border-line text-ink-muted hover:bg-hover hover:text-ink"
          >
            <Settings className="size-3.5" />
          </button>
        </div>
      </header>

      {!isConfigured && (
        <div className="flex shrink-0 items-center justify-between gap-3 border-b border-status-attention/25 bg-status-attention/10 px-5 py-2.5 text-[12.5px] text-status-attention-ink">
          <div className="flex items-center gap-2">
            <AlertCircle className="size-4 shrink-0" />
            <span>
              尚未完成协调者模型（OpenAI 兼容 <code className="font-mono">/chat/completions</code>
              ）与 API Key 配置，请先前往设置并测试连接。
            </span>
          </div>
          <button
            type="button"
            onClick={() => openSettings('orchestrator')}
            className="press shrink-0 rounded-lg bg-status-attention px-3 py-1 text-[12px] font-medium text-white hover:opacity-90"
          >
            前往配置
          </button>
        </div>
      )}

      <div className="flex min-h-0 flex-1">
        <div className="flex min-w-0 flex-1 flex-col">
          <OrchestratorMessageStream
            messages={messages}
            streaming={streaming}
            taskMap={taskMap}
            accountNameMap={accountNameMap}
            scrollEndRef={scrollEndRef}
            onPickSample={setInput}
          />

          <OrchestratorComposer
            input={input}
            streaming={streaming}
            onInputChange={setInput}
            onSend={() => void handleSend()}
            onCancel={() => void cancelOrchestratorRun()}
          />
        </div>

        {rosterOpen && (
          <OrchestratorRosterDrawer
            teamAccounts={teamAccounts}
            runtimeAccounts={runtimeStatus?.accounts}
          />
        )}
      </div>
    </div>
  )
}
