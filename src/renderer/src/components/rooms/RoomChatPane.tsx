/**
 * Active room chat pane with header, staggered member strip, message stream, and @mention composer.
 *
 * Responsibility: display active room controls, render messages, and handle @mention autocomplete and submission
 * Features: collaborative rooms, @mention autocomplete, anti-correlation stagger notice
 * Depends on: BrandIcons, MarkdownBlock, accountGrouping, roomMentions
 */

import { useEffect, useMemo, useRef, useState } from 'react'
import { AtSign, Compass, MessageSquare, Pencil, Send, Timer, Trash2, Users } from 'lucide-react'
import type { MuseAccount, Room, RoomMessage, RoomMode } from '@shared/types'
import { MuseAvatar } from '@/components/common/BrandIcons'
import { MarkdownBlock } from '@/components/common/MarkdownBlock'
import { formatShortTime } from '@/lib/accountGrouping'
import { cn } from '@/lib/cn'
import { extractActiveMentionQuery, parseMentions } from '@/lib/roomMentions'

const MS_PER_SECOND = 1_000

function RoomHeader(props: {
  room: Room
  memberCount: number
  onToggleMode: (mode: RoomMode) => void
  onEdit: () => void
  onDelete: () => void
}) {
  const { room } = props
  return (
    <header className="flex shrink-0 items-center justify-between gap-3 border-b border-line bg-surface px-5 py-3">
      <div className="min-w-0">
        <div className="flex items-center gap-2">
          <h1 className="truncate text-[14.5px] font-semibold text-ink">{room.name}</h1>
          <span className="inline-flex items-center gap-1 rounded-full bg-sunken px-2 py-0.5 text-[11px] text-ink-secondary">
            <Users className="size-3" />
            {props.memberCount} 名成员
          </span>
        </div>
        {room.description && (
          <p className="mt-0.5 truncate text-[11.5px] text-ink-muted">{room.description}</p>
        )}
      </div>

      <div className="flex shrink-0 items-center gap-2">
        <div className="flex rounded-lg border border-line bg-sunken p-0.5 text-[11.5px]">
          <button
            type="button"
            onClick={() => props.onToggleMode('orchestrator_led')}
            className={cn(
              'rounded-md px-2.5 py-1 font-medium transition-colors',
              room.mode === 'orchestrator_led'
                ? 'bg-surface text-ink shadow-soft'
                : 'text-ink-muted hover:text-ink'
            )}
          >
            🧭 协调者领衔
          </button>
          <button
            type="button"
            onClick={() => props.onToggleMode('manual_mention')}
            className={cn(
              'rounded-md px-2.5 py-1 font-medium transition-colors',
              room.mode === 'manual_mention'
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
          onClick={props.onEdit}
          className="press-icon grid size-8 place-items-center rounded-lg border border-line text-ink-muted hover:bg-hover hover:text-ink"
        >
          <Pencil className="size-3.5" />
        </button>
        <button
          type="button"
          title="删除群聊"
          onClick={props.onDelete}
          className="press-icon grid size-8 place-items-center rounded-lg border border-line text-ink-muted hover:bg-status-error/10 hover:text-status-error-ink"
        >
          <Trash2 className="size-3.5" />
        </button>
      </div>
    </header>
  )
}

function RoomMessageRow({ msg }: { msg: RoomMessage }) {
  if (msg.role === 'user') {
    return (
      <div className="flex justify-end">
        <div className="max-w-[80%] rounded-2xl rounded-tr-sm bg-accent-600 px-4 py-2.5 text-[13.5px] text-accent-fg shadow-soft">
          <div className="whitespace-pre-wrap break-words">{msg.content}</div>
        </div>
      </div>
    )
  }
  if (msg.role === 'system') {
    return <div className="text-center text-[11.5px] text-ink-muted">{msg.content}</div>
  }

  const isOrch = msg.role === 'orchestrator'
  return (
    <div className="flex items-start gap-2.5">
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
          {msg.status === 'streaming' && <span className="shimmer-text text-[11px]">生成中…</span>}
        </div>
        <div
          className={cn(
            'rounded-2xl rounded-tl-sm border px-4 py-2.5 shadow-soft',
            isOrch ? 'border-accent-500/25 bg-accent-50/45' : 'border-line bg-surface'
          )}
        >
          <MarkdownBlock content={msg.content} />
        </div>
      </div>
    </div>
  )
}

function RoomComposer(props: {
  mode: RoomMode
  roomMembers: MuseAccount[]
  composer: string
  sending: boolean
  onComposerChange: (value: string) => void
  onSend: () => void
}) {
  const { roomMembers, composer, sending } = props
  const [caretPos, setCaretPos] = useState(0)
  const textareaRef = useRef<HTMLTextAreaElement>(null)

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
    props.onComposerChange(nextText)
    setCaretPos(nextPos)
    requestAnimationFrame(() => {
      textareaRef.current?.focus()
      textareaRef.current?.setSelectionRange(nextPos, nextPos)
    })
  }

  return (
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
                  <div className="truncate text-[12.5px] font-medium text-ink">@{acc.name}</div>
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
              props.onComposerChange(e.target.value)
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
                props.onSend()
              }
            }}
            placeholder={
              props.mode === 'orchestrator_led'
                ? '发布需求给协调者领衔讨论，或直接 @ 指定 Muse…'
                : '输入 @ 点名群内 Muse（支持同时 @ 多位，自动施加防关联错峰延迟）…'
            }
            className="max-h-32 min-h-[42px] min-w-0 flex-1 resize-none bg-transparent px-2 py-1 text-[13.5px] text-ink placeholder:text-ink-faint"
          />
          <button
            type="button"
            disabled={!composer.trim() || sending}
            onClick={props.onSend}
            className="press flex h-9 shrink-0 items-center gap-1.5 rounded-xl bg-accent-600 px-3.5 text-[12.5px] font-medium text-accent-fg hover:bg-accent-700 disabled:opacity-40"
          >
            <Send className="size-3.5" />
            发送
          </button>
        </div>
      </div>
    </div>
  )
}

