import { useEffect, useMemo, useRef, useState } from 'react'
import {
  BookOpen,
  Check,
  ChevronDown,
  ChevronRight,
  Columns2,
  Compass,
  Lock,
  MessageSquare,
  MoreHorizontal,
  Pencil,
  Pin,
  PinOff,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Settings,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Trash2,
  Users,
  X
} from 'lucide-react'
import { getAccountIpUsage } from '@shared/proxyIpUsage'
import { getSiteProviderSpec, providerSupportsTeamMode } from '@shared/siteProviders'
import type { AccountRuntimeSnapshot, MuseAccount, ProxySlot } from '@shared/types'
import { MuseAvatar, MuseIsleLogo, ProviderIcon } from '@/components/common/BrandIcons'
import { cn } from '@/lib/cn'
import { getMuseIsleApi } from '@/lib/ipcClient'
import { groupAccountsByProvider } from '@/lib/accountGrouping'
import {
  describeNetworkAudit,
  formatProxyBadge,
  getLiveStateMeta
} from '@/lib/accountStatusText'
import { useAppStore } from '@/store/useAppStore'

interface AccountCardProps {
  account: MuseAccount
  proxySlot?: ProxySlot
  runtime?: AccountRuntimeSnapshot
  selected: boolean
  isSecondary: boolean
  onSelect: (accountId: string) => void
}

