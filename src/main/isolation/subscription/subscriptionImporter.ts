/**
 * Ephemeral preview-session probing and selective atomic node import.
 *
 * Responsibility: batch-probe parsed preview nodes (with TUN bypass & CN-leak checks) and persist selected nodes + secrets with rollback
 * Features: subscription preview probing, CN-leak filtering, atomic pool import
 * Depends on: proxyPool, proxyUrl, networkInterface, proxyCoreManager, proxyHealthCheck, slotResolver, AppStore, SecretStore
 */

import { DEFAULT_PROXY_POOL_ID, normalizeSlotPoolId } from '@shared/proxyPool'
import {
  buildProxyUrl,
  isLoopbackProxyUrl,
  normalizeProxyUrl,
  proxyEndpointIdentity
} from '@shared/proxyUrl'
import type {
  IsolationSettings,
  ProxyProbeResult,
  ProxySlot,
  SubscriptionCheckInput,
  SubscriptionCheckResult,
  SubscriptionImportInput,
  SubscriptionImportResult,
  SubscriptionPreviewResult
} from '@shared/types'
import type { AppStore } from '../../store/appStore'
import type { SecretStore } from '../../store/secretStore'
import { resolveOutboundBypassInterface } from '../proxy/networkInterface'
import type { ProxyCoreManager } from '../proxyCoreManager'
import { NODE_CONNECT_TIMEOUT_MS, probeProxyUrl, runWithConcurrency } from '../proxy/proxyHealthCheck'
import { buildMihomoNodeFromStandardUrl } from '../proxy/slotResolver'
import { resolveConfiguredRelayProxy } from '../proxy/systemProxy'
import type { ParsedProxyNode } from './subscriptionParser'
import type { SubscriptionFetchFn } from './subscriptionFetcher'

const MIN_CHECK_CONCURRENCY = 1
const MAX_CHECK_CONCURRENCY = 10
const DEFAULT_CHECK_CONCURRENCY = 5
const MIN_CHECK_TIMEOUT_MS = 2_000
const MAX_CHECK_TIMEOUT_MS = 30_000
const MIN_CN_LEAK_TIMEOUT_MS = 20_000

export interface PreviewSession {
  id: string
  sourceType: SubscriptionPreviewResult['sourceType']
  sourceLabel?: string
  sourceUrl?: string
  fetchProxyUrl?: string
  nodes: ParsedProxyNode[]
  probes: Map<string, ProxyProbeResult>
  warnings: string[]
  createdAt: number
}

export interface SubscriptionStoreDeps {
  appStore: AppStore
  secretStore: SecretStore
  coreManager: ProxyCoreManager
  fetchImpl?: SubscriptionFetchFn
}

export function resolveSafeRelayProxy(isolation: IsolationSettings): string | undefined {
  try {
    return resolveConfiguredRelayProxy(isolation)
  } catch {
    return undefined
  }
}

export async function persistAddedSlotSecrets(params: {
  appStore: AppStore
  secretStore: SecretStore
  addedSlots: readonly ProxySlot[]
  secretPayloadByIdentity: ReadonlyMap<string, string>
  rollbackPoolId?: string
  errorPrefix: string
}): Promise<void> {
  const {
    appStore,
    secretStore,
    addedSlots,
    secretPayloadByIdentity,
    rollbackPoolId,
    errorPrefix
  } = params
  const persistedSecretRefs: string[] = []
  try {
    for (const slot of addedSlots) {
      const lookupKey = slot.nodeFingerprint || proxyEndpointIdentity(slot)
      const payload = secretPayloadByIdentity.get(lookupKey)
      if (!payload) continue
      const secretRef = `proxy.${slot.id}`
      await secretStore.setSecret(secretRef, payload)
      persistedSecretRefs.push(secretRef)
      await appStore.updateProxySlot(slot.id, { secretRef })
    }
  } catch (err) {
    for (const slot of addedSlots) {
      await appStore.removeProxySlot(slot.id).catch(() => undefined)
    }
    for (const ref of persistedSecretRefs) {
      await secretStore.deleteSecret(ref).catch(() => undefined)
    }
    if (rollbackPoolId) {
      await appStore.deleteProxyPool(rollbackPoolId).catch(() => undefined)
    }
    throw new Error(`${errorPrefix}：${err instanceof Error ? err.message : String(err)}`)
  }
}

