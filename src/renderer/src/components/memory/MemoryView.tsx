/**
 * Memory and daily diaries workspace with global full-text search.
 *
 * Responsibility: load and save MEMORY.md, daily diaries, and team Muse archives across tabs
 * Features: local memory management, daily diaries, full-text memory search
 * Depends on: accountGrouping, ipcClient, useAppStore, MemoryPanels
 */

import { useCallback, useEffect, useMemo, useState } from 'react'
import { BookOpen, Search, X } from 'lucide-react'
import type { DiaryEntrySummary, MemorySearchHit } from '@shared/types'
import { partitionAccounts } from '@/lib/accountGrouping'
import { cn } from '@/lib/cn'
import { getMuseIsleApi } from '@/lib/ipcClient'
import { useAppStore } from '@/store/useAppStore'
import {
  CoreMemoryEditorPanel,
  DailyDiariesPanel,
  MemorySearchResultsPanel,
  TeamMuseArchivesPanel
} from './MemoryPanels'

type MemoryTab = 'core' | 'diaries' | 'muses'

const SEARCH_RESULT_LIMIT = 30

function useMemoryData(teamAccounts: ReturnType<typeof partitionAccounts>['team']) {
  const pushToast = useAppStore((s) => s.pushToast)

  const [coreMarkdown, setCoreMarkdown] = useState('')
  const [coreDirty, setCoreDirty] = useState(false)
  const [corePreview, setCorePreview] = useState(false)
  const [savingCore, setSavingCore] = useState(false)

  const [diaries, setDiaries] = useState<DiaryEntrySummary[]>([])
  const [selectedDate, setSelectedDate] = useState('')
  const [diaryMarkdown, setDiaryMarkdown] = useState('')
  const [diaryDirty, setDiaryDirty] = useState(false)
  const [savingDiary, setSavingDiary] = useState(false)
  const [summarizing, setSummarizing] = useState(false)

  const [selectedMuseId, setSelectedMuseId] = useState('')
  const [museArchive, setMuseArchive] = useState('')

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
    if (diaryList.length > 0 && !selectedDate) setSelectedDate(diaryList[0]!.date)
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
      setDiaryMarkdown(await api.memory.readDiary(selectedDate))
      setDiaryDirty(false)
      setDiaries(await api.memory.listDiaries())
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

  return {
    coreMarkdown,
    setCoreMarkdown,
    coreDirty,
    setCoreDirty,
    corePreview,
    setCorePreview,
    savingCore,
    diaries,
    selectedDate,
    setSelectedDate,
    diaryMarkdown,
    setDiaryMarkdown,
    diaryDirty,
    setDiaryDirty,
    savingDiary,
    summarizing,
    selectedMuseId,
    setSelectedMuseId,
    museArchive,
    handleSaveCore,
    handleSaveDiary,
    handleSummarizeDiary
  }
}

export function MemoryView() {
  const accounts = useAppStore((s) => s.accounts)
  const { team: teamAccounts } = useMemo(() => partitionAccounts(accounts), [accounts])

  const [activeTab, setActiveTab] = useState<MemoryTab>('core')
  const [searchQuery, setSearchQuery] = useState('')
  const [searchHits, setSearchHits] = useState<MemorySearchHit[] | null>(null)
  const [searching, setSearching] = useState(false)

  const data = useMemoryData(teamAccounts)
  const todayDate = new Date().toISOString().slice(0, 10)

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
      setSearchHits(await api.memory.search(q, { limit: SEARCH_RESULT_LIMIT }))
    } finally {
      setSearching(false)
    }
  }

  const handleSelectHit = (hit: MemorySearchHit) => {
    setSearchHits(null)
    if (hit.source === 'memory') {
      setActiveTab('core')
    } else if (hit.source === 'diary' && hit.date) {
      setActiveTab('diaries')
      data.setSelectedDate(hit.date)
    } else if (hit.source === 'muse' && hit.accountId) {
      setActiveTab('muses')
      data.setSelectedMuseId(hit.accountId)
    }
  }

  const tabs: Array<{ id: MemoryTab; label: string }> = [
    { id: 'core', label: '长期记忆 (MEMORY.md)' },
    { id: 'diaries', label: `每日日记 (${data.diaries.length})` },
    { id: 'muses', label: `团队 Muse 档案 (${teamAccounts.length})` }
  ]

  return (
    <div className="flex h-full min-w-0 flex-1 flex-col bg-main">
      <header className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-line bg-surface px-5 py-3">
        <div className="flex items-center gap-3">
          <div className="flex items-center gap-2">
            <BookOpen className="size-4.5 text-accent-500" />
            <h1 className="text-[14.5px] font-semibold text-ink">记忆与每日日记</h1>
          </div>

          <div className="flex rounded-lg border border-line bg-sunken p-0.5 text-[12px]">
            {tabs.map((tab) => (
              <button
                key={tab.id}
                type="button"
                onClick={() => {
                  setActiveTab(tab.id)
                  setSearchHits(null)
                }}
                className={cn(
                  'rounded-md px-2.5 py-1 font-medium transition-colors',
                  activeTab === tab.id
                    ? 'bg-surface text-ink shadow-soft'
                    : 'text-ink-muted hover:text-ink'
                )}
              >
                {tab.label}
              </button>
            ))}
          </div>
        </div>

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

      {searchHits !== null ? (
        <MemorySearchResultsPanel
          query={searchQuery}
          searching={searching}
          hits={searchHits}
          onBack={() => setSearchHits(null)}
          onSelectHit={handleSelectHit}
        />
      ) : activeTab === 'core' ? (
        <CoreMemoryEditorPanel
          markdown={data.coreMarkdown}
          dirty={data.coreDirty}
          preview={data.corePreview}
          saving={data.savingCore}
          onTogglePreview={() => data.setCorePreview((v) => !v)}
          onChange={(value) => {
            data.setCoreMarkdown(value)
            data.setCoreDirty(true)
          }}
          onSave={() => void data.handleSaveCore()}
        />
      ) : activeTab === 'diaries' ? (
        <DailyDiariesPanel
          diaries={data.diaries}
          todayDate={todayDate}
          selectedDate={data.selectedDate}
          markdown={data.diaryMarkdown}
          dirty={data.diaryDirty}
          saving={data.savingDiary}
          summarizing={data.summarizing}
          onSelectDate={data.setSelectedDate}
          onChange={(value) => {
            data.setDiaryMarkdown(value)
            data.setDiaryDirty(true)
          }}
          onSave={() => void data.handleSaveDiary()}
          onSummarize={() => void data.handleSummarizeDiary()}
        />
      ) : (
        <TeamMuseArchivesPanel
          teamAccounts={teamAccounts}
          selectedMuseId={data.selectedMuseId}
          archiveMarkdown={data.museArchive}
          onSelectMuse={data.setSelectedMuseId}
        />
      )}
    </div>
  )
}
