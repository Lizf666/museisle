/**
 * One-click proxy pool subscription refresh, in-place credential rotation,
 * unbound stale-node pruning, and post-sync probing.
 *
 * Responsibility: diff fetched subscription nodes against pool slots, update rotated secrets in place, prune, and probe
 * Features: one-click proxy pool subscription sync, credential rotation detection
 * Depends on: proxyPool, proxyUrl, networkInterface, proxyHealthCheck, slotResolver, subscriptionParser, subscriptionImporter
 */

import { getSlotAssignedAccountIds, normalizeSlotPoolId } from '@shared/proxyPool'
import { isLoopbackProxyUrl, proxyEndpointIdentity } from '@shared/proxyUrl'
import type {
  ProxyCredentials,
  ProxyProbeResult,
  ProxyProtocol,
  ProxySlot,
  SyncProxyPoolOptions,
  SyncProxyPoolResult
} from '@shared/types'
import type { AppStore } from '../../store/appStore'
import { resolveOutboundBypassInterface } from '../proxy/networkInterface'
import { NODE_CONNECT_TIMEOUT_MS, probeProxyUrl, runWithConcurrency } from '../proxy/proxyHealthCheck'
import {
  buildMihomoNodeFromStandardUrl,
  loadSlotCoreNode,
  resolveStandardSlotProxyUrl
} from '../proxy/slotResolver'
import {
  persistAddedSlotSecrets,
  resolveSafeRelayProxy,
  type SubscriptionStoreDeps
} from './subscriptionImporter'
import { safeHostnameLabel } from './subscriptionFetcher'
import { parseSubscriptionContent, type ParsedProxyNode } from './subscriptionParser'

const SYNC_PROBE_CONCURRENCY = 5
const SYNC_CN_LEAK_TIMEOUT_MS = 20_000

/** A supported subscription node reduced to what a stored proxy slot needs. */
interface FreshSubscriptionNode {
  identity: string
  endpointKey: string
  label: string
  creds: ProxyCredentials
  protocol: ProxyProtocol
  coreManaged: boolean
  protocolDetail?: string
  secret?: string
}

function subscriptionEndpointKey(
  coreManaged: boolean | undefined,
  protocol: string | undefined,
  host: string,
  port: number
): string {
  return JSON.stringify([Boolean(coreManaged), protocol ?? '', host.trim().toLowerCase(), port])
}

function toFreshSubscriptionNodes(nodes: readonly ParsedProxyNode[]): FreshSubscriptionNode[] {
  const byIdentity = new Map<string, FreshSubscriptionNode>()
  for (const node of nodes) {
    let fresh: FreshSubscriptionNode | undefined
    if (node.coreManaged && node.coreNode) {
      fresh = {
        identity: node.nodeFingerprint,
        endpointKey: subscriptionEndpointKey(true, node.protocol, node.host, node.port),
        label: node.name,
        creds: { scheme: 'socks5h', host: node.host, port: node.port, password: 'core' },
        protocol: node.protocol,
        coreManaged: true,
        protocolDetail: node.protocolDetail,
        secret: JSON.stringify({ coreNode: node.coreNode })
      }
    } else if (node.standardCreds) {
      const creds = node.standardCreds
      fresh = {
        identity: proxyEndpointIdentity(creds),
        endpointKey: subscriptionEndpointKey(false, creds.scheme, creds.host, creds.port),
        label: node.name,
        creds,
        protocol: creds.scheme,
        coreManaged: false,
        secret: creds.password || undefined
      }
    }
    if (fresh && !byIdentity.has(fresh.identity)) byIdentity.set(fresh.identity, fresh)
  }
  return Array.from(byIdentity.values())
}

/** True when this pool's bound subscription (rather than the user or another subscription) supplied the slot. */
function isSlotFromSubscription(slot: ProxySlot, poolId: string, sourceLabel: string): boolean {
  return slot.syncedFromPoolId === poolId || slot.sourceLabel === sourceLabel
}