async function probeCoreListenerBatch(params: {
  coreManager: ProxyCoreManager
  items: ReadonlyArray<{ tempId: string; coreNode: Record<string, unknown> }>
  session: PreviewSession
  results: Record<string, ProxyProbeResult>
  probeOpts: {
    checkCnLeak: boolean
    timeoutMs: number
    cnLeakTimeoutMs: number
    concurrency: number
    fetchImpl?: SubscriptionFetchFn
  }
  listenerOpts: {
    relayProxyUrl?: string
    chainThroughRelay?: boolean
    outboundInterface?: string
  }
}): Promise<void> {
  const { coreManager, items, session, results, probeOpts, listenerOpts } = params
  if (items.length === 0) return

  await coreManager.withTempListeners(
    items.map((item) => ({ key: item.tempId, node: item.coreNode })),
    async (localUrlByKey, startupErrorByKey) => {
      await runWithConcurrency(
        items,
        async ({ tempId }) => {
          const localUrl = localUrlByKey.get(tempId)
          const startupErr = startupErrorByKey.get(tempId)
          const probe: ProxyProbeResult = localUrl
            ? await probeProxyUrl(localUrl, {
                checkCnLeak: probeOpts.checkCnLeak,
                timeoutMs: probeOpts.timeoutMs,
                cnLeakTimeoutMs: probeOpts.cnLeakTimeoutMs,
                fetchImpl: probeOpts.fetchImpl
              })
            : {
                ok: false,
                error: startupErr || '未能分配本地核心监听端口',
                checkedAt: Date.now()
              }
          results[tempId] = probe
          session.probes.set(tempId, probe)
        },
        probeOpts.concurrency
      )
    },
    listenerOpts
  )
}

async function probeStandardPreviewTargets(params: {
  deps: SubscriptionStoreDeps
  standardTargets: readonly ParsedProxyNode[]
  isolation: IsolationSettings
  relayProxyUrl?: string
  session: PreviewSession
  results: Record<string, ProxyProbeResult>
  probeOpts: {
    checkCnLeak: boolean
    timeoutMs: number
    cnLeakTimeoutMs: number
    concurrency: number
  }
}): Promise<void> {
  const { deps, standardTargets, isolation, relayProxyUrl, session, results, probeOpts } = params
  if (standardTargets.length === 0) return

  const canBypassStdViaCore =
    !deps.fetchImpl &&
    isolation.bypassHostTun !== false &&
    !relayProxyUrl &&
    Boolean(deps.coreManager.resolveCoreBinary())
  const stdOutboundInterface = canBypassStdViaCore
    ? await resolveOutboundBypassInterface({
        bypassHostTun: isolation.bypassHostTun,
        bypassTunInterface: isolation.bypassTunInterface,
        chainThroughRelay: false
      })
    : undefined

  const directNodes: Array<{ node: ParsedProxyNode; url: string | null }> = []
  const tunBypassNodes: Array<{ tempId: string; coreNode: Record<string, unknown> }> = []

  for (const node of standardTargets) {
    const url = normalizeProxyUrl(buildProxyUrl(node.standardCreds!))
    if (url && stdOutboundInterface && !isLoopbackProxyUrl(url)) {
      const stdCoreNode = buildMihomoNodeFromStandardUrl(node.tempId, url)
      if (stdCoreNode) {
        tunBypassNodes.push({ tempId: node.tempId, coreNode: stdCoreNode })
        continue
      }
    }
    directNodes.push({ node, url })
  }

  if (directNodes.length > 0) {
    await runWithConcurrency(
      directNodes,
      async ({ node, url }) => {
        const probe: ProxyProbeResult = url
          ? await probeProxyUrl(url, {
              relayProxyUrl,
              checkCnLeak: probeOpts.checkCnLeak,
              timeoutMs: probeOpts.timeoutMs,
              cnLeakTimeoutMs: probeOpts.cnLeakTimeoutMs,
              fetchImpl: deps.fetchImpl
            })
          : { ok: false, error: '无效的代理地址', checkedAt: Date.now() }
        results[node.tempId] = probe
        session.probes.set(node.tempId, probe)
      },
      probeOpts.concurrency
    )
  }

  await probeCoreListenerBatch({
    coreManager: deps.coreManager,
    items: tunBypassNodes,
    session,
    results,
    probeOpts,
    listenerOpts: { outboundInterface: stdOutboundInterface }
  })
}

