/**
 * Electron isolated runtime (`ElectronIsolatedRuntime`) implementing `AccountRuntimeProvider`.
 *
 * Enforces every anti-chain-ban and 5-layer airgap invariant:
 * - Per-account `session.fromPartition('persist:muse-' + account.id)` + WebRTC non-proxied UDP disabled.
 * - Strict Fail-Closed proxy gate (`BLOCKING_PROXY_RULE`) whenever proxy is missing, quarantined,
 *   unreadable, failing health probe, leaking direct IP, colliding, or when its bridge/tunnel crashes.
 * - Hard `VisibilityGuard` (`canInjectMuseBridge`): attaches `museTeamPreload` ONLY to `team` accounts;
 *   `standalone` accounts ALWAYS get `preload: undefined` (no collaboration scripts).
 * - Warm keep-alive pool with `pinned` / active-slot / busy-task protection and dual split-view layout.
 *
 * Responsibility: orchestrate isolated account views, delegating attachment, preparation, health monitor, quarantine, and maintenance flows
 * Features: per-account isolation, split view, Fail-Closed proxy, warm pool, multi-platform support
 * Depends on: node:path, visibilityGuard, AppStore, LocalProxyBridge, MihomoCore, proxyHealthCheck, fingerprintProfile, oauthGuard, runtimeProvider, runtimeTypes, viewAttachment, runtimeProxyHelpers, sessionPreparation, nodeHealthMonitor, accountQuarantineAndAudit, accountViewActions
 */

import { join } from 'node:path'
import type { IsolationAlertEvent } from '@shared/ipc'
import type {
  AccountLiveState,
  AccountRuntimeSnapshot,
  ExitIpCollisionCheck,
  MuseAccount,
  NetworkAuditSnapshot,
  ProxySlot,
  RuntimeStatusSnapshot,
  SplitViewLayout,
  TunBypassIssueReason,
  ViewBounds
} from '@shared/types'
import { canInjectMuseBridge } from '../../security/visibilityGuard'
import type { AppStore } from '../../store/appStore'
import { LocalProxyBridge } from '../proxy/localProxyBridge'
import type { MihomoCore } from '../proxy/mihomoCore'
import { checkProxyReachable, verifyAccountEgress } from '../proxy/proxyHealthCheck'
import {
  checkAccountCollisionFlow,
  purgeAccountPartitionFlow,
  quarantineAccountProxyFlow
} from './accountQuarantineAndAudit'
import {
  getLiveNetworkAudit,
  handleProxySettingsChangedFlow,
  handleSlotCredentialsUpdatedFlow,
  navigateAccountView,
  reloadAccountView
} from './accountViewActions'
import { detachFingerprintDebugger } from './fingerprintProfile'
import { handleBridgeCrash, handleCoreTunnelCrash, RuntimeHealthMonitor } from './nodeHealthMonitor'
import type { SessionPermissionGuardOptions } from './oauthGuard'
import { defaultRequestOsMicrophoneAccess } from './permissionGuard'
import type { AccountRuntimeProvider, BrowserWindowLike, WebContentsLike } from './runtimeProvider'
import {
  getStaleCoreRoute,
  stopSlotTunnelIfUnused,
  type RuntimeCoreContext
} from './runtimeProxyHelpers'
import {
  allowsDirectEgress,
  buildAccountRuntimeSnapshotFromState,
  buildFullRuntimeStatusSnapshot,
  buildRuntimeExitIpMap,
  clearOutboundRouteState,
  createInitialAccountState,
  defaultElectronDeps,
  defaultHostNetworkProbe,
  getAccountPartition,
  NETWORK_MONITOR_INTERVAL_MS,
  type AccountRuntimeState,
  type CreateViewParams,
  type ElectronIsolatedRuntimeOptions,
  type ElectronRuntimeDependencies,
  type FailoverContext,
  type HostNetworkProbe,
  type ManagedAccountView,
  type NodeReachabilityCheck
} from './runtimeTypes'
import { doPrepareAccountView } from './sessionPreparation'
import { ViewAttachmentController } from './viewAttachment'

export {
  getAccountPartition,
  type CreateViewParams,
  type ElectronIsolatedRuntimeOptions,
  type ElectronRuntimeDependencies,
  type HostNetworkProbe,
  type NodeReachabilityCheck
}

export class ElectronIsolatedRuntime implements AccountRuntimeProvider {
  readonly kind = 'electron-isolated' as const

