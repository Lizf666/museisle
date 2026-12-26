/**
 * Shared types, constants, Electron factories, and pure snapshot builders for `ElectronIsolatedRuntime`.
 *
 * Responsibility: define runtime state structures, build proxy config keys, and assemble runtime/network snapshots
 * Features: per-account isolation runtime, network audit, warm pool
 * Depends on: electron, proxyIpUsage, proxyPool, siteProviders, visibilityGuard, networkInterface, oauthGuard, runtimeProvider
 */

import { session as electronSession, WebContentsView } from 'electron'
import type { IsolationAlertEvent } from '@shared/ipc'
import { getAccountIpUsage } from '@shared/proxyIpUsage'
import { normalizeSlotPoolId } from '@shared/proxyPool'
import { providerEnforcesCnLeakBlock } from '@shared/siteProviders'
import type {
  AccountLiveState,
  AccountRuntimeSnapshot,
  CnLeakStatus,
  IsolationSettings,
  MuseAccount,
  NetworkAuditSnapshot,
  ProxyProtocol,
  ProxySlot,
  RuntimeStatusSnapshot,
  TunBypassIssue,
  TunBypassIssueReason
} from '@shared/types'
import { isTeamAccount } from '../../security/visibilityGuard'
import type { AppStore } from '../../store/appStore'
import type { SecretStore } from '../../store/secretStore'
import type { LocalProxyBridge } from '../proxy/localProxyBridge'
import type { MihomoCore } from '../proxy/mihomoCore'
import { detectHostTunInterface, listPhysicalNetworkInterfaces } from '../proxy/networkInterface'
import type {
  AccountEgressVerification,
  VerifyAccountEgressParams
} from '../proxy/proxyHealthCheck'
import type { ResolvedSlotTransport } from '../proxy/slotResolver'
import { installSessionPermissionGuard, type SessionPermissionGuardOptions } from './oauthGuard'
import type { SessionLike, WebContentsLike, WebContentsViewLike } from './runtimeProvider'

export const NETWORK_MONITOR_INTERVAL_MS = 3_000
export const NODE_HEALTH_INTERVAL_MS = 30_000
export const NODE_HEALTH_FAILURE_THRESHOLD = 2
export const NODE_FAILOVER_BACKOFF_MS = 60_000
export const NODE_FAILOVER_BACKOFF_MAX_MS = 5 * 60_000
export const MAX_POOL_FAILOVER_ATTEMPTS = 5

export function getAccountPartition(accountId: string): string {
  return `persist:muse-${accountId}`
}

export interface CreateViewParams {
  account: MuseAccount
  partition: string
  preloadPath: string | undefined
}

export interface ElectronRuntimeDependencies {
  fromPartition: (partition: string) => SessionLike
  createView: (params: CreateViewParams) => WebContentsViewLike
  openExternal?: (url: string) => void | Promise<void>
}

export type NodeReachabilityCheck = (params: {
  proxyUrl: string
  relayProxyUrl?: string
}) => Promise<{ ok: boolean; error?: string }>

export interface HostNetworkProbe {
  /** Names of physical NICs that are currently up with a routable IPv4 address. */
  listPhysicalInterfaceNames: () => string[]
  /** Name of the proxy-client TUN adapter currently capturing host traffic, if any. */
  detectHostTun: () => string | undefined
}

