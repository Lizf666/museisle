import { useEffect, useMemo, useState } from 'react'
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  Cpu,
  Download,
  FileUp,
  Globe,
  Link2,
  Plus,
  RefreshCw,
  ShieldAlert,
  ShieldCheck
} from 'lucide-react'
import { describeNodeError } from '@shared/nodeError'
import { DEFAULT_PROXY_POOL_ID } from '@shared/proxyPool'
import type {
  ParsedSubscriptionNodeSummary,
  ProxyCoreStatus,
  ProxyProbeResult,
  SubscriptionPreviewResult
} from '@shared/types'
import { cn } from '@/lib/cn'
import { getMuseIsleApi } from '@/lib/ipcClient'
import { useAppStore } from '@/store/useAppStore'

type NodeFilter = 'all' | 'clean' | 'cn_leaked' | 'reachable' | 'failed'

const CREATE_NEW_POOL_VALUE = '__create_new_pool__'

function formatProtocolBadge(protocol: string): string {
  switch (protocol.toLowerCase()) {
    case 'hysteria2':
      return 'HY2'
    case 'hysteria':
      return 'HY1'
    case 'wireguard':
      return 'WG'
    case 'openvpn':
      return 'OPENVPN'
    case 'anytls':
      return 'ANYTLS'
    default:
      return protocol.toUpperCase()
  }
}

interface SubscriptionImportCardProps {
  defaultPoolId?: string
  onImportedPool?: (poolId: string) => void
}

