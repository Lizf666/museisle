/**
 * Electron isolated runtime (`ElectronIsolatedRuntime`) implementing `AccountRuntimeProvider`.
 *
 * Enforces every anti-chain-ban and 5-layer airgap invariant:
 * - Per-account `session.fromPartition('persist:muse-' + account.id)` + WebRTC non-proxied UDP disabled.
 * - Strict Fail-Closed proxy gate (`BLOCKING_PROXY_RULE` = `http://127.0.0.1:9`) whenever proxy is
 *   missing, quarantined, unreadable, failing health probe, leaking direct IP, colliding with another
 *   account's exit IP, or when its loopback bridge crashes.
 * - Hard `VisibilityGuard` (`canInjectMuseBridge`): attaches `museTeamPreload` ONLY to `team` accounts;
 *   `standalone` accounts ALWAYS get `preload: undefined` (no collaboration preload/adapter script). Switching visibility tears
 *   down and recreates the view so preload state is guaranteed accurate.
 * - Warm keep-alive pool (`settings.isolation.warmPoolSize`, default 4) with `pinned` / active-slot /
 *   busy-task protection and dual split-view layout support.
 */

import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { session as electronSession, WebContentsView } from 'electron'
import type { IsolationAlertEvent } from '@shared/ipc'
import { describeNodeError } from '@shared/nodeError'
import { getAccountIpUsage } from '@shared/proxyIpUsage'
import { normalizeSlotPoolId, pickBestSlotInPool } from '@shared/proxyPool'
import {
  BLOCKING_PROXY_RULE,
  resolveChainedRelayUrl,
  sanitizeProxyEndpoint
} from '@shared/proxyUrl'
import {
  getAccountEntryUrl,
  providerEnforcesCnLeakBlock,
  resolveAccountProvider
} from '@shared/siteProviders'
import type {
  AccountLiveState,
  AccountRuntimeSnapshot,
  CnLeakStatus,
  ExitIpCollisionCheck,
  IsolationSettings,
  MuseAccount,
  NetworkAuditSnapshot,
  ProxyProtocol,
  ProxySlot,
  RuntimeStatusSnapshot,
  SplitViewLayout,
  TunBypassIssue,
  TunBypassIssueReason,
  ViewBounds
} from '@shared/types'
import { canInjectMuseBridge, isTeamAccount } from '../security/visibilityGuard'
import type { AppStore } from '../store/appStore'
import type { SecretStore } from '../store/secretStore'
import { applyFingerprintViaCdp, detachFingerprintDebugger } from './fingerprintProfile'
import { LocalProxyBridge } from './proxy/localProxyBridge'
import { detectHostTunInterface, listPhysicalNetworkInterfaces } from './proxy/networkInterface'
import {
  attachOAuthPopupGuard,
  installSessionHeaderGuard,
  installSessionPermissionGuard,
  type SessionPermissionGuardOptions
} from './oauthGuard'
import type { ProxyCoreManager } from './proxyCoreManager'
import {
  checkProxyReachable,
  verifyAccountEgress,
  type AccountEgressVerification,
  type VerifyAccountEgressParams
} from './proxy/proxyHealthCheck'
import { resolveSlotForRuntime, type ResolvedSlotTransport } from './proxy/slotResolver'
import { resolveConfiguredRelayProxy } from './proxy/systemProxy'
import type {
  AccountRuntimeProvider,
  BrowserWindowLike,
  SessionLike,
  WebContentsLike,
  WebContentsViewLike
} from './runtimeProvider'

export const MUSE_ENTRY_URL = 'https://muse.ai'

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

