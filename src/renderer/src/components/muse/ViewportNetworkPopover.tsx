/**
 * Interactive network, proxy, CN-leak, and TUN-bypass status pill and popover for viewport headers.
 *
 * Responsibility: render compact proxy/IP pill, acquire overlay lock while popover is open, and display detailed isolation diagnostics
 * Features: per-IP usage display, CN-leak indicator, TUN bypass status, network audit trigger
 * Depends on: proxyPool, accountStatusText, useAppStore
 */

import { useEffect, useRef, useState } from 'react'
import { ShieldCheck } from 'lucide-react'
import {
  clampMaxAccountsPerProxy,
  getSlotAssignedAccountIds,
  normalizeSlotPoolId
} from '@shared/proxyPool'
import type {
  AccountRuntimeSnapshot,
  MuseAccount,
  ProxyPool,
  ProxySlot,
  TunBypassIssue
} from '@shared/types'
import { getNetworkNotice, isNetworkLive, type ProxyBadgeInfo } from '@/lib/accountStatusText'
import { cn } from '@/lib/cn'
import { useAppStore } from '@/store/useAppStore'

export interface ViewportNetworkPopoverProps {
  account: MuseAccount
  providerName: string
  proxySlot?: ProxySlot
  runtime?: AccountRuntimeSnapshot
  proxyBadge: ProxyBadgeInfo
  ipSharedCount: number
  ipPeerNames: readonly string[]
  auditing: boolean
  onRunAudit: () => void
}

function getBadgeToneClasses(tone: ProxyBadgeInfo['tone']): { dot: string; badge: string } {
  if (tone === 'error') {
    return { dot: 'bg-status-error', badge: 'bg-status-error/12 text-status-error-ink' }
  }
  if (tone === 'warning') {
    return { dot: 'bg-status-attention', badge: 'bg-status-attention/15 text-status-attention-ink' }
  }
  if (tone === 'muted') {
    return { dot: 'bg-status-offline', badge: 'bg-sunken text-ink-muted' }
  }
  return { dot: 'bg-status-online', badge: 'bg-status-online/12 text-status-online-ink' }
}

function formatReuseSummary(maxAccountsPerProxy: number, slotAssignedCount: number): string {
  if (maxAccountsPerProxy === 0) {
    return `不限上限（当前 ${Math.max(1, slotAssignedCount)} 个号绑定此槽位）`
  }
  if (slotAssignedCount > 1) return `共享中 (${slotAssignedCount}/${maxAccountsPerProxy} 账号)`
  if (maxAccountsPerProxy === 1) return '1:1 独占 (1/1)'
  return `当前独享 (${Math.max(1, slotAssignedCount)}/${maxAccountsPerProxy})`
}

function formatExitIpText(
  exitIp: string | undefined,
  pastPrefix: string,
  hasProxySlot: boolean,
  networkLive: boolean
): string {
  if (exitIp) return `${pastPrefix}${exitIp}`
  if (!hasProxySlot) return '未绑定'
  return networkLive ? '未能查到' : '待检测'
}

function formatSharedIpText(ipSharedCount: number, ipPeerNames: readonly string[]): string {
  if (ipSharedCount > 1) return `当前 ${ipSharedCount} 个号共用（含 ${ipPeerNames.join('、')}）`
  if (ipSharedCount === 1) return '当前 1 个号使用（独享）'
  return '未绑定'
}

function formatTunBypassReason(reason: TunBypassIssue['reason']): string {
  if (reason === 'core_missing') return '未安装内置核心'
  if (reason === 'interface_not_found') return '未识别到物理网卡'
  return '指定的网卡就是 TUN'
}

function CnLeakStatusValue({
  cnStatus,
  igCode,
  exitCountry,
  networkLive
}: {
  cnStatus?: string
  igCode?: string
  exitCountry?: string
  networkLive: boolean
}) {
  const isStale = cnStatus === 'clean' && !networkLive
  const geoMismatch =
    cnStatus === 'clean' && !isStale && Boolean(igCode && exitCountry && igCode !== exitCountry)

  let cls = 'text-ink-muted'
  let label = '未检测'
  if (cnStatus === 'cn_leaked') {
    cls = 'text-status-error-ink'
    label = `⚠️ 已送中 (IG: ${igCode ?? 'CN'})`
  } else if (geoMismatch) {
    cls = 'text-status-attention-ink'
    label = `未送中 · 地区错配 (IG:${igCode} ≠ ${exitCountry})`
  } else if (cnStatus === 'clean') {
    cls = isStale ? 'text-ink-muted' : 'text-status-online-ink'
    label = `${isStale ? '上次' : ''}未送中 (IG: ${igCode ?? '--'})`
  } else if (cnStatus === 'unknown') {
    label = 'IG 未知'
  }

  return (
    <span
      title={
        geoMismatch
          ? `未送中，但 Meta 识别地区 (${igCode}) 与代理出口国家 (${exitCountry}) 不一致`
          : undefined
      }
      className={cn('truncate text-[11px] font-medium', cls)}
    >
      {label}
    </span>
  )
}

