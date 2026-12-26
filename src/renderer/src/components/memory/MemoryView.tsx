import { useCallback, useEffect, useMemo, useState } from 'react'
import { BookOpen, Calendar, FileText, Lock, Save, Search, Sparkles, Users, X } from 'lucide-react'
import type { DiaryEntrySummary, MemorySearchHit } from '@shared/types'
import { MuseAvatar } from '@/components/common/BrandIcons'
import { MarkdownBlock } from '@/components/common/MarkdownBlock'
import { cn } from '@/lib/cn'
import { getMuseIsleApi } from '@/lib/ipcClient'
import { partitionAccounts } from '@/lib/accountGrouping'
import { useAppStore } from '@/store/useAppStore'

type MemoryTab = 'core' | 'diaries' | 'muses'

export function MemoryView() {
  const accounts = useAppStore((s) => s.accounts)
  const pushToast = useAppStore((s) => s.pushToast)

  const { team: teamAccounts } = useMemo(() => partitionAccounts(accounts), [accounts])

  const [activeTab, setActiveTab] = useState<MemoryTab>('core')

  // Core MEMORY.md state
  const [coreMarkdown, setCoreMarkdown] = useState('')
  const [coreDirty, setCoreDirty] = useState(false)
  const [corePreview, setCorePreview] = useState(false)
  const [savingCore, setSavingCore] = useState(false)

  // Diaries state
  const [diaries, setDiaries] = useState<DiaryEntrySummary[]>([])
  const [selectedDate, setSelectedDate] = useState<string>('')
  const [diaryMarkdown, setDiaryMarkdown] = useState('')
  const [diaryDirty, setDiaryDirty] = useState(false)
  const [savingDiary, setSavingDiary] = useState(false)
  const [summarizing, setSummarizing] = useState(false)

  // Team Muse archive state (strictly `team` only)
  const [selectedMuseId, setSelectedMuseId] = useState<string>('')
  const [museArchive, setMuseArchive] = useState('')

  // Global search state
  const [searchQuery, setSearchQuery] = useState('')
  const [searchHits, setSearchHits] = useState<MemorySearchHit[] | null>(null)
  const [searching, setSearching] = useState(false)

  const loadCoreAndDiaries = useCallback(async () => {
    const api = getMuseIsleApi()
    if (!api) return
    const [core, diaryList] = await Promise.all([
      api.memory.readCoreMemory().catch(() => ''),
      api.memory.listDiaries().catch(() => [] as DiaryEntrySummary[])
    ])
    setCoreMarkdown(core)
    setCoreDirty(false)
    setDiaries(diaryList)
    if (diaryList.length > 0 && !selectedDate) {
      setSelectedDate(diaryList[0]!.date)
    }
  }, [selectedDate])

  useEffect(() => {
    void loadCoreAndDiaries()
  }, [loadCoreAndDiaries])

  useEffect(() => {
    if (!selectedDate) return
    const api = getMuseIsleApi()
    if (!api) return
    void api.memory
      .readDiary(selectedDate)
      .then((content) => {
        setDiaryMarkdown(content)
        setDiaryDirty(false)
      })
      .catch(() => setDiaryMarkdown(''))
  }, [selectedDate])

  useEffect(() => {
    if (teamAccounts.length > 0 && !teamAccounts.some((a) => a.id === selectedMuseId)) {
      setSelectedMuseId(teamAccounts[0]!.id)
    }
  }, [teamAccounts, selectedMuseId])

  useEffect(() => {
    if (!selectedMuseId) {
      setMuseArchive('')
      return
    }
    const api = getMuseIsleApi()
    if (!api) return
    void api.memory
      .readMuseArchive(selectedMuseId)
      .then((content) => setMuseArchive(content))
      .catch(() => setMuseArchive(''))
  }, [selectedMuseId])

  const handleSaveCore = async () => {
    const api = getMuseIsleApi()
    if (!api) return
    setSavingCore(true)
    try {
      await api.memory.writeCoreMemory(coreMarkdown)
      setCoreDirty(false)
      pushToast({ tone: 'success', title: '长期记忆 (MEMORY.md) 已保存' })
    } catch (err) {
      pushToast({
        tone: 'error',
        title: '保存失败',
        detail: err instanceof Error ? err.message : String(err)
      })
    } finally {
      setSavingCore(false)
    }
  }

  const handleSaveDiary = async () => {
    const api = getMuseIsleApi()
    if (!api || !selectedDate) return
    setSavingDiary(true)
    try {
      await api.memory.writeDiary(selectedDate, diaryMarkdown)
      setDiaryDirty(false)
      pushToast({ tone: 'success', title: `日记 ${selectedDate} 已保存` })
    } catch (err) {
      pushToast({
        tone: 'error',
        title: '保存日记失败',
        detail: err instanceof Error ? err.message : String(err)
      })
    } finally {
      setSavingDiary(false)
    }
  }

  const handleSummarizeDiary = async () => {
    const api = getMuseIsleApi()
    if (!api || !selectedDate) return
    setSummarizing(true)
    try {
      await api.memory.summarizeDiary(selectedDate)
      const refreshed = await api.memory.readDiary(selectedDate)
      setDiaryMarkdown(refreshed)
      setDiaryDirty(false)
      const diaryList = await api.memory.listDiaries()
      setDiaries(diaryList)
      pushToast({ tone: 'success', title: `已生成 ${selectedDate} 当日总结` })
    } catch (err) {
      pushToast({
        tone: 'error',
        title: '生成当日总结失败',
        detail: err instanceof Error ? err.message : String(err)
      })
    } finally {
      setSummarizing(false)
    }
  }

  const handleSearch = async (e: React.FormEvent) => {
    e.preventDefault()
    const q = searchQuery.trim()
    if (!q) {
      setSearchHits(null)
      return
    }
    const api = getMuseIsleApi()
    if (!api) return
    setSearching(true)
    try {
      const hits = await api.memory.search(q, { limit: 30 })
      setSearchHits(hits)
    } finally {
      setSearching(false)
    }
  }

  const todayDate = new Date().toISOString().slice(0, 10)

  return (
    <div className="flex h-full min-w-0 flex-1 flex-col bg-main">
      {/* Header + Tabs + Global Search */}
      <header className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-line bg-surface px-5 py-3">
        <div className="flex items-center gap-3">
          <div className="flex items-center gap-2">
            <BookOpen className="size-4.5 text-accent-500" />
            <h1 className="text-[14.5px] font-semibold text-ink">记忆与每日日记</h1>
          </div>

          <div className="flex rounded-lg border border-line bg-sunken p-0.5 text-[12px]">
            <button
              type="button"
              onClick={() => {
                setActiveTab('core')
                setSearchHits(null)
              }}
              className={cn(
                'rounded-md px-2.5 py-1 font-medium transition-colors',
                activeTab === 'core'
                  ? 'bg-surface text-ink shadow-soft'
                  : 'text-ink-muted hover:text-ink'
              )}
            >
              长期记忆 (MEMORY.md)
            </button>
            <button
              type="button"
              onClick={() => {
                setActiveTab('diaries')
                setSearchHits(null)
              }}
              className={cn(
                'rounded-md px-2.5 py-1 font-medium transition-colors',
                activeTab === 'diaries'
                  ? 'bg-surface text-ink shadow-soft'
                  : 'text-ink-muted hover:text-ink'
              )}
            >
              每日日记 ({diaries.length})
            </button>
            <button
              type="button"
              onClick={() => {
                setActiveTab('muses')
                setSearchHits(null)
              }}
              className={cn(
                'rounded-md px-2.5 py-1 font-medium transition-colors',
                activeTab === 'muses'
                  ? 'bg-surface text-ink shadow-soft'
                  : 'text-ink-muted hover:text-ink'
              )}
            >
              团队 Muse 档案 ({teamAccounts.length})
            </button>
          </div>
        </div>

        {/* Global Memory & Diary Search */}
        <form onSubmit={(e) => void handleSearch(e)} className="relative flex items-center">
          <Search className="pointer-events-none absolute left-2.5 size-3.5 text-ink-muted" />
          <input
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="全文检索记忆与历史日记…"
            className="h-8 w-60 rounded-lg border border-line-strong bg-surface pr-7 pl-8 text-[12.5px] text-ink placeholder:text-ink-faint focus:border-accent-500"
          />
          {searchQuery && (
            <button
              type="button"
              onClick={() => {
                setSearchQuery('')
                setSearchHits(null)
              }}
              className="absolute right-2 text-ink-muted hover:text-ink"
            >
              <X className="size-3.5" />
            </button>
          )}
        </form>
      </header>

      {/* Search Results View */}
      {searchHits !== null ? (
        <div className="flex-1 overflow-y-auto p-5">
          <div className="mb-3 flex items-center justify-between">
            <h2 className="text-[13px] font-semibold text-ink">
              搜索 “{searchQuery}” 的结果 ({searchHits.length})
            </h2>
            <button
              type="button"
              onClick={() => setSearchHits(null)}
              className="text-[12px] text-accent-500 hover:underline"
            >
              返回编辑视图
            </button>
          </div>

          {searching ? (
            <div className="py-10 text-center text-[13px] text-ink-muted">正在检索本地索引…</div>
          ) : searchHits.length === 0 ? (
            <div className="py-10 text-center text-[13px] text-ink-faint">
              未找到包含该关键词的记忆或日记记录
            </div>
          ) : (
            <div className="space-y-2.5">
              {searchHits.map((hit, idx) => (
                <button
                  key={`${hit.fileName}-${idx}`}
                  type="button"
                  onClick={() => {
                    setSearchHits(null)
                    if (hit.source === 'memory') {
                      setActiveTab('core')
                    } else if (hit.source === 'diary' && hit.date) {
                      setActiveTab('diaries')
                      setSelectedDate(hit.date)
                    } else if (hit.source === 'muse' && hit.accountId) {
                      setActiveTab('muses')
                      setSelectedMuseId(hit.accountId)
                    }
                  }}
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
      ) : activeTab === 'core' ? (
        /* Tab 1: Long-Term Core Memory (MEMORY.md) */
        <div className="flex min-h-0 flex-1 flex-col">
          <div className="flex shrink-0 items-center justify-between border-b border-line bg-sunken/40 px-5 py-2">
            <div className="flex items-center gap-2 text-[12px] text-ink-muted">
              <FileText className="size-3.5" />
              <span>本地明文 Markdown，协调者每次推理时自动装配其核心摘要</span>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setCorePreview((v) => !v)}
                className="press rounded-lg border border-line bg-surface px-2.5 py-1 text-[12px] text-ink-secondary hover:text-ink"
              >
                {corePreview ? '切换为源码编辑' : '预览 Markdown'}
              </button>
              <button
                type="button"
                disabled={!coreDirty || savingCore}
                onClick={() => void handleSaveCore()}
                className="press inline-flex items-center gap-1.5 rounded-lg bg-accent-600 px-3 py-1 text-[12px] font-medium text-accent-fg hover:bg-accent-700 disabled:opacity-45"
              >
                <Save className="size-3.5" />
                {savingCore ? '保存中…' : coreDirty ? '保存修改' : '已保存'}
              </button>
            </div>
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto p-5">
            {corePreview ? (
              <div className="mx-auto max-w-3xl rounded-2xl border border-line bg-surface p-6 shadow-card">
                <MarkdownBlock content={coreMarkdown || '*MEMORY.md 暂无内容*'} />
              </div>
            ) : (
              <textarea
                value={coreMarkdown}
                onChange={(e) => {
                  setCoreMarkdown(e.target.value)
                  setCoreDirty(true)
                }}
                placeholder="# 长期记忆 (MEMORY.md)&#10;&#10;- 记录你的工作偏好、持续中的项目背景与各 Muse 的协作经验…"
                className="h-full w-full resize-none rounded-2xl border border-line bg-surface p-4 font-mono text-[13px] leading-6 text-ink shadow-soft placeholder:text-ink-faint focus:border-accent-500"
              />
            )}
          </div>
        </div>
      ) : activeTab === 'diaries' ? (
        /* Tab 2: Daily Diaries */
        <div className="flex min-h-0 flex-1">
          <div className="flex w-[224px] shrink-0 flex-col border-r border-line bg-canvas">
            <div className="flex items-center justify-between border-b border-line px-3 py-2.5 text-[12px] font-semibold text-ink-secondary">
              <span className="flex items-center gap-1.5">
                <Calendar className="size-3.5" />
                日期列表
              </span>
              {!diaries.some((d) => d.date === todayDate) && (
                <button
                  type="button"
                  onClick={() => setSelectedDate(todayDate)}
                  className="text-[11px] font-medium text-accent-500 hover:underline"
                >
                  打开今日
                </button>
              )}
            </div>
            <div className="flex-1 space-y-1 overflow-y-auto p-2">
              {diaries.length === 0 ? (
                <div className="px-2 py-6 text-center text-[12px] text-ink-faint">
                  暂无每日日记记录
                </div>
              ) : (
                diaries.map((entry) => (
                  <button
                    key={entry.date}
                    type="button"
                    onClick={() => setSelectedDate(entry.date)}
                    className={cn(
                      'press flex w-full items-center justify-between rounded-xl px-3 py-2 text-left text-[12.5px]',
                      selectedDate === entry.date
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
                {selectedDate ? `diaries/${selectedDate}.md` : '请选择日期'}
              </span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={!selectedDate || summarizing}
                  onClick={() => void handleSummarizeDiary()}
                  className="press inline-flex items-center gap-1.5 rounded-lg border border-accent-500/40 bg-accent-50 px-3 py-1 text-[12px] font-medium text-accent-700 hover:bg-accent-100 disabled:opacity-45"
                >
                  <Sparkles className="size-3.5" />
                  {summarizing ? '正在生成总结…' : '✨ 生成当日总结'}
                </button>
                <button
                  type="button"
                  disabled={!selectedDate || !diaryDirty || savingDiary}
                  onClick={() => void handleSaveDiary()}
                  className="press inline-flex items-center gap-1.5 rounded-lg bg-accent-600 px-3 py-1 text-[12px] font-medium text-accent-fg hover:bg-accent-700 disabled:opacity-45"
                >
                  <Save className="size-3.5" />
                  保存
                </button>
              </div>
            </div>

            <div className="min-h-0 flex-1 p-5">
              {selectedDate ? (
                <textarea
                  value={diaryMarkdown}
                  onChange={(e) => {
                    setDiaryMarkdown(e.target.value)
                    setDiaryDirty(true)
                  }}
                  placeholder={`# ${selectedDate} 每日协作日记\n\n通过协调者、群聊与 MCP 派发给协作团队 Muse 的任务将自动归档至此。`}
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
      ) : (
        /* Tab 3: Team Muse Archives (strictly excludes standalone) */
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
              {teamAccounts.length === 0 ? (
                <div className="px-2 py-6 text-center text-[12px] text-ink-faint">
                  暂无协作团队 Muse
                </div>
              ) : (
                teamAccounts.map((acc) => (
                  <button
                    key={acc.id}
                    type="button"
                    onClick={() => setSelectedMuseId(acc.id)}
                    className={cn(
                      'press flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left transition-colors',
                      selectedMuseId === acc.id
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
            {selectedMuseId ? (
              <div className="mx-auto max-w-3xl rounded-2xl border border-line bg-surface p-6 shadow-card">
                <MarkdownBlock
                  content={
                    museArchive ||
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
      )}
    </div>
  )
}
