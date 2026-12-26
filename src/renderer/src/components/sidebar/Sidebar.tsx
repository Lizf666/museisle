/**
 * Main application sidebar with workspace navigation, collapsible platform account groups, and status bar.
 *
 * Responsibility: render top brand header, search trigger, workspace routes, per-platform account lists, and global footer status
 * Features: multi-platform account sidebar, workspace navigation, MCP/proxy status bar
 * Depends on: siteProviders, accountGrouping, BrandIcons, AccountCard, useAppStore
 */

import { useMemo } from 'react'
import {
  BookOpen,
  ChevronDown,
  ChevronRight,
  Compass,
  MessageSquare,
  Plus,
  Search,
  Settings
} from 'lucide-react'
import { getSiteProviderSpec } from '@shared/siteProviders'
import type { AccountProvider, AccountRuntimeSnapshot, MuseAccount, ProxySlot } from '@shared/types'
import { MuseIsleLogo, ProviderIcon } from '@/components/common/BrandIcons'
import { groupAccountsByProvider } from '@/lib/accountGrouping'
import { cn } from '@/lib/cn'
import { useAppStore, type AppStoreState } from '@/store/useAppStore'
import { AccountCard } from './AccountCard'

type WorkspaceRoute = AppStoreState['activeRoute']

function SidebarWorkspaceNav(props: {
  activeRoute: WorkspaceRoute
  roomCount: number
  onSelectRoute: (route: WorkspaceRoute) => void
}) {
  const navBtnClass = (active: boolean) =>
    cn(
      'press flex h-8 w-full items-center gap-2.5 rounded-[8px] px-2.5 text-left text-[13px] transition-all',
      active
        ? 'bg-surface font-semibold text-ink shadow-soft dark:bg-active dark:shadow-none'
        : 'font-medium text-ink-secondary hover:bg-hover hover:text-ink'
    )
  const iconClass = (active: boolean) =>
    cn('size-[15px] shrink-0', active ? 'text-ink' : 'text-ink-muted')

  return (
    <nav className="space-y-0.5 pb-3">
      <button
        type="button"
        onClick={() => props.onSelectRoute('orchestrator')}
        aria-current={props.activeRoute === 'orchestrator' ? 'page' : undefined}
        className={navBtnClass(props.activeRoute === 'orchestrator')}
      >
        <Compass className={iconClass(props.activeRoute === 'orchestrator')} />
        <span className="min-w-0 flex-1 truncate">协调者</span>
      </button>

      <button
        type="button"
        onClick={() => props.onSelectRoute('rooms')}
        aria-current={props.activeRoute === 'rooms' ? 'page' : undefined}
        className={navBtnClass(props.activeRoute === 'rooms')}
      >
        <MessageSquare className={iconClass(props.activeRoute === 'rooms')} />
        <span className="min-w-0 flex-1 truncate">协作群聊</span>
        {props.roomCount > 0 && (
          <span className="text-[11px] font-medium text-ink-muted tabular-nums">
            {props.roomCount}
          </span>
        )}
      </button>

      <button
        type="button"
        onClick={() => props.onSelectRoute('memory')}
        aria-current={props.activeRoute === 'memory' ? 'page' : undefined}
        className={navBtnClass(props.activeRoute === 'memory')}
      >
        <BookOpen className={iconClass(props.activeRoute === 'memory')} />
        <span className="min-w-0 flex-1 truncate">记忆与日记</span>
      </button>
    </nav>
  )
}

function ProviderAccountGroup(props: {
  provider: AccountProvider
  accounts: readonly MuseAccount[]
  collapsed: boolean
  activeRoute: WorkspaceRoute
  selectedAccountId: string | null
  splitViewEnabled: boolean
  secondaryAccountId: string | null
  proxyMap: ReadonlyMap<string, ProxySlot>
  runtimeAccounts?: Record<string, AccountRuntimeSnapshot>
  onToggleCollapsed: (provider: AccountProvider) => void
  onCreateAccount: (visibility: 'team' | 'standalone', provider: AccountProvider) => void
  onSelectAccount: (accountId: string) => void
}) {
  const { provider, accounts, collapsed } = props
  const spec = getSiteProviderSpec(provider)

  return (
    <section>
      <div className="mb-0.5 flex items-center justify-between px-1.5">
        <button
          type="button"
          onClick={() => props.onToggleCollapsed(provider)}
          className="flex min-w-0 items-center gap-1.5 rounded px-0.5 py-0.5 text-[11px] font-semibold tracking-[0.01em] text-ink-muted hover:text-ink"
        >
          {collapsed ? (
            <ChevronRight className="size-3 shrink-0" />
          ) : (
            <ChevronDown className="size-3 shrink-0" />
          )}
          <ProviderIcon provider={provider} size={14} />
          <span className="truncate">{spec.name}</span>
          <span className="font-normal text-ink-faint tabular-nums">{accounts.length}</span>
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
            props.onCreateAccount(spec.supportsTeamMode ? 'team' : 'standalone', provider)
          }
          className="press-icon grid size-5 shrink-0 place-items-center rounded-[5px] text-ink-muted hover:bg-hover hover:text-ink"
        >
          <Plus className="size-3.5" />
        </button>
      </div>

      {!collapsed && (
        <>
          {accounts.length === 0 ? (
            spec.supportsTeamMode ? (
              <button
                type="button"
                onClick={() => props.onCreateAccount('team', provider)}
                className="press mx-1 my-1 flex w-[calc(100%-8px)] flex-col items-center justify-center gap-1 rounded-[10px] border border-dashed border-line-strong bg-surface/60 px-3 py-3 text-center transition-colors hover:border-ink-muted hover:bg-surface"
              >
                <Plus className="size-3.5 text-ink-secondary" />
                <span className="text-[12px] font-medium text-ink">添加 {spec.name} 账号</span>
                <span className="text-[10.5px] text-ink-muted">
                  独立代理隔离 · 支持协作团队与独立空间
                </span>
              </button>
            ) : (
              <button
                type="button"
                onClick={() => props.onCreateAccount('standalone', provider)}
                className="press mx-1 my-0.5 flex w-[calc(100%-8px)] items-center justify-center gap-1.5 rounded-[9px] border border-dashed border-line bg-surface/40 px-2.5 py-2 text-[11.5px] text-ink-muted transition-colors hover:border-line-strong hover:bg-surface hover:text-ink"
              >
                <Plus className="size-3 shrink-0" />
                <span>添加 {spec.name} 账号</span>
              </button>
            )
          ) : (
            <div className="space-y-0.5">
              {accounts.map((account) => (
                <AccountCard
                  key={account.id}
                  account={account}
                  proxySlot={
                    account.proxySlotId ? props.proxyMap.get(account.proxySlotId) : undefined
                  }
                  runtime={props.runtimeAccounts?.[account.id]}
                  selected={props.activeRoute === 'muse' && props.selectedAccountId === account.id}
                  isSecondary={props.splitViewEnabled && props.secondaryAccountId === account.id}
                  onSelect={props.onSelectAccount}
                />
              ))}
            </div>
          )}
        </>
      )}
    </section>
  )
}