function summarizeProbeResults(results: Record<string, ProxyProbeResult>): {
  reachableCount: number
  cleanCount: number
  cnLeakedCount: number
  unknownCnCount: number
} {
  let reachableCount = 0
  let cleanCount = 0
  let cnLeakedCount = 0
  let unknownCnCount = 0
  for (const probe of Object.values(results)) {
    if (!probe.ok) continue
    reachableCount += 1
    if (probe.cnLeakStatus === 'clean') cleanCount += 1
    else if (probe.cnLeakStatus === 'cn_leaked') cnLeakedCount += 1
    else unknownCnCount += 1
  }
  return { reachableCount, cleanCount, cnLeakedCount, unknownCnCount }
}

export async function checkPreviewSessionNodes(
  deps: SubscriptionStoreDeps,
  session: PreviewSession,
  input: SubscriptionCheckInput
): Promise<SubscriptionCheckResult> {
  const selectedSet = input.tempIds?.length ? new Set(input.tempIds) : null
  const targets = session.nodes.filter(
    (node) => node.supported && (!selectedSet || selectedSet.has(node.tempId))
  )

  const checkCnLeak = input.checkCnLeak !== false
  const concurrency = Math.max(
    MIN_CHECK_CONCURRENCY,
    Math.min(MAX_CHECK_CONCURRENCY, Math.round(input.concurrency ?? DEFAULT_CHECK_CONCURRENCY))
  )
  const timeoutMs = Math.max(
    MIN_CHECK_TIMEOUT_MS,
    Math.min(MAX_CHECK_TIMEOUT_MS, Math.round(input.timeoutMs ?? NODE_CONNECT_TIMEOUT_MS))
  )
  const cnLeakTimeoutMs = Math.max(timeoutMs, MIN_CN_LEAK_TIMEOUT_MS)

  const isolation = deps.appStore.getSettings().isolation
  const relayProxyUrl = resolveSafeRelayProxy(isolation)
  const chainCoreThroughRelay = Boolean(isolation.chainCoreThroughRelay && relayProxyUrl)
  const coreOutboundInterface = await resolveOutboundBypassInterface({
    bypassHostTun: isolation.bypassHostTun,
    bypassTunInterface: isolation.bypassTunInterface,
    chainThroughRelay: chainCoreThroughRelay
  })

  const coreTargets = targets.filter((n) => n.coreManaged && n.coreNode)
  const standardTargets = targets.filter((n) => !n.coreManaged && n.standardCreds)
  const results: Record<string, ProxyProbeResult> = {}

  await probeStandardPreviewTargets({
    deps,
    standardTargets,
    isolation,
    relayProxyUrl,
    session,
    results,
    probeOpts: { checkCnLeak, timeoutMs, cnLeakTimeoutMs, concurrency }
  })

  await probeCoreListenerBatch({
    coreManager: deps.coreManager,
    items: coreTargets.map((n) => ({ tempId: n.tempId, coreNode: n.coreNode! })),
    session,
    results,
    probeOpts: { checkCnLeak, timeoutMs, cnLeakTimeoutMs, concurrency, fetchImpl: deps.fetchImpl },
    listenerOpts: {
      relayProxyUrl,
      chainThroughRelay: chainCoreThroughRelay,
      outboundInterface: coreOutboundInterface
    }
  })

  return {
    sessionId: session.id,
    checkedCount: targets.length,
    ...summarizeProbeResults(results),
    results
  }
}

function filterImportCandidates(
  session: PreviewSession,
  input: SubscriptionImportInput
): { candidates: ParsedProxyNode[]; skippedCnLeaked: number } {
  const selectedSet = input.tempIds?.length ? new Set(input.tempIds) : null
  let candidates = session.nodes.filter(
    (node) => node.supported && (!selectedSet || selectedSet.has(node.tempId))
  )

  let skippedCnLeaked = 0
  if (input.excludeCnLeaked) {
    const filtered: ParsedProxyNode[] = []
    for (const node of candidates) {
      if (session.probes.get(node.tempId)?.cnLeakStatus === 'cn_leaked') {
        skippedCnLeaked += 1
        continue
      }
      filtered.push(node)
    }
    candidates = filtered
  }

  if (input.onlyReachable) {
    candidates = candidates.filter((node) => session.probes.get(node.tempId)?.ok === true)
  }
  return { candidates, skippedCnLeaked }
}

function buildProbeMetaForImport(probe: ProxyProbeResult | undefined) {
  if (!probe) return undefined
  return {
    lastExitIp: probe.exitIp,
    lastCountry: probe.country,
    lastLatencyMs: probe.latencyMs,
    lastCheckedAt: probe.checkedAt,
    lastError: probe.ok ? undefined : probe.error,
    lastCnLeakStatus: probe.cnLeakStatus,
    lastIgCountryCode: probe.igCountryCode,
    lastCnLeakError: probe.cnLeakError,
    lastCnLeakCheckedAt: probe.cnLeakStatus ? probe.checkedAt : undefined
  }
}

