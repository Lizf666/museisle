/**
 * Modal dialog for creating or editing a collaborative Muse room and its team membership.
 *
 * Responsibility: edit room metadata, collaboration mode, and team-only Muse member list while locking native overlays
 * Features: collaborative rooms, team-only visibility boundary
 * Depends on: BrandIcons, cn, useAppStore
 */

import { useEffect, useState } from 'react'
import { Lock, X } from 'lucide-react'
import type { MuseAccount, Room, RoomMode } from '@shared/types'
import { MuseAvatar } from '@/components/common/BrandIcons'
import { cn } from '@/lib/cn'
import { useAppStore } from '@/store/useAppStore'

export interface RoomEditorModalProps {
  open: boolean
  editingRoom: Room | null
  teamAccounts: MuseAccount[]
  onClose: () => void
}

function RoomMemberSelector({
  teamAccounts,
  selectedIds,
  onToggle
}: {
  teamAccounts: readonly MuseAccount[]
  selectedIds: readonly string[]
  onToggle: (id: string) => void
}) {
  return (
    <div>
      <div className="mb-1.5 flex items-center justify-between">
        <label className="text-[12.5px] font-medium text-ink">群成员（仅限协作团队 Muse）</label>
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
          teamAccounts.map((acc) => (
            <label
              key={acc.id}
              className="flex cursor-pointer items-center gap-2.5 rounded-lg px-2 py-1.5 hover:bg-hover"
            >
              <input
                type="checkbox"
                checked={selectedIds.includes(acc.id)}
                onChange={() => onToggle(acc.id)}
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
          ))
        )}
      </div>
    </div>
  )
}

function RoomModePicker({
  mode,
  onChange
}: {
  mode: RoomMode
  onChange: (mode: RoomMode) => void
}) {
  return (
    <div>
      <label className="mb-1.5 block text-[12.5px] font-medium text-ink">协作模式</label>
      <div className="grid grid-cols-2 gap-2">
        <button
          type="button"
          onClick={() => onChange('orchestrator_led')}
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
          onClick={() => onChange('manual_mention')}
          className={cn(
            'press rounded-xl border p-2.5 text-left',
            mode === 'manual_mention'
              ? 'border-accent-500 bg-accent-50/70'
              : 'border-line bg-main hover:border-line-strong'
          )}
        >
          <div className="text-[12.5px] font-semibold text-ink">🎯 手动 @ 点名</div>
          <div className="mt-0.5 text-[11px] text-ink-muted">零协调模型开销，直接 @ 指定 Muse</div>
        </button>
      </div>
    </div>
  )
}

export function RoomEditorModal({
  open,
  editingRoom,
  teamAccounts,
  onClose
}: RoomEditorModalProps) {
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
      const payload = {
        name: name.trim(),
        description: description.trim() || undefined,
        mode,
        memberAccountIds: selectedIds,
        orchestratorEnabled: mode === 'orchestrator_led'
      }
      if (editingRoom) await updateRoom(editingRoom.id, payload)
      else await createRoom(payload)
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

          <RoomModePicker mode={mode} onChange={setMode} />

          <RoomMemberSelector
            teamAccounts={teamAccounts}
            selectedIds={selectedIds}
            onToggle={toggleMember}
          />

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
