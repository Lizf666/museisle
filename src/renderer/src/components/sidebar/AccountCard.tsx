/**
 * Sidebar account row with live status, proxy/IP badges, inline role note editing, and context menu.
 *
 * Responsibility: display one isolated account in the sidebar and coordinate inline edits, audit/avatar actions, and menu overlay locks
 * Features: account switching, per-IP usage display, inline role notes, network audit
 * Depends on: proxyIpUsage, siteProviders, accountStatusText, ipcClient, AccountCardMenu, useAppStore
 */

import { useCallback, useEffect, useRef, useState, type RefObject } from 'react'
import { Check, MoreHorizontal, Pencil, Pin, X } from 'lucide-react'
import { getAccountIpUsage } from '@shared/proxyIpUsage'
import { getSiteProviderSpec, providerSupportsTeamMode } from '@shared/siteProviders'
import type { AccountRuntimeSnapshot, MuseAccount, ProxySlot } from '@shared/types'
import { MuseAvatar } from '@/components/common/BrandIcons'
import {
  describeNetworkAudit,
  formatProxyBadge,
  getLiveStateMeta,
  type ProxyBadgeInfo
} from '@/lib/accountStatusText'
import { cn } from '@/lib/cn'
import { getMuseIsleApi } from '@/lib/ipcClient'
import { useAppStore } from '@/store/useAppStore'
import { AccountCardMenu } from './AccountCardMenu'

export interface AccountCardProps {
  account: MuseAccount
  proxySlot?: ProxySlot
  runtime?: AccountRuntimeSnapshot
  selected: boolean
  isSecondary: boolean
  onSelect: (accountId: string) => void
}

function AccountCardMetaBadges(props: {
  pinned: boolean
  isSecondary: boolean
  menuOpen: boolean
  ipSharedCount: number
  ipAccountNames: readonly string[]
  proxyBadge: ProxyBadgeInfo
}) {
  const { proxyBadge, ipSharedCount } = props
  const toneClass =
    proxyBadge.tone === 'error'
      ? 'text-status-error-ink'
      : proxyBadge.tone === 'warning'
        ? 'text-status-attention-ink'
        : 'text-ink-muted'

  return (
    <div
      className={cn(
        'flex shrink-0 items-center gap-1 text-[11px] tabular-nums transition-opacity duration-120',
        props.menuOpen ? 'opacity-0' : 'group-hover:opacity-0'
      )}
    >
      {props.pinned && (
        <span title="已置顶常驻热保活" className="text-ink-muted">
          <Pin className="size-2.5" />
        </span>
      )}
      {props.isSecondary && (
        <span
          title="当前处于双屏右侧"
          className="rounded bg-accent-100 px-1 py-0.5 text-[9.5px] font-semibold leading-none text-ink"
        >
          右屏
        </span>
      )}
      {ipSharedCount > 1 && (
        <span
          title={`当前 ${ipSharedCount} 个号共用此 IP：${props.ipAccountNames.join('、')}`}
          className="rounded bg-status-attention/15 px-1 py-0.5 text-[9.5px] font-semibold leading-none text-status-attention-ink"
        >
          {ipSharedCount}号
        </span>
      )}
      <span
        title={
          proxyBadge.exitIp
            ? `出口 IP: ${proxyBadge.exitIp}（当前 ${Math.max(1, ipSharedCount)} 个号用此 IP）`
            : proxyBadge.label
        }
        className={cn('inline-flex items-center gap-1', toneClass)}
      >
        {proxyBadge.countryCode ? (
          <>
            <span className="text-[10px] font-semibold tracking-[0.02em] text-ink-secondary">
              {proxyBadge.countryCode}
            </span>
            {typeof proxyBadge.latencyMs === 'number' && Number.isFinite(proxyBadge.latencyMs) && (
              <span>{Math.round(proxyBadge.latencyMs)}ms</span>
            )}
          </>
        ) : (
          <span className="max-w-[72px] truncate">{proxyBadge.label}</span>
        )}
      </span>
    </div>
  )
}

function AccountCardNoteLine(props: {
  roleNote: string
  liveLabel: string
  editing: boolean
  draftNote: string
  onDraftChange: (value: string) => void
  onCommit: () => void
  onCancel: () => void
}) {
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (props.editing) {
      inputRef.current?.focus()
      inputRef.current?.select()
    }
  }, [props.editing])

  return (
    <div
      className="mt-0.5 flex items-center gap-1"
      onClick={(e) => {
        if (props.editing) e.stopPropagation()
      }}
    >
      {props.editing ? (
        <div className="flex w-full items-center gap-1 rounded-md border border-line-strong bg-surface px-1.5 py-0.5">
          <input
            ref={inputRef}
            value={props.draftNote}
            onChange={(e) => props.onDraftChange(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault()
                props.onCommit()
              } else if (e.key === 'Escape') {
                e.preventDefault()
                props.onCancel()
              }
            }}
            onBlur={props.onCommit}
            placeholder="输入身份备注…"
            className="min-w-0 flex-1 bg-transparent text-[11.5px] leading-4 text-ink placeholder:text-ink-faint"
          />
          <button
            type="button"
            aria-label="保存备注"
            onMouseDown={(e) => e.preventDefault()}
            onClick={props.onCommit}
            className="press-icon rounded p-0.5 text-status-online-ink hover:bg-hover"
          >
            <Check className="size-3" />
          </button>
          <button
            type="button"
            aria-label="取消编辑"
            onMouseDown={(e) => e.preventDefault()}
            onClick={props.onCancel}
            className="press-icon rounded p-0.5 text-ink-muted hover:bg-hover"
          >
            <X className="size-3" />
          </button>
        </div>
      ) : (
        <p
          title={props.roleNote || props.liveLabel}
          className={cn(
            'min-w-0 flex-1 truncate text-[11.5px] leading-4',
            props.roleNote ? 'text-ink-muted' : 'text-ink-faint'
          )}
        >
          {props.roleNote || props.liveLabel}
        </p>
      )}
    </div>
  )
}

