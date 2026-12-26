/**
 * Account WebContentsView preparation pipeline (Steps 1-6).
 *
 * Enforces Fail-Closed locking before proxy verification, starts per-account loopback bridges,
 * gates team preload injection via `VisibilityGuard`, applies frozen CDP fingerprints, and loads
 * the platform entry URL only after verification passes.
 *
 * Responsibility: prepare/reuse isolated account views end-to-end
 * Features: Fail-Closed proxy isolation, VisibilityGuard preload airgap, CDP fingerprint attach
 * Depends on: proxyUrl, siteProviders, visibilityGuard, fingerprintProfile, oauthGuard, runtimeProvider, runtimeTypes, runtimeProxyHelpers, sessionProxyFailover
 */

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
import type { AccountRuntimeSnapshot, AppSettings, MuseAccount, ProxySlot } from '@shared/types'
import { canInjectMuseBridge } from '../../security/visibilityGuard'
import { applyFingerprintViaCdp } from './fingerprintProfile'
import { attachOAuthPopupGuard, installSessionHeaderGuard } from './oauthGuard'
import type { SessionLike } from './runtimeProvider'
import {
  applyFailClosedProxy,
  getStaleCoreRoute,
  recordPageLoadError,
  refreshTunBypassIssue,
  stopSlotTunnelIfUnused,
  wireAccountWebContentsEvents,
  type RuntimeCoreContext
} from './runtimeProxyHelpers'
import {
  allowsDirectEgress,
  buildManagedProxyKey,
  clearOutboundRouteState,
  getAccountPartition,
  NODE_FAILOVER_BACKOFF_MS,
  NODE_HEALTH_INTERVAL_MS,
  type AccountRuntimeState,
  type FailoverContext,
  type ManagedAccountView
} from './runtimeTypes'
import {
  resolveAndVerifyAccountProxyLoop,
  type ProxyResolutionOutcome
} from './sessionProxyFailover'
import { needsInitialPoolSlotPick, pickInitialPoolSlotIfNeeded } from './sessionSlotSelection'

async function loadPlatformEntryUrl(params: {
  ctx: RuntimeCoreContext
  managed: ManagedAccountView
  account: MuseAccount
  state: AccountRuntimeState
}): Promise<void> {
  const { ctx, managed, account, state } = params
  const entryUrl = getAccountEntryUrl(account)
  managed.loadedEntryUrl = true
  try {
    await managed.view.webContents.loadURL(entryUrl)
    if (!managed.view.webContents.isDestroyed()) {
      state.url = managed.view.webContents.getURL() || entryUrl
    }
    if (state.liveState === 'connecting') state.liveState = 'idle'
  } catch (err) {
    // Ignore benign ERR_ABORTED (-3) caused by normal site redirects (e.g. muse.ai -> auth.muse.ai).
    const errCode = (err as { errno?: number } | null)?.errno
    const errMessage = err instanceof Error ? err.message : String(err)
    if (errCode !== -3 && !errMessage.includes('ERR_ABORTED')) {
      recordPageLoadError(ctx, account.id, errMessage)
    }
  }
}

function canReuseWarmView(params: {
  ctx: RuntimeCoreContext
  managed?: ManagedAccountView
  wantBridge: boolean
  proxyConfigKey: string
  assignedSlotHealthy: boolean
  state: AccountRuntimeState
  failoverCtx?: FailoverContext
}): boolean {
  const { ctx, managed, wantBridge, proxyConfigKey, assignedSlotHealthy, state, failoverCtx } =
    params
  if (!managed || !assignedSlotHealthy) return false
  if (failoverCtx?.excludeSlotIds && failoverCtx.excludeSlotIds.size > 0) return false
  if (managed.view.webContents.isDestroyed() || managed.bridgeInjected !== wantBridge) return false
  if (!managed.proxyReady || managed.proxyConfigKey !== proxyConfigKey) return false
  if (getStaleCoreRoute(ctx, managed)) return false
  return (
    state.proxyStatus !== 'blocked_fail_closed' &&
    state.proxyStatus !== 'error' &&
    state.liveState !== 'blocked'
  )
}

