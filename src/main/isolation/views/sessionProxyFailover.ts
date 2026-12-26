/**
 * Pre-launch proxy transport resolution, egress/CN-leak verification, and bounded in-pool failover loop.
 *
 * Responsibility: resolve candidate slots, run pre-launch egress checks, retry healthy backup nodes, and restore original binding on exhaustion
 * Features: Fail-Closed proxy gate, CN-leak interception (Muse-only), bounded in-pool failover
 * Depends on: nodeError, siteProviders, runtimeProvider, runtimeTypes, runtimeProxyHelpers, sessionSlotSelection
 */

import type { IsolationAlertEvent } from '@shared/ipc'
import { describeNodeError } from '@shared/nodeError'
import { providerEnforcesCnLeakBlock } from '@shared/siteProviders'
import type {
  AccountRuntimeSnapshot,
  AppSettings,
  FingerprintProfile,
  MuseAccount,
  ProxyProtocol,
  ProxySlot
} from '@shared/types'
import type { AccountEgressVerification } from '../proxy/proxyHealthCheck'
import type { ResolvedSlotTransport } from '../proxy/slotResolver'
import type { SessionLike } from './runtimeProvider'
import {
  acquireSlotLease,
  applyFailClosedProxy,
  recordSlotFailure,
  resolveAccountProxyTarget,
  resolveAutoFailoverPolicy,
  stopSlotTunnelIfUnused,
  type RuntimeCoreContext
} from './runtimeProxyHelpers'
import {
  allowsDirectEgress,
  buildManagedProxyKey,
  MAX_POOL_FAILOVER_ATTEMPTS,
  type AccountRuntimeState,
  type AutoFailoverPolicy,
  type ManagedAccountView,
  type ResolvedAccountProxyTarget
} from './runtimeTypes'
import {
  formatSlotLabel,
  persistCnLeakFailureProbe,
  persistProbeSuccess,
  pickInitialPoolSlotIfNeeded,
  reconcileGeoChange
} from './sessionSlotSelection'

export { pickInitialPoolSlotIfNeeded }

export interface SlotBindingSnapshot {
  proxySlotId: string | null
  proxyPoolId: string | null | undefined
  fingerprint: FingerprintProfile
}

export interface ProxyResolutionOutcome {
  ok: true
  account: MuseAccount
  assignedSlot?: ProxySlot
  managed?: ManagedAccountView
  proxyConfigKey: string
  proxyUrl?: string
  relayProxyUrl?: string
  isManagedCoreTunnel: boolean
  outboundInterface?: string
  tunBypassUnavailable?: ResolvedSlotTransport['tunBypassUnavailable']
  proxyProtocol?: ProxyProtocol
  switchedFromLabel?: string
  failoverReason?: string
  failoverAttempt: number
  activeFailoverPolicy: AutoFailoverPolicy
  releaseSlotLease: () => void
}

export interface ProxyResolutionBlocked {
  ok: false
  snapshot: AccountRuntimeSnapshot
}

interface LoopMutableState {
  account: MuseAccount
  assignedSlot?: ProxySlot
  managed?: ManagedAccountView
  proxyConfigKey: string
  switchedFromLabel?: string
  failoverReason?: string
  failoverAttempt: number
  activeFailoverPolicy: AutoFailoverPolicy
  releaseSlotLease: () => void
}

type SingleAttemptStep =
  | { kind: 'continue' }
  | { kind: 'blocked'; snapshot: AccountRuntimeSnapshot }
  | { kind: 'ready'; resolved: ResolvedAccountProxyTarget; currentSlot?: ProxySlot }

function classifyEgressAlertCode(
  verification: AccountEgressVerification
): IsolationAlertEvent['code'] {
  if (verification.cnLeakBlocked) return 'cn_leak_blocked'
  if (verification.collision.reason === 'matches_direct_ip') return 'direct_ip_leak_blocked'
  if (verification.collision.reason === 'collides_with_account') return 'exit_ip_collision'
  return 'proxy_fail_closed'
}

function shouldRunPreLaunchEgressCheck(params: {
  proxyUrl?: string
  settings: AppSettings
  enforceCnLeak: boolean
  isFailoverAttempt: boolean
}): boolean {
  const { proxyUrl, settings, enforceCnLeak, isFailoverAttempt } = params
  if (!proxyUrl) return false
  return Boolean(
    settings.isolation.preLaunchProxyCheck ||
    settings.isolation.enforceExitIpCheck ||
    (enforceCnLeak && settings.isolation.blockCnLeakedProxy) ||
    isFailoverAttempt
  )
}