export interface ElectronIsolatedRuntimeOptions {
  store: AppStore
  secretStore?: SecretStore
  /** Built-in proxy core (`mihomo`) for VLESS+REALITY, Hysteria2, AnyTLS, OpenVPN, etc. */
  coreManager?: MihomoCore
  /** Absolute path to compiled `museTeamPreload.js` (attached ONLY when `canInjectMuseBridge` is true). */
  teamPreloadPath?: string
  bridgeManager?: LocalProxyBridge
  /** Optional override for proxy URL resolution (useful in tests). */
  resolveProxyUrl?: (
    account: MuseAccount,
    slot: ProxySlot | undefined
  ) => Promise<string | undefined>
  /** Optional override for pre-launch egress verification (useful in tests). */
  verifyEgress?: (params: VerifyAccountEgressParams) => Promise<AccountEgressVerification>
  /** Injectable Electron primitives for unit tests. */
  electronDeps?: ElectronRuntimeDependencies
  /** Injectable host network inspection for unit tests. */
  hostNetwork?: HostNetworkProbe
  /** Optional override for the lightweight "node still answers" check (useful in tests). */
  checkNodeReachable?: NodeReachabilityCheck
  /** Injectable microphone confirmation dialog for unit tests. */
  confirmMicrophoneAccess?: SessionPermissionGuardOptions['confirmMicrophoneAccess']
  /** Injectable OS-level microphone request for unit tests. */
  requestOsMicrophoneAccess?: SessionPermissionGuardOptions['requestOsMicrophoneAccess']
  /** Injectable OS-level microphone status check for unit tests. */
  checkOsMicrophoneAccess?: SessionPermissionGuardOptions['checkOsMicrophoneAccess']
  onRuntimeUpdated?: (snapshot: RuntimeStatusSnapshot) => void
  onAccountUpdated?: (account: MuseAccount) => void
  onIsolationAlert?: (alert: IsolationAlertEvent) => void
  onTeamViewLoaded?: (accountId: string, webContents: WebContentsLike) => void
  /** Read-only notification fired when any account view (`team` or `standalone`) finishes loading. */
  onViewLoaded?: (accountId: string, webContents: WebContentsLike) => void
  /** Read-only notification fired when any account view navigates (including SPA in-page routes). */
  onViewNavigated?: (accountId: string, webContents: WebContentsLike, url: string) => void
  onViewDestroyed?: (accountId: string, webContentsId?: number) => void
}

export interface FailoverContext {
  /** Nodes already known to be dead for this attempt. */
  excludeSlotIds?: ReadonlySet<string>
  failoverFromLabel?: string
  failoverReason?: string
}

export interface AutoFailoverPolicy {
  enabled: boolean
  poolId?: string
  poolName?: string
}

export interface ResolvedAccountProxyTarget {
  proxyUrl?: string
  relayProxyUrl?: string
  isManagedCoreTunnel: boolean
  outboundInterface?: string
  tunBypassUnavailable?: ResolvedSlotTransport['tunBypassUnavailable']
  protocol?: ProxyProtocol
}

export interface ManagedAccountView {
  accountId: string
  partition: string
  view: WebContentsViewLike
  session: SessionLike
  bridgeInjected: boolean
  cdpFingerprintApplied: boolean
  proxyReady: boolean
  proxyConfigKey: string
  proxySlotId?: string
  /** Loopback URL of the core tunnel this account's bridge forwards to (undefined without a core tunnel). */
  coreTunnelUrl?: string
  /** Upstream the bridge forwards to (local core tunnel or the node itself), used for health checks. */
  upstreamProxyUrl?: string
  upstreamRelayUrl?: string
  /** Consecutive monitor checks during which the bound NIC was gone. */
  nicLostChecks: number
  /** Consecutive failed node health checks; two in a row mark the node unreachable. */
  healthFailures: number
  nextHealthCheckAt: number
  /** Earliest time of the next mid-session failover attempt, with the delay to use after another miss. */
  nextFailoverAt: number
  failoverBackoffMs: number
  loadedEntryUrl: boolean
  lastActiveAt: number
}

export interface AccountRuntimeState {
  liveState: AccountLiveState
  url?: string
  sessionTitle?: string
  adapterHealthy: boolean
  adapterWarning?: string
  activeTaskId?: string
  queuedCount: number
  proxyStatus: NetworkAuditSnapshot['proxyStatus']
  nodeUnreachable?: NetworkAuditSnapshot['nodeUnreachable']
  pageLoadError?: NetworkAuditSnapshot['pageLoadError']
  proxyProtocol?: ProxyProtocol
  coreTunnelActive?: boolean
  localBridgeUrl?: string
  relayActive?: boolean
  relayEndpoint?: string
  outboundInterface?: string
  tunBypassUnavailable?: ResolvedSlotTransport['tunBypassUnavailable']
  tunBypassIssue?: TunBypassIssue
  verifiedExitIp?: string
  verifiedCountry?: string
  cnLeakStatus?: CnLeakStatus
  igCountryCode?: string
  latencyMs?: number
  cdpFingerprintApplied: boolean
  bridgeInjected: boolean
  lastError?: string
  checkedAt: number
}

