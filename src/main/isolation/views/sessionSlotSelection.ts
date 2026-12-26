/**
 * Initial pool slot selection, probe persistence, and geo-change reconciliation during view preparation.
 *
 * Responsibility: pick initial pool slots on launch/failover, persist probe/CN-leak results, and reconcile geo fingerprint updates
 * Features: pool slot selection, CN-leak result caching, geo-aligned fingerprint updates
 * Depends on: siteProviders, oauthGuard, runtimeProvider, runtimeTypes, runtimeProxyHelpers
 */

import { providerEnforcesCnLeakBlock } from '@shared/siteProviders'
import type { AppSettings, FingerprintProfile, MuseAccount, ProxySlot } from '@shared/types'
import type { AccountEgressVerification } from '../proxy/proxyHealthCheck'
import { installSessionHeaderGuard } from './oauthGuard'
import type { SessionLike } from './runtimeProvider'
import {
  applyFailClosedProxy,
  resolveAutoFailoverPolicy,
  type RuntimeCoreContext
} from './runtimeProxyHelpers'
import type { AccountRuntimeState, FailoverContext, ManagedAccountView } from './runtimeTypes'

export interface InitialSlotPickResult {
  blocked: boolean
  account: MuseAccount
  assignedSlot?: ProxySlot
  switchedFromLabel?: string
  failoverAttempt: number
}

export function formatSlotLabel(slot: ProxySlot | undefined, fallbackId?: string | null): string {
  if (slot?.label) return slot.label
  if (slot) return `${slot.host}:${slot.port}`
  return fallbackId ?? '原节点'
}