async function handleMissingProxyFailClosed(params: {
  ctx: RuntimeCoreContext
  ses: SessionLike
  account: MuseAccount
}): Promise<AccountRuntimeSnapshot> {
  const { ctx, ses, account } = params
  const message = account.proxyPoolId
    ? '所绑定的代理池内暂无可用健康节点（已触发 Fail-Closed 断网保护，不会改走本机网络）'
    : '已开启严格防连坐模式，但还没有绑定节点，请先选择节点'
  await applyFailClosedProxy(ctx, ses, account.id, message)
  ctx.emitIsolationAlert({
    severity: 'critical',
    accountId: account.id,
    code: 'proxy_fail_closed',
    message,
    timestamp: Date.now()
  })
  return ctx.getAccountRuntimeSnapshot(account.id)
}

async function switchToNextPoolSlot(params: {
  ctx: RuntimeCoreContext
  loop: LoopMutableState
  settings: AppSettings
  triedSlotIds: Set<string>
  failureReason: string
  failedSlot?: ProxySlot
  stopFailedTunnel: boolean
}): Promise<boolean> {
  const { ctx, loop, settings, triedSlotIds, failureReason, failedSlot, stopFailedTunnel } = params
  const policy = resolveAutoFailoverPolicy(ctx.store, loop.account, failedSlot)
  if (!policy.enabled || !policy.poolId || loop.failoverAttempt >= MAX_POOL_FAILOVER_ATTEMPTS) {
    return false
  }
  const failedSlotId = loop.account.proxySlotId
  loop.releaseSlotLease()
  loop.releaseSlotLease = () => undefined
  if (stopFailedTunnel && failedSlotId) {
    await stopSlotTunnelIfUnused(ctx, failedSlotId, loop.account.id)
  }
  const next = await ctx.store
    .assignBestSlotFromPool(loop.account.id, policy.poolId, {
      excludeSlotIds: triedSlotIds,
      excludeCnLeaked: providerEnforcesCnLeakBlock(loop.account),
      preservePoolBinding: Boolean(loop.account.proxyPoolId)
    })
    .catch(() => null)
  if (!next) return false

  if (!loop.switchedFromLabel) {
    loop.switchedFromLabel = formatSlotLabel(failedSlot, failedSlotId)
  }
  if (!loop.failoverReason) loop.failoverReason = failureReason
  loop.failoverAttempt += 1
  loop.account = next.account
  loop.assignedSlot = next.slot
  loop.proxyConfigKey = buildManagedProxyKey(loop.account, loop.assignedSlot, settings.isolation)
  loop.activeFailoverPolicy = policy
  ctx.onAccountUpdated?.(loop.account)
  return true
}

async function restoreBindingOnExhaustion(
  ctx: RuntimeCoreContext,
  loop: LoopMutableState,
  originalBinding: SlotBindingSnapshot
): Promise<void> {
  if (loop.failoverAttempt === 0 || loop.account.proxySlotId === originalBinding.proxySlotId) {
    return
  }
  const restored = await ctx.store
    .restoreAccountProxyBinding(loop.account.id, originalBinding)
    .catch(() => undefined)
  if (!restored) return
  loop.account = restored
  ctx.onAccountUpdated?.(restored)
}

async function failClosedAfterEgressRejection(params: {
  ctx: RuntimeCoreContext
  ses: SessionLike
  loop: LoopMutableState
  originalBinding: SlotBindingSnapshot
  verification: AccountEgressVerification
  reason: string
  isManagedCoreTunnel: boolean
}): Promise<AccountRuntimeSnapshot> {
  const { ctx, ses, loop, originalBinding, verification, reason, isManagedCoreTunnel } = params
  const finalReason =
    loop.failoverAttempt > 0
      ? `已尝试自动切换同池 ${loop.failoverAttempt} 个备用节点仍未通过校验（已触发 Fail-Closed）：${reason}`
      : reason
  await applyFailClosedProxy(ctx, ses, loop.account.id, finalReason)
  if (loop.managed) loop.managed.proxyReady = false
  loop.releaseSlotLease()
  loop.releaseSlotLease = () => undefined
  if (isManagedCoreTunnel && loop.account.proxySlotId) {
    await stopSlotTunnelIfUnused(ctx, loop.account.proxySlotId, loop.account.id)
  }
  await restoreBindingOnExhaustion(ctx, loop, originalBinding)
  ctx.emitIsolationAlert({
    severity: 'critical',
    accountId: loop.account.id,
    code: classifyEgressAlertCode(verification),
    message: finalReason,
    detail: {
      exitIp: verification.collision.exitIp,
      directExitIp: verification.collision.directExitIp,
      collidingAccountId: verification.collision.collidingAccountId,
      igCountryCode: verification.probe?.igCountryCode
    },
    timestamp: Date.now()
  })
  return ctx.getAccountRuntimeSnapshot(loop.account.id)
}

