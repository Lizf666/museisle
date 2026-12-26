/**
 * Global Ctrl+K command palette for searching accounts, rooms, and quick workspace actions.
 *
 * Responsibility: filter accounts/rooms by query and jump to accounts, rooms, modals, or settings
 * Features: quick search palette
 * Depends on: siteProviders, BrandIcons, accountGrouping, useAppStore
 */

import { useEffect, useMemo, useRef, useState } from 'react'
import { BookOpen, Compass, MessageSquare, Plus, Search, Settings } from 'lucide-react'
import { getSiteProviderSpec } from '@shared/siteProviders'
import type { MuseAccount, Room } from '@shared/types'
import { MuseAvatar } from '@/components/common/BrandIcons'
import { filterAccountsByQuery } from '@/lib/accountGrouping'
import { useAppStore } from '@/store/useAppStore'

function QuickWorkspaceJumps(props: {
  onOrchestrator: () => void
  onMemory: () => void
  onCreateAccount: () => void
  onSettings: () => void
}) {
  return (
    <div className="mb-2">
      <div className="px-2.5 py-1 text-[11px] font-semibold text-ink-muted">快捷入口</div>
      <div className="grid grid-cols-2 gap-1">
        <button
          type="button"
          onClick={props.onOrchestrator}
          className="flex items-center gap-2 rounded-lg px-2.5 py-2 text-left text-[12.5px] text-ink hover:bg-hover"
        >
          <Compass className="size-4 text-accent-500" />
          协调者工作台
        </button>
        <button
          type="button"
          onClick={props.onMemory}
          className="flex items-center gap-2 rounded-lg px-2.5 py-2 text-left text-[12.5px] text-ink hover:bg-hover"
        >
          <BookOpen className="size-4 text-ink-secondary" />
          记忆与每日日记
        </button>
        <button
          type="button"
          onClick={props.onCreateAccount}
          className="flex items-center gap-2 rounded-lg px-2.5 py-2 text-left text-[12.5px] text-ink hover:bg-hover"
        >
          <Plus className="size-4 text-accent-500" />
          添加隔离账号
        </button>
        <button
          type="button"
          onClick={props.onSettings}
          className="flex items-center gap-2 rounded-lg px-2.5 py-2 text-left text-[12.5px] text-ink hover:bg-hover"
        >
          <Settings className="size-4 text-ink-secondary" />
          全局设置与代理池
        </button>
      </div>
    </div>
  )
}

function MatchedAccountsSection({
  accounts,
  onSelect
}: {
  accounts: readonly MuseAccount[]
  onSelect: (accountId: string) => void
}) {
  if (accounts.length === 0) return null
  return (
    <div className="mb-2">
      <div className="px-2.5 py-1 text-[11px] font-semibold text-ink-muted">
        隔离账号 ({accounts.length})
      </div>
      <div className="space-y-0.5">
        {accounts.map((acc) => {
          const spec = getSiteProviderSpec(acc)
          const isStandalone = !spec.supportsTeamMode || acc.visibility === 'standalone'
          return (
            <button
              key={acc.id}
              type="button"
              onClick={() => onSelect(acc.id)}
              className="flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-left hover:bg-hover"
            >
              <div className="flex min-w-0 flex-1 items-center gap-2.5">
                <MuseAvatar
                  accountId={acc.id}
                  name={acc.name}
                  provider={acc.provider}
                  size={26}
                  isStandalone={isStandalone}
                />
                <div className="min-w-0 flex-1">
                  <div className="truncate text-[13px] font-medium text-ink">{acc.name}</div>
                  {acc.roleNote && (
                    <div className="truncate text-[11.5px] text-ink-muted">{acc.roleNote}</div>
                  )}
                </div>
              </div>
              <span className="shrink-0 rounded-md bg-sunken px-1.5 py-0.5 text-[10.5px] text-ink-muted">
                {spec.shortName} ·{' '}
                {!spec.supportsTeamMode ? '纯隔离' : isStandalone ? '独立空间' : '协作团队'}
              </span>
            </button>
          )
        })}
      </div>
    </div>
  )
}

