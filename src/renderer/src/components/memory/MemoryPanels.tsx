/**
 * Tab content panels and search result view for MemoryView.
 *
 * Responsibility: render search hits, long-term MEMORY.md editor/preview, daily diaries editor, and team Muse archives
 * Features: local memory management, daily diaries, team Muse archives
 * Depends on: BrandIcons, MarkdownBlock, cn
 */

import { Calendar, FileText, Lock, Save, Sparkles, Users } from 'lucide-react'
import type { DiaryEntrySummary, MemorySearchHit, MuseAccount } from '@shared/types'
import { MuseAvatar } from '@/components/common/BrandIcons'
import { MarkdownBlock } from '@/components/common/MarkdownBlock'
import { cn } from '@/lib/cn'

export function MemorySearchResultsPanel(props: {
  query: string
  searching: boolean
  hits: readonly MemorySearchHit[]
  onBack: () => void
  onSelectHit: (hit: MemorySearchHit) => void
}) {
  return (
    <div className="flex-1 overflow-y-auto p-5">
      <div className="mb-3 flex items-center justify-between">
        <h2 className="text-[13px] font-semibold text-ink">
          搜索 “{props.query}” 的结果 ({props.hits.length})
        </h2>
        <button
          type="button"
          onClick={props.onBack}
          className="text-[12px] text-accent-500 hover:underline"
        >
          返回编辑视图
        </button>
      </div>

      {props.searching ? (
        <div className="py-10 text-center text-[13px] text-ink-muted">正在检索本地索引…</div>
      ) : props.hits.length === 0 ? (
        <div className="py-10 text-center text-[13px] text-ink-faint">
          未找到包含该关键词的记忆或日记记录
        </div>
      ) : (
        <div className="space-y-2.5">
          {props.hits.map((hit, idx) => (
            <button
              key={`${hit.fileName}-${idx}`}
              type="button"
              onClick={() => props.onSelectHit(hit)}
              className="press block w-full rounded-xl border border-line bg-surface p-3.5 text-left hover:border-line-strong"
            >
              <div className="flex items-center justify-between text-[11.5px] text-ink-muted">
                <span className="font-mono font-medium text-accent-500">{hit.fileName}</span>
                <span>相关度 {hit.score.toFixed(2)}</span>
              </div>
              <p className="mt-1.5 whitespace-pre-wrap text-[12.5px] leading-relaxed text-ink">
                {hit.snippet}
              </p>
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

export function CoreMemoryEditorPanel(props: {
  markdown: string
  dirty: boolean
  preview: boolean
  saving: boolean
  onTogglePreview: () => void
  onChange: (value: string) => void
  onSave: () => void
}) {
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 items-center justify-between border-b border-line bg-sunken/40 px-5 py-2">
        <div className="flex items-center gap-2 text-[12px] text-ink-muted">
          <FileText className="size-3.5" />
          <span>本地明文 Markdown，协调者每次推理时自动装配其核心摘要</span>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={props.onTogglePreview}
            className="press rounded-lg border border-line bg-surface px-2.5 py-1 text-[12px] text-ink-secondary hover:text-ink"
          >
            {props.preview ? '切换为源码编辑' : '预览 Markdown'}
          </button>
          <button
            type="button"
            disabled={!props.dirty || props.saving}
            onClick={props.onSave}
            className="press inline-flex items-center gap-1.5 rounded-lg bg-accent-600 px-3 py-1 text-[12px] font-medium text-accent-fg hover:bg-accent-700 disabled:opacity-45"
          >
            <Save className="size-3.5" />
            {props.saving ? '保存中…' : props.dirty ? '保存修改' : '已保存'}
          </button>
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto p-5">
        {props.preview ? (
          <div className="mx-auto max-w-3xl rounded-2xl border border-line bg-surface p-6 shadow-card">
            <MarkdownBlock content={props.markdown || '*MEMORY.md 暂无内容*'} />
          </div>
        ) : (
          <textarea
            value={props.markdown}
            onChange={(e) => props.onChange(e.target.value)}
            placeholder="# 长期记忆 (MEMORY.md)&#10;&#10;- 记录你的工作偏好、持续中的项目背景与各 Muse 的协作经验…"
            className="h-full w-full resize-none rounded-2xl border border-line bg-surface p-4 font-mono text-[13px] leading-6 text-ink shadow-soft placeholder:text-ink-faint focus:border-accent-500"
          />
        )}
      </div>
    </div>
  )
}

export function DailyDiariesPanel(props: {
  diaries: readonly DiaryEntrySummary[]
  todayDate: string
  selectedDate: string
  markdown: string
  dirty: boolean
  saving: boolean
  summarizing: boolean
  onSelectDate: (date: string) => void
  onChange: (value: string) => void
  onSave: () => void
  onSummarize: () => void
}) {
  return (
    <div className="flex min-h-0 flex-1">
      <div className="flex w-[224px] shrink-0 flex-col border-r border-line bg-canvas">
        <div className="flex items-center justify-between border-b border-line px-3 py-2.5 text-[12px] font-semibold text-ink-secondary">
          <span className="flex items-center gap-1.5">
            <Calendar className="size-3.5" />
            日期列表
          </span>
          {!props.diaries.some((d) => d.date === props.todayDate) && (
            <button
              type="button"
              onClick={() => props.onSelectDate(props.todayDate)}
              className="text-[11px] font-medium text-accent-500 hover:underline"
            >
              打开今日
            </button>
          )}
        </div>
        <div className="flex-1 space-y-1 overflow-y-auto p-2">
          {props.diaries.length === 0 ? (
            <div className="px-2 py-6 text-center text-[12px] text-ink-faint">暂无每日日记记录</div>
          ) : (
            props.diaries.map((entry) => (
              <button
                key={entry.date}
                type="button"
                onClick={() => props.onSelectDate(entry.date)}
                className={cn(
                  'press flex w-full items-center justify-between rounded-xl px-3 py-2 text-left text-[12.5px]',
                  props.selectedDate === entry.date
                    ? 'bg-active font-medium text-ink shadow-hairline'
                    : 'text-ink-secondary hover:bg-hover hover:text-ink'
                )}
              >
                <span className="font-mono">{entry.date}</span>
                <span className="flex items-center gap-1 text-[10.5px] text-ink-muted">
                  {entry.hasSummary && (
                    <Sparkles className="size-3 text-accent-500" aria-label="已有总结" />
                  )}
                  <span>{entry.entryCount}条</span>
                </span>
              </button>
            ))
          )}
        </div>
      </div>

      <div className="flex min-w-0 flex-1 flex-col">
        <div className="flex shrink-0 items-center justify-between border-b border-line bg-sunken/40 px-5 py-2">
          <span className="font-mono text-[12.5px] font-semibold text-ink">
            {props.selectedDate ? `diaries/${props.selectedDate}.md` : '请选择日期'}
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={!props.selectedDate || props.summarizing}
              onClick={props.onSummarize}
              className="press inline-flex items-center gap-1.5 rounded-lg border border-accent-500/40 bg-accent-50 px-3 py-1 text-[12px] font-medium text-accent-700 hover:bg-accent-100 disabled:opacity-45"
            >
              <Sparkles className="size-3.5" />
              {props.summarizing ? '正在生成总结…' : '✨ 生成当日总结'}
            </button>
            <button
              type="button"
              disabled={!props.selectedDate || !props.dirty || props.saving}
              onClick={props.onSave}
              className="press inline-flex items-center gap-1.5 rounded-lg bg-accent-600 px-3 py-1 text-[12px] font-medium text-accent-fg hover:bg-accent-700 disabled:opacity-45"
            >
              <Save className="size-3.5" />
              保存
            </button>
          </div>
        </div>

        <div className="min-h-0 flex-1 p-5">
          {props.selectedDate ? (
            <textarea
              value={props.markdown}
              onChange={(e) => props.onChange(e.target.value)}
              placeholder={`# ${props.selectedDate} 每日协作日记\n\n通过协调者、群聊与 MCP 派发给协作团队 Muse 的任务将自动归档至此。`}
              className="h-full w-full resize-none rounded-2xl border border-line bg-surface p-4 font-mono text-[13px] leading-6 text-ink shadow-soft placeholder:text-ink-faint focus:border-accent-500"
            />
          ) : (
            <div className="flex h-full items-center justify-center text-[13px] text-ink-faint">
              点击左侧日期查看或编辑当日日记
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

export function TeamMuseArchivesPanel(props: {
  teamAccounts: readonly MuseAccount[]
  selectedMuseId: string
  archiveMarkdown: string
  onSelectMuse: (id: string) => void
}) {
  return (
    <div className="flex min-h-0 flex-1">
      <div className="flex w-[244px] shrink-0 flex-col border-r border-line bg-canvas">
        <div className="border-b border-line px-3 py-2.5">
          <div className="flex items-center gap-1.5 text-[12px] font-semibold text-ink-secondary">
            <Users className="size-3.5" />
            协作团队 Muse 档案
          </div>
          <div className="mt-1 flex items-center gap-1 text-[10.5px] text-[var(--color-standalone-ink)]">
            <Lock className="size-3 shrink-0" />
            <span>独立空间账号零采集，不在此列</span>
          </div>
        </div>
        <div className="flex-1 space-y-1 overflow-y-auto p-2">
          {props.teamAccounts.length === 0 ? (
            <div className="px-2 py-6 text-center text-[12px] text-ink-faint">
              暂无协作团队 Muse
            </div>
          ) : (
            props.teamAccounts.map((acc) => (
              <button
                key={acc.id}
                type="button"
                onClick={() => props.onSelectMuse(acc.id)}
                className={cn(
                  'press flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left transition-colors',
                  props.selectedMuseId === acc.id
                    ? 'bg-active text-accent-700 shadow-soft'
                    : 'hover:bg-hover'
                )}
              >
                <MuseAvatar accountId={acc.id} name={acc.name} size={28} />
                <div className="min-w-0 flex-1">
                  <div className="truncate text-[12.5px] font-medium text-ink">{acc.name}</div>
                  <div className="truncate text-[11px] text-ink-muted">
                    {acc.roleNote || '未填写身份备注'}
                  </div>
                </div>
              </button>
            ))
          )}
        </div>
      </div>

      <div className="min-w-0 flex-1 overflow-y-auto p-5">
        {props.selectedMuseId ? (
          <div className="mx-auto max-w-3xl rounded-2xl border border-line bg-surface p-6 shadow-card">
            <MarkdownBlock
              content={
                props.archiveMarkdown ||
                '*该协作 Muse 尚无滚动活动档案。通过协调者、群聊或 MCP 派发任务完成后会自动归档摘要。*'
              }
            />
          </div>
        ) : (
          <div className="flex h-full items-center justify-center text-[13px] text-ink-faint">
            请选择左侧协作团队 Muse 查看其滚动活动档案
          </div>
        )}
      </div>
    </div>
  )
}