async function verifyCandidateEgressStep(params: {
  ctx: RuntimeCoreContext
  ses: SessionLike
  state: AccountRuntimeState
  settings: AppSettings
  loop: LoopMutableState
  resolved: ResolvedAccountProxyTarget
  currentSlot?: ProxySlot
  triedSlotIds: Set<string>
  originalBinding: SlotBindingSnapshot
  enforceCnLeak: boolean
}): Promise<SingleAttemptStep> {
  const {
    ctx,
    ses,
    state,
    settings,
    loop,
    resolved,
    currentSlot,
    triedSlotIds,
    originalBinding,
    enforceCnLeak
  } = params
  const isFailoverAttempt = loop.failoverAttempt > 0 || Boolean(loop.switchedFromLabel)
  if (
    !shouldRunPreLaunchEgressCheck({
      proxyUrl: resolved.proxyUrl,
      settings,
      enforceCnLeak,
      isFailoverAttempt
    })
  ) {
    return { kind: 'ready', resolved, currentSlot }
  }

  const cnGate = Boolean(
    enforceCnLeak && (settings.isolation.blockCnLeakedProxy || isFailoverAttempt)
  )
  const verification = await ctx.verifyEgressFn({
    account: loop.account,
    proxyUrl: resolved.proxyUrl,
    relayProxyUrl: resolved.relayProxyUrl,
    isManagedCoreTunnel: resolved.isManagedCoreTunnel,
    checkCnLeak: cnGate,
    blockCnLeakedProxy: cnGate,
    otherAccounts: ctx.store.listAccounts(),
    enforceExitIpCheck: settings.isolation.enforceExitIpCheck,
    blockDirectIpMatch: Boolean(settings.isolation.blockDirectIpMatch),
    maxAccountsPerProxy: settings.isolation.maxAccountsPerProxy,
    ...(loop.activeFailoverPolicy.enabled ? { probeOptions: { failFast: true } } : {})
  })
  if (verification.directExitIp) ctx.setLastDirectExitIp(verification.directExitIp)

  if (!verification.ok) {
    const nodeFailed = !verification.probe?.ok && !verification.cnLeakBlocked
    const error = verification.error ?? 'Pre-launch proxy egress check failed'
    const reason = nodeFailed ? describeNodeError(error) : error
    await persistCnLeakFailureProbe(ctx, loop.account.proxySlotId, verification.probe)
    if (nodeFailed) await recordSlotFailure(ctx.store, loop.account.proxySlotId, error)
    const switched = await switchToNextPoolSlot({
      ctx,
      loop,
      settings,
      triedSlotIds,
      failureReason: reason,
      failedSlot: currentSlot,
      stopFailedTunnel: resolved.isManagedCoreTunnel
    })
    if (switched) return { kind: 'continue' }
    const snapshot = await failClosedAfterEgressRejection({
      ctx,
      ses,
      loop,
      originalBinding,
      verification,
      reason,
      isManagedCoreTunnel: resolved.isManagedCoreTunnel
    })
    return { kind: 'blocked', snapshot }
  }

  if (verification.probe) {
    loop.account = await persistProbeSuccess({
      ctx,
      account: loop.account,
      state,
      probe: verification.probe
    })
  }
  return { kind: 'ready', resolved, currentSlot }
}