function emitFailoverSwitchedAlert(ctx: RuntimeCoreContext, outcome: ProxyResolutionOutcome): void {
  if (!outcome.switchedFromLabel || !outcome.assignedSlot) return
  const nextLabel =
    outcome.assignedSlot.label || `${outcome.assignedSlot.host}:${outcome.assignedSlot.port}`
  const poolLabel =
    outcome.activeFailoverPolicy.poolName ?? outcome.activeFailoverPolicy.poolId ?? '默认代理池'
  const enforceCnLeakCopy = providerEnforcesCnLeakBlock(outcome.account)
  ctx.emitIsolationAlert({
    severity: 'warning',
    accountId: outcome.account.id,
    code: 'proxy_failover_switched',
    message: enforceCnLeakCopy
      ? `原节点「${outcome.switchedFromLabel}」不可用或送中，已自动切换至同代理池「${poolLabel}」的未送中节点「${nextLabel}」`
      : `原节点「${outcome.switchedFromLabel}」不可用，已自动切换至同代理池「${poolLabel}」的可用节点「${nextLabel}」`,
    detail: {
      fromSlotLabel: outcome.switchedFromLabel,
      toSlotId: outcome.assignedSlot.id,
      toSlotLabel: nextLabel,
      poolId: outcome.activeFailoverPolicy.poolId,
      attempts: outcome.failoverAttempt,
      reason: outcome.failoverReason
    },
    timestamp: Date.now()
  })
}

async function configureSessionBridgeOrDirect(params: {
  ctx: RuntimeCoreContext
  ses: SessionLike
  state: AccountRuntimeState
  settings: AppSettings
  outcome: ProxyResolutionOutcome
}): Promise<{ ok: true } | { ok: false; snapshot: AccountRuntimeSnapshot }> {
  const { ctx, ses, state, settings, outcome } = params
  const { account, proxyUrl, relayProxyUrl, isManagedCoreTunnel } = outcome
  if (!proxyUrl) {
    // Only reachable when `allowsDirectEgress(account)`.
    await ctx.bridgeManager.stop(account.id).catch(() => undefined)
    await ses.setProxy({ mode: 'direct' })
    state.proxyStatus = 'direct'
    state.nodeUnreachable = undefined
    state.proxyProtocol = undefined
    state.coreTunnelActive = false
    state.localBridgeUrl = undefined
    state.relayActive = false
    state.relayEndpoint = undefined
    clearOutboundRouteState(state)
    state.lastError = undefined
    return { ok: true }
  }

  try {
    const localBridgeUrl = await ctx.bridgeManager.start(account.id, proxyUrl, {
      relayProxyUrl,
      onBridgeError: (failedAccountId, err) => ctx.onBridgeCrash(failedAccountId, err)
    })
    await ses.setProxy({
      mode: 'fixed_servers',
      proxyRules: localBridgeUrl,
      proxyBypassRules: ''
    })
    const coreRelayUrl =
      settings.isolation.chainCoreThroughRelay && settings.isolation.relayProxyEnabled
        ? settings.isolation.relayProxyUrl?.trim() || undefined
        : undefined
    const effectiveRelay = isManagedCoreTunnel
      ? coreRelayUrl
      : resolveChainedRelayUrl(proxyUrl, relayProxyUrl)
    state.proxyStatus = 'connected'
    state.nodeUnreachable = undefined
    state.proxyProtocol = outcome.proxyProtocol
    state.coreTunnelActive = isManagedCoreTunnel
    state.localBridgeUrl = localBridgeUrl
    state.relayActive = Boolean(effectiveRelay)
    state.relayEndpoint = effectiveRelay ? sanitizeProxyEndpoint(effectiveRelay) : undefined
    state.outboundInterface = outcome.outboundInterface
    state.tunBypassUnavailable = outcome.tunBypassUnavailable
    state.lastError = undefined
    return { ok: true }
  } catch (err) {
    const message = `Failed to start local proxy bridge: ${err instanceof Error ? err.message : String(err)}`
    await applyFailClosedProxy(ctx, ses, account.id, message)
    if (outcome.managed) outcome.managed.proxyReady = false
    outcome.releaseSlotLease()
    outcome.releaseSlotLease = () => undefined
    if (isManagedCoreTunnel && account.proxySlotId) {
      await stopSlotTunnelIfUnused(ctx, account.proxySlotId, account.id)
    }
    ctx.emitIsolationAlert({
      severity: 'critical',
      accountId: account.id,
      code: 'proxy_fail_closed',
      message,
      timestamp: Date.now()
    })
    return { ok: false, snapshot: ctx.getAccountRuntimeSnapshot(account.id) }
  }
}

