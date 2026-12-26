import { useEffect, useState } from 'react'
import {
  Activity,
  Check,
  Compass,
  Copy,
  FolderPlus,
  KeyRound,
  Layers,
  Link2,
  Moon,
  Network,
  Palette,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  Server,
  ShieldAlert,
  ShieldCheck,
  Sun,
  Trash2,
  Zap
} from 'lucide-react'
import { describeNodeError } from '@shared/nodeError'
import type { McpClientSnippets } from '@shared/ipc'
import { getSlotIpUsage } from '@shared/proxyIpUsage'
import {
  clampMaxAccountsPerProxy,
  DEFAULT_PROXY_POOL_ID,
  getSlotAssignedAccountIds,
  normalizeSlotPoolId
} from '@shared/proxyPool'
import type {
  ManualObserverMode,
  McpApprovalMode,
  McpRoutingPolicy,
  OrchestratorProxyMode,
  OrchestratorTestResult,
  OrchestratorToolCallMode,
  ProxyScheme,
  ThemeMode
} from '@shared/types'
import { cn } from '@/lib/cn'
import { getMuseIsleApi } from '@/lib/ipcClient'
import { type SettingsTab, useAppStore } from '@/store/useAppStore'
import { SubscriptionImportCard } from './SubscriptionImportCard'

const QUICK_IMPORT_NEW_POOL = '__quick_import_new_pool__'

interface HeaderPair {
  key: string
  value: string
}

function recordToPairs(headers: Record<string, string>): HeaderPair[] {
  const entries = Object.entries(headers)
  return entries.length > 0 ? entries.map(([key, value]) => ({ key, value })) : []
}

function pairsToRecord(pairs: HeaderPair[]): Record<string, string> {
  const result: Record<string, string> = {}
  for (const pair of pairs) {
    const k = pair.key.trim()
    if (k) result[k] = pair.value
  }
  return result
}

