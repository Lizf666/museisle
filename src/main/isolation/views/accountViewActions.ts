/**
 * Account view maintenance operations (reload, navigate, global proxy setting rebuilds, credential updates, network audit).
 *
 * Responsibility: execute imperative runtime view actions delegated by `ElectronIsolatedRuntime`
 * Features: reload/navigate recovery, proxy setting reload, credential rotation reconnect, live network audit
 * Depends on: proxyIpUsage, proxyPool, siteProviders, nodeHealthMonitor, runtimeProxyHelpers, runtimeTypes, urlConfinement, viewAttachment
 */

import { getAccountIpUsage } from '@shared/proxyIpUsage'
import { normalizeSlotPoolId } from '@shared/proxyPool'
import { providerEnforcesCnLeakBlock } from '@shared/siteProviders'
import type { MuseAccount, NetworkAuditSnapshot } from '@shared/types'
import { reconnectAccountRoute, type RuntimeHealthMonitor } from './nodeHealthMonitor'
import { getStaleCoreRoute, type RuntimeCoreContext } from './runtimeProxyHelpers'
import { buildNetworkAuditSnapshot, buildRuntimeExitIpMap } from './runtimeTypes'
import { isLoopbackHostUrl } from './urlConfinement'
import type { ViewAttachmentController } from './viewAttachment'

export async function reloadAccountView(
  ctx: RuntimeCoreContext,
  attachment: ViewAttachmentController,
  accountId: string
): Promise<void> {
  const account = ctx.store.getAccount(accountId)
  if (!account) throw new Error(`Account not found: ${accountId}`)

  let managed = ctx.views.get(accountId)
  const nodeUnreachable = Boolean(ctx.states.get(accountId)?.nodeUnreachable)
  if (managed) {
    managed.nextHealthCheckAt = 0
    managed.nextFailoverAt = 0
  }
  if (managed && (nodeUnreachable || getStaleCoreRoute(ctx, managed))) {
    managed.proxyConfigKey = ''
    const snapshot = await ctx.prepareAccountView(account, true)
    if (snapshot.network.proxyStatus !== 'connected') {
      attachment.syncAttachedViews()
      ctx.emitRuntimeUpdated()
      return
    }
    managed = ctx.views.get(accountId)
  }

  const needsPrepare =
    !managed ||
    managed.view.webContents.isDestroyed() ||
    !managed.proxyReady ||
    account.health === 'quarantined' ||
    account.health === 'banned'
  if (needsPrepare) {
    await ctx.prepareAccountView(account, true)
    attachment.syncAttachedViews()
    ctx.emitRuntimeUpdated()
    return
  }

  const currentUrl = managed!.view.webContents.getURL()
  if (!currentUrl || currentUrl === 'about:blank') {
    managed!.loadedEntryUrl = false
    await ctx.prepareAccountView(account, true)
    attachment.syncAttachedViews()
    ctx.emitRuntimeUpdated()
    return
  }

  managed!.lastActiveAt = Date.now()
  managed!.view.webContents.reload()
}

export async function navigateAccountView(
  ctx: RuntimeCoreContext,
  accountId: string,
  url: string
): Promise<void> {
  const account = ctx.store.getAccount(accountId)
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
  if (isLoopbackHostUrl(parsed.toString())) {
    throw new Error('禁止导航至本机回环地址。')
  }

  let managed = ctx.views.get(accountId)
  if (!managed) {
    await ctx.prepareAccountView(account, false)
    managed = ctx.views.get(accountId)
  }
  if (!managed || !managed.proxyReady) {
    throw new Error('Navigation blocked: account egress proxy is not verified (Fail-Closed)')
  }
  if (!managed.view.webContents.isDestroyed()) {
    managed.lastActiveAt = Date.now()
    await managed.view.webContents.loadURL(parsed.toString())
  }
}

export async function handleProxySettingsChangedFlow(params: {
  ctx: RuntimeCoreContext
  attachment: ViewAttachmentController
  clearBlockedState: (accountId: string) => void
  opts?: { cnLeakPolicyOnly?: boolean }
}): Promise<void> {
  const { ctx, attachment, clearBlockedState, opts } = params
  const cnLeakPolicyOnly = Boolean(opts?.cnLeakPolicyOnly)
  const shouldAffectAccount = (account: MuseAccount | undefined): boolean =>
    !cnLeakPolicyOnly || Boolean(account && providerEnforcesCnLeakBlock(account))

  const attachedIds = attachment.getAttachedIds()
  for (const accountId of Array.from(ctx.views.keys())) {
    if (!shouldAffectAccount(ctx.store.getAccount(accountId))) continue
    await ctx.destroyAccountView(accountId)
  }
  if (!cnLeakPolicyOnly) {
    await ctx.coreManager?.closeAll().catch(() => undefined)
  }
  for (const account of ctx.store.listAccounts()) {
    if (shouldAffectAccount(account)) clearBlockedState(account.id)
  }
  for (const accountId of attachedIds) {
    const account = ctx.store.getAccount(accountId)
    if (
      account &&
      shouldAffectAccount(account) &&
      account.health !== 'quarantined' &&
      account.health !== 'banned'
    ) {
      await ctx.prepareAccountView(account, true)
    }
  }
  attachment.syncAttachedViews()
  ctx.emitRuntimeUpdated()
}

export async function handleSlotCredentialsUpdatedFlow(params: {
  ctx: RuntimeCoreContext
  clearBlockedState: (accountId: string) => void
  slotIds: readonly string[]
}): Promise<void> {
  const { ctx, clearBlockedState, slotIds } = params
  if (slotIds.length === 0) return
  const changed = new Set(slotIds)
  for (const account of ctx.store.listAccounts()) {
    if (!account.proxySlotId || !changed.has(account.proxySlotId)) continue
    const managed = ctx.views.get(account.id)
    if (!managed || managed.view.webContents.isDestroyed()) {
      clearBlockedState(account.id)
      continue
    }
    managed.proxyConfigKey = ''
    await reconnectAccountRoute(ctx, managed).catch((err) => {
      console.warn(`[MuseIsle] Failed to reconnect ${account.id} after credential update:`, err)
    })
  }
}

export async function getLiveNetworkAudit(
  ctx: RuntimeCoreContext,
  healthMonitor: RuntimeHealthMonitor,
  accountId: string
): Promise<NetworkAuditSnapshot> {
  await healthMonitor.checkOpenAccountNode(accountId)
  const accounts = ctx.store.listAccounts()
  const account = accounts.find((a) => a.id === accountId)
  if (!account) throw new Error(`Account not found: ${accountId}`)
  const proxies = ctx.store.listProxySlots()
  const slot = account.proxySlotId ? proxies.find((p) => p.id === account.proxySlotId) : undefined
  const effectivePoolId = account.proxyPoolId || (slot ? normalizeSlotPoolId(slot.poolId) : null)
  const effectivePoolName = effectivePoolId
    ? ctx.store.getProxyPool(effectivePoolId)?.name
    : undefined
  const state = ctx.getOrCreateState(accountId, account)
  const runtimeMap = buildRuntimeExitIpMap(ctx.states)
  const ipUsage = getAccountIpUsage(account, accounts, proxies, runtimeMap)
  return buildNetworkAuditSnapshot({
    accountId,
    account,
    slot,
    effectivePoolId,
    effectivePoolName,
    state,
    ipUsage
  })
}
