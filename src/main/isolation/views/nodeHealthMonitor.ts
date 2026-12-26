/**
 * Background NIC-change route monitor, periodic node health checks, dead-node in-pool failover,
 * and core-tunnel / local-bridge crash recovery.
 *
 * Responsibility: detect NIC changes, dead nodes, and bridge/core crashes and recover without leaking host IP
 * Features: NIC adapter recovery, periodic dead-node detection, mid-session auto-failover, Fail-Closed crash guard
 * Depends on: node:timers/promises, nodeError, proxyPool, siteProviders, runtimeTypes, runtimeProxyHelpers
 */

import { setTimeout as sleep } from 'node:timers/promises'
import { describeNodeError } from '@shared/nodeError'
import { pickBestSlotInPool } from '@shared/proxyPool'
import { providerEnforcesCnLeakBlock } from '@shared/siteProviders'
import type { IsolationSettings, MuseAccount } from '@shared/types'
import {
  acquireSlotLease,
  applyFailClosedProxy,
  getStaleCoreRoute,
  recordSlotFailure,
  refreshTunBypassIssue,
  resolveAccountProxyTarget,
  resolveAutoFailoverPolicy,
  stopSlotTunnelIfUnused,
  type RuntimeCoreContext
} from './runtimeProxyHelpers'
import {
  getAccountPartition,
  MAX_POOL_FAILOVER_ATTEMPTS,
  NODE_FAILOVER_BACKOFF_MAX_MS,
  NODE_FAILOVER_BACKOFF_MS,
  NODE_HEALTH_FAILURE_THRESHOLD,
  NODE_HEALTH_INTERVAL_MS,
  type FailoverContext,
  type ManagedAccountView
} from './runtimeTypes'

const HEALTH_WAIT_POLL_MS = 50
const NIC_LOST_CONFIRM_CHECKS = 2

export async function reconnectAccountRoute(
  ctx: RuntimeCoreContext,
  managed: ManagedAccountView,
  failoverCtx?: FailoverContext
): Promise<void> {
  const account = ctx.store.getAccount(managed.accountId)
  if (!account) return
  await ctx.prepareAccountView(account, managed.loadedEntryUrl, failoverCtx)
  ctx.syncAttachedViews()
  ctx.emitRuntimeUpdated()
}

export async function handleBridgeCrash(
  ctx: RuntimeCoreContext,
  accountId: string,
  err: Error
): Promise<void> {
  const partition = getAccountPartition(accountId)
  const ses = ctx.views.get(accountId)?.session ?? ctx.deps.fromPartition(partition)
  const reason = `Local proxy bridge crashed (Fail-Closed activated): ${err.message}`
  const managed = ctx.views.get(accountId)
  if (managed) managed.proxyReady = false
  await applyFailClosedProxy(ctx, ses, accountId, reason)
  ctx.emitIsolationAlert({
    severity: 'critical',
    accountId,
    code: 'proxy_fail_closed',
    message: reason,
    timestamp: Date.now()
  })
  ctx.emitRuntimeUpdated()
}

async function failClosedAccountAfterTunnelCrash(params: {
  ctx: RuntimeCoreContext
  account: MuseAccount
  slotId: string
  crashedSlot?: { poolId?: string }
  reason: string
}): Promise<boolean> {
  const { ctx, account, slotId, crashedSlot, reason } = params
  const ses =
    ctx.views.get(account.id)?.session ?? ctx.deps.fromPartition(getAccountPartition(account.id))
  const managed = ctx.views.get(account.id)
  if (managed) managed.proxyReady = false
  await ctx.bridgeManager.stop(account.id).catch(() => undefined)
  await applyFailClosedProxy(ctx, ses, account.id, reason)
  ctx.emitIsolationAlert({
    severity: 'critical',
    accountId: account.id,
    code: 'proxy_fail_closed',
    message: reason,
    detail: { proxySlotId: slotId },
    timestamp: Date.now()
  })
  const policy = resolveAutoFailoverPolicy(ctx.store, account, crashedSlot)
  // Accounts that are not open pick a working node when they are next opened.
  return Boolean(
    policy.enabled && policy.poolId && managed && !managed.view.webContents.isDestroyed()
  )
}

