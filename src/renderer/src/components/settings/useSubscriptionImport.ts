/**
 * State and actions hook for proxy subscription parsing, CN-leak probing, and importing.
 *
 * Responsibility: manage mihomo core status, subscription preview sessions, node checks, and pool import
 * Features: subscription import, CN-leak check, built-in proxy core management
 * Depends on: ipcClient (main process calls), useAppStore (pools, settings, toasts)
 */

import { useCallback, useEffect, useMemo, useState } from 'react'
import { DEFAULT_PROXY_POOL_ID } from '@shared/proxyPool'
import type {
  ParsedSubscriptionNodeSummary,
  ProxyCoreStatus,
  ProxyPool,
  ProxyProbeResult,
  SubscriptionImportResult,
  SubscriptionPreviewResult
} from '@shared/types'
import { getMuseIsleApi } from '@/lib/ipcClient'
import { useAppStore } from '@/store/useAppStore'

export type NodeFilter = 'all' | 'clean' | 'cn_leaked' | 'reachable' | 'failed'

export const CREATE_NEW_POOL_VALUE = '__create_new_pool__'

export interface SubscriptionStats {
  total: number
  reachable: number
  clean: number
  cnLeaked: number
  failed: number
}

function computeSubscriptionStats(
  nodes: readonly ParsedSubscriptionNodeSummary[],
  probeMap: Record<string, ProxyProbeResult>
): SubscriptionStats {
  let reachable = 0
  let clean = 0
  let cnLeaked = 0
  let failed = 0
  for (const node of nodes) {
    const probe = probeMap[node.tempId]
    if (!probe) continue
    if (probe.ok) {
      reachable += 1
      if (probe.cnLeakStatus === 'clean') clean += 1
      else if (probe.cnLeakStatus === 'cn_leaked') cnLeaked += 1
    } else {
      failed += 1
    }
  }
  return { total: nodes.length, reachable, clean, cnLeaked, failed }
}

function matchesNodeFilter(filter: NodeFilter, probe: ProxyProbeResult | undefined): boolean {
  if (filter === 'all') return true
  if (filter === 'clean') return Boolean(probe?.ok && probe.cnLeakStatus === 'clean')
  if (filter === 'cn_leaked') return probe?.cnLeakStatus === 'cn_leaked'
  if (filter === 'reachable') return probe?.ok === true
  if (filter === 'failed') return probe !== undefined && !probe.ok
  return true
}

function buildImportToast(
  res: SubscriptionImportResult,
  proxyPools: readonly ProxyPool[],
  preview: SubscriptionPreviewResult,
  saveSubscriptionToPool: boolean
): { title: string; detail: string } {
  const targetPoolName =
    res.pools?.find((p) => p.id === res.poolId)?.name ||
    proxyPools.find((p) => p.id === res.poolId)?.name ||
    '默认代理池'
  const detail = [
    res.skippedDuplicates > 0 ? `去重跳过 ${res.skippedDuplicates}` : '',
    res.skippedCnLeaked > 0 ? `过滤送中 ${res.skippedCnLeaked}` : '',
    preview.sourceType === 'url' && saveSubscriptionToPool ? '已绑定订阅链接' : '',
    `总计 ${res.total} 个槽位`
  ]
    .filter(Boolean)
    .join(' · ')
  return { title: `已导入 ${res.added} 个节点至「${targetPoolName}」`, detail }
}

function pruneUnusableSelection(
  prev: Set<string>,
  results: Record<string, ProxyProbeResult>
): Set<string> {
  const next = new Set(prev)
  for (const [id, probe] of Object.entries(results)) {
    if (!probe.ok || probe.cnLeakStatus === 'cn_leaked') next.delete(id)
  }
  return next
}