async function createOrUpdateManagedView(params: {
  ctx: RuntimeCoreContext
  ses: SessionLike
  state: AccountRuntimeState
  partition: string
  wantBridge: boolean
  outcome: ProxyResolutionOutcome
}): Promise<ManagedAccountView> {
  const { ctx, ses, state, partition, wantBridge, outcome } = params
  const { account, proxyUrl, relayProxyUrl, isManagedCoreTunnel, proxyConfigKey } = outcome

  if (outcome.managed) {
    const existing = outcome.managed
    existing.proxyReady = true
    existing.proxyConfigKey = proxyConfigKey
    existing.proxySlotId = account.proxySlotId ?? undefined
    existing.coreTunnelUrl = isManagedCoreTunnel ? proxyUrl : undefined
    existing.upstreamProxyUrl = proxyUrl
    existing.upstreamRelayUrl = relayProxyUrl
    existing.nicLostChecks = 0
    existing.healthFailures = 0
    existing.nextHealthCheckAt = Date.now() + NODE_HEALTH_INTERVAL_MS
    existing.nextFailoverAt = 0
    existing.failoverBackoffMs = NODE_FAILOVER_BACKOFF_MS
    existing.lastActiveAt = Date.now()
    return existing
  }

  const preloadPath = wantBridge ? ctx.teamPreloadPath : undefined
  const view = ctx.deps.createView({ account, partition, preloadPath })
  view.webContents.setWebRTCIPHandlingPolicy?.('disable_non_proxied_udp')

  attachOAuthPopupGuard(view.webContents, {
    partition,
    provider: resolveAccountProvider(account),
    fingerprint: account.fingerprint,
    getFingerprint: () => ctx.store.getAccount(account.id)?.fingerprint ?? account.fingerprint,
    openExternal: ctx.deps.openExternal
  })

  // Bootstrapping local `about:blank` (zero network traffic) before CDP attach prevents
  // `debugger.sendCommand('Page.enable')` from hanging before a renderer frame commits.
  if (!view.webContents.isDestroyed()) {
    await view.webContents.loadURL('about:blank').catch(() => undefined)
  }

  const fpRes = await applyFingerprintViaCdp(view.webContents, account.fingerprint)
  const managed: ManagedAccountView = {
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
  ctx.views.set(account.id, managed)
  state.bridgeInjected = wantBridge
  state.cdpFingerprintApplied = fpRes.applied
  wireAccountWebContentsEvents(ctx, account.id, view.webContents, wantBridge)
  return managed
}

async function handleQuarantinedAccount(
  ctx: RuntimeCoreContext,
  ses: SessionLike,
  account: MuseAccount
): Promise<AccountRuntimeSnapshot> {
  const reason = account.quarantinedReason ?? `Account status is ${account.health}`
  await applyFailClosedProxy(ctx, ses, account.id, reason)
  ctx.emitIsolationAlert({
    severity: 'critical',
    accountId: account.id,
    code: 'account_quarantined',
    message: reason,
    timestamp: Date.now()
  })
  return ctx.getAccountRuntimeSnapshot(account.id)
}

async function reuseWarmViewFastPath(params: {
  ctx: RuntimeCoreContext
  warm: ManagedAccountView
  account: MuseAccount
  state: AccountRuntimeState
  loadMuse: boolean
}): Promise<AccountRuntimeSnapshot> {
  const { ctx, warm, account, state, loadMuse } = params
  warm.lastActiveAt = Date.now()
  if (state.nodeUnreachable) {
    warm.nextHealthCheckAt = 0
    warm.nextFailoverAt = 0
  }
  ctx.syncAttachedViews()
  if (loadMuse && !warm.loadedEntryUrl && !warm.view.webContents.isDestroyed()) {
    await loadPlatformEntryUrl({ ctx, managed: warm, account, state })
  } else if (state.liveState === 'connecting') {
    state.liveState = 'idle'
  }
  return ctx.getAccountRuntimeSnapshot(account.id)
}

async function lockPartitionBeforeVerify(
  ctx: RuntimeCoreContext,
  ses: SessionLike,
  account: MuseAccount,
  state: AccountRuntimeState
): Promise<boolean> {
  const pageHadFailed = Boolean(state.pageLoadError)
  state.liveState = 'connecting'
  state.checkedAt = Date.now()
  state.pageLoadError = undefined
  if (state.proxyStatus === 'connected') state.proxyStatus = 'standby'
  ctx.emitRuntimeUpdated()
  if (!allowsDirectEgress(account)) {
    await ses.setProxy({
      mode: 'fixed_servers',
      proxyRules: BLOCKING_PROXY_RULE,
      proxyBypassRules: ''
    })
    await ses.closeAllConnections().catch(() => undefined)
  }
  return pageHadFailed
}

async function finalizePreparedViewNavigation(params: {
  ctx: RuntimeCoreContext
  managed: ManagedAccountView
  account: MuseAccount
  state: AccountRuntimeState
  loadMuse: boolean
  pageHadFailed: boolean
}): Promise<void> {
  const { ctx, managed, account, state, loadMuse, pageHadFailed } = params
  const wcDestroyed = managed.view.webContents.isDestroyed()
  if (loadMuse && !managed.loadedEntryUrl && !wcDestroyed) {
    await loadPlatformEntryUrl({ ctx, managed, account, state })
    return
  }
  if (pageHadFailed && managed.loadedEntryUrl && !wcDestroyed) {
    managed.view.webContents.reload()
    return
  }
  if (state.liveState === 'connecting') {
    state.liveState = 'idle'
  }
}

function isManagedViewStale(managed: ManagedAccountView | undefined, wantBridge: boolean): boolean {
  return Boolean(
    managed && (managed.view.webContents.isDestroyed() || managed.bridgeInjected !== wantBridge)
  )
}

function isQuarantinedOrBanned(account: MuseAccount): boolean {
  return account.health === 'quarantined' || account.health === 'banned'
}

function isAssignedSlotHealthy(account: MuseAccount, assignedSlot?: ProxySlot): boolean {
  if (!account.proxySlotId) return true
  return (
    assignedSlot !== undefined &&
    assignedSlot.status !== 'quarantined' &&
    assignedSlot.status !== 'error'
  )
}

export async function doPrepareAccountView(params: {
  ctx: RuntimeCoreContext
  account: MuseAccount
  loadMuse: boolean
  failoverCtx?: FailoverContext
}): Promise<AccountRuntimeSnapshot> {
  const { ctx, loadMuse, failoverCtx } = params
  let account = params.account
  const partition = getAccountPartition(account.id)
  const ses = ctx.deps.fromPartition(partition)
  const state = ctx.getOrCreateState(account.id, account)
  const wantBridge = canInjectMuseBridge(account)
  const initialFingerprint = account.fingerprint
  const originalBinding = {
    proxySlotId: account.proxySlotId,
    proxyPoolId: account.proxyPoolId,
    fingerprint: account.fingerprint
  }

  installSessionHeaderGuard(ses, account.fingerprint, ctx.buildPermissionGuardOptions(account.id))

  let managed = ctx.views.get(account.id)
  if (isManagedViewStale(managed, wantBridge)) {
    await ctx.destroyAccountView(account.id)
    managed = undefined
  }
  if (isQuarantinedOrBanned(account)) {
    return handleQuarantinedAccount(ctx, ses, account)
  }

  const settings = ctx.store.getSettings()
  const triedSlotIds = new Set<string>(failoverCtx?.excludeSlotIds ?? [])
  let assignedSlot = account.proxySlotId ? ctx.store.getProxySlot(account.proxySlotId) : undefined
  let switchedFromLabel = failoverCtx?.failoverFromLabel
  let failoverAttempt = 0

  if (needsInitialPoolSlotPick(account, triedSlotIds)) {
    const initialPick = await pickInitialPoolSlotIfNeeded({
      ctx,
      ses,
      account,
      settings,
      triedSlotIds,
      failoverCtx
    })
    if (initialPick.blocked) return ctx.getAccountRuntimeSnapshot(account.id)
    account = initialPick.account
    assignedSlot = initialPick.assignedSlot
    switchedFromLabel = initialPick.switchedFromLabel
    failoverAttempt = initialPick.failoverAttempt
  }

  const proxyConfigKey = buildManagedProxyKey(account, assignedSlot, settings.isolation)
  const assignedSlotHealthy = isAssignedSlotHealthy(account, assignedSlot)

  if (
    canReuseWarmView({
      ctx,
      managed,
      wantBridge,
      proxyConfigKey,
      assignedSlotHealthy,
      state,
      failoverCtx
    })
  ) {
    return reuseWarmViewFastPath({ ctx, warm: managed!, account, state, loadMuse })
  }

  const pageHadFailed = await lockPartitionBeforeVerify(ctx, ses, account, state)
  const proxyRes = await resolveAndVerifyAccountProxyLoop({
    ctx,
    ses,
    state,
    settings,
    account,
    assignedSlot,
    managed,
    proxyConfigKey,
    triedSlotIds,
    initialFingerprint,
    originalBinding,
    switchedFromLabel,
    failoverReason: failoverCtx?.failoverReason,
    failoverAttempt
  })
  if (!proxyRes.ok) return proxyRes.snapshot

  try {
    account = proxyRes.account
    emitFailoverSwitchedAlert(ctx, proxyRes)
    const bridgeRes = await configureSessionBridgeOrDirect({
      ctx,
      ses,
      state,
      settings,
      outcome: proxyRes
    })
    if (!bridgeRes.ok) return bridgeRes.snapshot

    refreshTunBypassIssue(ctx, account.id)
    managed = await createOrUpdateManagedView({
      ctx,
      ses,
      state,
      partition,
      wantBridge,
      outcome: proxyRes
    })
  } finally {
    proxyRes.releaseSlotLease()
  }

  if (originalBinding.proxySlotId && originalBinding.proxySlotId !== account.proxySlotId) {
    await stopSlotTunnelIfUnused(ctx, originalBinding.proxySlotId, account.id)
  }

  ctx.syncAttachedViews()
  ctx.emitRuntimeUpdated()
  await finalizePreparedViewNavigation({ ctx, managed, account, state, loadMuse, pageHadFailed })
  return ctx.getAccountRuntimeSnapshot(account.id)
}