export async function handleCoreTunnelCrash(
  ctx: RuntimeCoreContext,
  slotId: string,
  err: Error
): Promise<void> {
  const crashedSlot = ctx.store.getProxySlot(slotId)
  const affectedAccounts = ctx.store.listAccounts().filter((acc) => acc.proxySlotId === slotId)
  const reason = `内置代理核心隧道异常中断（已触发 Fail-Closed 断网保护）：${err.message}`
  const failoverTargets: MuseAccount[] = []

  for (const account of affectedAccounts) {
    const shouldFailover = await failClosedAccountAfterTunnelCrash({
      ctx,
      account,
      slotId,
      crashedSlot,
      reason
    })
    if (shouldFailover) failoverTargets.push(account)
  }
  ctx.emitRuntimeUpdated()
  if (failoverTargets.length === 0) return

  const crashedLabel =
    crashedSlot?.label || (crashedSlot ? `${crashedSlot.host}:${crashedSlot.port}` : slotId)
  for (const acc of failoverTargets) {
    // A launch already in flight would swallow the failover request, so let it finish first.
    await ctx.preparing.get(acc.id)?.catch(() => undefined)
    const latest = ctx.store.getAccount(acc.id)
    const managed = ctx.views.get(acc.id)
    if (!latest || !managed || latest.proxySlotId !== slotId) continue
    await ctx
      .prepareAccountView(latest, managed.loadedEntryUrl, {
        excludeSlotIds: new Set([slotId]),
        failoverFromLabel: crashedLabel,
        failoverReason: `隧道异常中断：${err.message}`
      })
      .catch(() => undefined)
  }
  ctx.emitRuntimeUpdated()
}

export function canCheckNodeHealth(ctx: RuntimeCoreContext, managed: ManagedAccountView): boolean {
  return (
    managed.proxyReady &&
    Boolean(managed.proxySlotId && managed.upstreamProxyUrl) &&
    ctx.views.get(managed.accountId) === managed &&
    !managed.view.webContents.isDestroyed() &&
    !ctx.preparing.has(managed.accountId) &&
    ctx.states.get(managed.accountId)?.proxyStatus === 'connected' &&
    !getStaleCoreRoute(ctx, managed)
  )
}

function markNodeReachable(ctx: RuntimeCoreContext, managed: ManagedAccountView): void {
  managed.healthFailures = 0
  managed.nextHealthCheckAt = Date.now() + NODE_HEALTH_INTERVAL_MS
  managed.nextFailoverAt = 0
  managed.failoverBackoffMs = NODE_FAILOVER_BACKOFF_MS
  const state = ctx.getOrCreateState(managed.accountId)
  if (!state.nodeUnreachable) {
    if (state.pageLoadError && !state.pageLoadError.nodeOk) {
      state.pageLoadError = { ...state.pageLoadError, nodeOk: true }
      ctx.emitRuntimeUpdated()
    }
    return
  }
  state.nodeUnreachable = undefined
  if (state.pageLoadError) managed.view.webContents.reload()
  ctx.emitRuntimeUpdated()
}

async function checkSlotReachable(
  ctx: RuntimeCoreContext,
  account: MuseAccount,
  slotId: string,
  isolation: IsolationSettings
): Promise<{ ok: boolean; error?: string }> {
  const releaseLease = acquireSlotLease(ctx.activeSlotOps, slotId)
  let result: { ok: boolean; error?: string }
  try {
    const target = await resolveAccountProxyTarget(
      ctx,
      { ...account, proxySlotId: slotId },
      isolation
    )
    result = target.proxyUrl
      ? await ctx.checkNodeReachable({
          proxyUrl: target.proxyUrl,
          relayProxyUrl: target.relayProxyUrl
        })
      : { ok: false, error: 'Proxy URL unavailable' }
  } catch (err) {
    result = { ok: false, error: err instanceof Error ? err.message : String(err) }
  } finally {
    releaseLease()
  }
  if (!result.ok) await stopSlotTunnelIfUnused(ctx, slotId, account.id)
  return result
}

function isFailoverTargetStale(
  ctx: RuntimeCoreContext,
  managed: ManagedAccountView,
  accountId: string,
  deadSlotId: string
): boolean {
  return (
    ctx.isDisposed() ||
    !canCheckNodeHealth(ctx, managed) ||
    ctx.store.getAccount(accountId)?.proxySlotId !== deadSlotId
  )
}

function formatDeadSlotLabel(ctx: RuntimeCoreContext, deadSlotId: string): string {
  const deadSlot = ctx.store.getProxySlot(deadSlotId)
  return deadSlot?.label || (deadSlot ? `${deadSlot.host}:${deadSlot.port}` : deadSlotId)
}