export const defaultHostNetworkProbe: HostNetworkProbe = {
  listPhysicalInterfaceNames: () => listPhysicalNetworkInterfaces().map((nic) => nic.name),
  detectHostTun: () => detectHostTunInterface()
}

export function defaultElectronDeps(): ElectronRuntimeDependencies {
  const initializedSessions = new WeakSet<object>()
  return {
    fromPartition: (partition: string) => {
      const ses = electronSession.fromPartition(partition) as unknown as SessionLike
      if (ses && typeof ses === 'object' && !initializedSessions.has(ses)) {
        initializedSessions.add(ses)
        installSessionPermissionGuard(ses)
      }
      return ses
    },
    createView: ({ partition, preloadPath }: CreateViewParams) => {
      const view = new WebContentsView({
        webPreferences: {
          partition,
          contextIsolation: true,
          nodeIntegration: false,
          sandbox: true,
          preload: preloadPath
        }
      })
      return view as unknown as WebContentsViewLike
    }
  }
}

export function describeTunBypassIssue(reason: TunBypassIssueReason, hostTun: string): string {
  const impact = `检测到本机 TUN（${hostTun}）正在运行，此账号会先经过本机 TUN 再连接代理节点，出口 IP 仍是所选节点`
  switch (reason) {
    case 'core_missing':
      return `${impact}。原因：未安装内置代理核心，请在「设置 → 代理池与防连坐」一键安装，装好后重启应用生效。`
    case 'interface_not_found':
      return `${impact}。原因：未识别到物理网卡，请在「设置 → 代理池与防连坐」的「指定出站网卡」手动填写。`
    case 'interface_is_tun':
      return `${impact}。原因：「指定出站网卡」填写的就是 TUN 网卡，请改填物理网卡或留空自动识别。`
  }
}

function buildSlotSignature(slot?: ProxySlot): string {
  if (!slot) return ''
  const mode = slot.coreManaged ? 'core' : 'std'
  const proto = slot.protocol ?? slot.scheme
  const user = slot.username ?? ''
  const fp = slot.nodeFingerprint ?? ''
  return `${slot.status}:${mode}:${proto}:${slot.host}:${slot.port}:${user}:${fp}`
}

function buildIsolationSignature(
  account: MuseAccount,
  isolation?: Pick<
    IsolationSettings,
    | 'relayProxyEnabled'
    | 'relayProxyUrl'
    | 'chainCoreThroughRelay'
    | 'blockCnLeakedProxy'
    | 'bypassHostTun'
    | 'bypassTunInterface'
  >
): string {
  const relaySig = isolation?.relayProxyEnabled
    ? `1:${isolation.relayProxyUrl?.trim() ?? ''}:${isolation.chainCoreThroughRelay ? '1' : '0'}`
    : '0'
  const cnSig = providerEnforcesCnLeakBlock(account) && isolation?.blockCnLeakedProxy ? '1' : '0'
  const tunSig =
    isolation?.bypassHostTun === false ? '0' : `1:${isolation?.bypassTunInterface?.trim() ?? ''}`
  return `${relaySig}|${cnSig}|${tunSig}`
}

export function buildManagedProxyKey(
  account: MuseAccount,
  slot?: ProxySlot,
  isolation?: Pick<
    IsolationSettings,
    | 'relayProxyEnabled'
    | 'relayProxyUrl'
    | 'chainCoreThroughRelay'
    | 'blockCnLeakedProxy'
    | 'bypassHostTun'
    | 'bypassTunInterface'
  >
): string {
  const slotSig = buildSlotSignature(slot)
  const isoSig = buildIsolationSignature(account, isolation)
  return `${account.proxySlotId ?? ''}|${account.strictProxyOnly ? '1' : '0'}|${slotSig}|${isoSig}`
}

/**
 * Only an account with strict mode off and no proxy pool may use the host network. Binding a pool means
 * "use a node of this pool", so an empty or exhausted pool must block instead of exposing the host IP.
 */
