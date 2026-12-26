/**
 * Top control bar rendered above each isolated account WebContentsView pane.
 *
 * Responsibility: display account identity, inline editable role note, network diagnostics popover, and quick toolbar actions
 * Features: isolated viewport header, inline role notes, split view, network audit, quarantine
 * Depends on: proxyIpUsage, proxyPool, siteProviders, accountStatusText, ipcClient, ViewportNetworkPopover, useAppStore
 */

import { useEffect, useRef, useState } from 'react'
import {
  Check,
  Columns2,
  Lock,
  Pencil,
  Pin,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Users,
  X
} from 'lucide-react'
import { getAccountIpUsage } from '@shared/proxyIpUsage'
import { getSlotAssignedAccountIds } from '@shared/proxyPool'
import { getSiteProviderSpec, providerSupportsTeamMode } from '@shared/siteProviders'
import type { AccountRuntimeSnapshot, MuseAccount, ProxySlot } from '@shared/types'
import { MuseAvatar, ProviderIcon } from '@/components/common/BrandIcons'
import { describeNetworkAudit, formatProxyBadge, getLiveStateMeta } from '@/lib/accountStatusText'
import { cn } from '@/lib/cn'
import { getMuseIsleApi } from '@/lib/ipcClient'
import { useAppStore } from '@/store/useAppStore'
import { ViewportNetworkPopover } from './ViewportNetworkPopover'

interface MuseViewportHeaderProps {
  account: MuseAccount
  proxySlot?: ProxySlot
  runtime?: AccountRuntimeSnapshot
  slot: 'primary' | 'secondary'
  compact?: boolean
}

