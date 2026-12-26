/**
 * Pure formatters for account live state, proxy status badges, network notices, and audit summaries.
 *
 * Responsibility: map account health, runtime proxy status, and network audits to user-facing Chinese labels
 * Features: sidebar status badges, viewport header network popover, network audit toast
 * Depends on: types (domain contracts)
 */

import type {
  AccountHealth,
  AccountLiveState,
  AccountRuntimeSnapshot,
  MuseAccount,
  NetworkAuditSnapshot,
  ProxySlot
} from '@shared/types'

const HIGH_LATENCY_THRESHOLD_MS = 800

/**
 * Convert an ISO-3166 alpha-2 country code (e.g. `JP`, `US`) into a regional indicator flag.
 */
export function countryCodeToFlag(countryCode?: string): string {
  if (!countryCode) return '🌐'
  const code = countryCode.trim().toUpperCase()
  if (!/^[A-Z]{2}$/.test(code)) return '🌐'
  const first = 0x1f1e6 + (code.charCodeAt(0) - 65)
  const second = 0x1f1e6 + (code.charCodeAt(1) - 65)
  return String.fromCodePoint(first, second)
}

export interface ProxyBadgeInfo {
  flag: string
  countryCode?: string
  label: string
  /** Connection state in words, shown at the top of the network panel. */
  status: string
  exitIp?: string
  latencyMs?: number
  tone: 'healthy' | 'warning' | 'error' | 'muted'
}

function formatUnboundProxyBadge(account: MuseAccount): ProxyBadgeInfo {
  if (account.proxyPoolId) {
    return { flag: '⚠️', label: '待分配节点', status: '待分配节点', tone: 'warning' }
  }
  if (account.strictProxyOnly) {
    return { flag: '⚠️', label: '未绑代理', status: '未绑代理', tone: 'warning' }
  }
  return { flag: '🌐', label: '直连模式', status: '直连模式', tone: 'muted' }
}

function formatHealthOrRuntimeBlockingBadge(
  account: MuseAccount,
  runtime?: AccountRuntimeSnapshot
): ProxyBadgeInfo | null {
  if (account.health === 'quarantined' || account.health === 'banned') {
    const text = account.health === 'banned' ? '已封禁' : '已隔离'
    return { flag: '⛔', label: text, status: text, tone: 'error' }
  }
  const network = runtime?.network
  if (network?.proxyStatus === 'blocked_fail_closed') {
    return { flag: '🛡️', label: '熔断阻断', status: '已断网保护', tone: 'error' }
  }
  if (network?.nodeUnreachable) {
    return { flag: '⚠️', label: '节点无响应', status: '节点无响应', tone: 'error' }
  }
  if (!account.proxySlotId) return formatUnboundProxyBadge(account)
  return null
}

function formatSlotOrLoadingBadge(
  proxySlot?: ProxySlot,
  runtime?: AccountRuntimeSnapshot
): ProxyBadgeInfo | null {
  const network = runtime?.network
  if (proxySlot?.status === 'quarantined') {
    return { flag: '⛔', label: '代理已隔离', status: '代理已隔离', tone: 'error' }
  }
  if (proxySlot?.status === 'error' || network?.proxyStatus === 'error') {
    return { flag: '⚠️', label: '代理异常', status: '代理异常', tone: 'error' }
  }
  if (runtime?.liveState === 'connecting' && network?.proxyStatus === 'standby') {
    return { flag: '⏳', label: '连接中', status: '正在连接节点', tone: 'warning' }
  }
  if (network?.pageLoadError) {
    return { flag: '⚠️', label: '页面打不开', status: '页面打不开', tone: 'warning' }
  }
  return null
}

function resolveConnectedStatusTone(
  proxyStatus: string | undefined,
  latency: number | undefined
): Pick<ProxyBadgeInfo, 'status' | 'tone'> {
  if (proxyStatus === 'standby') return { status: '未连接', tone: 'muted' }
  if (latency && latency > HIGH_LATENCY_THRESHOLD_MS) {
    return { status: '延迟偏高', tone: 'warning' }
  }
  return { status: '防泄漏正常', tone: 'healthy' }
}

function resolveProxyDisplayFields(
  account: MuseAccount,
  proxySlot?: ProxySlot,
  runtime?: AccountRuntimeSnapshot
): { country: string; latency?: number; exitIp?: string; proxyStatus?: string } {
  const net: Partial<AccountRuntimeSnapshot['network']> = runtime?.network ?? {}
  const slot: Partial<ProxySlot> = proxySlot ?? {}
  const country = (net.verifiedCountry || account.lastVerifiedCountry || slot.lastCountry || '').toUpperCase()
  const latency = net.latencyMs ?? account.lastLatencyMs ?? slot.lastLatencyMs
  const exitIp = net.verifiedExitIp || account.lastVerifiedExitIp || slot.lastExitIp
  return { country, latency, exitIp, proxyStatus: net.proxyStatus }
}

/**
 * Build a compact proxy status badge string for sidebar cards and viewport headers.
 */
export function formatProxyBadge(
  account: MuseAccount,
  proxySlot?: ProxySlot,
  runtime?: AccountRuntimeSnapshot
): ProxyBadgeInfo {
  const special =
    formatHealthOrRuntimeBlockingBadge(account, runtime) ??
    formatSlotOrLoadingBadge(proxySlot, runtime)
  if (special) return special

  const { country, latency, exitIp, proxyStatus } = resolveProxyDisplayFields(
    account,
    proxySlot,
    runtime
  )
  const fallbackLabel = proxySlot ? proxySlot.label || proxySlot.host : '代理'
  const parts: string[] = [country || fallbackLabel]
  if (typeof latency === 'number' && Number.isFinite(latency)) {
    parts.push(`${Math.round(latency)}ms`)
  }

  return {
    flag: countryCodeToFlag(country),
    countryCode: /^[A-Z]{2}$/.test(country) ? country : undefined,
    label: parts.join(' '),
    exitIp,
    latencyMs: latency,
    ...resolveConnectedStatusTone(proxyStatus, latency)
  }
}

