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
import {
  clampMaxAccountsPerProxy,
  getSlotAssignedAccountIds,
  normalizeSlotPoolId
} from '@shared/proxyPool'
import { getSiteProviderSpec, providerSupportsTeamMode } from '@shared/siteProviders'
import type { AccountRuntimeSnapshot, MuseAccount, ProxySlot } from '@shared/types'
import { MuseAvatar, ProviderIcon } from '@/components/common/BrandIcons'
import { cn } from '@/lib/cn'
import { getMuseIsleApi } from '@/lib/ipcClient'
import {
  describeNetworkAudit,
  formatProxyBadge,
  getLiveStateMeta,
  getNetworkNotice,
  isNetworkLive
} from '@/lib/accountStatusText'
import { useAppStore } from '@/store/useAppStore'

interface MuseViewportHeaderProps {
  account: MuseAccount
  proxySlot?: ProxySlot
  runtime?: AccountRuntimeSnapshot
  slot: 'primary' | 'secondary'
  compact?: boolean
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
  const proxyPools = useAppStore((s) => s.proxyPools)
  const runtimeStatus = useAppStore((s) => s.runtimeStatus)
  const updateAccount = useAppStore((s) => s.updateAccount)
  const openVisibilityModal = useAppStore((s) => s.openVisibilityModal)
  const toggleSplitView = useAppStore((s) => s.toggleSplitView)
  const splitViewEnabled = useAppStore((s) => s.splitViewEnabled)
  const setSecondaryAccount = useAppStore((s) => s.setSecondaryAccount)
  const quarantineAccount = useAppStore((s) => s.quarantineAccount)
  const settings = useAppStore((s) => s.settings)
  const pushToast = useAppStore((s) => s.pushToast)
  const acquireOverlayLock = useAppStore((s) => s.acquireOverlayLock)