function HeaderRoleNoteEditor(props: {
  roleNote: string
  providerName: string
  supportsTeamMode: boolean
  compact: boolean
  editing: boolean
  draftNote: string
  onStartEdit: () => void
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

  if (props.editing) {
    return (
      <div className="flex min-w-0 max-w-[320px] flex-1 items-center gap-1">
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
          placeholder={
            props.supportsTeamMode
              ? '添加角色分工备注（协调者选人依据）…'
              : `添加 ${props.providerName} 账号备注…`
          }
          className="min-w-0 flex-1 rounded-[6px] border border-line-strong bg-surface px-2 py-0.5 text-[12px] text-ink shadow-hairline placeholder:text-ink-faint"
        />
        <button
          type="button"
          aria-label="保存备注"
          onMouseDown={(e) => e.preventDefault()}
          onClick={props.onCommit}
          className="press-icon grid size-6 shrink-0 place-items-center rounded-[6px] text-status-online-ink hover:bg-hover"
        >
          <Check className="size-3.5" />
        </button>
      </div>
    )
  }

  return (
    <button
      type="button"
      onClick={props.onStartEdit}
      title={props.roleNote || `点击添加该 ${props.providerName} 账号的备注`}
      className="group/note flex min-w-0 max-w-[280px] items-center gap-1.5 rounded-[6px] px-1.5 py-1 text-left text-[12px] text-ink-muted transition-colors hover:bg-sunken hover:text-ink-secondary"
    >
      <span className={cn('truncate', !props.roleNote && 'text-ink-faint')}>
        {props.roleNote || (props.compact ? '添加备注…' : '点击添加身份备注…')}
      </span>
      <Pencil className="size-3 shrink-0 text-ink-faint opacity-0 transition-opacity group-hover/note:opacity-100" />
    </button>
  )
}

function HeaderToolbarControls(props: {
  account: MuseAccount
  providerName: string
  supportsTeamMode: boolean
  isStandalone: boolean
  slot: 'primary' | 'secondary'
  compact: boolean
  splitViewEnabled: boolean
  auditing: boolean
  onToggleVisibility: () => void
  onTogglePin: () => void
  onToggleSplit: () => void
  onCloseSecondary: () => void
  onReload: () => void
  onAudit: () => void
  onQuarantine: () => void
}) {
  const { account, supportsTeamMode, isStandalone } = props
  return (
    <>
      {supportsTeamMode ? (
        <button
          type="button"
          onClick={props.onToggleVisibility}
          title={
            isStandalone ? '独立空间（点击切换为协作团队）' : '协作团队（点击切换为独立不可见）'
          }
          className={cn(
            'press inline-flex h-[26px] items-center gap-1 rounded-[7px] border px-2 text-[11.5px] font-medium transition-colors',
            isStandalone
              ? 'border-[var(--color-standalone-border)] bg-[var(--color-standalone-bg)] text-[var(--color-standalone-ink)] hover:text-ink'
              : 'border-line bg-sunken text-ink-secondary hover:border-line-strong hover:text-ink'
          )}
        >
          {isStandalone ? <Lock className="size-3" /> : <Users className="size-3" />}
          <span>{isStandalone ? '独立' : '协作'}</span>
        </button>
      ) : (
        <span
          title={`${props.providerName} 独立隔离模式 · 不挂载协作脚本 · 不参与协作与 MCP`}
          className="inline-flex h-[26px] items-center gap-1 rounded-[7px] border border-[var(--color-standalone-border)] bg-[var(--color-standalone-bg)] px-2 text-[11.5px] font-medium text-[var(--color-standalone-ink)]"
        >
          <Lock className="size-3" />
          <span>纯隔离</span>
        </span>
      )}

      <span aria-hidden="true" className="mx-0.5 h-3.5 w-px shrink-0 bg-line" />

      <button
        type="button"
        title={account.pinned ? '已置顶常驻热保活（点击取消）' : '置顶常驻热保活'}
        onClick={props.onTogglePin}
        className={cn(
          'press-icon grid size-7 place-items-center rounded-[7px] transition-colors',
          account.pinned ? 'bg-accent-100 text-ink' : 'text-ink-muted hover:bg-hover hover:text-ink'
        )}
      >
        <Pin className="size-[14px]" />
      </button>

      {props.slot === 'primary' ? (
        <button
          type="button"
          title={props.splitViewEnabled ? '关闭双屏分栏' : '开启左右双屏分栏'}
          onClick={props.onToggleSplit}
          className={cn(
            'press-icon grid size-7 place-items-center rounded-[7px] transition-colors',
            props.splitViewEnabled
              ? 'bg-accent-100 text-ink'
              : 'text-ink-muted hover:bg-hover hover:text-ink'
          )}
        >
          <Columns2 className="size-[14px]" />
        </button>
      ) : (
        <button
          type="button"
          title="关闭右侧分屏"
          onClick={props.onCloseSecondary}
          className="press-icon grid size-7 place-items-center rounded-[7px] text-ink-muted hover:bg-hover hover:text-ink"
        >
          <X className="size-[14px]" />
        </button>
      )}

      <button
        type="button"
        title={`刷新原生 ${props.providerName} 视图`}
        onClick={props.onReload}
        className="press-icon grid size-7 place-items-center rounded-[7px] text-ink-muted hover:bg-hover hover:text-ink"
      >
        <RefreshCw className="size-[14px]" />
      </button>

      {!props.compact && (
        <button
          type="button"
          disabled={props.auditing}
          title="运行网络与防泄漏体检"
          onClick={props.onAudit}
          className="press-icon grid size-7 place-items-center rounded-[7px] text-ink-muted hover:bg-hover hover:text-status-online-ink"
        >
          <ShieldCheck className={cn('size-[14px]', props.auditing && 'animate-pulse')} />
        </button>
      )}

      {account.health !== 'quarantined' && (
        <button
          type="button"
          title="标记异常并熔断隔离代理"
          onClick={props.onQuarantine}
          className="press-icon grid size-7 place-items-center rounded-[7px] text-ink-muted hover:bg-status-error/10 hover:text-status-error-ink"
        >
          <ShieldAlert className="size-[14px]" />
        </button>
      )}
    </>
  )
}

function useViewportNetworkAudit(
  account: MuseAccount,
  providerName: string,
  ipSharedCount: number
) {
  const pushToast = useAppStore((s) => s.pushToast)
  const [auditing, setAuditing] = useState(false)

  const handleAudit = async () => {
    const api = getMuseIsleApi()
    if (!api || auditing) return
    setAuditing(true)
    try {
      const snapshot = await api.accounts.networkAudit(account.id)
      pushToast({
        title: `防泄漏体检 · ${account.name}`,
        ...describeNetworkAudit(
          snapshot,
          snapshot.ipSharedAccountCount ?? ipSharedCount,
          providerName
        )
      })
    } catch (err) {
      pushToast({
        tone: 'error',
        title: '网络体检异常',
        detail: err instanceof Error ? err.message : String(err)
      })
    } finally {
      setAuditing(false)
    }
  }

  return { auditing, handleAudit }
}

export function MuseViewportHeader({
  account,
  proxySlot,
  runtime,
  slot,
  compact = false
}: MuseViewportHeaderProps) {
  const accounts = useAppStore((s) => s.accounts)
  const proxies = useAppStore((s) => s.proxies)
  const runtimeStatus = useAppStore((s) => s.runtimeStatus)
  const updateAccount = useAppStore((s) => s.updateAccount)
  const openVisibilityModal = useAppStore((s) => s.openVisibilityModal)
  const toggleSplitView = useAppStore((s) => s.toggleSplitView)
  const splitViewEnabled = useAppStore((s) => s.splitViewEnabled)
  const setSecondaryAccount = useAppStore((s) => s.setSecondaryAccount)
  const quarantineAccount = useAppStore((s) => s.quarantineAccount)
  const acquireOverlayLock = useAppStore((s) => s.acquireOverlayLock)

  const [editingNote, setEditingNote] = useState(false)
  const [draftNote, setDraftNote] = useState(account.roleNote)

  useEffect(() => {
    setDraftNote(account.roleNote)
  }, [account.roleNote, account.id])

  useEffect(() => {
    if (!editingNote) return
    return acquireOverlayLock()
  }, [editingNote, acquireOverlayLock])

  const providerSpec = getSiteProviderSpec(account)
  const supportsTeamMode = providerSupportsTeamMode(account)
  const liveMeta = getLiveStateMeta(runtime?.liveState, account.health)
  const proxyBadge = formatProxyBadge(account, proxySlot, runtime)
  const isStandalone = !supportsTeamMode || account.visibility === 'standalone'
  const slotAssignedCount = proxySlot ? getSlotAssignedAccountIds(proxySlot).length : 0
  const ipUsage = getAccountIpUsage(account, accounts, proxies, runtimeStatus?.accounts)
  const ipSharedCount = Math.max(
    ipUsage.count,
    runtime?.network.ipSharedAccountCount ?? 0,
    slotAssignedCount
  )
  const ipPeerNames =
    ipUsage.peerNames.length > 0
      ? ipUsage.peerNames
      : (runtime?.network.ipSharedAccountNames ?? []).filter((n) => n !== account.name)
  const { auditing, handleAudit } = useViewportNetworkAudit(
    account,
    providerSpec.name,
    ipSharedCount
  )

  const commitNote = async () => {
    const trimmed = draftNote.trim()
    setEditingNote(false)
    if (trimmed !== account.roleNote) {
      await updateAccount(account.id, { roleNote: trimmed })
    }
  }

  const handleReload = async () => {
    await getMuseIsleApi()
      ?.views.reload(account.id)
      .catch(() => undefined)
  }

  return (
    <div className="relative z-10 flex h-[46px] shrink-0 items-center justify-between gap-2.5 border-b border-line bg-surface/95 px-3.5 backdrop-blur-md select-none">
      <div className="flex min-w-0 flex-1 items-center gap-2">
        <MuseAvatar
          accountId={account.id}
          name={account.name}
          provider={account.provider}
          avatar={account.avatar}
          size={24}
          statusDotClass={liveMeta.dotClass}
          statusTitle={liveMeta.label}
          isStandalone={isStandalone}
        />

        <span className="max-w-[148px] shrink-0 truncate text-[13.5px] font-semibold tracking-[-0.01em] text-ink">
          {account.name}
        </span>

        {!supportsTeamMode && (
          <span
            title={`${providerSpec.name} (${providerSpec.displayHost})`}
            className="inline-flex shrink-0 items-center gap-1 rounded-md border border-line bg-sunken px-1.5 py-0.5 text-[10.5px] font-medium leading-none text-ink-secondary"
          >
            <ProviderIcon provider={providerSpec.id} size={11} />
            <span>{providerSpec.shortName}</span>
          </span>
        )}

        <span aria-hidden="true" className="h-3.5 w-px shrink-0 bg-line-strong" />

        <HeaderRoleNoteEditor
          roleNote={account.roleNote}
          providerName={providerSpec.name}
          supportsTeamMode={supportsTeamMode}
          compact={compact}
          editing={editingNote}
          draftNote={draftNote}
          onStartEdit={() => {
            setDraftNote(account.roleNote)
            setEditingNote(true)
          }}
          onDraftChange={setDraftNote}
          onCommit={() => void commitNote()}
          onCancel={() => {
            setDraftNote(account.roleNote)
            setEditingNote(false)
          }}
        />
      </div>

      <div className="flex shrink-0 items-center gap-1">
        <ViewportNetworkPopover
          account={account}
          providerName={providerSpec.name}
          proxySlot={proxySlot}
          runtime={runtime}
          proxyBadge={proxyBadge}
          ipSharedCount={ipSharedCount}
          ipPeerNames={ipPeerNames}
          auditing={auditing}
          onRunAudit={() => void handleAudit()}
        />

        <HeaderToolbarControls
          account={account}
          providerName={providerSpec.name}
          supportsTeamMode={supportsTeamMode}
          isStandalone={isStandalone}
          slot={slot}
          compact={compact}
          splitViewEnabled={splitViewEnabled}
          auditing={auditing}
          onToggleVisibility={() =>
            openVisibilityModal(account.id, isStandalone ? 'team' : 'standalone')
          }
          onTogglePin={() => void updateAccount(account.id, { pinned: !account.pinned })}
          onToggleSplit={() => void toggleSplitView()}
          onCloseSecondary={() => void setSecondaryAccount(null)}
          onReload={() => void handleReload()}
          onAudit={() => void handleAudit()}
          onQuarantine={() => void quarantineAccount(account.id)}
        />
      </div>
    </div>
  )
}