function useAccountCardActions(account: MuseAccount, providerName: string, ipSharedCount: number) {
  const pushToast = useAppStore((s) => s.pushToast)

  const runNetworkAudit = async () => {
    const api = getMuseIsleApi()
    if (!api) return
    try {
      const audit = await api.accounts.networkAudit(account.id)
      const sharedCount = audit.ipSharedAccountCount ?? ipSharedCount
      pushToast({
        title: `网络体检 · ${account.name}`,
        ...describeNetworkAudit(audit, sharedCount, providerName)
      })
    } catch (err) {
      pushToast({
        tone: 'error',
        title: '网络体检失败',
        detail: err instanceof Error ? err.message : String(err)
      })
    }
  }

  const syncAvatar = async () => {
    const api = getMuseIsleApi()
    if (!api) return
    try {
      const res = await api.accounts.syncAvatar(account.id)
      if (res.updated) {
        pushToast({
          tone: 'success',
          title: `已同步 Muse 头像 · ${account.name}`,
          detail: '动态头像已缓存到本地文件，未登录时也会保留显示'
        })
      } else if (res.found) {
        pushToast({ tone: 'info', title: `Muse 头像已是最新 · ${account.name}` })
      } else {
        pushToast({
          tone: 'warning',
          title: `未检测到 Muse 头像 · ${account.name}`,
          detail: '请先打开该账号视图并登录 Muse（右侧形象加载完成后会自动同步）'
        })
      }
    } catch (err) {
      pushToast({
        tone: 'error',
        title: '同步头像失败',
        detail: err instanceof Error ? err.message : String(err)
      })
    }
  }

  const clearAvatar = async () => {
    const api = getMuseIsleApi()
    if (!api) return
    try {
      await api.accounts.clearAvatar(account.id)
      pushToast({ tone: 'info', title: `已恢复默认图标 · ${account.name}` })
    } catch (err) {
      pushToast({
        tone: 'error',
        title: '清除缓存头像失败',
        detail: err instanceof Error ? err.message : String(err)
      })
    }
  }

  return { runNetworkAudit, syncAvatar, clearAvatar }
}

function useDismissMenuOnOutsideClick(
  menuOpen: boolean,
  menuRef: RefObject<HTMLDivElement | null>,
  onClose: () => void
) {
  useEffect(() => {
    if (!menuOpen) return
    const handleOutside = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) onClose()
    }
    const handleEsc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('mousedown', handleOutside)
    window.addEventListener('keydown', handleEsc)
    return () => {
      window.removeEventListener('mousedown', handleOutside)
      window.removeEventListener('keydown', handleEsc)
    }
  }, [menuOpen, menuRef, onClose])
}

function AccountCardHoverActions(props: {
  accountName: string
  menuOpen: boolean
  onStartEditNote: () => void
  onToggleMenu: () => void
}) {
  return (
    <div
      className={cn(
        'absolute top-2 right-1.5 flex items-center gap-0.5 transition-opacity duration-120',
        props.menuOpen ? 'opacity-100' : 'opacity-0 group-hover:opacity-100'
      )}
    >
      <button
        type="button"
        title="快速编辑身份备注"
        aria-label={`编辑 ${props.accountName} 的身份备注`}
        onClick={(e) => {
          e.stopPropagation()
          props.onStartEditNote()
        }}
        className="press-icon grid size-6 place-items-center rounded-[6px] text-ink-muted hover:bg-active hover:text-ink"
      >
        <Pencil className="size-3" />
      </button>

      <button
        type="button"
        aria-label={`${props.accountName} 操作菜单`}
        onClick={(e) => {
          e.stopPropagation()
          props.onToggleMenu()
        }}
        className={cn(
          'press-icon grid size-6 place-items-center rounded-[6px] text-ink-muted hover:bg-active hover:text-ink',
          props.menuOpen && 'bg-active text-ink'
        )}
      >
        <MoreHorizontal className="size-3.5" />
      </button>
    </div>
  )
}

function getAccountCardButtonClass(selected: boolean, isSecondary: boolean, menuOpen: boolean) {
  if (selected) return 'bg-surface shadow-soft dark:bg-active dark:shadow-none'
  if (isSecondary) return 'bg-accent-50 ring-1 ring-inset ring-line-strong'
  return cn('hover:bg-hover', menuOpen && 'bg-hover')
}

