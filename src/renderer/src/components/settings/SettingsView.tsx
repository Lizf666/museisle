/**
 * Global Settings navigation shell composing Orchestrator, Proxies, MCP, and Memory tabs.
 *
 * Responsibility: render settings sidebar navigation and mount the active settings tab component
 * Features: settings navigation shell
 * Depends on: react, lucide-react, cn, useAppStore, OrchestratorSettingsTab, ProxySettingsTab, McpSettingsTab, MemorySettingsTab
 */

import { useState } from 'react'
import { Compass, Network, Palette, Server } from 'lucide-react'
import { cn } from '@/lib/cn'
import { type SettingsTab, useAppStore } from '@/store/useAppStore'
import { McpSettingsTab } from './McpSettingsTab'
import { MemorySettingsTab } from './MemorySettingsTab'
import { OrchestratorSettingsTab } from './OrchestratorSettingsTab'
import { ProxySettingsTab } from './ProxySettingsTab'

const SETTINGS_TABS: ReadonlyArray<{ id: SettingsTab; label: string; icon: typeof Compass }> = [
  { id: 'orchestrator', label: '协调者模型', icon: Compass },
  { id: 'proxies', label: '代理池与防连坐', icon: Network },
  { id: 'mcp', label: '本地 MCP 服务', icon: Server },
  { id: 'memory', label: '记忆与外观', icon: Palette }
]

export function SettingsView() {
  const settingsTab = useAppStore((s) => s.settingsTab)
  const openSettings = useAppStore((s) => s.openSettings)
  // Visited tabs stay mounted while hidden, so unsaved input and running checks survive a switch.
  const [visitedTabs, setVisitedTabs] = useState<readonly SettingsTab[]>([settingsTab])
  if (!visitedTabs.includes(settingsTab)) setVisitedTabs([...visitedTabs, settingsTab])

  return (
    <div className="flex h-full min-w-0 flex-1 bg-main">
      <div className="flex w-[216px] shrink-0 flex-col border-r border-line bg-canvas p-3">
        <h1 className="px-2.5 pb-3 text-[14.5px] font-semibold text-ink">全局设置</h1>
        <nav className="space-y-1">
          {SETTINGS_TABS.map((tab) => {
            const Icon = tab.icon
            const active = settingsTab === tab.id
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => openSettings(tab.id)}
                className={cn(
                  'press flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-[13px] font-medium transition-colors',
                  active
                    ? 'bg-active text-accent-700 shadow-soft'
                    : 'text-ink-secondary hover:bg-hover hover:text-ink'
                )}
              >
                <Icon className={cn('size-4', active ? 'text-accent-500' : 'text-ink-muted')} />
                <span>{tab.label}</span>
              </button>
            )
          })}
        </nav>
      </div>

      <div className="min-w-0 flex-1 overflow-y-auto px-7 py-6">
        <div className="mx-auto max-w-3xl">
          {visitedTabs.map((tab) => (
            <div key={tab} hidden={tab !== settingsTab} className="space-y-6">
              {tab === 'orchestrator' && <OrchestratorSettingsTab />}
              {tab === 'proxies' && <ProxySettingsTab active={tab === settingsTab} />}
              {tab === 'mcp' && <McpSettingsTab active={tab === settingsTab} />}
              {tab === 'memory' && <MemorySettingsTab />}
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}