  private readonly store: AppStore
  private readonly coreManager?: MihomoCore
  private readonly bridgeManager: LocalProxyBridge
  private readonly confirmMicrophoneAccess?: SessionPermissionGuardOptions['confirmMicrophoneAccess']
  private readonly requestOsMicrophoneAccess?: SessionPermissionGuardOptions['requestOsMicrophoneAccess']
  private readonly checkOsMicrophoneAccess?: SessionPermissionGuardOptions['checkOsMicrophoneAccess']
  private readonly onRuntimeUpdated?: (snapshot: RuntimeStatusSnapshot) => void
  private readonly onAccountUpdated?: (account: MuseAccount) => void
  private readonly onIsolationAlert?: (alert: IsolationAlertEvent) => void
  private readonly onViewDestroyed?: (accountId: string, webContentsId?: number) => void

  private readonly views = new Map<string, ManagedAccountView>()
  private readonly states = new Map<string, AccountRuntimeState>()
  private readonly preparing = new Map<string, Promise<AccountRuntimeSnapshot>>()
  private readonly activeSlotOps = new Map<string, number>()
  private readonly alertedTunIssues = new Map<string, TunBypassIssueReason>()

  private readonly attachment: ViewAttachmentController
  private readonly ctx: RuntimeCoreContext
  private readonly healthMonitor: RuntimeHealthMonitor
  private lastDirectExitIp?: string
  private disposed = false

  constructor(options: ElectronIsolatedRuntimeOptions) {
    this.store = options.store
    this.coreManager = options.coreManager
    this.bridgeManager = options.bridgeManager ?? new LocalProxyBridge()
    this.confirmMicrophoneAccess = options.confirmMicrophoneAccess
    this.requestOsMicrophoneAccess = options.requestOsMicrophoneAccess
    this.checkOsMicrophoneAccess = options.checkOsMicrophoneAccess
    this.onRuntimeUpdated = options.onRuntimeUpdated
    this.onAccountUpdated = options.onAccountUpdated
    this.onIsolationAlert = options.onIsolationAlert
    this.onViewDestroyed = options.onViewDestroyed

    this.attachment = new ViewAttachmentController(this.views, this.states, this.store)
    this.ctx = this.createSharedContext(options)
    this.healthMonitor = new RuntimeHealthMonitor(this.ctx)
  }

