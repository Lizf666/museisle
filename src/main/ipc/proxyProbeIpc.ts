/**
 * Proxy slot probing and batch health check helpers for IPC handlers.
 *
 * Responsibility: probe single or multiple proxy slots (direct, relay, TUN-bypass, or Mihomo core) and persist results/geo alignment
 * Features: proxy health probe, CN-leak check, batch core probe
 * Depends on: proxyPool, proxyUrl, networkInterface, proxyHealthCheck, slotResolver, systemProxy, ipcContext
 */

import { getSlotAssignedAccountIds } from '@shared/proxyPool'
import { isLoopbackProxyUrl } from '@shared/proxyUrl'
import type { AppSettings, ProxyProbeResult, ProxySlot } from '@shared/types'
import { resolveOutboundBypassInterface } from '../isolation/proxy/networkInterface'
import {
  NODE_CONNECT_TIMEOUT_MS,
  probeProxyUrl,
  runWithConcurrency
} from '../isolation/proxy/proxyHealthCheck'
import {
  buildMihomoNodeFromStandardUrl,
  loadSlotCoreNode,
  resolveStandardSlotProxyUrl
} from '../isolation/proxy/slotResolver'
import { resolveConfiguredRelayProxy } from '../isolation/proxy/systemProxy'
import type { AppStore } from '../store/appStore'
import { didFingerprintGeoChange, type IpcHandlerDependencies } from './ipcContext'

const PROBE_CONCURRENCY = 5

function buildProbeSlotPatch(
  slot: ProxySlot,
  result: ProxyProbeResult,
  assignedCount: number
): Parameters<AppStore['updateProxySlot']>[1] {
  const cnLeakPatch = result.cnLeakStatus
    ? {
        lastCnLeakStatus: result.cnLeakStatus,
        lastIgCountryCode: result.igCountryCode,
        lastCnLeakError: result.cnLeakError,
        lastCnLeakCheckedAt: result.checkedAt
      }
    : {}
  const statusPatch =
    slot.status === 'error' && result.ok
      ? { status: (assignedCount > 0 ? 'assigned' : 'available') as ProxySlot['status'] }
      : {}
  return {
    lastCheckedAt: result.checkedAt,
    lastLatencyMs: result.latencyMs,
    lastExitIp: result.exitIp ?? slot.lastExitIp,
    lastCountry: result.country ?? slot.lastCountry,
    lastError: result.ok ? undefined : result.error,
    ...cnLeakPatch,
    ...statusPatch
  }
}

async function alignAssignedAccountsAfterProbe(
  deps: IpcHandlerDependencies,
  assignedIds: readonly string[],
  result: ProxyProbeResult
): Promise<void> {
  const { appStore, runtime, emitAccountUpdated } = deps
  for (const accountId of assignedIds) {
    const prevAccount = appStore.getAccount(accountId)
    if (!prevAccount) continue
    const updatedAccount = await appStore
      .updateAccount(prevAccount.id, {
        lastVerifiedExitIp: result.exitIp ?? prevAccount.lastVerifiedExitIp,
        lastVerifiedCountry: result.country ?? prevAccount.lastVerifiedCountry,
        lastLatencyMs: result.latencyMs ?? prevAccount.lastLatencyMs,
        lastVerifiedAt: result.checkedAt
      })
      .catch(() => undefined)
    if (!updatedAccount) continue
    if (didFingerprintGeoChange(prevAccount.fingerprint, updatedAccount.fingerprint)) {
      await runtime.destroyAccountView(updatedAccount.id).catch(() => undefined)
    }
    emitAccountUpdated(updatedAccount)
  }
}

async function persistProbeResultForSlot(
  deps: IpcHandlerDependencies,
  slot: ProxySlot,
  result: ProxyProbeResult
): Promise<ProxyProbeResult> {
  const assignedIds = getSlotAssignedAccountIds(slot)
  await deps.appStore.updateProxySlot(
    slot.id,
    buildProbeSlotPatch(slot, result, assignedIds.length)
  )
  // If this slot is assigned to one or more accounts in `auto_proxy` mode, immediately align their fingerprints.
  if (result.ok && assignedIds.length > 0) {
    await alignAssignedAccountsAfterProbe(deps, assignedIds, result)
  }
  return result
}

