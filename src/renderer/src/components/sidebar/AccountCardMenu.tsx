/**
 * Context and action popover menu for a sidebar account card.
 *
 * Responsibility: render account quick actions (edit, visibility, pin, split-view, audit, avatar, quarantine, delete)
 * Features: account management, visibility isolation, network audit, avatar sync
 * Depends on: siteProviders, useAppStore
 */

import { useState, type RefObject } from 'react'
import {
  Columns2,
  Lock,
  Pencil,
  Pin,
  PinOff,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Trash2,
  Users
} from 'lucide-react'
import type { SiteProviderSpec } from '@shared/siteProviders'
import type { MuseAccount } from '@shared/types'
import { cn } from '@/lib/cn'
import { useAppStore } from '@/store/useAppStore'

export interface AccountCardMenuProps {
  menuRef: RefObject<HTMLDivElement | null>
  account: MuseAccount
  providerSpec: SiteProviderSpec
  supportsTeamMode: boolean
  isStandalone: boolean
  isSecondary: boolean
  onClose: () => void
  onNetworkAudit: () => void
  onSyncAvatar: () => void
  onClearAvatar: () => void
}

export function AccountCardMenu(props: AccountCardMenuProps) {
  const { account, providerSpec, supportsTeamMode, isStandalone, isSecondary, onClose } = props
  const updateAccount = useAppStore((s) => s.updateAccount)
  const deleteAccount = useAppStore((s) => s.deleteAccount)
  const quarantineAccount = useAppStore((s) => s.quarantineAccount)
  const restoreAccount = useAppStore((s) => s.restoreAccount)
  const openEditAccountModal = useAppStore((s) => s.openEditAccountModal)
  const openVisibilityModal = useAppStore((s) => s.openVisibilityModal)
  const setSecondaryAccount = useAppStore((s) => s.setSecondaryAccount)

  const [confirmDelete, setConfirmDelete] = useState(false)

  const handleDeleteClick = () => {
    if (!confirmDelete) {
      setConfirmDelete(true)
      return
    }
    onClose()
    setConfirmDelete(false)
    void deleteAccount(account.id)
  }

  return (
    <div
      ref={props.menuRef}
      className="animate-pop-in absolute top-8 right-1.5 z-50 w-52 rounded-xl border border-line-strong bg-surface/95 p-1 shadow-pop backdrop-blur-xl"
      onClick={(e) => e.stopPropagation()}
    >
      <button
        type="button"
        onClick={() => {
          onClose()
          openEditAccountModal(account.id)
        }}
        className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12.5px] text-ink hover:bg-hover"
      >
        <Pencil className="size-3.5 text-ink-secondary" />
        编辑信息与身份备注
      </button>

      {supportsTeamMode && (
        <button
          type="button"
          onClick={() => {
            onClose()
            openVisibilityModal(account.id, isStandalone ? 'team' : 'standalone')
          }}
          className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12.5px] text-ink hover:bg-hover"
        >
          {isStandalone ? (
            <Users className="size-3.5 text-ink-secondary" />
          ) : (
            <Lock className="size-3.5 text-ink-secondary" />
          )}
          {isStandalone ? '转为协作团队模式' : '切换为独立不可见'}
        </button>
      )}

      <button
        type="button"
        onClick={() => {
          onClose()
          void updateAccount(account.id, { pinned: !account.pinned })
        }}
        className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12.5px] text-ink hover:bg-hover"
      >
        {account.pinned ? (
          <PinOff className="size-3.5 text-ink-secondary" />
        ) : (
          <Pin className="size-3.5 text-ink-secondary" />
        )}
        {account.pinned ? '取消置顶保活' : '置顶常驻热保活 (Pin)'}
      </button>

      <button
        type="button"
        onClick={() => {
          onClose()
          void setSecondaryAccount(isSecondary ? null : account.id)
        }}
        className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12.5px] text-ink hover:bg-hover"
      >
        <Columns2 className="size-3.5 text-ink-secondary" />
        {isSecondary ? '移出双屏右侧' : '设为双屏右侧视图'}
      </button>

      <button
        type="button"
        onClick={props.onNetworkAudit}
        className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12.5px] text-ink hover:bg-hover"
      >
        <ShieldCheck className="size-3.5 text-status-online-ink" />
        防泄漏与网络体检
      </button>

      {providerSpec.supportsAvatarSync && (
        <>
          <button
            type="button"
            onClick={props.onSyncAvatar}
            className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12.5px] text-ink hover:bg-hover"
          >
            <RefreshCw className="size-3.5 text-ink-secondary" />
            刷新同步 Muse 头像
          </button>

          {account.avatar && (
            <button
              type="button"
              onClick={props.onClearAvatar}
              className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12.5px] text-ink-secondary hover:bg-hover hover:text-ink"
            >
              <Sparkles className="size-3.5 text-ink-muted" />
              清除缓存恢复默认图标
            </button>
          )}
        </>
      )}

      <div className="my-1 border-t border-line" />

      {account.health === 'quarantined' ? (
        <button
          type="button"
          onClick={() => {
            onClose()
            void restoreAccount(account.id)
          }}
          className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12.5px] text-status-online-ink hover:bg-hover"
        >
          <RotateCcw className="size-3.5" />
          解除隔离并恢复账号
        </button>
      ) : (
        <button
          type="button"
          onClick={() => {
            onClose()
            void quarantineAccount(account.id)
          }}
          className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12.5px] text-status-attention-ink hover:bg-hover"
        >
          <ShieldAlert className="size-3.5" />
          标记异常并隔离代理
        </button>
      )}

      <button
        type="button"
        onClick={handleDeleteClick}
        className={cn(
          'flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12.5px] text-status-error-ink',
          confirmDelete ? 'bg-status-error/15 font-medium' : 'hover:bg-status-error/10'
        )}
      >
        <Trash2 className="size-3.5" />
        {confirmDelete ? '再次点击确认永久删除' : '删除账号与分区'}
      </button>
    </div>
  )
}