export function allowsDirectEgress(account: MuseAccount): boolean {
  return account.strictProxyOnly === false && !account.proxyPoolId
}

export function createInitialAccountState(account?: MuseAccount): AccountRuntimeState {
  const isQuarantined = account?.health === 'quarantined' || account?.health === 'banned'
  return {
    liveState: isQuarantined ? 'blocked' : 'offline',
    adapterHealthy: true,
    queuedCount: 0,
    proxyStatus: isQuarantined
      ? 'blocked_fail_closed'
      : account && allowsDirectEgress(account)
        ? 'direct'
        : 'standby',
    verifiedExitIp: account?.lastVerifiedExitIp,
    verifiedCountry: account?.lastVerifiedCountry,
    latencyMs: account?.lastLatencyMs,
    cdpFingerprintApplied: false,
    bridgeInjected: false,
    checkedAt: account?.lastVerifiedAt ?? 0
  }
}

export function clearOutboundRouteState(state: AccountRuntimeState): void {
  state.outboundInterface = undefined
  state.tunBypassUnavailable = undefined
  state.tunBypassIssue = undefined
}

export function buildRuntimeExitIpMap(
  states: ReadonlyMap<string, AccountRuntimeState>
): Record<string, { network: { verifiedExitIp?: string } }> {
  const map: Record<string, { network: { verifiedExitIp?: string } }> = {}
  for (const [id, st] of states.entries()) {
    map[id] = { network: { verifiedExitIp: st.verifiedExitIp } }
  }
  return map
}

function resolveSlotFallbackAuditFields(
  state: AccountRuntimeState,
  slot?: ProxySlot
): Pick<
  NetworkAuditSnapshot,
  'proxyProtocol' | 'coreTunnelActive' | 'cnLeakStatus' | 'igCountryCode'
> {
  return {
    proxyProtocol: state.proxyProtocol ?? slot?.protocol ?? slot?.scheme,
    coreTunnelActive: state.coreTunnelActive ?? Boolean(slot?.coreManaged),
    cnLeakStatus: state.cnLeakStatus ?? slot?.lastCnLeakStatus,
    igCountryCode: state.igCountryCode ?? slot?.lastIgCountryCode
  }
}

function resolveAccountFallbackAuditFields(
  state: AccountRuntimeState,
  account?: MuseAccount
): Pick<NetworkAuditSnapshot, 'verifiedExitIp' | 'verifiedCountry' | 'latencyMs'> {
  return {
    verifiedExitIp: state.verifiedExitIp ?? account?.lastVerifiedExitIp,
    verifiedCountry: state.verifiedCountry ?? account?.lastVerifiedCountry,
    latencyMs: state.latencyMs ?? account?.lastLatencyMs
  }
}

function resolveFallbackAuditFields(
  state: AccountRuntimeState,
  account?: MuseAccount,
  slot?: ProxySlot
): Pick<
  NetworkAuditSnapshot,
  | 'proxyProtocol'
  | 'coreTunnelActive'
  | 'verifiedExitIp'
  | 'verifiedCountry'
  | 'cnLeakStatus'
  | 'igCountryCode'
  | 'latencyMs'
> {
  return {
    ...resolveSlotFallbackAuditFields(state, slot),
    ...resolveAccountFallbackAuditFields(state, account)
  }
}

export function buildNetworkAuditSnapshot(params: {
  accountId: string
  account?: MuseAccount
  slot?: ProxySlot
  effectivePoolId: string | null
  effectivePoolName?: string
  state: AccountRuntimeState
  ipUsage: { count: number; accountNames: string[] }
}): NetworkAuditSnapshot {
  const { accountId, account, slot, effectivePoolId, effectivePoolName, state, ipUsage } = params
  return {
    accountId,
    partition: getAccountPartition(accountId),
    proxySlotId: account?.proxySlotId ?? null,
    proxyPoolId: effectivePoolId,
    proxyPoolName: effectivePoolName,
    proxyStatus: state.proxyStatus,
    nodeUnreachable: state.nodeUnreachable,
    pageLoadError: state.pageLoadError,
    ...resolveFallbackAuditFields(state, account, slot),
    localBridgeUrl: state.localBridgeUrl,
    relayActive: state.relayActive,
    relayEndpoint: state.relayEndpoint,
    outboundInterface: state.outboundInterface,
    tunBypassIssue: state.tunBypassIssue,
    ipSharedAccountCount: ipUsage.count,
    ipSharedAccountNames: ipUsage.accountNames,
    webrtcPolicy: 'disable_non_proxied_udp',
    quicDisabled: true,
    remoteDnsEnforced: true,
    cdpFingerprintApplied: state.cdpFingerprintApplied,
    bridgeInjected: state.bridgeInjected,
    lastError: state.lastError,
    checkedAt: state.checkedAt
  }
}