async function probeViaTempCoreListener(params: {
  deps: IpcHandlerDependencies
  slotId: string
  coreNode: Record<string, unknown>
  checkCnLeak: boolean
  relayProxyUrl?: string
  chainThroughRelay?: boolean
  outboundInterface?: string
}): Promise<ProxyProbeResult> {
  const {
    deps,
    slotId,
    coreNode,
    checkCnLeak,
    relayProxyUrl,
    chainThroughRelay,
    outboundInterface
  } = params
  return await deps.coreManager!.withTempListeners(
    [{ key: slotId, node: coreNode }],
    async (urlMap, startupErrorMap) => {
      const startupErr = startupErrorMap.get(slotId)
      if (startupErr) {
        return { ok: false, error: startupErr, checkedAt: Date.now() }
      }
      const tempUrl = urlMap.get(slotId)
      if (!tempUrl) {
        return { ok: false, error: '未能启动内置代理核心临时监听端口', checkedAt: Date.now() }
      }
      return await probeProxyUrl(tempUrl, { checkCnLeak, timeoutMs: NODE_CONNECT_TIMEOUT_MS })
    },
    { relayProxyUrl, chainThroughRelay, outboundInterface }
  )
}

async function probeCoreManagedSlot(
  deps: IpcHandlerDependencies,
  slot: ProxySlot,
  isolation: AppSettings['isolation'],
  checkCnLeak: boolean
): Promise<ProxyProbeResult> {
  const liveUrl = deps.coreManager?.getSlotTunnelUrl(slot.id)
  if (liveUrl) {
    return await probeProxyUrl(liveUrl, { checkCnLeak, timeoutMs: NODE_CONNECT_TIMEOUT_MS })
  }
  if (!deps.coreManager) {
    throw new Error(
      `Built-in proxy core unavailable for ${slot.protocol ?? 'core'} slot ${slot.id}`
    )
  }
  const coreNode = await loadSlotCoreNode(slot, deps.secretStore)
  const relayProxyUrl = isolation.chainCoreThroughRelay
    ? resolveConfiguredRelayProxy(isolation)
    : undefined
  const chainThroughRelay = Boolean(isolation.chainCoreThroughRelay && relayProxyUrl)
  const outboundInterface = await resolveOutboundBypassInterface({
    bypassHostTun: isolation.bypassHostTun,
    bypassTunInterface: isolation.bypassTunInterface,
    chainThroughRelay
  })
  return await probeViaTempCoreListener({
    deps,
    slotId: slot.id,
    coreNode,
    checkCnLeak,
    relayProxyUrl,
    chainThroughRelay,
    outboundInterface
  })
}

async function probeStandardSlot(
  deps: IpcHandlerDependencies,
  slot: ProxySlot,
  isolation: AppSettings['isolation'],
  checkCnLeak: boolean
): Promise<ProxyProbeResult> {
  const proxyUrl = await resolveStandardSlotProxyUrl(slot, deps.secretStore)
  const relayProxyUrl = resolveConfiguredRelayProxy(isolation)
  const liveUrl = deps.coreManager?.getSlotTunnelUrl(slot.id)
  if (liveUrl) {
    return await probeProxyUrl(liveUrl, { checkCnLeak, timeoutMs: NODE_CONNECT_TIMEOUT_MS })
  }
  const canUseTunBypass =
    isolation.bypassHostTun !== false &&
    !relayProxyUrl &&
    !isLoopbackProxyUrl(proxyUrl) &&
    Boolean(deps.coreManager?.resolveCoreBinary())

  if (canUseTunBypass) {
    const outboundInterface = await resolveOutboundBypassInterface({
      bypassHostTun: isolation.bypassHostTun,
      bypassTunInterface: isolation.bypassTunInterface,
      chainThroughRelay: false
    })
    const stdCoreNode = outboundInterface ? buildMihomoNodeFromStandardUrl(slot.id, proxyUrl) : null
    if (outboundInterface && stdCoreNode) {
      return await probeViaTempCoreListener({
        deps,
        slotId: slot.id,
        coreNode: stdCoreNode,
        checkCnLeak,
        outboundInterface
      })
    }
  }
  return await probeProxyUrl(proxyUrl, {
    relayProxyUrl,
    checkCnLeak,
    timeoutMs: NODE_CONNECT_TIMEOUT_MS
  })
}

export async function probeAndPersistSlot(params: {
  deps: IpcHandlerDependencies
  slot: ProxySlot
  preboundLocalUrl?: string
}): Promise<ProxyProbeResult> {
  const { deps, slot, preboundLocalUrl } = params
  const isolation = deps.appStore.getSettings().isolation
  const checkCnLeak = isolation.checkCnLeakOnProbe !== false

  let result: ProxyProbeResult
  try {
    if (preboundLocalUrl) {
      result = await probeProxyUrl(preboundLocalUrl, {
        checkCnLeak,
        timeoutMs: NODE_CONNECT_TIMEOUT_MS
      })
    } else if (slot.coreManaged) {
      result = await probeCoreManagedSlot(deps, slot, isolation, checkCnLeak)
    } else {
      result = await probeStandardSlot(deps, slot, isolation, checkCnLeak)
    }
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err)
    const checkedAt = Date.now()
    await deps.appStore.updateProxySlot(slot.id, { lastCheckedAt: checkedAt, lastError: error })
    return { ok: false, error, checkedAt }
  }

  return await persistProbeResultForSlot(deps, slot, result)
}