function matchSubscriptionNodes(
  freshNodes: readonly FreshSubscriptionNode[],
  slots: readonly ProxySlot[],
  isFromSubscription: (slot: ProxySlot) => boolean
): Map<string, ProxySlot> {
  const matches = new Map<string, ProxySlot>()
  const unmatchedSlots = new Map<string, ProxySlot>()
  for (const slot of slots) {
    unmatchedSlots.set(slot.nodeFingerprint || proxyEndpointIdentity(slot), slot)
  }
  const pairUp = (fresh: FreshSubscriptionNode, identity: string, slot: ProxySlot): void => {
    matches.set(fresh.identity, slot)
    unmatchedSlots.delete(identity)
  }
  for (const fresh of freshNodes) {
    const slot = unmatchedSlots.get(fresh.identity)
    if (slot) pairUp(fresh, fresh.identity, slot)
  }

  const candidatesFor = (fresh: FreshSubscriptionNode): Array<[string, ProxySlot]> =>
    Array.from(unmatchedSlots).filter(
      ([, slot]) =>
        isFromSubscription(slot) &&
        subscriptionEndpointKey(
          slot.coreManaged,
          slot.protocol ?? slot.scheme,
          slot.host,
          slot.port
        ) === fresh.endpointKey
    )
  const remaining = (): FreshSubscriptionNode[] =>
    freshNodes.filter((n) => !matches.has(n.identity))

  for (const fresh of remaining()) {
    const sameName = candidatesFor(fresh).filter(([, slot]) => slot.label === fresh.label)
    if (sameName.length === 1) pairUp(fresh, ...sameName[0]!)
  }
  for (const fresh of remaining()) {
    const candidates = candidatesFor(fresh)
    const rivals = remaining().filter((n) => n.endpointKey === fresh.endpointKey)
    if (candidates.length === 1 && rivals.length === 1) pairUp(fresh, ...candidates[0]!)
  }
  return matches
}

/** Drop the display name stored inside core nodes, so a rename alone does not force a reconnect. */
function comparableSecret(secret: string | null): string | null {
  if (!secret) return null
  try {
    const parsed = JSON.parse(secret) as { coreNode?: Record<string, unknown> }
    if (!parsed?.coreNode) return secret
    const { name: _name, ...settings } = parsed.coreNode
    return JSON.stringify(settings)
  } catch {
    return secret
  }
}

async function updateSlotFromSubscription(
  deps: SubscriptionStoreDeps,
  slot: ProxySlot,
  fresh: FreshSubscriptionNode,
  ctx: { fromSubscription: boolean; poolId: string; sourceLabel: string }
): Promise<boolean> {
  const previousSecret = slot.secretRef
    ? await deps.secretStore.getSecret(slot.secretRef).catch(() => null)
    : null
  const changed =
    (slot.nodeFingerprint || proxyEndpointIdentity(slot)) !== fresh.identity ||
    comparableSecret(previousSecret) !== comparableSecret(fresh.secret ?? null)

  let secretRef = slot.secretRef
  if (fresh.secret) {
    secretRef = secretRef || `proxy.${slot.id}`
    await deps.secretStore.setSecret(secretRef, fresh.secret)
  } else if (secretRef) {
    await deps.secretStore.deleteSecret(secretRef).catch(() => undefined)
    secretRef = undefined
  }

  await deps.appStore.updateProxySlot(slot.id, {
    label: fresh.label,
    protocol: fresh.protocol,
    protocolDetail: fresh.protocolDetail,
    username: fresh.creds.username,
    nodeFingerprint: fresh.identity,
    secretRef,
    hasPassword: Boolean(fresh.secret),
    ...(ctx.fromSubscription ? { sourceLabel: ctx.sourceLabel, syncedFromPoolId: ctx.poolId } : {}),
    ...(changed ? { lastError: undefined } : {})
  })
  return changed
}