export function SubscriptionImportCard({
  defaultPoolId,
  onImportedPool
}: SubscriptionImportCardProps = {}) {
  const proxyPools = useAppStore((s) => s.proxyPools)
  const refreshProxies = useAppStore((s) => s.refreshProxies)
  const refreshProxyPools = useAppStore((s) => s.refreshProxyPools)
  const pushToast = useAppStore((s) => s.pushToast)
  const customCoreBinaryPath = useAppStore((s) => s.settings.isolation.proxyCoreBinaryPath ?? '')
  const bypassHostTun = useAppStore((s) => s.settings.isolation.bypassHostTun !== false)
  const bypassTunInterface = useAppStore((s) => s.settings.isolation.bypassTunInterface ?? '')
  const chainCoreThroughRelay = useAppStore((s) =>
    Boolean(s.settings.isolation.relayProxyEnabled && s.settings.isolation.chainCoreThroughRelay)
  )

  const [coreStatus, setCoreStatus] = useState<ProxyCoreStatus | null>(null)
  const [loadingCore, setLoadingCore] = useState(false)
  const [installingCore, setInstallingCore] = useState(false)

  const [inputMode, setInputMode] = useState<'url' | 'raw'>('url')
  const [subUrl, setSubUrl] = useState('')
  const [subFetchProxy, setSubFetchProxy] = useState('')
  const [rawText, setRawText] = useState('')
  const [rawSourceLabel, setRawSourceLabel] = useState('')

  const [parsing, setParsing] = useState(false)
  const [checking, setChecking] = useState(false)
  const [importing, setImporting] = useState(false)
  const [excludeCnLeaked, setExcludeCnLeaked] = useState(true)
  const [targetPoolId, setTargetPoolId] = useState<string>(defaultPoolId || DEFAULT_PROXY_POOL_ID)
  const [newPoolName, setNewPoolName] = useState('')
  const [newPoolAutoFailover, setNewPoolAutoFailover] = useState(false)
  const [saveSubscriptionToPool, setSaveSubscriptionToPool] = useState(true)
  const [filter, setFilter] = useState<NodeFilter>('all')

  const [preview, setPreview] = useState<SubscriptionPreviewResult | null>(null)
  const [probeMap, setProbeMap] = useState<Record<string, ProxyProbeResult>>({})
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set())

  useEffect(() => {
    if (defaultPoolId && targetPoolId !== CREATE_NEW_POOL_VALUE) {
      setTargetPoolId(defaultPoolId)
    }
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

  const loadCoreStatus = async () => {
    const api = getMuseIsleApi()
    if (!api) return
    setLoadingCore(true)
    try {
      const status = await api.proxies.getCoreStatus()
      setCoreStatus(status)
    } catch {
      // ignore
    } finally {
      setLoadingCore(false)
    }
  }

  useEffect(() => {
    void loadCoreStatus()
  }, [customCoreBinaryPath])

  const handleInstallCore = async (forceDownload = false) => {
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
  }

  const applyPreview = (res: SubscriptionPreviewResult) => {
    setPreview(res)
    setProbeMap({})
    setFilter('all')
    const initialSelected = new Set(res.nodes.filter((n) => n.supported).map((n) => n.tempId))
    setSelectedIds(initialSelected)
    pushToast({
      tone: res.supportedCount > 0 ? 'success' : 'warning',
      title: `解析完成：共 ${res.totalParsed} 个节点（支持 ${res.supportedCount} 个）`,
      detail:
        res.unsupportedCount > 0
          ? `另有 ${res.unsupportedCount} 个不受支持节点已标记`
          : '可直接点击「批量检测连通性与送中」或导入至代理池'
    })
  }

  const handlePreviewUrl = async () => {
    const api = getMuseIsleApi()
    if (!api || !subUrl.trim()) return
    setParsing(true)
    try {
      const res = await api.proxies.previewSubscription({
        url: subUrl.trim(),
        fetchProxyUrl: subFetchProxy.trim() || undefined
      })
      applyPreview(res)
    } catch (err) {
      pushToast({
        tone: 'error',
        title: '解析订阅链接失败',
        detail: err instanceof Error ? err.message : String(err)
      })
    } finally {
      setParsing(false)
    }
  }

  const handlePreviewRaw = async () => {
    const api = getMuseIsleApi()
    if (!api || !rawText.trim()) return
    setParsing(true)
    try {
      const res = await api.proxies.previewSubscription({
        rawContent: rawText,
        sourceLabel: rawSourceLabel.trim() || undefined,
        fetchProxyUrl: subFetchProxy.trim() || undefined
      })
      applyPreview(res)
    } catch (err) {
      pushToast({
        tone: 'error',
        title: '解析配置内容失败',
        detail: err instanceof Error ? err.message : String(err)
      })
    } finally {
      setParsing(false)
    }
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

  const handleCheckNodes = async (onlySelected = false) => {
    const api = getMuseIsleApi()
    if (!api || !preview) return

    const targetNodes = preview.nodes.filter(
      (n) => n.supported && (!onlySelected || selectedIds.has(n.tempId))
    )
    if (targetNodes.length === 0) {
      pushToast({ tone: 'warning', title: '没有可检测的节点' })
      return
    }

    const needsCore = targetNodes.some((n) => n.coreManaged)
    if (needsCore && !coreStatus?.available) {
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
      setProbeMap((prev) => ({ ...prev, ...res.results }))

      // Automatically deselect CN-leaked and unreachable nodes if excludeCnLeaked is checked.
      if (excludeCnLeaked) {
        setSelectedIds((prev) => {
          const next = new Set(prev)
          for (const [id, probe] of Object.entries(res.results)) {
            if (!probe.ok || probe.cnLeakStatus === 'cn_leaked') {
              next.delete(id)
            }
          }
          return next
        })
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

  const handleImportSelected = async () => {
    const api = getMuseIsleApi()
    if (!api || !preview) return
    const tempIds = Array.from(selectedIds)
    if (tempIds.length === 0) {
      pushToast({ tone: 'warning', title: '请先勾选至少 1 个要导入的节点' })
      return
    }
    const creatingNewPool = targetPoolId === CREATE_NEW_POOL_VALUE
    const resolvedNewPoolName = creatingNewPool
      ? newPoolName.trim() || preview.sourceLabel?.trim() || ''
      : ''
    if (creatingNewPool && !resolvedNewPoolName) {
      pushToast({ tone: 'warning', title: '请先填写新建代理池的名称' })
      return
    }
    setImporting(true)
    try {
      const res = await api.proxies.importSubscription({
        sessionId: preview.sessionId,
        tempIds,
        excludeCnLeaked,
        poolId: creatingNewPool ? undefined : targetPoolId,
        newPoolName: creatingNewPool ? resolvedNewPoolName : undefined,
        autoFailover: creatingNewPool ? newPoolAutoFailover : undefined,
        saveSubscriptionToPool: preview.sourceType === 'url' ? saveSubscriptionToPool : false
      })
      await Promise.all([refreshProxies(), refreshProxyPools()])
      const targetPoolName =
        res.pools?.find((p) => p.id === res.poolId)?.name ||
        proxyPools.find((p) => p.id === res.poolId)?.name ||
        '默认代理池'
      if (creatingNewPool) {
        setTargetPoolId(res.poolId)
        setNewPoolName('')
        setNewPoolAutoFailover(false)
      }
      onImportedPool?.(res.poolId)
      pushToast({
        tone: 'success',
        title: `已导入 ${res.added} 个节点至「${targetPoolName}」`,
        detail: [
          res.skippedDuplicates > 0 ? `去重跳过 ${res.skippedDuplicates}` : '',
          res.skippedCnLeaked > 0 ? `过滤送中 ${res.skippedCnLeaked}` : '',
          preview.sourceType === 'url' && saveSubscriptionToPool ? '已绑定订阅链接' : '',
          `总计 ${res.total} 个槽位`
        ]
          .filter(Boolean)
          .join(' · ')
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

  const stats = useMemo(() => {
    const nodes = preview?.nodes ?? []
    let reachable = 0
    let clean = 0
    let cnLeaked = 0
    let failed = 0
    for (const node of nodes) {
      const p = probeMap[node.tempId]
      if (!p) continue
      if (p.ok) {
        reachable += 1
        if (p.cnLeakStatus === 'clean') clean += 1
        else if (p.cnLeakStatus === 'cn_leaked') cnLeaked += 1
      } else {
        failed += 1
      }
    }
    return { total: nodes.length, reachable, clean, cnLeaked, failed }
  }, [preview, probeMap])

  const filteredNodes = useMemo(() => {
    const nodes = preview?.nodes ?? []
    return nodes.filter((node) => {
      const p = probeMap[node.tempId]
      if (filter === 'all') return true
      if (filter === 'clean') return p?.ok && p.cnLeakStatus === 'clean'
      if (filter === 'cn_leaked') return p?.cnLeakStatus === 'cn_leaked'
      if (filter === 'reachable') return p?.ok === true
      if (filter === 'failed') return p !== undefined && !p.ok
      return true
    })
  }, [preview, probeMap, filter])

  const toggleNode = (node: ParsedSubscriptionNodeSummary) => {
    if (!node.supported) return
    setSelectedIds((prev) => {
      const next = new Set(prev)
      if (next.has(node.tempId)) next.delete(node.tempId)
      else next.add(node.tempId)
      return next
    })
  }

  const selectCleanNodes = () => {
    if (!preview) return
    const next = new Set<string>()
    for (const n of preview.nodes) {
      if (!n.supported) continue
      const p = probeMap[n.tempId]
      if (p?.ok && p.cnLeakStatus === 'clean') next.add(n.tempId)
    }
    setSelectedIds(next)
  }

  const selectReachableNonCn = () => {
    if (!preview) return
    const next = new Set<string>()
    for (const n of preview.nodes) {
      if (!n.supported) continue
      const p = probeMap[n.tempId]
      if (p?.ok && p.cnLeakStatus !== 'cn_leaked') next.add(n.tempId)
    }
    setSelectedIds(next)
  }

  return (
    <div className="space-y-4 rounded-2xl border border-accent-500/25 bg-surface p-5 shadow-card">
      {/* Header + Built-in Core Status */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 className="flex items-center gap-2 text-[14px] font-semibold text-ink">
            <Cpu className="size-4 text-accent-500" />
            内置代理核心（Mihomo）· Clash 订阅与送中检测
          </h3>
          <p className="mt-0.5 text-[11.5px] text-ink-muted">
            原生运行 VLESS+REALITY / Hysteria2 / AnyTLS / OpenVPN / SS / VMess / Trojan / TUIC /
            WireGuard；支持直拉订阅、导入本地 YAML/.ovpn，并基于 Instagram
            移动端接口检测节点是否送中（CN）。
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {bypassHostTun &&
            coreStatus?.available &&
            !chainCoreThroughRelay &&
            (bypassTunInterface.trim() || coreStatus?.detectedPhysicalInterface) && (
              <span
                title="内置代理核心已绑定至物理网卡直出，自动绕过宿主机 Clash/Surge TUN"
                className="inline-flex items-center gap-1 rounded-full border border-accent-500/30 bg-accent-50/70 px-2.5 py-1 font-mono text-[10.5px] font-medium text-accent-700"
              >
                绕 TUN: {bypassTunInterface.trim() || coreStatus?.detectedPhysicalInterface}
              </span>
            )}
          <button
            type="button"
            disabled={loadingCore}
            onClick={() => void loadCoreStatus()}
            title="刷新核心状态"
            className="press-icon rounded-lg border border-line-strong bg-main p-1.5 text-ink-muted hover:bg-hover hover:text-ink"
          >
            <RefreshCw className={cn('size-3.5', loadingCore && 'animate-spin')} />
          </button>

          {coreStatus?.available ? (
            <span className="inline-flex items-center gap-1.5 rounded-full border border-status-online/35 bg-status-online/10 px-2.5 py-1 text-[11px] font-medium text-status-online-ink">
              <CheckCircle2 className="size-3.5" />
              mihomo {coreStatus.version}
            </span>
          ) : (
            <button
              type="button"
              disabled={installingCore}
              onClick={() => void handleInstallCore(false)}
              className="press inline-flex items-center gap-1.5 rounded-xl bg-accent-600 px-3 py-1.5 text-[12px] font-medium text-accent-fg hover:bg-accent-700 disabled:opacity-50"
            >
              <Download className={cn('size-3.5', installingCore && 'animate-bounce')} />
              {installingCore ? '正在下载核心…' : '一键安装内置核心'}
            </button>
          )}
        </div>
      </div>

      {coreStatus && !coreStatus.available && coreStatus.error && (
        <div className="flex items-start gap-2 rounded-xl border border-status-attention/30 bg-status-attention/10 px-3 py-2 text-[11.5px] text-status-attention-ink">
          <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
          <span>{coreStatus.error}</span>
        </div>
      )}

      {/* Input Mode Switcher + File Picker */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="inline-flex rounded-xl border border-line bg-main p-0.5 text-[12px]">
          <button
            type="button"
            onClick={() => setInputMode('url')}
            className={cn(
              'press inline-flex items-center gap-1.5 rounded-lg px-3 py-1 font-medium transition-colors',
              inputMode === 'url'
                ? 'bg-surface text-ink shadow-hairline'
                : 'text-ink-muted hover:text-ink'
            )}
          >
            <Link2 className="size-3.5" />
            订阅链接 (URL)
          </button>
          <button
            type="button"
            onClick={() => setInputMode('raw')}
            className={cn(
              'press inline-flex items-center gap-1.5 rounded-lg px-3 py-1 font-medium transition-colors',
              inputMode === 'raw'
                ? 'bg-surface text-ink shadow-hairline'
                : 'text-ink-muted hover:text-ink'
            )}
          >
            <Globe className="size-3.5" />
            粘贴 YAML / 节点链接 / .ovpn
          </button>
        </div>

        <button
          type="button"
          disabled={parsing}
          onClick={() => void handlePickLocalFile()}
          className="press inline-flex items-center gap-1.5 rounded-xl border border-line-strong bg-main px-3 py-1.5 text-[12px] font-medium text-ink hover:bg-hover disabled:opacity-50"
        >
          <FileUp className="size-3.5 text-accent-500" />
          导入本地 YAML / OVPN 文件
        </button>
      </div>

      {/* URL Input Mode */}
      {inputMode === 'url' ? (
        <div className="space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <input
              value={subUrl}
              onChange={(e) => setSubUrl(e.target.value)}
              placeholder="https://example.com/sub.yaml（支持 Clash / Mihomo YAML 与 Base64 订阅链接，仅本机使用不落仓库）"
              className="min-w-0 flex-1 rounded-xl border border-line-strong bg-main px-3 py-2 font-mono text-[12px] text-ink placeholder:text-ink-faint focus:border-accent-500"
            />
            <button
              type="button"
              disabled={parsing || !subUrl.trim()}
              onClick={() => void handlePreviewUrl()}
              className="press inline-flex shrink-0 items-center gap-1.5 rounded-xl bg-accent-600 px-4 py-2 text-[12px] font-medium text-accent-fg hover:bg-accent-700 disabled:opacity-45"
            >
              <RefreshCw className={cn('size-3.5', parsing && 'animate-spin')} />
              {parsing ? '拉取解析中…' : '拉取并解析'}
            </button>
          </div>
          <div className="flex flex-wrap items-center gap-2 text-[11px] text-ink-muted">
            <span className="shrink-0">拉取订阅临时代理（可选）：</span>
            <input
              value={subFetchProxy}
              onChange={(e) => setSubFetchProxy(e.target.value)}
              placeholder="留空自动依次尝试：直连 → DoH防污染 → 系统代理/本机Clash端口（也可手动填如 http://127.0.0.1:7897）"
              className="min-w-0 flex-1 rounded-lg border border-line bg-main px-2.5 py-1 font-mono text-[11px] text-ink placeholder:text-ink-faint focus:border-accent-500"
            />
          </div>
        </div>
      ) : (
        <div className="space-y-2">
          <textarea
            rows={4}
            value={rawText}
            onChange={(e) => setRawText(e.target.value)}
            placeholder={`粘贴 Clash/Mihomo YAML（含 openvpn / vless / hysteria2 / anytls 等）、.ovpn 文件内容、节点链接，或直接粘贴单条订阅 URL（将自动拉取）：\nvless://uuid@host:443?security=reality&pbk=...&flow=xtls-rprx-vision#JP\nhysteria2://pass@host:443?sni=...#SG\nanytls://pass@host:443?sni=...#US`}
            className="w-full resize-y rounded-xl border border-line-strong bg-main p-3 font-mono text-[11.5px] text-ink placeholder:text-ink-faint focus:border-accent-500"
          />
          <div className="flex justify-end">
            <button
              type="button"
              disabled={parsing || !rawText.trim()}
              onClick={() => void handlePreviewRaw()}
              className="press inline-flex items-center gap-1.5 rounded-xl bg-accent-600 px-4 py-1.5 text-[12px] font-medium text-accent-fg hover:bg-accent-700 disabled:opacity-45"
            >
              <RefreshCw className={cn('size-3.5', parsing && 'animate-spin')} />
              {parsing ? '解析中…' : '解析节点列表'}
            </button>
          </div>
        </div>
      )}

      {/* Parsed Preview & CN-Leak Checker Table */}
      {preview && (
        <div className="space-y-3 rounded-xl border border-line bg-main p-3.5">
          {/* Toolbar & Stats */}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1.5 text-[11.5px]">
              <span className="font-semibold text-ink">
                解析结果：{stats.total} 节点
                {preview.sourceLabel ? ` (${preview.sourceLabel})` : ''}
              </span>
              {stats.reachable > 0 && (
                <span className="rounded-md bg-sunken px-1.5 py-0.5 text-ink-secondary">
                  可用 {stats.reachable}
                </span>
              )}
              {stats.clean > 0 && (
                <span className="rounded-md bg-status-online/12 px-1.5 py-0.5 font-medium text-status-online-ink">
                  未送中 {stats.clean}
                </span>
              )}
              {stats.cnLeaked > 0 && (
                <span className="rounded-md bg-status-error/14 px-1.5 py-0.5 font-medium text-status-error-ink">
                  送中(CN) {stats.cnLeaked}
                </span>
              )}
              {stats.failed > 0 && (
                <span className="rounded-md bg-status-attention/14 px-1.5 py-0.5 text-status-attention-ink">
                  失败 {stats.failed}
                </span>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              {selectedIds.size > 0 && selectedIds.size < preview.supportedCount && (
                <button
                  type="button"
                  disabled={checking}
                  onClick={() => void handleCheckNodes(true)}
                  className="press inline-flex items-center gap-1.5 rounded-lg border border-line-strong bg-surface px-2.5 py-1.5 text-[11.5px] font-medium text-ink hover:bg-hover disabled:opacity-50"
                >
                  <Activity
                    className={cn('size-3.5 text-accent-500', checking && 'animate-pulse')}
                  />
                  仅检测选中 ({selectedIds.size})
                </button>
              )}
              <button
                type="button"
                disabled={checking || preview.supportedCount === 0}
                onClick={() => void handleCheckNodes(false)}
                className="press inline-flex items-center gap-1.5 rounded-lg border border-accent-500/40 bg-accent-50/70 px-3 py-1.5 text-[11.5px] font-semibold text-accent-700 hover:bg-accent-50 disabled:opacity-50"
              >
                <Activity className={cn('size-3.5', checking && 'animate-pulse')} />
                {checking ? '检测连通性与送中…' : '检测全部节点（含送中检测）'}
              </button>
            </div>
          </div>

          {preview.warnings.length > 0 && (
            <div className="rounded-lg border border-status-attention/25 bg-status-attention/8 px-2.5 py-1.5 text-[11px] text-status-attention-ink">
              {preview.warnings.slice(0, 3).join('；')}
              {preview.warnings.length > 3 ? ` 等 ${preview.warnings.length} 条提示` : ''}
            </div>
          )}

          {/* Filter & Quick Select Controls */}
          <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
            <div className="flex flex-wrap items-center gap-1">
              {(
                [
                  { id: 'all', label: `全部 (${stats.total})` },
                  { id: 'clean', label: `未送中 (${stats.clean})` },
                  { id: 'cn_leaked', label: `已送中 (${stats.cnLeaked})` },
                  { id: 'reachable', label: `可用 (${stats.reachable})` },
                  { id: 'failed', label: `不可用 (${stats.failed})` }
                ] as Array<{ id: NodeFilter; label: string }>
              ).map((item) => (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setFilter(item.id)}
                  className={cn(
                    'rounded-md border px-2 py-0.5 font-medium transition-colors',
                    filter === item.id
                      ? 'border-accent-500 bg-accent-50 text-accent-700'
                      : 'border-line bg-surface text-ink-muted hover:text-ink'
                  )}
                >
                  {item.label}
                </button>
              ))}
            </div>

            <div className="flex flex-wrap items-center gap-1.5 text-ink-muted">
              {stats.clean > 0 && (
                <button
                  type="button"
                  onClick={selectCleanNodes}
                  className="font-medium text-status-online-ink hover:underline"
                >
                  仅选未送中
                </button>
              )}
              {stats.reachable > 0 && (
                <button
                  type="button"
                  onClick={selectReachableNonCn}
                  className="hover:text-ink hover:underline"
                >
                  选可用非送中
                </button>
              )}
              <button
                type="button"
                onClick={() =>
                  setSelectedIds(
                    new Set(preview.nodes.filter((n) => n.supported).map((n) => n.tempId))
                  )
                }
                className="hover:text-ink hover:underline"
              >
                全选
              </button>
              <button
                type="button"
                onClick={() => setSelectedIds(new Set())}
                className="hover:text-ink hover:underline"
              >
                清空
              </button>
            </div>
          </div>

          {/* Node List */}
          <div className="max-h-72 divide-y divide-line overflow-y-auto rounded-xl border border-line bg-surface">
            {filteredNodes.length === 0 ? (
              <div className="py-6 text-center text-[12px] text-ink-faint">
                当前筛选条件下无节点
              </div>
            ) : (
              filteredNodes.map((node) => {
                const probe = probeMap[node.tempId]
                const checked = selectedIds.has(node.tempId)
                return (
                  <label
                    key={node.tempId}
                    className={cn(
                      'flex cursor-pointer flex-wrap items-center justify-between gap-2 px-3 py-2 text-[11.5px] transition-colors hover:bg-hover/60',
                      !node.supported && 'cursor-not-allowed opacity-55'
                    )}
                  >
                    <div className="flex min-w-0 flex-1 items-center gap-2">
                      <input
                        type="checkbox"
                        disabled={!node.supported}
                        checked={checked}
                        onChange={() => toggleNode(node)}
                        className="accent-accent-600"
                      />
                      <span className="shrink-0 rounded bg-accent-50 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-accent-700">
                        {formatProtocolBadge(node.protocol)}
                      </span>
                      <span className="truncate font-medium text-ink">{node.name}</span>
                      {node.protocolDetail && (
                        <span className="hidden shrink-0 rounded bg-sunken px-1.5 py-0.5 font-mono text-[10px] text-ink-muted sm:inline">
                          {node.protocolDetail}
                        </span>
                      )}
                      <span className="truncate font-mono text-[10.5px] text-ink-faint">
                        {node.host}:{node.port}
                      </span>
                    </div>

                    <div className="flex shrink-0 items-center gap-1.5">
                      {!node.supported ? (
                        <span className="text-[10.5px] text-status-error-ink">
                          {node.unsupportedReason ?? '不支持'}
                        </span>
                      ) : !probe ? (
                        <span className="text-[10.5px] text-ink-faint">待检测</span>
                      ) : !probe.ok ? (
                        <span
                          title={probe.error}
                          className="max-w-[180px] truncate rounded bg-status-error/12 px-1.5 py-0.5 text-[10.5px] text-status-error-ink"
                        >
                          不可用 · {describeNodeError(probe.error)}
                        </span>
                      ) : (
                        <>
                          {probe.country && (
                            <span className="rounded border border-line bg-sunken px-1.5 py-0.2 font-mono text-[10px] font-semibold text-ink-secondary">
                              {probe.country}
                            </span>
                          )}
                          {probe.exitIp && (
                            <span className="hidden font-mono text-[10.5px] text-ink-muted md:inline">
                              {probe.exitIp}
                            </span>
                          )}
                          {typeof probe.latencyMs === 'number' && (
                            <span className="font-mono text-[10.5px] text-ink-muted tabular-nums">
                              {Math.round(probe.latencyMs)}ms
                            </span>
                          )}
                          {probe.cnLeakStatus === 'cn_leaked' ? (
                            <span className="inline-flex items-center gap-1 rounded-full bg-status-error/15 px-2 py-0.5 text-[10.5px] font-semibold text-status-error-ink">
                              <ShieldAlert className="size-3" />
                              送中 (IG:{probe.igCountryCode ?? 'CN'})
                            </span>
                          ) : probe.cnLeakStatus === 'clean' ? (
                            probe.country &&
                            probe.igCountryCode &&
                            probe.country !== probe.igCountryCode ? (
                              <span
                                title={`未送中，但 Meta 识别地区 (${probe.igCountryCode}) 与出口国家 (${probe.country}) 不一致，可能影响部分地区功能`}
                                className="inline-flex items-center gap-1 rounded-full bg-status-attention/15 px-2 py-0.5 text-[10.5px] font-semibold text-status-attention-ink"
                              >
                                <ShieldAlert className="size-3" />
                                地区错配 (IG:{probe.igCountryCode}≠{probe.country})
                              </span>
                            ) : (
                              <span className="inline-flex items-center gap-1 rounded-full bg-status-online/14 px-2 py-0.5 text-[10.5px] font-semibold text-status-online-ink">
                                <ShieldCheck className="size-3" />
                                未送中 (IG:{probe.igCountryCode})
                              </span>
                            )
                          ) : (
                            <span
                              title={probe.cnLeakError}
                              className="rounded-full bg-sunken px-2 py-0.5 text-[10.5px] text-ink-muted"
                            >
                              IG 未知
                            </span>
                          )}
                        </>
                      )}
                    </div>
                  </label>
                )
              })
            )}
          </div>

          {/* Import Target Pool & Action Footer */}
          <div className="space-y-2.5 rounded-xl border border-line bg-surface p-3">
            <div className="flex flex-wrap items-center gap-2">
              <span className="shrink-0 text-[11.5px] font-medium text-ink">导入目标代理池：</span>
              <select
                value={targetPoolId}
                onChange={(e) => setTargetPoolId(e.target.value)}
                className="min-w-[160px] rounded-lg border border-line-strong bg-main px-2.5 py-1 text-[12px] text-ink focus:border-accent-500"
              >
                {proxyPools.map((pool) => (
                  <option key={pool.id} value={pool.id}>
                    {pool.name}
                    {pool.isDefault ? '（默认）' : ''}
                  </option>
                ))}
                <option value={CREATE_NEW_POOL_VALUE}>+ 新建代理池并导入…</option>
              </select>

              {targetPoolId === CREATE_NEW_POOL_VALUE && (
                <>
                  <input
                    value={newPoolName}
                    onChange={(e) => setNewPoolName(e.target.value)}
                    placeholder={
                      preview.sourceLabel
                        ? `新代理池名称（默认：${preview.sourceLabel}）`
                        : '输入新代理池名称，例如：日本专线 / 主力机场'
                    }
                    className="min-w-[200px] flex-1 rounded-lg border border-line-strong bg-main px-2.5 py-1 text-[12px] text-ink placeholder:text-ink-faint focus:border-accent-500"
                  />
                  <label className="flex cursor-pointer items-center gap-1.5 text-[11.5px] text-ink-secondary">
                    <input
                      type="checkbox"
                      checked={newPoolAutoFailover}
                      onChange={(e) => setNewPoolAutoFailover(e.target.checked)}
                      className="accent-accent-600"
                    />
                    故障/送中自动切同池下一未送中节点
                  </label>
                </>
              )}
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
              <div className="flex flex-wrap items-center gap-3">
                <label className="flex cursor-pointer items-center gap-1.5 text-[11.5px] text-ink-secondary">
                  <input
                    type="checkbox"
                    checked={excludeCnLeaked}
                    onChange={(e) => setExcludeCnLeaked(e.target.checked)}
                    className="accent-accent-600"
                  />
                  导入时跳过「送中 (IG: CN)」节点
                </label>

                {preview.sourceType === 'url' && (
                  <label className="flex cursor-pointer items-center gap-1.5 text-[11.5px] text-ink-secondary">
                    <input
                      type="checkbox"
                      checked={saveSubscriptionToPool}
                      onChange={(e) => setSaveSubscriptionToPool(e.target.checked)}
                      className="accent-accent-600"
                    />
                    同时将该订阅链接绑定到此代理池（本地保存，可随时编辑与一键刷新）
                  </label>
                )}
              </div>

              <button
                type="button"
                disabled={importing || selectedIds.size === 0}
                onClick={() => void handleImportSelected()}
                className="press inline-flex items-center gap-1.5 rounded-xl bg-accent-600 px-4 py-1.5 text-[12px] font-medium text-accent-fg hover:bg-accent-700 disabled:opacity-45"
              >
                <Plus className="size-3.5" />
                {importing ? '正在加密导入…' : `导入选中节点 (${selectedIds.size})`}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