  private createSharedContext(options: ElectronIsolatedRuntimeOptions): RuntimeCoreContext {
    return {
      store: this.store,
      secretStore: options.secretStore,
      coreManager: this.coreManager,
      teamPreloadPath: options.teamPreloadPath ?? join(__dirname, '../preload/museTeamPreload.js'),
      bridgeManager: this.bridgeManager,
      deps: options.electronDeps ?? defaultElectronDeps(),
      verifyEgressFn: options.verifyEgress ?? verifyAccountEgress,
      hostNetwork: options.hostNetwork ?? defaultHostNetworkProbe,
      checkNodeReachable:
        options.checkNodeReachable ??
        (({ proxyUrl, relayProxyUrl }) => checkProxyReachable(proxyUrl, { relayProxyUrl })),
      customResolveProxyUrl: options.resolveProxyUrl,
      views: this.views,
      states: this.states,
      preparing: this.preparing,
      activeSlotOps: this.activeSlotOps,
      alertedTunIssues: this.alertedTunIssues,
      onAccountUpdated: this.onAccountUpdated,
      onTeamViewLoaded: options.onTeamViewLoaded,
      onViewLoaded: options.onViewLoaded,
      onViewNavigated: options.onViewNavigated,
      isDisposed: () => this.disposed,
      getLastDirectExitIp: () => this.lastDirectExitIp,
      setLastDirectExitIp: (ip) => {
        this.lastDirectExitIp = ip
      },
      getOrCreateState: (id, acc) => this.getOrCreateState(id, acc),
      buildPermissionGuardOptions: (id) => this.buildPermissionGuardOptions(id),
      getAccountRuntimeSnapshot: (id) => this.getAccountRuntimeSnapshot(id),
      emitRuntimeUpdated: () => this.emitRuntimeUpdated(),
      emitIsolationAlert: (alert) => this.emitIsolationAlert(alert),
      syncAttachedViews: () => this.attachment.syncAttachedViews(),
      destroyAccountView: (id, opts) => this.destroyAccountView(id, opts),
      prepareAccountView: (acc, load, failover) => this.prepareAccountView(acc, load, failover),
      onCoreTunnelCrash: (slotId, err) => {
        void handleCoreTunnelCrash(this.ctx, slotId, err)
      },
      onBridgeCrash: (accountId, err) => {
        void handleBridgeCrash(this.ctx, accountId, err)
      }
    }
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

  /** Ask macOS up front: a site that only checks the permission state never triggers the prompt. */
  async requestOsMicrophone(): Promise<boolean> {
    return (this.requestOsMicrophoneAccess ?? defaultRequestOsMicrophoneAccess)()
  }

  attachWindow(window: BrowserWindowLike | null): void {
    this.attachment.attachWindow(window)
  }

  async activateAccount(
    accountId: string,
    bounds: ViewBounds,
    slot: 'primary' | 'secondary' = 'primary'
  ): Promise<AccountRuntimeSnapshot> {
    const account = this.store.getAccount(accountId)
    if (!account) throw new Error(`Account not found: ${accountId}`)

    this.attachment.activateSlot(accountId, bounds, slot)
    const snapshot = await this.prepareAccountView(account, true)
    this.attachment.syncAttachedViews()
    await this.attachment.evictWarmPoolIfNeeded((id) => this.destroyAccountView(id))
    this.emitRuntimeUpdated()
    return snapshot
  }

  setBounds(bounds: { primary?: ViewBounds; secondary?: ViewBounds }): void {
    this.attachment.setBounds(bounds)
  }

  async hideAll(): Promise<void> {
    this.attachment.hideAll()
    this.emitRuntimeUpdated()
  }

  async setSplitLayout(layout: SplitViewLayout): Promise<SplitViewLayout> {
    const targets = this.attachment.updateSplitLayout(layout)
    for (const id of targets) {
      const account = this.store.getAccount(id)
      if (account && !this.views.has(id)) {
        await this.prepareAccountView(account, true)
      }
    }
    this.attachment.syncAttachedViews()
    await this.attachment.evictWarmPoolIfNeeded((id) => this.destroyAccountView(id))
    this.emitRuntimeUpdated()
    return this.attachment.getSplitLayout()
  }

  async reloadAccount(accountId: string): Promise<void> {
    return reloadAccountView(this.ctx, this.attachment, accountId)
  }

  async navigateAccount(accountId: string, url: string): Promise<void> {
    return navigateAccountView(this.ctx, accountId, url)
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
      this.attachment.detachViewFromWindow(accountId, managed.view)
      const wcId = managed.view.webContents.id
      detachFingerprintDebugger(managed.view.webContents)
      try {
        if (!managed.view.webContents.isDestroyed()) managed.view.webContents.close()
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
        await stopSlotTunnelIfUnused(this.ctx, slotId, accountId)
      }
    }

    const state = this.getOrCreateState(accountId)
    state.liveState = state.liveState === 'blocked' ? 'blocked' : 'offline'
    state.nodeUnreachable = undefined
    state.localBridgeUrl = undefined
    state.coreTunnelActive = false
    state.relayActive = undefined
    state.relayEndpoint = undefined
    clearOutboundRouteState(state)
    state.bridgeInjected = false
    state.cdpFingerprintApplied = false
    this.emitRuntimeUpdated()
  }

  async handleProxySettingsChanged(opts?: { cnLeakPolicyOnly?: boolean }): Promise<void> {
    return handleProxySettingsChangedFlow({
      ctx: this.ctx,
      attachment: this.attachment,
      clearBlockedState: (id) => this.clearBlockedState(id),
      opts
    })
  }

  async handleVisibilityChanged(accountId: string): Promise<void> {
    const wasInSlot = this.attachment.isInActiveSplitSlot(accountId)
    const wasAttached = this.attachment.isAttached(accountId)

    await this.destroyAccountView(accountId)
    const account = this.store.getAccount(accountId)
    if (!account) return

    if (wasAttached && wasInSlot) {
      await this.prepareAccountView(account, true)
      this.attachment.syncAttachedViews()
    }
    this.emitRuntimeUpdated()
  }

