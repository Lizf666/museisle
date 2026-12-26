/**
 * Shared proxy/tunnel helpers, Fail-Closed enforcement, TUN-bypass tracking, and WebContents event wiring
 * for `ElectronIsolatedRuntime`.
 *
 * Responsibility: hold shared runtime context contract and implement Fail-Closed proxy locking, slot lease/tunnel cleanup, and view events
 * Features: Fail-Closed isolation, TUN bypass diagnostics, CDP debugger re-attach
 * Depends on: proxyPool, proxyUrl, AppStore, SecretStore, LocalProxyBridge, MihomoCore, proxyHealthCheck, slotResolver, systemProxy, fingerprintProfile, oauthGuard, runtimeProvider, runtimeTypes
 */

import type { IsolationAlertEvent } from '@shared/ipc'
import { normalizeSlotPoolId } from '@shared/proxyPool'
import { BLOCKING_PROXY_RULE } from '@shared/proxyUrl'
import type {
  AccountRuntimeSnapshot,
  IsolationSettings,
  MuseAccount,
  TunBypassIssueReason
} from '@shared/types'
import type { AppStore } from '../../store/appStore'
import type { SecretStore } from '../../store/secretStore'
import type { LocalProxyBridge } from '../proxy/localProxyBridge'
import type { MihomoCore } from '../proxy/mihomoCore'
import type {
  AccountEgressVerification,
  VerifyAccountEgressParams
} from '../proxy/proxyHealthCheck'
import { resolveSlotForRuntime } from '../proxy/slotResolver'
import { resolveConfiguredRelayProxy } from '../proxy/systemProxy'
import { applyFingerprintViaCdp } from './fingerprintProfile'
import type { SessionPermissionGuardOptions } from './oauthGuard'
import type { SessionLike, WebContentsLike } from './runtimeProvider'
import {
  clearOutboundRouteState,
  describeTunBypassIssue,
  NODE_HEALTH_FAILURE_THRESHOLD,
  type AccountRuntimeState,
  type AutoFailoverPolicy,
  type ElectronIsolatedRuntimeOptions,
  type ElectronRuntimeDependencies,
  type FailoverContext,
  type HostNetworkProbe,
  type ManagedAccountView,
  type NodeReachabilityCheck,
  type ResolvedAccountProxyTarget
} from './runtimeTypes'

const DETACH_RETRY_WINDOW_MS = 5_000
const DETACH_MAX_RETRIES = 2
const DETACH_RETRY_BASE_DELAY_MS = 100

export interface RuntimeCoreContext {
  readonly store: AppStore
  readonly secretStore?: SecretStore
  readonly coreManager?: MihomoCore
  readonly teamPreloadPath: string
  readonly bridgeManager: LocalProxyBridge
  readonly deps: ElectronRuntimeDependencies
  readonly verifyEgressFn: (params: VerifyAccountEgressParams) => Promise<AccountEgressVerification>
  readonly hostNetwork: HostNetworkProbe
  readonly checkNodeReachable: NodeReachabilityCheck
  readonly customResolveProxyUrl?: ElectronIsolatedRuntimeOptions['resolveProxyUrl']
  readonly views: Map<string, ManagedAccountView>
  readonly states: Map<string, AccountRuntimeState>
  readonly preparing: Map<string, Promise<AccountRuntimeSnapshot>>
  readonly activeSlotOps: Map<string, number>
  readonly alertedTunIssues: Map<string, TunBypassIssueReason>
  readonly onAccountUpdated?: (account: MuseAccount) => void
  readonly onTeamViewLoaded?: (accountId: string, webContents: WebContentsLike) => void
  readonly onViewLoaded?: (accountId: string, webContents: WebContentsLike) => void
  readonly onViewNavigated?: (accountId: string, webContents: WebContentsLike, url: string) => void
  isDisposed: () => boolean
  getLastDirectExitIp: () => string | undefined
  setLastDirectExitIp: (ip: string | undefined) => void
  getOrCreateState: (accountId: string, account?: MuseAccount) => AccountRuntimeState
  buildPermissionGuardOptions: (accountId: string) => SessionPermissionGuardOptions
  getAccountRuntimeSnapshot: (accountId: string) => AccountRuntimeSnapshot
  emitRuntimeUpdated: () => void
  emitIsolationAlert: (alert: IsolationAlertEvent) => void
  syncAttachedViews: () => void
  destroyAccountView: (accountId: string, opts?: { preserveCoreTunnel?: boolean }) => Promise<void>
  prepareAccountView: (
    account: MuseAccount,
    loadMuse: boolean,
    failoverCtx?: FailoverContext
  ) => Promise<AccountRuntimeSnapshot>
  onCoreTunnelCrash: (slotId: string, err: Error) => void
  onBridgeCrash: (accountId: string, err: Error) => void
}