function SidebarFooter(props: {
  isolatedActiveCount: number
  healthyProxyCount: number
  totalProxyCount: number
  mcpRunning: boolean
  mcpPort: number
  pendingCount: number
  activeRoute: WorkspaceRoute
  onOpenSettings: (tab?: 'orchestrator' | 'proxies' | 'mcp' | 'memory') => void
}) {
  return (
    <footer className="no-drag flex h-[40px] shrink-0 items-center justify-between gap-1.5 border-t border-line bg-canvas px-2.5">
      <div className="flex min-w-0 items-center gap-1.5 text-[11.5px] text-ink-muted">
        <span
          className="inline-flex items-center gap-1.5 truncate px-1"
          title="当前隔离运行的账号数"
        >
          <span
            className={cn(
              'size-[6.5px] shrink-0 rounded-full',
              props.isolatedActiveCount > 0 ? 'bg-status-online' : 'bg-status-offline'
            )}
          />
          <span className="font-medium text-ink-secondary tabular-nums">
            {props.isolatedActiveCount} 隔离
          </span>
        </span>

        <button
          type="button"
          onClick={() => props.onOpenSettings('proxies')}
          title="查看代理池健康状态"
          className="truncate rounded-[6px] px-1.5 py-0.5 text-ink-muted tabular-nums transition-colors hover:bg-hover hover:text-ink"
        >
          代理 {props.healthyProxyCount}/{props.totalProxyCount}
        </button>

        <button
          type="button"
          onClick={() => props.onOpenSettings('mcp')}
          title={
            props.mcpRunning ? `本地 MCP 运行中 (127.0.0.1:${props.mcpPort})` : '本地 MCP 未开启'
          }
          className={cn(
            'relative inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[10.5px] font-medium transition-colors',
            props.mcpRunning
              ? 'bg-status-online/12 text-status-online-ink hover:bg-status-online/18'
              : 'bg-hover text-ink-muted hover:bg-active hover:text-ink'
          )}
        >
          <span
            className={cn(
              'size-1.5 rounded-full',
              props.mcpRunning ? 'bg-status-online' : 'bg-status-offline'
            )}
          />
          <span>MCP</span>
          {props.pendingCount > 0 && (
            <span className="ml-0.5 grid min-w-3.5 place-items-center rounded-full bg-status-attention px-1 text-[9.5px] font-semibold text-white tabular-nums">
              {props.pendingCount}
            </span>
          )}
        </button>
      </div>

      <button
        type="button"
        title="全局设置"
        aria-label="打开全局设置"
        onClick={() => props.onOpenSettings()}
        className={cn(
          'press-icon grid size-7 shrink-0 place-items-center rounded-[7px] transition-colors',
          props.activeRoute === 'settings'
            ? 'bg-surface text-ink shadow-soft dark:bg-active dark:shadow-none'
            : 'text-ink-muted hover:bg-hover hover:text-ink'
        )}
      >
        <Settings className="size-[15px]" />
      </button>
    </footer>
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

      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto px-2 pb-2">
        <SidebarWorkspaceNav
          activeRoute={activeRoute}
          roomCount={rooms.length}
          onSelectRoute={setActiveRoute}
        />

        <div className="space-y-2.5">
          {providerGroups.map(({ provider, accounts: groupAccounts }) => (
            <ProviderAccountGroup
              key={provider}
              provider={provider}
              accounts={groupAccounts}
              collapsed={Boolean(collapsedProviders[provider])}
              activeRoute={activeRoute}
              selectedAccountId={selectedAccountId}
              splitViewEnabled={splitViewEnabled}
              secondaryAccountId={secondaryAccountId}
              proxyMap={proxyMap}
              runtimeAccounts={runtimeStatus?.accounts}
              onToggleCollapsed={toggleProviderCollapsed}
              onCreateAccount={openCreateAccountModal}
              onSelectAccount={selectAccount}
            />
          ))}
        </div>
      </div>

      <SidebarFooter
        isolatedActiveCount={isolatedActiveCount}
        healthyProxyCount={healthyProxyCount}
        totalProxyCount={totalProxyCount}
        mcpRunning={mcpStatus.running}
        mcpPort={mcpStatus.port}
        pendingCount={pendingCount}
        activeRoute={activeRoute}
        onOpenSettings={openSettings}
      />
    </aside>
  )
}
