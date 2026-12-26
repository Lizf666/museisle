import { useEffect, useMemo, useRef, useState } from 'react'
import {
  AtSign,
  Compass,
  Lock,
  MessageSquare,
  Pencil,
  Plus,
  Send,
  Timer,
  Trash2,
  Users,
  X
} from 'lucide-react'
import type { MuseAccount, Room, RoomMode } from '@shared/types'
import { MuseAvatar } from '@/components/common/BrandIcons'
import { MarkdownBlock } from '@/components/common/MarkdownBlock'
import { cn } from '@/lib/cn'
import { formatShortTime, partitionAccounts } from '@/lib/accountGrouping'
import { extractActiveMentionQuery, parseMentions } from '@/lib/roomMentions'
import { useAppStore } from '@/store/useAppStore'

interface RoomModalProps {
  open: boolean
  editingRoom: Room | null
  teamAccounts: MuseAccount[]
  onClose: () => void
}

function RoomEditorModal({ open, editingRoom, teamAccounts, onClose }: RoomModalProps) {
  const createRoom = useAppStore((s) => s.createRoom)
  const updateRoom = useAppStore((s) => s.updateRoom)
  const acquireOverlayLock = useAppStore((s) => s.acquireOverlayLock)

  const [name, setName] = useState('')
  const [description, setDescription] = useState('')
  const [mode, setMode] = useState<RoomMode>('orchestrator_led')
  const [selectedIds, setSelectedIds] = useState<string[]>([])
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    if (!open) return
    return acquireOverlayLock()
  }, [open, acquireOverlayLock])

  useEffect(() => {
    if (!open) return
    if (editingRoom) {
      setName(editingRoom.name)
      setDescription(editingRoom.description ?? '')
      setMode(editingRoom.mode)
      setSelectedIds(editingRoom.memberAccountIds)
    } else {
      setName('')
      setDescription('')
      setMode('orchestrator_led')
      setSelectedIds(teamAccounts.map((a) => a.id))
    }
  }, [open, editingRoom, teamAccounts])

  if (!open) return null

  const toggleMember = (id: string) => {
    setSelectedIds((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]
    )
  }

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!name.trim()) return
    setSaving(true)
    try {
      if (editingRoom) {
        await updateRoom(editingRoom.id, {
          name: name.trim(),
          description: description.trim() || undefined,
          mode,
          memberAccountIds: selectedIds,
          orchestratorEnabled: mode === 'orchestrator_led'
        })
      } else {
        await createRoom({
          name: name.trim(),
          description: description.trim() || undefined,
          mode,
          memberAccountIds: selectedIds,
          orchestratorEnabled: mode === 'orchestrator_led'
        })
      }
      onClose()
    } finally {
      setSaving(false)
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/30 p-4 backdrop-blur-[3px] dark:bg-black/55"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
    >
      <div className="animate-dialog-rise w-full max-w-[480px] overflow-hidden rounded-2xl border border-line-strong bg-surface shadow-dialog">
        <div className="flex items-center justify-between border-b border-line px-5 py-3.5">
          <h2 className="text-[15px] font-semibold text-ink">
            {editingRoom ? '编辑协作群聊' : '新建协作群聊'}
          </h2>
          <button
            type="button"
            onClick={onClose}
            className="press-icon grid size-7 place-items-center rounded-lg text-ink-muted hover:bg-hover hover:text-ink"
          >
            <X className="size-4" />
          </button>
        </div>

        <form onSubmit={(e) => void handleSubmit(e)} className="space-y-4 px-5 py-4">
          <div>
            <label className="mb-1 block text-[12.5px] font-medium text-ink">群聊名称</label>
            <input
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="例如：架构评审与调研小组"
              autoFocus
              className="w-full rounded-xl border border-line-strong bg-main px-3 py-2 text-[13px] text-ink"
            />
          </div>

          <div>
            <label className="mb-1 block text-[12.5px] font-medium text-ink">
              群聊简介（可选）
            </label>
            <input
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="用于多 Muse 错峰讨论与交叉验证"
              className="w-full rounded-xl border border-line-strong bg-main px-3 py-2 text-[13px] text-ink"
            />
          </div>

          <div>
            <label className="mb-1.5 block text-[12.5px] font-medium text-ink">协作模式</label>
            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={() => setMode('orchestrator_led')}
                className={cn(
                  'press rounded-xl border p-2.5 text-left',
                  mode === 'orchestrator_led'
                    ? 'border-accent-500 bg-accent-50/70'
                    : 'border-line bg-main hover:border-line-strong'
                )}
              >
                <div className="text-[12.5px] font-semibold text-ink">🧭 协调者领衔</div>
                <div className="mt-0.5 text-[11px] text-ink-muted">协调者拆解需求并 @ 分派汇总</div>
              </button>
              <button
                type="button"
                onClick={() => setMode('manual_mention')}
                className={cn(
                  'press rounded-xl border p-2.5 text-left',
                  mode === 'manual_mention'
                    ? 'border-accent-500 bg-accent-50/70'
                    : 'border-line bg-main hover:border-line-strong'
                )}
              >
                <div className="text-[12.5px] font-semibold text-ink">🎯 手动 @ 点名</div>
                <div className="mt-0.5 text-[11px] text-ink-muted">
                  零协调模型开销，直接 @ 指定 Muse
                </div>
              </button>
            </div>
          </div>

          <div>
            <div className="mb-1.5 flex items-center justify-between">
              <label className="text-[12.5px] font-medium text-ink">
                群成员（仅限协作团队 Muse）
              </label>
              <span className="text-[11px] text-ink-muted">已选 {selectedIds.length} 人</span>
            </div>

            <div className="mb-2 flex items-center gap-1.5 rounded-lg bg-[var(--color-standalone-bg)] px-2.5 py-1.5 text-[11px] text-[var(--color-standalone-ink)]">
              <Lock className="size-3 shrink-0" />
              <span>🔒 独立空间账号受主进程硬隔离保护，无法加入群聊。</span>
            </div>

            <div className="max-h-44 space-y-1 overflow-y-auto rounded-xl border border-line bg-main p-2">
              {teamAccounts.length === 0 ? (
                <div className="py-4 text-center text-[12px] text-ink-faint">
                  暂无可用的协作团队 Muse 账号
                </div>
              ) : (
                teamAccounts.map((acc) => {
                  const checked = selectedIds.includes(acc.id)
                  return (
                    <label
                      key={acc.id}
                      className="flex cursor-pointer items-center gap-2.5 rounded-lg px-2 py-1.5 hover:bg-hover"
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => toggleMember(acc.id)}
                        className="accent-accent-600"
                      />
                      <MuseAvatar accountId={acc.id} name={acc.name} size={24} />
                      <div className="min-w-0 flex-1">
                        <div className="text-[12.5px] font-medium text-ink">{acc.name}</div>
                        <div className="truncate text-[11px] text-ink-muted">
                          {acc.roleNote || '未填写身份备注'}
                        </div>
                      </div>
                    </label>
                  )
                })
              )}
            </div>
          </div>

          <div className="flex justify-end gap-2 pt-1">
            <button
              type="button"
              onClick={onClose}
              className="press rounded-xl border border-line-strong px-3.5 py-1.5 text-[12.5px] text-ink-secondary hover:bg-hover"
            >
              取消
            </button>
            <button
              type="submit"
              disabled={saving || !name.trim()}
              className="press rounded-xl bg-accent-600 px-4 py-1.5 text-[12.5px] font-medium text-accent-fg hover:bg-accent-700 disabled:opacity-50"
            >
              {saving ? '保存中…' : editingRoom ? '保存设置' : '创建群聊'}
            </button>
          </div>
        </form>
      </div>
    </div>
  )
}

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
  const [caretPos, setCaretPos] = useState(0)
  const [sending, setSending] = useState(false)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const endRef = useRef<HTMLDivElement>(null)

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

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: 'smooth' })
  }, [messages.length])

  const mentionMatch = useMemo(
    () => extractActiveMentionQuery(composer, caretPos),
    [composer, caretPos]
  )

  const mentionSuggestions = useMemo(() => {
    if (!mentionMatch) return []
    const q = mentionMatch.query.toLowerCase()
    return roomMembers.filter(
      (acc) => acc.name.toLowerCase().includes(q) || acc.roleNote.toLowerCase().includes(q)
    )
  }, [mentionMatch, roomMembers])

  const detectedMentions = useMemo(
    () => parseMentions(composer, roomMembers),
    [composer, roomMembers]
  )

  const insertMention = (acc: MuseAccount) => {
    if (!mentionMatch) return
    const before = composer.slice(0, mentionMatch.start)
    const after = composer.slice(caretPos)
    const nextText = `${before}@${acc.name} ${after}`
    const nextPos = before.length + acc.name.length + 2
    setComposer(nextText)
    setCaretPos(nextPos)
    requestAnimationFrame(() => {
      textareaRef.current?.focus()
      textareaRef.current?.setSelectionRange(nextPos, nextPos)
    })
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
    await updateRoom(activeRoom.id, {
      mode,
      orchestratorEnabled: mode === 'orchestrator_led'
    })
  }

  return (
    <div className="flex h-full min-w-0 flex-1 bg-main">
      {/* Left Room List */}
      <div className="flex w-[244px] shrink-0 flex-col border-r border-line bg-canvas">
        <div className="flex items-center justify-between border-b border-line px-3.5 py-3">
          <span className="text-[13px] font-semibold text-ink">协作群聊 ({rooms.length})</span>
          <button
            type="button"
            onClick={() => {
              setEditingRoom(null)
              setModalOpen(true)
            }}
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
            rooms.map((room) => {
              const selected = activeRoom?.id === room.id
              return (
                <button
                  key={room.id}
                  type="button"
                  onClick={() => void selectRoom(room.id)}
                  className={cn(
                    'press flex w-full flex-col rounded-xl px-3 py-2.5 text-left transition-colors',
                    selected ? 'bg-active text-accent-700 shadow-soft' : 'hover:bg-hover'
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
              )
            })
          )}
        </div>
      </div>

      {/* Right Active Room Stream */}
      {activeRoom ? (
        <div className="flex min-w-0 flex-1 flex-col">
          {/* Room Header */}
          <header className="flex shrink-0 items-center justify-between gap-3 border-b border-line bg-surface px-5 py-3">
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <h1 className="truncate text-[14.5px] font-semibold text-ink">{activeRoom.name}</h1>
                <span className="inline-flex items-center gap-1 rounded-full bg-sunken px-2 py-0.5 text-[11px] text-ink-secondary">
                  <Users className="size-3" />
                  {roomMembers.length} 名成员
                </span>
              </div>
              {activeRoom.description && (
                <p className="mt-0.5 truncate text-[11.5px] text-ink-muted">
                  {activeRoom.description}
                </p>
              )}
            </div>

            <div className="flex shrink-0 items-center gap-2">
              {/* Mode Segmented Toggle */}
              <div className="flex rounded-lg border border-line bg-sunken p-0.5 text-[11.5px]">
                <button
                  type="button"
                  onClick={() => void toggleRoomMode('orchestrator_led')}
                  className={cn(
                    'rounded-md px-2.5 py-1 font-medium transition-colors',
                    activeRoom.mode === 'orchestrator_led'
                      ? 'bg-surface text-ink shadow-soft'
                      : 'text-ink-muted hover:text-ink'
                  )}
                >
                  🧭 协调者领衔
                </button>
                <button
                  type="button"
                  onClick={() => void toggleRoomMode('manual_mention')}
                  className={cn(
                    'rounded-md px-2.5 py-1 font-medium transition-colors',
                    activeRoom.mode === 'manual_mention'
                      ? 'bg-surface text-ink shadow-soft'
                      : 'text-ink-muted hover:text-ink'
                  )}
                >
                  🎯 手动 @ 点名
                </button>
              </div>

              <button
                type="button"
                title="编辑群聊与成员"
                onClick={() => {
                  setEditingRoom(activeRoom)
                  setModalOpen(true)
                }}
                className="press-icon grid size-8 place-items-center rounded-lg border border-line text-ink-muted hover:bg-hover hover:text-ink"
              >
                <Pencil className="size-3.5" />
              </button>
              <button
                type="button"
                title="删除群聊"
                onClick={() => void deleteRoom(activeRoom.id)}
                className="press-icon grid size-8 place-items-center rounded-lg border border-line text-ink-muted hover:bg-status-error/10 hover:text-status-error-ink"
              >
                <Trash2 className="size-3.5" />
              </button>
            </div>
          </header>

          {/* Staggered anti-correlation strip */}
          <div className="flex shrink-0 items-center justify-between gap-2 border-b border-line bg-sunken/50 px-5 py-1.5 text-[11.5px] text-ink-muted">
            <div className="flex items-center gap-1.5 overflow-x-auto">
              <span>成员:</span>
              {roomMembers.map((m) => (
                <button
                  key={m.id}
                  type="button"
                  onClick={() => setComposer((prev) => `${prev}${prev ? ' ' : ''}@${m.name} `)}
                  title={m.roleNote || '点击快捷 @'}
                  className="inline-flex shrink-0 items-center gap-1 rounded-full border border-line bg-surface py-0.5 pr-2 pl-1 text-[11px] text-ink-secondary shadow-hairline hover:border-accent-500/40 hover:text-ink"
                >
                  <MuseAvatar accountId={m.id} name={m.name} size={16} />
                  <span>@{m.name}</span>
                </button>
              ))}
            </div>
            <span className="flex shrink-0 items-center gap-1 text-[11px] tabular-nums">
              <Timer className="size-3 text-accent-500" />
              错峰抖动 {Math.round(settings.isolation.staggerMinMs / 1000)}~
              {Math.round(settings.isolation.staggerMaxMs / 1000)}s
            </span>
          </div>

          {/* Messages */}
          <div className="flex-1 overflow-y-auto px-5 py-4">
            {messages.length === 0 ? (
              <div className="flex h-full flex-col items-center justify-center text-center text-ink-muted">
                <MessageSquare className="mb-2 size-8 opacity-40" />
                <p className="text-[13px] font-medium text-ink-secondary">
                  {activeRoom.mode === 'orchestrator_led'
                    ? '在群内发布目标，内置协调者会自动拆解并错峰 @ 分派给群内 Muse'
                    : '输入 @ 即可点名一个或多个协作 Muse 错峰并发回复'}
                </p>
              </div>
            ) : (
              <div className="mx-auto max-w-3xl space-y-3.5">
                {messages.map((msg) => {
                  if (msg.role === 'user') {
                    return (
                      <div key={msg.id} className="flex justify-end">
                        <div className="max-w-[80%] rounded-2xl rounded-tr-sm bg-accent-600 px-4 py-2.5 text-[13.5px] text-accent-fg shadow-soft">
                          <div className="whitespace-pre-wrap break-words">{msg.content}</div>
                        </div>
                      </div>
                    )
                  }

                  if (msg.role === 'system') {
                    return (
                      <div key={msg.id} className="text-center text-[11.5px] text-ink-muted">
                        {msg.content}
                      </div>
                    )
                  }

                  const isOrch = msg.role === 'orchestrator'

                  return (
                    <div key={msg.id} className="flex items-start gap-2.5">
                      {isOrch ? (
                        <div className="mt-0.5 grid size-8 shrink-0 place-items-center rounded-xl bg-accent-50 text-accent-600 shadow-hairline">
                          <Compass className="size-4" />
                        </div>
                      ) : (
                        <MuseAvatar
                          accountId={msg.authorId ?? msg.authorName}
                          name={msg.authorName}
                          size={32}
                          className="mt-0.5"
                        />
                      )}

                      <div className="min-w-0 flex-1">
                        <div className="mb-1 flex items-center gap-2 text-[11.5px]">
                          <span className="font-semibold text-ink">{msg.authorName}</span>
                          <span className="rounded bg-sunken px-1.5 py-0.5 text-[10px] text-ink-muted">
                            {isOrch ? '协调者' : 'Muse'}
                          </span>
                          <span className="text-ink-faint">{formatShortTime(msg.createdAt)}</span>
                          {msg.status === 'streaming' && (
                            <span className="shimmer-text text-[11px]">生成中…</span>
                          )}
                        </div>
                        <div
                          className={cn(
                            'rounded-2xl rounded-tl-sm border px-4 py-2.5 shadow-soft',
                            isOrch
                              ? 'border-accent-500/25 bg-accent-50/45'
                              : 'border-line bg-surface'
                          )}
                        >
                          <MarkdownBlock content={msg.content} />
                        </div>
                      </div>
                    </div>
                  )
                })}
                <div ref={endRef} />
              </div>
            )}
          </div>

          {/* Composer + @mention autocomplete */}
          <div className="relative shrink-0 border-t border-line bg-main px-5 py-3">
            {mentionSuggestions.length > 0 && (
              <div className="animate-pop-in absolute bottom-[calc(100%-6px)] left-5 z-30 w-80 rounded-xl border border-line-strong bg-surface p-1.5 shadow-pop">
                <div className="px-2 py-1 text-[10.5px] font-semibold text-ink-muted">
                  选择要 @ 点名的协作 Muse
                </div>
                {mentionSuggestions.map((acc) => (
                  <button
                    key={acc.id}
                    type="button"
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => insertMention(acc)}
                    className="flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left hover:bg-hover"
                  >
                    <div className="flex min-w-0 items-center gap-2">
                      <MuseAvatar accountId={acc.id} name={acc.name} size={22} />
                      <div className="min-w-0">
                        <div className="truncate text-[12.5px] font-medium text-ink">
                          @{acc.name}
                        </div>
                        <div className="truncate text-[11px] text-ink-muted">
                          {acc.roleNote || '未填写身份备注'}
                        </div>
                      </div>
                    </div>
                    <AtSign className="size-3.5 shrink-0 text-accent-500" />
                  </button>
                ))}
              </div>
            )}

            <div className="mx-auto max-w-3xl">
              {detectedMentions.length > 0 && (
                <div className="mb-1.5 flex items-center gap-1.5 text-[11px] text-ink-muted">
                  <span>即将错峰派发给:</span>
                  {detectedMentions.map((m) => (
                    <span
                      key={m.id}
                      className="rounded-full bg-accent-50 px-2 py-0.5 font-medium text-accent-500"
                    >
                      @{m.name}
                    </span>
                  ))}
                </div>
              )}

              <div className="flex items-end gap-2 rounded-2xl border border-line-strong bg-surface p-2 shadow-soft focus-within:border-accent-500">
                <textarea
                  ref={textareaRef}
                  rows={2}
                  value={composer}
                  onChange={(e) => {
                    setComposer(e.target.value)
                    setCaretPos(e.target.selectionStart ?? e.target.value.length)
                  }}
                  onClick={(e) => setCaretPos(e.currentTarget.selectionStart ?? composer.length)}
                  onKeyUp={(e) => setCaretPos(e.currentTarget.selectionStart ?? composer.length)}
                  onKeyDown={(e) => {
                    if (e.key === 'Tab' && mentionSuggestions.length > 0) {
                      e.preventDefault()
                      insertMention(mentionSuggestions[0]!)
                      return
                    }
                    if (e.key === 'Enter' && !e.shiftKey) {
                      e.preventDefault()
                      void handleSend()
                    }
                  }}
                  placeholder={
                    activeRoom.mode === 'orchestrator_led'
                      ? '发布需求给协调者领衔讨论，或直接 @ 指定 Muse…'
                      : '输入 @ 点名群内 Muse（支持同时 @ 多位，自动施加防关联错峰延迟）…'
                  }
                  className="max-h-32 min-h-[42px] min-w-0 flex-1 resize-none bg-transparent px-2 py-1 text-[13.5px] text-ink placeholder:text-ink-faint"
                />
                <button
                  type="button"
                  disabled={!composer.trim() || sending}
                  onClick={() => void handleSend()}
                  className="press flex h-9 shrink-0 items-center gap-1.5 rounded-xl bg-accent-600 px-3.5 text-[12.5px] font-medium text-accent-fg hover:bg-accent-700 disabled:opacity-40"
                >
                  <Send className="size-3.5" />
                  发送
                </button>
              </div>
            </div>
          </div>
        </div>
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
            onClick={() => {
              setEditingRoom(null)
              setModalOpen(true)
            }}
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