export function resolveAutoFailoverPolicy(
  store: AppStore,
  account: MuseAccount,
  currentSlot?: { poolId?: string }
): AutoFailoverPolicy {
  const rawPoolId = account.proxyPoolId ?? currentSlot?.poolId
  if (!rawPoolId) return { enabled: false }
  const poolId = normalizeSlotPoolId(rawPoolId)
  const pool = store.getProxyPool(poolId)
  const enabled =
    account.autoFailoverInPool !== undefined
      ? Boolean(account.autoFailoverInPool)
      : Boolean(pool?.autoFailover)
  return { enabled, poolId, poolName: pool?.name ?? poolId }
}

export async function applyFailClosedProxy(
  ctx: RuntimeCoreContext,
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

  const state = ctx.getOrCreateState(accountId)
  state.proxyStatus = 'blocked_fail_closed'
  state.nodeUnreachable = undefined
  state.pageLoadError = undefined
  state.coreTunnelActive = false
  state.localBridgeUrl = undefined
  state.relayActive = undefined
  state.relayEndpoint = undefined
  clearOutboundRouteState(state)
  state.liveState = 'blocked'
  state.lastError = reason
  state.checkedAt = Date.now()
}

export function acquireSlotLease(
  activeSlotOps: Map<string, number>,
  slotId?: string | null
): () => void {
  if (!slotId) return () => undefined
  activeSlotOps.set(slotId, (activeSlotOps.get(slotId) ?? 0) + 1)
  let released = false
  return () => {
    if (released) return
    released = true
    const next = (activeSlotOps.get(slotId) ?? 1) - 1
    if (next <= 0) {
      activeSlotOps.delete(slotId)
    } else {
      activeSlotOps.set(slotId, next)
    }
  }
}

export async function stopSlotTunnelIfUnused(
  ctx: RuntimeCoreContext,
  slotId: string,
  excludeAccountId?: string
): Promise<void> {
  if (!ctx.coreManager) return
  if ((ctx.activeSlotOps.get(slotId) ?? 0) > 0) return

  for (const accountId of ctx.preparing.keys()) {
    if (accountId === excludeAccountId) continue
    if (ctx.store.getAccount(accountId)?.proxySlotId === slotId) return
  }
  for (const [accountId, managed] of ctx.views.entries()) {
    if (accountId === excludeAccountId || !managed.proxyReady) continue
    const peer = ctx.store.getAccount(accountId)
    if (managed.proxySlotId === slotId || peer?.proxySlotId === slotId) return
  }
  await ctx.coreManager.stopSlotTunnel(slotId).catch(() => undefined)
}

export async function recordSlotFailure(
  store: AppStore,
  slotId: string | null,
  error: string
): Promise<void> {
  if (!slotId) return
  await store
    .updateProxySlot(slotId, { lastError: error, lastCheckedAt: Date.now() })
    .catch(() => undefined)
}