async function failoverFromDeadNode(params: {
  ctx: RuntimeCoreContext
  managed: ManagedAccountView
  account: MuseAccount
  poolId: string
  error: string
}): Promise<boolean> {
  const { ctx, managed, account, poolId, error } = params
  const deadSlotId = account.proxySlotId!
  const isolation = ctx.store.getSettings().isolation
  const excluded = new Set([deadSlotId])
  const failed: Array<{ slotId: string; error: string }> = [{ slotId: deadSlotId, error }]

  for (let attempt = 0; attempt < MAX_POOL_FAILOVER_ATTEMPTS; attempt += 1) {
    const candidate = pickBestSlotInPool(ctx.store.listProxySlots(), poolId, {
      excludeSlotIds: excluded,
      excludeCnLeaked: providerEnforcesCnLeakBlock(account),
      maxAccountsPerProxy: isolation.maxAccountsPerProxy,
      forAccountId: account.id
    })
    if (!candidate) return false

    const check = await checkSlotReachable(ctx, account, candidate.id, isolation)
    if (isFailoverTargetStale(ctx, managed, account.id, deadSlotId)) {
      if (check.ok) await stopSlotTunnelIfUnused(ctx, candidate.id, account.id)
      return true
    }
    if (!check.ok) {
      excluded.add(candidate.id)
      failed.push({ slotId: candidate.id, error: check.error ?? 'Proxy connection failed' })
      continue
    }

    // One node answers, so the others really are down rather than the host being offline.
    for (const entry of failed) await recordSlotFailure(ctx.store, entry.slotId, entry.error)
    await reconnectAccountRoute(ctx, managed, {
      excludeSlotIds: excluded,
      failoverFromLabel: formatDeadSlotLabel(ctx, deadSlotId),
      failoverReason: `使用途中节点无响应：${error}`
    })
    if (ctx.store.getAccount(account.id)?.proxySlotId !== candidate.id) {
      await stopSlotTunnelIfUnused(ctx, candidate.id, account.id)
    }
    return true
  }
  return false
}

function emitNodeUnreachableAlert(params: {
  ctx: RuntimeCoreContext
  account: MuseAccount
  slotLabel: string
  cause: string
  error: string
  failoverEnabled: boolean
}): void {
  const { ctx, account, slotLabel, cause, error, failoverEnabled } = params
  const targetDesc = providerEnforcesCnLeakBlock(account)
    ? '可连通的未送中节点'
    : '可连通的备用节点'
  ctx.emitIsolationAlert({
    severity: 'warning',
    accountId: account.id,
    code: 'proxy_node_unreachable',
    message: failoverEnabled
      ? `节点「${slotLabel}」无响应（${cause}），同代理池内也没有${targetDesc}，本机可能已断网。账号仍绑定原节点，不会改走本机网络，恢复后自动继续`
      : `节点「${slotLabel}」无响应：${cause}。账号不会改走本机网络，节点恢复后自动继续；也可以更换节点，或开启同池自动切换`,
    detail: { proxySlotId: account.proxySlotId, error },
    timestamp: Date.now()
  })
}

async function attemptFailoverWithBackoff(params: {
  ctx: RuntimeCoreContext
  managed: ManagedAccountView
  account: MuseAccount
  poolId?: string
  enabled: boolean
  error: string
}): Promise<boolean> {
  const { ctx, managed, account, poolId, enabled, error } = params
  if (!enabled || !poolId || Date.now() < managed.nextFailoverAt) return false
  if (await failoverFromDeadNode({ ctx, managed, account, poolId, error })) return true
  managed.nextFailoverAt = Date.now() + managed.failoverBackoffMs
  managed.failoverBackoffMs = Math.min(managed.failoverBackoffMs * 2, NODE_FAILOVER_BACKOFF_MAX_MS)
  return false
}

async function handleNodeCheckFailure(
  ctx: RuntimeCoreContext,
  managed: ManagedAccountView,
  error: string
): Promise<void> {
  managed.healthFailures += 1
  if (managed.healthFailures < NODE_HEALTH_FAILURE_THRESHOLD) {
    managed.nextHealthCheckAt = 0
    return
  }
  managed.nextHealthCheckAt = Date.now() + NODE_HEALTH_INTERVAL_MS

  const account = ctx.store.getAccount(managed.accountId)
  if (!account?.proxySlotId || account.proxySlotId !== managed.proxySlotId) return
  const slot = ctx.store.getProxySlot(account.proxySlotId)
  const policy = resolveAutoFailoverPolicy(ctx.store, account, slot)
  const state = ctx.getOrCreateState(account.id)
  const firstReport = !state.nodeUnreachable
  const cause = describeNodeError(error)
  const message = `代理节点无响应：${cause}`
  if (state.nodeUnreachable?.message !== message) {
    state.nodeUnreachable = { since: state.nodeUnreachable?.since ?? Date.now(), message }
    ctx.emitRuntimeUpdated()
  }

  const switched = await attemptFailoverWithBackoff({
    ctx,
    managed,
    account,
    poolId: policy.poolId,
    enabled: policy.enabled,
    error
  })
  if (switched) return
  if (!firstReport || !ctx.states.get(account.id)?.nodeUnreachable) return
  emitNodeUnreachableAlert({
    ctx,
    account,
    slotLabel: formatDeadSlotLabel(ctx, account.proxySlotId),
    cause,
    error,
    failoverEnabled: policy.enabled
  })
}