function useCoreBinaryStatus(active: boolean) {
  const pushToast = useAppStore((s) => s.pushToast)
  const customCoreBinaryPath = useAppStore((s) => s.settings.isolation.proxyCoreBinaryPath ?? '')

  const [coreStatus, setCoreStatus] = useState<ProxyCoreStatus | null>(null)
  const [loadingCore, setLoadingCore] = useState(false)
  const [installingCore, setInstallingCore] = useState(false)

  const loadCoreStatus = useCallback(async () => {
    const api = getMuseIsleApi()
    if (!api) return
    setLoadingCore(true)
    try {
      const status = await api.proxies.getCoreStatus()
      setCoreStatus(status)
    } catch {
      // Ignore transient core status check failures; user can retry with the refresh icon.
    } finally {
      setLoadingCore(false)
    }
  }, [])

  useEffect(() => {
    if (active) void loadCoreStatus()
  }, [active, customCoreBinaryPath, loadCoreStatus])

  const handleInstallCore = useCallback(
    async (forceDownload = false) => {
      const api = getMuseIsleApi()
      if (!api) return
      setInstallingCore(true)
      try {
        const status = await api.proxies.ensureCore({ forceDownload })
        setCoreStatus(status)
        if (status.available) {
          pushToast({
            tone: 'success',
            title: `内置代理核心已就绪 (${status.version ?? 'mihomo'})`,
            detail: '现已原生支持 Clash YAML、VLESS+REALITY、Hysteria2、AnyTLS、OpenVPN 等协议'
          })
        } else {
          pushToast({
            tone: 'error',
            title: '安装内置代理核心失败',
            detail: status.error || '请检查网络连接或开启前置中转代理后重试'
          })
        }
      } catch (err) {
        pushToast({
          tone: 'error',
          title: '安装内置代理核心失败',
          detail: err instanceof Error ? err.message : String(err)
        })
      } finally {
        setInstallingCore(false)
      }
    },
    [pushToast]
  )

  return { coreStatus, loadingCore, installingCore, loadCoreStatus, handleInstallCore }
}

function useSubscriptionPreviewState() {
  const pushToast = useAppStore((s) => s.pushToast)
  const [inputMode, setInputMode] = useState<'url' | 'raw'>('url')
  const [subUrl, setSubUrl] = useState('')
  const [subFetchProxy, setSubFetchProxy] = useState('')
  const [rawText, setRawText] = useState('')
  const [rawSourceLabel, setRawSourceLabel] = useState('')
  const [parsing, setParsing] = useState(false)
  const [filter, setFilter] = useState<NodeFilter>('all')
  const [preview, setPreview] = useState<SubscriptionPreviewResult | null>(null)
  const [probeMap, setProbeMap] = useState<Record<string, ProxyProbeResult>>({})
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set())

  const applyPreview = (res: SubscriptionPreviewResult) => {
    setPreview(res)
    setProbeMap({})
    setFilter('all')
    setSelectedIds(new Set(res.nodes.filter((n) => n.supported).map((n) => n.tempId)))
    pushToast({
      tone: res.supportedCount > 0 ? 'success' : 'warning',
      title: `解析完成：共 ${res.totalParsed} 个节点（支持 ${res.supportedCount} 个）`,
      detail:
        res.unsupportedCount > 0
          ? `另有 ${res.unsupportedCount} 个不受支持节点已标记`
          : '可直接点击「批量检测连通性与送中」或导入至代理池'
    })
  }

  const runPreviewRequest = async (
    request: Parameters<
      NonNullable<ReturnType<typeof getMuseIsleApi>>['proxies']['previewSubscription']
    >[0],
    errorTitle: string
  ) => {
    const api = getMuseIsleApi()
    if (!api) return
    setParsing(true)
    try {
      applyPreview(await api.proxies.previewSubscription(request))
    } catch (err) {
      pushToast({
        tone: 'error',
        title: errorTitle,
        detail: err instanceof Error ? err.message : String(err)
      })
    } finally {
      setParsing(false)
    }
  }

  const handlePreviewUrl = async () => {
    if (!subUrl.trim()) return
    await runPreviewRequest(
      { url: subUrl.trim(), fetchProxyUrl: subFetchProxy.trim() || undefined },
      '解析订阅链接失败'
    )
  }

  const handlePreviewRaw = async () => {
    if (!rawText.trim()) return
    await runPreviewRequest(
      {
        rawContent: rawText,
        sourceLabel: rawSourceLabel.trim() || undefined,
        fetchProxyUrl: subFetchProxy.trim() || undefined
      },
      '解析配置内容失败'
    )
  }

  const handlePickLocalFile = async () => {
    const api = getMuseIsleApi()
    if (!api) return
    try {
      const picked = await api.proxies.pickSubscriptionFile()
      if (picked.canceled || !picked.content) return
      setRawSourceLabel(picked.fileName ?? '')
      setParsing(true)
      try {
        const res = await api.proxies.previewSubscription({
          rawContent: picked.content,
          sourceLabel: picked.fileName
        })
        applyPreview(res)
      } finally {
        setParsing(false)
      }
    } catch (err) {
      pushToast({
        tone: 'error',
        title: '读取本地配置文件失败',
        detail: err instanceof Error ? err.message : String(err)
      })
    }
  }

  return {
    inputMode,
    setInputMode,
    subUrl,
    setSubUrl,
    subFetchProxy,
    setSubFetchProxy,
    rawText,
    setRawText,
    parsing,
    filter,
    setFilter,
    preview,
    probeMap,
    setProbeMap,
    selectedIds,
    setSelectedIds,
    handlePreviewUrl,
    handlePreviewRaw,
    handlePickLocalFile
  }
}