export interface RoomChatPaneProps {
  room: Room
  roomMembers: MuseAccount[]
  messages: readonly RoomMessage[]
  staggerMinMs: number
  staggerMaxMs: number
  composer: string
  sending: boolean
  onComposerChange: (value: string) => void
  onAppendMention: (memberName: string) => void
  onSend: () => void
  onToggleMode: (mode: RoomMode) => void
  onEdit: () => void
  onDelete: () => void
}

export function RoomChatPane(props: RoomChatPaneProps) {
  const { room, roomMembers, messages } = props
  const endRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: 'smooth' })
  }, [messages.length])

  return (
    <div className="flex min-w-0 flex-1 flex-col">
      <RoomHeader
        room={room}
        memberCount={roomMembers.length}
        onToggleMode={props.onToggleMode}
        onEdit={props.onEdit}
        onDelete={props.onDelete}
      />

      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-line bg-sunken/50 px-5 py-1.5 text-[11.5px] text-ink-muted">
        <div className="flex items-center gap-1.5 overflow-x-auto">
          <span>成员:</span>
          {roomMembers.map((m) => (
            <button
              key={m.id}
              type="button"
              onClick={() => props.onAppendMention(m.name)}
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
          错峰抖动 {Math.round(props.staggerMinMs / MS_PER_SECOND)}~
          {Math.round(props.staggerMaxMs / MS_PER_SECOND)}s
        </span>
      </div>

      <div className="flex-1 overflow-y-auto px-5 py-4">
        {messages.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center text-center text-ink-muted">
            <MessageSquare className="mb-2 size-8 opacity-40" />
            <p className="text-[13px] font-medium text-ink-secondary">
              {room.mode === 'orchestrator_led'
                ? '在群内发布目标，内置协调者会自动拆解并错峰 @ 分派给群内 Muse'
                : '输入 @ 即可点名一个或多个协作 Muse 错峰并发回复'}
            </p>
          </div>
        ) : (
          <div className="mx-auto max-w-3xl space-y-3.5">
            {messages.map((msg) => (
              <RoomMessageRow key={msg.id} msg={msg} />
            ))}
            <div ref={endRef} />
          </div>
        )}
      </div>

      <RoomComposer
        mode={room.mode}
        roomMembers={roomMembers}
        composer={props.composer}
        sending={props.sending}
        onComposerChange={props.onComposerChange}
        onSend={props.onSend}
      />
    </div>
  )
}
