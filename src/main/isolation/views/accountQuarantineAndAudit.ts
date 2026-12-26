/**
 * Account proxy quarantine, partition purge, and on-demand exit-IP collision verification.
 *
 * Responsibility: execute fail-closed quarantine across shared-slot peers, wipe partition storage, and run collision checks
 * Features: anti-chain-ban quarantine, partition purge, exit-IP collision verification
 * Depends on: nodeError, siteProviders, oauthGuard, runtimeTypes, runtimeProxyHelpers
 */

import { describeNodeError } from '@shared/nodeError'
import { providerEnforcesCnLeakBlock } from '@shared/siteProviders'
import type { AppSettings, ExitIpCollisionCheck, MuseAccount, ProxySlot } from '@shared/types'
import type { AccountEgressVerification } from '../proxy/proxyHealthCheck'
import { installSessionHeaderGuard } from './oauthGuard'
import {
  acquireSlotLease,
  applyFailClosedProxy,
  resolveAccountProxyTarget,
  stopSlotTunnelIfUnused,
  type RuntimeCoreContext
} from './runtimeProxyHelpers'
import {
  allowsDirectEgress,
  getAccountPartition,
  type ResolvedAccountProxyTarget
} from './runtimeTypes'

async function failClosedQuarantinedPeers(params: {
  ctx: RuntimeCoreContext
  sourceAccountId: string
  sourceAccountName: string
  proxySlotId?: string
  affectedAccountIds: readonly string[]
  reason: string
}): Promise<void> {
  const { ctx, sourceAccountId, sourceAccountName, proxySlotId, affectedAccountIds, reason } =
    params
  const peerReason = `Shared proxy slot was quarantined due to account ${sourceAccountName}: ${reason}`
  for (const peerId of affectedAccountIds) {
    const peerSes =
      ctx.views.get(peerId)?.session ?? ctx.deps.fromPartition(getAccountPartition(peerId))
    await applyFailClosedProxy(ctx, peerSes, peerId, peerReason)
    await ctx.bridgeManager.stop(peerId).catch(() => undefined)
    const peerManaged = ctx.views.get(peerId)
    if (peerManaged) peerManaged.proxyReady = false
    const updatedPeer = ctx.store.getAccount(peerId)
    if (updatedPeer) ctx.onAccountUpdated?.(updatedPeer)
    ctx.emitIsolationAlert({
      severity: 'warning',
      accountId: peerId,
      code: 'shared_proxy_quarantined',
      message: peerReason,
      detail: { sourceAccountId, proxySlotId },
      timestamp: Date.now()
    })
  }
}

