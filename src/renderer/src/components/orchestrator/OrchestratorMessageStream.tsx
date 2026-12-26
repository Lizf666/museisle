/**
 * Message stream, tool call cards, task status pills, and visible team roster drawer for OrchestratorView.
 *
 * Responsibility: render orchestrator empty prompts, user/assistant/tool messages, dispatched task badges, and the team-only roster drawer
 * Features: orchestrator chat, tool execution timeline, team-only visibility boundary
 * Depends on: BrandIcons, MarkdownBlock, accountGrouping, accountStatusText, cn
 */

import { useState, type RefObject } from 'react'
import { ChevronDown, ChevronRight, Compass, Wrench } from 'lucide-react'
import type {
  AccountRuntimeSnapshot,
  MuseAccount,
  OrchestratorMessage,
  TaskRecord
} from '@shared/types'
import { MuseAvatar, MuseIsleLogo } from '@/components/common/BrandIcons'
import { MarkdownBlock } from '@/components/common/MarkdownBlock'
import { formatShortTime } from '@/lib/accountGrouping'
import { getLiveStateMeta } from '@/lib/accountStatusText'
import { cn } from '@/lib/cn'

const TOOL_LABELS: ReadonlyMap<string, string> = new Map([
  ['list_team_muses', '查询团队 Muse 名录与状态'],
  ['dispatch_to_muse', '向指定 Muse 派发子任务'],
  ['wait_for_task', '等待子任务完成'],
  ['get_task_status', '查询子任务状态'],
  ['read_memory', '读取长期记忆 / Muse 档案'],
  ['search_diary', '检索历史每日日记'],
  ['update_memory', '沉淀长期记忆条目']
])

const SAMPLE_PROMPTS = [
  '盘点当前空闲的协作团队 Muse 及其各自擅长方向',
  '帮我拆解这个需求，让调研和架构两位 Muse 分别给出方案后汇总',
  '回顾最近 3 天团队日记，整理目前进行中的核心事项',
  '针对当前代码方案，指派审查角色做一次边界条件核查'
] as const

function ToolCallCard({ message }: { message: OrchestratorMessage }) {
  const [expanded, setExpanded] = useState(false)
  const toolName = message.toolName || '工具调用'
  const label = TOOL_LABELS.get(toolName) ?? toolName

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

function OrchestratorMessageItem({
  msg,
  taskMap,
  accountNameMap
}: {
  msg: OrchestratorMessage
  taskMap: ReadonlyMap<string, TaskRecord>
  accountNameMap: ReadonlyMap<string, string>
}) {
  if (msg.role === 'tool') return <ToolCallCard message={msg} />
  if (msg.role === 'user') {
    return (
      <div className="flex justify-end">
        <div className="max-w-[82%] rounded-2xl rounded-tr-sm bg-accent-600 px-4 py-2.5 text-[13.5px] leading-relaxed text-accent-fg shadow-soft">
          <div className="whitespace-pre-wrap break-words">{msg.content}</div>
        </div>
      </div>
    )
  }
  if (msg.role === 'system') {
    return (
      <div className="rounded-xl border border-status-error/25 bg-status-error/8 px-3.5 py-2.5 text-[12.5px] text-status-error-ink">
        {msg.content}
      </div>
    )
  }

  const linkedTasks = (msg.dispatchedTaskIds ?? [])
    .map((id) => taskMap.get(id))
    .filter((t): t is TaskRecord => Boolean(t))

  return (
    <div className="flex items-start gap-3">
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
                  accountName={task.accountId ? accountNameMap.get(task.accountId) : undefined}
                />
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

export function OrchestratorMessageStream(props: {
  messages: readonly OrchestratorMessage[]
  streaming: boolean
  taskMap: ReadonlyMap<string, TaskRecord>
  accountNameMap: ReadonlyMap<string, string>
  scrollEndRef: RefObject<HTMLDivElement | null>
  onPickSample: (sample: string) => void
}) {
  return (
    <div className="flex-1 overflow-y-auto px-5 py-5">
      {props.messages.length === 0 ? (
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
            {SAMPLE_PROMPTS.map((sample) => (
              <button
                key={sample}
                type="button"
                onClick={() => props.onPickSample(sample)}
                className="press rounded-xl border border-line bg-surface p-3 text-left text-[12.5px] leading-5 text-ink-secondary shadow-soft transition-colors hover:border-accent-300 hover:text-ink"
              >
                {sample}
              </button>
            ))}
          </div>
        </div>
      ) : (
        <div className="mx-auto max-w-3xl space-y-4">
          {props.messages.map((msg) => (
            <OrchestratorMessageItem
              key={msg.id}
              msg={msg}
              taskMap={props.taskMap}
              accountNameMap={props.accountNameMap}
            />
          ))}

          {props.streaming && (
            <div className="flex items-center gap-2 pl-10 text-[12px] text-ink-muted">
              <span className="size-2 animate-pulse rounded-full bg-accent-500" />
              <span className="shimmer-text">协调者正在思考、读取上下文或跟进子任务…</span>
            </div>
          )}
          <div ref={props.scrollEndRef} />
        </div>
      )}
    </div>
  )
}

export function OrchestratorRosterDrawer({
  teamAccounts,
  runtimeAccounts
}: {
  teamAccounts: readonly MuseAccount[]
  runtimeAccounts?: Record<string, AccountRuntimeSnapshot>
}) {
  return (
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
            const live = getLiveStateMeta(runtimeAccounts?.[acc.id]?.liveState, acc.health)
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
  )
}
