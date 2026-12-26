import {
  SITE_PROVIDER_IDS,
  getSiteProviderSpec,
  providerSupportsTeamMode,
  resolveAccountProvider
} from '@shared/siteProviders'
import type {
  AccountHealth,
  AccountLiveState,
  AccountProvider,
  AccountRuntimeSnapshot,
  MuseAccount,
  NetworkAuditSnapshot,
  ProxySlot,
  ViewBounds
} from '@shared/types'

export type WorkspaceRoute = 'muse' | 'orchestrator' | 'rooms' | 'memory' | 'settings'

export interface PartitionedAccounts {
  team: MuseAccount[]
  standalone: MuseAccount[]
}

export interface ProviderAccountGroup {
  provider: AccountProvider
  accounts: MuseAccount[]
}

function sortAccountsStable(a: MuseAccount, b: MuseAccount): number {
  if (a.pinned !== b.pinned) return a.pinned ? -1 : 1
  return a.createdAt - b.createdAt
}

/**
 * Partition accounts into `team` (collaborative Muse accounts only) and `standalone` (airgapped
 * Muse accounts plus all Hark / Hey Momo isolated accounts).
 * Within each group, pinned accounts appear first, followed by creation time ascending.
 */
export function partitionAccounts(accounts: MuseAccount[]): PartitionedAccounts {
  const team: MuseAccount[] = []
  const standalone: MuseAccount[] = []

  for (const account of accounts) {
    if (!providerSupportsTeamMode(account) || account.visibility === 'standalone') {
      standalone.push(account)
    } else {
      team.push(account)
    }
  }

  team.sort(sortAccountsStable)
  standalone.sort(sortAccountsStable)
  return { team, standalone }
}

/**
 * Group accounts by platform in canonical display order (`muse` -> `hark` -> `heymomo`),
 * sorting pinned accounts first and then by creation time ascending inside each group.
 */
export function groupAccountsByProvider(accounts: MuseAccount[]): ProviderAccountGroup[] {
  const buckets: Record<AccountProvider, MuseAccount[]> = {
    muse: [],
    hark: [],
    heymomo: []
  }

  for (const account of accounts) {
    buckets[resolveAccountProvider(account)].push(account)
  }

  return SITE_PROVIDER_IDS.map((provider) => ({
    provider,
    accounts: buckets[provider].slice().sort(sortAccountsStable)
  }))
}

/**
 * Filter accounts by name, platform label/host, manual `roleNote`, exit country, or IP.
 */
export function filterAccountsByQuery(accounts: MuseAccount[], query: string): MuseAccount[] {
  const q = query.trim().toLowerCase()
  if (!q) return accounts
  return accounts.filter((acc) => {
    const spec = getSiteProviderSpec(acc)
    return (
      acc.name.toLowerCase().includes(q) ||
      acc.roleNote.toLowerCase().includes(q) ||
      spec.id.includes(q) ||
      spec.name.toLowerCase().includes(q) ||
      spec.shortName.toLowerCase().includes(q) ||
      spec.displayHost.toLowerCase().includes(q) ||
      (acc.lastVerifiedCountry ?? '').toLowerCase().includes(q) ||
      (acc.lastVerifiedExitIp ?? '').toLowerCase().includes(q)
    )
  })
}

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

/**
 * Build a compact proxy status badge string for sidebar cards and viewport headers.
 */