function resolvePoolName(
  account: MuseAccount,
  proxySlot: ProxySlot | undefined,
  runtime: AccountRuntimeSnapshot | undefined,
  proxyPools: readonly ProxyPool[]
): string | undefined {
  if (runtime?.network.proxyPoolName) return runtime.network.proxyPoolName
  const poolId =
    runtime?.network.proxyPoolId ||
    account.proxyPoolId ||
    (proxySlot ? normalizeSlotPoolId(proxySlot.poolId) : null)
  return poolId ? proxyPools.find((p) => p.id === poolId)?.name : undefined
}

function ProxySlotDiagnosticsRows(props: {
  proxySlot: ProxySlot
  runtime?: AccountRuntimeSnapshot
  exitCountry?: string
  networkLive: boolean
  maxAccountsPerProxy: number
}) {
  const { proxySlot, runtime, exitCountry, networkLive, maxAccountsPerProxy } = props
  const slotAssignedCount = getSlotAssignedAccountIds(proxySlot).length
  const cnStatus = runtime?.network.cnLeakStatus ?? proxySlot.lastCnLeakStatus
  const igCode = runtime?.network.igCountryCode ?? proxySlot.lastIgCountryCode

  return (
    <>
      <span className="text-ink-muted">代理协议</span>
      <span className="truncate font-mono text-[11px] text-ink">
        {(proxySlot.protocol ?? proxySlot.scheme).toUpperCase()}
        {proxySlot.protocolDetail ? ` · ${proxySlot.protocolDetail}` : ''}
        {proxySlot.coreManaged ? ' (mihomo)' : ''}
      </span>

      <span className="text-ink-muted">送中检测</span>
      <CnLeakStatusValue
        cnStatus={cnStatus}
        igCode={igCode}
        exitCountry={exitCountry}
        networkLive={networkLive}
      />

      <span className="text-ink-muted">代理复用</span>
      <span className="truncate text-ink-secondary tabular-nums">
        {formatReuseSummary(maxAccountsPerProxy, slotAssignedCount)}
      </span>
    </>
  )
}

function formatRegionLabel(
  exitCountry: string | undefined,
  latencyMs: number | undefined,
  pastPrefix: string
): string {
  const parts = [
    exitCountry?.toUpperCase(),
    typeof latencyMs === 'number' ? `${Math.round(latencyMs)}ms` : undefined
  ].filter(Boolean)
  return parts.length > 0 ? `${pastPrefix}${parts.join(' · ')}` : '待检测'
}

function resolveExitSummary(
  account: MuseAccount,
  proxySlot: ProxySlot | undefined,
  runtime: AccountRuntimeSnapshot | undefined,
  pastPrefix: string
) {
  const exitIp =
    runtime?.network.verifiedExitIp || account.lastVerifiedExitIp || proxySlot?.lastExitIp
  const exitCountry =
    runtime?.network.verifiedCountry || account.lastVerifiedCountry || proxySlot?.lastCountry
  const latencyMs = runtime?.network.latencyMs ?? account.lastLatencyMs ?? proxySlot?.lastLatencyMs
  return {
    exitIp,
    exitCountry,
    regionLabel: formatRegionLabel(exitCountry, latencyMs, pastPrefix)
  }
}

function resolveDiagnosticsMeta(
  account: MuseAccount,
  proxySlot: ProxySlot | undefined,
  runtime: AccountRuntimeSnapshot | undefined,
  proxyPools: readonly ProxyPool[]
) {
  // Without a working connection, stored results describe the past and must not look current.
  const networkLive = isNetworkLive(runtime)
  const pastPrefix = networkLive ? '' : '上次 '
  const poolName = resolvePoolName(account, proxySlot, runtime, proxyPools)
  const nodeName = proxySlot ? proxySlot.label || `${proxySlot.host}:${proxySlot.port}` : undefined
  const exit = resolveExitSummary(account, proxySlot, runtime, pastPrefix)

  return {
    networkLive,
    pastPrefix,
    poolName,
    nodeName,
    ...exit,
    tunBypassIssue: networkLive ? runtime?.network.tunBypassIssue : undefined,
    outboundInterface: networkLive ? runtime?.network.outboundInterface : undefined
  }
}