export function buildAccountRuntimeSnapshotFromState(params: {
  accountId: string
  store: AppStore
  state: AccountRuntimeState
  managed?: ManagedAccountView
  isAttached: boolean
  accounts: readonly MuseAccount[]
  proxies: readonly ProxySlot[]
  runtimeMap: Record<string, { network: { verifiedExitIp?: string } }>
}): AccountRuntimeSnapshot {
  const { accountId, store, state, managed, isAttached, accounts, proxies, runtimeMap } = params
  const account = accounts.find((a) => a.id === accountId)
  const slot = account?.proxySlotId ? proxies.find((p) => p.id === account.proxySlotId) : undefined
  const effectivePoolId = account?.proxyPoolId || (slot ? normalizeSlotPoolId(slot.poolId) : null)
  const effectivePoolName = effectivePoolId ? store.getProxyPool(effectivePoolId)?.name : undefined
  const ipUsage = account
    ? getAccountIpUsage(account, accounts, proxies, runtimeMap)
    : { count: 0, accountNames: [] as string[] }

  return {
    accountId,
    liveState: state.liveState,
    isAttached,
    isWarm: Boolean(managed && !managed.view.webContents.isDestroyed()),
    url: state.url,
    sessionTitle: state.sessionTitle,
    adapterHealthy: state.adapterHealthy,
    adapterWarning: state.adapterWarning,
    activeTaskId: state.activeTaskId,
    queuedCount: state.queuedCount,
    network: buildNetworkAuditSnapshot({
      accountId,
      account,
      slot,
      effectivePoolId,
      effectivePoolName,
      state,
      ipUsage
    })
  }
}

export function buildFullRuntimeStatusSnapshot(params: {
  store: AppStore
  views: ReadonlyMap<string, ManagedAccountView>
  states: ReadonlyMap<string, AccountRuntimeState>
  lastDirectExitIp?: string
  getSnapshot: (
    accountId: string,
    preloaded: {
      accounts: readonly MuseAccount[]
      proxies: readonly ProxySlot[]
      runtimeMap: Record<string, { network: { verifiedExitIp?: string } }>
    }
  ) => AccountRuntimeSnapshot
}): RuntimeStatusSnapshot {
  const { store, views, states, lastDirectExitIp, getSnapshot } = params
  const accounts = store.listAccounts()
  const proxies = store.listProxySlots()
  const settings = store.getSettings()
  const runtimeMap = buildRuntimeExitIpMap(states)

  const accountSnapshots: Record<string, AccountRuntimeSnapshot> = {}
  let teamAccounts = 0
  let standaloneAccounts = 0
  for (const account of accounts) {
    if (isTeamAccount(account)) teamAccounts += 1
    else standaloneAccounts += 1
    accountSnapshots[account.id] = getSnapshot(account.id, { accounts, proxies, runtimeMap })
  }

  const proxiesQuarantined = proxies.filter((p) => p.status === 'quarantined').length
  const proxiesHealthy = proxies.filter(
    (p) => p.status === 'available' || p.status === 'assigned'
  ).length

  return {
    totalAccounts: accounts.length,
    teamAccounts,
    standaloneAccounts,
    activeViews: views.size,
    warmPoolSize: settings.isolation.warmPoolSize,
    proxiesTotal: proxies.length,
    proxiesHealthy,
    proxiesQuarantined,
    mcpRunning: false,
    mcpPort: settings.mcp.port,
    mcpPendingApprovals: 0,
    directExitIp: lastDirectExitIp,
    accounts: accountSnapshots
  }
}