async function applySubscriptionDiff(params: {
  deps: SubscriptionStoreDeps
  poolId: string
  sourceLabel: string
  freshNodes: readonly FreshSubscriptionNode[]
  matches: ReadonlyMap<string, ProxySlot>
}): Promise<{ added: number; updated: number; credentialChangedSlotIds: string[] }> {
  const { deps, poolId, sourceLabel, freshNodes, matches } = params
  const newEntries: Parameters<AppStore['addProxySlots']>[0] = []
  const secretPayloadByIdentity = new Map<string, string>()
  const credentialChangedSlotIds: string[] = []
  let updated = 0

  for (const fresh of freshNodes) {
    const existing = matches.get(fresh.identity)
    if (existing) {
      const changed = await updateSlotFromSubscription(deps, existing, fresh, {
        fromSubscription: isSlotFromSubscription(existing, poolId, sourceLabel),
        poolId,
        sourceLabel
      })
      if (changed) credentialChangedSlotIds.push(existing.id)
      updated += 1
      continue
    }
    newEntries.push({
      poolId,
      syncedFromPoolId: poolId,
      creds: fresh.creds,
      label: fresh.label,
      protocol: fresh.protocol,
      coreManaged: fresh.coreManaged,
      protocolDetail: fresh.protocolDetail,
      sourceLabel,
      nodeFingerprint: fresh.identity
    })
    if (fresh.secret) secretPayloadByIdentity.set(fresh.identity, fresh.secret)
  }

  let added = 0
  if (newEntries.length > 0) {
    const addRes = await deps.appStore.addProxySlots(newEntries)
    await persistAddedSlotSecrets({
      appStore: deps.appStore,
      secretStore: deps.secretStore,
      addedSlots: addRes.added,
      secretPayloadByIdentity,
      errorPrefix: '刷新订阅保存凭据失败，已回滚新增节点'
    })
    added = addRes.added.length
  }

  return { added, updated, credentialChangedSlotIds }
}

async function pruneUnboundRemovedSlots(params: {
  deps: SubscriptionStoreDeps
  poolId: string
  existingPoolSlots: readonly ProxySlot[]
  keptSlotIds: ReadonlySet<string>
}): Promise<number> {
  const { deps, poolId, existingPoolSlots, keptSlotIds } = params
  let removed = 0
  for (const { id } of existingPoolSlots) {
    if (keptSlotIds.has(id)) continue
    // Re-read: the node may have been assigned, moved or removed while the subscription was loading.
    const slot = deps.appStore.getProxySlot(id)
    if (!slot || slot.syncedFromPoolId !== poolId) continue
    if (normalizeSlotPoolId(slot.poolId) !== poolId) continue
    if (getSlotAssignedAccountIds(slot).length > 0) continue
    await deps.coreManager.stopSlotTunnel(slot.id).catch(() => undefined)
    await deps.appStore.removeProxySlot(slot.id)
    if (slot.secretRef) {
      await deps.secretStore.deleteSecret(slot.secretRef).catch(() => undefined)
    }
    removed += 1
  }
  return removed
}

async function partitionPoolSlotsForProbe(params: {
  deps: SubscriptionStoreDeps
  poolSlots: readonly ProxySlot[]
  probeStdViaCore: boolean
}): Promise<{
  coreBatch: Array<{ slot: ProxySlot; coreNode: Record<string, unknown> }>
  stdSlots: ProxySlot[]
}> {
  const { deps, poolSlots, probeStdViaCore } = params
  const coreBatch: Array<{ slot: ProxySlot; coreNode: Record<string, unknown> }> = []
  const stdSlots: ProxySlot[] = []

  for (const slot of poolSlots) {
    if (slot.coreManaged) {
      try {
        const coreNode = await loadSlotCoreNode(slot, deps.secretStore)
        coreBatch.push({ slot, coreNode })
      } catch (err) {
        await deps.appStore.updateProxySlot(slot.id, {
          lastCheckedAt: Date.now(),
          lastError: err instanceof Error ? err.message : String(err)
        })
      }
      continue
    }
    const stdUrl = probeStdViaCore
      ? await resolveStandardSlotProxyUrl(slot, deps.secretStore).catch(() => undefined)
      : undefined
    const stdCoreNode =
      stdUrl && !isLoopbackProxyUrl(stdUrl) ? buildMihomoNodeFromStandardUrl(slot.id, stdUrl) : null
    if (stdCoreNode) coreBatch.push({ slot, coreNode: stdCoreNode })
    else stdSlots.push(slot)
  }

  return { coreBatch, stdSlots }
}