async function pickInitialUnassignedSlot(params: {
  ctx: RuntimeCoreContext
  account: MuseAccount
  assignedSlot?: ProxySlot
  settings: AppSettings
  triedSlotIds: Set<string>
  failoverCtx?: FailoverContext
}): Promise<InitialSlotPickResult> {
  const { ctx, settings, triedSlotIds, failoverCtx } = params
  let { account, assignedSlot } = params
  const enforceCnLeak = providerEnforcesCnLeakBlock(account)
  const policy = resolveAutoFailoverPolicy(ctx.store, account, assignedSlot)
  const picked = await ctx.store
    .assignBestSlotFromPool(account.id, account.proxyPoolId!, {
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
    ctx.onAccountUpdated?.(account)
  }
  return {
    blocked: false,
    account,
    assignedSlot,
    switchedFromLabel: failoverCtx?.failoverFromLabel,
    failoverAttempt: 0
  }
}

async function pickReplacementForExcludedSlot(params: {
  ctx: RuntimeCoreContext
  ses: SessionLike
  account: MuseAccount
  assignedSlot?: ProxySlot
  triedSlotIds: Set<string>
  failoverCtx?: FailoverContext
}): Promise<InitialSlotPickResult> {
  const { ctx, ses, account, assignedSlot, triedSlotIds, failoverCtx } = params
  const enforceCnLeak = providerEnforcesCnLeakBlock(account)
  const policy = resolveAutoFailoverPolicy(ctx.store, account, assignedSlot)
  if (!policy.enabled || !policy.poolId) {
    return {
      blocked: false,
      account,
      assignedSlot,
      switchedFromLabel: failoverCtx?.failoverFromLabel,
      failoverAttempt: 0
    }
  }
  const picked = await ctx.store
    .assignBestSlotFromPool(account.id, policy.poolId, {
      excludeSlotIds: triedSlotIds,
      excludeCnLeaked: enforceCnLeak,
      preservePoolBinding: Boolean(account.proxyPoolId)
    })
    .catch(() => null)
  if (!picked) {
    const poolName = policy.poolName ?? policy.poolId
    const reason = enforceCnLeak
      ? `同代理池「${poolName}」内暂无可用的未送中备用节点（已维持 Fail-Closed 断网保护）`
      : `同代理池「${poolName}」内暂无可用的备用节点（已维持 Fail-Closed 断网保护）`
    await applyFailClosedProxy(ctx, ses, account.id, reason)
    return { blocked: true, account, assignedSlot, failoverAttempt: 0 }
  }
  const switchedFromLabel =
    failoverCtx?.failoverFromLabel ?? formatSlotLabel(assignedSlot, account.proxySlotId)
  ctx.onAccountUpdated?.(picked.account)
  return {
    blocked: false,
    account: picked.account,
    assignedSlot: picked.slot,
    switchedFromLabel,
    failoverAttempt: 1
  }
}

export function needsInitialPoolSlotPick(
  account: MuseAccount,
  triedSlotIds: ReadonlySet<string>
): boolean {
  return Boolean(
    (!account.proxySlotId && account.proxyPoolId) ||
    (account.proxySlotId && triedSlotIds.has(account.proxySlotId))
  )
}

export async function pickInitialPoolSlotIfNeeded(params: {
  ctx: RuntimeCoreContext
  ses: SessionLike
  account: MuseAccount
  settings: AppSettings
  triedSlotIds: Set<string>
  failoverCtx?: FailoverContext
}): Promise<InitialSlotPickResult> {
  const { ctx, ses, account, settings, triedSlotIds, failoverCtx } = params
  const assignedSlot = account.proxySlotId ? ctx.store.getProxySlot(account.proxySlotId) : undefined

  if (!account.proxySlotId && account.proxyPoolId) {
    return pickInitialUnassignedSlot({
      ctx,
      account,
      assignedSlot,
      settings,
      triedSlotIds,
      failoverCtx
    })
  }
  if (account.proxySlotId && triedSlotIds.has(account.proxySlotId)) {
    return pickReplacementForExcludedSlot({
      ctx,
      ses,
      account,
      assignedSlot,
      triedSlotIds,
      failoverCtx
    })
  }
  return {
    blocked: false,
    account,
    assignedSlot,
    switchedFromLabel: failoverCtx?.failoverFromLabel,
    failoverAttempt: 0
  }
}

export async function persistProbeSuccess(params: {
  ctx: RuntimeCoreContext
  account: MuseAccount
  state: AccountRuntimeState
  probe: NonNullable<AccountEgressVerification['probe']>
}): Promise<MuseAccount> {
  const { ctx, account, state, probe } = params
  state.verifiedExitIp = probe.exitIp
  state.verifiedCountry = probe.country
  if (probe.cnLeakStatus) {
    state.cnLeakStatus = probe.cnLeakStatus
    state.igCountryCode = probe.igCountryCode
  }
  state.latencyMs = probe.latencyMs
  state.checkedAt = probe.checkedAt

  const updatedAccount = await ctx.store
    .updateAccount(account.id, {
      lastVerifiedExitIp: probe.exitIp ?? null,
      lastVerifiedCountry: probe.country ?? null,
      lastLatencyMs: probe.latencyMs,
      lastVerifiedAt: probe.checkedAt
    })
    .catch(() => undefined)

  if (account.proxySlotId) {
    await ctx.store
      .updateProxySlot(account.proxySlotId, {
        lastExitIp: probe.exitIp,
        lastCountry: probe.country,
        lastLatencyMs: probe.latencyMs,
        lastCheckedAt: probe.checkedAt,
        ...(probe.cnLeakStatus
          ? {
              lastCnLeakStatus: probe.cnLeakStatus,
              lastIgCountryCode: probe.igCountryCode,
              lastCnLeakError: probe.cnLeakError,
              lastCnLeakCheckedAt: probe.checkedAt
            }
          : {}),
        lastError: undefined
      })
      .catch(() => undefined)
  }

  if (updatedAccount) {
    ctx.onAccountUpdated?.(updatedAccount)
    return updatedAccount
  }
  return account
}

export async function persistCnLeakFailureProbe(
  ctx: RuntimeCoreContext,
  slotId: string | null,
  probe: AccountEgressVerification['probe']
): Promise<void> {
  if (!slotId || !probe?.cnLeakStatus) return
  await ctx.store
    .updateProxySlot(slotId, {
      lastExitIp: probe.exitIp,
      lastCountry: probe.country,
      lastLatencyMs: probe.latencyMs,
      lastCheckedAt: probe.checkedAt,
      lastCnLeakStatus: probe.cnLeakStatus,
      lastIgCountryCode: probe.igCountryCode,
      lastCnLeakError: probe.cnLeakError,
      lastCnLeakCheckedAt: probe.checkedAt
    })
    .catch(() => undefined)
}

export async function reconcileGeoChange(params: {
  ctx: RuntimeCoreContext
  ses: SessionLike
  account: MuseAccount
  initialFingerprint: FingerprintProfile
  managed?: ManagedAccountView
}): Promise<ManagedAccountView | undefined> {
  const { ctx, ses, account, initialFingerprint } = params
  const geoChanged =
    initialFingerprint.timezone !== account.fingerprint.timezone ||
    initialFingerprint.locale !== account.fingerprint.locale ||
    initialFingerprint.acceptLanguage !== account.fingerprint.acceptLanguage
  if (!geoChanged) return params.managed

  installSessionHeaderGuard(ses, account.fingerprint, ctx.buildPermissionGuardOptions(account.id))
  if (params.managed) {
    await ctx.destroyAccountView(account.id, { preserveCoreTunnel: true }).catch(() => undefined)
    return undefined
  }
  return params.managed
}