export function AccountCard({
  account,
  proxySlot,
  runtime,
  selected,
  isSecondary,
  onSelect
}: AccountCardProps) {
  const accounts = useAppStore((s) => s.accounts)
  const proxies = useAppStore((s) => s.proxies)
  const runtimeStatus = useAppStore((s) => s.runtimeStatus)
  const updateAccount = useAppStore((s) => s.updateAccount)
  const acquireOverlayLock = useAppStore((s) => s.acquireOverlayLock)

  const [menuOpen, setMenuOpen] = useState(false)
  const [editingNote, setEditingNote] = useState(false)
  const [draftNote, setDraftNote] = useState(account.roleNote)
  const menuRef = useRef<HTMLDivElement>(null)
  const closeMenu = useCallback(() => setMenuOpen(false), [])

  useEffect(() => {
    setDraftNote(account.roleNote)
  }, [account.roleNote])

  useEffect(() => {
    if (!menuOpen && !editingNote) return
    return acquireOverlayLock()
  }, [menuOpen, editingNote, acquireOverlayLock])

  useDismissMenuOnOutsideClick(menuOpen, menuRef, closeMenu)

  const providerSpec = getSiteProviderSpec(account)
  const supportsTeamMode = providerSupportsTeamMode(account)
  const liveMeta = getLiveStateMeta(runtime?.liveState, account.health)
  const proxyBadge = formatProxyBadge(account, proxySlot, runtime)
  const isStandalone = !supportsTeamMode || account.visibility === 'standalone'
  const ipUsage = getAccountIpUsage(account, accounts, proxies, runtimeStatus?.accounts)
  const ipSharedCount = Math.max(ipUsage.count, runtime?.network.ipSharedAccountCount ?? 0)
  const actions = useAccountCardActions(account, providerSpec.name, ipSharedCount)

  const commitNote = async () => {
    const trimmed = draftNote.trim()
    setEditingNote(false)
    if (trimmed !== account.roleNote) {
      await updateAccount(account.id, { roleNote: trimmed })
    }
  }

  return (
    <div
      className="group relative"
      onContextMenu={(e) => {
        e.preventDefault()
        setMenuOpen(true)
      }}
    >
      <div
        role="button"
        tabIndex={0}
        onClick={() => {
          if (!editingNote) onSelect(account.id)
        }}
        onKeyDown={(e) => {
          if (!editingNote && (e.key === 'Enter' || e.key === ' ')) {
            e.preventDefault()
            onSelect(account.id)
          }
        }}
        aria-current={selected ? 'page' : undefined}
        className={cn(
          'press flex w-full items-center gap-2.5 rounded-[10px] px-2 py-2 text-left transition-all duration-[140ms]',
          getAccountCardButtonClass(selected, isSecondary, menuOpen)
        )}
      >
        <MuseAvatar
          accountId={account.id}
          name={account.name}
          provider={account.provider}
          avatar={account.avatar}
          size={34}
          statusDotClass={liveMeta.dotClass}
          statusTitle={liveMeta.label}
          isStandalone={isStandalone}
          showStandalonePip={supportsTeamMode && isStandalone}
        />

        <div className="min-w-0 flex-1">
          <div className="flex items-center justify-between gap-1.5">
            <span className="truncate text-[13px] font-semibold leading-4 tracking-[-0.01em] text-ink">
              {account.name}
            </span>
            <AccountCardMetaBadges
              pinned={account.pinned}
              isSecondary={isSecondary}
              menuOpen={menuOpen}
              ipSharedCount={ipSharedCount}
              ipAccountNames={ipUsage.accountNames}
              proxyBadge={proxyBadge}
            />
          </div>

          <AccountCardNoteLine
            roleNote={account.roleNote}
            liveLabel={liveMeta.label}
            editing={editingNote}
            draftNote={draftNote}
            onDraftChange={setDraftNote}
            onCommit={() => void commitNote()}
            onCancel={() => {
              setDraftNote(account.roleNote)
              setEditingNote(false)
            }}
          />
        </div>
      </div>

      {!editingNote && (
        <AccountCardHoverActions
          accountName={account.name}
          menuOpen={menuOpen}
          onStartEditNote={() => {
            setDraftNote(account.roleNote)
            setEditingNote(true)
          }}
          onToggleMenu={() => setMenuOpen((v) => !v)}
        />
      )}

      {menuOpen && (
        <AccountCardMenu
          menuRef={menuRef}
          account={account}
          providerSpec={providerSpec}
          supportsTeamMode={supportsTeamMode}
          isStandalone={isStandalone}
          isSecondary={isSecondary}
          onClose={closeMenu}
          onNetworkAudit={() => {
            closeMenu()
            void actions.runNetworkAudit()
          }}
          onSyncAvatar={() => {
            closeMenu()
            void actions.syncAvatar()
          }}
          onClearAvatar={() => {
            closeMenu()
            void actions.clearAvatar()
          }}
        />
      )}
    </div>
  )
}