function useImportTargetPool(defaultPoolId: string | undefined, proxyPools: readonly ProxyPool[]) {
  const [targetPoolId, setTargetPoolId] = useState<string>(defaultPoolId || DEFAULT_PROXY_POOL_ID)
  const [newPoolName, setNewPoolName] = useState('')
  const [newPoolAutoFailover, setNewPoolAutoFailover] = useState(false)
  const [excludeCnLeaked, setExcludeCnLeaked] = useState(true)
  const [saveSubscriptionToPool, setSaveSubscriptionToPool] = useState(true)

  useEffect(() => {
    if (!defaultPoolId) return
    setTargetPoolId((prev) => (prev === CREATE_NEW_POOL_VALUE ? prev : defaultPoolId))
  }, [defaultPoolId])

  useEffect(() => {
    if (
      targetPoolId !== CREATE_NEW_POOL_VALUE &&
      proxyPools.length > 0 &&
      !proxyPools.some((p) => p.id === targetPoolId)
    ) {
      setTargetPoolId(DEFAULT_PROXY_POOL_ID)
    }
  }, [proxyPools, targetPoolId])

  return {
    targetPoolId,
    setTargetPoolId,
    newPoolName,
    setNewPoolName,
    newPoolAutoFailover,
    setNewPoolAutoFailover,
    excludeCnLeaked,
    setExcludeCnLeaked,
    saveSubscriptionToPool,
    setSaveSubscriptionToPool
  }
}

function buildImportRequest(
  preview: SubscriptionPreviewResult,
  tempIds: string[],
  poolTarget: ReturnType<typeof useImportTargetPool>
):
  | {
      creatingNewPool: boolean
      request: Parameters<
        NonNullable<ReturnType<typeof getMuseIsleApi>>['proxies']['importSubscription']
      >[0]
    }
  | { warning: string } {
  if (tempIds.length === 0) return { warning: '请先勾选至少 1 个要导入的节点' }
  const creatingNewPool = poolTarget.targetPoolId === CREATE_NEW_POOL_VALUE
  const resolvedNewPoolName = creatingNewPool
    ? poolTarget.newPoolName.trim() || preview.sourceLabel?.trim() || ''
    : ''
  if (creatingNewPool && !resolvedNewPoolName) {
    return { warning: '请先填写新建代理池的名称' }
  }
  return {
    creatingNewPool,
    request: {
      sessionId: preview.sessionId,
      tempIds,
      excludeCnLeaked: poolTarget.excludeCnLeaked,
      poolId: creatingNewPool ? undefined : poolTarget.targetPoolId,
      newPoolName: creatingNewPool ? resolvedNewPoolName : undefined,
      autoFailover: creatingNewPool ? poolTarget.newPoolAutoFailover : undefined,
      saveSubscriptionToPool:
        preview.sourceType === 'url' ? poolTarget.saveSubscriptionToPool : false
    }
  }
}

function useSubscriptionNodeCheck(
  coreAvailable: boolean,
  previewState: ReturnType<typeof useSubscriptionPreviewState>,
  excludeCnLeaked: boolean
) {
  const pushToast = useAppStore((s) => s.pushToast)
  const [checking, setChecking] = useState(false)

  const handleCheckNodes = async (onlySelected = false) => {
    const api = getMuseIsleApi()
    const { preview, selectedIds } = previewState
    if (!api || !preview) return

    const targetNodes = preview.nodes.filter(
      (n) => n.supported && (!onlySelected || selectedIds.has(n.tempId))
    )
    if (targetNodes.length === 0) {
      pushToast({ tone: 'warning', title: '没有可检测的节点' })
      return
    }
    if (targetNodes.some((n) => n.coreManaged) && !coreAvailable) {
      pushToast({
        tone: 'warning',
        title: '请先安装内置代理核心 (mihomo)',
        detail:
          '检测到高级协议节点（如 VLESS / Hysteria2 / AnyTLS / OpenVPN），点击上方「一键安装内置核心」即可启用'
      })
      return
    }

    setChecking(true)
    try {
      const res = await api.proxies.checkSubscription({
        sessionId: preview.sessionId,
        tempIds: targetNodes.map((n) => n.tempId),
        checkCnLeak: true
      })
      previewState.setProbeMap((prev) => ({ ...prev, ...res.results }))
      if (excludeCnLeaked) {
        previewState.setSelectedIds((prev) => pruneUnusableSelection(prev, res.results))
      }
      pushToast({
        tone: res.cnLeakedCount > 0 ? 'warning' : 'success',
        title: `检测完成：可用 ${res.reachableCount}/${res.checkedCount}`,
        detail: `未送中 ${res.cleanCount} · 送中(CN) ${res.cnLeakedCount} · IG 未知 ${res.unknownCnCount}`
      })
    } catch (err) {
      pushToast({
        tone: 'error',
        title: '节点检测失败',
        detail: err instanceof Error ? err.message : String(err)
      })
    } finally {
      setChecking(false)
    }
  }

  return { checking, handleCheckNodes }
}