async function probePoolSlotsAfterSync(
  deps: SubscriptionStoreDeps,
  poolId: string,
  checkCnLeak: boolean
): Promise<{ probed: number; cleanCount: number; cnLeakedCount: number }> {
  const poolSlots = deps.appStore
    .listProxySlots()
    .filter((s) => normalizeSlotPoolId(s.poolId) === poolId && s.status !== 'quarantined')
  const isolation = deps.appStore.getSettings().isolation
  const relayProxyUrl = resolveSafeRelayProxy(isolation)
  const chainCoreThroughRelay = Boolean(isolation.chainCoreThroughRelay && relayProxyUrl)
  const outboundInterface = await resolveOutboundBypassInterface({
    bypassHostTun: isolation.bypassHostTun,
    bypassTunInterface: isolation.bypassTunInterface,
    chainThroughRelay: chainCoreThroughRelay
  })

  const probeStdViaCore =
    !deps.fetchImpl &&
    !relayProxyUrl &&
    Boolean(outboundInterface) &&
    Boolean(deps.coreManager.resolveCoreBinary())
  const { coreBatch, stdSlots } = await partitionPoolSlotsForProbe({
    deps,
    poolSlots,
    probeStdViaCore
  })

  let cleanCount = 0
  let cnLeakedCount = 0
  const persistSlotProbe = async (slot: ProxySlot, probe: ProxyProbeResult): Promise<void> => {
    if (probe.ok) {
      if (probe.cnLeakStatus === 'clean') cleanCount += 1
      else if (probe.cnLeakStatus === 'cn_leaked') cnLeakedCount += 1
    }
    await deps.appStore.updateProxySlot(slot.id, {
      lastCheckedAt: probe.checkedAt,
      lastLatencyMs: probe.latencyMs,
      lastExitIp: probe.exitIp ?? slot.lastExitIp,
      lastCountry: probe.country ?? slot.lastCountry,
      lastError: probe.ok ? undefined : probe.error,
      ...(probe.cnLeakStatus
        ? {
            lastCnLeakStatus: probe.cnLeakStatus,
            lastIgCountryCode: probe.igCountryCode,
            lastCnLeakError: probe.cnLeakError,
            lastCnLeakCheckedAt: probe.checkedAt
          }
        : {})
    })
  }

  if (stdSlots.length > 0) {
    await runWithConcurrency(
      stdSlots,
      async (slot) => {
        let probe: ProxyProbeResult
        try {
          const url = await resolveStandardSlotProxyUrl(slot, deps.secretStore)
          probe = await probeProxyUrl(url, {
            relayProxyUrl,
            checkCnLeak,
            timeoutMs: NODE_CONNECT_TIMEOUT_MS,
            cnLeakTimeoutMs: SYNC_CN_LEAK_TIMEOUT_MS,
            fetchImpl: deps.fetchImpl
          })
        } catch (err) {
          probe = {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
            checkedAt: Date.now()
          }
        }
        await persistSlotProbe(slot, probe)
      },
      SYNC_PROBE_CONCURRENCY
    )
  }

  if (coreBatch.length > 0) {
    await deps.coreManager.withTempListeners(
      coreBatch.map((b) => ({ key: b.slot.id, node: b.coreNode })),
      async (urlMap, errMap) => {
        await runWithConcurrency(
          coreBatch,
          async ({ slot }) => {
            const startupErr = errMap.get(slot.id)
            const localUrl = urlMap.get(slot.id)
            const probe: ProxyProbeResult = localUrl
              ? await probeProxyUrl(localUrl, {
                  checkCnLeak,
                  timeoutMs: NODE_CONNECT_TIMEOUT_MS,
                  cnLeakTimeoutMs: SYNC_CN_LEAK_TIMEOUT_MS,
                  fetchImpl: deps.fetchImpl
                })
              : { ok: false, error: startupErr || '未能启动核心监听端口', checkedAt: Date.now() }
            await persistSlotProbe(slot, probe)
          },
          SYNC_PROBE_CONCURRENCY
        )
      },
      { relayProxyUrl, chainThroughRelay: chainCoreThroughRelay, outboundInterface }
    )
  }

  return { probed: poolSlots.length, cleanCount, cnLeakedCount }
}

function buildSyncSummary(params: {
  added: number
  updated: number
  removed: number
  probeStats?: { probed: number; cleanCount: number; cnLeakedCount: number }
}): string {
  const parts = [`新增 ${params.added}`, `更新 ${params.updated}`]
  if (params.removed > 0) parts.push(`清理失效 ${params.removed}`)
  if (params.probeStats) {
    parts.push(
      `已检测 ${params.probeStats.probed}（未送中 ${params.probeStats.cleanCount} / 送中 ${params.probeStats.cnLeakedCount}）`
    )
  }
  return parts.join(' · ')
}

