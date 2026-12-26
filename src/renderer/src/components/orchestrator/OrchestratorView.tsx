import { useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertCircle,
  ChevronDown,
  ChevronRight,
  Compass,
  Send,
  Settings,
  Square,
  Trash2,
  Users,
  Wrench
} from 'lucide-react'
import type { OrchestratorMessage, TaskRecord } from '@shared/types'
import { MuseAvatar, MuseIsleLogo } from '@/components/common/BrandIcons'
import { MarkdownBlock } from '@/components/common/MarkdownBlock'
import { cn } from '@/lib/cn'
import { formatShortTime, partitionAccounts } from '@/lib/accountGrouping'
import { getLiveStateMeta } from '@/lib/accountStatusText'
import { useAppStore } from '@/store/useAppStore'

const TOOL_LABELS: Record<string, string> = {
  list_team_muses: '查询团队 Muse 名录与状态',
  dispatch_to_muse: '向指定 Muse 派发子任务',
  wait_for_task: '等待子任务完成',
  get_task_status: '查询子任务状态',
  read_memory: '读取长期记忆 / Muse 档案',
  search_diary: '检索历史每日日记',
  update_memory: '沉淀长期记忆条目'
}

function ToolCallCard({ message }: { message: OrchestratorMessage }) {
  const [expanded, setExpanded] = useState(false)
  const label =
    (message.toolName && TOOL_LABELS[message.toolName]) || message.toolName || '工具调用'

  return (
    <div className="rounded-xl border border-line bg-surface/80 text-[12px]">
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        className="flex w-full items-center gap-2 px-3 py-2 text-left hover:bg-hover"
      >
        {expanded ? (
          <ChevronDown className="size-3.5 shrink-0 text-ink-muted" />
        ) : (
          <ChevronRight className="size-3.5 shrink-0 text-ink-muted" />
        )}
        <Wrench className="size-3.5 shrink-0 text-accent-500" />
        <span className="font-medium text-ink">{label}</span>
        {message.toolName && (
          <code className="rounded bg-sunken px-1.5 py-0.5 font-mono text-[10.5px] text-ink-muted">
            {message.toolName}
          </code>
        )}
        <span className="ml-auto text-[11px] text-ink-faint">
          {message.toolResult ? '已完成' : '执行中…'}
        </span>
      </button>

      {expanded && (
        <div className="space-y-2 border-t border-line px-3 py-2.5 font-mono text-[11.5px]">
          {message.toolArgs && (
            <div>
              <div className="mb-1 font-sans text-[11px] font-medium text-ink-muted">参数</div>
              <pre className="max-h-40 overflow-auto rounded-lg bg-sunken p-2 text-ink-secondary">
                {JSON.stringify(message.toolArgs, null, 2)}
              </pre>
            </div>
          )}
          {message.toolResult && (
            <div>
              <div className="mb-1 font-sans text-[11px] font-medium text-ink-muted">返回结果</div>
              <pre className="max-h-56 overflow-auto whitespace-pre-wrap rounded-lg bg-sunken p-2 text-ink-secondary">
                {message.toolResult}
              </pre>
            </div>
          )}
        </div>
      )}
    </div>
  )
}