function MatchedRoomsSection({
  rooms,
  onSelect
}: {
  rooms: readonly Room[]
  onSelect: (roomId: string) => void
}) {
  if (rooms.length === 0) return null
  return (
    <div>
      <div className="px-2.5 py-1 text-[11px] font-semibold text-ink-muted">
        协作群聊 ({rooms.length})
      </div>
      <div className="space-y-0.5">
        {rooms.map((room) => (
          <button
            key={room.id}
            type="button"
            onClick={() => onSelect(room.id)}
            className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left hover:bg-hover"
          >
            <MessageSquare className="size-3.5 text-ink-secondary" />
            <span className="truncate text-[13px] text-ink">{room.name}</span>
            <span className="ml-auto text-[11px] text-ink-faint">
              {room.memberAccountIds.length} 名成员
            </span>
          </button>
        ))}
      </div>
    </div>
  )
}

export function CommandPalette() {
  const open = useAppStore((s) => s.commandPaletteOpen)
  const initialQuery = useAppStore((s) => s.commandPaletteInitialQuery)
  const closeCommandPalette = useAppStore((s) => s.closeCommandPalette)
  const accounts = useAppStore((s) => s.accounts)
  const rooms = useAppStore((s) => s.rooms)
  const selectAccount = useAppStore((s) => s.selectAccount)
  const selectRoom = useAppStore((s) => s.selectRoom)
  const setActiveRoute = useAppStore((s) => s.setActiveRoute)
  const openSettings = useAppStore((s) => s.openSettings)
  const openCreateAccountModal = useAppStore((s) => s.openCreateAccountModal)

  const [query, setQuery] = useState('')
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (!open) return
    setQuery(initialQuery)
    requestAnimationFrame(() => inputRef.current?.focus())
  }, [open, initialQuery])

  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') closeCommandPalette()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, closeCommandPalette])

  const matchedAccounts = useMemo(() => filterAccountsByQuery(accounts, query), [accounts, query])
  const matchedRooms = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return rooms
    return rooms.filter(
      (r) => r.name.toLowerCase().includes(q) || (r.description ?? '').toLowerCase().includes(q)
    )
  }, [rooms, query])

  if (!open) return null

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center bg-black/30 pt-[12vh] backdrop-blur-[3px] dark:bg-black/55"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) closeCommandPalette()
      }}
    >
      <div className="animate-palette-in w-full max-w-[520px] overflow-hidden rounded-2xl border border-line-strong bg-surface shadow-dialog">
        <div className="flex items-center gap-2.5 border-b border-line px-4 py-3">
          <Search className="size-4 text-ink-muted" />
          <input
            ref={inputRef}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索 Muse / Hark / Hey Momo 账号、身份备注、群聊或命令…"
            className="min-w-0 flex-1 bg-transparent text-[13.5px] text-ink placeholder:text-ink-faint"
          />
          <kbd className="rounded border border-line bg-sunken px-1.5 py-0.5 font-mono text-[10px] text-ink-muted">
            ESC
          </kbd>
        </div>

        <div className="max-h-[420px] overflow-y-auto p-2">
          {!query.trim() && (
            <QuickWorkspaceJumps
              onOrchestrator={() => {
                closeCommandPalette()
                setActiveRoute('orchestrator')
              }}
              onMemory={() => {
                closeCommandPalette()
                setActiveRoute('memory')
              }}
              onCreateAccount={() => {
                closeCommandPalette()
                openCreateAccountModal('team', 'muse')
              }}
              onSettings={() => {
                closeCommandPalette()
                openSettings()
              }}
            />
          )}

          <MatchedAccountsSection
            accounts={matchedAccounts}
            onSelect={(id) => {
              closeCommandPalette()
              selectAccount(id)
            }}
          />

          <MatchedRoomsSection
            rooms={matchedRooms}
            onSelect={(id) => {
              closeCommandPalette()
              void selectRoom(id)
            }}
          />

          {matchedAccounts.length === 0 && matchedRooms.length === 0 && (
            <div className="py-8 text-center text-[12.5px] text-ink-muted">
              没有找到匹配的账号或群聊
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