export function SettingsView() {
  const settingsTab = useAppStore((s) => s.settingsTab)
  const openSettings = useAppStore((s) => s.openSettings)
  const settings = useAppStore((s) => s.settings)
  const accounts = useAppStore((s) => s.accounts)
  const proxies = useAppStore((s) => s.proxies)
  const proxyPools = useAppStore((s) => s.proxyPools)
  const runtimeStatus = useAppStore((s) => s.runtimeStatus)
  const mcpStatus = useAppStore((s) => s.mcpStatus)
  const updateOrchestratorConfig = useAppStore((s) => s.updateOrchestratorConfig)
  const updateAppSettings = useAppStore((s) => s.updateAppSettings)
  const setTheme = useAppStore((s) => s.setTheme)
  const createProxyPool = useAppStore((s) => s.createProxyPool)
  const updateProxyPool = useAppStore((s) => s.updateProxyPool)
  const deleteProxyPool = useAppStore((s) => s.deleteProxyPool)
  const syncProxyPool = useAppStore((s) => s.syncProxyPool)
  const moveSlotsToPool = useAppStore((s) => s.moveSlotsToPool)
  const importProxies = useAppStore((s) => s.importProxies)
  const removeProxy = useAppStore((s) => s.removeProxy)
  const quarantineProxy = useAppStore((s) => s.quarantineProxy)
  const unquarantineProxy = useAppStore((s) => s.unquarantineProxy)
  const autoAssignProxies = useAppStore((s) => s.autoAssignProxies)
  const probeProxy = useAppStore((s) => s.probeProxy)
  const probeAllProxies = useAppStore((s) => s.probeAllProxies)
  const toggleMcpServer = useAppStore((s) => s.toggleMcpServer)
  const refreshMcpStatus = useAppStore((s) => s.refreshMcpStatus)
  const pushToast = useAppStore((s) => s.pushToast)

  // --- Tab 1: Orchestrator ---
  const [baseUrl, setBaseUrl] = useState(settings.orchestrator.baseUrl)
  const [apiKeyInput, setApiKeyInput] = useState('')
  const [model, setModel] = useState(settings.orchestrator.model)
  const [availableModels, setAvailableModels] = useState<string[]>([])
  const [fetchingModels, setFetchingModels] = useState(false)
  const [temperature, setTemperature] = useState(settings.orchestrator.temperature)
  const [maxTokens, setMaxTokens] = useState(settings.orchestrator.maxTokens)
  const [toolCallMode, setToolCallMode] = useState<OrchestratorToolCallMode>(
    settings.orchestrator.toolCallMode
  )
  const [customUserAgent, setCustomUserAgent] = useState(settings.orchestrator.customUserAgent)
  const [headerPairs, setHeaderPairs] = useState<HeaderPair[]>(() =>
    recordToPairs(settings.orchestrator.customHeaders)
  )
  const [orchProxyMode, setOrchProxyMode] = useState<OrchestratorProxyMode>(
    settings.orchestrator.proxyMode
  )
  const [orchCustomProxy, setOrchCustomProxy] = useState(settings.orchestrator.customProxyUrl ?? '')
  const [savingOrch, setSavingOrch] = useState(false)
  const [testingOrch, setTestingOrch] = useState(false)
  const [testResult, setTestResult] = useState<OrchestratorTestResult | null>(null)

  // --- Tab 2: Proxies & Isolation ---
  const [selectedPoolFilter, setSelectedPoolFilter] = useState<string>('all')
  const [creatingPool, setCreatingPool] = useState(false)
  const [newPoolName, setNewPoolName] = useState('')
  const [newPoolNote, setNewPoolNote] = useState('')
  const [newPoolSubUrl, setNewPoolSubUrl] = useState('')
  const [newPoolAutoFailover, setNewPoolAutoFailover] = useState(false)
  const [savingNewPool, setSavingNewPool] = useState(false)
  const [editPoolName, setEditPoolName] = useState('')
  const [editPoolNote, setEditPoolNote] = useState('')
  const [editPoolSubUrl, setEditPoolSubUrl] = useState('')
  const [editPoolFetchProxy, setEditPoolFetchProxy] = useState('')
  const [editPoolAutoFailover, setEditPoolAutoFailover] = useState(false)
  const [savingPoolConfig, setSavingPoolConfig] = useState(false)
  const [syncingPoolId, setSyncingPoolId] = useState<string | null>(null)
  const [syncProbeAfter, setSyncProbeAfter] = useState(true)
  const [syncPruneRemoved, setSyncPruneRemoved] = useState(false)
  const [confirmDeletePool, setConfirmDeletePool] = useState(false)
  const [quickImportPoolId, setQuickImportPoolId] = useState<string>(DEFAULT_PROXY_POOL_ID)
  const [quickImportNewPoolName, setQuickImportNewPoolName] = useState('')
  const [proxyImportText, setProxyImportText] = useState('')
  const [defaultScheme, setDefaultScheme] = useState<ProxyScheme>('socks5h')
  const [importingProxies, setImportingProxies] = useState(false)
  const [probingAll, setProbingAll] = useState(false)
  const [probingSlotId, setProbingSlotId] = useState<string | null>(null)
  const [warmPoolSize, setWarmPoolSize] = useState(settings.isolation.warmPoolSize)
  const [staggerMinMs, setStaggerMinMs] = useState(settings.isolation.staggerMinMs)
  const [staggerMaxMs, setStaggerMaxMs] = useState(settings.isolation.staggerMaxMs)
  const [enforceExitIpCheck, setEnforceExitIpCheck] = useState(
    settings.isolation.enforceExitIpCheck
  )
  const [preLaunchProxyCheck, setPreLaunchProxyCheck] = useState(
    settings.isolation.preLaunchProxyCheck
  )
  const [checkCnLeakOnProbe, setCheckCnLeakOnProbe] = useState(
    settings.isolation.checkCnLeakOnProbe !== false
  )
  const [blockCnLeakedProxy, setBlockCnLeakedProxy] = useState(
    Boolean(settings.isolation.blockCnLeakedProxy)
  )
  const [blockDirectIpMatch, setBlockDirectIpMatch] = useState(
    Boolean(settings.isolation.blockDirectIpMatch)
  )
  const [maxAccountsPerProxy, setMaxAccountsPerProxy] = useState(
    clampMaxAccountsPerProxy(settings.isolation.maxAccountsPerProxy)
  )
  const [relayProxyEnabled, setRelayProxyEnabled] = useState(
    Boolean(settings.isolation.relayProxyEnabled)
  )
  const [relayProxyUrl, setRelayProxyUrl] = useState(settings.isolation.relayProxyUrl ?? '')
  const [chainCoreThroughRelay, setChainCoreThroughRelay] = useState(
    Boolean(settings.isolation.chainCoreThroughRelay)
  )
  const [bypassHostTun, setBypassHostTun] = useState(settings.isolation.bypassHostTun !== false)
  const [bypassTunInterface, setBypassTunInterface] = useState(
    settings.isolation.bypassTunInterface ?? ''
  )
  const [detectedPhysicalInterface, setDetectedPhysicalInterface] = useState<string | undefined>(
    undefined
  )
  const [proxyCoreBinaryPath, setProxyCoreBinaryPath] = useState(
    settings.isolation.proxyCoreBinaryPath ?? ''
  )
  const [detectingSystemProxy, setDetectingSystemProxy] = useState(false)
  const [systemProxyHint, setSystemProxyHint] = useState<string | null>(null)
  const [savingRelay, setSavingRelay] = useState(false)

  // --- Tab 3: Local MCP ---
  const [mcpPort, setMcpPort] = useState(settings.mcp.port)
  const [routingPolicy, setRoutingPolicy] = useState<McpRoutingPolicy>(settings.mcp.routingPolicy)
  const [approvalMode, setApprovalMode] = useState<McpApprovalMode>(settings.mcp.approvalMode)
  const [cooldownSec, setCooldownSec] = useState(settings.mcp.cooldownSec)
  const [maxTasksPerHour, setMaxTasksPerHour] = useState(settings.mcp.maxTasksPerHour)
  const [snippets, setSnippets] = useState<McpClientSnippets | null>(null)
  const [copiedKey, setCopiedKey] = useState<string | null>(null)
  const [mcpBusy, setMcpBusy] = useState(false)

  // --- Tab 4: Memory & Appearance ---
  const [manualObserverMode, setManualObserverMode] = useState<ManualObserverMode>(
    settings.memory.manualObserverMode
  )
  const [autoDailySummary, setAutoDailySummary] = useState(settings.memory.autoDailySummary)

  useEffect(() => {
    setBaseUrl(settings.orchestrator.baseUrl)
    setModel(settings.orchestrator.model)
    setTemperature(settings.orchestrator.temperature)
    setMaxTokens(settings.orchestrator.maxTokens)
    setToolCallMode(settings.orchestrator.toolCallMode)
    setCustomUserAgent(settings.orchestrator.customUserAgent)
    setHeaderPairs(recordToPairs(settings.orchestrator.customHeaders))
    setOrchProxyMode(settings.orchestrator.proxyMode)
    setOrchCustomProxy(settings.orchestrator.customProxyUrl ?? '')
    setWarmPoolSize(settings.isolation.warmPoolSize)
    setStaggerMinMs(settings.isolation.staggerMinMs)
    setStaggerMaxMs(settings.isolation.staggerMaxMs)
    setEnforceExitIpCheck(settings.isolation.enforceExitIpCheck)
    setPreLaunchProxyCheck(settings.isolation.preLaunchProxyCheck)
    setCheckCnLeakOnProbe(settings.isolation.checkCnLeakOnProbe !== false)
    setBlockCnLeakedProxy(Boolean(settings.isolation.blockCnLeakedProxy))
    setBlockDirectIpMatch(Boolean(settings.isolation.blockDirectIpMatch))
    setMaxAccountsPerProxy(clampMaxAccountsPerProxy(settings.isolation.maxAccountsPerProxy))
    setRelayProxyEnabled(Boolean(settings.isolation.relayProxyEnabled))
    setRelayProxyUrl(settings.isolation.relayProxyUrl ?? '')
    setChainCoreThroughRelay(Boolean(settings.isolation.chainCoreThroughRelay))
    setBypassHostTun(settings.isolation.bypassHostTun !== false)
    setBypassTunInterface(settings.isolation.bypassTunInterface ?? '')
    setProxyCoreBinaryPath(settings.isolation.proxyCoreBinaryPath ?? '')
    setMcpPort(settings.mcp.port)
    setRoutingPolicy(settings.mcp.routingPolicy)
    setApprovalMode(settings.mcp.approvalMode)
    setCooldownSec(settings.mcp.cooldownSec)
    setMaxTasksPerHour(settings.mcp.maxTasksPerHour)
    setManualObserverMode(settings.memory.manualObserverMode)
    setAutoDailySummary(settings.memory.autoDailySummary)
  }, [settings])

  useEffect(() => {
    if (settingsTab !== 'proxies') return
    const api = getMuseIsleApi()
    if (!api) return
    void api.proxies
      .getCoreStatus()
      .then((res) => setDetectedPhysicalInterface(res.detectedPhysicalInterface))
      .catch(() => undefined)
  }, [settingsTab])

  useEffect(() => {
    if (settingsTab !== 'mcp') return
    const api = getMuseIsleApi()
    if (!api) return
    void api.mcp
      .getClientSnippets()
      .then((res) => setSnippets(res))
      .catch(() => undefined)
  }, [settingsTab, mcpStatus.port, mcpStatus.tokenPreview, mcpStatus.running])

  const accountNameById = new Map(accounts.map((a) => [a.id, a.name]))

  const buildOrchDraft = () => ({
    baseUrl: baseUrl.trim(),
    model: model.trim(),
    temperature: Number(temperature),
    maxTokens: Number(maxTokens),
    toolCallMode,
    customUserAgent: customUserAgent.trim(),
    customHeaders: pairsToRecord(headerPairs),
    proxyMode: orchProxyMode,
    customProxyUrl: orchProxyMode === 'custom' ? orchCustomProxy.trim() || undefined : undefined,
    apiKey: apiKeyInput.trim() || undefined
  })

  const handleSaveOrch = async () => {
    setSavingOrch(true)
    try {
      await updateOrchestratorConfig(buildOrchDraft())
      setApiKeyInput('')
    } catch (err) {
      pushToast({
        tone: 'error',
        title: '保存协调者配置失败',
        detail: err instanceof Error ? err.message : String(err)
      })
    } finally {
      setSavingOrch(false)
    }
  }

  const handleTestOrch = async () => {
    const api = getMuseIsleApi()
    if (!api) return
    setTestingOrch(true)
    setTestResult(null)
    try {
      const result = await api.orchestrator.testConnection(buildOrchDraft())
      setTestResult(result)
    } catch (err) {
      setTestResult({
        ok: false,
        endpoint: baseUrl,
        sentUserAgent: customUserAgent,
        latencyMs: 0,
        error: err instanceof Error ? err.message : String(err)
      })
    } finally {
      setTestingOrch(false)
    }
  }

  const handleFetchModels = async () => {
    const api = getMuseIsleApi()
    if (!api) return
    setFetchingModels(true)
    try {
      const list = await api.orchestrator.listModels(buildOrchDraft())
      setAvailableModels(list)
      pushToast({
        tone: 'success',
        title: `已拉取 ${list.length} 个可用模型`
      })
    } catch (err) {
      pushToast({
        tone: 'error',
        title: '拉取模型列表失败',
        detail: err instanceof Error ? err.message : String(err)
      })
    } finally {
      setFetchingModels(false)
    }
  }

  useEffect(() => {
    setConfirmDeletePool(false)
    if (selectedPoolFilter === 'all') return
    const target = proxyPools.find((p) => p.id === selectedPoolFilter)
    if (!target) {
      setSelectedPoolFilter('all')
      return
    }
    setEditPoolName(target.name)
    setEditPoolNote(target.note ?? '')
    setEditPoolSubUrl(target.subscriptionUrl ?? '')
    setEditPoolFetchProxy(target.subscriptionFetchProxy ?? '')
    setEditPoolAutoFailover(Boolean(target.autoFailover))
    setQuickImportPoolId((prev) => (prev === QUICK_IMPORT_NEW_POOL ? prev : target.id))
  }, [selectedPoolFilter, proxyPools])

  useEffect(() => {
    if (
      quickImportPoolId !== QUICK_IMPORT_NEW_POOL &&
      proxyPools.length > 0 &&
      !proxyPools.some((p) => p.id === quickImportPoolId)
    ) {
      setQuickImportPoolId(DEFAULT_PROXY_POOL_ID)
    }
  }, [proxyPools, quickImportPoolId])

  const handleCreatePool = async () => {
    const trimmedName = newPoolName.trim()
    if (!trimmedName) {
      pushToast({ tone: 'warning', title: '请输入代理池名称' })
      return
    }
    setSavingNewPool(true)
    try {
      const created = await createProxyPool({
        name: trimmedName,
        note: newPoolNote.trim() || undefined,
        subscriptionUrl: newPoolSubUrl.trim() || undefined,
        autoFailover: newPoolAutoFailover
      })
      if (created) {
        setSelectedPoolFilter(created.id)
        setQuickImportPoolId(created.id)
      }
      setCreatingPool(false)
      setNewPoolName('')
      setNewPoolNote('')
      setNewPoolSubUrl('')
      setNewPoolAutoFailover(false)
    } catch (err) {
      pushToast({
        tone: 'error',
        title: '新建代理池失败',
        detail: err instanceof Error ? err.message : String(err)
      })
    } finally {
      setSavingNewPool(false)
    }
  }

  const handleSavePoolConfig = async (poolId: string) => {
    if (!editPoolName.trim()) {
      pushToast({ tone: 'warning', title: '代理池名称不能为空' })
      return
    }
    setSavingPoolConfig(true)
    try {
      await updateProxyPool(poolId, {
        name: editPoolName.trim(),
        note: editPoolNote.trim(),
        subscriptionUrl: editPoolSubUrl.trim() || null,
        subscriptionFetchProxy: editPoolFetchProxy.trim(),
        autoFailover: editPoolAutoFailover
      })
    } catch (err) {
      pushToast({
        tone: 'error',
        title: '保存代理池配置失败',
        detail: err instanceof Error ? err.message : String(err)
      })
    } finally {
      setSavingPoolConfig(false)
    }
  }

  const handleSyncPool = async (poolId: string) => {
    const pool = proxyPools.find((p) => p.id === poolId)
    if (!pool) return
    const trimmedUrl = editPoolSubUrl.trim()
    if (!trimmedUrl) {
      pushToast({ tone: 'warning', title: '请先为该代理池填写订阅链接' })
      return
    }
    setSyncingPoolId(poolId)
    try {
      // Auto-save unsaved URL / fetch proxy / failover edits before syncing so one click always works.
      if (
        trimmedUrl !== (pool.subscriptionUrl ?? '') ||
        editPoolFetchProxy.trim() !== (pool.subscriptionFetchProxy ?? '') ||
        editPoolName.trim() !== pool.name ||
        editPoolNote.trim() !== (pool.note ?? '') ||
        editPoolAutoFailover !== Boolean(pool.autoFailover)
      ) {
        await updateProxyPool(poolId, {
          name: editPoolName.trim() || pool.name,
          note: editPoolNote.trim(),
          subscriptionUrl: trimmedUrl,
          subscriptionFetchProxy: editPoolFetchProxy.trim(),
          autoFailover: editPoolAutoFailover
        })
      }
      await syncProxyPool(poolId, {
        probeAfterSync: syncProbeAfter,
        checkCnLeak: true,
        pruneUnboundRemoved: syncPruneRemoved
      })
    } catch (err) {
      pushToast({
        tone: 'error',
        title: `刷新代理池「${pool.name}」失败`,
        detail: err instanceof Error ? err.message : String(err)
      })
    } finally {
      setSyncingPoolId(null)
    }
  }

  const handleDeletePool = async (poolId: string, deleteSlots: boolean) => {
    try {
      await deleteProxyPool(poolId, { deleteSlots })
      setConfirmDeletePool(false)
      setSelectedPoolFilter('all')
    } catch (err) {
      pushToast({
        tone: 'error',
        title: '删除代理池失败',
        detail: err instanceof Error ? err.message : String(err)
      })
    }
  }

  const handleImportProxies = async () => {
    if (!proxyImportText.trim()) return
    const creatingNew = quickImportPoolId === QUICK_IMPORT_NEW_POOL
    if (creatingNew && !quickImportNewPoolName.trim()) {
      pushToast({ tone: 'warning', title: '请输入新建代理池的名称' })
      return
    }
    setImportingProxies(true)
    try {
      await importProxies(
        proxyImportText,
        defaultScheme,
        creatingNew ? undefined : quickImportPoolId,
        creatingNew ? quickImportNewPoolName.trim() : undefined
      )
      setProxyImportText('')
      if (creatingNew) {
        setQuickImportNewPoolName('')
        setQuickImportPoolId(DEFAULT_PROXY_POOL_ID)
      }
    } catch (err) {
      pushToast({
        tone: 'error',
        title: '导入代理失败',
        detail: err instanceof Error ? err.message : String(err)
      })
    } finally {
      setImportingProxies(false)
    }
  }

  const buildIsolationDraft = () => {
    const safeMin = Math.max(500, Math.min(staggerMinMs, staggerMaxMs))
    const safeMax = Math.max(safeMin, staggerMaxMs)
    return {
      warmPoolSize: Math.max(1, Math.min(8, Math.round(warmPoolSize))),
      staggerMinMs: safeMin,
      staggerMaxMs: safeMax,
      enforceExitIpCheck,
      preLaunchProxyCheck,
      checkCnLeakOnProbe,
      blockCnLeakedProxy,
      maxAccountsPerProxy: clampMaxAccountsPerProxy(maxAccountsPerProxy),
      relayProxyEnabled,
      relayProxyUrl: relayProxyUrl.trim(),
      chainCoreThroughRelay,
      bypassHostTun,
      bypassTunInterface: bypassTunInterface.trim(),
      blockDirectIpMatch,
      proxyCoreBinaryPath: proxyCoreBinaryPath.trim()
    }
  }

  const validateRelayDraft = (): boolean => {
    if (!relayProxyEnabled) return true
    const trimmed = relayProxyUrl.trim()
    if (!trimmed) {
      pushToast({
        tone: 'error',
        title: '请填写前置中转代理地址',
        detail: '已启用前置中转代理，可点击「自动检测系统代理」或手动输入如 http://127.0.0.1:7890'
      })
      return false
    }
    if (!/^(https?|socks5h?):\/\/[^/\s]+:\d+/i.test(trimmed)) {
      pushToast({
        tone: 'error',
        title: '前置中转代理格式无效',
        detail:
          '请使用 http://host:port、https://host:port、socks5://host:port 或 socks5h://host:port 格式'
      })
      return false
    }
    return true
  }

  const handleDetectSystemProxy = async () => {
    const api = getMuseIsleApi()
    if (!api) return
    setDetectingSystemProxy(true)
    setSystemProxyHint(null)
    try {
      const res = await api.proxies.detectSystem()
      if (res.detected && res.proxyUrl) {
        setRelayProxyUrl(res.proxyUrl)
        setRelayProxyEnabled(true)
        const sourceLabel =
          res.source === 'electron' ? '系统代理' : res.source === 'env' ? '环境变量' : '系统配置'
        setSystemProxyHint(
          `已从${sourceLabel}检测到：${res.proxyUrl}（请点击下方「保存策略」生效）`
        )
        pushToast({
          tone: 'success',
          title: `已检测到本地代理 ${res.proxyUrl}`,
          detail: '已自动填入并勾选启用，点击保存后立即生效'
        })
      } else {
        setSystemProxyHint(
          res.message ||
            '未检测到系统代理。若使用 Clash / v2rayN 等工具，请先开启系统代理或手动填写本地混合端口（如 http://127.0.0.1:7890）。'
        )
        pushToast({
          tone: 'warning',
          title: '未检测到系统代理',
          detail: '可手动填写本地代理端口，如 http://127.0.0.1:7890'
        })
      }
    } catch (err) {
      pushToast({
        tone: 'error',
        title: '系统代理检测失败',
        detail: err instanceof Error ? err.message : String(err)
      })
    } finally {
      setDetectingSystemProxy(false)
    }
  }

  const handleSaveRelayAndCapacity = async () => {
    if (!validateRelayDraft()) return
    setSavingRelay(true)
    try {
      const draft = buildIsolationDraft()
      await updateAppSettings({ isolation: draft })
      setSystemProxyHint(null)
      const capDesc =
        draft.maxAccountsPerProxy === 0
          ? '单 IP/代理不限号数'
          : `单代理上限 ${draft.maxAccountsPerProxy} 账号`
      const tunDesc =
        draft.relayProxyEnabled && draft.chainCoreThroughRelay
          ? '内置核心走前置中转'
          : draft.bypassHostTun
            ? draft.bypassTunInterface || detectedPhysicalInterface
              ? `绕过宿主机 TUN (${draft.bypassTunInterface || detectedPhysicalInterface})`
              : '未识别到物理网卡，绕过宿主机 TUN 暂不生效'
            : '未开启绕过宿主机 TUN'
      pushToast({
        tone: 'success',
        title: '代理出站与复用策略已保存',
        detail: `${tunDesc} · ${capDesc}`
      })
    } catch (err) {
      pushToast({
        tone: 'error',
        title: '保存代理策略失败',
        detail: err instanceof Error ? err.message : String(err)
      })
    } finally {
      setSavingRelay(false)
    }
  }

  const handleSaveIsolation = async () => {
    if (!validateRelayDraft()) return
    await updateAppSettings({
      isolation: buildIsolationDraft()
    })
    setSystemProxyHint(null)
    pushToast({ tone: 'success', title: '防连坐与保活池设置已保存' })
  }

  const handleSaveMcpSettings = async () => {
    const api = getMuseIsleApi()
    if (!api) return
    setMcpBusy(true)
    try {
      const updated = await api.mcp.updateSettings({
        port: Number(mcpPort),
        routingPolicy,
        approvalMode,
        cooldownSec: Number(cooldownSec),
        maxTasksPerHour: Number(maxTasksPerHour)
      })
      await updateAppSettings({ mcp: updated })
      await refreshMcpStatus()
      const freshSnippets = await api.mcp.getClientSnippets().catch(() => null)
      if (freshSnippets) setSnippets(freshSnippets)
      pushToast({ tone: 'success', title: '本地 MCP 策略已更新' })
    } catch (err) {
      pushToast({
        tone: 'error',
        title: '保存 MCP 配置失败',
        detail: err instanceof Error ? err.message : String(err)
      })
    } finally {
      setMcpBusy(false)
    }
  }

  const handleRotateToken = async () => {
    const api = getMuseIsleApi()
    if (!api) return
    setMcpBusy(true)
    try {
      await api.mcp.rotateToken()
      await refreshMcpStatus()
      const freshSnippets = await api.mcp.getClientSnippets().catch(() => null)
      if (freshSnippets) setSnippets(freshSnippets)
      pushToast({ tone: 'success', title: 'Bearer Token 已轮换，请同步更新外部客户端配置' })
    } finally {
      setMcpBusy(false)
    }
  }

  const copyText = async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text)
      setCopiedKey(key)
      setTimeout(() => setCopiedKey(null), 1800)
    } catch {
      pushToast({ tone: 'error', title: '复制失败，请手动选中复制' })
    }
  }

  const tabs: Array<{ id: SettingsTab; label: string; icon: typeof Compass }> = [
    { id: 'orchestrator', label: '协调者模型', icon: Compass },
    { id: 'proxies', label: '代理池与防连坐', icon: Network },
    { id: 'mcp', label: '本地 MCP 服务', icon: Server },
    { id: 'memory', label: '记忆与外观', icon: Palette }
  ]

  return (
    <div className="flex h-full min-w-0 flex-1 bg-main">
      {/* Left Settings Navigation */}
      <div className="flex w-[216px] shrink-0 flex-col border-r border-line bg-canvas p-3">
        <h1 className="px-2.5 pb-3 text-[14.5px] font-semibold text-ink">全局设置</h1>
        <nav className="space-y-1">
          {tabs.map((tab) => {
            const Icon = tab.icon
            const active = settingsTab === tab.id
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => openSettings(tab.id)}
                className={cn(
                  'press flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-[13px] font-medium transition-colors',
                  active
                    ? 'bg-active text-accent-700 shadow-soft'
                    : 'text-ink-secondary hover:bg-hover hover:text-ink'
                )}
              >
                <Icon className={cn('size-4', active ? 'text-accent-500' : 'text-ink-muted')} />
                <span>{tab.label}</span>
              </button>
            )
          })}
        </nav>
      </div>

      {/* Right Settings Panel */}
      <div className="min-w-0 flex-1 overflow-y-auto px-7 py-6">
        <div className="mx-auto max-w-3xl space-y-6">
          {/* TAB 1: ORCHESTRATOR */}
          {settingsTab === 'orchestrator' && (
            <>
              <div>
                <h2 className="text-[16px] font-semibold text-ink">
                  内置协调者模型（仅 OpenAI `/chat/completions`）
                </h2>
                <p className="mt-1 text-[12.5px] text-ink-muted">
                  兼容 OpenAI 官方、DeepSeek、OpenRouter 及各类 OneAPI / NewAPI 网关。API Key
                  加密保存在本机，不落明文。
                </p>
              </div>

              <div className="space-y-4 rounded-2xl border border-line bg-surface p-5 shadow-card">
                <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                  <div className="sm:col-span-2">
                    <label className="mb-1 block text-[12.5px] font-medium text-ink">
                      Base URL（自动拼接 `/chat/completions`）
                    </label>
                    <input
                      value={baseUrl}
                      onChange={(e) => setBaseUrl(e.target.value)}
                      placeholder="https://api.openai.com/v1"
                      className="w-full rounded-xl border border-line-strong bg-main px-3 py-2 font-mono text-[12.5px] text-ink focus:border-accent-500"
                    />
                  </div>

                  <div className="sm:col-span-2">
                    <div className="mb-1 flex items-center justify-between">
                      <label className="text-[12.5px] font-medium text-ink">API Key</label>
                      <span className="text-[11px] text-ink-muted">
                        {settings.orchestrator.hasApiKey
                          ? '已安全加密存储（留空保持不变）'
                          : '尚未配置密钥'}
                      </span>
                    </div>
                    <input
                      type="password"
                      value={apiKeyInput}
                      onChange={(e) => setApiKeyInput(e.target.value)}
                      placeholder={
                        settings.orchestrator.hasApiKey
                          ? '••••••••••••••••（输入新密钥可覆盖）'
                          : 'sk-...'
                      }
                      className="w-full rounded-xl border border-line-strong bg-main px-3 py-2 font-mono text-[12.5px] text-ink focus:border-accent-500"
                    />
                  </div>

                  <div className="sm:col-span-2">
                    <div className="mb-1 flex items-center justify-between">
                      <label className="text-[12.5px] font-medium text-ink">Model ID</label>
                      <button
                        type="button"
                        disabled={fetchingModels}
                        onClick={() => void handleFetchModels()}
                        className="text-[11.5px] font-medium text-accent-500 hover:underline disabled:opacity-50"
                      >
                        {fetchingModels ? '拉取中…' : '拉取 /models 列表'}
                      </button>
                    </div>
                    <input
                      list="orchestrator-models-list"
                      value={model}
                      onChange={(e) => setModel(e.target.value)}
                      placeholder="例如：gpt-4.1 / deepseek-chat"
                      className="w-full rounded-xl border border-line-strong bg-main px-3 py-2 font-mono text-[12.5px] text-ink focus:border-accent-500"
                    />
                    {availableModels.length > 0 && (
                      <datalist id="orchestrator-models-list">
                        {availableModels.map((m) => (
                          <option key={m} value={m} />
                        ))}
                      </datalist>
                    )}
                  </div>

                  <div>
                    <label className="mb-1 block text-[12.5px] font-medium text-ink">
                      Temperature ({temperature})
                    </label>
                    <input
                      type="number"
                      step={0.1}
                      min={0}
                      max={2}
                      value={temperature}
                      onChange={(e) => setTemperature(Number(e.target.value))}
                      className="w-full rounded-xl border border-line-strong bg-main px-3 py-2 text-[12.5px] text-ink"
                    />
                  </div>

                  <div>
                    <label className="mb-1 block text-[12.5px] font-medium text-ink">
                      Max Tokens
                    </label>
                    <input
                      type="number"
                      step={256}
                      min={256}
                      max={65536}
                      value={maxTokens}
                      onChange={(e) => setMaxTokens(Number(e.target.value))}
                      className="w-full rounded-xl border border-line-strong bg-main px-3 py-2 text-[12.5px] text-ink"
                    />
                  </div>

                  <div className="sm:col-span-2">
                    <label className="mb-1.5 block text-[12.5px] font-medium text-ink">
                      Tool Calling 模式
                    </label>
                    <div className="grid grid-cols-2 gap-2">
                      <button
                        type="button"
                        onClick={() => setToolCallMode('native_tools')}
                        className={cn(
                          'press rounded-xl border p-2.5 text-left',
                          toolCallMode === 'native_tools'
                            ? 'border-accent-500 bg-accent-50/70'
                            : 'border-line bg-main'
                        )}
                      >
                        <div className="text-[12.5px] font-semibold text-ink">
                          原生 OpenAI tools（推荐）
                        </div>
                        <div className="text-[11px] text-ink-muted">
                          标准 Function Calling，调度准确率最高
                        </div>
                      </button>
                      <button
                        type="button"
                        onClick={() => setToolCallMode('json_fallback')}
                        className={cn(
                          'press rounded-xl border p-2.5 text-left',
                          toolCallMode === 'json_fallback'
                            ? 'border-accent-500 bg-accent-50/70'
                            : 'border-line bg-main'
                        )}
                      >
                        <div className="text-[12.5px] font-semibold text-ink">
                          JSON 协议降级兼容
                        </div>
                        <div className="text-[11px] text-ink-muted">
                          适配不支持原生 tools 参数的中转网关
                        </div>
                      </button>
                    </div>
                  </div>
                </div>
              </div>

              {/* Advanced: Custom UA, Headers, Independent Egress */}
              <div className="space-y-4 rounded-2xl border border-accent-500/25 bg-surface p-5 shadow-card">
                <div className="flex items-center justify-between">
                  <div>
                    <h3 className="text-[14px] font-semibold text-ink">
                      高级设置 · 自定义 User-Agent 与独立出口
                    </h3>
                    <p className="mt-0.5 text-[11.5px] text-ink-muted">
                      精确覆盖 HTTP User-Agent 与请求头，防止默认 Node/Undici UA
                      被上游或中转网关拦截。
                    </p>
                  </div>
                </div>

                <div>
                  <label className="mb-1 block text-[12.5px] font-medium text-ink">
                    自定义 User-Agent
                  </label>
                  <input
                    value={customUserAgent}
                    onChange={(e) => setCustomUserAgent(e.target.value)}
                    placeholder="例如：Mozilla/5.0 ... 或自定义网关白名单 UA"
                    className="w-full rounded-xl border border-line-strong bg-main px-3 py-2 font-mono text-[12.5px] text-ink focus:border-accent-500"
                  />
                </div>

                {/* Custom Headers KV editor */}
                <div>
                  <div className="mb-1.5 flex items-center justify-between">
                    <label className="text-[12.5px] font-medium text-ink">
                      自定义附加 HTTP Headers (KV)
                    </label>
                    <button
                      type="button"
                      onClick={() => setHeaderPairs((prev) => [...prev, { key: '', value: '' }])}
                      className="press inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11.5px] font-medium text-accent-500 hover:bg-accent-50"
                    >
                      <Plus className="size-3" />
                      添加 Header
                    </button>
                  </div>
                  {headerPairs.length === 0 ? (
                    <div className="rounded-xl border border-dashed border-line px-3 py-2.5 text-[11.5px] text-ink-faint">
                      暂无附加 Headers（可选，如 HTTP-Referer / X-Title / 自定义路由头）
                    </div>
                  ) : (
                    <div className="space-y-2">
                      {headerPairs.map((pair, idx) => (
                        <div key={idx} className="flex items-center gap-2">
                          <input
                            value={pair.key}
                            onChange={(e) =>
                              setHeaderPairs((prev) =>
                                prev.map((item, i) =>
                                  i === idx ? { ...item, key: e.target.value } : item
                                )
                              )
                            }
                            placeholder="Header Name"
                            className="w-44 rounded-lg border border-line-strong bg-main px-2.5 py-1.5 font-mono text-[12px] text-ink"
                          />
                          <input
                            value={pair.value}
                            onChange={(e) =>
                              setHeaderPairs((prev) =>
                                prev.map((item, i) =>
                                  i === idx ? { ...item, value: e.target.value } : item
                                )
                              )
                            }
                            placeholder="Header Value"
                            className="min-w-0 flex-1 rounded-lg border border-line-strong bg-main px-2.5 py-1.5 font-mono text-[12px] text-ink"
                          />
                          <button
                            type="button"
                            onClick={() =>
                              setHeaderPairs((prev) => prev.filter((_, i) => i !== idx))
                            }
                            className="press-icon rounded-lg p-1.5 text-ink-muted hover:bg-status-error/10 hover:text-status-error-ink"
                          >
                            <Trash2 className="size-3.5" />
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                {/* Independent Egress (forbids Muse proxies) */}
                <div>
                  <label className="mb-1.5 block text-[12.5px] font-medium text-ink">
                    独立网络出口（物理禁止复用任何 Muse 账号代理）
                  </label>
                  <div className="grid grid-cols-3 gap-2">
                    {(
                      [
                        { id: 'system', label: '跟随系统网络' },
                        { id: 'direct', label: '本机直连' },
                        { id: 'custom', label: '独立自定义代理' }
                      ] as const
                    ).map((opt) => (
                      <button
                        key={opt.id}
                        type="button"
                        onClick={() => setOrchProxyMode(opt.id)}
                        className={cn(
                          'press rounded-xl border px-3 py-2 text-[12px] font-medium',
                          orchProxyMode === opt.id
                            ? 'border-accent-500 bg-accent-50/70 text-ink'
                            : 'border-line bg-main text-ink-secondary hover:text-ink'
                        )}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                  {orchProxyMode === 'custom' && (
                    <input
                      value={orchCustomProxy}
                      onChange={(e) => setOrchCustomProxy(e.target.value)}
                      placeholder="http://127.0.0.1:7890 或 socks5h://..."
                      className="mt-2 w-full rounded-xl border border-line-strong bg-main px-3 py-2 font-mono text-[12.5px] text-ink"
                    />
                  )}
                </div>

                {/* Actions + Test Connection Output */}
                <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                  <button
                    type="button"
                    disabled={testingOrch}
                    onClick={() => void handleTestOrch()}
                    className="press inline-flex items-center gap-1.5 rounded-xl border border-line-strong bg-main px-3.5 py-2 text-[12.5px] font-medium text-ink hover:bg-hover disabled:opacity-50"
                  >
                    <Zap className="size-3.5 text-accent-500" />
                    {testingOrch ? '正在探测连接…' : '测试连接（回显实发 UA）'}
                  </button>

                  <button
                    type="button"
                    disabled={savingOrch}
                    onClick={() => void handleSaveOrch()}
                    className="press inline-flex items-center gap-1.5 rounded-xl bg-accent-600 px-4 py-2 text-[12.5px] font-medium text-accent-fg hover:bg-accent-700 disabled:opacity-50"
                  >
                    <Save className="size-3.5" />
                    {savingOrch ? '保存中…' : '保存协调者配置'}
                  </button>
                </div>

                {testResult && (
                  <div
                    className={cn(
                      'rounded-xl border p-3 font-mono text-[11.5px]',
                      testResult.ok
                        ? 'border-status-online/30 bg-status-online/10 text-status-online-ink'
                        : 'border-status-error/30 bg-status-error/10 text-status-error-ink'
                    )}
                  >
                    <div className="font-sans text-[12.5px] font-semibold">
                      {testResult.ok ? '连接成功' : '连接失败'} · HTTP{' '}
                      {testResult.statusCode ?? '--'} · {testResult.latencyMs}ms
                    </div>
                    <div className="mt-1">Endpoint: {testResult.endpoint}</div>
                    <div>Sent User-Agent: {testResult.sentUserAgent || '(empty)'}</div>
                    {testResult.modelReply && (
                      <div className="mt-1 text-ink">Model Reply: {testResult.modelReply}</div>
                    )}
                    {testResult.error && <div className="mt-1">Error: {testResult.error}</div>}
                  </div>
                )}
              </div>
            </>
          )}

          {/* TAB 2: PROXIES & ISOLATION */}
          {settingsTab === 'proxies' &&
            (() => {
              const savedMaxPerProxy = clampMaxAccountsPerProxy(
                settings.isolation.maxAccountsPerProxy
              )
              const isUnlimitedCap = savedMaxPerProxy === 0
              const poolById = new Map(proxyPools.map((pool) => [pool.id, pool]))
              const slotCountByPoolId = new Map<string, number>()
              for (const slot of proxies) {
                const pid = normalizeSlotPoolId(slot.poolId)
                slotCountByPoolId.set(pid, (slotCountByPoolId.get(pid) ?? 0) + 1)
              }
              const activePool =
                selectedPoolFilter !== 'all' ? (poolById.get(selectedPoolFilter) ?? null) : null
              const visibleProxies = activePool
                ? proxies.filter((slot) => normalizeSlotPoolId(slot.poolId) === activePool.id)
                : proxies
              const freeSlotCount = visibleProxies.filter(
                (p) =>
                  p.status !== 'quarantined' &&
                  p.status !== 'error' &&
                  getSlotAssignedAccountIds(p).length === 0
              ).length
              const sharedSlotCount = visibleProxies.filter((p) => {
                const count = getSlotAssignedAccountIds(p).length
                return (
                  p.status !== 'quarantined' &&
                  p.status !== 'error' &&
                  count > 0 &&
                  (isUnlimitedCap || count < savedMaxPerProxy)
                )
              }).length
              const fullSlotCount = isUnlimitedCap
                ? 0
                : visibleProxies.filter((p) => {
                    const count = getSlotAssignedAccountIds(p).length
                    return (
                      p.status !== 'quarantined' &&
                      p.status !== 'error' &&
                      count >= savedMaxPerProxy
                    )
                  }).length
              const quarantinedSlotCount = visibleProxies.filter(
                (p) => p.status === 'quarantined'
              ).length

              return (
                <>
                  <div>
                    <h2 className="text-[16px] font-semibold text-ink">
                      多代理池、内置核心与防连坐隔离策略
                    </h2>
                    <p className="mt-1 text-[12.5px] text-ink-muted">
                      支持建立多个独立代理池（可各自绑定订阅链接一键刷新、按需开启故障/送中自动切换），内置
                      Mihomo 核心原生运行 Clash 订阅与 OpenVPN，实时检测 Instagram 送中（CN）与同 IP
                      绑定号数。
                    </p>
                  </div>

                  {/* Built-in Core, Clash/OVPN Subscription & CN-Leak Checker */}
                  <SubscriptionImportCard
                    defaultPoolId={activePool?.id}
                    onImportedPool={(poolId) => setSelectedPoolFilter(poolId)}
                  />

                  {/* Multi-Proxy-Pool Manager + Scoped Slot List */}
                  <div className="overflow-hidden rounded-2xl border border-line bg-surface shadow-card">
                    {/* Header & Pool Tabs */}
                    <div className="space-y-3 border-b border-line p-4">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                          <Layers className="size-4 text-accent-500" />
                          <h3 className="text-[13.5px] font-semibold text-ink">
                            代理池管理与槽位列表
                          </h3>
                          <span className="rounded-full bg-sunken px-2 py-0.5 text-[11px] font-medium text-ink-secondary">
                            {proxyPools.length || 1} 个代理池 · 共 {proxies.length} 节点
                          </span>
                        </div>

                        <button
                          type="button"
                          onClick={() => setCreatingPool((v) => !v)}
                          className="press inline-flex items-center gap-1.5 rounded-xl bg-accent-600 px-3 py-1.5 text-[12px] font-medium text-accent-fg hover:bg-accent-700"
                        >
                          <FolderPlus className="size-3.5" />
                          {creatingPool ? '收起新建表单' : '新建代理池'}
                        </button>
                      </div>

                      {/* Inline Create Pool Form */}
                      {creatingPool && (
                        <div className="space-y-2.5 rounded-xl border border-accent-500/30 bg-main p-3.5">
                          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                            <div>
                              <label className="mb-1 block text-[11.5px] font-medium text-ink">
                                代理池名称 <span className="text-status-error-ink">*</span>
                              </label>
                              <input
                                value={newPoolName}
                                onChange={(e) => setNewPoolName(e.target.value)}
                                placeholder="例如：日本住宅 / 主力机场 / 备用 OpenVPN"
                                className="w-full rounded-lg border border-line-strong bg-surface px-2.5 py-1.5 text-[12px] text-ink placeholder:text-ink-faint focus:border-accent-500"
                              />
                            </div>
                            <div>
                              <label className="mb-1 block text-[11.5px] font-medium text-ink">
                                备注（可选）
                              </label>
                              <input
                                value={newPoolNote}
                                onChange={(e) => setNewPoolNote(e.target.value)}
                                placeholder="例如：仅给主力协作账号使用"
                                className="w-full rounded-lg border border-line-strong bg-surface px-2.5 py-1.5 text-[12px] text-ink placeholder:text-ink-faint focus:border-accent-500"
                              />
                            </div>
                          </div>

                          <div>
                            <label className="mb-1 block text-[11.5px] font-medium text-ink">
                              绑定订阅链接（可选 · 直接保存在本地 proxy-pools.json，可随时查看修改）
                            </label>
                            <input
                              value={newPoolSubUrl}
                              onChange={(e) => setNewPoolSubUrl(e.target.value)}
                              placeholder="https://example.com/sub.yaml（留空则仅手动导入节点）"
                              className="w-full rounded-lg border border-line-strong bg-surface px-2.5 py-1.5 font-mono text-[11.5px] text-ink placeholder:text-ink-faint focus:border-accent-500"
                            />
                          </div>

                          <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
                            <label className="flex cursor-pointer items-center gap-2 text-[11.5px] text-ink-secondary">
                              <input
                                type="checkbox"
                                checked={newPoolAutoFailover}
                                onChange={(e) => setNewPoolAutoFailover(e.target.checked)}
                                className="accent-accent-600"
                              />
                              故障或送中时，自动切换本池下一个未送中节点（可选，默认关闭）
                            </label>

                            <div className="flex items-center gap-2">
                              <button
                                type="button"
                                onClick={() => setCreatingPool(false)}
                                className="press rounded-lg border border-line-strong bg-surface px-3 py-1 text-[11.5px] text-ink-secondary hover:bg-hover"
                              >
                                取消
                              </button>
                              <button
                                type="button"
                                disabled={savingNewPool || !newPoolName.trim()}
                                onClick={() => void handleCreatePool()}
                                className="press inline-flex items-center gap-1 rounded-lg bg-accent-600 px-3 py-1 text-[11.5px] font-medium text-accent-fg hover:bg-accent-700 disabled:opacity-45"
                              >
                                <Plus className="size-3.5" />
                                {savingNewPool ? '创建中…' : '确认创建'}
                              </button>
                            </div>
                          </div>
                        </div>
                      )}

                      {/* Pool Filter Pills */}
                      <div className="flex flex-wrap items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => setSelectedPoolFilter('all')}
                          className={cn(
                            'press inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-[12px] font-medium transition-colors',
                            selectedPoolFilter === 'all'
                              ? 'border-accent-500 bg-accent-600 text-accent-fg'
                              : 'border-line bg-main text-ink-secondary hover:border-line-strong hover:text-ink'
                          )}
                        >
                          <span>全部代理池</span>
                          <span
                            className={cn(
                              'rounded-full px-1.5 py-0.2 text-[10.5px] tabular-nums',
                              selectedPoolFilter === 'all'
                                ? 'bg-white/20 text-accent-fg'
                                : 'bg-sunken text-ink-muted'
                            )}
                          >
                            {proxies.length}
                          </span>
                        </button>

                        {proxyPools.map((pool) => {
                          const count = slotCountByPoolId.get(pool.id) ?? 0
                          const selected = selectedPoolFilter === pool.id
                          return (
                            <button
                              key={pool.id}
                              type="button"
                              onClick={() => setSelectedPoolFilter(pool.id)}
                              className={cn(
                                'press inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-[12px] font-medium transition-colors',
                                selected
                                  ? 'border-accent-500 bg-accent-600 text-accent-fg'
                                  : 'border-line bg-main text-ink-secondary hover:border-line-strong hover:text-ink'
                              )}
                            >
                              <span>{pool.name}</span>
                              {pool.subscriptionUrl && (
                                <Link2
                                  className={cn(
                                    'size-3',
                                    selected ? 'text-accent-fg/90' : 'text-accent-500'
                                  )}
                                />
                              )}
                              {pool.autoFailover && (
                                <span
                                  className={cn(
                                    'rounded px-1 py-0.2 text-[9.5px] font-semibold',
                                    selected
                                      ? 'bg-white/20 text-accent-fg'
                                      : 'bg-status-online/14 text-status-online-ink'
                                  )}
                                >
                                  自动切
                                </span>
                              )}
                              <span
                                className={cn(
                                  'rounded-full px-1.5 py-0.2 text-[10.5px] tabular-nums',
                                  selected
                                    ? 'bg-white/20 text-accent-fg'
                                    : 'bg-sunken text-ink-muted'
                                )}
                              >
                                {count}
                              </span>
                            </button>
                          )
                        })}
                      </div>

                      {/* Active Pool Config & One-Click Subscription Refresh */}
                      {activePool && (
                        <div className="space-y-3 rounded-xl border border-line bg-main p-3.5">
                          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                            <div>
                              <label className="mb-1 block text-[11px] font-medium text-ink-secondary">
                                代理池名称
                                {activePool.isDefault ? '（默认内置池，不可删除但可改名）' : ''}
                              </label>
                              <input
                                value={editPoolName}
                                onChange={(e) => setEditPoolName(e.target.value)}
                                className="w-full rounded-lg border border-line-strong bg-surface px-2.5 py-1.5 text-[12px] text-ink focus:border-accent-500"
                              />
                            </div>
                            <div>
                              <label className="mb-1 block text-[11px] font-medium text-ink-secondary">
                                备注（可选）
                              </label>
                              <input
                                value={editPoolNote}
                                onChange={(e) => setEditPoolNote(e.target.value)}
                                placeholder="例如：JP 专线 / 仅限低频号"
                                className="w-full rounded-lg border border-line-strong bg-surface px-2.5 py-1.5 text-[12px] text-ink placeholder:text-ink-faint focus:border-accent-500"
                              />
                            </div>
                          </div>

                          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
                            <div className="sm:col-span-2">
                              <label className="mb-1 block text-[11px] font-medium text-ink-secondary">
                                绑定的订阅链接（明文保存于本地
                                proxy-pools.json，可随时修改后点击刷新）
                              </label>
                              <input
                                value={editPoolSubUrl}
                                onChange={(e) => setEditPoolSubUrl(e.target.value)}
                                placeholder="https://example.com/sub.yaml（留空表示不绑定订阅）"
                                className="w-full rounded-lg border border-line-strong bg-surface px-2.5 py-1.5 font-mono text-[11.5px] text-ink placeholder:text-ink-faint focus:border-accent-500"
                              />
                            </div>
                            <div>
                              <label className="mb-1 block text-[11px] font-medium text-ink-secondary">
                                拉取订阅代理（可选）
                              </label>
                              <input
                                value={editPoolFetchProxy}
                                onChange={(e) => setEditPoolFetchProxy(e.target.value)}
                                placeholder="留空自动直连/DoH/系统代理"
                                className="w-full rounded-lg border border-line-strong bg-surface px-2.5 py-1.5 font-mono text-[11.5px] text-ink placeholder:text-ink-faint focus:border-accent-500"
                              />
                            </div>
                          </div>

                          <label className="flex cursor-pointer items-start gap-2 text-[12px] text-ink-secondary">
                            <input
                              type="checkbox"
                              checked={editPoolAutoFailover}
                              onChange={(e) => setEditPoolAutoFailover(e.target.checked)}
                              className="mt-0.5 accent-accent-600"
                            />
                            <span>
                              <strong className="font-medium text-ink">
                                节点不可用或送中时，自动切换本池下一个未送中节点（可选）
                              </strong>
                              <span className="block text-[11px] text-ink-muted">
                                默认关闭。开启后，本池内的账号遇到启动失败、使用途中节点无响应、核心隧道异常或送中拦截时，会自动尝试同池其他未送中健康节点；若全池无可用节点，账号仍绑定原节点并保持断网，不会改走本机网络。
                              </span>
                            </span>
                          </label>

                          {(activePool.lastSyncedAt || activePool.lastSyncError) && (
                            <div className="flex flex-wrap items-center gap-2 text-[11px]">
                              {activePool.lastSyncedAt && (
                                <span className="text-ink-muted">
                                  上次刷新：{new Date(activePool.lastSyncedAt).toLocaleString()}
                                  {activePool.lastSyncSummary
                                    ? ` · ${activePool.lastSyncSummary}`
                                    : ''}
                                </span>
                              )}
                              {activePool.lastSyncError && (
                                <span className="text-status-error-ink">
                                  上次错误：{activePool.lastSyncError}
                                </span>
                              )}
                            </div>
                          )}

                          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line pt-2.5">
                            <div className="flex flex-wrap items-center gap-3 text-[11.5px] text-ink-secondary">
                              <label className="flex cursor-pointer items-center gap-1.5">
                                <input
                                  type="checkbox"
                                  checked={syncProbeAfter}
                                  onChange={(e) => setSyncProbeAfter(e.target.checked)}
                                  className="accent-accent-600"
                                />
                                刷新后探活 + 送中检测
                              </label>
                              <label className="flex cursor-pointer items-center gap-1.5">
                                <input
                                  type="checkbox"
                                  checked={syncPruneRemoved}
                                  onChange={(e) => setSyncPruneRemoved(e.target.checked)}
                                  className="accent-accent-600"
                                />
                                清理订阅中已移除的未绑定节点
                              </label>
                            </div>

                            <div className="flex flex-wrap items-center gap-1.5">
                              {!activePool.isDefault && !confirmDeletePool && (
                                <button
                                  type="button"
                                  onClick={() => setConfirmDeletePool(true)}
                                  className="press inline-flex items-center gap-1 rounded-lg border border-status-error/30 bg-status-error/8 px-2.5 py-1.5 text-[11.5px] font-medium text-status-error-ink hover:bg-status-error/15"
                                >
                                  <Trash2 className="size-3.5" />
                                  删除代理池
                                </button>
                              )}

                              <button
                                type="button"
                                disabled={savingPoolConfig}
                                onClick={() => void handleSavePoolConfig(activePool.id)}
                                className="press inline-flex items-center gap-1 rounded-lg border border-line-strong bg-surface px-3 py-1.5 text-[11.5px] font-medium text-ink hover:bg-hover disabled:opacity-50"
                              >
                                <Save className="size-3.5" />
                                {savingPoolConfig ? '保存中…' : '保存池配置'}
                              </button>

                              <button
                                type="button"
                                disabled={syncingPoolId === activePool.id || !editPoolSubUrl.trim()}
                                onClick={() => void handleSyncPool(activePool.id)}
                                className="press inline-flex items-center gap-1.5 rounded-lg bg-accent-600 px-3 py-1.5 text-[11.5px] font-medium text-accent-fg hover:bg-accent-700 disabled:opacity-45"
                              >
                                <RefreshCw
                                  className={cn(
                                    'size-3.5',
                                    syncingPoolId === activePool.id && 'animate-spin'
                                  )}
                                />
                                {syncingPoolId === activePool.id ? '刷新订阅中…' : '一键刷新订阅'}
                              </button>
                            </div>
                          </div>

                          {!activePool.isDefault && confirmDeletePool && (
                            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-status-error/35 bg-status-error/8 px-3 py-2 text-[11.5px]">
                              <span className="font-medium text-status-error-ink">
                                确认删除「{activePool.name}」（含 {visibleProxies.length} 个节点）？
                              </span>
                              <div className="flex flex-wrap items-center gap-1.5">
                                <button
                                  type="button"
                                  onClick={() => void handleDeletePool(activePool.id, false)}
                                  className="press rounded-md border border-line-strong bg-surface px-2.5 py-1 text-[11px] font-medium text-ink hover:bg-hover"
                                >
                                  仅删除池（节点移回默认池）
                                </button>
                                <button
                                  type="button"
                                  onClick={() => void handleDeletePool(activePool.id, true)}
                                  className="press rounded-md bg-status-error px-2.5 py-1 text-[11px] font-medium text-white hover:opacity-90"
                                >
                                  删除池并清空池内节点
                                </button>
                                <button
                                  type="button"
                                  onClick={() => setConfirmDeletePool(false)}
                                  className="press rounded-md px-2 py-1 text-[11px] text-ink-muted hover:text-ink"
                                >
                                  取消
                                </button>
                              </div>
                            </div>
                          )}
                        </div>
                      )}
                    </div>

                    {/* Scoped Slot Toolbar */}
                    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line bg-main/40 px-4 py-2.5">
                      <div className="flex flex-wrap items-center gap-2 text-[12px]">
                        <span className="font-semibold text-ink">
                          {activePool ? `${activePool.name} 槽位` : '全部槽位'} (
                          {visibleProxies.length})
                        </span>
                        <span className="text-[11.5px] text-ink-muted">
                          空闲 {freeSlotCount}
                          {isUnlimitedCap
                            ? ` · 使用中 ${sharedSlotCount}`
                            : `${savedMaxPerProxy > 1 ? ` · 可复用 ${sharedSlotCount}` : ''} · 已满 ${fullSlotCount}`}{' '}
                          · 已熔断隔离 {quarantinedSlotCount}
                        </span>
                      </div>

                      <div className="flex flex-wrap items-center gap-1.5">
                        <button
                          type="button"
                          disabled={probingAll || visibleProxies.length === 0}
                          onClick={async () => {
                            setProbingAll(true)
                            try {
                              await probeAllProxies(
                                activePool ? visibleProxies.map((s) => s.id) : undefined
                              )
                            } finally {
                              setProbingAll(false)
                            }
                          }}
                          className="press inline-flex items-center gap-1.5 rounded-lg border border-line-strong bg-surface px-2.5 py-1 text-[11.5px] font-medium text-ink hover:bg-hover disabled:opacity-50"
                        >
                          <Activity className={cn('size-3.5', probingAll && 'animate-pulse')} />
                          {probingAll
                            ? '探活与送中检测中…'
                            : activePool
                              ? '探活本池 + 送中检测'
                              : '全部探活 + 送中检测'}
                        </button>

                        <button
                          type="button"
                          disabled={visibleProxies.length === 0}
                          onClick={() => void autoAssignProxies(activePool?.id)}
                          title={
                            isUnlimitedCap
                              ? '优先均衡分散到空闲/未送中代理，不限制每条代理上限'
                              : `按当前上限（每条代理最多 ${savedMaxPerProxy} 个账号）优先分散绑定未分配账号`
                          }
                          className="press inline-flex items-center gap-1.5 rounded-lg border border-line-strong bg-surface px-2.5 py-1 text-[11.5px] font-medium text-ink hover:bg-hover disabled:opacity-50"
                        >
                          <ShieldCheck className="size-3.5 text-status-online-ink" />
                          {activePool ? '用本池自动分配未绑号' : '自动分配未绑定账号'}
                        </button>
                      </div>
                    </div>

                    {visibleProxies.length === 0 ? (
                      <div className="py-10 text-center text-[12.5px] text-ink-faint">
                        {activePool
                          ? `代理池「${activePool.name}」暂无节点，可在上方订阅导入或点击「一键刷新订阅」拉取节点`
                          : '代理池为空，请在上方导入 Clash 订阅、OpenVPN 配置或静态代理'}
                      </div>
                    ) : (
                      <div className="divide-y divide-line">
                        {visibleProxies.map((slot) => {
                          const slotPoolId = normalizeSlotPoolId(slot.poolId)
                          const slotPoolName = poolById.get(slotPoolId)?.name ?? '默认代理池'
                          const assignedIds = getSlotAssignedAccountIds(slot)
                          const assignedNames = assignedIds.map(
                            (id) => accountNameById.get(id) ?? id.slice(0, 8)
                          )
                          const ipUsage = getSlotIpUsage(
                            slot,
                            accounts,
                            proxies,
                            runtimeStatus?.accounts
                          )
                          const isFull = !isUnlimitedCap && assignedIds.length >= savedMaxPerProxy
                          const countryCode = slot.lastCountry?.trim().toUpperCase()
                          const protocolLabel = (slot.protocol ?? slot.scheme).toUpperCase()
                          const statusBadge =
                            slot.status === 'quarantined'
                              ? {
                                  label: '已熔断隔离',
                                  cls: 'bg-status-error/14 text-status-error-ink'
                                }
                              : slot.status === 'error'
                                ? {
                                    label: '异常',
                                    cls: 'bg-status-attention/15 text-status-attention-ink'
                                  }
                                : assignedIds.length === 0
                                  ? {
                                      label: '空闲',
                                      cls: 'bg-status-online/12 text-status-online-ink'
                                    }
                                  : isUnlimitedCap
                                    ? {
                                        label: `${assignedIds.length} 号在用`,
                                        cls:
                                          assignedIds.length > 1
                                            ? 'bg-status-attention/15 text-status-attention-ink'
                                            : 'bg-accent-50 text-accent-700'
                                      }
                                    : isFull
                                      ? {
                                          label: `已满 ${assignedIds.length}/${savedMaxPerProxy}`,
                                          cls: 'bg-accent-50 text-accent-700'
                                        }
                                      : {
                                          label: `共享 ${assignedIds.length}/${savedMaxPerProxy}`,
                                          cls: 'bg-status-online/12 text-status-online-ink'
                                        }

                          return (
                            <div
                              key={slot.id}
                              className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 text-[12px]"
                            >
                              <div className="min-w-0 flex-1">
                                <div className="flex flex-wrap items-center gap-1.5">
                                  {selectedPoolFilter === 'all' && proxyPools.length > 1 && (
                                    <span className="shrink-0 rounded-md border border-line bg-sunken px-1.5 py-0.5 text-[10px] font-medium text-ink-secondary">
                                      {slotPoolName}
                                    </span>
                                  )}
                                  <span
                                    className={cn(
                                      'shrink-0 rounded-md px-1.5 py-0.5 text-[10.5px] font-medium',
                                      statusBadge.cls
                                    )}
                                  >
                                    {statusBadge.label}
                                  </span>
                                  <span
                                    className={cn(
                                      'shrink-0 rounded px-1.5 py-0.5 font-mono text-[10px] font-semibold',
                                      slot.coreManaged
                                        ? 'bg-accent-50 text-accent-700'
                                        : 'bg-sunken text-ink-secondary'
                                    )}
                                  >
                                    {protocolLabel}
                                  </span>
                                  {slot.label ? (
                                    <>
                                      <span className="truncate font-medium text-ink">
                                        {slot.label}
                                      </span>
                                      <span className="truncate font-mono text-[11px] text-ink-muted">
                                        {slot.host}:{slot.port}
                                      </span>
                                    </>
                                  ) : (
                                    <span className="truncate font-mono text-ink">
                                      {slot.scheme}://{slot.host}:{slot.port}
                                    </span>
                                  )}
                                  {slot.protocolDetail && (
                                    <span className="rounded bg-sunken px-1.5 py-0.5 font-mono text-[10px] text-ink-muted">
                                      {slot.protocolDetail}
                                    </span>
                                  )}
                                  {!slot.coreManaged && slot.hasPassword && (
                                    <span className="rounded bg-sunken px-1 py-0.5 text-[10px] font-medium text-ink-muted">
                                      AUTH
                                    </span>
                                  )}
                                </div>

                                {slot.status === 'quarantined' && slot.quarantinedReason && (
                                  <div className="mt-1.5 inline-flex max-w-full items-center gap-1.5 rounded-lg border border-status-error/25 bg-status-error/8 px-2 py-0.5 text-[11px] text-status-error-ink">
                                    <ShieldAlert className="size-3 shrink-0" />
                                    <span className="truncate">
                                      隔离原因：{slot.quarantinedReason}
                                    </span>
                                  </div>
                                )}

                                <div className="mt-1.5 flex flex-wrap items-center gap-2 text-[11px] text-ink-muted">
                                  {slot.lastExitIp && (
                                    <span className="inline-flex items-center gap-1.5 font-mono">
                                      {countryCode && (
                                        <span className="rounded border border-line bg-sunken px-1.5 py-0.2 text-[10px] font-semibold tracking-wide text-ink-secondary">
                                          {countryCode}
                                        </span>
                                      )}
                                      <span>{slot.lastExitIp}</span>
                                    </span>
                                  )}
                                  <span
                                    title={
                                      ipUsage.accountNames.length > 0
                                        ? `当前使用此 IP 的账号：${ipUsage.accountNames.join('、')}`
                                        : '当前无账号使用此 IP'
                                    }
                                    className={cn(
                                      'inline-flex items-center rounded-full px-2 py-0.2 text-[10.5px] font-medium tabular-nums',
                                      ipUsage.count >= 2
                                        ? 'bg-status-attention/15 font-semibold text-status-attention-ink'
                                        : ipUsage.count === 1
                                          ? 'bg-accent-50 text-accent-700'
                                          : 'bg-sunken text-ink-faint'
                                    )}
                                  >
                                    {ipUsage.count >= 2
                                      ? `${ipUsage.count} 个号共用此 IP${ipUsage.crossSlotCount > 0 ? '（含跨槽）' : ''}`
                                      : `${ipUsage.count} 个号用此 IP`}
                                  </span>
                                  {typeof slot.lastLatencyMs === 'number' && (
                                    <span className="tabular-nums">
                                      {Math.round(slot.lastLatencyMs)}ms
                                    </span>
                                  )}
                                  {slot.lastCnLeakStatus === 'cn_leaked' && (
                                    <span className="inline-flex items-center gap-1 rounded-full bg-status-error/14 px-2 py-0.2 text-[10.5px] font-semibold text-status-error-ink">
                                      <ShieldAlert className="size-3" />
                                      送中 (IG:{slot.lastIgCountryCode ?? 'CN'})
                                    </span>
                                  )}
                                  {slot.lastCnLeakStatus === 'clean' && slot.lastError && (
                                    <span
                                      title="节点最近一次连接失败，未送中是之前的检测结果，恢复连接后会重新确认"
                                      className="rounded-full bg-sunken px-2 py-0.2 text-[10.5px] text-ink-faint"
                                    >
                                      连接失败 · 上次未送中 (IG:{slot.lastIgCountryCode ?? '--'})
                                    </span>
                                  )}
                                  {slot.lastCnLeakStatus === 'clean' &&
                                    !slot.lastError &&
                                    (slot.lastCountry &&
                                    slot.lastIgCountryCode &&
                                    slot.lastCountry !== slot.lastIgCountryCode ? (
                                      <span
                                        title={`未送中，但 Meta 识别地区 (${slot.lastIgCountryCode}) 与代理出口国家 (${slot.lastCountry}) 不一致`}
                                        className="inline-flex items-center gap-1 rounded-full bg-status-attention/15 px-2 py-0.2 text-[10.5px] font-semibold text-status-attention-ink"
                                      >
                                        <ShieldAlert className="size-3" />
                                        地区错配 (IG:{slot.lastIgCountryCode}≠{slot.lastCountry})
                                      </span>
                                    ) : (
                                      <span className="inline-flex items-center gap-1 rounded-full bg-status-online/14 px-2 py-0.2 text-[10.5px] font-semibold text-status-online-ink">
                                        <ShieldCheck className="size-3" />
                                        未送中 (IG:{slot.lastIgCountryCode ?? '--'})
                                      </span>
                                    ))}
                                  {slot.lastCnLeakStatus === 'unknown' && (
                                    <span
                                      title={slot.lastCnLeakError}
                                      className="rounded-full bg-sunken px-1.5 py-0.2 text-[10.5px] text-ink-faint"
                                    >
                                      IG 未知
                                    </span>
                                  )}
                                  {assignedNames.length > 0 && (
                                    <span className="text-ink-secondary">
                                      绑定账号 ({assignedNames.length}
                                      {isUnlimitedCap ? '' : `/${savedMaxPerProxy}`}):{' '}
                                      {assignedNames.join('、')}
                                    </span>
                                  )}
                                  {slot.lastError && (
                                    <span className="text-status-error-ink" title={slot.lastError}>
                                      {describeNodeError(slot.lastError)}
                                    </span>
                                  )}
                                </div>
                              </div>

                              <div className="flex shrink-0 items-center gap-1.5">
                                {proxyPools.length > 1 && (
                                  <select
                                    value={slotPoolId}
                                    onChange={(e) => {
                                      if (e.target.value !== slotPoolId) {
                                        void moveSlotsToPool([slot.id], e.target.value)
                                      }
                                    }}
                                    title="将该节点移动至其他代理池"
                                    className="max-w-[110px] rounded-lg border border-line bg-main px-1.5 py-1 text-[11px] text-ink-secondary hover:border-line-strong hover:text-ink"
                                  >
                                    {proxyPools.map((pool) => (
                                      <option key={pool.id} value={pool.id}>
                                        → {pool.name}
                                      </option>
                                    ))}
                                  </select>
                                )}

                                <button
                                  type="button"
                                  disabled={probingSlotId === slot.id}
                                  onClick={async () => {
                                    setProbingSlotId(slot.id)
                                    try {
                                      await probeProxy(slot.id)
                                    } finally {
                                      setProbingSlotId(null)
                                    }
                                  }}
                                  title="探测出口 IP、延迟与 Instagram 送中状态"
                                  className="press-icon rounded-lg p-1.5 text-ink-muted hover:bg-hover hover:text-ink"
                                >
                                  <RefreshCw
                                    className={cn(
                                      'size-3.5',
                                      probingSlotId === slot.id && 'animate-spin'
                                    )}
                                  />
                                </button>

                                {slot.status === 'quarantined' ? (
                                  <button
                                    type="button"
                                    onClick={() => void unquarantineProxy(slot.id)}
                                    title="解除该代理槽位的熔断隔离状态"
                                    className="press inline-flex items-center gap-1 rounded-full border border-status-online/35 bg-status-online/10 px-2.5 py-1 text-[11px] font-medium text-status-online-ink transition-colors hover:bg-status-online/18"
                                  >
                                    <RotateCcw className="size-3" />
                                    <span>解封</span>
                                  </button>
                                ) : (
                                  <button
                                    type="button"
                                    onClick={() => void quarantineProxy(slot.id, '手动熔断隔离')}
                                    title="点击后手动熔断隔离该代理槽位，并断网保护所有同槽账号（当前节点未熔断）"
                                    className="press inline-flex items-center gap-1 rounded-full border border-line-strong bg-surface px-2.5 py-1 text-[11px] font-medium text-ink-secondary transition-colors hover:border-status-error/40 hover:bg-status-error/10 hover:text-status-error-ink"
                                  >
                                    <ShieldAlert className="size-3" />
                                    <span>手动熔断</span>
                                  </button>
                                )}

                                <button
                                  type="button"
                                  onClick={() => void removeProxy(slot.id)}
                                  title="删除代理槽位"
                                  className="press-icon rounded-lg p-1.5 text-ink-muted hover:bg-status-error/10 hover:text-status-error-ink"
                                >
                                  <Trash2 className="size-3.5" />
                                </button>
                              </div>
                            </div>
                          )
                        })}
                      </div>
                    )}
                  </div>

                  {/* Batch Import */}
                  <div className="space-y-3 rounded-2xl border border-line bg-surface p-5 shadow-card">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <h3 className="text-[13.5px] font-semibold text-ink">
                        快速批量导入（静态代理 / 节点链接 / YAML）
                      </h3>
                      <select
                        value={defaultScheme}
                        onChange={(e) => setDefaultScheme(e.target.value as ProxyScheme)}
                        className="rounded-lg border border-line-strong bg-main px-2.5 py-1 text-[12px] text-ink"
                      >
                        <option value="socks5h">默认协议: socks5h (远端 DNS 推荐)</option>
                        <option value="socks5">默认协议: socks5</option>
                        <option value="http">默认协议: http</option>
                        <option value="https">默认协议: https</option>
                      </select>
                    </div>

                    <textarea
                      rows={4}
                      value={proxyImportText}
                      onChange={(e) => setProxyImportText(e.target.value)}
                      placeholder={`支持直接粘贴标准代理或高级节点链接 / Clash YAML：\nsocks5h://user:pass@1.2.3.4:1080\nvless://uuid@host:443?security=reality&pbk=...&flow=xtls-rprx-vision#JP\nhysteria2://pass@host:443?sni=...#SG\nanytls://pass@host:443?sni=...#US`}
                      className="w-full resize-none rounded-xl border border-line-strong bg-main p-3 font-mono text-[12px] text-ink placeholder:text-ink-faint focus:border-accent-500"
                    />

                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-[12px] text-ink-secondary">导入至：</span>
                        <select
                          value={quickImportPoolId}
                          onChange={(e) => setQuickImportPoolId(e.target.value)}
                          className="rounded-lg border border-line-strong bg-main px-2.5 py-1 text-[12px] text-ink"
                        >
                          {proxyPools.map((pool) => (
                            <option key={pool.id} value={pool.id}>
                              {pool.name}
                            </option>
                          ))}
                          <option value={QUICK_IMPORT_NEW_POOL}>+ 新建代理池并导入…</option>
                        </select>
                        {quickImportPoolId === QUICK_IMPORT_NEW_POOL && (
                          <input
                            value={quickImportNewPoolName}
                            onChange={(e) => setQuickImportNewPoolName(e.target.value)}
                            placeholder="新代理池名称"
                            className="w-44 rounded-lg border border-line-strong bg-main px-2.5 py-1 text-[12px] text-ink placeholder:text-ink-faint focus:border-accent-500"
                          />
                        )}
                      </div>

                      <button
                        type="button"
                        disabled={importingProxies || !proxyImportText.trim()}
                        onClick={() => void handleImportProxies()}
                        className="press inline-flex items-center gap-1.5 rounded-xl bg-accent-600 px-4 py-1.5 text-[12.5px] font-medium text-accent-fg hover:bg-accent-700 disabled:opacity-45"
                      >
                        <Plus className="size-3.5" />
                        {importingProxies ? '导入中…' : '导入至所选代理池'}
                      </button>
                    </div>
                  </div>

                  {/* Mainland Relay Proxy & Per-Proxy Capacity */}
                  <div className="space-y-4 rounded-2xl border border-line bg-surface p-5 shadow-card">
                    <div>
                      <h3 className="text-[13.5px] font-semibold text-ink">
                        单 IP/代理复用策略与大陆前置中转链路
                      </h3>
                      <p className="mt-0.5 text-[11.5px] text-ink-muted">
                        所有账号始终保持独立的会话分区与浏览器指纹；默认不限制单个 IP
                        的绑定号数并实时统计显示当前共用号数，也可按需开启上限。
                      </p>
                    </div>

                    {/* Max Accounts Per Proxy (0 = unlimited, or 1-3) */}
                    <div>
                      <label className="mb-1.5 block text-[12.5px] font-medium text-ink">
                        单个 IP / 代理槽位账号复用上限
                      </label>
                      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-4">
                        {(
                          [
                            {
                              value: 0,
                              title: '不限（默认）',
                              desc: '允许任意多号共用同一 IP，仅实时显示当前使用号数'
                            },
                            {
                              value: 1,
                              title: '1 个 · 严格 1:1',
                              desc: '每条代理及每个出口 IP 仅绑定 1 个账号'
                            },
                            {
                              value: 2,
                              title: '2 个 · 轻度共享',
                              desc: '每条代理最多 2 个账号，超限拦截'
                            },
                            {
                              value: 3,
                              title: '3 个 · 限额共享',
                              desc: '每条代理最多 3 个账号，超限拦截'
                            }
                          ] as const
                        ).map((opt) => (
                          <button
                            key={opt.value}
                            type="button"
                            onClick={() => setMaxAccountsPerProxy(opt.value)}
                            className={cn(
                              'press rounded-xl border p-2.5 text-left transition-colors',
                              maxAccountsPerProxy === opt.value
                                ? 'border-accent-500 bg-accent-50/70'
                                : 'border-line bg-main hover:border-line-strong'
                            )}
                          >
                            <div className="text-[12px] font-semibold text-ink">{opt.title}</div>
                            <div className="mt-0.5 text-[11px] leading-4 text-ink-muted">
                              {opt.desc}
                            </div>
                          </button>
                        ))}
                      </div>
                    </div>

                    {/* Host TUN Bypass (Physical NIC Binding) */}
                    <div className="space-y-2.5 rounded-xl border border-accent-500/25 bg-main p-3.5">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <label className="flex cursor-pointer items-center gap-2 text-[12.5px] font-medium text-ink">
                          <input
                            type="checkbox"
                            checked={bypassHostTun}
                            onChange={(e) => setBypassHostTun(e.target.checked)}
                            className="accent-accent-600"
                          />
                          自动绕过宿主机 TUN（默认开启 · 物理网卡直出）
                        </label>
                        <span className="rounded-full border border-line-strong bg-surface px-2.5 py-0.5 font-mono text-[11px] text-ink-secondary">
                          {detectedPhysicalInterface
                            ? `自动识别网卡：${detectedPhysicalInterface}`
                            : '未识别到物理网卡'}
                        </span>
                      </div>

                      <div className="flex flex-wrap items-center gap-2">
                        <span className="shrink-0 text-[11.5px] text-ink-secondary">
                          指定出站网卡（可选）：
                        </span>
                        <input
                          value={bypassTunInterface}
                          onChange={(e) => setBypassTunInterface(e.target.value)}
                          disabled={!bypassHostTun || (relayProxyEnabled && chainCoreThroughRelay)}
                          placeholder={
                            detectedPhysicalInterface
                              ? `留空自动使用 ${detectedPhysicalInterface}（Mac 如 en0 / Win 如 WLAN / Linux 如 eth0）`
                              : '留空自动识别，或手动填写如 en0 / WLAN / Ethernet / eth0'
                          }
                          className="min-w-0 flex-1 rounded-xl border border-line-strong bg-surface px-3 py-1.5 font-mono text-[12px] text-ink placeholder:text-ink-faint focus:border-accent-500 disabled:opacity-55"
                        />
                      </div>

                      <p className="text-[11px] leading-4 text-ink-muted">
                        开启后，内置 Mihomo 核心与远端代理槽位会将出站 Socket 与 DoH
                        解析直接绑定到物理网卡（如 Mac 的 <code className="font-mono">en0</code> /
                        Windows 的 <code className="font-mono">WLAN</code>）， 自动绕过宿主机 Clash
                        Verge / Surge / Mihomo 的系统代理与 TUN 虚拟网卡，避免双重代理、Fake-IP
                        劫持与串 IP。
                        {relayProxyEnabled && chainCoreThroughRelay
                          ? '（当前已勾选「内置核心走前置中转」，此时自动让位于本地中转链路。）'
                          : ''}
                      </p>
                    </div>

                    {/* Mainland Upstream Relay Proxy */}
                    <div className="space-y-2.5 rounded-xl border border-line bg-main p-3.5">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <label className="flex cursor-pointer items-center gap-2 text-[12.5px] font-medium text-ink">
                          <input
                            type="checkbox"
                            checked={relayProxyEnabled}
                            onChange={(e) => setRelayProxyEnabled(e.target.checked)}
                            className="accent-accent-600"
                          />
                          启用大陆前置中转代理（链式连接海外静态代理）
                        </label>
                        <button
                          type="button"
                          disabled={detectingSystemProxy}
                          onClick={() => void handleDetectSystemProxy()}
                          className="press inline-flex items-center gap-1.5 rounded-lg border border-line-strong bg-surface px-2.5 py-1 text-[11.5px] font-medium text-ink hover:bg-hover disabled:opacity-50"
                        >
                          <Zap className="size-3 text-accent-500" />
                          {detectingSystemProxy ? '检测中…' : '自动检测系统代理'}
                        </button>
                      </div>

                      <input
                        value={relayProxyUrl}
                        onChange={(e) => setRelayProxyUrl(e.target.value)}
                        disabled={!relayProxyEnabled}
                        placeholder="http://127.0.0.1:7890 或 socks5://127.0.0.1:7891"
                        className="w-full rounded-xl border border-line-strong bg-surface px-3 py-2 font-mono text-[12px] text-ink placeholder:text-ink-faint focus:border-accent-500 disabled:opacity-55"
                      />

                      <label className="flex cursor-pointer items-center gap-2 text-[11.5px] text-ink-secondary">
                        <input
                          type="checkbox"
                          disabled={!relayProxyEnabled}
                          checked={chainCoreThroughRelay}
                          onChange={(e) => setChainCoreThroughRelay(e.target.checked)}
                          className="accent-accent-600"
                        />
                        同时让内置核心节点（如 OpenVPN / VLESS）经此前置中转代理出站（Hysteria2/UDP
                        需 SOCKS5 中转）
                      </label>

                      <p className="text-[11px] leading-4 text-ink-muted">
                        流量路径：账号隔离容器 → 本机回环桥接 → 内置 Mihomo
                        核心（默认绑定物理网卡绕过宿主机 TUN，或经可选前置中转）→ 账号专属节点 →
                        目标站点（Muse / Hark / Hey Momo）。
                        仅当节点本身在大陆直连不通、必须先过本机梯子前置中转时才需要开启此项；启用后若地址不可用，将严格触发
                        Fail-Closed 断网保护，绝不静默直连。
                      </p>

                      {systemProxyHint && (
                        <div className="rounded-lg border border-accent-500/25 bg-accent-50/60 px-2.5 py-1.5 text-[11.5px] text-ink-secondary">
                          {systemProxyHint}
                        </div>
                      )}
                    </div>

                    <div className="flex justify-end">
                      <button
                        type="button"
                        disabled={savingRelay}
                        onClick={() => void handleSaveRelayAndCapacity()}
                        className="press inline-flex items-center gap-1.5 rounded-xl bg-accent-600 px-4 py-1.5 text-[12.5px] font-medium text-accent-fg hover:bg-accent-700 disabled:opacity-50"
                      >
                        <Save className="size-3.5" />
                        {savingRelay ? '保存中…' : '保存出站与复用策略'}
                      </button>
                    </div>
                  </div>

                  {/* Warm Pool & Anti-Correlation Stagger Settings */}
                  <div className="space-y-4 rounded-2xl border border-line bg-surface p-5 shadow-card">
                    <h3 className="text-[13.5px] font-semibold text-ink">
                      热保活池容量、送中拦截与跨号防关联错峰调度
                    </h3>
                    <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
                      <div>
                        <label className="mb-1 block text-[12px] font-medium text-ink">
                          热保活视图池容量 (1~8)
                        </label>
                        <input
                          type="number"
                          min={1}
                          max={8}
                          value={warmPoolSize}
                          onChange={(e) => setWarmPoolSize(Number(e.target.value))}
                          className="w-full rounded-xl border border-line-strong bg-main px-3 py-2 text-[12.5px] text-ink"
                        />
                      </div>
                      <div>
                        <label className="mb-1 block text-[12px] font-medium text-ink">
                          错峰最小延迟 (ms)
                        </label>
                        <input
                          type="number"
                          step={500}
                          min={500}
                          value={staggerMinMs}
                          onChange={(e) => setStaggerMinMs(Number(e.target.value))}
                          className="w-full rounded-xl border border-line-strong bg-main px-3 py-2 text-[12.5px] text-ink"
                        />
                      </div>
                      <div>
                        <label className="mb-1 block text-[12px] font-medium text-ink">
                          错峰最大延迟 (ms)
                        </label>
                        <input
                          type="number"
                          step={500}
                          min={1000}
                          value={staggerMaxMs}
                          onChange={(e) => setStaggerMaxMs(Number(e.target.value))}
                          className="w-full rounded-xl border border-line-strong bg-main px-3 py-2 text-[12.5px] text-ink"
                        />
                      </div>
                    </div>

                    <div>
                      <label className="mb-1 block text-[12px] font-medium text-ink">
                        自定义 Mihomo 核心路径（可选，留空自动使用内置/自动下载核心）
                      </label>
                      <input
                        value={proxyCoreBinaryPath}
                        onChange={(e) => setProxyCoreBinaryPath(e.target.value)}
                        placeholder="例如：C:\tools\mihomo.exe 或 /usr/local/bin/mihomo（留空自动查找）"
                        className="w-full rounded-xl border border-line-strong bg-main px-3 py-2 font-mono text-[12px] text-ink placeholder:text-ink-faint"
                      />
                    </div>

                    <div className="space-y-2 pt-1 text-[12.5px]">
                      <label className="flex cursor-pointer items-center gap-2 text-ink-secondary">
                        <input
                          type="checkbox"
                          checked={enforceExitIpCheck}
                          onChange={(e) => setEnforceExitIpCheck(e.target.checked)}
                          className="accent-accent-600"
                        />
                        启动前校验出口
                        IP（验证代理连通并同步地区/时区；当设置了复用上限时同步拦截超限复用）
                      </label>
                      <label className="flex cursor-pointer items-center gap-2 text-ink-secondary">
                        <input
                          type="checkbox"
                          checked={blockDirectIpMatch}
                          onChange={(e) => setBlockDirectIpMatch(e.target.checked)}
                          className="accent-accent-600"
                        />
                        拦截与本机当前出口 IP 相同的代理（默认关闭；若允许账号与宿主机 TUN
                        共用同一节点 IP 请保持关闭）
                      </label>
                      <label className="flex cursor-pointer items-center gap-2 text-ink-secondary">
                        <input
                          type="checkbox"
                          checked={preLaunchProxyCheck}
                          onChange={(e) => setPreLaunchProxyCheck(e.target.checked)}
                          className="accent-accent-600"
                        />
                        首次激活账号视图前自动运行代理健康探测
                      </label>
                      <label className="flex cursor-pointer items-center gap-2 text-ink-secondary">
                        <input
                          type="checkbox"
                          checked={checkCnLeakOnProbe}
                          onChange={(e) => setCheckCnLeakOnProbe(e.target.checked)}
                          className="accent-accent-600"
                        />
                        探活时自动检测节点是否送中（通过 Instagram 移动端接口检查 country_code）
                      </label>
                      <label className="flex cursor-pointer items-center gap-2 text-ink-secondary">
                        <input
                          type="checkbox"
                          checked={blockCnLeakedProxy}
                          onChange={(e) => setBlockCnLeakedProxy(e.target.checked)}
                          className="accent-accent-600"
                        />
                        启动账号前拦截已送中节点（仅对 Muse 账号生效；若 Instagram 返回 CN 则触发
                        Fail-Closed 断网保护）
                      </label>
                    </div>

                    <div className="flex justify-end">
                      <button
                        type="button"
                        onClick={() => void handleSaveIsolation()}
                        className="press inline-flex items-center gap-1.5 rounded-xl bg-accent-600 px-4 py-1.5 text-[12.5px] font-medium text-accent-fg hover:bg-accent-700"
                      >
                        <Save className="size-3.5" />
                        保存隔离与调度参数
                      </button>
                    </div>
                  </div>
                </>
              )
            })()}

          {/* TAB 3: LOCAL MCP SERVER */}
          {settingsTab === 'mcp' && (
            <>
              <div className="flex items-start justify-between gap-4">
                <div>
                  <h2 className="text-[16px] font-semibold text-ink">
                    本地 MCP 服务（对接 Claude Code / Codex）
                  </h2>
                  <p className="mt-1 text-[12.5px] text-ink-muted">
                    仅监听本机回环 <code className="font-mono">127.0.0.1</code>，支持 Bearer Token
                    鉴权、桌面审批弹窗与单号防刷封限流。独立空间账号对 MCP 彻底隐身。
                  </p>
                </div>

                <button
                  type="button"
                  disabled={mcpBusy}
                  onClick={() => void toggleMcpServer(!mcpStatus.running)}
                  className={cn(
                    'press shrink-0 rounded-xl px-4 py-2 text-[12.5px] font-semibold text-white',
                    mcpStatus.running
                      ? 'bg-status-error hover:opacity-90'
                      : 'bg-status-online hover:opacity-90'
                  )}
                >
                  {mcpStatus.running ? '停止 MCP 服务' : '启动 MCP 服务'}
                </button>
              </div>

              <div className="space-y-4 rounded-2xl border border-line bg-surface p-5 shadow-card">
                {/* Routing Policy 3-tier selector */}
                <div>
                  <label className="mb-1.5 block text-[12.5px] font-semibold text-ink">
                    MCP 路由策略（三档可配）
                  </label>
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                    {(
                      [
                        {
                          id: 'both',
                          title: '双模式（推荐默认）',
                          desc: '同时暴露 delegate_task 与 send_to_muse，由调用方按需自选'
                        },
                        {
                          id: 'orchestrator_only',
                          title: '仅经协调者',
                          desc: '仅暴露 delegate_task，统一经内置协调者统筹审核'
                        },
                        {
                          id: 'direct_only',
                          title: '仅直连 Muse',
                          desc: '仅暴露 send_to_muse，零协调模型额外开销'
                        }
                      ] as const
                    ).map((opt) => (
                      <button
                        key={opt.id}
                        type="button"
                        onClick={() => setRoutingPolicy(opt.id)}
                        className={cn(
                          'press rounded-xl border p-3 text-left transition-colors',
                          routingPolicy === opt.id
                            ? 'border-accent-500 bg-accent-50/70'
                            : 'border-line bg-main hover:border-line-strong'
                        )}
                      >
                        <div className="text-[12.5px] font-semibold text-ink">{opt.title}</div>
                        <div className="mt-1 text-[11px] leading-4 text-ink-muted">{opt.desc}</div>
                      </button>
                    ))}
                  </div>
                </div>

                {/* Approval Mode & Port & Rate Limits */}
                <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                  <div>
                    <label className="mb-1 block text-[12.5px] font-medium text-ink">
                      桌面审批模式
                    </label>
                    <select
                      value={approvalMode}
                      onChange={(e) => setApprovalMode(e.target.value as McpApprovalMode)}
                      className="w-full rounded-xl border border-line-strong bg-main px-3 py-2 text-[12.5px] text-ink"
                    >
                      <option value="prompt_every_write">每次写入派发均弹窗审批（安全默认）</option>
                      <option value="allow_authorized">允许持有效 Token 客户端免批执行</option>
                      <option value="read_only">仅只读模式（禁用外部派发）</option>
                    </select>
                  </div>

                  <div>
                    <label className="mb-1 block text-[12.5px] font-medium text-ink">
                      本机监听端口 (127.0.0.1)
                    </label>
                    <input
                      type="number"
                      min={1024}
                      max={65535}
                      value={mcpPort}
                      onChange={(e) => setMcpPort(Number(e.target.value))}
                      className="w-full rounded-xl border border-line-strong bg-main px-3 py-2 font-mono text-[12.5px] text-ink"
                    />
                  </div>

                  <div>
                    <label className="mb-1 block text-[12.5px] font-medium text-ink">
                      单账号最小派发冷却 (秒)
                    </label>
                    <input
                      type="number"
                      min={1}
                      value={cooldownSec}
                      onChange={(e) => setCooldownSec(Number(e.target.value))}
                      className="w-full rounded-xl border border-line-strong bg-main px-3 py-2 text-[12.5px] text-ink"
                    />
                  </div>

                  <div>
                    <label className="mb-1 block text-[12.5px] font-medium text-ink">
                      单账号每小时最高派发次数
                    </label>
                    <input
                      type="number"
                      min={1}
                      value={maxTasksPerHour}
                      onChange={(e) => setMaxTasksPerHour(Number(e.target.value))}
                      className="w-full rounded-xl border border-line-strong bg-main px-3 py-2 text-[12.5px] text-ink"
                    />
                  </div>
                </div>

                {/* Bearer Token Management */}
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-line bg-main px-3.5 py-2.5">
                  <div className="flex items-center gap-2 text-[12.5px]">
                    <KeyRound className="size-4 text-accent-500" />
                    <span className="font-medium text-ink">Bearer Token:</span>
                    <code className="font-mono text-[12px] text-ink-secondary">
                      {mcpStatus.tokenPreview || '已加密保存'}
                    </code>
                  </div>
                  <div className="flex items-center gap-1.5">
                    {snippets?.token && (
                      <button
                        type="button"
                        onClick={() => void copyText('token', snippets.token)}
                        className="press inline-flex items-center gap-1 rounded-lg border border-line-strong bg-surface px-2.5 py-1 text-[11.5px] text-ink hover:bg-hover"
                      >
                        {copiedKey === 'token' ? (
                          <Check className="size-3 text-status-online-ink" />
                        ) : (
                          <Copy className="size-3" />
                        )}
                        复制 Token
                      </button>
                    )}
                    <button
                      type="button"
                      disabled={mcpBusy}
                      onClick={() => void handleRotateToken()}
                      className="press inline-flex items-center gap-1 rounded-lg border border-line-strong bg-surface px-2.5 py-1 text-[11.5px] text-ink hover:bg-hover"
                    >
                      <RotateCcw className="size-3" />
                      轮换 Token
                    </button>
                  </div>
                </div>

                <div className="flex justify-end">
                  <button
                    type="button"
                    disabled={mcpBusy}
                    onClick={() => void handleSaveMcpSettings()}
                    className="press inline-flex items-center gap-1.5 rounded-xl bg-accent-600 px-4 py-1.5 text-[12.5px] font-medium text-accent-fg hover:bg-accent-700"
                  >
                    <Save className="size-3.5" />
                    保存 MCP 策略
                  </button>
                </div>
              </div>

              {/* Client Config Snippets: Claude Code & Codex */}
              {snippets && (
                <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
                  <div className="rounded-2xl border border-line bg-surface p-4 shadow-card">
                    <div className="mb-2 flex items-center justify-between">
                      <span className="text-[13px] font-semibold text-ink">
                        Claude Code 配置片段
                      </span>
                      <button
                        type="button"
                        onClick={() => void copyText('claude', snippets.claudeCode)}
                        className="press inline-flex items-center gap-1 rounded-lg border border-line-strong bg-main px-2.5 py-1 text-[11.5px] text-ink hover:bg-hover"
                      >
                        {copiedKey === 'claude' ? (
                          <Check className="size-3 text-status-online-ink" />
                        ) : (
                          <Copy className="size-3" />
                        )}
                        一键复制
                      </button>
                    </div>
                    <pre className="max-h-48 overflow-auto rounded-xl bg-main p-3 font-mono text-[11px] leading-5 text-ink-secondary">
                      {snippets.claudeCode}
                    </pre>
                  </div>

                  <div className="rounded-2xl border border-line bg-surface p-4 shadow-card">
                    <div className="mb-2 flex items-center justify-between">
                      <span className="text-[13px] font-semibold text-ink">Codex 配置片段</span>
                      <button
                        type="button"
                        onClick={() => void copyText('codex', snippets.codex)}
                        className="press inline-flex items-center gap-1 rounded-lg border border-line-strong bg-main px-2.5 py-1 text-[11.5px] text-ink hover:bg-hover"
                      >
                        {copiedKey === 'codex' ? (
                          <Check className="size-3 text-status-online-ink" />
                        ) : (
                          <Copy className="size-3" />
                        )}
                        一键复制
                      </button>
                    </div>
                    <pre className="max-h-48 overflow-auto rounded-xl bg-main p-3 font-mono text-[11px] leading-5 text-ink-secondary">
                      {snippets.codex}
                    </pre>
                  </div>
                </div>
              )}
            </>
          )}

          {/* TAB 4: MEMORY & APPEARANCE */}
          {settingsTab === 'memory' && (
            <>
              <div>
                <h2 className="text-[16px] font-semibold text-ink">记忆采集与 Muse 外观主题</h2>
                <p className="mt-1 text-[12.5px] text-ink-muted">
                  独立空间账号在主进程强制零采集，以下观察设置仅作用于「协作团队」账号。
                </p>
              </div>

              <div className="space-y-4 rounded-2xl border border-line bg-surface p-5 shadow-card">
                <div>
                  <label className="mb-1.5 block text-[13px] font-semibold text-ink">
                    手动聊天观察粒度（轨道 B）
                  </label>
                  <div className="space-y-2">
                    {(
                      [
                        {
                          id: 'off',
                          title: '关闭（仅记录派发任务 · 默认）',
                          desc: '仅自动入账通过协调者、群聊与 MCP 派发的任务，不采集手动窗口聊天内容。'
                        },
                        {
                          id: 'title_only',
                          title: '仅会话标题',
                          desc: '手动聊天静默 15 秒后，仅在每日日记追加一条会话主题标题。'
                        },
                        {
                          id: 'summary',
                          title: '完整轻量摘要',
                          desc: '手动聊天静默 15 秒后，记录会话标题与最新一轮问答简要总结，增强协调者上下文感。'
                        }
                      ] as const
                    ).map((opt) => (
                      <button
                        key={opt.id}
                        type="button"
                        onClick={() => setManualObserverMode(opt.id)}
                        className={cn(
                          'press flex w-full flex-col rounded-xl border p-3 text-left transition-colors',
                          manualObserverMode === opt.id
                            ? 'border-accent-500 bg-accent-50/70'
                            : 'border-line bg-main hover:border-line-strong'
                        )}
                      >
                        <span className="text-[12.5px] font-semibold text-ink">{opt.title}</span>
                        <span className="mt-0.5 text-[11.5px] text-ink-muted">{opt.desc}</span>
                      </button>
                    ))}
                  </div>
                </div>

                <label className="flex cursor-pointer items-center gap-2 text-[12.5px] text-ink-secondary">
                  <input
                    type="checkbox"
                    checked={autoDailySummary}
                    onChange={(e) => setAutoDailySummary(e.target.checked)}
                    className="accent-accent-600"
                  />
                  每日首次启动时自动压缩生成前一日日记总结
                </label>

                <div className="flex justify-end">
                  <button
                    type="button"
                    onClick={async () => {
                      await updateAppSettings({
                        memory: {
                          ...settings.memory,
                          manualObserverMode,
                          autoDailySummary
                        }
                      })
                      pushToast({ tone: 'success', title: '记忆采集设置已保存' })
                    }}
                    className="press inline-flex items-center gap-1.5 rounded-xl bg-accent-600 px-4 py-1.5 text-[12.5px] font-medium text-accent-fg hover:bg-accent-700"
                  >
                    <Save className="size-3.5" />
                    保存记忆设置
                  </button>
                </div>
              </div>

              {/* Theme Switcher */}
              <div className="space-y-3 rounded-2xl border border-line bg-surface p-5 shadow-card">
                <h3 className="text-[13.5px] font-semibold text-ink">界面主题（macOS 石墨瓷白）</h3>
                <div className="grid grid-cols-3 gap-2.5">
                  {(
                    [
                      { id: 'light', label: '浅色瓷白（默认）', icon: Sun },
                      { id: 'dark', label: '深色石墨', icon: Moon },
                      { id: 'system', label: '跟随系统', icon: Palette }
                    ] as Array<{ id: ThemeMode; label: string; icon: typeof Moon }>
                  ).map((item) => {
                    const Icon = item.icon
                    const active = settings.theme === item.id
                    return (
                      <button
                        key={item.id}
                        type="button"
                        onClick={() => void setTheme(item.id)}
                        className={cn(
                          'press flex items-center justify-center gap-2 rounded-xl border px-3 py-2.5 text-[12.5px] font-medium transition-colors',
                          active
                            ? 'border-accent-500 bg-accent-50 text-accent-700 shadow-soft'
                            : 'border-line bg-main text-ink-secondary hover:border-line-strong hover:text-ink'
                        )}
                      >
                        <Icon
                          className={cn('size-4', active ? 'text-accent-500' : 'text-ink-muted')}
                        />
                        <span>{item.label}</span>
                      </button>
                    )
                  })}
                </div>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  )
}