export function useSubscriptionImport(
  active: boolean,
  defaultPoolId?: string,
  onImportedPool?: (poolId: string) => void
) {
  const proxyPools = useAppStore((s) => s.proxyPools)
  const refreshProxies = useAppStore((s) => s.refreshProxies)
  const refreshProxyPools = useAppStore((s) => s.refreshProxyPools)
  const pushToast = useAppStore((s) => s.pushToast)
  const bypassHostTun = useAppStore((s) => s.settings.isolation.bypassHostTun !== false)
  const bypassTunInterface = useAppStore((s) => s.settings.isolation.bypassTunInterface ?? '')
  const chainCoreThroughRelay = useAppStore((s) =>
    Boolean(s.settings.isolation.relayProxyEnabled && s.settings.isolation.chainCoreThroughRelay)
  )

  const core = useCoreBinaryStatus(active)
  const previewState = useSubscriptionPreviewState()
  const poolTarget = useImportTargetPool(defaultPoolId, proxyPools)
  const { checking, handleCheckNodes } = useSubscriptionNodeCheck(
    Boolean(core.coreStatus?.available),
    previewState,
    poolTarget.excludeCnLeaked
  )
  const [importing, setImporting] = useState(false)

  const handleImportSelected = async () => {
    const api = getMuseIsleApi()
    const { preview, selectedIds } = previewState
    if (!api || !preview) return
    const built = buildImportRequest(preview, Array.from(selectedIds), poolTarget)
    if ('warning' in built) {
      pushToast({ tone: 'warning', title: built.warning })
      return
    }
    setImporting(true)
    try {
      const res = await api.proxies.importSubscription(built.request)
      await Promise.all([refreshProxies(), refreshProxyPools()])
      if (built.creatingNewPool) {
        poolTarget.setTargetPoolId(res.poolId)
        poolTarget.setNewPoolName('')
        poolTarget.setNewPoolAutoFailover(false)
      }
      onImportedPool?.(res.poolId)
      pushToast({
        tone: 'success',
        ...buildImportToast(res, proxyPools, preview, poolTarget.saveSubscriptionToPool)
      })
    } catch (err) {
      pushToast({
        tone: 'error',
        title: '导入节点失败',
        detail: err instanceof Error ? err.message : String(err)
      })
    } finally {
      setImporting(false)
    }
  }

  const stats = useMemo(
    () => computeSubscriptionStats(previewState.preview?.nodes ?? [], previewState.probeMap),
    [previewState.preview, previewState.probeMap]
  )

  const filteredNodes = useMemo(
    () =>
      (previewState.preview?.nodes ?? []).filter((node) =>
        matchesNodeFilter(previewState.filter, previewState.probeMap[node.tempId])
      ),
    [previewState.preview, previewState.probeMap, previewState.filter]
  )

  const toggleNode = (node: ParsedSubscriptionNodeSummary) => {
    if (!node.supported) return
    previewState.setSelectedIds((prev) => {
      const next = new Set(prev)
      if (next.has(node.tempId)) next.delete(node.tempId)
      else next.add(node.tempId)
      return next
    })
  }

  const selectByPredicate = (predicate: (probe: ProxyProbeResult | undefined) => boolean) => {
    if (!previewState.preview) return
    const next = new Set<string>()
    for (const node of previewState.preview.nodes) {
      if (node.supported && predicate(previewState.probeMap[node.tempId])) next.add(node.tempId)
    }
    previewState.setSelectedIds(next)
  }

  return {
    ...core,
    ...previewState,
    ...poolTarget,
    proxyPools,
    bypassHostTun,
    bypassTunInterface,
    chainCoreThroughRelay,
    checking,
    importing,
    stats,
    filteredNodes,
    handleCheckNodes,
    handleImportSelected,
    toggleNode,
    selectCleanNodes: () =>
      selectByPredicate((probe) => Boolean(probe?.ok && probe.cnLeakStatus === 'clean')),
    selectReachableNonCn: () =>
      selectByPredicate((probe) => Boolean(probe?.ok && probe.cnLeakStatus !== 'cn_leaked')),
    selectAllSupported: () => selectByPredicate(() => true),
    clearSelection: () => previewState.setSelectedIds(new Set())
  }
}