export function formatProxyBadge(
  account: MuseAccount,
  proxySlot?: ProxySlot,
  runtime?: AccountRuntimeSnapshot
): ProxyBadgeInfo {
  if (account.health === 'quarantined' || account.health === 'banned') {
    return {
      flag: '⛔',
      label: account.health === 'banned' ? '已封禁' : '已隔离',
      status: account.health === 'banned' ? '已封禁' : '已隔离',
      tone: 'error'
    }
  }

  if (runtime?.network.proxyStatus === 'blocked_fail_closed') {
    return {
      flag: '🛡️',
      label: '熔断阻断',
      status: '已断网保护',
      tone: 'error'
    }
  }

  if (runtime?.network.nodeUnreachable) {
    return {
      flag: '⚠️',
      label: '节点无响应',
      status: '节点无响应',
      tone: 'error'
    }
  }

  if (!account.proxySlotId) {
    if (account.proxyPoolId) {
      return {
        flag: '⚠️',
        label: '待分配节点',
        status: '待分配节点',
        tone: 'warning'
      }
    }
    if (account.strictProxyOnly) {
      return {
        flag: '⚠️',
        label: '未绑代理',
        status: '未绑代理',
        tone: 'warning'
      }
    }
    return {
      flag: '🌐',
      label: '直连模式',
      status: '直连模式',
      tone: 'muted'
    }
  }

  if (proxySlot?.status === 'quarantined') {
    return {
      flag: '⛔',
      label: '代理已隔离',
      status: '代理已隔离',
      tone: 'error'
    }
  }

  if (proxySlot?.status === 'error' || runtime?.network.proxyStatus === 'error') {
    return {
      flag: '⚠️',
      label: '代理异常',
      status: '代理异常',
      tone: 'error'
    }
  }

  if (runtime?.liveState === 'connecting' && runtime.network.proxyStatus === 'standby') {
    return {
      flag: '⏳',
      label: '连接中',
      status: '正在连接节点',
      tone: 'warning'
    }
  }

  if (runtime?.network.pageLoadError) {
    return {
      flag: '⚠️',
      label: '页面打不开',
      status: '页面打不开',
      tone: 'warning'
    }
  }

  const country = (
    runtime?.network.verifiedCountry ||
    account.lastVerifiedCountry ||
    proxySlot?.lastCountry ||
    ''
  ).toUpperCase()
  const latency = runtime?.network.latencyMs ?? account.lastLatencyMs ?? proxySlot?.lastLatencyMs
  const exitIp =
    runtime?.network.verifiedExitIp || account.lastVerifiedExitIp || proxySlot?.lastExitIp

  const flag = countryCodeToFlag(country)
  const parts: string[] = []
  if (country) {
    parts.push(country)
  } else if (proxySlot) {
    parts.push(proxySlot.label || proxySlot.host)
  } else {
    parts.push('代理')
  }

  if (typeof latency === 'number' && Number.isFinite(latency)) {
    parts.push(`${Math.round(latency)}ms`)
  }

  return {
    flag,
    countryCode: /^[A-Z]{2}$/.test(country) ? country : undefined,
    label: parts.join(' '),
    exitIp,
    latencyMs: latency,
    ...(runtime?.network.proxyStatus === 'standby'
      ? { status: '未连接', tone: 'muted' as const }
      : latency && latency > 800
        ? { status: '延迟偏高', tone: 'warning' as const }
        : { status: '防泄漏正常', tone: 'healthy' as const })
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
  if (audit.cnLeakStatus === 'cn_leaked') parts.push(`⚠️已送中(IG:${audit.igCountryCode ?? 'CN'})`)
  else if (audit.cnLeakStatus === 'clean' && audit.igCountryCode) {
    parts.push(`未送中(IG:${audit.igCountryCode})`)
  }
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

/**
 * Parse `@name` mentions in a group room message.
 * Strictly ignores any `standalone` or non-Muse accounts even if passed in the input list.
 */
export function parseMentions(text: string, accounts: MuseAccount[]): MuseAccount[] {
  if (!text || accounts.length === 0) return []

  // Sort ALL accounts longest-first so a longer name (including a standalone name) consumes
  // the `@` span first and never falls through to a shorter prefix team account like `@Muse`.
  const sorted = [...accounts].sort((a, b) => b.name.length - a.name.length)
  const matchedIds = new Set<string>()
  const matched: MuseAccount[] = []

  const lowerText = text.toLowerCase()
  const boundaryRe = /[\s,，。.:：;；!！?？)）\]】]/

  let cursor = 0
  while (cursor < lowerText.length) {
    const atIdx = lowerText.indexOf('@', cursor)
    if (atIdx === -1) break

    const charBefore = atIdx > 0 ? lowerText[atIdx - 1] : undefined
    const validStart = charBefore === undefined || /[\s(（[【,，。.:：;；!！?？]/.test(charBefore)
    if (!validStart) {
      cursor = atIdx + 1
      continue
    }

    let consumedLength = 1
    for (const acc of sorted) {
      const token = `@${acc.name.toLowerCase()}`
      if (!lowerText.startsWith(token, atIdx)) continue
      const charAfter = lowerText[atIdx + token.length]
      const validBoundary = charAfter === undefined || boundaryRe.test(charAfter)
      if (!validBoundary) continue

      consumedLength = token.length
      if (providerSupportsTeamMode(acc) && acc.visibility === 'team' && !matchedIds.has(acc.id)) {
        matchedIds.add(acc.id)
        matched.push(acc)
      }
      break
    }

    cursor = atIdx + consumedLength
  }

  return matched
}

/**
 * Extract the active `@query` fragment immediately before the caret for room autocomplete.
 */
export function extractActiveMentionQuery(
  text: string,
  caretIndex: number
): { start: number; query: string } | null {
  const before = text.slice(0, caretIndex)
  const atIndex = before.lastIndexOf('@')
  if (atIndex === -1) return null
  if (atIndex > 0 && !/\s/.test(before[atIndex - 1]!)) return null
  const query = before.slice(atIndex + 1)
  if (/[\r\n]/.test(query)) return null
  return { start: atIndex, query }
}

/**
 * Compute integer Electron `ViewBounds` from a container DOMRect for single or dual split-view.
 */
export function computeSplitBounds(
  rect: Pick<DOMRectReadOnly, 'left' | 'top' | 'width' | 'height'>,
  splitEnabled: boolean,
  dividerPx = 1
): { primary: ViewBounds; secondary?: ViewBounds } {
  const x = Math.max(0, Math.round(rect.left))
  const y = Math.max(0, Math.round(rect.top))
  const width = Math.max(0, Math.round(rect.width))
  const height = Math.max(0, Math.round(rect.height))

  if (!splitEnabled) {
    return {
      primary: { x, y, width, height }
    }
  }

  const gap = Math.max(0, Math.round(dividerPx))
  const halfWidth = Math.max(0, Math.floor((width - gap) / 2))
  const rightWidth = Math.max(0, width - gap - halfWidth)

  return {
    primary: { x, y, width: halfWidth, height },
    secondary: { x: x + halfWidth + gap, y, width: rightWidth, height }
  }
}

export interface NativeViewHideState {
  activeRoute: WorkspaceRoute
  overlayLockCount: number
  hasActiveModal: boolean
  hasPendingApprovalBanner: boolean
  hasSelectedAccount: boolean
}

/**
 * In Electron, native `WebContentsView` surfaces render above HTML DOM overlays.
 * Always hide native views whenever the user is on a non-Muse route or any modal/popover/approval overlay is open.
 */
export function shouldHideNativeViews(state: NativeViewHideState): boolean {
  if (state.activeRoute !== 'muse') return true
  if (!state.hasSelectedAccount) return true
  if (state.overlayLockCount > 0) return true
  if (state.hasActiveModal) return true
  if (state.hasPendingApprovalBanner) return true
  return false
}

const AVATAR_PALETTES = [
  { bg: 'bg-zinc-500/16', text: 'text-zinc-700 dark:text-zinc-300', ring: 'ring-zinc-500/25' },
  { bg: 'bg-sky-500/18', text: 'text-sky-600 dark:text-sky-300', ring: 'ring-sky-500/25' },
  {
    bg: 'bg-emerald-500/18',
    text: 'text-emerald-600 dark:text-emerald-300',
    ring: 'ring-emerald-500/25'
  },
  { bg: 'bg-amber-500/18', text: 'text-amber-600 dark:text-amber-300', ring: 'ring-amber-500/25' },
  { bg: 'bg-rose-500/18', text: 'text-rose-600 dark:text-rose-300', ring: 'ring-rose-500/25' },
  { bg: 'bg-slate-500/18', text: 'text-slate-600 dark:text-slate-300', ring: 'ring-slate-500/25' },
  { bg: 'bg-teal-500/18', text: 'text-teal-600 dark:text-teal-300', ring: 'ring-teal-500/25' }
] as const

export function getAvatarMeta(
  name: string,
  seed: string
): {
  monogram: string
  bg: string
  text: string
  ring: string
} {
  let hash = 0
  for (let i = 0; i < seed.length; i += 1) {
    hash = (hash * 31 + seed.charCodeAt(i)) >>> 0
  }
  const palette = AVATAR_PALETTES[hash % AVATAR_PALETTES.length]!
  const trimmed = name.trim()
  const cleaned = trimmed.replace(/^muse[\s·•\-_:]*/i, '').trim() || trimmed
  const monogram = cleaned ? Array.from(cleaned)[0]!.toUpperCase() : 'M'
  return { monogram, ...palette }
}

export function formatShortTime(ts?: number): string {
  if (!ts) return ''
  const diff = Date.now() - ts
  if (diff < 60_000) return '刚刚'
  const min = Math.floor(diff / 60_000)
  if (min < 60) return `${min} 分钟前`
  const h = Math.floor(min / 60)
  if (h < 24) return `${h} 小时前`
  const d = Math.floor(h / 24)
  if (d < 7) return `${d} 天前`
  const date = new Date(ts)
  return `${date.getMonth() + 1}/${date.getDate()}`
}

export function maskExitIp(ip?: string): string {
  if (!ip) return '未验真'
  return ip
}