function TunAndRelayRows(props: {
  tunBypassIssue?: TunBypassIssue
  outboundInterface?: string
  relayActive: boolean
  relayEndpoint?: string
}) {
  return (
    <>
      {(props.tunBypassIssue || props.outboundInterface) && (
        <>
          <span className="text-ink-muted">绕过 TUN</span>
          <span
            title={props.tunBypassIssue?.message}
            className={cn(
              'text-[11px] font-medium',
              props.tunBypassIssue ? 'text-status-attention-ink' : 'truncate text-status-online-ink'
            )}
          >
            {props.tunBypassIssue
              ? `未生效 · ${formatTunBypassReason(props.tunBypassIssue.reason)}`
              : `已绑定网卡 ${props.outboundInterface}`}
          </span>
        </>
      )}

      {props.relayActive && (
        <>
          <span className="text-ink-muted">前置中转</span>
          <span className="truncate font-mono text-[11px] text-ink">
            {props.relayEndpoint || '已启用'}
          </span>
        </>
      )}
    </>
  )
}

function NetworkDiagnosticsGrid(props: {
  account: MuseAccount
  proxySlot?: ProxySlot
  runtime?: AccountRuntimeSnapshot
  proxyPools: readonly ProxyPool[]
  ipSharedCount: number
  ipPeerNames: readonly string[]
  maxAccountsPerProxy: number
  relayActive: boolean
  relayEndpoint?: string
}) {
  const { account, proxySlot, runtime, ipSharedCount, ipPeerNames } = props
  const meta = resolveDiagnosticsMeta(account, proxySlot, runtime, props.proxyPools)

  return (
    <div className="grid grid-cols-[68px_1fr] gap-x-2 gap-y-1.5 text-[11.5px]">
      {meta.poolName && (
        <>
          <span className="text-ink-muted">所属代理池</span>
          <span className="truncate text-ink">
            {meta.poolName}
            {account.proxyPoolId ? '（池绑定）' : ''}
          </span>
        </>
      )}

      {meta.nodeName && (
        <>
          <span className="text-ink-muted">当前节点</span>
          <span className="truncate text-ink" title={meta.nodeName}>
            {meta.nodeName}
          </span>
        </>
      )}

      <span className="text-ink-muted">出口 IP</span>
      <span className="truncate font-mono text-[11px] text-ink">
        {formatExitIpText(meta.exitIp, meta.pastPrefix, Boolean(proxySlot), meta.networkLive)}
      </span>

      <span className="text-ink-muted">同 IP 号数</span>
      <span
        className={cn(
          'truncate text-[11px] font-medium tabular-nums',
          ipSharedCount > 1 ? 'text-status-attention-ink' : 'text-status-online-ink'
        )}
        title={
          ipPeerNames.length > 0 ? `同用此 IP 的其他账号：${ipPeerNames.join('、')}` : undefined
        }
      >
        {formatSharedIpText(ipSharedCount, ipPeerNames)}
      </span>

      <span className="text-ink-muted">节点地区</span>
      <span className="truncate text-ink">{meta.regionLabel}</span>

      <span className="text-ink-muted">指纹时区</span>
      <span className="truncate font-mono text-[11px] text-ink">
        {account.fingerprint.timezone} ({account.fingerprint.locale})
      </span>

      <span className="text-ink-muted">隔离防护</span>
      <span className="truncate text-ink-secondary">独立 Partition · WebRTC / QUIC / DNS</span>

      {proxySlot && (
        <ProxySlotDiagnosticsRows
          proxySlot={proxySlot}
          runtime={runtime}
          exitCountry={meta.exitCountry}
          networkLive={meta.networkLive}
          maxAccountsPerProxy={props.maxAccountsPerProxy}
        />
      )}

      <TunAndRelayRows
        tunBypassIssue={meta.tunBypassIssue}
        outboundInterface={meta.outboundInterface}
        relayActive={props.relayActive}
        relayEndpoint={props.relayEndpoint}
      />
    </div>
  )
}

function getPillToneClass(tone: ProxyBadgeInfo['tone'], open: boolean): string {
  if (tone === 'error') return 'border-status-error/30 bg-status-error/10 text-status-error-ink'
  if (tone === 'warning') {
    return 'border-status-attention/30 bg-status-attention/10 text-status-attention-ink'
  }
  if (open) return 'border-line-strong bg-hover text-ink'
  return 'border-line bg-sunken text-ink-secondary hover:border-line-strong hover:text-ink'
}