function buildImportEntries(
  session: PreviewSession,
  candidates: readonly ParsedProxyNode[]
): {
  entries: Parameters<AppStore['addProxySlots']>[0]
  secretPayloadByIdentity: Map<string, string>
} {
  const entries: Parameters<AppStore['addProxySlots']>[0] = []
  const secretPayloadByIdentity = new Map<string, string>()

  for (const node of candidates) {
    const probeMeta = buildProbeMetaForImport(session.probes.get(node.tempId))
    if (node.coreManaged && node.coreNode) {
      entries.push({
        creds: { scheme: 'socks5h', host: node.host, port: node.port, password: 'core' },
        label: node.name,
        protocol: node.protocol,
        coreManaged: true,
        protocolDetail: node.protocolDetail,
        sourceLabel: session.sourceLabel,
        nodeFingerprint: node.nodeFingerprint,
        ...probeMeta
      })
      secretPayloadByIdentity.set(node.nodeFingerprint, JSON.stringify({ coreNode: node.coreNode }))
    } else if (node.standardCreds) {
      const idKey = proxyEndpointIdentity(node.standardCreds)
      entries.push({
        creds: node.standardCreds,
        label: node.name,
        protocol: node.standardCreds.scheme,
        coreManaged: false,
        sourceLabel: session.sourceLabel,
        nodeFingerprint: idKey,
        ...probeMeta
      })
      if (node.standardCreds.password) {
        secretPayloadByIdentity.set(idKey, node.standardCreds.password)
      }
    }
  }
  return { entries, secretPayloadByIdentity }
}

export async function importSelectedSessionNodes(
  deps: SubscriptionStoreDeps,
  session: PreviewSession,
  input: SubscriptionImportInput
): Promise<SubscriptionImportResult> {
  const newPoolName = input.newPoolName?.trim()
  const bindsSubscription = Boolean(input.saveSubscriptionToPool && session.sourceUrl)
  let targetPoolId = normalizeSlotPoolId(input.poolId)
  if (!newPoolName && !deps.appStore.getProxyPool(targetPoolId)) {
    targetPoolId = DEFAULT_PROXY_POOL_ID
  }

  const { candidates, skippedCnLeaked } = filterImportCandidates(session, input)
  const { entries, secretPayloadByIdentity } = buildImportEntries(session, candidates)

  if (newPoolName) {
    if (entries.length === 0) {
      throw new Error('没有符合条件的节点可导入，未新建代理池')
    }
    const createdPool = await deps.appStore.createProxyPool({
      name: newPoolName,
      autoFailover: Boolean(input.autoFailover),
      subscriptionUrl: bindsSubscription ? session.sourceUrl : undefined,
      subscriptionFetchProxy: bindsSubscription ? session.fetchProxyUrl : undefined
    })
    targetPoolId = createdPool.id
  }

  const res = await deps.appStore.addProxySlots(
    entries.map((entry) => ({
      ...entry,
      poolId: targetPoolId,
      ...(bindsSubscription ? { syncedFromPoolId: targetPoolId } : {})
    }))
  )

  await persistAddedSlotSecrets({
    appStore: deps.appStore,
    secretStore: deps.secretStore,
    addedSlots: res.added,
    secretPayloadByIdentity,
    rollbackPoolId: newPoolName ? targetPoolId : undefined,
    errorPrefix: '加密保存节点凭据失败，已回滚本次导入'
  })

  if (bindsSubscription && session.sourceUrl) {
    await deps.appStore
      .updateProxyPool(targetPoolId, {
        subscriptionUrl: session.sourceUrl,
        ...(session.fetchProxyUrl ? { subscriptionFetchProxy: session.fetchProxyUrl } : {}),
        lastSyncedAt: Date.now(),
        lastSyncSummary: `已导入 ${res.added.length} 个节点`,
        lastSyncError: ''
      })
      .catch(() => undefined)
  }

  const items: ProxySlot[] = deps.appStore.listProxySlots()
  const pools = deps.appStore.listProxyPools()
  return {
    poolId: targetPoolId,
    added: res.added.length,
    skippedDuplicates: Math.max(0, candidates.length - res.added.length),
    skippedCnLeaked,
    total: items.length,
    items,
    pools
  }
}