export async function resolveAccountProxyTarget(
  ctx: RuntimeCoreContext,
  account: MuseAccount,
  isolation: IsolationSettings
): Promise<ResolvedAccountProxyTarget> {
  const slot = account.proxySlotId ? ctx.store.getProxySlot(account.proxySlotId) : undefined
  if (ctx.customResolveProxyUrl) {
    const proxyUrl = await ctx.customResolveProxyUrl(account, slot)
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
  if (!slot) throw new Error(`Assigned proxy slot not found: ${account.proxySlotId}`)
  if (slot.status === 'quarantined') {
    throw new Error(`Assigned proxy slot ${slot.id} is quarantined and blocked from use`)
  }
  if (slot.status === 'error') {
    throw new Error(`Assigned proxy slot ${slot.id} is in error state`)
  }

  const resolved = await resolveSlotForRuntime({
    slot,
    secretStore: ctx.secretStore,
    coreManager: ctx.coreManager,
    isolation,
    onTunnelError: (failedSlotId, err) => ctx.onCoreTunnelCrash(failedSlotId, err)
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

function resolveTunBypassReason(
  state: AccountRuntimeState,
  hostTun: string | undefined
): TunBypassIssueReason | undefined {
  if (!hostTun) return undefined
  if (state.outboundInterface?.toLowerCase() === hostTun.toLowerCase()) {
    return 'interface_is_tun'
  }
  return state.tunBypassUnavailable
}

/** Recompute the host-TUN bypass warning; returns true when it changed. */
export function refreshTunBypassIssue(ctx: RuntimeCoreContext, accountId: string): boolean {
  const state = ctx.getOrCreateState(accountId)
  const mayBeAffected =
    state.proxyStatus === 'connected' &&
    Boolean(state.tunBypassUnavailable || state.outboundInterface)
  const hostTun = mayBeAffected ? ctx.hostNetwork.detectHostTun() : undefined
  const reason = resolveTunBypassReason(state, hostTun)

  if (!reason && state.proxyStatus === 'connected') {
    ctx.alertedTunIssues.delete(accountId)
  }

  const previous = state.tunBypassIssue
  const expectedHostTun = reason ? hostTun : undefined
  if (previous?.reason === reason && previous?.hostTunInterface === expectedHostTun) {
    return false
  }
  if (!reason || !hostTun) {
    state.tunBypassIssue = undefined
    return true
  }

  const message = describeTunBypassIssue(reason, hostTun)
  state.tunBypassIssue = { reason, hostTunInterface: hostTun, message }
  if (ctx.alertedTunIssues.get(accountId) !== reason) {
    ctx.alertedTunIssues.set(accountId, reason)
    ctx.emitIsolationAlert({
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

function isEligibleForStaleCoreCheck(
  ctx: RuntimeCoreContext,
  managed: ManagedAccountView
): boolean {
  if (!managed.proxyReady || !managed.coreTunnelUrl || !managed.proxySlotId) return false
  if (ctx.customResolveProxyUrl || managed.view.webContents.isDestroyed()) return false
  return ctx.states.get(managed.accountId)?.proxyStatus === 'connected'
}

/**
 * Detect a connected account whose bridge no longer reaches a usable core tunnel:
 * - `tunnel_replaced`: the shared slot tunnel was rebuilt on another port.
 * - `nic_lost`: the auto-detected NIC went down while another physical NIC is available.
 */
export function getStaleCoreRoute(
  ctx: RuntimeCoreContext,
  managed: ManagedAccountView
): 'tunnel_replaced' | 'nic_lost' | undefined {
  if (!isEligibleForStaleCoreCheck(ctx, managed)) return undefined

  const route = ctx.coreManager?.getSlotTunnelRoute(managed.proxySlotId!)
  if (!route) return undefined
  if (route.localUrl !== managed.coreTunnelUrl) return 'tunnel_replaced'

  const manualInterface = ctx.store.getSettings().isolation.bypassTunInterface?.trim()
  if (!route.outboundInterface || manualInterface) return undefined

  const available = ctx.hostNetwork.listPhysicalInterfaceNames()
  return available.length > 0 && !available.includes(route.outboundInterface)
    ? 'nic_lost'
    : undefined
}

export function recordPageLoadError(
  ctx: RuntimeCoreContext,
  accountId: string,
  description: string
): void {
  const state = ctx.getOrCreateState(accountId)
  if (state.liveState === 'blocked') return
  const message = /ERR_[A-Z0-9_]+/.exec(description)?.[0] ?? description
  state.liveState = 'error'
  state.lastError = message
  state.pageLoadError = { message }
  const managed = ctx.views.get(accountId)
  if (!managed) return
  // Check the node now. The failed page is the first miss, so one failed check confirms a dead node.
  managed.nextHealthCheckAt = 0
  managed.healthFailures = Math.max(managed.healthFailures, NODE_HEALTH_FAILURE_THRESHOLD - 1)
}

async function reapplyFingerprintForView(
  ctx: RuntimeCoreContext,
  accountId: string,
  webContents: WebContentsLike
): Promise<void> {
  if (ctx.isDisposed() || webContents.isDestroyed()) return
  const managed = ctx.views.get(accountId)
  if (!managed || managed.view.webContents !== webContents) return
  const account = ctx.store.getAccount(accountId)
  if (!account) return
  const fpRes = await applyFingerprintViaCdp(webContents, account.fingerprint)
  if (ctx.views.get(accountId) !== managed || webContents.isDestroyed()) return
  managed.cdpFingerprintApplied = fpRes.applied
  ctx.getOrCreateState(accountId).cdpFingerprintApplied = fpRes.applied
  ctx.emitRuntimeUpdated()
}

export function wireAccountWebContentsEvents(
  ctx: RuntimeCoreContext,
  accountId: string,
  webContents: WebContentsLike,
  isTeam: boolean
): void {
  webContents.on('did-finish-load', () => {
    if (webContents.isDestroyed()) return
    const state = ctx.getOrCreateState(accountId)
    state.url = webContents.getURL() || state.url
    const title = webContents.getTitle()
    if (title) state.sessionTitle = title
    if (state.liveState === 'connecting') state.liveState = 'idle'
    if (isTeam) ctx.onTeamViewLoaded?.(accountId, webContents)
    ctx.onViewLoaded?.(accountId, webContents)
    ctx.emitRuntimeUpdated()
  })

  const handleNavigation = (_event: unknown, nextUrl: unknown): void => {
    if (webContents.isDestroyed()) return
    const resolvedUrl =
      typeof nextUrl === 'string' && nextUrl ? nextUrl : webContents.getURL() || ''
    if (!resolvedUrl) return
    ctx.getOrCreateState(accountId).url = resolvedUrl
    ctx.onViewNavigated?.(accountId, webContents, resolvedUrl)
  }

  // Not emitted for error pages, so it marks the end of an earlier load failure.
  webContents.on('did-navigate', (event: unknown, nextUrl: unknown) => {
    handleNavigation(event, nextUrl)
    const state = ctx.getOrCreateState(accountId)
    if (!state.pageLoadError) return
    state.pageLoadError = undefined
    state.lastError = undefined
    if (state.liveState === 'error') state.liveState = 'idle'
    ctx.emitRuntimeUpdated()
  })
  webContents.on('did-navigate-in-page', handleNavigation)

  webContents.on('page-title-updated', (_event: unknown, title: unknown) => {
    if (typeof title === 'string' && title.trim()) {
      ctx.getOrCreateState(accountId).sessionTitle = title.trim()
      ctx.emitRuntimeUpdated()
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
      const desc =
        typeof errorDescription === 'string' && errorDescription
          ? errorDescription
          : `Failed to load page (${String(errorCode)})`
      recordPageLoadError(ctx, accountId, desc)
      ctx.emitRuntimeUpdated()
    }
  )

  // Restore CDP fingerprint overrides if DevTools closes or Chromium detaches the debugger externally.
  let detachRetryWindowStart = 0
  let detachRetryCount = 0

  webContents.on('devtools-closed', () => {
    detachRetryCount = 0
    void reapplyFingerprintForView(ctx, accountId, webContents)
  })

  webContents.debugger?.on?.('detach', (_event, reason) => {
    const managed = ctx.views.get(accountId)
    if (!managed || managed.view.webContents !== webContents || webContents.isDestroyed()) return
    managed.cdpFingerprintApplied = false
    ctx.getOrCreateState(accountId).cdpFingerprintApplied = false
    ctx.emitRuntimeUpdated()

    const normalizedReason = typeof reason === 'string' ? reason.toLowerCase() : ''
    if (normalizedReason === 'target closed' || normalizedReason === 'canceled_by_user') return
    if (webContents.isDevToolsOpened?.()) return

    const now = Date.now()
    if (now - detachRetryWindowStart > DETACH_RETRY_WINDOW_MS) {
      detachRetryWindowStart = now
      detachRetryCount = 0
    }
    if (detachRetryCount >= DETACH_MAX_RETRIES) return
    detachRetryCount += 1
    setTimeout(() => {
      void reapplyFingerprintForView(ctx, accountId, webContents)
    }, DETACH_RETRY_BASE_DELAY_MS * detachRetryCount)
  })
}
