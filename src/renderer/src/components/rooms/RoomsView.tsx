/**
 * Collaborative rooms workspace combining the room list sidebar, active chat pane, and room editor modal.
 *
 * Responsibility: list collaborative rooms, track selection, and coordinate room CRUD and messaging
 * Features: collaborative multi-Muse rooms
 * Depends on: accountGrouping, cn, useAppStore, RoomChatPane, RoomEditorModal
 */

import { useEffect, useMemo, useState } from 'react'
import { MessageSquare, Plus } from 'lucide-react'
import type { Room, RoomMode } from '@shared/types'
import { partitionAccounts } from '@/lib/accountGrouping'
import { cn } from '@/lib/cn'
import { useAppStore } from '@/store/useAppStore'
import { RoomChatPane } from './RoomChatPane'
import { RoomEditorModal } from './RoomEditorModal'

export function RoomsView() {
  const accounts = useAppStore((s) => s.accounts)
  const rooms = useAppStore((s) => s.rooms)
  const selectedRoomId = useAppStore((s) => s.selectedRoomId)
  const roomMessages = useAppStore((s) => s.roomMessages)
  const settings = useAppStore((s) => s.settings)
  const selectRoom = useAppStore((s) => s.selectRoom)
  const updateRoom = useAppStore((s) => s.updateRoom)
  const deleteRoom = useAppStore((s) => s.deleteRoom)
  const sendRoomMessage = useAppStore((s) => s.sendRoomMessage)

  const [modalOpen, setModalOpen] = useState(false)
  const [editingRoom, setEditingRoom] = useState<Room | null>(null)
  const [composer, setComposer] = useState('')
  const [sending, setSending] = useState(false)

  const { team: teamAccounts } = useMemo(() => partitionAccounts(accounts), [accounts])
  const activeRoom = useMemo(
    () => rooms.find((r) => r.id === selectedRoomId) ?? rooms[0] ?? null,
    [rooms, selectedRoomId]
  )
  const roomMembers = useMemo(() => {
    if (!activeRoom) return []
    const set = new Set(activeRoom.memberAccountIds)
    return teamAccounts.filter((acc) => set.has(acc.id))
  }, [activeRoom, teamAccounts])
  const messages = activeRoom ? (roomMessages[activeRoom.id] ?? []) : []

  useEffect(() => {
    if (activeRoom && activeRoom.id !== selectedRoomId) {
      void selectRoom(activeRoom.id)
    }
  }, [activeRoom, selectedRoomId, selectRoom])

  const openCreateModal = () => {
    setEditingRoom(null)
    setModalOpen(true)
  }

  const handleSend = async () => {
    if (!activeRoom || !composer.trim() || sending) return
    const content = composer.trim()
    setComposer('')
    setSending(true)
    try {
      await sendRoomMessage(activeRoom.id, content)
    } finally {
      setSending(false)
    }
  }

  const toggleRoomMode = async (mode: RoomMode) => {
    if (!activeRoom || activeRoom.mode === mode) return
    await updateRoom(activeRoom.id, { mode, orchestratorEnabled: mode === 'orchestrator_led' })
  }

  return (
    <div className="flex h-full min-w-0 flex-1 bg-main">
      <div className="flex w-[244px] shrink-0 flex-col border-r border-line bg-canvas">
        <div className="flex items-center justify-between border-b border-line px-3.5 py-3">
          <span className="text-[13px] font-semibold text-ink">协作群聊 ({rooms.length})</span>
          <button
            type="button"
            onClick={openCreateModal}
            className="press flex items-center gap-1 rounded-lg bg-accent-600 px-2 py-1 text-[11.5px] font-medium text-accent-fg hover:bg-accent-700"
          >
            <Plus className="size-3" />
            新建
          </button>
        </div>

        <div className="flex-1 space-y-1 overflow-y-auto p-2">
          {rooms.length === 0 ? (
            <div className="px-3 py-8 text-center text-[12px] text-ink-faint">
              点击右上角创建首个多 Muse 协作群聊
            </div>
          ) : (
            rooms.map((room) => (
              <button
                key={room.id}
                type="button"
                onClick={() => void selectRoom(room.id)}
                className={cn(
                  'press flex w-full flex-col rounded-xl px-3 py-2.5 text-left transition-colors',
                  activeRoom?.id === room.id
                    ? 'bg-active text-accent-700 shadow-soft'
                    : 'hover:bg-hover'
                )}
              >
                <div className="flex items-center justify-between gap-1.5">
                  <span className="truncate text-[13px] font-medium text-ink">{room.name}</span>
                  <span className="shrink-0 text-[10.5px] text-ink-muted">
                    {room.mode === 'orchestrator_led' ? '🧭' : '🎯'}
                  </span>
                </div>
                <div className="mt-0.5 flex items-center gap-2 text-[11px] text-ink-muted">
                  <span>{room.memberAccountIds.length} 名协作 Muse</span>
                  <span>·</span>
                  <span>{room.mode === 'orchestrator_led' ? '协调者领衔' : '手动 @ 点名'}</span>
                </div>
              </button>
            ))
          )}
        </div>
      </div>

      {activeRoom ? (
        <RoomChatPane
          room={activeRoom}
          roomMembers={roomMembers}
          messages={messages}
          staggerMinMs={settings.isolation.staggerMinMs}
          staggerMaxMs={settings.isolation.staggerMaxMs}
          composer={composer}
          sending={sending}
          onComposerChange={setComposer}
          onAppendMention={(memberName) =>
            setComposer((prev) => `${prev}${prev ? ' ' : ''}@${memberName} `)
          }
          onSend={() => void handleSend()}
          onToggleMode={(mode) => void toggleRoomMode(mode)}
          onEdit={() => {
            setEditingRoom(activeRoom)
            setModalOpen(true)
          }}
          onDelete={() => void deleteRoom(activeRoom.id)}
        />
      ) : (
        <div className="flex flex-1 flex-col items-center justify-center p-8 text-center">
          <MessageSquare className="mb-3 size-10 text-ink-faint" />
          <h2 className="text-[15px] font-semibold text-ink">尚未创建协作群聊</h2>
          <p className="mt-1 max-w-sm text-[12.5px] text-ink-secondary">
            将多个协作团队 Muse 拉入同一群聊，支持「协调者领衔」拆解汇总，或「手动 @
            点名」错峰并行提问。
          </p>
          <button
            type="button"
            onClick={openCreateModal}
            className="press mt-4 inline-flex items-center gap-1.5 rounded-xl bg-accent-600 px-4 py-2 text-[13px] font-medium text-accent-fg hover:bg-accent-700"
          >
            <Plus className="size-4" />
            创建协作群聊
          </button>
        </div>
      )}

      <RoomEditorModal
        open={modalOpen}
        editingRoom={editingRoom}
        teamAccounts={teamAccounts}
        onClose={() => setModalOpen(false)}
      />
    </div>
  )
}