async function recordBatchFailure(
  deps: IpcHandlerDependencies,
  batchNodes: ReadonlyArray<{ slot: ProxySlot }>,
  error: string,
  results: Record<string, ProxyProbeResult>
): Promise<void> {
  const checkedAt = Date.now()
  for (const { slot } of batchNodes) {
    await deps.appStore.updateProxySlot(slot.id, { lastCheckedAt: checkedAt, lastError: error })
    results[slot.id] = { ok: false, error, checkedAt }
  }
}

async function probeIdleCoreSlotsBatch(
  deps: IpcHandlerDependencies,
  idleCoreSlots: readonly ProxySlot[],
  results: Record<string, ProxyProbeResult>
): Promise<void> {
  const batchNodes: Array<{ slot: ProxySlot; coreNode: Record<string, unknown> }> = []
  for (const slot of idleCoreSlots) {
    try {
      const coreNode = await loadSlotCoreNode(slot, deps.secretStore)
      batchNodes.push({ slot, coreNode })
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err)
      const checkedAt = Date.now()
      await deps.appStore.updateProxySlot(slot.id, { lastCheckedAt: checkedAt, lastError: error })
      results[slot.id] = { ok: false, error, checkedAt }
    }
  }
  if (batchNodes.length === 0) return
  if (!deps.coreManager) {
    await recordBatchFailure(deps, batchNodes, '内置代理核心服务不可用', results)
    return
  }

  const isolation = deps.appStore.getSettings().isolation
  let relayProxyUrl: string | undefined
  try {
    relayProxyUrl = isolation.chainCoreThroughRelay
      ? resolveConfiguredRelayProxy(isolation)
      : undefined
  } catch {
    relayProxyUrl = undefined
  }
  const chainThroughRelay = Boolean(isolation.chainCoreThroughRelay && relayProxyUrl)
  const outboundInterface = await resolveOutboundBypassInterface({
    bypassHostTun: isolation.bypassHostTun,
    bypassTunInterface: isolation.bypassTunInterface,
    chainThroughRelay
  })

  try {
    await deps.coreManager.withTempListeners(
      batchNodes.map((b) => ({ key: b.slot.id, node: b.coreNode })),
      async (urlMap, startupErrorMap) => {
        const entries = await runWithConcurrency(
          batchNodes,
          async ({ slot }) => {
            const startupErr = startupErrorMap.get(slot.id)
            if (startupErr) {
              const checkedAt = Date.now()
              await deps.appStore.updateProxySlot(slot.id, {
                lastCheckedAt: checkedAt,
                lastError: startupErr
              })
              return [slot.id, { ok: false, error: startupErr, checkedAt }] as const
            }
            const res = await probeAndPersistSlot({
              deps,
              slot,
              preboundLocalUrl: urlMap.get(slot.id)
            })
            return [slot.id, res] as const
          },
          PROBE_CONCURRENCY
        )
        for (const [id, res] of entries) {
          results[id] = res
        }
      },
      { relayProxyUrl, chainThroughRelay, outboundInterface }
    )
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err)
    await recordBatchFailure(deps, batchNodes, error, results)
  }
}

export async function probeMultipleSlots(
  deps: IpcHandlerDependencies,
  slotIds?: string[]
): Promise<Record<string, ProxyProbeResult>> {
  const allSlots = deps.appStore.listProxySlots()
  const targets =
    slotIds && slotIds.length > 0 ? allSlots.filter((slot) => slotIds.includes(slot.id)) : allSlots

  const results: Record<string, ProxyProbeResult> = {}
  const directTargets: ProxySlot[] = []
  const idleCoreSlots: ProxySlot[] = []

  for (const slot of targets) {
    if (slot.coreManaged && !deps.coreManager?.getSlotTunnelUrl(slot.id)) {
      idleCoreSlots.push(slot)
    } else {
      directTargets.push(slot)
    }
  }

  if (directTargets.length > 0) {
    const entries = await runWithConcurrency(
      directTargets,
      async (slot) => [slot.id, await probeAndPersistSlot({ deps, slot })] as const,
      PROBE_CONCURRENCY
    )
    for (const [id, res] of entries) {
      results[id] = res
    }
  }

  if (idleCoreSlots.length > 0) {
    await probeIdleCoreSlotsBatch(deps, idleCoreSlots, results)
  }

  deps.emitRuntimeUpdated()
  return results
}