async function fetchAndParsePoolSubscription(params: {
  deps: SubscriptionStoreDeps
  poolId: string
  poolName: string
  subUrl: string
  fetchProxyUrl?: string
  fetchText: (url: string, fetchProxyUrl?: string) => Promise<string>
}): Promise<{ sourceLabel: string; supported: ParsedProxyNode[] }> {
  const { deps, poolId, poolName, subUrl, fetchProxyUrl, fetchText } = params
  let payloadText: string
  try {
    payloadText = await fetchText(subUrl, fetchProxyUrl)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    await deps.appStore.updateProxyPool(poolId, { lastSyncError: msg }).catch(() => undefined)
    throw err
  }

  const sourceLabel = safeHostnameLabel(subUrl) || poolName
  const parsed = parseSubscriptionContent(payloadText, { sourceLabel })
  const supported = parsed.nodes.filter((n) => n.supported)
  if (supported.length === 0) {
    const msg = parsed.warnings[0] || '订阅中未解析到任何受支持的代理节点'
    await deps.appStore.updateProxyPool(poolId, { lastSyncError: msg }).catch(() => undefined)
    throw new Error(msg)
  }
  return { sourceLabel, supported }
}

export async function syncPoolSubscriptionFlow(params: {
  deps: SubscriptionStoreDeps
  poolId: string
  opts?: SyncProxyPoolOptions
  fetchText: (url: string, fetchProxyUrl?: string) => Promise<string>
}): Promise<SyncProxyPoolResult> {
  const { deps, poolId, opts, fetchText } = params
  const pool = deps.appStore.getProxyPool(poolId)
  if (!pool) throw new Error(`代理池不存在: ${poolId}`)

  const subUrl = pool.subscriptionUrl?.trim()
  if (!subUrl) {
    throw new Error(`代理池「${pool.name}」尚未绑定订阅链接，请先在代理池设置中填写并保存`)
  }

  const { sourceLabel, supported } = await fetchAndParsePoolSubscription({
    deps,
    poolId: pool.id,
    poolName: pool.name,
    subUrl,
    fetchProxyUrl: opts?.fetchProxyUrl ?? pool.subscriptionFetchProxy,
    fetchText
  })

  const existingPoolSlots = deps.appStore
    .listProxySlots()
    .filter((s) => normalizeSlotPoolId(s.poolId) === pool.id)
  const freshNodes = toFreshSubscriptionNodes(supported)
  const matches = matchSubscriptionNodes(freshNodes, existingPoolSlots, (slot) =>
    isSlotFromSubscription(slot, pool.id, sourceLabel)
  )

  const { added, updated, credentialChangedSlotIds } = await applySubscriptionDiff({
    deps,
    poolId: pool.id,
    sourceLabel,
    freshNodes,
    matches
  })

  const removed = opts?.pruneUnboundRemoved
    ? await pruneUnboundRemovedSlots({
        deps,
        poolId: pool.id,
        existingPoolSlots,
        keptSlotIds: new Set(Array.from(matches.values(), (slot) => slot.id))
      })
    : 0

  const probeStats = opts?.probeAfterSync
    ? await probePoolSlotsAfterSync(deps, pool.id, opts.checkCnLeak !== false)
    : undefined

  const items = deps.appStore.listProxySlots()
  const totalInPool = items.filter((s) => normalizeSlotPoolId(s.poolId) === pool.id).length
  const updatedPool = await deps.appStore.updateProxyPool(pool.id, {
    lastSyncedAt: Date.now(),
    lastSyncSummary: buildSyncSummary({ added, updated, removed, probeStats }),
    lastSyncError: ''
  })

  return {
    pool: updatedPool,
    added,
    updated,
    removed,
    totalInPool,
    credentialChangedSlotIds,
    probed: probeStats?.probed,
    cleanCount: probeStats?.cleanCount,
    cnLeakedCount: probeStats?.cnLeakedCount,
    items,
    pools: deps.appStore.listProxyPools()
  }
}