function NetworkPillButton(props: {
  open: boolean
  dotClass: string
  proxyBadge: ProxyBadgeInfo
  ipSharedCount: number
  ipPeerNames: readonly string[]
  onToggle: () => void
}) {
  const { proxyBadge, ipSharedCount, ipPeerNames } = props
  const peersSuffix = ipPeerNames.length > 0 ? `，同用：${ipPeerNames.join('、')}` : ''
  const pillTitle = proxyBadge.exitIp
    ? `出口 IP: ${proxyBadge.exitIp}（当前 ${Math.max(1, ipSharedCount)} 个号用此 IP${peersSuffix}；点击查看详情）`
    : '点击查看代理与防泄漏详情'

  return (
    <button
      type="button"
      onClick={props.onToggle}
      title={pillTitle}
      className={cn(
        'press inline-flex h-[26px] items-center gap-1.5 rounded-full border px-2.5 text-[11.5px] leading-none tabular-nums transition-colors',
        getPillToneClass(proxyBadge.tone, props.open)
      )}
    >
      <span className={cn('size-[6.5px] shrink-0 rounded-full', props.dotClass)} />
      {proxyBadge.countryCode ? (
        <>
          <span className="font-semibold tracking-[0.02em] text-ink">{proxyBadge.countryCode}</span>
          {typeof proxyBadge.latencyMs === 'number' && Number.isFinite(proxyBadge.latencyMs) && (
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
  )
}

export function ViewportNetworkPopover(props: ViewportNetworkPopoverProps) {
  const { account, proxySlot, runtime, proxyBadge, ipSharedCount, ipPeerNames } = props
  const proxyPools = useAppStore((s) => s.proxyPools)
  const settings = useAppStore((s) => s.settings)
  const acquireOverlayLock = useAppStore((s) => s.acquireOverlayLock)

  const [open, setOpen] = useState(false)
  const popoverRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    setOpen(false)
  }, [account.id])

  useEffect(() => {
    if (!open) return
    return acquireOverlayLock()
  }, [open, acquireOverlayLock])

  useEffect(() => {
    if (!open) return
    const handleOutside = (e: MouseEvent) => {
      if (popoverRef.current && !popoverRef.current.contains(e.target as Node)) setOpen(false)
    }
    const handleEsc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false)
    }
    window.addEventListener('mousedown', handleOutside)
    window.addEventListener('keydown', handleEsc)
    return () => {
      window.removeEventListener('mousedown', handleOutside)
      window.removeEventListener('keydown', handleEsc)
    }
  }, [open])

  const toneClasses = getBadgeToneClasses(proxyBadge.tone)
  const networkNotice = getNetworkNotice(runtime, props.providerName)
  const maxAccountsPerProxy = clampMaxAccountsPerProxy(settings.isolation.maxAccountsPerProxy)
  const configuredRelay = settings.isolation.relayProxyEnabled
    ? settings.isolation.relayProxyUrl?.trim()
    : undefined
  const relayActive = runtime?.network.relayActive ?? Boolean(configuredRelay)
  const relayEndpoint = runtime?.network.relayEndpoint || configuredRelay

  return (
    <div ref={popoverRef} className="relative">
      <NetworkPillButton
        open={open}
        dotClass={toneClasses.dot}
        proxyBadge={proxyBadge}
        ipSharedCount={ipSharedCount}
        ipPeerNames={ipPeerNames}
        onToggle={() => setOpen((v) => !v)}
      />

      {open && (
        <div className="animate-pop-in absolute top-[calc(100%+8px)] right-0 z-50 w-[308px] rounded-xl border border-line-strong bg-surface/95 p-3 shadow-pop backdrop-blur-xl">
          <div className="mb-2.5 flex items-center justify-between gap-2">
            <span className="text-[12px] font-semibold text-ink">代理与防泄漏隔离</span>
            <span
              className={cn(
                'rounded-full px-2 py-0.5 text-[10.5px] font-semibold',
                toneClasses.badge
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

          <NetworkDiagnosticsGrid
            account={account}
            proxySlot={proxySlot}
            runtime={runtime}
            proxyPools={proxyPools}
            ipSharedCount={ipSharedCount}
            ipPeerNames={ipPeerNames}
            maxAccountsPerProxy={maxAccountsPerProxy}
            relayActive={relayActive}
            relayEndpoint={relayEndpoint}
          />

          <div className="mt-3 flex items-center justify-between gap-2 border-t border-line pt-2.5">
            <span className="font-mono text-[10.5px] text-ink-faint">
              persist:muse-{account.id.slice(0, 8)}
            </span>
            <button
              type="button"
              disabled={props.auditing}
              onClick={props.onRunAudit}
              className="press inline-flex items-center gap-1 rounded-[7px] border border-line-strong bg-surface px-2.5 py-1 text-[11.5px] font-medium text-ink shadow-hairline hover:bg-hover disabled:opacity-50"
            >
              <ShieldCheck
                className={cn('size-3.5 text-status-online-ink', props.auditing && 'animate-pulse')}
              />
              <span>{props.auditing ? '体检中…' : '防泄漏体检'}</span>
            </button>
          </div>
        </div>
      )}
    </div>
  )
}