function TaskStatusPill({ task, accountName }: { task: TaskRecord; accountName?: string }) {
  const statusMap: Record<TaskRecord['status'], { label: string; cls: string }> = {
    queued: { label: '排队错峰', cls: 'border-line bg-sunken text-ink-muted' },
    running: {
      label: '执行中',
      cls: 'border-status-busy/30 bg-status-busy/10 text-status-busy-ink'
    },
    waiting_approval: {
      label: '待审批',
      cls: 'border-status-attention/30 bg-status-attention/10 text-status-attention-ink'
    },
    completed: {
      label: '已完成',
      cls: 'border-status-online/30 bg-status-online/10 text-status-online-ink'
    },
    failed: {
      label: '失败',
      cls: 'border-status-error/30 bg-status-error/10 text-status-error-ink'
    },
    cancelled: { label: '已取消', cls: 'border-line bg-sunken text-ink-faint' }
  }
  const meta = statusMap[task.status]
  return (
    <span
      className={cn(
        'inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[11px] font-medium',
        meta.cls
      )}
    >
      <span>{accountName || 'Muse'}</span>
      <span className="opacity-60">·</span>
      <span>{meta.label}</span>
    </span>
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
      {/* Header */}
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
          {/* Visible Team Roster Drawer Toggle */}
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

      {/* Unconfigured Provider Prompt Banner */}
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

      {/* Main Content + Optional Roster Side Drawer */}
      <div className="flex min-h-0 flex-1">
        <div className="flex min-w-0 flex-1 flex-col">
          {/* Message Stream */}
          <div className="flex-1 overflow-y-auto px-5 py-5">
            {messages.length === 0 ? (
              <div className="mx-auto flex h-full max-w-xl flex-col items-center justify-center text-center">
                <div className="mb-3.5">
                  <MuseIsleLogo size={48} />
                </div>
                <h2 className="text-[16px] font-semibold text-ink">向协调者下达目标</h2>
                <p className="mt-1.5 text-[13px] leading-relaxed text-ink-secondary">
                  协调者不会亲自替代干活，而是结合 <strong className="text-ink">MEMORY.md</strong>
                  、近期日记与团队 Muse 的<strong className="text-ink"> 身份备注</strong>
                  ，自动拆解并错峰派发给合适的团队 Muse，再汇总最终结果。
                </p>

                <div className="mt-5 grid w-full grid-cols-1 gap-2.5 sm:grid-cols-2">
                  {[
                    '盘点当前空闲的协作团队 Muse 及其各自擅长方向',
                    '帮我拆解这个需求，让调研和架构两位 Muse 分别给出方案后汇总',
                    '回顾最近 3 天团队日记，整理目前进行中的核心事项',
                    '针对当前代码方案，指派审查角色做一次边界条件核查'
                  ].map((sample) => (
                    <button
                      key={sample}
                      type="button"
                      onClick={() => setInput(sample)}
                      className="press rounded-xl border border-line bg-surface p-3 text-left text-[12.5px] leading-5 text-ink-secondary shadow-soft transition-colors hover:border-accent-300 hover:text-ink"
                    >
                      {sample}
                    </button>
                  ))}
                </div>
              </div>
            ) : (
              <div className="mx-auto max-w-3xl space-y-4">
                {messages.map((msg) => {
                  if (msg.role === 'tool') {
                    return <ToolCallCard key={msg.id} message={msg} />
                  }

                  if (msg.role === 'user') {
                    return (
                      <div key={msg.id} className="flex justify-end">
                        <div className="max-w-[82%] rounded-2xl rounded-tr-sm bg-accent-600 px-4 py-2.5 text-[13.5px] leading-relaxed text-accent-fg shadow-soft">
                          <div className="whitespace-pre-wrap break-words">{msg.content}</div>
                        </div>
                      </div>
                    )
                  }

                  if (msg.role === 'system') {
                    return (
                      <div
                        key={msg.id}
                        className="rounded-xl border border-status-error/25 bg-status-error/8 px-3.5 py-2.5 text-[12.5px] text-status-error-ink"
                      >
                        {msg.content}
                      </div>
                    )
                  }

                  const linkedTasks = (msg.dispatchedTaskIds ?? [])
                    .map((id) => taskMap.get(id))
                    .filter((t): t is TaskRecord => Boolean(t))

                  return (
                    <div key={msg.id} className="flex items-start gap-3">
                      <div className="mt-0.5 grid size-7 shrink-0 place-items-center rounded-lg bg-accent-50 text-accent-500">
                        <Compass className="size-4" />
                      </div>
                      <div className="min-w-0 flex-1 space-y-2">
                        <div className="flex items-center gap-2 text-[11.5px] text-ink-muted">
                          <span className="font-medium text-ink">协调者</span>
                          <span>{formatShortTime(msg.createdAt)}</span>
                        </div>
                        <div className="rounded-2xl rounded-tl-sm border border-line bg-surface px-4 py-3 shadow-soft">
                          <MarkdownBlock content={msg.content || '正在思考与编排…'} />
                          {linkedTasks.length > 0 && (
                            <div className="mt-3 flex flex-wrap gap-1.5 border-t border-line pt-2.5">
                              {linkedTasks.map((task) => (
                                <TaskStatusPill
                                  key={task.id}
                                  task={task}
                                  accountName={
                                    task.accountId ? accountNameMap.get(task.accountId) : undefined
                                  }
                                />
                              ))}
                            </div>
                          )}
                        </div>
                      </div>
                    </div>
                  )
                })}

                {streaming && (
                  <div className="flex items-center gap-2 pl-10 text-[12px] text-ink-muted">
                    <span className="size-2 animate-pulse rounded-full bg-accent-500" />
                    <span className="shimmer-text">协调者正在思考、读取上下文或跟进子任务…</span>
                  </div>
                )}
                <div ref={scrollEndRef} />
              </div>
            )}
          </div>

          {/* Composer */}
          <div className="shrink-0 border-t border-line bg-main px-5 py-3">
            <div className="mx-auto flex max-w-3xl items-end gap-2 rounded-2xl border border-line-strong bg-surface p-2 shadow-soft focus-within:border-accent-500">
              <textarea
                rows={2}
                value={input}
                onChange={(e) => setInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.shiftKey) {
                    e.preventDefault()
                    void handleSend()
                  }
                }}
                placeholder="输入高层目标，按 Enter 发送（Shift+Enter 换行）…"
                className="max-h-36 min-h-[42px] min-w-0 flex-1 resize-none bg-transparent px-2 py-1 text-[13.5px] text-ink placeholder:text-ink-faint"
              />
              {streaming ? (
                <button
                  type="button"
                  onClick={() => void cancelOrchestratorRun()}
                  className="press flex h-9 shrink-0 items-center gap-1.5 rounded-xl bg-status-error px-3 text-[12.5px] font-medium text-white hover:opacity-90"
                >
                  <Square className="size-3.5 fill-current" />
                  停止
                </button>
              ) : (
                <button
                  type="button"
                  disabled={!input.trim()}
                  onClick={() => void handleSend()}
                  className="press flex h-9 shrink-0 items-center gap-1.5 rounded-xl bg-accent-600 px-3.5 text-[12.5px] font-medium text-accent-fg hover:bg-accent-700 disabled:opacity-40"
                >
                  <Send className="size-3.5" />
                  发送
                </button>
              )}
            </div>
          </div>
        </div>

        {/* Team Roster Drawer (strictly `team` only) */}
        {rosterOpen && (
          <aside className="flex w-[270px] shrink-0 flex-col border-l border-line bg-canvas p-3">
            <div className="mb-2 flex items-center justify-between">
              <h3 className="text-[12.5px] font-semibold text-ink">
                协调者可见名录 ({teamAccounts.length})
              </h3>
            </div>
            <p className="mb-3 rounded-lg bg-sunken px-2.5 py-1.5 text-[11px] leading-4 text-ink-muted">
              独立空间账号在主进程空气墙已被彻底过滤，此处仅展示协作团队成员。
            </p>
            <div className="space-y-2 overflow-y-auto">
              {teamAccounts.length === 0 ? (
                <div className="py-6 text-center text-[12px] text-ink-faint">暂无协作团队 Muse</div>
              ) : (
                teamAccounts.map((acc) => {
                  const live = getLiveStateMeta(
                    runtimeStatus?.accounts[acc.id]?.liveState,
                    acc.health
                  )
                  return (
                    <div
                      key={acc.id}
                      className="rounded-xl border border-line bg-surface p-2.5 shadow-soft"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex min-w-0 items-center gap-2">
                          <MuseAvatar
                            accountId={acc.id}
                            name={acc.name}
                            size={24}
                            statusDotClass={live.dotClass}
                            statusTitle={live.label}
                          />
                          <span className="truncate text-[12.5px] font-semibold text-ink">
                            {acc.name}
                          </span>
                        </div>
                        <span className={cn('shrink-0 text-[11px] font-medium', live.textClass)}>
                          {live.label}
                        </span>
                      </div>
                      <p className="mt-1.5 line-clamp-2 text-[11.5px] leading-4 text-ink-secondary">
                        {acc.roleNote || '未填写身份备注'}
                      </p>
                    </div>
                  )
                })
              )}
            </div>
          </aside>
        )}
      </div>
    </div>
  )
}