  async ensureTeamAccountReady(accountId: string): Promise<AccountRuntimeSnapshot> {
    const account = this.store.getAccount(accountId)
    if (!account || !canInjectMuseBridge(account)) throw new Error('Account not found')

    const existing = this.views.get(accountId)
    if (
      existing &&
      existing.bridgeInjected &&
      existing.proxyReady &&
      existing.loadedEntryUrl &&
      !existing.view.webContents.isDestroyed() &&
      !getStaleCoreRoute(this.ctx, existing) &&
      account.health === 'active'
    ) {
      existing.lastActiveAt = Date.now()
      return this.getAccountRuntimeSnapshot(accountId)
    }

    const snapshot = await this.prepareAccountView(account, true)
    await this.attachment.evictWarmPoolIfNeeded((id) => this.destroyAccountView(id))
    this.emitRuntimeUpdated()
    return snapshot
  }

  async quarantineAccountProxy(
    accountId: string,
    reason = 'Account flagged or proxy compromised'
  ): Promise<{ account: MuseAccount; proxySlot?: ProxySlot; affectedAccountIds: string[] }> {
    return quarantineAccountProxyFlow(this.ctx, accountId, reason)
  }

  async purgeAccountPartition(accountId: string): Promise<void> {
    return purgeAccountPartitionFlow(this.ctx, accountId, (id) =>
      this.attachment.clearAccountFromLayout(id)
    )
  }

  async getNetworkAudit(accountId: string): Promise<NetworkAuditSnapshot> {
    return getLiveNetworkAudit(this.ctx, this.healthMonitor, accountId)
  }

  clearBlockedState(accountId: string): void {
    const account = this.store.getAccount(accountId)
    if (!account || account.health === 'quarantined' || account.health === 'banned') return
    const state = this.getOrCreateState(accountId, account)
    const isBlocked =
      state.liveState === 'blocked' ||
      state.liveState === 'error' ||
      state.proxyStatus === 'blocked_fail_closed' ||
      state.proxyStatus === 'error'
    if (!isBlocked) return
    state.liveState = 'offline'
    state.proxyStatus = allowsDirectEgress(account) ? 'direct' : 'standby'
    state.lastError = undefined
    this.emitRuntimeUpdated()
  }

  async checkAccountCollision(accountId: string): Promise<ExitIpCollisionCheck> {
    return checkAccountCollisionFlow(this.ctx, accountId)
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
    const runtimeMap = preloaded?.runtimeMap ?? buildRuntimeExitIpMap(this.states)
    const account = accounts.find((a) => a.id === accountId)
    return buildAccountRuntimeSnapshotFromState({
      accountId,
      store: this.store,
      state: this.getOrCreateState(accountId, account),
      managed: this.views.get(accountId),
      isAttached: this.attachment.isAttached(accountId),
      accounts,
      proxies,
      runtimeMap
    })
  }

  getRuntimeStatus(): RuntimeStatusSnapshot {
    return buildFullRuntimeStatusSnapshot({
      store: this.store,
      views: this.views,
      states: this.states,
      lastDirectExitIp: this.lastDirectExitIp,
      getSnapshot: (id, preloaded) => this.getAccountRuntimeSnapshot(id, preloaded)
    })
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

  startNetworkMonitor(intervalMs = NETWORK_MONITOR_INTERVAL_MS): void {
    this.healthMonitor.start(intervalMs)
  }

  async checkNetworkRoutes(): Promise<void> {
    return this.healthMonitor.checkNetworkRoutes()
  }

  async checkNodeHealth(): Promise<void> {
    return this.healthMonitor.checkNodeHealth()
  }

  async handleSlotCredentialsUpdated(slotIds: readonly string[]): Promise<void> {
    return handleSlotCredentialsUpdatedFlow({
      ctx: this.ctx,
      clearBlockedState: (id) => this.clearBlockedState(id),
      slotIds
    })
  }

  async dispose(): Promise<void> {
    this.disposed = true
    this.healthMonitor.stop()
    this.attachment.detachAllFromWindow()
    for (const id of Array.from(this.views.keys())) {
      await this.destroyAccountView(id)
    }
    await this.bridgeManager.closeAll()
    await this.coreManager?.closeAll().catch(() => undefined)
  }

  private prepareAccountView(
    account: MuseAccount,
    loadMuse: boolean,
    failoverCtx?: FailoverContext
  ): Promise<AccountRuntimeSnapshot> {
    const inflight = this.preparing.get(account.id)
    if (inflight) return inflight

    const run = doPrepareAccountView({
      ctx: this.ctx,
      account,
      loadMuse,
      failoverCtx
    }).finally(() => {
      this.preparing.delete(account.id)
    })
    this.preparing.set(account.id, run)
    return run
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
