/**
 * Memory observer and Muse appearance theme settings tab.
 *
 * Responsibility: configure Track B manual observer granularity, automatic daily summary, and light/dark/system theme
 * Features: memory observer settings, theme switcher
 * Depends on: react, lucide-react, types, cn, useAppStore
 */

import { useEffect, useState } from 'react'
import { Moon, Palette, Save, Sun } from 'lucide-react'
import type { ManualObserverMode, ThemeMode } from '@shared/types'
import { cn } from '@/lib/cn'
import { useAppStore } from '@/store/useAppStore'

const OBSERVER_MODE_OPTIONS: ReadonlyArray<{
  id: ManualObserverMode
  title: string
  desc: string
}> = [
  {
    id: 'off',
    title: '关闭（仅记录派发任务 · 默认）',
    desc: '仅自动入账通过协调者、群聊与 MCP 派发的任务，不采集手动窗口聊天内容。'
  },
  {
    id: 'title_only',
    title: '仅会话标题',
    desc: '手动聊天静默 15 秒后，仅在每日日记追加一条会话主题标题。'
  },
  {
    id: 'summary',
    title: '完整轻量摘要',
    desc: '手动聊天静默 15 秒后，记录会话标题与最新一轮问答简要总结，增强协调者上下文感。'
  }
]

const THEME_OPTIONS: ReadonlyArray<{ id: ThemeMode; label: string; icon: typeof Moon }> = [
  { id: 'light', label: '浅色瓷白（默认）', icon: Sun },
  { id: 'dark', label: '深色石墨', icon: Moon },
  { id: 'system', label: '跟随系统', icon: Palette }
]

export function MemorySettingsTab() {
  const settings = useAppStore((s) => s.settings)
  const updateAppSettings = useAppStore((s) => s.updateAppSettings)
  const setTheme = useAppStore((s) => s.setTheme)
  const pushToast = useAppStore((s) => s.pushToast)

  const [manualObserverMode, setManualObserverMode] = useState<ManualObserverMode>(
    settings.memory.manualObserverMode
  )
  const [autoDailySummary, setAutoDailySummary] = useState(settings.memory.autoDailySummary)

  useEffect(() => {
    setManualObserverMode(settings.memory.manualObserverMode)
    setAutoDailySummary(settings.memory.autoDailySummary)
  }, [settings.memory])

  const handleSaveMemory = async () => {
    await updateAppSettings({
      memory: { ...settings.memory, manualObserverMode, autoDailySummary }
    })
    pushToast({ tone: 'success', title: '记忆采集设置已保存' })
  }

  return (
    <>
      <div>
        <h2 className="text-[16px] font-semibold text-ink">记忆采集与 Muse 外观主题</h2>
        <p className="mt-1 text-[12.5px] text-ink-muted">
          独立空间账号在主进程强制零采集，以下观察设置仅作用于「协作团队」账号。
        </p>
      </div>

      <div className="space-y-4 rounded-2xl border border-line bg-surface p-5 shadow-card">
        <div>
          <label className="mb-1.5 block text-[13px] font-semibold text-ink">
            手动聊天观察粒度（轨道 B）
          </label>
          <div className="space-y-2">
            {OBSERVER_MODE_OPTIONS.map((opt) => (
              <button
                key={opt.id}
                type="button"
                onClick={() => setManualObserverMode(opt.id)}
                className={cn(
                  'press flex w-full flex-col rounded-xl border p-3 text-left transition-colors',
                  manualObserverMode === opt.id
                    ? 'border-accent-500 bg-accent-50/70'
                    : 'border-line bg-main hover:border-line-strong'
                )}
              >
                <span className="text-[12.5px] font-semibold text-ink">{opt.title}</span>
                <span className="mt-0.5 text-[11.5px] text-ink-muted">{opt.desc}</span>
              </button>
            ))}
          </div>
        </div>

        <label className="flex cursor-pointer items-center gap-2 text-[12.5px] text-ink-secondary">
          <input
            type="checkbox"
            checked={autoDailySummary}
            onChange={(e) => setAutoDailySummary(e.target.checked)}
            className="accent-accent-600"
          />
          每日首次启动时自动压缩生成前一日日记总结
        </label>

        <div className="flex justify-end">
          <button
            type="button"
            onClick={() => void handleSaveMemory()}
            className="press inline-flex items-center gap-1.5 rounded-xl bg-accent-600 px-4 py-1.5 text-[12.5px] font-medium text-accent-fg hover:bg-accent-700"
          >
            <Save className="size-3.5" />
            保存记忆设置
          </button>
        </div>
      </div>

      <div className="space-y-3 rounded-2xl border border-line bg-surface p-5 shadow-card">
        <h3 className="text-[13.5px] font-semibold text-ink">界面主题（macOS 石墨瓷白）</h3>
        <div className="grid grid-cols-3 gap-2.5">
          {THEME_OPTIONS.map((item) => {
            const Icon = item.icon
            const active = settings.theme === item.id
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => void setTheme(item.id)}
                className={cn(
                  'press flex items-center justify-center gap-2 rounded-xl border px-3 py-2.5 text-[12.5px] font-medium transition-colors',
                  active
                    ? 'border-accent-500 bg-accent-50 text-accent-700 shadow-soft'
                    : 'border-line bg-main text-ink-secondary hover:border-line-strong hover:text-ink'
                )}
              >
                <Icon className={cn('size-4', active ? 'text-accent-500' : 'text-ink-muted')} />
                <span>{item.label}</span>
              </button>
            )
          })}
        </div>
      </div>
    </>
  )
}