export async function quarantineAccountProxyFlow(
  ctx: RuntimeCoreContext,
  accountId: string,
  reason = 'Account flagged or proxy compromised'
): Promise<{ account: MuseAccount; proxySlot?: ProxySlot; affectedAccountIds: string[] }> {
  const ses =
    ctx.views.get(accountId)?.session ?? ctx.deps.fromPartition(getAccountPartition(accountId))
  const prevAccount = ctx.store.getAccount(accountId)

  await applyFailClosedProxy(ctx, ses, accountId, reason)
  await ctx.bridgeManager.stop(accountId).catch(() => undefined)
  if (prevAccount?.proxySlotId) {
    await ctx.coreManager?.stopSlotTunnel(prevAccount.proxySlotId).catch(() => undefined)
  }
  const managed = ctx.views.get(accountId)
  if (managed) managed.proxyReady = false

  const result = await ctx.store.quarantineAccount(accountId, reason)
  await failClosedQuarantinedPeers({
    ctx,
    sourceAccountId: accountId,
    sourceAccountName: result.account.name,
    proxySlotId: result.proxySlot?.id,
    affectedAccountIds: result.affectedAccountIds,
    reason
  })

  ctx.emitIsolationAlert({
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
  ctx.emitRuntimeUpdated()
  return result
}

export async function purgeAccountPartitionFlow(
  ctx: RuntimeCoreContext,
  accountId: string,
  clearLayout: (id: string) => void
): Promise<void> {
  const ses =
    ctx.views.get(accountId)?.session ?? ctx.deps.fromPartition(getAccountPartition(accountId))
  clearLayout(accountId)
  await ctx.destroyAccountView(accountId)

  for (const cleanup of [
    () => ses.closeAllConnections(),
    () => ses.clearStorageData?.(),
    () => ses.clearCache?.(),
    () => ses.clearAuthCache?.()
  ]) {
    try {
      await cleanup()
    } catch {
      // Ignore partition storage/cache cleanup errors on torn-down sessions.
    }
  }

  ctx.states.delete(accountId)
  ctx.emitRuntimeUpdated()
}

async function applyFailedCollisionCnLeakUpdate(
  ctx: RuntimeCoreContext,
  account: MuseAccount,
  probe: AccountEgressVerification['probe']
): Promise<void> {
  if (!account.proxySlotId || !probe?.cnLeakStatus) return
  const state = ctx.getOrCreateState(account.id, account)
  state.cnLeakStatus = probe.cnLeakStatus
  state.igCountryCode = probe.igCountryCode
  await ctx.store
    .updateProxySlot(account.proxySlotId, {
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
  ctx.emitRuntimeUpdated()
}

async function syncAccountGeoAfterCollisionProbe(
  ctx: RuntimeCoreContext,
  account: MuseAccount,
  probe: NonNullable<AccountEgressVerification['probe']>
): Promise<void> {
  const prevFp = account.fingerprint
  const updatedAccount = await ctx.store
    .updateAccount(account.id, {
      lastVerifiedExitIp: probe.exitIp ?? null,
      lastVerifiedCountry: probe.country ?? null,
      lastLatencyMs: probe.latencyMs,
      lastVerifiedAt: probe.checkedAt
    })
    .catch(() => undefined)

  if (account.proxySlotId && probe.cnLeakStatus) {
    await ctx.store
      .updateProxySlot(account.proxySlotId, {
        lastCnLeakStatus: probe.cnLeakStatus,
        lastIgCountryCode: probe.igCountryCode,
        lastCnLeakError: probe.cnLeakError,
        lastCnLeakCheckedAt: probe.checkedAt
      })
      .catch(() => undefined)
  }
  if (!updatedAccount) return

  const geoChanged =
    prevFp.timezone !== updatedAccount.fingerprint.timezone ||
    prevFp.locale !== updatedAccount.fingerprint.locale ||
    prevFp.acceptLanguage !== updatedAccount.fingerprint.acceptLanguage
  if (geoChanged) {
    const ses = ctx.deps.fromPartition(getAccountPartition(account.id))
    installSessionHeaderGuard(
      ses,
      updatedAccount.fingerprint,
      ctx.buildPermissionGuardOptions(account.id)
    )
    await ctx.destroyAccountView(account.id).catch(() => undefined)
  }
  ctx.onAccountUpdated?.(updatedAccount)
}

async function applyPassedCollisionProbeUpdate(
  ctx: RuntimeCoreContext,
  account: MuseAccount,
  verification: AccountEgressVerification
): Promise<void> {
  const state = ctx.getOrCreateState(account.id, account)
  const probe = verification.probe
  if (probe) {
    state.verifiedExitIp = probe.exitIp
    state.verifiedCountry = probe.country
    state.cnLeakStatus = probe.cnLeakStatus ?? state.cnLeakStatus
    state.igCountryCode = probe.igCountryCode ?? state.igCountryCode
    state.latencyMs = probe.latencyMs
    state.checkedAt = probe.checkedAt
    await syncAccountGeoAfterCollisionProbe(ctx, account, probe)
  }

  const wasBlocked =
    state.liveState === 'blocked' ||
    state.liveState === 'error' ||
    state.proxyStatus === 'blocked_fail_closed' ||
    state.proxyStatus === 'error'
  if (wasBlocked) {
    state.liveState = 'offline'
    state.proxyStatus = allowsDirectEgress(account) ? 'direct' : 'standby'
    state.lastError = undefined
  }
  ctx.emitRuntimeUpdated()
}

async function assignPoolSlotForCollisionIfNeeded(
  ctx: RuntimeCoreContext,
  account: MuseAccount,
  excludeCnLeaked: boolean
): Promise<MuseAccount> {
  if (account.proxySlotId || !account.proxyPoolId) return account
  const picked = await ctx.store
    .assignBestSlotFromPool(account.id, account.proxyPoolId, {
      excludeCnLeaked,
      preservePoolBinding: true
    })
    .catch(() => null)
  if (!picked) return account
  ctx.onAccountUpdated?.(picked.account)
  return picked.account
}

async function verifyCollisionEgress(params: {
  ctx: RuntimeCoreContext
  account: MuseAccount
  resolved: ResolvedAccountProxyTarget
  isolation: AppSettings['isolation']
  enforceCnLeak: boolean
}): Promise<ExitIpCollisionCheck> {
  const { ctx, account, resolved, isolation, enforceCnLeak } = params
  const checkCn = Boolean(
    enforceCnLeak && (isolation.checkCnLeakOnProbe ?? isolation.blockCnLeakedProxy)
  )
  const verification = await ctx.verifyEgressFn({
    account,
    proxyUrl: resolved.proxyUrl,
    relayProxyUrl: resolved.relayProxyUrl,
    isManagedCoreTunnel: resolved.isManagedCoreTunnel,
    checkCnLeak: checkCn,
    blockCnLeakedProxy: Boolean(enforceCnLeak && isolation.blockCnLeakedProxy),
    otherAccounts: ctx.store.listAccounts(),
    enforceExitIpCheck: isolation.enforceExitIpCheck,
    blockDirectIpMatch: Boolean(isolation.blockDirectIpMatch),
    maxAccountsPerProxy: isolation.maxAccountsPerProxy
  })
  if (verification.directExitIp) ctx.setLastDirectExitIp(verification.directExitIp)

  if (!verification.ok) {
    await applyFailedCollisionCnLeakUpdate(ctx, account, verification.probe)
    return verification.probe?.ok
      ? verification.collision
      : { ...verification.collision, message: describeNodeError(verification.error) }
  }

  if (account.health !== 'quarantined' && account.health !== 'banned') {
    await applyPassedCollisionProbeUpdate(ctx, account, verification)
  }
  return verification.collision
}

export async function checkAccountCollisionFlow(
  ctx: RuntimeCoreContext,
  accountId: string
): Promise<ExitIpCollisionCheck> {
  const initialAccount = ctx.store.getAccount(accountId)
  if (!initialAccount) throw new Error(`Account not found: ${accountId}`)
  const { isolation } = ctx.store.getSettings()
  const enforceCnLeak = providerEnforcesCnLeakBlock(initialAccount)
  const account = await assignPoolSlotForCollisionIfNeeded(
    ctx,
    initialAccount,
    Boolean(enforceCnLeak && isolation.blockCnLeakedProxy)
  )

  const releaseSlotLease = acquireSlotLease(ctx.activeSlotOps, account.proxySlotId)
  let resolved: ResolvedAccountProxyTarget | undefined
  try {
    try {
      resolved = await resolveAccountProxyTarget(ctx, account, isolation)
    } catch (err) {
      return {
        ok: false,
        reason: 'probe_failed',
        message: err instanceof Error ? err.message : String(err)
      }
    }
    return await verifyCollisionEgress({ ctx, account, resolved, isolation, enforceCnLeak })
  } finally {
    releaseSlotLease()
    if (resolved?.isManagedCoreTunnel && account.proxySlotId) {
      await stopSlotTunnelIfUnused(ctx, account.proxySlotId)
    }
  }
}