/** True when the account reaches the network right now, so stored exit IP, latency and geo are current. */
export function isNetworkLive(runtime?: AccountRuntimeSnapshot): boolean {
  const network = runtime?.network
  if (!network || network.nodeUnreachable) return false
  return network.proxyStatus === 'connected' || network.proxyStatus === 'direct'
}

export interface NetworkNotice {
  tone: 'error' | 'warning'
  text: string
}

/** Why an account cannot use its platform right now, in words the user can act on. */
export function getNetworkNotice(
  runtime?: AccountRuntimeSnapshot,
  platformName = 'Muse'
): NetworkNotice | undefined {
  const network = runtime?.network
  if (!network) return undefined
  if (network.nodeUnreachable) {
    return {
      tone: 'error',
      text: `${network.nodeUnreachable.message}。不会改走本机网络，节点恢复后自动继续。`
    }
  }
  if (network.proxyStatus === 'blocked_fail_closed') {
    return network.lastError ? { tone: 'error', text: network.lastError } : undefined
  }
  if (network.pageLoadError) {
    const { message, nodeOk } = network.pageLoadError
    const hint = nodeOk
      ? `节点本身能联网，可能是节点到 ${platformName} 的线路问题，可以重新加载或更换节点。`
      : network.proxyStatus === 'connected'
        ? '正在检查节点是否可用…'
        : '请检查网络后重新加载。'
    return { tone: 'warning', text: `${platformName} 页面没有打开（${message}）。${hint}` }
  }
  return undefined
}

function formatAuditCnLeakPart(audit: NetworkAuditSnapshot): string | undefined {
  if (audit.cnLeakStatus === 'cn_leaked') {
    return `⚠️已送中(IG:${audit.igCountryCode ?? 'CN'})`
  }
  if (audit.cnLeakStatus === 'clean' && audit.igCountryCode) {
    return `未送中(IG:${audit.igCountryCode})`
  }
  return undefined
}

/** Toast content for the network audit of one account. */
export function describeNetworkAudit(
  audit: NetworkAuditSnapshot,
  sharedCount: number,
  platformName = 'Muse'
): { tone: 'success' | 'warning' | 'error'; detail: string } {
  const notice = getNetworkNotice({ network: audit } as AccountRuntimeSnapshot, platformName)
  if (notice) return { tone: notice.tone, detail: notice.text }
  if (audit.proxyStatus !== 'connected') {
    return {
      tone: 'warning',
      detail:
        audit.proxyStatus === 'direct'
          ? `当前为直连模式，${platformName} 看到的是本机网络出口`
          : '账号还没有连接节点，打开账号后再体检'
    }
  }
  const parts = [
    audit.verifiedExitIp
      ? `节点连接正常 · 出口 ${audit.verifiedExitIp} (${audit.verifiedCountry ?? '--'})`
      : '节点连接正常，但未能查到出口 IP'
  ]
  if (sharedCount > 0) parts.push(`当前 ${sharedCount} 个号用此 IP`)
  const cnPart = formatAuditCnLeakPart(audit)
  if (cnPart) parts.push(cnPart)
  if (typeof audit.latencyMs === 'number') parts.push(`延迟 ${Math.round(audit.latencyMs)}ms`)
  if (audit.relayActive) parts.push(`经中转 ${audit.relayEndpoint ?? '已启用'}`)
  parts.push('WebRTC/QUIC/DNS 防泄漏已就绪')
  return {
    tone: audit.cnLeakStatus === 'cn_leaked' ? 'error' : 'success',
    detail: parts.join(' · ')
  }
}

export interface LiveStateMeta {
  label: string
  dotClass: string
  textClass: string
  isBusy: boolean
}

export function getLiveStateMeta(
  liveState: AccountLiveState | undefined,
  health: AccountHealth
): LiveStateMeta {
  if (health === 'quarantined' || health === 'banned') {
    return {
      label: health === 'banned' ? '已封禁' : '已隔离',
      dotClass: 'bg-status-error',
      textClass: 'text-status-error-ink',
      isBusy: false
    }
  }

  switch (liveState) {
    case 'streaming':
      return {
        label: '执行中',
        dotClass: 'bg-status-busy animate-pulse',
        textClass: 'text-status-busy-ink',
        isBusy: true
      }
    case 'connecting':
      return {
        label: '连接中',
        dotClass: 'bg-status-busy animate-pulse',
        textClass: 'text-status-busy-ink',
        isBusy: true
      }
    case 'waiting_approval':
      return {
        label: '待审批',
        dotClass: 'bg-status-attention',
        textClass: 'text-status-attention-ink',
        isBusy: false
      }
    case 'blocked':
      return {
        label: '已阻断',
        dotClass: 'bg-status-error',
        textClass: 'text-status-error-ink',
        isBusy: false
      }
    case 'error':
      return {
        label: '异常',
        dotClass: 'bg-status-error',
        textClass: 'text-status-error-ink',
        isBusy: false
      }
    case 'idle':
      return {
        label: '空闲',
        dotClass: 'bg-status-online',
        textClass: 'text-status-online-ink',
        isBusy: false
      }
    case 'offline':
    default:
      return {
        label: '离线',
        dotClass: 'bg-status-offline',
        textClass: 'text-status-offline-ink',
        isBusy: false
      }
  }
}