export interface ElectronIsolatedRuntimeOptions {
  store: AppStore
  secretStore?: SecretStore
  /** Built-in proxy core manager (`mihomo`) for VLESS+REALITY, Hysteria2, AnyTLS, OpenVPN, etc. */
  coreManager?: ProxyCoreManager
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

const defaultHostNetworkProbe: HostNetworkProbe = {
  listPhysicalInterfaceNames: () => listPhysicalNetworkInterfaces().map((nic) => nic.name),
  detectHostTun: () => detectHostTunInterface()
}

const NETWORK_MONITOR_INTERVAL_MS = 3_000
const NODE_HEALTH_INTERVAL_MS = 30_000
const NODE_HEALTH_FAILURE_THRESHOLD = 2
const NODE_FAILOVER_BACKOFF_MS = 60_000
const NODE_FAILOVER_BACKOFF_MAX_MS = 5 * 60_000
const MAX_POOL_FAILOVER_ATTEMPTS = 5

function describeTunBypassIssue(reason: TunBypassIssueReason, hostTun: string): string {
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

interface FailoverContext {
  /** Nodes already known to be dead for this attempt. */
  excludeSlotIds?: ReadonlySet<string>
  failoverFromLabel?: string
  failoverReason?: string
}

interface ManagedAccountView {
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

function buildManagedProxyKey(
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
  const slotSig = slot
    ? `${slot.status}:${slot.coreManaged ? 'core' : 'std'}:${slot.protocol ?? slot.scheme}:${slot.host}:${slot.port}:${slot.username ?? ''}:${slot.nodeFingerprint ?? ''}`
    : ''
  const relaySig = isolation?.relayProxyEnabled
    ? `1:${isolation.relayProxyUrl?.trim() ?? ''}:${isolation.chainCoreThroughRelay ? '1' : '0'}`
    : '0'
  const cnSig = providerEnforcesCnLeakBlock(account) && isolation?.blockCnLeakedProxy ? '1' : '0'
  const tunSig =
    isolation?.bypassHostTun === false ? '0' : `1:${isolation?.bypassTunInterface?.trim() ?? ''}`
  return `${account.proxySlotId ?? ''}|${account.strictProxyOnly ? '1' : '0'}|${slotSig}|${relaySig}|${cnSig}|${tunSig}`
}

interface AccountRuntimeState {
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

function defaultElectronDeps(): ElectronRuntimeDependencies {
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

/**
 * Only an account with strict mode off and no proxy pool may use the host network. Binding a pool means
 * "use a node of this pool", so an empty or exhausted pool must block instead of exposing the host IP.
 */
function allowsDirectEgress(account: MuseAccount): boolean {
  return account.strictProxyOnly === false && !account.proxyPoolId
}

function createInitialAccountState(account?: MuseAccount): AccountRuntimeState {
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

export class ElectronIsolatedRuntime implements AccountRuntimeProvider {
  readonly kind = 'electron-isolated' as const

  private readonly store: AppStore
  private readonly secretStore?: SecretStore
  private readonly coreManager?: ProxyCoreManager
  private readonly teamPreloadPath: string
  private readonly bridgeManager: LocalProxyBridge
  private readonly deps: ElectronRuntimeDependencies
  private readonly verifyEgressFn: (
    params: VerifyAccountEgressParams
  ) => Promise<AccountEgressVerification>
  private readonly hostNetwork: HostNetworkProbe
  private readonly checkNodeReachable: NodeReachabilityCheck
  private readonly customResolveProxyUrl?: ElectronIsolatedRuntimeOptions['resolveProxyUrl']
  private readonly confirmMicrophoneAccess?: SessionPermissionGuardOptions['confirmMicrophoneAccess']
  private readonly requestOsMicrophoneAccess?: SessionPermissionGuardOptions['requestOsMicrophoneAccess']
  private readonly checkOsMicrophoneAccess?: SessionPermissionGuardOptions['checkOsMicrophoneAccess']
  private readonly onRuntimeUpdated?: (snapshot: RuntimeStatusSnapshot) => void
  private readonly onAccountUpdated?: (account: MuseAccount) => void
  private readonly onIsolationAlert?: (alert: IsolationAlertEvent) => void
  private readonly onTeamViewLoaded?: (accountId: string, webContents: WebContentsLike) => void
  private readonly onViewLoaded?: (accountId: string, webContents: WebContentsLike) => void
  private readonly onViewNavigated?: (
    accountId: string,
    webContents: WebContentsLike,
    url: string
  ) => void
  private readonly onViewDestroyed?: (accountId: string, webContentsId?: number) => void

  private hostWindow: BrowserWindowLike | null = null
  private readonly views = new Map<string, ManagedAccountView>()
  private readonly states = new Map<string, AccountRuntimeState>()
  private readonly preparing = new Map<string, Promise<AccountRuntimeSnapshot>>()
  private readonly activeSlotOps = new Map<string, number>()

  /**
   * Set by `hideAll()` until the UI asks for a page again. Work that finishes in between (a slow first load,
   * a reconnect, a node switch) must not put its page on top of an open dialog.
   */
  private viewsHidden = false
  private splitLayout: SplitViewLayout = {
    enabled: false,
    primaryAccountId: null,
    secondaryAccountId: null
  }
  private currentBounds: { primary?: ViewBounds; secondary?: ViewBounds } = {}
  private attachedViews = new Set<string>()
  private lastDirectExitIp?: string
  private networkMonitor?: ReturnType<typeof setInterval>
  private networkCheckRunning = false
  private healthCheckRunning = false
  private disposed = false
  /** Last TUN-bypass issue alerted per account, so re-opening a view does not repeat the same alert. */
  private readonly alertedTunIssues = new Map<string, TunBypassIssueReason>()

  constructor(options: ElectronIsolatedRuntimeOptions) {
    this.store = options.store
    this.secretStore = options.secretStore
    this.coreManager = options.coreManager
    this.teamPreloadPath =
      options.teamPreloadPath ?? join(__dirname, '../preload/museTeamPreload.js')
    this.bridgeManager = options.bridgeManager ?? new LocalProxyBridge()
    this.deps = options.electronDeps ?? defaultElectronDeps()
    this.verifyEgressFn = options.verifyEgress ?? verifyAccountEgress
    this.hostNetwork = options.hostNetwork ?? defaultHostNetworkProbe
    this.checkNodeReachable =
      options.checkNodeReachable ??
      (({ proxyUrl, relayProxyUrl }) => checkProxyReachable(proxyUrl, { relayProxyUrl }))
    this.customResolveProxyUrl = options.resolveProxyUrl
    this.confirmMicrophoneAccess = options.confirmMicrophoneAccess
    this.requestOsMicrophoneAccess = options.requestOsMicrophoneAccess
    this.checkOsMicrophoneAccess = options.checkOsMicrophoneAccess
    this.onRuntimeUpdated = options.onRuntimeUpdated
    this.onAccountUpdated = options.onAccountUpdated
    this.onIsolationAlert = options.onIsolationAlert
    this.onTeamViewLoaded = options.onTeamViewLoaded
    this.onViewLoaded = options.onViewLoaded
    this.onViewNavigated = options.onViewNavigated
    this.onViewDestroyed = options.onViewDestroyed
  }

  private buildPermissionGuardOptions(accountId: string): SessionPermissionGuardOptions {
    return {
      accountId,
      getAccount: () => this.store.getAccount(accountId),
      setMicrophoneAccess: async (access) => {
        const updated = await this.store.updateAccount(accountId, { microphoneAccess: access })
        this.onAccountUpdated?.(updated)
      },
      isMainAccountWebContents: (wc) => {
        const mainWc = this.views.get(accountId)?.view.webContents
        return Boolean(mainWc && wc === mainWc)
      },
      confirmMicrophoneAccess: this.confirmMicrophoneAccess,
      requestOsMicrophoneAccess: this.requestOsMicrophoneAccess,
      checkOsMicrophoneAccess: this.checkOsMicrophoneAccess
    }
  }

  attachWindow(window: BrowserWindowLike | null): void {
    if (this.hostWindow && this.hostWindow !== window) {
      this.detachAllFromWindow()
    }
    this.hostWindow = window
    this.syncAttachedViews()
  }

  async activateAccount(
    accountId: string,
    bounds: ViewBounds,
    slot: 'primary' | 'secondary' = 'primary'
  ): Promise<AccountRuntimeSnapshot> {
    const account = this.store.getAccount(accountId)
    if (!account) {
      throw new Error(`Account not found: ${accountId}`)
    }

    this.viewsHidden = false
    if (slot === 'secondary') {
      this.splitLayout = {
        enabled: true,
        primaryAccountId:
          this.splitLayout.primaryAccountId === accountId
            ? null
            : this.splitLayout.primaryAccountId,
        secondaryAccountId: accountId
      }
      this.currentBounds = { ...this.currentBounds, secondary: bounds }
    } else {
      this.splitLayout = {
        ...this.splitLayout,
        primaryAccountId: accountId,
        secondaryAccountId:
          this.splitLayout.secondaryAccountId === accountId
            ? null
            : this.splitLayout.secondaryAccountId
      }
      this.currentBounds = { ...this.currentBounds, primary: bounds }
    }

    const snapshot = await this.prepareAccountView(account, true)
    this.syncAttachedViews()
    await this.evictWarmPoolIfNeeded()
    this.emitRuntimeUpdated()
    return snapshot
  }

  setBounds(bounds: { primary?: ViewBounds; secondary?: ViewBounds }): void {
    this.currentBounds = {
      primary: bounds.primary ?? this.currentBounds.primary,
      secondary: bounds.secondary ?? this.currentBounds.secondary
    }
    this.applyCurrentBounds()
  }

  async hideAll(): Promise<void> {
    this.viewsHidden = true
    this.detachAllFromWindow()
    this.emitRuntimeUpdated()
  }

  async setSplitLayout(layout: SplitViewLayout): Promise<SplitViewLayout> {
    this.splitLayout = {
      enabled: Boolean(layout.enabled),
      primaryAccountId: layout.primaryAccountId ?? null,
      secondaryAccountId: layout.enabled ? (layout.secondaryAccountId ?? null) : null
    }

    if (
      this.splitLayout.primaryAccountId &&
      this.splitLayout.secondaryAccountId === this.splitLayout.primaryAccountId
    ) {
      this.splitLayout.secondaryAccountId = null
    }

    const targets = [
      this.splitLayout.primaryAccountId,
      this.splitLayout.enabled ? this.splitLayout.secondaryAccountId : null
    ].filter((id): id is string => Boolean(id))

    for (const id of targets) {
      const account = this.store.getAccount(id)
      if (account && !this.views.has(id)) {
        await this.prepareAccountView(account, true)
      }
    }

    this.syncAttachedViews()
    await this.evictWarmPoolIfNeeded()
    this.emitRuntimeUpdated()
    return { ...this.splitLayout }
  }

  async reloadAccount(accountId: string): Promise<void> {
    const account = this.store.getAccount(accountId)
    if (!account) throw new Error(`Account not found: ${accountId}`)

    let managed = this.views.get(accountId)
    const nodeUnreachable = Boolean(this.states.get(accountId)?.nodeUnreachable)
    if (managed) {
      managed.nextHealthCheckAt = 0
      managed.nextFailoverAt = 0
    }
    if (managed && (nodeUnreachable || this.getStaleCoreRoute(managed))) {
      // Skip the warm-view shortcut so the node is verified (or replaced) before the page reloads.
      managed.proxyConfigKey = ''
      const snapshot = await this.prepareAccountView(account, true)
      if (snapshot.network.proxyStatus !== 'connected') {
        this.syncAttachedViews()
        this.emitRuntimeUpdated()
        return
      }
      managed = this.views.get(accountId)
    }
    if (
      !managed ||
      managed.view.webContents.isDestroyed() ||
      !managed.proxyReady ||
      account.health === 'quarantined' ||
      account.health === 'banned'
    ) {
      await this.prepareAccountView(account, true)
      this.syncAttachedViews()
      this.emitRuntimeUpdated()
      return
    }

    const currentUrl = managed.view.webContents.getURL()
    if (!currentUrl || currentUrl === 'about:blank') {
      managed.loadedEntryUrl = false
      await this.prepareAccountView(account, true)
      this.syncAttachedViews()
      this.emitRuntimeUpdated()
      return
    }

    managed.lastActiveAt = Date.now()
    managed.view.webContents.reload()
  }

  async navigateAccount(accountId: string, url: string): Promise<void> {
    const account = this.store.getAccount(accountId)
    if (!account) throw new Error(`Account not found: ${accountId}`)

    let parsed: URL
    try {
      parsed = new URL(url)
    } catch {
      throw new Error(`Invalid URL: ${url}`)
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      throw new Error(`Unsupported URL protocol: ${parsed.protocol}`)
    }

    let managed = this.views.get(accountId)
    if (!managed) {
      await this.prepareAccountView(account, false)
      managed = this.views.get(accountId)
    }
    if (!managed || !managed.proxyReady) {
      throw new Error('Navigation blocked: account egress proxy is not verified (Fail-Closed)')
    }
    if (!managed.view.webContents.isDestroyed()) {
      managed.lastActiveAt = Date.now()
      await managed.view.webContents.loadURL(parsed.toString())
    }
  }

  async openDevTools(accountId: string): Promise<void> {
    const managed = this.views.get(accountId)
    if (managed && !managed.view.webContents.isDestroyed()) {
      managed.view.webContents.openDevTools({ mode: 'detach' })
    }
  }

  async destroyAccountView(
    accountId: string,
    opts?: { preserveCoreTunnel?: boolean }
  ): Promise<void> {
    const account = this.store.getAccount(accountId)
    const managed = this.views.get(accountId)
    this.views.delete(accountId)

    if (managed) {
      this.detachViewFromWindow(accountId, managed.view)
      const wcId = managed.view.webContents.id
      detachFingerprintDebugger(managed.view.webContents)
      try {
        if (!managed.view.webContents.isDestroyed()) {
          managed.view.webContents.close()
        }
      } catch {
        // Ignore teardown close errors.
      }
      this.onViewDestroyed?.(accountId, wcId)
    }

    await this.bridgeManager.stop(accountId).catch(() => undefined)
    if (!opts?.preserveCoreTunnel) {
      const candidateSlotIds = new Set<string>()
      if (managed?.proxySlotId) candidateSlotIds.add(managed.proxySlotId)
      if (account?.proxySlotId) candidateSlotIds.add(account.proxySlotId)
      for (const slotId of candidateSlotIds) {
        await this.stopSlotTunnelIfUnused(slotId, accountId)
      }
    }

    const state = this.getOrCreateState(accountId)
    state.liveState = state.liveState === 'blocked' ? 'blocked' : 'offline'
    state.nodeUnreachable = undefined
    state.localBridgeUrl = undefined
    state.coreTunnelActive = false
    state.relayActive = undefined
    state.relayEndpoint = undefined
    this.clearOutboundRouteState(state)
    state.bridgeInjected = false
    state.cdpFingerprintApplied = false
    this.emitRuntimeUpdated()
  }

  /**
   * Tear down all warm views and reset non-quarantined blocked states when global relay
   * or built-in core proxy settings change so subsequent navigations rebuild tunnels cleanly.
   */
  async handleProxySettingsChanged(opts?: { cnLeakPolicyOnly?: boolean }): Promise<void> {
    const cnLeakPolicyOnly = Boolean(opts?.cnLeakPolicyOnly)
    const shouldAffectAccount = (account: MuseAccount | undefined): boolean =>
      !cnLeakPolicyOnly || Boolean(account && providerEnforcesCnLeakBlock(account))

    const attachedIds = Array.from(this.attachedViews)
    for (const accountId of Array.from(this.views.keys())) {
      if (!shouldAffectAccount(this.store.getAccount(accountId))) continue
      await this.destroyAccountView(accountId)
    }
    if (!cnLeakPolicyOnly) {
      await this.coreManager?.closeAll().catch(() => undefined)
    }
    for (const account of this.store.listAccounts()) {
      if (!shouldAffectAccount(account)) continue
      this.clearBlockedState(account.id)
    }
    for (const accountId of attachedIds) {
      const account = this.store.getAccount(accountId)
      if (
        account &&
        shouldAffectAccount(account) &&
        account.health !== 'quarantined' &&
        account.health !== 'banned'
      ) {
        await this.prepareAccountView(account, true)
      }
    }
    this.syncAttachedViews()
    this.emitRuntimeUpdated()
  }

  /**
   * Hard airgap transition: whenever an account switches between `team` and `standalone`,
   * tear down its WebContentsView cleanly so preload injection state is guaranteed accurate.
   * If it is currently active in the UI, recreate it immediately with the new preload policy.
   */
  async handleVisibilityChanged(accountId: string): Promise<void> {
    const wasPrimary = this.splitLayout.primaryAccountId === accountId
    const wasSecondary =
      this.splitLayout.enabled && this.splitLayout.secondaryAccountId === accountId
    const wasAttached = this.attachedViews.has(accountId)

    await this.destroyAccountView(accountId)

    const account = this.store.getAccount(accountId)
    if (!account) return

    if (wasAttached && (wasPrimary || wasSecondary)) {
      await this.prepareAccountView(account, true)
      this.syncAttachedViews()
    }
    this.emitRuntimeUpdated()
  }

  async ensureTeamAccountReady(accountId: string): Promise<AccountRuntimeSnapshot> {
    const account = this.store.getAccount(accountId)
    if (!account || !canInjectMuseBridge(account)) {
      throw new Error('Account not found')
    }

    const existing = this.views.get(accountId)
    if (
      existing &&
      existing.bridgeInjected &&
      existing.proxyReady &&
      existing.loadedEntryUrl &&
      !existing.view.webContents.isDestroyed() &&
      !this.getStaleCoreRoute(existing) &&
      account.health === 'active'
    ) {
      existing.lastActiveAt = Date.now()
      return this.getAccountRuntimeSnapshot(accountId)
    }

    const snapshot = await this.prepareAccountView(account, true)
    await this.evictWarmPoolIfNeeded()
    this.emitRuntimeUpdated()
    return snapshot
  }

  async quarantineAccountProxy(
    accountId: string,
    reason = 'Account flagged or proxy compromised'
  ): Promise<{ account: MuseAccount; proxySlot?: ProxySlot; affectedAccountIds: string[] }> {
    const partition = getAccountPartition(accountId)
    const ses = this.views.get(accountId)?.session ?? this.deps.fromPartition(partition)
    const prevAccount = this.store.getAccount(accountId)

    // 1. Immediately Fail-Closed the session and kill active connections + loopback bridge + core tunnel.
    await this.applyFailClosedProxy(ses, accountId, reason)
    await this.bridgeManager.stop(accountId).catch(() => undefined)
    if (prevAccount?.proxySlotId) {
      await this.coreManager?.stopSlotTunnel(prevAccount.proxySlotId).catch(() => undefined)
    }

    const managed = this.views.get(accountId)
    if (managed) {
      managed.proxyReady = false
    }

    // 2. Persist quarantine state in AppStore (quarantines proxy slot + detaches all bound accounts).
    const result = await this.store.quarantineAccount(accountId, reason)

    // 3. Immediately Fail-Closed any sibling accounts that were sharing the quarantined proxy slot.
    const peerReason = `Shared proxy slot was quarantined due to account ${result.account.name}: ${reason}`
    for (const peerId of result.affectedAccountIds) {
      const peerPartition = getAccountPartition(peerId)
      const peerSes = this.views.get(peerId)?.session ?? this.deps.fromPartition(peerPartition)
      await this.applyFailClosedProxy(peerSes, peerId, peerReason)
      await this.bridgeManager.stop(peerId).catch(() => undefined)
      const peerManaged = this.views.get(peerId)
      if (peerManaged) {
        peerManaged.proxyReady = false
      }
      const updatedPeer = this.store.getAccount(peerId)
      if (updatedPeer) {
        this.onAccountUpdated?.(updatedPeer)
      }
      this.emitIsolationAlert({
        severity: 'warning',
        accountId: peerId,
        code: 'shared_proxy_quarantined',
        message: peerReason,
        detail: {
          sourceAccountId: accountId,
          proxySlotId: result.proxySlot?.id
        },
        timestamp: Date.now()
      })
    }

    // 4. Emit critical alert & updated runtime status.
    this.emitIsolationAlert({
      severity: 'critical',
      accountId,
      code: 'account_quarantined',
      message: `Account quarantined and isolated (Fail-Closed): ${reason}`,
      detail: {
        proxySlotId: result.proxySlot?.id,
        affectedAccountIds: result.affectedAccountIds
      },
      timestamp: Date.now()
    })
    this.emitRuntimeUpdated()
    return result
  }

  async purgeAccountPartition(accountId: string): Promise<void> {
    const partition = getAccountPartition(accountId)
    const ses = this.views.get(accountId)?.session ?? this.deps.fromPartition(partition)

    if (this.splitLayout.primaryAccountId === accountId) {
      this.splitLayout.primaryAccountId = null
    }
    if (this.splitLayout.secondaryAccountId === accountId) {
      this.splitLayout.secondaryAccountId = null
    }

    await this.destroyAccountView(accountId)

    try {
      await ses.closeAllConnections()
    } catch {
      // Ignore connection teardown errors.
    }
    try {
      await ses.clearStorageData?.()
    } catch {
      // Ignore storage clear errors.
    }
    try {
      await ses.clearCache?.()
    } catch {
      // Ignore cache clear errors.
    }
    try {
      await ses.clearAuthCache?.()
    } catch {
      // Ignore auth cache clear errors.
    }

    this.states.delete(accountId)
    this.emitRuntimeUpdated()
  }

  /** Current network state of an account. Checks the node of an open account first instead of trusting old results. */
  async getNetworkAudit(accountId: string): Promise<NetworkAuditSnapshot> {
    await this.checkOpenAccountNode(accountId)
    const accounts = this.store.listAccounts()
    const account = accounts.find((a) => a.id === accountId)
    if (!account) throw new Error(`Account not found: ${accountId}`)
    const proxies = this.store.listProxySlots()
    const slot = account.proxySlotId ? proxies.find((p) => p.id === account.proxySlotId) : undefined
    const effectivePoolId = account.proxyPoolId || (slot ? normalizeSlotPoolId(slot.poolId) : null)
    const effectivePoolName = effectivePoolId
      ? this.store.getProxyPool(effectivePoolId)?.name
      : undefined
    const state = this.getOrCreateState(accountId, account)
    const runtimeMap: Record<string, { network: { verifiedExitIp?: string } }> = {}
    for (const [id, st] of this.states.entries()) {
      runtimeMap[id] = { network: { verifiedExitIp: st.verifiedExitIp } }
    }
    const ipUsage = getAccountIpUsage(account, accounts, proxies, runtimeMap)
    return {
      accountId,
      partition: getAccountPartition(accountId),
      proxySlotId: account.proxySlotId,
      proxyPoolId: effectivePoolId,
      proxyPoolName: effectivePoolName,
      proxyStatus: state.proxyStatus,
      nodeUnreachable: state.nodeUnreachable,
      pageLoadError: state.pageLoadError,
      proxyProtocol: state.proxyProtocol ?? slot?.protocol ?? slot?.scheme,
      coreTunnelActive: state.coreTunnelActive ?? Boolean(slot?.coreManaged),
      localBridgeUrl: state.localBridgeUrl,
      relayActive: state.relayActive,
      relayEndpoint: state.relayEndpoint,
      outboundInterface: state.outboundInterface,
      tunBypassIssue: state.tunBypassIssue,
      verifiedExitIp: state.verifiedExitIp ?? account.lastVerifiedExitIp,
      verifiedCountry: state.verifiedCountry ?? account.lastVerifiedCountry,
      ipSharedAccountCount: ipUsage.count,
      ipSharedAccountNames: ipUsage.accountNames,
      cnLeakStatus: state.cnLeakStatus ?? slot?.lastCnLeakStatus,
      igCountryCode: state.igCountryCode ?? slot?.lastIgCountryCode,
      latencyMs: state.latencyMs ?? account.lastLatencyMs,
      webrtcPolicy: 'disable_non_proxied_udp',
      quicDisabled: true,
      remoteDnsEnforced: true,
      cdpFingerprintApplied: state.cdpFingerprintApplied,
      bridgeInjected: state.bridgeInjected,
      lastError: state.lastError,
      checkedAt: state.checkedAt
    }
  }

  clearBlockedState(accountId: string): void {
    const account = this.store.getAccount(accountId)
    if (!account || account.health === 'quarantined' || account.health === 'banned') return
    const state = this.getOrCreateState(accountId, account)
    if (
      state.liveState === 'blocked' ||
      state.liveState === 'error' ||
      state.proxyStatus === 'blocked_fail_closed' ||
      state.proxyStatus === 'error'
    ) {
      state.liveState = 'offline'
      state.proxyStatus = allowsDirectEgress(account) ? 'direct' : 'standby'
      state.lastError = undefined
      this.emitRuntimeUpdated()
    }
  }

  async checkAccountCollision(accountId: string): Promise<ExitIpCollisionCheck> {
    let account = this.store.getAccount(accountId)
    if (!account) throw new Error(`Account not found: ${accountId}`)
    const settings = this.store.getSettings()
    const enforceCnLeak = providerEnforcesCnLeakBlock(account)
    if (!account.proxySlotId && account.proxyPoolId) {
      const picked = await this.store
        .assignBestSlotFromPool(account.id, account.proxyPoolId, {
          excludeCnLeaked: Boolean(enforceCnLeak && settings.isolation.blockCnLeakedProxy),
          preservePoolBinding: true
        })
        .catch(() => null)
      if (picked) {
        account = picked.account
        this.onAccountUpdated?.(account)
      }
    }
    const releaseSlotLease = this.acquireSlotLease(account.proxySlotId)
    let resolved:
      | {
          proxyUrl?: string
          relayProxyUrl?: string
          isManagedCoreTunnel: boolean
        }
      | undefined
    try {
      try {
        resolved = await this.resolveAccountProxyTarget(account, settings.isolation)
      } catch (err) {
        return {
          ok: false,
          reason: 'probe_failed',
          message: err instanceof Error ? err.message : String(err)
        }
      }

      const verification = await this.verifyEgressFn({
        account,
        proxyUrl: resolved.proxyUrl,
        relayProxyUrl: resolved.relayProxyUrl,
        isManagedCoreTunnel: resolved.isManagedCoreTunnel,
        checkCnLeak: Boolean(
          enforceCnLeak &&
          (settings.isolation.checkCnLeakOnProbe ?? settings.isolation.blockCnLeakedProxy)
        ),
        blockCnLeakedProxy: Boolean(enforceCnLeak && settings.isolation.blockCnLeakedProxy),
        otherAccounts: this.store.listAccounts(),
        enforceExitIpCheck: settings.isolation.enforceExitIpCheck,
        blockDirectIpMatch: Boolean(settings.isolation.blockDirectIpMatch),
        maxAccountsPerProxy: settings.isolation.maxAccountsPerProxy
      })
      if (verification.directExitIp) {
        this.lastDirectExitIp = verification.directExitIp
      }
      if (!verification.ok && account.proxySlotId && verification.probe?.cnLeakStatus) {
        const state = this.getOrCreateState(accountId, account)
        state.cnLeakStatus = verification.probe.cnLeakStatus
        state.igCountryCode = verification.probe.igCountryCode
        await this.store
          .updateProxySlot(account.proxySlotId, {
            lastExitIp: verification.probe.exitIp,
            lastCountry: verification.probe.country,
            lastLatencyMs: verification.probe.latencyMs,
            lastCheckedAt: verification.probe.checkedAt,
            lastCnLeakStatus: verification.probe.cnLeakStatus,
            lastIgCountryCode: verification.probe.igCountryCode,
            lastCnLeakError: verification.probe.cnLeakError,
            lastCnLeakCheckedAt: verification.probe.checkedAt
          })
          .catch(() => undefined)
        this.emitRuntimeUpdated()
      }
      if (verification.ok && account.health !== 'quarantined' && account.health !== 'banned') {
        const state = this.getOrCreateState(accountId, account)
        if (verification.probe) {
          state.verifiedExitIp = verification.probe.exitIp
          state.verifiedCountry = verification.probe.country
          state.cnLeakStatus = verification.probe.cnLeakStatus ?? state.cnLeakStatus
          state.igCountryCode = verification.probe.igCountryCode ?? state.igCountryCode
          state.latencyMs = verification.probe.latencyMs
          state.checkedAt = verification.probe.checkedAt
          const prevFp = account.fingerprint
          const updatedAccount = await this.store
            .updateAccount(account.id, {
              lastVerifiedExitIp: verification.probe.exitIp ?? null,
              lastVerifiedCountry: verification.probe.country ?? null,
              lastLatencyMs: verification.probe.latencyMs,
              lastVerifiedAt: verification.probe.checkedAt
            })
            .catch(() => undefined)
          if (account.proxySlotId && verification.probe.cnLeakStatus) {
            await this.store
              .updateProxySlot(account.proxySlotId, {
                lastCnLeakStatus: verification.probe.cnLeakStatus,
                lastIgCountryCode: verification.probe.igCountryCode,
                lastCnLeakError: verification.probe.cnLeakError,
                lastCnLeakCheckedAt: verification.probe.checkedAt
              })
              .catch(() => undefined)
          }
          if (updatedAccount) {
            const geoChanged =
              prevFp.timezone !== updatedAccount.fingerprint.timezone ||
              prevFp.locale !== updatedAccount.fingerprint.locale ||
              prevFp.acceptLanguage !== updatedAccount.fingerprint.acceptLanguage
            if (geoChanged) {
              const ses = this.deps.fromPartition(getAccountPartition(account.id))
              installSessionHeaderGuard(
                ses,
                updatedAccount.fingerprint,
                this.buildPermissionGuardOptions(account.id)
              )
              await this.destroyAccountView(account.id).catch(() => undefined)
            }
            this.onAccountUpdated?.(updatedAccount)
          }
        }
        if (
          state.liveState === 'blocked' ||
          state.liveState === 'error' ||
          state.proxyStatus === 'blocked_fail_closed' ||
          state.proxyStatus === 'error'
        ) {
          state.liveState = 'offline'
          state.proxyStatus = allowsDirectEgress(account) ? 'direct' : 'standby'
          state.lastError = undefined
        }
        this.emitRuntimeUpdated()
      }
      if (!verification.ok && !verification.probe?.ok) {
        return { ...verification.collision, message: describeNodeError(verification.error) }
      }
      return verification.collision
    } finally {
      releaseSlotLease()
      if (resolved?.isManagedCoreTunnel && account.proxySlotId) {
        await this.stopSlotTunnelIfUnused(account.proxySlotId)
      }
    }
  }

  getAccountRuntimeSnapshot(
    accountId: string,
    preloaded?: {
      accounts: readonly MuseAccount[]
      proxies: readonly ProxySlot[]
      runtimeMap: Record<string, { network: { verifiedExitIp?: string } }>
    }
  ): AccountRuntimeSnapshot {
    const accounts = preloaded?.accounts ?? this.store.listAccounts()
    const proxies = preloaded?.proxies ?? this.store.listProxySlots()
    const account = accounts.find((a) => a.id === accountId)
    const slot = account?.proxySlotId
      ? proxies.find((p) => p.id === account.proxySlotId)
      : undefined
    const effectivePoolId = account?.proxyPoolId || (slot ? normalizeSlotPoolId(slot.poolId) : null)
    const effectivePoolName = effectivePoolId
      ? this.store.getProxyPool(effectivePoolId)?.name
      : undefined
    const state = this.getOrCreateState(accountId, account)
    const managed = this.views.get(accountId)
    let runtimeMap = preloaded?.runtimeMap
    if (!runtimeMap) {
      runtimeMap = {}
      for (const [id, st] of this.states.entries()) {
        runtimeMap[id] = { network: { verifiedExitIp: st.verifiedExitIp } }
      }
    }
    const ipUsage = account
      ? getAccountIpUsage(account, accounts, proxies, runtimeMap)
      : { count: 0, accountNames: [] as string[] }
    return {
      accountId,
      liveState: state.liveState,
      isAttached: this.attachedViews.has(accountId),
      isWarm: Boolean(managed && !managed.view.webContents.isDestroyed()),
      url: state.url,
      sessionTitle: state.sessionTitle,
      adapterHealthy: state.adapterHealthy,
      adapterWarning: state.adapterWarning,
      activeTaskId: state.activeTaskId,
      queuedCount: state.queuedCount,
      network: {
        accountId,
        partition: getAccountPartition(accountId),
        proxySlotId: account?.proxySlotId ?? null,
        proxyPoolId: effectivePoolId,
        proxyPoolName: effectivePoolName,
        proxyStatus: state.proxyStatus,
        nodeUnreachable: state.nodeUnreachable,
        pageLoadError: state.pageLoadError,
        proxyProtocol: state.proxyProtocol ?? slot?.protocol ?? slot?.scheme,
        coreTunnelActive: state.coreTunnelActive ?? Boolean(slot?.coreManaged),
        localBridgeUrl: state.localBridgeUrl,
        relayActive: state.relayActive,
        relayEndpoint: state.relayEndpoint,
        outboundInterface: state.outboundInterface,
        tunBypassIssue: state.tunBypassIssue,
        verifiedExitIp: state.verifiedExitIp ?? account?.lastVerifiedExitIp,
        verifiedCountry: state.verifiedCountry ?? account?.lastVerifiedCountry,
        ipSharedAccountCount: ipUsage.count,
        ipSharedAccountNames: ipUsage.accountNames,
        cnLeakStatus: state.cnLeakStatus ?? slot?.lastCnLeakStatus,
        igCountryCode: state.igCountryCode ?? slot?.lastIgCountryCode,
        latencyMs: state.latencyMs ?? account?.lastLatencyMs,
        webrtcPolicy: 'disable_non_proxied_udp',
        quicDisabled: true,
        remoteDnsEnforced: true,
        cdpFingerprintApplied: state.cdpFingerprintApplied,
        bridgeInjected: state.bridgeInjected,
        lastError: state.lastError,
        checkedAt: state.checkedAt
      }
    }
  }

  getRuntimeStatus(): RuntimeStatusSnapshot {
    const accounts = this.store.listAccounts()
    const proxies = this.store.listProxySlots()
    const settings = this.store.getSettings()
    const runtimeMap: Record<string, { network: { verifiedExitIp?: string } }> = {}
    for (const [id, st] of this.states.entries()) {
      runtimeMap[id] = { network: { verifiedExitIp: st.verifiedExitIp } }
    }

    const accountSnapshots: Record<string, AccountRuntimeSnapshot> = {}
    let teamAccounts = 0
    let standaloneAccounts = 0
    for (const account of accounts) {
      if (isTeamAccount(account)) teamAccounts += 1
      else standaloneAccounts += 1
      accountSnapshots[account.id] = this.getAccountRuntimeSnapshot(account.id, {
        accounts,
        proxies,
        runtimeMap
      })
    }

    const proxiesQuarantined = proxies.filter((p) => p.status === 'quarantined').length
    const proxiesHealthy = proxies.filter(
      (p) => p.status === 'available' || p.status === 'assigned'
    ).length

    return {
      totalAccounts: accounts.length,
      teamAccounts,
      standaloneAccounts,
      activeViews: this.views.size,
      warmPoolSize: settings.isolation.warmPoolSize,
      proxiesTotal: proxies.length,
      proxiesHealthy,
      proxiesQuarantined,
      mcpRunning: false,
      mcpPort: settings.mcp.port,
      mcpPendingApprovals: 0,
      directExitIp: this.lastDirectExitIp,
      accounts: accountSnapshots
    }
  }

  getAccountWebContents(accountId: string): WebContentsLike | undefined {
    const managed = this.views.get(accountId)
    if (!managed || managed.view.webContents.isDestroyed()) return undefined
    return managed.view.webContents
  }

  updateLiveState(
    accountId: string,
    patch: {
      liveState?: AccountLiveState
      sessionTitle?: string
      url?: string
      adapterHealthy?: boolean
      adapterWarning?: string
      activeTaskId?: string | undefined
      queuedCount?: number
    }
  ): void {
    const state = this.getOrCreateState(accountId)
    // The team bridge also runs in Chromium's error page and would report it as an idle session.
    if (patch.liveState !== undefined && !state.pageLoadError) state.liveState = patch.liveState
    if (patch.sessionTitle !== undefined) state.sessionTitle = patch.sessionTitle
    if (patch.url !== undefined) state.url = patch.url
    if (patch.adapterHealthy !== undefined) {
      state.adapterHealthy = patch.adapterHealthy
      if (patch.adapterHealthy && patch.adapterWarning === undefined) {
        state.adapterWarning = undefined
      }
    }
    if ('adapterWarning' in patch) state.adapterWarning = patch.adapterWarning
    if ('activeTaskId' in patch) state.activeTaskId = patch.activeTaskId
    if (patch.queuedCount !== undefined) state.queuedCount = patch.queuedCount
    this.emitRuntimeUpdated()
  }

  /**
   * Periodically recover accounts whose core tunnel lost its bound NIC (Wi-Fi <-> Ethernet) or was
   * rebuilt on another port, and keep the host-TUN bypass warning current when TUN is toggled later.
   */
  startNetworkMonitor(intervalMs = NETWORK_MONITOR_INTERVAL_MS): void {
    if (this.networkMonitor) return
    this.networkMonitor = setInterval(() => {
      void this.checkNetworkRoutes()
      void this.checkNodeHealth()
    }, intervalMs)
    this.networkMonitor.unref?.()
  }

  async checkNetworkRoutes(): Promise<void> {
    if (this.networkCheckRunning || this.views.size === 0) return
    this.networkCheckRunning = true
    try {
      let issuesChanged = false
      for (const managed of Array.from(this.views.values())) {
        const { accountId } = managed
        if (this.views.get(accountId) !== managed || this.preparing.has(accountId)) continue
        const stale = this.getStaleCoreRoute(managed)
        if (stale === 'nic_lost') {
          // Give the replacement NIC one more interval to finish DHCP/route setup before re-verifying.
          managed.nicLostChecks += 1
          if (managed.nicLostChecks < 2) continue
        } else {
          managed.nicLostChecks = 0
        }
        if (stale) {
          await this.reconnectAccountRoute(managed).catch((err) => {
            console.warn(`[MuseIsle] Failed to reconnect account route ${accountId}:`, err)
          })
        } else if (this.refreshTunBypassIssue(accountId)) {
          issuesChanged = true
        }
      }
      if (issuesChanged) this.emitRuntimeUpdated()
    } finally {
      this.networkCheckRunning = false
    }
  }

  /**
   * Detect nodes that stop answering while an account is open (the core process stays up, so no crash event
   * fires). The account keeps pointing at its node, so nothing leaks; it is only moved once another node of
   * the pool has proved reachable, which also keeps bindings intact when the host itself is offline.
   */
  async checkNodeHealth(): Promise<void> {
    if (this.healthCheckRunning || this.disposed) return
    const now = Date.now()
    const groups = new Map<string, ManagedAccountView[]>()
    for (const managed of this.views.values()) {
      if (!this.canCheckNodeHealth(managed)) continue
      const key = `${managed.proxySlotId}|${managed.upstreamProxyUrl}`
      groups.set(key, [...(groups.get(key) ?? []), managed])
    }
    const due = Array.from(groups.values()).filter((g) => g.some((m) => m.nextHealthCheckAt <= now))
    if (due.length === 0) return

    this.healthCheckRunning = true
    try {
      await Promise.all(due.map((group) => this.checkNodeGroupHealth(group)))
    } finally {
      this.healthCheckRunning = false
    }
  }

  /** Reconnect open accounts after a subscription refresh replaced the credentials of their node. */
  async handleSlotCredentialsUpdated(slotIds: readonly string[]): Promise<void> {
    if (slotIds.length === 0) return
    const changed = new Set(slotIds)
    for (const account of this.store.listAccounts()) {
      if (!account.proxySlotId || !changed.has(account.proxySlotId)) continue
      const managed = this.views.get(account.id)
      if (!managed || managed.view.webContents.isDestroyed()) {
        this.clearBlockedState(account.id)
        continue
      }
      managed.proxyConfigKey = ''
      await this.reconnectAccountRoute(managed).catch((err) => {
        console.warn(`[MuseIsle] Failed to reconnect ${account.id} after credential update:`, err)
      })
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true
    if (this.networkMonitor) {
      clearInterval(this.networkMonitor)
      this.networkMonitor = undefined
    }
    this.detachAllFromWindow()
    const ids = Array.from(this.views.keys())
    for (const id of ids) {
      await this.destroyAccountView(id)
    }
    await this.bridgeManager.closeAll()
    await this.coreManager?.closeAll().catch(() => undefined)
  }

  // ---------------------------------------------------------------------------
  // Internal preparation, Fail-Closed proxy enforcement, and warm-pool LRU
  // ---------------------------------------------------------------------------

  private resolveAutoFailoverPolicy(
    account: MuseAccount,
    currentSlot?: ProxySlot
  ): { enabled: boolean; poolId?: string; poolName?: string } {
    const rawPoolId = account.proxyPoolId ?? currentSlot?.poolId
    if (!rawPoolId) {
      return { enabled: false }
    }
    const poolId = normalizeSlotPoolId(rawPoolId)
    const pool = this.store.getProxyPool(poolId)
    const enabled =
      account.autoFailoverInPool !== undefined
        ? Boolean(account.autoFailoverInPool)
        : Boolean(pool?.autoFailover)
    return {
      enabled,
      poolId,
      poolName: pool?.name ?? poolId
    }
  }

  private async prepareAccountView(
    account: MuseAccount,
    loadMuse: boolean,
    failoverCtx?: FailoverContext
  ): Promise<AccountRuntimeSnapshot> {
    const inflight = this.preparing.get(account.id)
    if (inflight) return inflight

    const run = this.doPrepareAccountView(account, loadMuse, failoverCtx).finally(() => {
      this.preparing.delete(account.id)
    })
    this.preparing.set(account.id, run)
    return run
  }

  private async doPrepareAccountView(
    account: MuseAccount,
    loadMuse: boolean,
    failoverCtx?: FailoverContext
  ): Promise<AccountRuntimeSnapshot> {
    const partition = getAccountPartition(account.id)
    const ses = this.deps.fromPartition(partition)
    const state = this.getOrCreateState(account.id, account)
    const wantBridge = canInjectMuseBridge(account)
    const initialFingerprint = account.fingerprint
    const originalBinding = {
      proxySlotId: account.proxySlotId,
      proxyPoolId: account.proxyPoolId,
      fingerprint: account.fingerprint
    }

    // Ensure session header & permission guards are installed for this account.
    installSessionHeaderGuard(
      ses,
      account.fingerprint,
      this.buildPermissionGuardOptions(account.id)
    )

    // Recreate view if missing, destroyed, or if preload injection policy changed (team <-> standalone).
    let managed = this.views.get(account.id)
    if (
      managed &&
      (managed.view.webContents.isDestroyed() || managed.bridgeInjected !== wantBridge)
    ) {
      await this.destroyAccountView(account.id)
      managed = undefined
    }

    // Check quarantine / banned health BEFORE allowing any network traffic.
    if (account.health === 'quarantined' || account.health === 'banned') {
      const reason = account.quarantinedReason ?? `Account status is ${account.health}`
      await this.applyFailClosedProxy(ses, account.id, reason)
      this.emitIsolationAlert({
        severity: 'critical',
        accountId: account.id,
        code: 'account_quarantined',
        message: reason,
        timestamp: Date.now()
      })
      return this.getAccountRuntimeSnapshot(account.id)
    }

    const settings = this.store.getSettings()
    const enforceCnLeak = providerEnforcesCnLeakBlock(account)
    const triedSlotIds = new Set<string>(failoverCtx?.excludeSlotIds ?? [])
    let switchedFromLabel = failoverCtx?.failoverFromLabel
    let failoverReason = failoverCtx?.failoverReason
    let failoverAttempt = 0
    let assignedSlot = account.proxySlotId
      ? this.store.getProxySlot(account.proxySlotId)
      : undefined

    // Pool-bound auto-pick when no slot is currently assigned, or when recovering from a crashed slot.
    if (!account.proxySlotId && account.proxyPoolId) {
      const policy = this.resolveAutoFailoverPolicy(account, assignedSlot)
      const picked = await this.store
        .assignBestSlotFromPool(account.id, account.proxyPoolId, {
          excludeSlotIds: triedSlotIds,
          excludeCnLeaked: Boolean(
            enforceCnLeak && (settings.isolation.blockCnLeakedProxy || policy.enabled)
          ),
          preservePoolBinding: true
        })
        .catch(() => null)
      if (picked) {
        account = picked.account
        assignedSlot = picked.slot
        this.onAccountUpdated?.(account)
      }
    } else if (account.proxySlotId && triedSlotIds.has(account.proxySlotId)) {
      const policy = this.resolveAutoFailoverPolicy(account, assignedSlot)
      if (policy.enabled && policy.poolId) {
        const picked = await this.store
          .assignBestSlotFromPool(account.id, policy.poolId, {
            excludeSlotIds: triedSlotIds,
            excludeCnLeaked: enforceCnLeak,
            preservePoolBinding: Boolean(account.proxyPoolId)
          })
          .catch(() => null)
        if (!picked) {
          const reason = enforceCnLeak
            ? `同代理池「${policy.poolName ?? policy.poolId}」内暂无可用的未送中备用节点（已维持 Fail-Closed 断网保护）`
            : `同代理池「${policy.poolName ?? policy.poolId}」内暂无可用的备用节点（已维持 Fail-Closed 断网保护）`
          await this.applyFailClosedProxy(ses, account.id, reason)
          return this.getAccountRuntimeSnapshot(account.id)
        }
        if (!switchedFromLabel) {
          switchedFromLabel =
            assignedSlot?.label ||
            (assignedSlot ? `${assignedSlot.host}:${assignedSlot.port}` : account.proxySlotId)
        }
        failoverAttempt = 1
        account = picked.account
        assignedSlot = picked.slot
        this.onAccountUpdated?.(account)
      }
    }

    let proxyConfigKey = buildManagedProxyKey(account, assignedSlot, settings.isolation)
    const assignedSlotHealthy =
      !account.proxySlotId ||
      (assignedSlot !== undefined &&
        assignedSlot.status !== 'quarantined' &&
        assignedSlot.status !== 'error')

    // Fast-path: reuse already-verified warm view without resetting proxy,
    // dropping active connections, or re-probing egress on every UI re-activation.
    if (
      managed &&
      (!failoverCtx?.excludeSlotIds || failoverCtx.excludeSlotIds.size === 0) &&
      !managed.view.webContents.isDestroyed() &&
      managed.bridgeInjected === wantBridge &&
      managed.proxyReady &&
      managed.proxyConfigKey === proxyConfigKey &&
      !this.getStaleCoreRoute(managed) &&
      assignedSlotHealthy &&
      state.proxyStatus !== 'blocked_fail_closed' &&
      state.proxyStatus !== 'error' &&
      state.liveState !== 'blocked'
    ) {
      managed.lastActiveAt = Date.now()
      if (state.nodeUnreachable) {
        // The user came back to a dead node: re-check (and fail over, if enabled) without waiting.
        managed.nextHealthCheckAt = 0
        managed.nextFailoverAt = 0
      }
      this.syncAttachedViews()
      if (loadMuse && !managed.loadedEntryUrl && !managed.view.webContents.isDestroyed()) {
        const entryUrl = getAccountEntryUrl(account)
        managed.loadedEntryUrl = true
        try {
          await managed.view.webContents.loadURL(entryUrl)
          if (!managed.view.webContents.isDestroyed()) {
            state.url = managed.view.webContents.getURL() || entryUrl
          }
          if (state.liveState === 'connecting') {
            state.liveState = 'idle'
          }
        } catch (err) {
          const errCode = (err as { errno?: number } | null)?.errno
          const errMessage = err instanceof Error ? err.message : String(err)
          if (errCode !== -3 && !errMessage.includes('ERR_ABORTED')) {
            this.recordPageLoadError(account.id, errMessage)
          }
        }
      } else if (state.liveState === 'connecting') {
        state.liveState = 'idle'
      }
      return this.getAccountRuntimeSnapshot(account.id)
    }

    // Step 1: Lock partition into BLOCKING_PROXY_RULE until proxy + egress verification succeed.
    const pageHadFailed = Boolean(state.pageLoadError)
    state.liveState = 'connecting'
    state.checkedAt = Date.now()
    state.pageLoadError = undefined
    if (state.proxyStatus === 'connected') state.proxyStatus = 'standby'
    this.emitRuntimeUpdated()
    if (!allowsDirectEgress(account)) {
      await ses.setProxy({
        mode: 'fixed_servers',
        proxyRules: BLOCKING_PROXY_RULE,
        proxyBypassRules: ''
      })
      await ses.closeAllConnections().catch(() => undefined)
    }

    // Step 2 & 3: Resolve assigned proxy slot & verify egress / CN-leak, with optional bounded pool auto-failover.
    let releaseSlotLease: () => void = () => undefined
    let proxyUrl: string | undefined
    let relayProxyUrl: string | undefined
    let isManagedCoreTunnel = false
    let outboundInterface: string | undefined
    let tunBypassUnavailable: ResolvedSlotTransport['tunBypassUnavailable']
    let proxyProtocol: ProxyProtocol | undefined = assignedSlot?.protocol ?? assignedSlot?.scheme
    let activeFailoverPolicy = this.resolveAutoFailoverPolicy(account, assignedSlot)

    const trySwitchToNextPoolSlot = async (
      failureReason: string,
      failedSlot: ProxySlot | undefined,
      stopFailedTunnel: boolean
    ): Promise<boolean> => {
      const policy = this.resolveAutoFailoverPolicy(account, failedSlot)
      if (!policy.enabled || !policy.poolId || failoverAttempt >= MAX_POOL_FAILOVER_ATTEMPTS) {
        return false
      }
      const failedSlotId = account.proxySlotId
      releaseSlotLease()
      releaseSlotLease = () => undefined
      if (stopFailedTunnel && failedSlotId) {
        await this.stopSlotTunnelIfUnused(failedSlotId, account.id)
      }
      const next = await this.store
        .assignBestSlotFromPool(account.id, policy.poolId, {
          excludeSlotIds: triedSlotIds,
          excludeCnLeaked: enforceCnLeak,
          preservePoolBinding: Boolean(account.proxyPoolId)
        })
        .catch(() => null)
      if (!next) {
        return false
      }
      if (!switchedFromLabel) {
        switchedFromLabel =
          failedSlot?.label ||
          (failedSlot ? `${failedSlot.host}:${failedSlot.port}` : (failedSlotId ?? '原节点'))
      }
      if (!failoverReason) {
        failoverReason = failureReason
      }
      failoverAttempt += 1
      account = next.account
      assignedSlot = next.slot
      proxyConfigKey = buildManagedProxyKey(account, assignedSlot, settings.isolation)
      proxyProtocol = assignedSlot.protocol ?? assignedSlot.scheme
      activeFailoverPolicy = policy
      this.onAccountUpdated?.(account)
      return true
    }

    // No node of the pool worked (or the host is offline): keep the account on the node it had before.
    const restoreOriginalBinding = async (): Promise<void> => {
      if (failoverAttempt === 0 || account.proxySlotId === originalBinding.proxySlotId) return
      const restored = await this.store
        .restoreAccountProxyBinding(account.id, originalBinding)
        .catch(() => undefined)
      if (!restored) return
      account = restored
      this.onAccountUpdated?.(restored)
    }

    try {
      while (true) {
        releaseSlotLease()
        releaseSlotLease = this.acquireSlotLease(account.proxySlotId)
        if (account.proxySlotId) {
          triedSlotIds.add(account.proxySlotId)
        }
        const currentSlot = account.proxySlotId
          ? this.store.getProxySlot(account.proxySlotId)
          : undefined
        assignedSlot = currentSlot
        activeFailoverPolicy = this.resolveAutoFailoverPolicy(account, currentSlot)
        proxyUrl = undefined
        relayProxyUrl = undefined
        isManagedCoreTunnel = false
        outboundInterface = undefined
        tunBypassUnavailable = undefined
        proxyProtocol = currentSlot?.protocol ?? currentSlot?.scheme

        try {
          const resolved = await this.resolveAccountProxyTarget(account, settings.isolation)
          proxyUrl = resolved.proxyUrl
          relayProxyUrl = resolved.relayProxyUrl
          isManagedCoreTunnel = resolved.isManagedCoreTunnel
          outboundInterface = resolved.outboundInterface
          tunBypassUnavailable = resolved.tunBypassUnavailable
          proxyProtocol = resolved.protocol ?? proxyProtocol
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err)
          await this.recordSlotFailure(account.proxySlotId, message)
          if (
            await trySwitchToNextPoolSlot(message, currentSlot, Boolean(currentSlot?.coreManaged))
          ) {
            continue
          }
          const finalMessage =
            failoverAttempt > 0
              ? `已尝试自动切换同池 ${failoverAttempt} 个备用节点仍失败（已触发 Fail-Closed）：${message}`
              : message
          await this.applyFailClosedProxy(ses, account.id, finalMessage)
          await restoreOriginalBinding()
          this.emitIsolationAlert({
            severity: 'critical',
            accountId: account.id,
            code: 'proxy_fail_closed',
            message: finalMessage,
            timestamp: Date.now()
          })
          return this.getAccountRuntimeSnapshot(account.id)
        }

        if (!allowsDirectEgress(account) && !proxyUrl) {
          const message = account.proxyPoolId
            ? '所绑定的代理池内暂无可用健康节点（已触发 Fail-Closed 断网保护，不会改走本机网络）'
            : '已开启严格防连坐模式，但还没有绑定节点，请先选择节点'
          await this.applyFailClosedProxy(ses, account.id, message)
          this.emitIsolationAlert({
            severity: 'critical',
            accountId: account.id,
            code: 'proxy_fail_closed',
            message,
            timestamp: Date.now()
          })
          return this.getAccountRuntimeSnapshot(account.id)
        }

        // Step 3: Pre-launch egress, CN-leak ("送中"), & exit-IP collision verification.
        const isFailoverAttempt = failoverAttempt > 0 || Boolean(switchedFromLabel)
        const shouldVerifyEgress =
          Boolean(proxyUrl) &&
          (settings.isolation.preLaunchProxyCheck ||
            settings.isolation.enforceExitIpCheck ||
            (enforceCnLeak && settings.isolation.blockCnLeakedProxy) ||
            isFailoverAttempt)

        if (proxyUrl && shouldVerifyEgress) {
          const checkCnLeak = Boolean(
            enforceCnLeak && (settings.isolation.blockCnLeakedProxy || isFailoverAttempt)
          )
          const blockCnLeakedProxy = Boolean(
            enforceCnLeak && (settings.isolation.blockCnLeakedProxy || isFailoverAttempt)
          )
          const verification = await this.verifyEgressFn({
            account,
            proxyUrl,
            relayProxyUrl,
            isManagedCoreTunnel,
            checkCnLeak,
            blockCnLeakedProxy,
            otherAccounts: this.store.listAccounts(),
            enforceExitIpCheck: settings.isolation.enforceExitIpCheck,
            blockDirectIpMatch: Boolean(settings.isolation.blockDirectIpMatch),
            maxAccountsPerProxy: settings.isolation.maxAccountsPerProxy,
            // With other nodes to try, do not wait out every probe target of a dead one.
            ...(activeFailoverPolicy.enabled ? { probeOptions: { failFast: true } } : {})
          })
          if (verification.directExitIp) {
            this.lastDirectExitIp = verification.directExitIp
          }
          if (!verification.ok) {
            const nodeFailed = !verification.probe?.ok && !verification.cnLeakBlocked
            const error = verification.error ?? 'Pre-launch proxy egress check failed'
            const reason = nodeFailed ? describeNodeError(error) : error
            if (account.proxySlotId && verification.probe?.cnLeakStatus) {
              await this.store
                .updateProxySlot(account.proxySlotId, {
                  lastExitIp: verification.probe.exitIp,
                  lastCountry: verification.probe.country,
                  lastLatencyMs: verification.probe.latencyMs,
                  lastCheckedAt: verification.probe.checkedAt,
                  lastCnLeakStatus: verification.probe.cnLeakStatus,
                  lastIgCountryCode: verification.probe.igCountryCode,
                  lastCnLeakError: verification.probe.cnLeakError,
                  lastCnLeakCheckedAt: verification.probe.checkedAt
                })
                .catch(() => undefined)
            }
            if (nodeFailed) {
              await this.recordSlotFailure(account.proxySlotId, error)
            }
            if (await trySwitchToNextPoolSlot(reason, currentSlot, isManagedCoreTunnel)) {
              continue
            }
            const finalReason =
              failoverAttempt > 0
                ? `已尝试自动切换同池 ${failoverAttempt} 个备用节点仍未通过校验（已触发 Fail-Closed）：${reason}`
                : reason
            await this.applyFailClosedProxy(ses, account.id, finalReason)
            if (managed) {
              managed.proxyReady = false
            }
            releaseSlotLease()
            releaseSlotLease = () => undefined
            if (isManagedCoreTunnel && account.proxySlotId) {
              await this.stopSlotTunnelIfUnused(account.proxySlotId, account.id)
            }
            await restoreOriginalBinding()
            const alertCode: IsolationAlertEvent['code'] = verification.cnLeakBlocked
              ? 'cn_leak_blocked'
              : verification.collision.reason === 'matches_direct_ip'
                ? 'direct_ip_leak_blocked'
                : verification.collision.reason === 'collides_with_account'
                  ? 'exit_ip_collision'
                  : 'proxy_fail_closed'
            this.emitIsolationAlert({
              severity: 'critical',
              accountId: account.id,
              code: alertCode,
              message: finalReason,
              detail: {
                exitIp: verification.collision.exitIp,
                directExitIp: verification.collision.directExitIp,
                collidingAccountId: verification.collision.collidingAccountId,
                igCountryCode: verification.probe?.igCountryCode
              },
              timestamp: Date.now()
            })
            return this.getAccountRuntimeSnapshot(account.id)
          }

          if (verification.probe) {
            state.verifiedExitIp = verification.probe.exitIp
            state.verifiedCountry = verification.probe.country
            if (verification.probe.cnLeakStatus) {
              state.cnLeakStatus = verification.probe.cnLeakStatus
              state.igCountryCode = verification.probe.igCountryCode
            }
            state.latencyMs = verification.probe.latencyMs
            state.checkedAt = verification.probe.checkedAt
            const updatedAccount = await this.store
              .updateAccount(account.id, {
                lastVerifiedExitIp: verification.probe.exitIp ?? null,
                lastVerifiedCountry: verification.probe.country ?? null,
                lastLatencyMs: verification.probe.latencyMs,
                lastVerifiedAt: verification.probe.checkedAt
              })
              .catch(() => undefined)
            if (account.proxySlotId) {
              await this.store
                .updateProxySlot(account.proxySlotId, {
                  lastExitIp: verification.probe.exitIp,
                  lastCountry: verification.probe.country,
                  lastLatencyMs: verification.probe.latencyMs,
                  lastCheckedAt: verification.probe.checkedAt,
                  ...(verification.probe.cnLeakStatus
                    ? {
                        lastCnLeakStatus: verification.probe.cnLeakStatus,
                        lastIgCountryCode: verification.probe.igCountryCode,
                        lastCnLeakError: verification.probe.cnLeakError,
                        lastCnLeakCheckedAt: verification.probe.checkedAt
                      }
                    : {}),
                  lastError: undefined
                })
                .catch(() => undefined)
            }
            if (updatedAccount) {
              account = updatedAccount
              this.onAccountUpdated?.(updatedAccount)
            }
          }
        }

        // Reconcile fingerprint headers / warm view if geo changed via failover or egress probe.
        const geoChanged =
          initialFingerprint.timezone !== account.fingerprint.timezone ||
          initialFingerprint.locale !== account.fingerprint.locale ||
          initialFingerprint.acceptLanguage !== account.fingerprint.acceptLanguage
        if (geoChanged) {
          installSessionHeaderGuard(
            ses,
            account.fingerprint,
            this.buildPermissionGuardOptions(account.id)
          )
          if (managed) {
            await this.destroyAccountView(account.id, { preserveCoreTunnel: true }).catch(
              () => undefined
            )
            managed = undefined
          }
        }

        break
      }

      if (switchedFromLabel && assignedSlot) {
        const nextLabel = assignedSlot.label || `${assignedSlot.host}:${assignedSlot.port}`
        const enforceCnLeakCopy = providerEnforcesCnLeakBlock(account)
        this.emitIsolationAlert({
          severity: 'warning',
          accountId: account.id,
          code: 'proxy_failover_switched',
          message: enforceCnLeakCopy
            ? `原节点「${switchedFromLabel}」不可用或送中，已自动切换至同代理池「${activeFailoverPolicy.poolName ?? activeFailoverPolicy.poolId ?? '默认代理池'}」的未送中节点「${nextLabel}」`
            : `原节点「${switchedFromLabel}」不可用，已自动切换至同代理池「${activeFailoverPolicy.poolName ?? activeFailoverPolicy.poolId ?? '默认代理池'}」的可用节点「${nextLabel}」`,
          detail: {
            fromSlotLabel: switchedFromLabel,
            toSlotId: assignedSlot.id,
            toSlotLabel: nextLabel,
            poolId: activeFailoverPolicy.poolId,
            attempts: failoverAttempt,
            reason: failoverReason
          },
          timestamp: Date.now()
        })
      }

      // Step 4: Start per-account loopback proxy bridge (or set direct mode if explicitly allowed).
      if (proxyUrl) {
        try {
          const localBridgeUrl = await this.bridgeManager.start(account.id, proxyUrl, {
            relayProxyUrl,
            onBridgeError: (failedAccountId, err) => {
              void this.handleBridgeCrash(failedAccountId, err)
            }
          })
          await ses.setProxy({
            mode: 'fixed_servers',
            proxyRules: localBridgeUrl,
            proxyBypassRules: ''
          })
          const effectiveRelay = isManagedCoreTunnel
            ? settings.isolation.chainCoreThroughRelay && settings.isolation.relayProxyEnabled
              ? settings.isolation.relayProxyUrl?.trim() || undefined
              : undefined
            : resolveChainedRelayUrl(proxyUrl, relayProxyUrl)
          state.proxyStatus = 'connected'
          state.nodeUnreachable = undefined
          state.proxyProtocol = proxyProtocol
          state.coreTunnelActive = isManagedCoreTunnel
          state.localBridgeUrl = localBridgeUrl
          state.relayActive = Boolean(effectiveRelay)
          state.relayEndpoint = effectiveRelay ? sanitizeProxyEndpoint(effectiveRelay) : undefined
          state.outboundInterface = outboundInterface
          state.tunBypassUnavailable = tunBypassUnavailable
          state.lastError = undefined
        } catch (err) {
          const message = `Failed to start local proxy bridge: ${err instanceof Error ? err.message : String(err)}`
          await this.applyFailClosedProxy(ses, account.id, message)
          if (managed) {
            managed.proxyReady = false
          }
          releaseSlotLease()
          releaseSlotLease = () => undefined
          if (isManagedCoreTunnel && account.proxySlotId) {
            await this.stopSlotTunnelIfUnused(account.proxySlotId, account.id)
          }
          this.emitIsolationAlert({
            severity: 'critical',
            accountId: account.id,
            code: 'proxy_fail_closed',
            message,
            timestamp: Date.now()
          })
          return this.getAccountRuntimeSnapshot(account.id)
        }
      } else {
        // Only reachable when `allowsDirectEgress(account)`.
        await this.bridgeManager.stop(account.id).catch(() => undefined)
        await ses.setProxy({ mode: 'direct' })
        state.proxyStatus = 'direct'
        state.nodeUnreachable = undefined
        state.proxyProtocol = undefined
        state.coreTunnelActive = false
        state.localBridgeUrl = undefined
        state.relayActive = false
        state.relayEndpoint = undefined
        this.clearOutboundRouteState(state)
        state.lastError = undefined
      }
      this.refreshTunBypassIssue(account.id)

      // Step 5: Create WebContentsView with strict VisibilityGuard preload gating.
      if (!managed) {
        const preloadPath = wantBridge ? this.teamPreloadPath : undefined
        const view = this.deps.createView({
          account,
          partition,
          preloadPath
        })

        // Disable non-proxied WebRTC UDP to prevent local LAN/WAN IP leaks.
        view.webContents.setWebRTCIPHandlingPolicy?.('disable_non_proxied_udp')

        // Confine platform & OAuth popups strictly to this account's partition & latest fingerprint.
        attachOAuthPopupGuard(view.webContents, {
          partition,
          provider: resolveAccountProvider(account),
          fingerprint: account.fingerprint,
          getFingerprint: () =>
            this.store.getAccount(account.id)?.fingerprint ?? account.fingerprint,
          openExternal: this.deps.openExternal
        })

        // Electron 35 WebContentsView has no committed renderer frame until an initial document loads.
        // Bootstrapping local `about:blank` (zero network traffic) before CDP attach prevents
        // `debugger.sendCommand('Page.enable')` from hanging indefinitely.
        if (!view.webContents.isDestroyed()) {
          await view.webContents.loadURL('about:blank').catch(() => undefined)
        }

        // Apply frozen CDP fingerprint (timezone, locale, UA + Client Hints, deterministic micro-noise).
        const fpRes = await applyFingerprintViaCdp(view.webContents, account.fingerprint)

        managed = {
          accountId: account.id,
          partition,
          view,
          session: ses,
          bridgeInjected: wantBridge,
          cdpFingerprintApplied: fpRes.applied,
          proxyReady: true,
          proxyConfigKey,
          proxySlotId: account.proxySlotId ?? undefined,
          coreTunnelUrl: isManagedCoreTunnel ? proxyUrl : undefined,
          upstreamProxyUrl: proxyUrl,
          upstreamRelayUrl: relayProxyUrl,
          nicLostChecks: 0,
          healthFailures: 0,
          nextHealthCheckAt: Date.now() + NODE_HEALTH_INTERVAL_MS,
          nextFailoverAt: 0,
          failoverBackoffMs: NODE_FAILOVER_BACKOFF_MS,
          loadedEntryUrl: false,
          lastActiveAt: Date.now()
        }
        this.views.set(account.id, managed)
        state.bridgeInjected = wantBridge
        state.cdpFingerprintApplied = fpRes.applied

        this.wireWebContentsEvents(account.id, view.webContents, wantBridge)
      } else {
        managed.proxyReady = true
        managed.proxyConfigKey = proxyConfigKey
        managed.proxySlotId = account.proxySlotId ?? undefined
        managed.coreTunnelUrl = isManagedCoreTunnel ? proxyUrl : undefined
        managed.upstreamProxyUrl = proxyUrl
        managed.upstreamRelayUrl = relayProxyUrl
        managed.nicLostChecks = 0
        managed.healthFailures = 0
        managed.nextHealthCheckAt = Date.now() + NODE_HEALTH_INTERVAL_MS
        managed.nextFailoverAt = 0
        managed.failoverBackoffMs = NODE_FAILOVER_BACKOFF_MS
        managed.lastActiveAt = Date.now()
      }
    } finally {
      releaseSlotLease()
    }

    if (originalBinding.proxySlotId && originalBinding.proxySlotId !== account.proxySlotId) {
      await this.stopSlotTunnelIfUnused(originalBinding.proxySlotId, account.id)
    }

    // Attach the view immediately before awaiting `loadURL(entryUrl)` so Chromium
    // renders progressively instead of keeping the user stuck on a static placeholder.
    this.syncAttachedViews()
    this.emitRuntimeUpdated()

    // Step 6: Load the account's target platform entry URL ONLY after proxyReady + verification pass.
    if (loadMuse && !managed.loadedEntryUrl && !managed.view.webContents.isDestroyed()) {
      const entryUrl = getAccountEntryUrl(account)
      managed.loadedEntryUrl = true
      try {
        await managed.view.webContents.loadURL(entryUrl)
        if (!managed.view.webContents.isDestroyed()) {
          state.url = managed.view.webContents.getURL() || entryUrl
        }
        if (state.liveState === 'connecting') {
          state.liveState = 'idle'
        }
      } catch (err) {
        // Ignore benign ERR_ABORTED (-3) caused by normal site redirects (e.g. muse.ai -> auth.muse.ai).
        const errCode = (err as { errno?: number } | null)?.errno
        const errMessage = err instanceof Error ? err.message : String(err)
        if (errCode !== -3 && !errMessage.includes('ERR_ABORTED')) {
          this.recordPageLoadError(account.id, errMessage)
        }
      }
    } else if (pageHadFailed && managed.loadedEntryUrl && !managed.view.webContents.isDestroyed()) {
      // The route works again: replace the error page left by the previous one.
      managed.view.webContents.reload()
    } else if (state.liveState === 'connecting') {
      state.liveState = 'idle'
    }

    return this.getAccountRuntimeSnapshot(account.id)
  }

  private wireWebContentsEvents(
    accountId: string,
    webContents: WebContentsLike,
    isTeam: boolean
  ): void {
    webContents.on('did-finish-load', () => {
      if (webContents.isDestroyed()) return
      const state = this.getOrCreateState(accountId)
      state.url = webContents.getURL() || state.url
      const title = webContents.getTitle()
      if (title) state.sessionTitle = title
      if (state.liveState === 'connecting') {
        state.liveState = 'idle'
      }
      if (isTeam) {
        this.onTeamViewLoaded?.(accountId, webContents)
      }
      this.onViewLoaded?.(accountId, webContents)
      this.emitRuntimeUpdated()
    })

    const handleNavigation = (_event: unknown, nextUrl: unknown): void => {
      if (webContents.isDestroyed()) return
      const resolvedUrl =
        typeof nextUrl === 'string' && nextUrl ? nextUrl : webContents.getURL() || ''
      if (!resolvedUrl) return
      const state = this.getOrCreateState(accountId)
      state.url = resolvedUrl
      this.onViewNavigated?.(accountId, webContents, resolvedUrl)
    }

    // Not emitted for error pages, so it marks the end of an earlier load failure.
    webContents.on('did-navigate', (event: unknown, nextUrl: unknown) => {
      handleNavigation(event, nextUrl)
      const state = this.getOrCreateState(accountId)
      if (!state.pageLoadError) return
      state.pageLoadError = undefined
      state.lastError = undefined
      if (state.liveState === 'error') state.liveState = 'idle'
      this.emitRuntimeUpdated()
    })
    webContents.on('did-navigate-in-page', handleNavigation)

    webContents.on('page-title-updated', (_event: unknown, title: unknown) => {
      if (typeof title === 'string' && title.trim()) {
        const state = this.getOrCreateState(accountId)
        state.sessionTitle = title.trim()
        this.emitRuntimeUpdated()
      }
    })

    webContents.on(
      'did-fail-load',
      (
        _event: unknown,
        errorCode: unknown,
        errorDescription: unknown,
        _validatedURL: unknown,
        isMainFrame: unknown
      ) => {
        // Ignore benign aborted navigations (-3) and non-main-frame resource/iframe errors.
        if (errorCode === -3 || isMainFrame === false) return
        this.recordPageLoadError(
          accountId,
          typeof errorDescription === 'string' && errorDescription
            ? errorDescription
            : `Failed to load page (${String(errorCode)})`
        )
        this.emitRuntimeUpdated()
      }
    )

    // Restore CDP fingerprint overrides if DevTools closes or Chromium detaches the debugger
    // externally (e.g. renderer process swap), without fighting intentional teardown or crashed tabs.
    let detachRetryWindowStart = 0
    let detachRetryCount = 0

    webContents.on('devtools-closed', () => {
      detachRetryCount = 0
      void this.reapplyFingerprintForView(accountId, webContents)
    })

    webContents.debugger?.on?.('detach', (_event, reason) => {
      const managed = this.views.get(accountId)
      if (!managed || managed.view.webContents !== webContents || webContents.isDestroyed()) {
        return
      }
      managed.cdpFingerprintApplied = false
      const state = this.getOrCreateState(accountId)
      state.cdpFingerprintApplied = false
      this.emitRuntimeUpdated()

      const normalizedReason = typeof reason === 'string' ? reason.toLowerCase() : ''
      if (normalizedReason === 'target closed' || normalizedReason === 'canceled_by_user') {
        return
      }
      if (webContents.isDevToolsOpened?.()) {
        return
      }

      const now = Date.now()
      if (now - detachRetryWindowStart > 5_000) {
        detachRetryWindowStart = now
        detachRetryCount = 0
      }
      if (detachRetryCount >= 2) {
        return
      }
      detachRetryCount += 1
      setTimeout(() => {
        void this.reapplyFingerprintForView(accountId, webContents)
      }, 100 * detachRetryCount)
    })
  }

  private async reapplyFingerprintForView(
    accountId: string,
    webContents: WebContentsLike
  ): Promise<void> {
    if (this.disposed || webContents.isDestroyed()) return
    const managed = this.views.get(accountId)
    if (!managed || managed.view.webContents !== webContents) return
    const account = this.store.getAccount(accountId)
    if (!account) return
    const fpRes = await applyFingerprintViaCdp(webContents, account.fingerprint)
    if (this.views.get(accountId) !== managed || webContents.isDestroyed()) return
    managed.cdpFingerprintApplied = fpRes.applied
    const state = this.getOrCreateState(accountId)
    state.cdpFingerprintApplied = fpRes.applied
    this.emitRuntimeUpdated()
  }

  private recordPageLoadError(accountId: string, description: string): void {
    const state = this.getOrCreateState(accountId)
    if (state.liveState === 'blocked') return
    const message = /ERR_[A-Z0-9_]+/.exec(description)?.[0] ?? description
    state.liveState = 'error'
    state.lastError = message
    state.pageLoadError = { message }
    const managed = this.views.get(accountId)
    if (!managed) return
    // Check the node now. The failed page is the first miss, so one failed check confirms a dead node.
    managed.nextHealthCheckAt = 0
    managed.healthFailures = Math.max(managed.healthFailures, NODE_HEALTH_FAILURE_THRESHOLD - 1)
  }

  private async handleBridgeCrash(accountId: string, err: Error): Promise<void> {
    const partition = getAccountPartition(accountId)
    const ses = this.views.get(accountId)?.session ?? this.deps.fromPartition(partition)
    const reason = `Local proxy bridge crashed (Fail-Closed activated): ${err.message}`
    const managed = this.views.get(accountId)
    if (managed) {
      managed.proxyReady = false
    }
    await this.applyFailClosedProxy(ses, accountId, reason)
    this.emitIsolationAlert({
      severity: 'critical',
      accountId,
      code: 'proxy_fail_closed',
      message: reason,
      timestamp: Date.now()
    })
    this.emitRuntimeUpdated()
  }

  private async applyFailClosedProxy(
    ses: SessionLike,
    accountId: string,
    reason: string
  ): Promise<void> {
    try {
      await ses.setProxy({
        mode: 'fixed_servers',
        proxyRules: BLOCKING_PROXY_RULE,
        proxyBypassRules: ''
      })
    } catch {
      // Ignore proxy update errors on torn-down sessions.
    }
    try {
      await ses.closeAllConnections()
    } catch {
      // Ignore closeAllConnections errors.
    }

    const state = this.getOrCreateState(accountId)
    state.proxyStatus = 'blocked_fail_closed'
    state.nodeUnreachable = undefined
    state.pageLoadError = undefined
    state.coreTunnelActive = false
    state.localBridgeUrl = undefined
    state.relayActive = undefined
    state.relayEndpoint = undefined
    this.clearOutboundRouteState(state)
    state.liveState = 'blocked'
    state.lastError = reason
    state.checkedAt = Date.now()
  }

  private async handleCoreTunnelCrash(slotId: string, err: Error): Promise<void> {
    const crashedSlot = this.store.getProxySlot(slotId)
    const affectedAccounts = this.store.listAccounts().filter((acc) => acc.proxySlotId === slotId)
    const reason = `内置代理核心隧道异常中断（已触发 Fail-Closed 断网保护）：${err.message}`
    const failoverTargets: MuseAccount[] = []

    for (const acc of affectedAccounts) {
      const partition = getAccountPartition(acc.id)
      const ses = this.views.get(acc.id)?.session ?? this.deps.fromPartition(partition)
      const managed = this.views.get(acc.id)
      if (managed) {
        managed.proxyReady = false
      }
      await this.bridgeManager.stop(acc.id).catch(() => undefined)
      await this.applyFailClosedProxy(ses, acc.id, reason)
      this.emitIsolationAlert({
        severity: 'critical',
        accountId: acc.id,
        code: 'proxy_fail_closed',
        message: reason,
        detail: { proxySlotId: slotId },
        timestamp: Date.now()
      })
      const policy = this.resolveAutoFailoverPolicy(acc, crashedSlot)
      // Accounts that are not open pick a working node when they are next opened.
      if (policy.enabled && policy.poolId && managed && !managed.view.webContents.isDestroyed()) {
        failoverTargets.push(acc)
      }
    }
    this.emitRuntimeUpdated()

    if (failoverTargets.length > 0) {
      const crashedLabel =
        crashedSlot?.label || (crashedSlot ? `${crashedSlot.host}:${crashedSlot.port}` : slotId)
      for (const acc of failoverTargets) {
        // A launch already in flight would swallow the failover request, so let it finish first.
        await this.preparing.get(acc.id)?.catch(() => undefined)
        const latest = this.store.getAccount(acc.id)
        const managed = this.views.get(acc.id)
        if (!latest || !managed || latest.proxySlotId !== slotId) continue
        await this.prepareAccountView(latest, managed.loadedEntryUrl, {
          excludeSlotIds: new Set([slotId]),
          failoverFromLabel: crashedLabel,
          failoverReason: `隧道异常中断：${err.message}`
        }).catch(() => undefined)
      }
      this.emitRuntimeUpdated()
    }
  }

  /**
   * Detect a connected account whose bridge no longer reaches a usable core tunnel:
   * - `tunnel_replaced`: the shared slot tunnel was rebuilt on another port (e.g. a peer re-resolved the NIC).
   * - `nic_lost`: the auto-detected NIC went down while another physical NIC is available.
   * A manually specified NIC is never overridden, and with no NIC available the tunnel is left as is.
   */
  private getStaleCoreRoute(
    managed: ManagedAccountView
  ): 'tunnel_replaced' | 'nic_lost' | undefined {
    if (!managed.proxyReady || !managed.coreTunnelUrl || !managed.proxySlotId) return undefined
    if (this.customResolveProxyUrl || managed.view.webContents.isDestroyed()) return undefined
    if (this.states.get(managed.accountId)?.proxyStatus !== 'connected') return undefined
    const route = this.coreManager?.getSlotTunnelRoute(managed.proxySlotId)
    if (!route) return undefined
    if (route.localUrl !== managed.coreTunnelUrl) return 'tunnel_replaced'
    if (!route.outboundInterface || this.store.getSettings().isolation.bypassTunInterface?.trim()) {
      return undefined
    }
    const available = this.hostNetwork.listPhysicalInterfaceNames()
    return available.length > 0 && !available.includes(route.outboundInterface)
      ? 'nic_lost'
      : undefined
  }

  /** Re-resolve, re-verify and re-attach the proxy in place, keeping the page (reloaded only if it had failed). */
  private async reconnectAccountRoute(
    managed: ManagedAccountView,
    failoverCtx?: FailoverContext
  ): Promise<void> {
    const { accountId } = managed
    const account = this.store.getAccount(accountId)
    if (!account) return
    await this.prepareAccountView(account, managed.loadedEntryUrl, failoverCtx)
    this.syncAttachedViews()
    this.emitRuntimeUpdated()
  }

  private canCheckNodeHealth(managed: ManagedAccountView): boolean {
    return (
      managed.proxyReady &&
      Boolean(managed.proxySlotId && managed.upstreamProxyUrl) &&
      this.views.get(managed.accountId) === managed &&
      !managed.view.webContents.isDestroyed() &&
      !this.preparing.has(managed.accountId) &&
      this.states.get(managed.accountId)?.proxyStatus === 'connected' &&
      !this.getStaleCoreRoute(managed)
    )
  }

  /** Check the node of an open account right away, on the user's request. */
  private async checkOpenAccountNode(accountId: string): Promise<void> {
    while (this.healthCheckRunning) await sleep(50)
    const managed = this.views.get(accountId)
    if (this.disposed || !managed || !this.canCheckNodeHealth(managed)) return
    managed.healthFailures = Math.max(managed.healthFailures, NODE_HEALTH_FAILURE_THRESHOLD - 1)
    managed.nextFailoverAt = 0
    this.healthCheckRunning = true
    try {
      await this.checkNodeGroupHealth([managed])
    } finally {
      this.healthCheckRunning = false
    }
  }

  private async checkNodeGroupHealth(group: readonly ManagedAccountView[]): Promise<void> {
    const { upstreamProxyUrl, upstreamRelayUrl } = group[0]!
    const result = await this.checkNodeReachable({
      proxyUrl: upstreamProxyUrl!,
      relayProxyUrl: upstreamRelayUrl
    }).catch((err) => ({ ok: false, error: err instanceof Error ? err.message : String(err) }))

    for (const managed of group) {
      // The account may have been closed, switched or re-verified while the check was running.
      if (this.disposed || !this.canCheckNodeHealth(managed)) continue
      if (managed.upstreamProxyUrl !== upstreamProxyUrl) continue
      if (result.ok) {
        this.markNodeReachable(managed)
      } else {
        await this.handleNodeCheckFailure(managed, result.error ?? 'Proxy connection failed')
      }
    }
  }

  private markNodeReachable(managed: ManagedAccountView): void {
    managed.healthFailures = 0
    managed.nextHealthCheckAt = Date.now() + NODE_HEALTH_INTERVAL_MS
    managed.nextFailoverAt = 0
    managed.failoverBackoffMs = NODE_FAILOVER_BACKOFF_MS
    const state = this.getOrCreateState(managed.accountId)
    if (!state.nodeUnreachable) {
      if (state.pageLoadError && !state.pageLoadError.nodeOk) {
        state.pageLoadError = { ...state.pageLoadError, nodeOk: true }
        this.emitRuntimeUpdated()
      }
      return
    }
    state.nodeUnreachable = undefined
    if (state.pageLoadError) managed.view.webContents.reload()
    this.emitRuntimeUpdated()
  }

  private async handleNodeCheckFailure(managed: ManagedAccountView, error: string): Promise<void> {
    managed.healthFailures += 1
    if (managed.healthFailures < NODE_HEALTH_FAILURE_THRESHOLD) {
      managed.nextHealthCheckAt = 0
      return
    }
    managed.nextHealthCheckAt = Date.now() + NODE_HEALTH_INTERVAL_MS

    const account = this.store.getAccount(managed.accountId)
    if (!account?.proxySlotId || account.proxySlotId !== managed.proxySlotId) return
    const slot = this.store.getProxySlot(account.proxySlotId)
    const policy = this.resolveAutoFailoverPolicy(account, slot)
    const state = this.getOrCreateState(account.id)
    const firstReport = !state.nodeUnreachable
    const cause = describeNodeError(error)
    const message = `代理节点无响应：${cause}`
    const changed = state.nodeUnreachable?.message !== message
    state.nodeUnreachable = { since: state.nodeUnreachable?.since ?? Date.now(), message }
    if (changed) this.emitRuntimeUpdated()

    if (policy.enabled && policy.poolId && Date.now() >= managed.nextFailoverAt) {
      if (await this.failoverFromDeadNode(managed, account, policy.poolId, error)) return
      managed.nextFailoverAt = Date.now() + managed.failoverBackoffMs
      managed.failoverBackoffMs = Math.min(
        managed.failoverBackoffMs * 2,
        NODE_FAILOVER_BACKOFF_MAX_MS
      )
    }
    // The failover may have closed or blocked the account, which reports itself.
    if (!firstReport || !this.states.get(account.id)?.nodeUnreachable) return
    const label = slot?.label || (slot ? `${slot.host}:${slot.port}` : account.proxySlotId)
    const failoverTargetDesc = providerEnforcesCnLeakBlock(account)
      ? '可连通的未送中节点'
      : '可连通的备用节点'
    this.emitIsolationAlert({
      severity: 'warning',
      accountId: account.id,
      code: 'proxy_node_unreachable',
      message: policy.enabled
        ? `节点「${label}」无响应（${cause}），同代理池内也没有${failoverTargetDesc}，本机可能已断网。账号仍绑定原节点，不会改走本机网络，恢复后自动继续`
        : `节点「${label}」无响应：${cause}。账号不会改走本机网络，节点恢复后自动继续；也可以更换节点，或开启同池自动切换`,
      detail: { proxySlotId: account.proxySlotId, error },
      timestamp: Date.now()
    })
  }

  /**
   * Move an open account off a node that stopped answering. Candidates are checked first and the account is
   * only touched once one answers; returns false (binding and proxy unchanged) when none does.
   */
  private async failoverFromDeadNode(
    managed: ManagedAccountView,
    account: MuseAccount,
    poolId: string,
    error: string
  ): Promise<boolean> {
    const deadSlotId = account.proxySlotId!
    const isolation = this.store.getSettings().isolation
    const excluded = new Set([deadSlotId])
    const failed: Array<{ slotId: string; error: string }> = [{ slotId: deadSlotId, error }]

    for (let attempt = 0; attempt < MAX_POOL_FAILOVER_ATTEMPTS; attempt += 1) {
      const candidate = pickBestSlotInPool(this.store.listProxySlots(), poolId, {
        excludeSlotIds: excluded,
        excludeCnLeaked: providerEnforcesCnLeakBlock(account),
        maxAccountsPerProxy: isolation.maxAccountsPerProxy,
        forAccountId: account.id
      })
      if (!candidate) return false

      const check = await this.checkSlotReachable(account, candidate.id, isolation)
      if (
        this.disposed ||
        !this.canCheckNodeHealth(managed) ||
        this.store.getAccount(account.id)?.proxySlotId !== deadSlotId
      ) {
        if (check.ok) await this.stopSlotTunnelIfUnused(candidate.id, account.id)
        return true
      }
      if (!check.ok) {
        excluded.add(candidate.id)
        failed.push({ slotId: candidate.id, error: check.error ?? 'Proxy connection failed' })
        continue
      }

      // One node answers, so the others really are down rather than the host being offline.
      for (const entry of failed) await this.recordSlotFailure(entry.slotId, entry.error)
      const deadSlot = this.store.getProxySlot(deadSlotId)
      await this.reconnectAccountRoute(managed, {
        excludeSlotIds: excluded,
        failoverFromLabel:
          deadSlot?.label || (deadSlot ? `${deadSlot.host}:${deadSlot.port}` : deadSlotId),
        failoverReason: `使用途中节点无响应：${error}`
      })
      if (this.store.getAccount(account.id)?.proxySlotId !== candidate.id) {
        await this.stopSlotTunnelIfUnused(candidate.id, account.id)
      }
      return true
    }
    return false
  }

  private async checkSlotReachable(
    account: MuseAccount,
    slotId: string,
    isolation: IsolationSettings
  ): Promise<{ ok: boolean; error?: string }> {
    const releaseLease = this.acquireSlotLease(slotId)
    let result: { ok: boolean; error?: string }
    try {
      const target = await this.resolveAccountProxyTarget(
        { ...account, proxySlotId: slotId },
        isolation
      )
      result = target.proxyUrl
        ? await this.checkNodeReachable({
            proxyUrl: target.proxyUrl,
            relayProxyUrl: target.relayProxyUrl
          })
        : { ok: false, error: 'Proxy URL unavailable' }
    } catch (err) {
      result = { ok: false, error: err instanceof Error ? err.message : String(err) }
    } finally {
      releaseLease()
    }
    if (!result.ok) await this.stopSlotTunnelIfUnused(slotId, account.id)
    return result
  }

  /** Remember a connection failure so later picks try other nodes first. */
  private async recordSlotFailure(slotId: string | null, error: string): Promise<void> {
    if (!slotId) return
    await this.store
      .updateProxySlot(slotId, { lastError: error, lastCheckedAt: Date.now() })
      .catch(() => undefined)
  }

  private clearOutboundRouteState(state: AccountRuntimeState): void {
    state.outboundInterface = undefined
    state.tunBypassUnavailable = undefined
    state.tunBypassIssue = undefined
  }

  /** Recompute the host-TUN bypass warning; returns true when it changed. */
  private refreshTunBypassIssue(accountId: string): boolean {
    const state = this.getOrCreateState(accountId)
    const mayBeAffected =
      state.proxyStatus === 'connected' &&
      Boolean(state.tunBypassUnavailable || state.outboundInterface)
    const hostTun = mayBeAffected ? this.hostNetwork.detectHostTun() : undefined
    let reason: TunBypassIssueReason | undefined
    if (hostTun) {
      reason =
        state.outboundInterface?.toLowerCase() === hostTun.toLowerCase()
          ? 'interface_is_tun'
          : state.tunBypassUnavailable
    }

    if (!reason && state.proxyStatus === 'connected') this.alertedTunIssues.delete(accountId)

    const previous = state.tunBypassIssue
    if (
      previous?.reason === reason &&
      previous?.hostTunInterface === (reason ? hostTun : undefined)
    ) {
      return false
    }
    if (!reason || !hostTun) {
      state.tunBypassIssue = undefined
      return true
    }

    const message = describeTunBypassIssue(reason, hostTun)
    state.tunBypassIssue = { reason, hostTunInterface: hostTun, message }
    if (this.alertedTunIssues.get(accountId) !== reason) {
      this.alertedTunIssues.set(accountId, reason)
      this.emitIsolationAlert({
        severity: 'warning',
        accountId,
        code: 'tun_bypass_inactive',
        message,
        detail: { reason, hostTunInterface: hostTun },
        timestamp: Date.now()
      })
    }
    return true
  }

  private acquireSlotLease(slotId?: string | null): () => void {
    if (!slotId) return () => undefined
    this.activeSlotOps.set(slotId, (this.activeSlotOps.get(slotId) ?? 0) + 1)
    let released = false
    return () => {
      if (released) return
      released = true
      const next = (this.activeSlotOps.get(slotId) ?? 1) - 1
      if (next <= 0) {
        this.activeSlotOps.delete(slotId)
      } else {
        this.activeSlotOps.set(slotId, next)
      }
    }
  }

  private async stopSlotTunnelIfUnused(slotId: string, excludeAccountId?: string): Promise<void> {
    if (!this.coreManager) return
    if ((this.activeSlotOps.get(slotId) ?? 0) > 0) {
      return
    }
    for (const accountId of this.preparing.keys()) {
      if (accountId === excludeAccountId) continue
      const peer = this.store.getAccount(accountId)
      if (peer?.proxySlotId === slotId) {
        return
      }
    }
    for (const [accountId, managed] of this.views.entries()) {
      if (accountId === excludeAccountId) continue
      if (!managed.proxyReady) continue
      const peer = this.store.getAccount(accountId)
      if (managed.proxySlotId === slotId || peer?.proxySlotId === slotId) {
        return
      }
    }
    await this.coreManager.stopSlotTunnel(slotId).catch(() => undefined)
  }

  private async resolveAccountProxyTarget(
    account: MuseAccount,
    isolation: IsolationSettings
  ): Promise<{
    proxyUrl?: string
    relayProxyUrl?: string
    isManagedCoreTunnel: boolean
    outboundInterface?: string
    tunBypassUnavailable?: ResolvedSlotTransport['tunBypassUnavailable']
    protocol?: ProxyProtocol
  }> {
    const slot = account.proxySlotId ? this.store.getProxySlot(account.proxySlotId) : undefined
    if (this.customResolveProxyUrl) {
      const proxyUrl = await this.customResolveProxyUrl(account, slot)
      const relayProxyUrl = proxyUrl ? resolveConfiguredRelayProxy(isolation) : undefined
      return {
        proxyUrl,
        relayProxyUrl,
        isManagedCoreTunnel: Boolean(slot?.coreManaged),
        protocol: slot?.protocol ?? slot?.scheme
      }
    }

    if (!account.proxySlotId) {
      return { proxyUrl: undefined, relayProxyUrl: undefined, isManagedCoreTunnel: false }
    }
    if (!slot) {
      throw new Error(`Assigned proxy slot not found: ${account.proxySlotId}`)
    }
    if (slot.status === 'quarantined') {
      throw new Error(`Assigned proxy slot ${slot.id} is quarantined and blocked from use`)
    }
    if (slot.status === 'error') {
      throw new Error(`Assigned proxy slot ${slot.id} is in error state`)
    }

    const resolved = await resolveSlotForRuntime({
      slot,
      secretStore: this.secretStore,
      coreManager: this.coreManager,
      isolation,
      onTunnelError: (failedSlotId, err) => {
        void this.handleCoreTunnelCrash(failedSlotId, err)
      }
    })
    return {
      proxyUrl: resolved.proxyUrl,
      relayProxyUrl: resolved.relayProxyUrl,
      isManagedCoreTunnel: resolved.isManagedCoreTunnel,
      outboundInterface: resolved.outboundInterface,
      tunBypassUnavailable: resolved.tunBypassUnavailable,
      protocol: slot.protocol ?? slot.scheme
    }
  }

  private async evictWarmPoolIfNeeded(): Promise<void> {
    const maxWarm = Math.max(1, this.store.getSettings().isolation.warmPoolSize)
    if (this.views.size <= maxWarm) return

    const candidates: ManagedAccountView[] = []
    for (const managed of this.views.values()) {
      if (this.attachedViews.has(managed.accountId)) continue
      const account = this.store.getAccount(managed.accountId)
      if (account?.pinned) continue
      const state = this.states.get(managed.accountId)
      if (state?.activeTaskId || state?.liveState === 'streaming') continue
      candidates.push(managed)
    }

    candidates.sort((a, b) => a.lastActiveAt - b.lastActiveAt)

    let excess = this.views.size - maxWarm
    for (const victim of candidates) {
      if (excess <= 0) break
      await this.destroyAccountView(victim.accountId)
      excess -= 1
    }
  }

  private syncAttachedViews(): void {
    const win = this.hostWindow
    if (!win || win.isDestroyed()) return
    if (this.viewsHidden) {
      this.detachAllFromWindow()
      return
    }

    const desired = new Set<string>()
    if (this.splitLayout.primaryAccountId && this.views.has(this.splitLayout.primaryAccountId)) {
      desired.add(this.splitLayout.primaryAccountId)
    }
    if (
      this.splitLayout.enabled &&
      this.splitLayout.secondaryAccountId &&
      this.views.has(this.splitLayout.secondaryAccountId)
    ) {
      desired.add(this.splitLayout.secondaryAccountId)
    }

    for (const attachedId of Array.from(this.attachedViews)) {
      if (!desired.has(attachedId)) {
        const managed = this.views.get(attachedId)
        if (managed) {
          this.detachViewFromWindow(attachedId, managed.view)
        } else {
          this.attachedViews.delete(attachedId)
        }
      }
    }

    for (const targetId of desired) {
      const managed = this.views.get(targetId)
      if (!managed) continue
      if (!this.attachedViews.has(targetId)) {
        try {
          win.contentView.addChildView(managed.view)
          managed.view.setVisible?.(true)
          this.attachedViews.add(targetId)
        } catch {
          // Ignore addChildView errors if host window is closing.
        }
      }
    }

    this.applyCurrentBounds()
  }

  private applyCurrentBounds(): void {
    const primaryId = this.splitLayout.primaryAccountId
    const secondaryId = this.splitLayout.enabled ? this.splitLayout.secondaryAccountId : null

    if (primaryId && this.attachedViews.has(primaryId) && this.currentBounds.primary) {
      const primary = this.views.get(primaryId)
      primary?.view.setBounds(this.currentBounds.primary)
    }
    if (secondaryId && this.attachedViews.has(secondaryId) && this.currentBounds.secondary) {
      const secondary = this.views.get(secondaryId)
      secondary?.view.setBounds(this.currentBounds.secondary)
    }
  }

  private detachViewFromWindow(accountId: string, view: WebContentsViewLike): void {
    if (!this.attachedViews.has(accountId)) return
    this.attachedViews.delete(accountId)
    const win = this.hostWindow
    if (!win || win.isDestroyed()) return
    try {
      view.setVisible?.(false)
      win.contentView.removeChildView(view)
    } catch {
      // Ignore removeChildView errors.
    }
  }

  private detachAllFromWindow(): void {
    for (const accountId of Array.from(this.attachedViews)) {
      const managed = this.views.get(accountId)
      if (managed) {
        this.detachViewFromWindow(accountId, managed.view)
      } else {
        this.attachedViews.delete(accountId)
      }
    }
  }

  private getOrCreateState(accountId: string, account?: MuseAccount): AccountRuntimeState {
    let state = this.states.get(accountId)
    if (!state) {
      state = createInitialAccountState(account ?? this.store.getAccount(accountId))
      this.states.set(accountId, state)
    }
    return state
  }

  private emitRuntimeUpdated(): void {
    this.onRuntimeUpdated?.(this.getRuntimeStatus())
  }

  private emitIsolationAlert(alert: IsolationAlertEvent): void {
    this.onIsolationAlert?.(alert)
  }
}