async function checkNodeGroupHealth(
  ctx: RuntimeCoreContext,
  group: readonly ManagedAccountView[]
): Promise<void> {
  const { upstreamProxyUrl, upstreamRelayUrl } = group[0]!
  const result = await ctx
    .checkNodeReachable({ proxyUrl: upstreamProxyUrl!, relayProxyUrl: upstreamRelayUrl })
    .catch((err) => ({ ok: false, error: err instanceof Error ? err.message : String(err) }))

  for (const managed of group) {
    if (ctx.isDisposed() || !canCheckNodeHealth(ctx, managed)) continue
    if (managed.upstreamProxyUrl !== upstreamProxyUrl) continue
    if (result.ok) {
      markNodeReachable(ctx, managed)
    } else {
      await handleNodeCheckFailure(ctx, managed, result.error ?? 'Proxy connection failed')
    }
  }
}

export class RuntimeHealthMonitor {
  private networkMonitor?: ReturnType<typeof setInterval>
  private networkCheckRunning = false
  private healthCheckRunning = false

  constructor(private readonly ctx: RuntimeCoreContext) {}

  start(intervalMs: number): void {
    if (this.networkMonitor) return
    this.networkMonitor = setInterval(() => {
      void this.checkNetworkRoutes()
      void this.checkNodeHealth()
    }, intervalMs)
    this.networkMonitor.unref?.()
  }

  stop(): void {
    if (!this.networkMonitor) return
    clearInterval(this.networkMonitor)
    this.networkMonitor = undefined
  }

  async checkNetworkRoutes(): Promise<void> {
    if (this.networkCheckRunning || this.ctx.views.size === 0) return
    this.networkCheckRunning = true
    try {
      let issuesChanged = false
      for (const managed of Array.from(this.ctx.views.values())) {
        const { accountId } = managed
        if (this.ctx.views.get(accountId) !== managed || this.ctx.preparing.has(accountId)) continue
        const stale = getStaleCoreRoute(this.ctx, managed)
        if (stale === 'nic_lost') {
          managed.nicLostChecks += 1
          if (managed.nicLostChecks < NIC_LOST_CONFIRM_CHECKS) continue
        } else {
          managed.nicLostChecks = 0
        }
        if (stale) {
          await reconnectAccountRoute(this.ctx, managed).catch((err) => {
            console.warn(`[MuseIsle] Failed to reconnect account route ${accountId}:`, err)
          })
        } else if (refreshTunBypassIssue(this.ctx, accountId)) {
          issuesChanged = true
        }
      }
      if (issuesChanged) this.ctx.emitRuntimeUpdated()
    } finally {
      this.networkCheckRunning = false
    }
  }

  async checkNodeHealth(): Promise<void> {
    if (this.healthCheckRunning || this.ctx.isDisposed()) return
    const now = Date.now()
    const groups = new Map<string, ManagedAccountView[]>()
    for (const managed of this.ctx.views.values()) {
      if (!canCheckNodeHealth(this.ctx, managed)) continue
      const key = `${managed.proxySlotId}|${managed.upstreamProxyUrl}`
      groups.set(key, [...(groups.get(key) ?? []), managed])
    }
    const due = Array.from(groups.values()).filter((g) => g.some((m) => m.nextHealthCheckAt <= now))
    if (due.length === 0) return

    this.healthCheckRunning = true
    try {
      await Promise.all(due.map((group) => checkNodeGroupHealth(this.ctx, group)))
    } finally {
      this.healthCheckRunning = false
    }
  }

  async checkOpenAccountNode(accountId: string): Promise<void> {
    while (this.healthCheckRunning) await sleep(HEALTH_WAIT_POLL_MS)
    const managed = this.ctx.views.get(accountId)
    if (this.ctx.isDisposed() || !managed || !canCheckNodeHealth(this.ctx, managed)) return
    managed.healthFailures = Math.max(managed.healthFailures, NODE_HEALTH_FAILURE_THRESHOLD - 1)
    managed.nextFailoverAt = 0
    this.healthCheckRunning = true
    try {
      await checkNodeGroupHealth(this.ctx, [managed])
    } finally {
      this.healthCheckRunning = false
    }
  }
}