  const [editingNote, setEditingNote] = useState(false)
  const [draftNote, setDraftNote] = useState(account.roleNote)
  const [auditing, setAuditing] = useState(false)
  const [netPopoverOpen, setNetPopoverOpen] = useState(false)
  const inputRef = useRef<HTMLInputElement>(null)
  const netPopoverRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    setDraftNote(account.roleNote)
    setNetPopoverOpen(false)
  }, [account.roleNote, account.id])

  useEffect(() => {
    if (!editingNote && !netPopoverOpen) return
    return acquireOverlayLock()
  }, [editingNote, netPopoverOpen, acquireOverlayLock])

  useEffect(() => {
    if (editingNote) {
      inputRef.current?.focus()
      inputRef.current?.select()
    }
  }, [editingNote])

  useEffect(() => {
    if (!netPopoverOpen) return
    const handleOutside = (e: MouseEvent) => {
      if (netPopoverRef.current && !netPopoverRef.current.contains(e.target as Node)) {
        setNetPopoverOpen(false)
      }
    }
    const handleEsc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setNetPopoverOpen(false)
    }
    window.addEventListener('mousedown', handleOutside)
    window.addEventListener('keydown', handleEsc)
    return () => {
      window.removeEventListener('mousedown', handleOutside)
      window.removeEventListener('keydown', handleEsc)
    }
  }, [netPopoverOpen])

  const providerSpec = getSiteProviderSpec(account)
  const supportsTeamMode = providerSupportsTeamMode(account)
  const liveMeta = getLiveStateMeta(runtime?.liveState, account.health)
  const proxyBadge = formatProxyBadge(account, proxySlot, runtime)
  const isStandalone = !supportsTeamMode || account.visibility === 'standalone'
  const maxAccountsPerProxy = clampMaxAccountsPerProxy(settings.isolation.maxAccountsPerProxy)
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
  const relayActive =
    runtime?.network.relayActive ??
    Boolean(settings.isolation.relayProxyEnabled && settings.isolation.relayProxyUrl?.trim())
  const relayEndpoint =
    runtime?.network.relayEndpoint ||
    (settings.isolation.relayProxyEnabled ? settings.isolation.relayProxyUrl?.trim() : undefined)

  const networkNotice = getNetworkNotice(runtime, providerSpec.name)
  // Without a working connection, stored results describe the past and must not look current.
  const networkLive = isNetworkLive(runtime)
  const pastPrefix = networkLive ? '' : '上次 '
  const nodeName = proxySlot ? proxySlot.label || `${proxySlot.host}:${proxySlot.port}` : undefined
  const exitIp =
    runtime?.network.verifiedExitIp || account.lastVerifiedExitIp || proxySlot?.lastExitIp
  const exitCountry =
    runtime?.network.verifiedCountry || account.lastVerifiedCountry || proxySlot?.lastCountry
  const latencyMs = runtime?.network.latencyMs ?? account.lastLatencyMs ?? proxySlot?.lastLatencyMs
  const tunBypassIssue = networkLive ? runtime?.network.tunBypassIssue : undefined
  const outboundInterface = networkLive ? runtime?.network.outboundInterface : undefined

  const commitNote = async () => {
    const trimmed = draftNote.trim()
    setEditingNote(false)
    if (trimmed !== account.roleNote) {
      await updateAccount(account.id, { roleNote: trimmed })
    }
  }

  const handleReload = async () => {
    const api = getMuseIsleApi()
    if (!api) return
    await api.views.reload(account.id).catch(() => undefined)
  }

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
          providerSpec.name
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

  const netDotClass =
    proxyBadge.tone === 'error'
      ? 'bg-status-error'
      : proxyBadge.tone === 'warning'
        ? 'bg-status-attention'
        : proxyBadge.tone === 'muted'
          ? 'bg-status-offline'
          : 'bg-status-online'

  return (
    <div className="relative z-10 flex h-[46px] shrink-0 items-center justify-between gap-2.5 border-b border-line bg-surface/95 px-3.5 backdrop-blur-md select-none">
      {/* Left: Avatar + Account Name + Optional Platform Pill + Hairline Divider + Inline Editable Role Note */}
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

        {editingNote ? (
          <div className="flex min-w-0 flex-1 max-w-[320px] items-center gap-1">
            <input
              ref={inputRef}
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
              placeholder={
                supportsTeamMode
                  ? '添加角色分工备注（协调者选人依据）…'
                  : `添加 ${providerSpec.name} 账号备注…`
              }
              className="min-w-0 flex-1 rounded-[6px] border border-line-strong bg-surface px-2 py-0.5 text-[12px] text-ink shadow-hairline placeholder:text-ink-faint"
            />
            <button
              type="button"
              aria-label="保存备注"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => void commitNote()}
              className="press-icon grid size-6 shrink-0 place-items-center rounded-[6px] text-status-online-ink hover:bg-hover"
            >
              <Check className="size-3.5" />
            </button>
          </div>
        ) : (
          <button
            type="button"
            onClick={() => {
              setDraftNote(account.roleNote)
              setEditingNote(true)
            }}
            title={account.roleNote || `点击添加该 ${providerSpec.name} 账号的备注`}
            className="group/note flex min-w-0 max-w-[280px] items-center gap-1.5 rounded-[6px] px-1.5 py-1 text-left text-[12px] text-ink-muted transition-colors hover:bg-sunken hover:text-ink-secondary"
          >
            <span className={cn('truncate', !account.roleNote && 'text-ink-faint')}>
              {account.roleNote || (compact ? '添加备注…' : '点击添加身份备注…')}
            </span>
            <Pencil className="size-3 shrink-0 text-ink-faint opacity-0 transition-opacity group-hover/note:opacity-100" />
          </button>
        )}
      </div>

      {/* Right: Compact Network Pill (with Popover) + Unified macOS Toolbar Controls */}
      <div className="flex shrink-0 items-center gap-1">
        {/* Interactive Network / Proxy Pill */}
        <div ref={netPopoverRef} className="relative">
          <button
            type="button"
            onClick={() => setNetPopoverOpen((v) => !v)}
            title={
              proxyBadge.exitIp
                ? `出口 IP: ${proxyBadge.exitIp}（当前 ${Math.max(1, ipSharedCount)} 个号用此 IP${
                    ipPeerNames.length > 0 ? `，同用：${ipPeerNames.join('、')}` : ''
                  }；点击查看详情）`
                : '点击查看代理与防泄漏详情'
            }
            className={cn(
              'press inline-flex h-[26px] items-center gap-1.5 rounded-full border px-2.5 text-[11.5px] leading-none tabular-nums transition-colors',
              proxyBadge.tone === 'error'
                ? 'border-status-error/30 bg-status-error/10 text-status-error-ink'
                : proxyBadge.tone === 'warning'
                  ? 'border-status-attention/30 bg-status-attention/10 text-status-attention-ink'
                  : netPopoverOpen
                    ? 'border-line-strong bg-hover text-ink'
                    : 'border-line bg-sunken text-ink-secondary hover:border-line-strong hover:text-ink'
            )}
          >
            <span className={cn('size-[6.5px] shrink-0 rounded-full', netDotClass)} />
            {proxyBadge.countryCode ? (
              <>
                <span className="font-semibold tracking-[0.02em] text-ink">
                  {proxyBadge.countryCode}
                </span>
                {typeof proxyBadge.latencyMs === 'number' &&
                  Number.isFinite(proxyBadge.latencyMs) && (
                    <span className="text-ink-muted">{Math.round(proxyBadge.latencyMs)}ms</span>
                  )}
              </>
            ) : (
              <span className="max-w-[96px] truncate">{proxyBadge.label}</span>
            )}
            {ipSharedCount > 1 && (
              <span className="rounded-full bg-status-attention/15 px-1.5 py-0.5 text-[10px] font-semibold leading-none text-status-attention-ink">
                {ipSharedCount}号同IP
              </span>
            )}
          </button>

          {netPopoverOpen && (
            <div className="animate-pop-in absolute top-[calc(100%+8px)] right-0 z-50 w-[308px] rounded-xl border border-line-strong bg-surface/95 p-3 shadow-pop backdrop-blur-xl">
              <div className="mb-2.5 flex items-center justify-between gap-2">
                <span className="text-[12px] font-semibold text-ink">代理与防泄漏隔离</span>
                <span
                  className={cn(
                    'rounded-full px-2 py-0.5 text-[10.5px] font-semibold',
                    proxyBadge.tone === 'error'
                      ? 'bg-status-error/12 text-status-error-ink'
                      : proxyBadge.tone === 'warning'
                        ? 'bg-status-attention/15 text-status-attention-ink'
                        : proxyBadge.tone === 'muted'
                          ? 'bg-sunken text-ink-muted'
                          : 'bg-status-online/12 text-status-online-ink'
                  )}
                >
                  {proxyBadge.status}
                </span>
              </div>

              {networkNotice && (
                <p
                  className={cn(
                    'mb-2.5 rounded-lg border px-2 py-1.5 text-[11px] leading-4 break-words',
                    networkNotice.tone === 'error'
                      ? 'border-status-error/30 bg-status-error/8 text-status-error-ink'
                      : 'border-status-attention/30 bg-status-attention/10 text-status-attention-ink'
                  )}
                >
                  {networkNotice.text}
                </p>
              )}

              <div className="grid grid-cols-[68px_1fr] gap-x-2 gap-y-1.5 text-[11.5px]">
                {(() => {
                  const poolId =
                    runtime?.network.proxyPoolId ||
                    account.proxyPoolId ||
                    (proxySlot ? normalizeSlotPoolId(proxySlot.poolId) : null)
                  const poolName =
                    runtime?.network.proxyPoolName ||
                    (poolId ? proxyPools.find((p) => p.id === poolId)?.name : undefined)
                  if (!poolName) return null
                  return (
                    <>
                      <span className="text-ink-muted">所属代理池</span>
                      <span className="truncate text-ink">
                        {poolName}
                        {account.proxyPoolId ? '（池绑定）' : ''}
                      </span>
                    </>
                  )
                })()}

                {nodeName && (
                  <>
                    <span className="text-ink-muted">当前节点</span>
                    <span className="truncate text-ink" title={nodeName}>
                      {nodeName}
                    </span>
                  </>
                )}

                <span className="text-ink-muted">出口 IP</span>
                <span className="truncate font-mono text-[11px] text-ink">
                  {exitIp
                    ? `${pastPrefix}${exitIp}`
                    : proxySlot
                      ? networkLive
                        ? '未能查到'
                        : '待检测'
                      : '未绑定'}
                </span>

                <span className="text-ink-muted">同 IP 号数</span>
                <span
                  className={cn(
                    'truncate text-[11px] font-medium tabular-nums',
                    ipSharedCount > 1 ? 'text-status-attention-ink' : 'text-status-online-ink'
                  )}
                  title={
                    ipPeerNames.length > 0
                      ? `同用此 IP 的其他账号：${ipPeerNames.join('、')}`
                      : undefined
                  }
                >
                  {ipSharedCount > 1
                    ? `当前 ${ipSharedCount} 个号共用（含 ${ipPeerNames.join('、')}）`
                    : ipSharedCount === 1
                      ? '当前 1 个号使用（独享）'
                      : '未绑定'}
                </span>

                <span className="text-ink-muted">节点地区</span>
                <span className="truncate text-ink">
                  {exitCountry || typeof latencyMs === 'number'
                    ? `${pastPrefix}${[
                        exitCountry?.toUpperCase(),
                        typeof latencyMs === 'number' ? `${Math.round(latencyMs)}ms` : undefined
                      ]
                        .filter(Boolean)
                        .join(' · ')}`
                    : '待检测'}
                </span>

                <span className="text-ink-muted">指纹时区</span>
                <span className="truncate font-mono text-[11px] text-ink">
                  {account.fingerprint.timezone} ({account.fingerprint.locale})
                </span>

                <span className="text-ink-muted">隔离防护</span>
                <span className="truncate text-ink-secondary">
                  独立 Partition · WebRTC / QUIC / DNS
                </span>

                {proxySlot && (
                  <>
                    <span className="text-ink-muted">代理协议</span>
                    <span className="truncate font-mono text-[11px] text-ink">
                      {(proxySlot.protocol ?? proxySlot.scheme).toUpperCase()}
                      {proxySlot.protocolDetail ? ` · ${proxySlot.protocolDetail}` : ''}
                      {proxySlot.coreManaged ? ' (mihomo)' : ''}
                    </span>

                    <span className="text-ink-muted">送中检测</span>
                    {(() => {
                      const cnStatus = runtime?.network.cnLeakStatus ?? proxySlot.lastCnLeakStatus
                      const igCode = runtime?.network.igCountryCode ?? proxySlot.lastIgCountryCode
                      const isStale = cnStatus === 'clean' && !networkLive
                      const geoMismatch =
                        cnStatus === 'clean' &&
                        !isStale &&
                        Boolean(igCode && exitCountry && igCode !== exitCountry)
                      return (
                        <span
                          title={
                            geoMismatch
                              ? `未送中，但 Meta 识别地区 (${igCode}) 与代理出口国家 (${exitCountry}) 不一致`
                              : undefined
                          }
                          className={cn(
                            'truncate text-[11px] font-medium',
                            cnStatus === 'cn_leaked'
                              ? 'text-status-error-ink'
                              : geoMismatch
                                ? 'text-status-attention-ink'
                                : cnStatus === 'clean' && !isStale
                                  ? 'text-status-online-ink'
                                  : 'text-ink-muted'
                          )}
                        >
                          {cnStatus === 'cn_leaked'
                            ? `⚠️ 已送中 (IG: ${igCode ?? 'CN'})`
                            : geoMismatch
                              ? `未送中 · 地区错配 (IG:${igCode} ≠ ${exitCountry})`
                              : cnStatus === 'clean'
                                ? `${isStale ? '上次' : ''}未送中 (IG: ${igCode ?? '--'})`
                                : cnStatus === 'unknown'
                                  ? 'IG 未知'
                                  : '未检测'}
                        </span>
                      )
                    })()}

                    <span className="text-ink-muted">代理复用</span>
                    <span className="truncate text-ink-secondary tabular-nums">
                      {maxAccountsPerProxy === 0
                        ? `不限上限（当前 ${Math.max(1, slotAssignedCount)} 个号绑定此槽位）`
                        : slotAssignedCount > 1
                          ? `共享中 (${slotAssignedCount}/${maxAccountsPerProxy} 账号)`
                          : maxAccountsPerProxy === 1
                            ? '1:1 独占 (1/1)'
                            : `当前独享 (${Math.max(1, slotAssignedCount)}/${maxAccountsPerProxy})`}
                    </span>
                  </>
                )}

                {(tunBypassIssue || outboundInterface) && (
                  <>
                    <span className="text-ink-muted">绕过 TUN</span>
                    <span
                      title={tunBypassIssue?.message}
                      className={cn(
                        'text-[11px] font-medium',
                        tunBypassIssue
                          ? 'text-status-attention-ink'
                          : 'truncate text-status-online-ink'
                      )}
                    >
                      {tunBypassIssue
                        ? `未生效 · ${
                            tunBypassIssue.reason === 'core_missing'
                              ? '未安装内置核心'
                              : tunBypassIssue.reason === 'interface_not_found'
                                ? '未识别到物理网卡'
                                : '指定的网卡就是 TUN'
                          }`
                        : `已绑定网卡 ${outboundInterface}`}
                    </span>
                  </>
                )}

                {relayActive && (
                  <>
                    <span className="text-ink-muted">前置中转</span>
                    <span className="truncate font-mono text-[11px] text-ink">
                      {relayEndpoint || '已启用'}
                    </span>
                  </>
                )}
              </div>

              <div className="mt-3 flex items-center justify-between gap-2 border-t border-line pt-2.5">
                <span className="font-mono text-[10.5px] text-ink-faint">
                  persist:muse-{account.id.slice(0, 8)}
                </span>
                <button
                  type="button"
                  disabled={auditing}
                  onClick={() => void handleAudit()}
                  className="press inline-flex items-center gap-1 rounded-[7px] border border-line-strong bg-surface px-2.5 py-1 text-[11.5px] font-medium text-ink shadow-hairline hover:bg-hover disabled:opacity-50"
                >
                  <ShieldCheck
                    className={cn('size-3.5 text-status-online-ink', auditing && 'animate-pulse')}
                  />
                  <span>{auditing ? '体检中…' : '防泄漏体检'}</span>
                </button>
              </div>
            </div>
          )}
        </div>

        {/* Visibility toggle pill (Muse only; Hark / Hey Momo are locked to pure isolation) */}
        {supportsTeamMode ? (
          <button
            type="button"
            onClick={() => openVisibilityModal(account.id, isStandalone ? 'team' : 'standalone')}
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
            title={`${providerSpec.name} 独立隔离模式 · 不挂载协作脚本 · 不参与协作与 MCP`}
            className="inline-flex h-[26px] items-center gap-1 rounded-[7px] border border-[var(--color-standalone-border)] bg-[var(--color-standalone-bg)] px-2 text-[11.5px] font-medium text-[var(--color-standalone-ink)]"
          >
            <Lock className="size-3" />
            <span>纯隔离</span>
          </span>
        )}

        <span aria-hidden="true" className="mx-0.5 h-3.5 w-px shrink-0 bg-line" />

        {/* Pin warm pool */}
        <button
          type="button"
          title={account.pinned ? '已置顶常驻热保活（点击取消）' : '置顶常驻热保活'}
          onClick={() => void updateAccount(account.id, { pinned: !account.pinned })}
          className={cn(
            'press-icon grid size-7 place-items-center rounded-[7px] transition-colors',
            account.pinned
              ? 'bg-accent-100 text-ink'
              : 'text-ink-muted hover:bg-hover hover:text-ink'
          )}
        >
          <Pin className="size-[14px]" />
        </button>

        {/* Split View toggle */}
        {slot === 'primary' ? (
          <button
            type="button"
            title={splitViewEnabled ? '关闭双屏分栏' : '开启左右双屏分栏'}
            onClick={() => void toggleSplitView()}
            className={cn(
              'press-icon grid size-7 place-items-center rounded-[7px] transition-colors',
              splitViewEnabled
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
            onClick={() => void setSecondaryAccount(null)}
            className="press-icon grid size-7 place-items-center rounded-[7px] text-ink-muted hover:bg-hover hover:text-ink"
          >
            <X className="size-[14px]" />
          </button>
        )}

        {/* Reload */}
        <button
          type="button"
          title={`刷新原生 ${providerSpec.name} 视图`}
          onClick={() => void handleReload()}
          className="press-icon grid size-7 place-items-center rounded-[7px] text-ink-muted hover:bg-hover hover:text-ink"
        >
          <RefreshCw className="size-[14px]" />
        </button>

        {/* Network Audit quick icon */}
        {!compact && (
          <button
            type="button"
            disabled={auditing}
            title="运行网络与防泄漏体检"
            onClick={() => void handleAudit()}
            className="press-icon grid size-7 place-items-center rounded-[7px] text-ink-muted hover:bg-hover hover:text-status-online-ink"
          >
            <ShieldCheck className={cn('size-[14px]', auditing && 'animate-pulse')} />
          </button>
        )}

        {/* Quarantine */}
        {account.health !== 'quarantined' && (
          <button
            type="button"
            title="标记异常并熔断隔离代理"
            onClick={() => void quarantineAccount(account.id)}
            className="press-icon grid size-7 place-items-center rounded-[7px] text-ink-muted hover:bg-status-error/10 hover:text-status-error-ink"
          >
            <ShieldAlert className="size-[14px]" />
          </button>
        )}
      </div>
    </div>
  )
}