async function runSingleCandidateAttempt(params: {
  ctx: RuntimeCoreContext
  ses: SessionLike
  state: AccountRuntimeState
  settings: AppSettings
  loop: LoopMutableState
  triedSlotIds: Set<string>
  originalBinding: SlotBindingSnapshot
  enforceCnLeak: boolean
}): Promise<SingleAttemptStep> {
  const { ctx, ses, state, settings, loop, triedSlotIds, originalBinding, enforceCnLeak } = params
  loop.releaseSlotLease()
  loop.releaseSlotLease = acquireSlotLease(ctx.activeSlotOps, loop.account.proxySlotId)
  if (loop.account.proxySlotId) triedSlotIds.add(loop.account.proxySlotId)
  const currentSlot = loop.account.proxySlotId
    ? ctx.store.getProxySlot(loop.account.proxySlotId)
    : undefined
  loop.assignedSlot = currentSlot
  loop.activeFailoverPolicy = resolveAutoFailoverPolicy(ctx.store, loop.account, currentSlot)

  let resolved: ResolvedAccountProxyTarget
  try {
    resolved = await resolveAccountProxyTarget(ctx, loop.account, settings.isolation)
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    await recordSlotFailure(ctx.store, loop.account.proxySlotId, message)
    const switched = await switchToNextPoolSlot({
      ctx,
      loop,
      settings,
      triedSlotIds,
      failureReason: message,
      failedSlot: currentSlot,
      stopFailedTunnel: Boolean(currentSlot?.coreManaged)
    })
    if (switched) return { kind: 'continue' }
    const finalMessage =
      loop.failoverAttempt > 0
        ? `已尝试自动切换同池 ${loop.failoverAttempt} 个备用节点仍失败（已触发 Fail-Closed）：${message}`
        : message
    await applyFailClosedProxy(ctx, ses, loop.account.id, finalMessage)
    await restoreBindingOnExhaustion(ctx, loop, originalBinding)
    ctx.emitIsolationAlert({
      severity: 'critical',
      accountId: loop.account.id,
      code: 'proxy_fail_closed',
      message: finalMessage,
      timestamp: Date.now()
    })
    loop.releaseSlotLease()
    return { kind: 'blocked', snapshot: ctx.getAccountRuntimeSnapshot(loop.account.id) }
  }

  if (!allowsDirectEgress(loop.account) && !resolved.proxyUrl) {
    loop.releaseSlotLease()
    return {
      kind: 'blocked',
      snapshot: await handleMissingProxyFailClosed({ ctx, ses, account: loop.account })
    }
  }

  return verifyCandidateEgressStep({
    ctx,
    ses,
    state,
    settings,
    loop,
    resolved,
    currentSlot,
    triedSlotIds,
    originalBinding,
    enforceCnLeak
  })
}

export async function resolveAndVerifyAccountProxyLoop(params: {
  ctx: RuntimeCoreContext
  ses: SessionLike
  state: AccountRuntimeState
  settings: AppSettings
  account: MuseAccount
  assignedSlot?: ProxySlot
  managed?: ManagedAccountView
  proxyConfigKey: string
  triedSlotIds: Set<string>
  initialFingerprint: FingerprintProfile
  originalBinding: SlotBindingSnapshot
  switchedFromLabel?: string
  failoverReason?: string
  failoverAttempt: number
}): Promise<ProxyResolutionOutcome | ProxyResolutionBlocked> {
  const { ctx, ses, state, settings, triedSlotIds, initialFingerprint, originalBinding } = params
  const loop: LoopMutableState = {
    account: params.account,
    assignedSlot: params.assignedSlot,
    managed: params.managed,
    proxyConfigKey: params.proxyConfigKey,
    switchedFromLabel: params.switchedFromLabel,
    failoverReason: params.failoverReason,
    failoverAttempt: params.failoverAttempt,
    activeFailoverPolicy: resolveAutoFailoverPolicy(ctx.store, params.account, params.assignedSlot),
    releaseSlotLease: () => undefined
  }
  const enforceCnLeak = providerEnforcesCnLeakBlock(loop.account)

  try {
    while (true) {
      const step = await runSingleCandidateAttempt({
        ctx,
        ses,
        state,
        settings,
        loop,
        triedSlotIds,
        originalBinding,
        enforceCnLeak
      })
      if (step.kind === 'continue') continue
      if (step.kind === 'blocked') return { ok: false, snapshot: step.snapshot }

      loop.managed = await reconcileGeoChange({
        ctx,
        ses,
        account: loop.account,
        initialFingerprint,
        managed: loop.managed
      })
      const { resolved, currentSlot } = step
      return {
        ok: true,
        account: loop.account,
        assignedSlot: loop.assignedSlot,
        managed: loop.managed,
        proxyConfigKey: loop.proxyConfigKey,
        proxyUrl: resolved.proxyUrl,
        relayProxyUrl: resolved.relayProxyUrl,
        isManagedCoreTunnel: resolved.isManagedCoreTunnel,
        outboundInterface: resolved.outboundInterface,
        tunBypassUnavailable: resolved.tunBypassUnavailable,
        proxyProtocol: resolved.protocol ?? currentSlot?.protocol ?? currentSlot?.scheme,
        switchedFromLabel: loop.switchedFromLabel,
        failoverReason: loop.failoverReason,
        failoverAttempt: loop.failoverAttempt,
        activeFailoverPolicy: loop.activeFailoverPolicy,
        releaseSlotLease: loop.releaseSlotLease
      }
    }
  } catch (err) {
    loop.releaseSlotLease()
    throw err
  }
}