function AccountCard({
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
  const deleteAccount = useAppStore((s) => s.deleteAccount)
  const quarantineAccount = useAppStore((s) => s.quarantineAccount)
  const restoreAccount = useAppStore((s) => s.restoreAccount)
  const openEditAccountModal = useAppStore((s) => s.openEditAccountModal)
  const openVisibilityModal = useAppStore((s) => s.openVisibilityModal)
  const setSecondaryAccount = useAppStore((s) => s.setSecondaryAccount)
  const acquireOverlayLock = useAppStore((s) => s.acquireOverlayLock)
  const pushToast = useAppStore((s) => s.pushToast)

  const [menuOpen, setMenuOpen] = useState(false)
  const [editingNote, setEditingNote] = useState(false)
  const [draftNote, setDraftNote] = useState(account.roleNote)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const menuRef = useRef<HTMLDivElement>(null)
  const noteInputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    setDraftNote(account.roleNote)
  }, [account.roleNote])

  useEffect(() => {
    if (!menuOpen && !editingNote) return
    return acquireOverlayLock()
  }, [menuOpen, editingNote, acquireOverlayLock])

  useEffect(() => {
    if (editingNote) {
      noteInputRef.current?.focus()
      noteInputRef.current?.select()
    }
  }, [editingNote])

  useEffect(() => {
    if (!menuOpen) return
    const handleOutside = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setMenuOpen(false)
        setConfirmDelete(false)
      }
    }
    const handleEsc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setMenuOpen(false)
        setConfirmDelete(false)
      }
    }
    window.addEventListener('mousedown', handleOutside)
    window.addEventListener('keydown', handleEsc)
    return () => {
      window.removeEventListener('mousedown', handleOutside)
      window.removeEventListener('keydown', handleEsc)
    }
  }, [menuOpen])

  const providerSpec = getSiteProviderSpec(account)
  const supportsTeamMode = providerSupportsTeamMode(account)
  const liveMeta = getLiveStateMeta(runtime?.liveState, account.health)
  const proxyBadge = formatProxyBadge(account, proxySlot, runtime)
  const isStandalone = !supportsTeamMode || account.visibility === 'standalone'
  const ipUsage = getAccountIpUsage(account, accounts, proxies, runtimeStatus?.accounts)
  const ipSharedCount = Math.max(ipUsage.count, runtime?.network.ipSharedAccountCount ?? 0)

  const commitNote = async () => {
    const trimmed = draftNote.trim()
    setEditingNote(false)
    if (trimmed !== account.roleNote) {
      await updateAccount(account.id, { roleNote: trimmed })
    }
  }

  const runNetworkAudit = async () => {
    setMenuOpen(false)
    const api = getMuseIsleApi()
    if (!api) return
    try {
      const audit = await api.accounts.networkAudit(account.id)
      const sharedCount = audit.ipSharedAccountCount ?? ipSharedCount
      pushToast({
        title: `网络体检 · ${account.name}`,
        ...describeNetworkAudit(audit, sharedCount, providerSpec.name)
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
    setMenuOpen(false)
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
        pushToast({
          tone: 'info',
          title: `Muse 头像已是最新 · ${account.name}`
        })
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
    setMenuOpen(false)
    const api = getMuseIsleApi()
    if (!api) return
    try {
      await api.accounts.clearAvatar(account.id)
      pushToast({
        tone: 'info',
        title: `已恢复默认图标 · ${account.name}`
      })
    } catch (err) {
      pushToast({
        tone: 'error',
        title: '清除缓存头像失败',
        detail: err instanceof Error ? err.message : String(err)
      })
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
          selected
            ? 'bg-surface shadow-soft dark:bg-active dark:shadow-none'
            : isSecondary
              ? 'bg-accent-50 ring-1 ring-inset ring-line-strong'
              : 'hover:bg-hover',
          menuOpen && !selected && 'bg-hover'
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
          {/* Line 1: Name + compact inline metadata */}
          <div className="flex items-center justify-between gap-1.5">
            <span className="truncate text-[13px] font-semibold leading-4 tracking-[-0.01em] text-ink">
              {account.name}
            </span>

            <div
              className={cn(
                'flex shrink-0 items-center gap-1 text-[11px] tabular-nums transition-opacity duration-120',
                menuOpen ? 'opacity-0' : 'group-hover:opacity-0'
              )}
            >
              {account.pinned && (
                <span title="已置顶常驻热保活" className="text-ink-muted">
                  <Pin className="size-2.5" />
                </span>
              )}
              {isSecondary && (
                <span
                  title="当前处于双屏右侧"
                  className="rounded bg-accent-100 px-1 py-0.5 text-[9.5px] font-semibold leading-none text-ink"
                >
                  右屏
                </span>
              )}
              {ipSharedCount > 1 && (
                <span
                  title={`当前 ${ipSharedCount} 个号共用此 IP：${ipUsage.accountNames.join('、')}`}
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
                className={cn(
                  'inline-flex items-center gap-1',
                  proxyBadge.tone === 'error'
                    ? 'text-status-error-ink'
                    : proxyBadge.tone === 'warning'
                      ? 'text-status-attention-ink'
                      : 'text-ink-muted'
                )}
              >
                {proxyBadge.countryCode ? (
                  <>
                    <span className="text-[10px] font-semibold tracking-[0.02em] text-ink-secondary">
                      {proxyBadge.countryCode}
                    </span>
                    {typeof proxyBadge.latencyMs === 'number' &&
                      Number.isFinite(proxyBadge.latencyMs) && (
                        <span>{Math.round(proxyBadge.latencyMs)}ms</span>
                      )}
                  </>
                ) : (
                  <span className="max-w-[72px] truncate">{proxyBadge.label}</span>
                )}
              </span>
            </div>
          </div>

          {/* Line 2: Clean 1-line role note (inline editable, zero nested box) */}
          <div
            className="mt-0.5 flex items-center gap-1"
            onClick={(e) => {
              if (editingNote) e.stopPropagation()
            }}
          >
            {editingNote ? (
              <div className="flex w-full items-center gap-1 rounded-md border border-line-strong bg-surface px-1.5 py-0.5">
                <input
                  ref={noteInputRef}
                  value={draftNote}
                  onChange={(e) => setDraftNote(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault()
                      void commitNote()
                    } else if (e.key === 'Escape') {
                      e.preventDefault()
                      setDraftNote(account.roleNote)
                      setEditingNote(false)
                    }
                  }}
                  onBlur={() => void commitNote()}
                  placeholder="输入身份备注…"
                  className="min-w-0 flex-1 bg-transparent text-[11.5px] leading-4 text-ink placeholder:text-ink-faint"
                />
                <button
                  type="button"
                  aria-label="保存备注"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => void commitNote()}
                  className="press-icon rounded p-0.5 text-status-online-ink hover:bg-hover"
                >
                  <Check className="size-3" />
                </button>
                <button
                  type="button"
                  aria-label="取消编辑"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => {
                    setDraftNote(account.roleNote)
                    setEditingNote(false)
                  }}
                  className="press-icon rounded p-0.5 text-ink-muted hover:bg-hover"
                >
                  <X className="size-3" />
                </button>
              </div>
            ) : (
              <p
                title={account.roleNote || liveMeta.label}
                className={cn(
                  'min-w-0 flex-1 truncate text-[11.5px] leading-4',
                  account.roleNote ? 'text-ink-muted' : 'text-ink-faint'
                )}
              >
                {account.roleNote || liveMeta.label}
              </p>
            )}
          </div>
        </div>
      </div>

      {/* Hover Quick Actions (Edit note + Context menu) */}
      {!editingNote && (
        <div
          className={cn(
            'absolute top-2 right-1.5 flex items-center gap-0.5 transition-opacity duration-120',
            menuOpen ? 'opacity-100' : 'opacity-0 group-hover:opacity-100'
          )}
        >
          <button
            type="button"
            title="快速编辑身份备注"
            aria-label={`编辑 ${account.name} 的身份备注`}
            onClick={(e) => {
              e.stopPropagation()
              setDraftNote(account.roleNote)
              setEditingNote(true)
            }}
            className="press-icon grid size-6 place-items-center rounded-[6px] text-ink-muted hover:bg-active hover:text-ink"
          >
            <Pencil className="size-3" />
          </button>

          <button
            type="button"
            aria-label={`${account.name} 操作菜单`}
            onClick={(e) => {
              e.stopPropagation()
              setMenuOpen((v) => !v)
              setConfirmDelete(false)
            }}
            className={cn(
              'press-icon grid size-6 place-items-center rounded-[6px] text-ink-muted hover:bg-active hover:text-ink',
              menuOpen && 'bg-active text-ink'
            )}
          >
            <MoreHorizontal className="size-3.5" />
          </button>
        </div>
      )}

      {/* Context / Action Popover */}
      {menuOpen && (
        <div
          ref={menuRef}
          className="animate-pop-in absolute top-8 right-1.5 z-50 w-52 rounded-xl border border-line-strong bg-surface/95 p-1 shadow-pop backdrop-blur-xl"
          onClick={(e) => e.stopPropagation()}
        >
          <button
            type="button"
            onClick={() => {
              setMenuOpen(false)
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
                setMenuOpen(false)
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
              setMenuOpen(false)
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
              setMenuOpen(false)
              void setSecondaryAccount(isSecondary ? null : account.id)
            }}
            className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12.5px] text-ink hover:bg-hover"
          >
            <Columns2 className="size-3.5 text-ink-secondary" />
            {isSecondary ? '移出双屏右侧' : '设为双屏右侧视图'}
          </button>

          <button
            type="button"
            onClick={() => void runNetworkAudit()}
            className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12.5px] text-ink hover:bg-hover"
          >
            <ShieldCheck className="size-3.5 text-status-online-ink" />
            防泄漏与网络体检
          </button>

          {providerSpec.supportsAvatarSync && (
            <>
              <button
                type="button"
                onClick={() => void syncAvatar()}
                className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12.5px] text-ink hover:bg-hover"
              >
                <RefreshCw className="size-3.5 text-ink-secondary" />
                刷新同步 Muse 头像
              </button>

              {account.avatar && (
                <button
                  type="button"
                  onClick={() => void clearAvatar()}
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
                setMenuOpen(false)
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
                setMenuOpen(false)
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
            onClick={() => {
              if (!confirmDelete) {
                setConfirmDelete(true)
                return
              }
              setMenuOpen(false)
              setConfirmDelete(false)
              void deleteAccount(account.id)
            }}
            className={cn(
              'flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12.5px] text-status-error-ink',
              confirmDelete ? 'bg-status-error/15 font-medium' : 'hover:bg-status-error/10'
            )}
          >
            <Trash2 className="size-3.5" />
            {confirmDelete ? '再次点击确认永久删除' : '删除账号与分区'}
          </button>
        </div>
      )}
    </div>
  )
}

export function Sidebar() {
  const activeRoute = useAppStore((s) => s.activeRoute)
  const setActiveRoute = useAppStore((s) => s.setActiveRoute)
  const openSettings = useAppStore((s) => s.openSettings)
  const accounts = useAppStore((s) => s.accounts)
  const proxies = useAppStore((s) => s.proxies)
  const rooms = useAppStore((s) => s.rooms)
  const selectedAccountId = useAppStore((s) => s.selectedAccountId)
  const secondaryAccountId = useAppStore((s) => s.secondaryAccountId)
  const splitViewEnabled = useAppStore((s) => s.splitViewEnabled)
  const selectAccount = useAppStore((s) => s.selectAccount)
  const collapsedProviders = useAppStore((s) => s.collapsedProviders)
  const toggleProviderCollapsed = useAppStore((s) => s.toggleProviderCollapsed)
  const openCreateAccountModal = useAppStore((s) => s.openCreateAccountModal)
  const openCommandPalette = useAppStore((s) => s.openCommandPalette)
  const runtimeStatus = useAppStore((s) => s.runtimeStatus)
  const mcpStatus = useAppStore((s) => s.mcpStatus)
  const pendingApprovals = useAppStore((s) => s.pendingApprovals)

  const providerGroups = useMemo(() => groupAccountsByProvider(accounts), [accounts])
  const proxyMap = useMemo(() => {
    const map = new Map<string, ProxySlot>()
    for (const p of proxies) map.set(p.id, p)
    return map
  }, [proxies])

  const healthyProxyCount =
    runtimeStatus?.proxiesHealthy ??
    proxies.filter((p) => p.status === 'available' || p.status === 'assigned').length
  const totalProxyCount = runtimeStatus?.proxiesTotal ?? proxies.length
  const isolatedActiveCount = accounts.filter((a) => a.health === 'active').length
  const pendingCount = Math.max(pendingApprovals.length, mcpStatus.pendingApprovals ?? 0)

  return (
    <aside className="flex h-full w-[260px] shrink-0 flex-col border-r border-line bg-canvas select-none">
      {/* Top Brand Header — Clean macOS Lockup */}
      <header className="drag-region flex h-[48px] shrink-0 items-center justify-between gap-2 px-3">
        <div className="no-drag flex items-center gap-2">
          <MuseIsleLogo size={25} className="shrink-0" />
          <span className="font-display text-[14px] font-semibold tracking-[-0.02em] text-ink">
            MuseIsle
          </span>
        </div>

        <button
          type="button"
          onClick={() => openCreateAccountModal('team', 'muse')}
          title="新建隔离账号"
          aria-label="新建隔离账号"
          className="no-drag press-icon grid size-7 place-items-center rounded-[7px] text-ink-secondary hover:bg-hover hover:text-ink"
        >
          <Plus className="size-4" />
        </button>
      </header>

      {/* macOS Finder / Mail style Search Trigger */}
      <div className="no-drag shrink-0 px-2.5 pb-2.5">
        <button
          type="button"
          onClick={() => openCommandPalette()}
          title="快捷搜索与切换 (Ctrl+K)"
          className="press flex h-[30px] w-full items-center gap-2 rounded-[8px] border border-line bg-surface/75 px-2.5 text-[12px] text-ink-muted transition-colors hover:border-line-strong hover:bg-surface hover:text-ink-secondary dark:bg-sunken/80 dark:hover:bg-surface"
        >
          <Search className="size-3.5 shrink-0 text-ink-muted" />
          <span className="min-w-0 flex-1 truncate text-left">搜索账号或命令…</span>
          <span className="shrink-0 rounded-[5px] border border-line bg-surface px-1.5 py-0.5 font-sans text-[10px] font-medium leading-none text-ink-muted shadow-hairline">
            Ctrl K
          </span>
        </button>
      </div>

      {/* Scrollable Navigation + Account Lists */}
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto px-2 pb-2">
        {/* Top Workspace Navigation — macOS Source List */}
        <nav className="space-y-0.5 pb-3">
          <button
            type="button"
            onClick={() => setActiveRoute('orchestrator')}
            aria-current={activeRoute === 'orchestrator' ? 'page' : undefined}
            className={cn(
              'press flex h-8 w-full items-center gap-2.5 rounded-[8px] px-2.5 text-left text-[13px] transition-all',
              activeRoute === 'orchestrator'
                ? 'bg-surface font-semibold text-ink shadow-soft dark:bg-active dark:shadow-none'
                : 'font-medium text-ink-secondary hover:bg-hover hover:text-ink'
            )}
          >
            <Compass
              className={cn(
                'size-[15px] shrink-0',
                activeRoute === 'orchestrator' ? 'text-ink' : 'text-ink-muted'
              )}
            />
            <span className="min-w-0 flex-1 truncate">协调者</span>
          </button>

          <button
            type="button"
            onClick={() => setActiveRoute('rooms')}
            aria-current={activeRoute === 'rooms' ? 'page' : undefined}
            className={cn(
              'press flex h-8 w-full items-center gap-2.5 rounded-[8px] px-2.5 text-left text-[13px] transition-all',
              activeRoute === 'rooms'
                ? 'bg-surface font-semibold text-ink shadow-soft dark:bg-active dark:shadow-none'
                : 'font-medium text-ink-secondary hover:bg-hover hover:text-ink'
            )}
          >
            <MessageSquare
              className={cn(
                'size-[15px] shrink-0',
                activeRoute === 'rooms' ? 'text-ink' : 'text-ink-muted'
              )}
            />
            <span className="min-w-0 flex-1 truncate">协作群聊</span>
            {rooms.length > 0 && (
              <span className="text-[11px] font-medium text-ink-muted tabular-nums">
                {rooms.length}
              </span>
            )}
          </button>

          <button
            type="button"
            onClick={() => setActiveRoute('memory')}
            aria-current={activeRoute === 'memory' ? 'page' : undefined}
            className={cn(
              'press flex h-8 w-full items-center gap-2.5 rounded-[8px] px-2.5 text-left text-[13px] transition-all',
              activeRoute === 'memory'
                ? 'bg-surface font-semibold text-ink shadow-soft dark:bg-active dark:shadow-none'
                : 'font-medium text-ink-secondary hover:bg-hover hover:text-ink'
            )}
          >
            <BookOpen
              className={cn(
                'size-[15px] shrink-0',
                activeRoute === 'memory' ? 'text-ink' : 'text-ink-muted'
              )}
            />
            <span className="min-w-0 flex-1 truncate">记忆与日记</span>
          </button>
        </nav>

        {/* Collapsible Platform Account Groups (Muse / Hark / Hey Momo) */}
        <div className="space-y-2.5">
          {providerGroups.map(({ provider, accounts: groupAccounts }) => {
            const spec = getSiteProviderSpec(provider)
            const collapsed = Boolean(collapsedProviders[provider])
            return (
              <section key={provider}>
                <div className="mb-0.5 flex items-center justify-between px-1.5">
                  <button
                    type="button"
                    onClick={() => toggleProviderCollapsed(provider)}
                    className="flex min-w-0 items-center gap-1.5 rounded px-0.5 py-0.5 text-[11px] font-semibold tracking-[0.01em] text-ink-muted hover:text-ink"
                  >
                    {collapsed ? (
                      <ChevronRight className="size-3 shrink-0" />
                    ) : (
                      <ChevronDown className="size-3 shrink-0" />
                    )}
                    <ProviderIcon provider={provider} size={14} />
                    <span className="truncate">{spec.name}</span>
                    <span className="font-normal text-ink-faint tabular-nums">
                      {groupAccounts.length}
                    </span>
                    {!spec.supportsTeamMode && (
                      <span
                        title="独立隔离 · 不挂载协作脚本 · 不参与协作与 MCP"
                        className="rounded bg-sunken px-1 py-0.5 text-[9px] font-medium leading-none text-ink-faint"
                      >
                        纯隔离
                      </span>
                    )}
                  </button>
                  <button
                    type="button"
                    title={`添加 ${spec.name} 账号`}
                    aria-label={`添加 ${spec.name} 账号`}
                    onClick={() =>
                      openCreateAccountModal(
                        spec.supportsTeamMode ? 'team' : 'standalone',
                        provider
                      )
                    }
                    className="press-icon grid size-5 shrink-0 place-items-center rounded-[5px] text-ink-muted hover:bg-hover hover:text-ink"
                  >
                    <Plus className="size-3.5" />
                  </button>
                </div>

                {!collapsed && (
                  <>
                    {groupAccounts.length === 0 ? (
                      spec.supportsTeamMode ? (
                        <button
                          type="button"
                          onClick={() => openCreateAccountModal('team', provider)}
                          className="press mx-1 my-1 flex w-[calc(100%-8px)] flex-col items-center justify-center gap-1 rounded-[10px] border border-dashed border-line-strong bg-surface/60 px-3 py-3 text-center transition-colors hover:border-ink-muted hover:bg-surface"
                        >
                          <Plus className="size-3.5 text-ink-secondary" />
                          <span className="text-[12px] font-medium text-ink">
                            添加 {spec.name} 账号
                          </span>
                          <span className="text-[10.5px] text-ink-muted">
                            独立代理隔离 · 支持协作团队与独立空间
                          </span>
                        </button>
                      ) : (
                        <button
                          type="button"
                          onClick={() => openCreateAccountModal('standalone', provider)}
                          className="press mx-1 my-0.5 flex w-[calc(100%-8px)] items-center justify-center gap-1.5 rounded-[9px] border border-dashed border-line bg-surface/40 px-2.5 py-2 text-[11.5px] text-ink-muted transition-colors hover:border-line-strong hover:bg-surface hover:text-ink"
                        >
                          <Plus className="size-3 shrink-0" />
                          <span>添加 {spec.name} 账号</span>
                        </button>
                      )
                    ) : (
                      <div className="space-y-0.5">
                        {groupAccounts.map((account) => (
                          <AccountCard
                            key={account.id}
                            account={account}
                            proxySlot={
                              account.proxySlotId ? proxyMap.get(account.proxySlotId) : undefined
                            }
                            runtime={runtimeStatus?.accounts[account.id]}
                            selected={activeRoute === 'muse' && selectedAccountId === account.id}
                            isSecondary={splitViewEnabled && secondaryAccountId === account.id}
                            onSelect={selectAccount}
                          />
                        ))}
                      </div>
                    )}
                  </>
                )}
              </section>
            )
          })}
        </div>
      </div>

      {/* Bottom Global Status Bar — Minimal macOS Footer */}
      <footer className="no-drag flex h-[40px] shrink-0 items-center justify-between gap-1.5 border-t border-line bg-canvas px-2.5">
        <div className="flex min-w-0 items-center gap-1.5 text-[11.5px] text-ink-muted">
          <span
            className="inline-flex items-center gap-1.5 truncate px-1"
            title="当前隔离运行的账号数"
          >
            <span
              className={cn(
                'size-[6.5px] shrink-0 rounded-full',
                isolatedActiveCount > 0 ? 'bg-status-online' : 'bg-status-offline'
              )}
            />
            <span className="font-medium text-ink-secondary tabular-nums">
              {isolatedActiveCount} 隔离
            </span>
          </span>

          <button
            type="button"
            onClick={() => openSettings('proxies')}
            title="查看代理池健康状态"
            className="truncate rounded-[6px] px-1.5 py-0.5 text-ink-muted tabular-nums transition-colors hover:bg-hover hover:text-ink"
          >
            代理 {healthyProxyCount}/{totalProxyCount}
          </button>

          <button
            type="button"
            onClick={() => openSettings('mcp')}
            title={
              mcpStatus.running
                ? `本地 MCP 运行中 (127.0.0.1:${mcpStatus.port})`
                : '本地 MCP 未开启'
            }
            className={cn(
              'relative inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[10.5px] font-medium transition-colors',
              mcpStatus.running
                ? 'bg-status-online/12 text-status-online-ink hover:bg-status-online/18'
                : 'bg-hover text-ink-muted hover:bg-active hover:text-ink'
            )}
          >
            <span
              className={cn(
                'size-1.5 rounded-full',
                mcpStatus.running ? 'bg-status-online' : 'bg-status-offline'
              )}
            />
            <span>MCP</span>
            {pendingCount > 0 && (
              <span className="ml-0.5 grid min-w-3.5 place-items-center rounded-full bg-status-attention px-1 text-[9.5px] font-semibold text-white tabular-nums">
                {pendingCount}
              </span>
            )}
          </button>
        </div>

        <button
          type="button"
          title="全局设置"
          aria-label="打开全局设置"
          onClick={() => openSettings()}
          className={cn(
            'press-icon grid size-7 shrink-0 place-items-center rounded-[7px] transition-colors',
            activeRoute === 'settings'
              ? 'bg-surface text-ink shadow-soft dark:bg-active dark:shadow-none'
              : 'text-ink-muted hover:bg-hover hover:text-ink'
          )}
        >
          <Settings className="size-[15px]" />
        </button>
      </footer>
    </aside>
  )
}
