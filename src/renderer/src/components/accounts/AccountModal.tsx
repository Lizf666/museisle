import { useEffect, useMemo, useState } from 'react'
import {
  AlertTriangle,
  Fingerprint,
  Globe,
  Lock,
  Mic,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  Users,
  X
} from 'lucide-react'
import {
  clampRealChromeDeviceMemory,
  DEFAULT_CHROME_MAJOR,
  formatShortWebglRenderer,
  inferDeviceOsFromFingerprint,
  MACOS_DEVICE_PRESETS,
  resolveEffectiveScreenMetrics,
  resolveEffectiveWebglProfile,
  resolveHostDefaultDeviceOs,
  WINDOWS_DEVICE_PRESETS
} from '@shared/deviceProfiles'
import {
  DEFAULT_GEO_COUNTRY,
  FALLBACK_GEO_PROFILE,
  GEO_REGION_PRESETS,
  inferRegionCodeFromTimezone,
  lookupGeoProfileForCountry
} from '@shared/geoProfiles'
import {
  clampMaxAccountsPerProxy,
  DEFAULT_PROXY_POOL_ID,
  getSlotAssignedAccountIds,
  getSlotIpUsage,
  normalizeSlotPoolId,
  pickBestSlotInPool
} from '@shared/proxyPool'
import {
  SITE_PROVIDER_IDS,
  SITE_PROVIDERS,
  getSiteProviderSpec,
  providerEnforcesCnLeakBlock,
  resolveAccountProvider
} from '@shared/siteProviders'
import type {
  AccountProvider,
  AccountVisibility,
  DeviceOsFamily,
  DeviceOsPreference,
  FingerprintGeoMode,
  MicrophoneAccess,
  MuseAccount,
  ProxySlot
} from '@shared/types'
import { ProviderIcon } from '@/components/common/BrandIcons'
import { cn } from '@/lib/cn'
import { getMuseIsleApi } from '@/lib/ipcClient'
import { useAppStore } from '@/store/useAppStore'

const POOL_OPTION_PREFIX = 'pool:'

const ROLE_NOTE_EXAMPLES = [
  '负责代码审查、架构拆解与边界条件核查',
  '负责论文检索、技术资料调研与竞品分析',
  '负责文案润色、文档撰写与周报总结',
  '个人日常私事与独立实验（不参与协作）'
]

const QUICK_APAC_REGIONS: ReadonlyArray<{ code: string; name: string }> = [
  { code: 'HK', name: '香港 HK' },
  { code: 'JP', name: '日本 JP' },
  { code: 'SG', name: '新加坡 SG' },
  { code: 'TW', name: '台湾 TW' }
]

const APAC_PRESETS = GEO_REGION_PRESETS.filter((preset) => preset.group === 'apac')
const GLOBAL_PRESETS = GEO_REGION_PRESETS.filter((preset) => preset.group === 'global')

function formatProxyOption(
  slot: ProxySlot,
  maxPerProxy: number,
  ipUsageCount: number,
  currentAccountId?: string
): string {
  const country = slot.lastCountry?.trim().toUpperCase()
  const protoTag = slot.coreManaged && slot.protocol ? `[${slot.protocol.toUpperCase()}] ` : ''
  const cnTag =
    slot.lastCnLeakStatus === 'cn_leaked'
      ? ' [⚠️送中]'
      : slot.lastCnLeakStatus === 'clean' && slot.lastIgCountryCode
        ? country && slot.lastIgCountryCode !== country
          ? ` [IG:${slot.lastIgCountryCode}≠${country}]`
          : ` [IG:${slot.lastIgCountryCode}]`
        : ''
  const failedTag = slot.lastError ? ' [⚠️上次连接失败]' : ''
  const region = country ? `[${country}] ` : ''
  const latency = slot.lastLatencyMs ? ` · ${Math.round(slot.lastLatencyMs)}ms` : ''
  const name = slot.label
    ? `${slot.label} (${slot.host}:${slot.port})`
    : `${slot.scheme}://${slot.host}:${slot.port}`
  const assignedIds = getSlotAssignedAccountIds(slot)
  const isCurrent = Boolean(currentAccountId && assignedIds.includes(currentAccountId))
  const effectiveCount = Math.max(assignedIds.length, ipUsageCount)
  let capacityTag = ''
  if (maxPerProxy === 0) {
    if (isCurrent) {
      capacityTag =
        effectiveCount > 1
          ? ` [当前 · 共 ${effectiveCount} 个号用此 IP]`
          : ' [当前 · 1 个号用此 IP]'
    } else if (effectiveCount === 0) {
      capacityTag = ' [空闲 · 0 个号用此 IP]'
    } else {
      capacityTag = ` [当前 ${effectiveCount} 个号用此 IP]`
    }
  } else if (maxPerProxy > 1) {
    if (isCurrent) {
      capacityTag = ` [当前 · ${assignedIds.length}/${maxPerProxy} 号]`
    } else if (assignedIds.length === 0) {
      capacityTag = ` [空闲 0/${maxPerProxy}]`
    } else {
      capacityTag = ` [共享 ${assignedIds.length}/${maxPerProxy} 号]`
    }
  } else if (isCurrent) {
    capacityTag = ' [当前]'
  }
  return `${protoTag}${region}${name}${latency}${failedTag}${cnTag}${capacityTag}`
}

function getAccountProxySelection(account: MuseAccount): string {
  if (account.proxyPoolId) return `${POOL_OPTION_PREFIX}${account.proxyPoolId}`
  return account.proxySlotId ?? 'none'
}

export function AccountModal() {
  const accountModal = useAppStore((s) => s.accountModal)
  const closeAccountModal = useAppStore((s) => s.closeAccountModal)
  const accounts = useAppStore((s) => s.accounts)
  const proxies = useAppStore((s) => s.proxies)
  const proxyPools = useAppStore((s) => s.proxyPools)
  const runtimeStatus = useAppStore((s) => s.runtimeStatus)
  const settings = useAppStore((s) => s.settings)
  const createAccount = useAppStore((s) => s.createAccount)
  const updateAccount = useAppStore((s) => s.updateAccount)
  const openSettings = useAppStore((s) => s.openSettings)
  const pushToast = useAppStore((s) => s.pushToast)

  const maxAccountsPerProxy = clampMaxAccountsPerProxy(settings.isolation.maxAccountsPerProxy)

  const editingAccount = useMemo(
    () =>
      accountModal.mode === 'edit' && accountModal.accountId
        ? (accounts.find((a) => a.id === accountModal.accountId) ?? null)
        : null,
    [accountModal, accounts]
  )
  const editingAccountId = editingAccount?.id

  const ipUsageBySlotId = useMemo(() => {
    const map = new Map<string, ReturnType<typeof getSlotIpUsage>>()
    for (const slot of proxies) {
      map.set(slot.id, getSlotIpUsage(slot, accounts, proxies, runtimeStatus?.accounts))
    }
    return map
  }, [proxies, accounts, runtimeStatus?.accounts])

  const availableSlots = useMemo(() => {
    const filtered = proxies.filter((slot) => {
      if (slot.status === 'quarantined') return false
      if (editingAccount && slot.id === editingAccount.proxySlotId) return true
      if (slot.status === 'error') return false
      if (maxAccountsPerProxy === 0) return true
      const assignedIds = getSlotAssignedAccountIds(slot)
      return assignedIds.length < maxAccountsPerProxy
    })
    const cnRank = (status?: ProxySlot['lastCnLeakStatus']) =>
      status === 'clean' ? 0 : status === 'cn_leaked' ? 2 : 1
    return [...filtered].sort((a, b) => {
      const aIsCurrent = editingAccount?.proxySlotId === a.id ? 0 : 1
      const bIsCurrent = editingAccount?.proxySlotId === b.id ? 0 : 1
      if (aIsCurrent !== bIsCurrent) return aIsCurrent - bIsCurrent
      const failedDiff = Number(Boolean(a.lastError)) - Number(Boolean(b.lastError))
      if (failedDiff !== 0) return failedDiff
      const aCn = cnRank(a.lastCnLeakStatus)
      const bCn = cnRank(b.lastCnLeakStatus)
      if (aCn !== bCn) return aCn - bCn
      const aCount = ipUsageBySlotId.get(a.id)?.count ?? getSlotAssignedAccountIds(a).length
      const bCount = ipUsageBySlotId.get(b.id)?.count ?? getSlotAssignedAccountIds(b).length
      if (aCount !== bCount) return aCount - bCount
      return a.createdAt - b.createdAt
    })
  }, [proxies, editingAccount, maxAccountsPerProxy, ipUsageBySlotId])

  const groupedSlotsByPool = useMemo(() => {
    const poolOrder =
      proxyPools.length > 0
        ? proxyPools
        : [
            {
              id: DEFAULT_PROXY_POOL_ID,
              name: '默认代理池',
              autoFailover: false,
              createdAt: 0,
              updatedAt: 0
            }
          ]
    const byPool = new Map<string, ProxySlot[]>()
    for (const slot of availableSlots) {
      const pid = normalizeSlotPoolId(slot.poolId)
      const list = byPool.get(pid) ?? []
      list.push(slot)
      byPool.set(pid, list)
    }
    return poolOrder
      .map((pool) => ({
        pool,
        slots: byPool.get(pool.id) ?? []
      }))
      .filter((group) => group.slots.length > 0)
  }, [proxyPools, availableSlots])

  const poolStatsById = useMemo(() => {
    const map = new Map<string, { healthy: number; clean: number; failed: number }>()
    for (const slot of proxies) {
      if (slot.status === 'quarantined' || slot.status === 'error') continue
      const pid = normalizeSlotPoolId(slot.poolId)
      const cur = map.get(pid) ?? { healthy: 0, clean: 0, failed: 0 }
      if (slot.lastError) {
        cur.failed += 1
      } else {
        cur.healthy += 1
        if (slot.lastCnLeakStatus === 'clean') cur.clean += 1
      }
      map.set(pid, cur)
    }
    return map
  }, [proxies])

  const hostDefaultOs: DeviceOsFamily = resolveHostDefaultDeviceOs(
    getMuseIsleApi()?.platform ??
      (typeof navigator !== 'undefined' ? navigator.platform : undefined)
  )

  const [provider, setProvider] = useState<AccountProvider>('muse')
  const [name, setName] = useState('')
  const [roleNote, setRoleNote] = useState('')
  const [visibility, setVisibility] = useState<AccountVisibility>('team')
  /** `null` until the user picks something, so the form keeps following the account's live binding. */
  const [chosenProxySelection, setChosenProxySelection] = useState<string | null>(null)
  const [autoFailoverOverride, setAutoFailoverOverride] = useState<boolean | null>(null)
  const [strictProxyOnly, setStrictProxyOnly] = useState(true)
  const [pinned, setPinned] = useState(false)
  const [geoMode, setGeoMode] = useState<FingerprintGeoMode>('auto_proxy')
  const [regionCode, setRegionCode] = useState<string>(DEFAULT_GEO_COUNTRY)
  const [deviceOs, setDeviceOs] = useState<DeviceOsPreference>('auto')
  const [pendingRegenOs, setPendingRegenOs] = useState<DeviceOsFamily | null>(null)
  const [clearBrowserData, setClearBrowserData] = useState(false)
  const [microphoneAccess, setMicrophoneAccess] = useState<MicrophoneAccess | null>(null)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!accountModal.open) return
    setError(null)
    setSubmitting(false)
    setPendingRegenOs(null)
    setClearBrowserData(false)
    setChosenProxySelection(null)

    if (editingAccount) {
      const resolvedProvider = resolveAccountProvider(editingAccount)
      setProvider(resolvedProvider)
      setName(editingAccount.name)
      setRoleNote(editingAccount.roleNote)
      setVisibility(
        SITE_PROVIDERS[resolvedProvider].supportsTeamMode ? editingAccount.visibility : 'standalone'
      )
      setAutoFailoverOverride(
        editingAccount.autoFailoverInPool !== undefined
          ? Boolean(editingAccount.autoFailoverInPool)
          : null
      )
      setStrictProxyOnly(editingAccount.strictProxyOnly)
      setPinned(editingAccount.pinned)
      setGeoMode(editingAccount.fingerprint.geoMode ?? 'auto_proxy')
      setRegionCode(
        editingAccount.fingerprint.regionCode ??
          inferRegionCodeFromTimezone(editingAccount.fingerprint.timezone) ??
          editingAccount.lastVerifiedCountry?.trim().toUpperCase() ??
          DEFAULT_GEO_COUNTRY
      )
      setDeviceOs(inferDeviceOsFromFingerprint(editingAccount.fingerprint))
      setMicrophoneAccess(editingAccount.microphoneAccess ?? null)
    } else {
      const initialProvider = resolveAccountProvider(accountModal.defaultProvider)
      const spec = SITE_PROVIDERS[initialProvider]
      setProvider(initialProvider)
      setName('')
      setRoleNote('')
      setVisibility(
        spec.supportsTeamMode ? (accountModal.defaultVisibility ?? 'team') : 'standalone'
      )
      setAutoFailoverOverride(null)
      setStrictProxyOnly(true)
      setPinned(false)
      setGeoMode('auto_proxy')
      setRegionCode(DEFAULT_GEO_COUNTRY)
      setDeviceOs('auto')
      setMicrophoneAccess(null)
    }
    // Fill the form once per opening. Depending on the account object would wipe what the user is typing
    // whenever a background update (IP check, avatar sync, failover) replaces it.
  }, [accountModal, editingAccountId])

  useEffect(() => {
    if (!accountModal.open) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') closeAccountModal()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [accountModal.open, closeAccountModal])

  if (!accountModal.open) return null

  const effectiveProvider: AccountProvider = editingAccount
    ? resolveAccountProvider(editingAccount)
    : provider
  const providerSpec = getSiteProviderSpec(effectiveProvider)
  const supportsTeamMode = providerSpec.supportsTeamMode
  const enforceCnLeak = providerEnforcesCnLeakBlock(effectiveProvider)
  const effectiveVisibility: AccountVisibility = supportsTeamMode ? visibility : 'standalone'

  const proxySelection =
    chosenProxySelection ??
    (editingAccount
      ? getAccountProxySelection(editingAccount)
      : availableSlots.length > 0
        ? 'auto'
        : 'none')
  const isPoolBindingSelection = proxySelection.startsWith(POOL_OPTION_PREFIX)
  const selectedPoolIdForBinding = isPoolBindingSelection
    ? proxySelection.slice(POOL_OPTION_PREFIX.length)
    : null

  const resolvedProxySlotId = (): string | null => {
    if (proxySelection === 'none' || isPoolBindingSelection) return null
    if (proxySelection === 'auto') {
      return availableSlots[0]?.id ?? null
    }
    return proxySelection
  }

  const effectiveSlotId = isPoolBindingSelection
    ? editingAccount && editingAccount.proxyPoolId === selectedPoolIdForBinding
      ? editingAccount.proxySlotId
      : (pickBestSlotInPool(proxies, selectedPoolIdForBinding!, {
          excludeCnLeaked: Boolean(enforceCnLeak && settings.isolation.blockCnLeakedProxy),
          maxAccountsPerProxy,
          forAccountId: editingAccount?.id
        })?.id ?? null)
    : resolvedProxySlotId()
  const selectedSlot = effectiveSlotId
    ? (proxies.find((slot) => slot.id === effectiveSlotId) ?? null)
    : null
  const effectivePoolIdForPolicy =
    selectedPoolIdForBinding ?? (selectedSlot ? normalizeSlotPoolId(selectedSlot.poolId) : null)
  const effectivePoolObj = effectivePoolIdForPolicy
    ? (proxyPools.find((p) => p.id === effectivePoolIdForPolicy) ?? null)
    : null
  const effectiveAutoFailoverChecked =
    autoFailoverOverride !== null ? autoFailoverOverride : Boolean(effectivePoolObj?.autoFailover)
  const selectedSlotUsage = selectedSlot ? ipUsageBySlotId.get(selectedSlot.id) : undefined
  const selectedSlotPeerNames = selectedSlotUsage
    ? selectedSlotUsage.accountNames.filter(
        (_, idx) => selectedSlotUsage.accountIds[idx] !== editingAccount?.id
      )
    : []
  const selectedSlotOtherCount = selectedSlotPeerNames.length
  const detectedProxyCountry =
    selectedSlot?.lastCountry ??
    (editingAccount && effectiveSlotId === editingAccount.proxySlotId
      ? editingAccount.lastVerifiedCountry
      : undefined)
  const detectedProxyGeo = lookupGeoProfileForCountry(detectedProxyCountry)
  const lockedGeoPreset = lookupGeoProfileForCountry(regionCode) ?? {
    regionCode: DEFAULT_GEO_COUNTRY,
    ...FALLBACK_GEO_PROFILE
  }

  const previewGeo =
    geoMode === 'locked'
      ? {
          regionCode: lockedGeoPreset.regionCode,
          timezone: lockedGeoPreset.timezone,
          locale: lockedGeoPreset.locale,
          badge: `已锁定 · ${lockedGeoPreset.regionCode}`
        }
      : detectedProxyGeo
        ? {
            regionCode: detectedProxyGeo.regionCode,
            timezone: detectedProxyGeo.timezone,
            locale: detectedProxyGeo.locale,
            badge: `跟随代理 · ${detectedProxyGeo.regionCode}`
          }
        : editingAccount
          ? {
              regionCode:
                editingAccount.fingerprint.regionCode ??
                inferRegionCodeFromTimezone(editingAccount.fingerprint.timezone) ??
                DEFAULT_GEO_COUNTRY,
              timezone: editingAccount.fingerprint.timezone,
              locale: editingAccount.fingerprint.locale,
              badge: '待代理验真后自动对齐'
            }
          : {
              regionCode: DEFAULT_GEO_COUNTRY,
              timezone: FALLBACK_GEO_PROFILE.timezone,
              locale: FALLBACK_GEO_PROFILE.locale,
              badge: '默认亚太 SG · 验真后自动对齐'
            }

  // Not a hook: this runs after the early return above.
  const editingDeviceSummary = (() => {
    if (!editingAccount) return null
    const fp = editingAccount.fingerprint
    const os = inferDeviceOsFromFingerprint(fp)
    const webgl = resolveEffectiveWebglProfile(fp)
    const screen = resolveEffectiveScreenMetrics(fp)
    const effectiveMem = clampRealChromeDeviceMemory(fp.deviceMemory)
    return {
      os,
      label:
        fp.deviceLabel ||
        (os === 'macos' ? 'macOS 设备' : 'Windows 旧版画像（已自动补齐显卡与屏幕）'),
      gpuShort: formatShortWebglRenderer(webgl.renderer),
      screenText: `${screen.width}×${screen.height} @${screen.devicePixelRatio}x`,
      hardwareText: `${fp.hardwareConcurrency}C / ${effectiveMem}GB`,
      isLegacyWindowsOnMac: hostDefaultOs === 'macos' && os === 'windows'
    }
  })()

  const willReloadGeo = Boolean(
    editingAccount &&
    (editingAccount.fingerprint.timezone !== previewGeo.timezone ||
      editingAccount.fingerprint.locale !== previewGeo.locale)
  )
  const willReloadView = Boolean(
    willReloadGeo || (editingAccount && (pendingRegenOs || clearBrowserData))
  )

  const handleSelectRegenOs = (nextOs: DeviceOsFamily | null) => {
    setPendingRegenOs(nextOs)
    if (nextOs && editingDeviceSummary && nextOs !== editingDeviceSummary.os) {
      // Cross-OS switch (e.g. Windows -> macOS): default ON to avoid stale OS-era cookie/UA clash.
      setClearBrowserData(true)
    } else {
      setClearBrowserData(false)
    }
  }

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    const trimmedName = name.trim()
    if (!trimmedName) {
      setError('请填写账号展示名称')
      return
    }

    const slotId = resolvedProxySlotId()
    const fingerprintPatch =
      geoMode === 'locked'
        ? {
            geoMode: 'locked' as const,
            regionCode: lockedGeoPreset.regionCode,
            timezone: lockedGeoPreset.timezone,
            locale: lockedGeoPreset.locale,
            acceptLanguage: lockedGeoPreset.acceptLanguage
          }
        : {
            geoMode: 'auto_proxy' as const
          }

    setSubmitting(true)
    setError(null)

    try {
      if (editingAccount) {
        await updateAccount(editingAccount.id, {
          name: trimmedName,
          roleNote: roleNote.trim(),
          visibility: effectiveVisibility,
          ...(isPoolBindingSelection
            ? {
                proxyPoolId: selectedPoolIdForBinding,
                autoFailoverInPool: autoFailoverOverride
              }
            : proxySelection === 'none'
              ? {
                  proxySlotId: null,
                  proxyPoolId: null,
                  autoFailoverInPool: null
                }
              : {
                  proxySlotId: slotId,
                  proxyPoolId: null,
                  autoFailoverInPool: autoFailoverOverride
                }),
          strictProxyOnly,
          pinned,
          fingerprint: fingerprintPatch,
          ...((editingAccount.microphoneAccess ?? null) !== microphoneAccess
            ? { microphoneAccess }
            : {}),
          ...(pendingRegenOs ? { regenerateDeviceFingerprint: pendingRegenOs } : {}),
          ...(clearBrowserData ? { clearBrowserData: true } : {})
        })
        const osLabel = pendingRegenOs === 'macos' ? 'macOS' : 'Windows'
        pushToast({
          tone: 'success',
          title:
            pendingRegenOs && clearBrowserData
              ? `已更新「${trimmedName}」，切为 ${osLabel} 画像并清空本地 Cookie / 缓存`
              : pendingRegenOs
                ? `已更新「${trimmedName}」并重生成 ${osLabel} 设备指纹`
                : clearBrowserData
                  ? `已更新「${trimmedName}」并清空本地 Cookie / 缓存`
                  : `已更新「${trimmedName}」`
        })
      } else {
        await createAccount({
          provider: effectiveProvider,
          name: trimmedName,
          roleNote: roleNote.trim(),
          visibility: effectiveVisibility,
          ...(isPoolBindingSelection
            ? {
                proxyPoolId: selectedPoolIdForBinding,
                ...(autoFailoverOverride !== null
                  ? { autoFailoverInPool: autoFailoverOverride }
                  : {})
              }
            : {
                proxySlotId: slotId,
                ...(proxySelection !== 'none' && autoFailoverOverride !== null
                  ? { autoFailoverInPool: autoFailoverOverride }
                  : {})
              }),
          strictProxyOnly,
          pinned,
          deviceOs,
          fingerprint: fingerprintPatch
        })
      }
      closeAccountModal()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/30 p-4 backdrop-blur-[3px] dark:bg-black/55"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) closeAccountModal()
      }}
    >
      <div className="animate-dialog-rise flex max-h-[88vh] w-full max-w-[540px] flex-col overflow-hidden rounded-2xl border border-line-strong bg-surface shadow-dialog">
        {/* Header */}
        <div className="flex items-center justify-between border-b border-line px-5 py-3.5">
          <div>
            <h2 className="text-[15px] font-semibold text-ink">
              {editingAccount
                ? `编辑 ${providerSpec.name} 账号与防连坐配置`
                : `添加 ${providerSpec.name} 独立账号`}
            </h2>
            <p className="mt-0.5 text-[12px] text-ink-muted">
              独立会话分区 ·{' '}
              {maxAccountsPerProxy === 0
                ? '多号共用 IP 不限上限（实时显示同 IP 号数）'
                : maxAccountsPerProxy === 1
                  ? '1:1 独占静态代理'
                  : `静态代理隔离（单代理最多 ${maxAccountsPerProxy} 账号）`}{' '}
              · 创建时冻结指纹画像
            </p>
          </div>
          <button
            type="button"
            onClick={closeAccountModal}
            className="press-icon grid size-7 place-items-center rounded-lg text-ink-muted hover:bg-hover hover:text-ink"
          >
            <X className="size-4" />
          </button>
        </div>

        {/* Form Body */}
        <form onSubmit={(e) => void handleSubmit(e)} className="flex min-h-0 flex-1 flex-col">
          <div className="space-y-4 overflow-y-auto px-5 py-4">
            {/* Platform Selector (create) or Locked Badge (edit) */}
            <div>
              <label className="mb-1.5 block text-[12.5px] font-medium text-ink">目标平台</label>
              {editingAccount ? (
                <div className="flex items-center justify-between gap-2 rounded-xl border border-line bg-sunken/70 px-3 py-2">
                  <div className="flex items-center gap-2">
                    <ProviderIcon provider={effectiveProvider} size={18} />
                    <div>
                      <div className="text-[12.5px] font-semibold text-ink">
                        {providerSpec.name}
                      </div>
                      <div className="font-mono text-[11px] text-ink-muted">
                        {providerSpec.displayHost}
                      </div>
                    </div>
                  </div>
                  <span className="rounded-md border border-line bg-surface px-2 py-0.5 text-[10.5px] text-ink-secondary">
                    {supportsTeamMode ? '支持协作 / 独立隔离' : '独立隔离 · 不挂载协作脚本'}
                  </span>
                </div>
              ) : (
                <div className="grid grid-cols-3 gap-2">
                  {SITE_PROVIDER_IDS.map((pid) => {
                    const spec = SITE_PROVIDERS[pid]
                    const active = effectiveProvider === pid
                    return (
                      <button
                        key={pid}
                        type="button"
                        onClick={() => {
                          setProvider(pid)
                          if (!spec.supportsTeamMode) {
                            setVisibility('standalone')
                          } else {
                            setVisibility(accountModal.defaultVisibility ?? 'team')
                          }
                        }}
                        className={cn(
                          'press flex flex-col items-start rounded-xl border px-2.5 py-2.5 text-left transition-colors',
                          active
                            ? 'border-accent-500 bg-accent-50/70'
                            : 'border-line bg-main hover:border-line-strong'
                        )}
                      >
                        <div className="flex w-full items-center justify-between gap-1">
                          <ProviderIcon provider={pid} size={18} />
                          <span
                            className={cn(
                              'rounded px-1.5 py-0.5 text-[9.5px] font-medium leading-none',
                              spec.supportsTeamMode
                                ? 'bg-accent-500/12 text-accent-600'
                                : 'bg-sunken text-ink-muted'
                            )}
                          >
                            {spec.supportsTeamMode ? '协作/隔离' : '纯隔离'}
                          </span>
                        </div>
                        <div className="mt-1.5 text-[12.5px] font-semibold text-ink">
                          {spec.name}
                        </div>
                        <div className="truncate font-mono text-[10.5px] text-ink-muted">
                          {spec.displayHost}
                        </div>
                      </button>
                    )
                  })}
                </div>
              )}
            </div>

            {/* Account Name */}
            <div>
              <label className="mb-1.5 block text-[12.5px] font-medium text-ink">
                账号名称 <span className="text-status-error-ink">*</span>
              </label>
              <input
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder={
                  effectiveProvider === 'hark'
                    ? '例如：Hark · 调研主号'
                    : effectiveProvider === 'heymomo'
                      ? '例如：Hey Momo · 日常号'
                      : '例如：Muse · 架构审查'
                }
                autoFocus
                className="w-full rounded-xl border border-line-strong bg-main px-3 py-2 text-[13px] text-ink placeholder:text-ink-faint focus:border-accent-500"
              />
            </div>

            {/* Manual Role Note */}
            <div>
              <div className="mb-1.5 flex items-center justify-between">
                <label className="text-[12.5px] font-medium text-ink">身份备注 (Role Note)</label>
                <span className="text-[11px] text-ink-muted">
                  {supportsTeamMode
                    ? '协调者选人与 MCP 路由的第一依据'
                    : '仅用于侧边栏与搜索辨识，不暴露给协作'}
                </span>
              </div>
              <textarea
                rows={2}
                value={roleNote}
                onChange={(e) => setRoleNote(e.target.value)}
                placeholder={
                  supportsTeamMode
                    ? '例如：负责代码审查与架构拆解、擅长 TypeScript / Rust 系统设计'
                    : `例如：${providerSpec.name} 主号 / 独立测试环境`
                }
                className="w-full resize-none rounded-xl border border-line-strong bg-main px-3 py-2 text-[13px] text-ink placeholder:text-ink-faint focus:border-accent-500"
              />
              {supportsTeamMode && (
                <div className="mt-1.5 flex flex-wrap gap-1">
                  {ROLE_NOTE_EXAMPLES.map((example) => (
                    <button
                      key={example}
                      type="button"
                      onClick={() => setRoleNote(example)}
                      className="rounded-md border border-line bg-sunken px-2 py-0.5 text-[11px] text-ink-secondary hover:border-line-strong hover:text-ink"
                    >
                      <Sparkles className="mr-1 inline size-2.5 text-accent-500" />
                      {example.slice(0, 14)}…
                    </button>
                  ))}
                </div>
              )}
            </div>

            {/* Visibility Mode Selector (Muse only; Hark / Hey Momo are strictly pure isolated standalone) */}
            <div>
              <label className="mb-1.5 block text-[12.5px] font-medium text-ink">
                协作可见性模式
              </label>
              {supportsTeamMode ? (
                <div className="grid grid-cols-2 gap-2.5">
                  <button
                    type="button"
                    onClick={() => setVisibility('team')}
                    className={cn(
                      'press flex flex-col items-start rounded-xl border p-3 text-left transition-colors',
                      visibility === 'team'
                        ? 'border-accent-500 bg-accent-50/70'
                        : 'border-line bg-main hover:border-line-strong'
                    )}
                  >
                    <div className="flex items-center gap-1.5 text-[13px] font-semibold text-ink">
                      <Users className="size-4 text-accent-500" />
                      <span>👥 协作团队（默认）</span>
                    </div>
                    <p className="mt-1 text-[11.5px] leading-4 text-ink-secondary">
                      可被内置协调者、协作群聊与本地 MCP 发现并按需派发任务。
                    </p>
                  </button>

                  <button
                    type="button"
                    onClick={() => setVisibility('standalone')}
                    className={cn(
                      'press flex flex-col items-start rounded-xl border p-3 text-left transition-colors',
                      visibility === 'standalone'
                        ? 'border-[var(--color-standalone-ink)] bg-[var(--color-standalone-bg)]'
                        : 'border-line bg-main hover:border-line-strong'
                    )}
                  >
                    <div className="flex items-center gap-1.5 text-[13px] font-semibold text-ink">
                      <Lock className="size-4 text-[var(--color-standalone-ink)]" />
                      <span>🔒 独立空间</span>
                    </div>
                    <p className="mt-1 text-[11.5px] leading-4 text-ink-secondary">
                      对协调者 / 群聊 / MCP / 日记彻底不可见，不挂载协作脚本。
                    </p>
                  </button>
                </div>
              ) : (
                <div className="flex items-start gap-2.5 rounded-xl border border-[var(--color-standalone-border)] bg-[var(--color-standalone-bg)] p-3">
                  <Lock className="mt-0.5 size-4 shrink-0 text-[var(--color-standalone-ink)]" />
                  <div className="min-w-0 flex-1">
                    <div className="text-[12.5px] font-semibold text-ink">
                      独立隔离空间（不挂载协作脚本）
                    </div>
                    <p className="mt-0.5 text-[11.5px] leading-4 text-ink-secondary">
                      {providerSpec.name} 账号复用与 Muse 完全一致的独立分区、专属代理桥接、TUN
                      绕过与设备指纹（送中拦截仅对 Muse
                      生效）；不挂载协作预加载与适配器脚本，对协调者、协作群聊、记忆与本地 MCP
                      完全不可见。
                    </p>
                  </div>
                </div>
              )}
            </div>

            {/* Proxy Pool Selector */}
            <div className="rounded-xl border border-line bg-main p-3.5">
              <div className="mb-2 flex items-center justify-between">
                <label className="flex items-center gap-1.5 text-[12.5px] font-medium text-ink">
                  <ShieldCheck className="size-4 text-status-online-ink" />
                  {maxAccountsPerProxy === 0
                    ? '代理节点选择（同 IP 不限号数）'
                    : maxAccountsPerProxy === 1
                      ? '1:1 独占静态代理槽位'
                      : `静态代理槽位（单代理最多 ${maxAccountsPerProxy} 号复用）`}
                </label>
                <button
                  type="button"
                  onClick={() => {
                    closeAccountModal()
                    openSettings('proxies')
                  }}
                  className="text-[11.5px] font-medium text-accent-500 hover:underline"
                >
                  管理代理池 ({availableSlots.length} 可选)
                </button>
              </div>

              <select
                value={proxySelection}
                onChange={(e) => setChosenProxySelection(e.target.value)}
                className="w-full rounded-lg border border-line-strong bg-surface px-3 py-2 text-[12.5px] text-ink"
              >
                {!editingAccount && availableSlots.length > 0 && (
                  <option value="auto">
                    自动分配最优代理槽位（推荐 · 首选{' '}
                    {formatProxyOption(
                      availableSlots[0]!,
                      maxAccountsPerProxy,
                      ipUsageBySlotId.get(availableSlots[0]!.id)?.count ?? 0
                    )}
                    ）
                  </option>
                )}
                <option value="none">暂不绑定代理（仅限测试或稍后绑定）</option>

                {proxyPools.length > 0 && (
                  <optgroup label="按代理池绑定（从该池内自动择优分配）">
                    {proxyPools.map((pool) => {
                      const st = poolStatsById.get(pool.id) ?? { healthy: 0, clean: 0, failed: 0 }
                      return (
                        <option
                          key={`${POOL_OPTION_PREFIX}${pool.id}`}
                          value={`${POOL_OPTION_PREFIX}${pool.id}`}
                        >
                          [代理池] {pool.name}（{st.healthy} 可用
                          {st.clean > 0 ? ` · ${st.clean} 未送中` : ''}
                          {st.failed > 0 ? ` · ${st.failed} 连接失败` : ''}
                          {pool.autoFailover ? ' · 池自动切换已开' : ''}）
                        </option>
                      )
                    })}
                  </optgroup>
                )}

                {groupedSlotsByPool.map(({ pool, slots }) => (
                  <optgroup key={pool.id} label={`代理池：${pool.name}（${slots.length} 节点）`}>
                    {slots.map((slot) => (
                      <option key={slot.id} value={slot.id}>
                        {formatProxyOption(
                          slot,
                          maxAccountsPerProxy,
                          ipUsageBySlotId.get(slot.id)?.count ?? 0,
                          editingAccount?.id
                        )}
                      </option>
                    ))}
                  </optgroup>
                ))}
              </select>

              {isPoolBindingSelection && (
                <div className="mt-2 rounded-lg border border-accent-500/25 bg-accent-50/50 px-2.5 py-1.5 text-[11px] leading-4 text-ink-secondary">
                  已按代理池「{effectivePoolObj?.name ?? selectedPoolIdForBinding}」绑定
                  {selectedSlot
                    ? `，当前池内选用节点：${selectedSlot.label || `${selectedSlot.host}:${selectedSlot.port}`}`
                    : enforceCnLeak
                      ? '（启动时将自动从池内挑选最优未送中节点）'
                      : '（启动时将自动从池内挑选最优可用节点）'}
                  。
                </div>
              )}

              {selectedSlotOtherCount > 0 && (
                <div className="mt-2 rounded-lg border border-line bg-sunken/70 px-2.5 py-1.5 text-[11px] leading-4 text-ink-secondary">
                  当前已有 {selectedSlotOtherCount} 个其他账号使用该 IP（
                  {selectedSlotPeerNames.join('、')}）
                  {maxAccountsPerProxy > 0 ? `，上限 ${maxAccountsPerProxy} 个` : '，已不限号数'}
                  。各账号 Cookie /
                  存储与浏览器指纹完全隔离；若该代理被熔断隔离，同代理账号将同步断网保护。
                </div>
              )}

              {proxySelection !== 'none' && effectivePoolObj && (
                <div className="mt-3 flex items-start justify-between gap-3">
                  <label className="flex cursor-pointer items-start gap-2 text-[12px] text-ink-secondary">
                    <input
                      type="checkbox"
                      checked={effectiveAutoFailoverChecked}
                      onChange={(e) => setAutoFailoverOverride(e.target.checked)}
                      className="mt-0.5 accent-accent-600"
                    />
                    <span>
                      <strong className="font-medium text-ink">
                        {enforceCnLeak
                          ? '节点不可用或送中时，自动切换同池下一个未送中节点（可选）'
                          : '节点不可用时，自动切换同池下一个可用节点（可选）'}
                      </strong>
                      <span className="block text-[11px] text-ink-muted">
                        {autoFailoverOverride === null
                          ? effectivePoolObj.autoFailover
                            ? `当前继承自代理池「${effectivePoolObj.name}」（已开启）；池内无可用${enforceCnLeak ? '未送中' : ''}节点时仍严格 Fail-Closed 断网。`
                            : `当前继承自代理池「${effectivePoolObj.name}」（默认关闭）；勾选可单独为此账号启用，无备用${enforceCnLeak ? '未送中' : ''}节点时仍严格断网。`
                          : `已为此账号单独设为「${autoFailoverOverride ? '开启' : '关闭'}」；仅在代理池「${effectivePoolObj.name}」内切换${enforceCnLeak ? '未送中' : '可用'}节点，无可用节点时仍严格断网。`}
                      </span>
                    </span>
                  </label>
                </div>
              )}

              <div className="mt-3 flex items-start justify-between gap-3">
                <label className="flex cursor-pointer items-start gap-2 text-[12px] text-ink-secondary">
                  <input
                    type="checkbox"
                    checked={strictProxyOnly}
                    onChange={(e) => setStrictProxyOnly(e.target.checked)}
                    className="mt-0.5 accent-accent-600"
                  />
                  <span>
                    <strong className="font-medium text-ink">严格防连坐模式 (Fail-Closed)</strong>
                    <span className="block text-[11px] text-ink-muted">
                      未绑定或代理失效时强断网，绝不回退本机直连暴露真实 IP。
                    </span>
                  </span>
                </label>
              </div>

              {!strictProxyOnly && (
                <div className="mt-2.5 flex items-start gap-2 rounded-lg border border-status-error/30 bg-status-error/10 px-2.5 py-2 text-[11.5px] text-status-error-ink">
                  <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
                  <span>
                    高风险警告：关闭严格防连坐模式后，无代理账号将直连本机网络，多号共用本机 IP
                    极易触发平台连坐风控！（按代理池绑定的账号除外：池内无可用节点时仍会断网）
                  </span>
                </div>
              )}

              <label className="mt-3 flex cursor-pointer items-center gap-2 text-[12px] text-ink-secondary">
                <input
                  type="checkbox"
                  checked={pinned}
                  onChange={(e) => setPinned(e.target.checked)}
                  className="accent-accent-600"
                />
                <span>创建后置顶常驻热保活 (Pin)，切号永不休眠重载</span>
              </label>
            </div>

            {/* Fingerprint Geo Alignment & Preview */}
            <div className="rounded-xl border border-line bg-sunken/60 p-3.5">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 text-[12.5px] font-medium text-ink">
                  <Fingerprint className="size-3.5 text-accent-500" />
                  <span>指纹地区策略与画像预览</span>
                </div>
                <span className="rounded-full border border-line bg-surface px-2 py-0.5 text-[10.5px] font-medium text-ink-secondary">
                  {previewGeo.badge}
                </span>
              </div>

              {/* Geo Alignment Mode Toggle */}
              <div className="mt-2.5 grid grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={() => setGeoMode('auto_proxy')}
                  className={cn(
                    'press flex items-start gap-2 rounded-lg border px-2.5 py-2 text-left transition-colors',
                    geoMode === 'auto_proxy'
                      ? 'border-accent-500 bg-accent-50/70'
                      : 'border-line bg-surface hover:border-line-strong'
                  )}
                >
                  <RefreshCw className="mt-0.5 size-3.5 shrink-0 text-accent-500" />
                  <div>
                    <div className="text-[12px] font-semibold text-ink">自动跟随代理（推荐）</div>
                    <div className="mt-0.5 text-[10.5px] leading-3.5 text-ink-muted">
                      随代理出口国家自动对齐时区与语言
                    </div>
                  </div>
                </button>

                <button
                  type="button"
                  onClick={() => setGeoMode('locked')}
                  className={cn(
                    'press flex items-start gap-2 rounded-lg border px-2.5 py-2 text-left transition-colors',
                    geoMode === 'locked'
                      ? 'border-accent-500 bg-accent-50/70'
                      : 'border-line bg-surface hover:border-line-strong'
                  )}
                >
                  <Lock className="mt-0.5 size-3.5 shrink-0 text-accent-500" />
                  <div>
                    <div className="text-[12px] font-semibold text-ink">锁定指定地区</div>
                    <div className="mt-0.5 text-[10.5px] leading-3.5 text-ink-muted">
                      固定时区与语言，不随代理切换改动
                    </div>
                  </div>
                </button>
              </div>

              {/* Locked Region Selector (APAC quick picks + full list) */}
              {geoMode === 'locked' && (
                <div className="mt-2.5 space-y-2">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="inline-flex items-center gap-1 text-[11px] text-ink-muted">
                      <Globe className="size-3" />
                      亚太常用:
                    </span>
                    {QUICK_APAC_REGIONS.map((item) => (
                      <button
                        key={item.code}
                        type="button"
                        onClick={() => setRegionCode(item.code)}
                        className={cn(
                          'rounded-md border px-2 py-0.5 text-[11px] font-medium transition-colors',
                          regionCode === item.code
                            ? 'border-accent-500 bg-accent-600 text-accent-fg'
                            : 'border-line bg-surface text-ink-secondary hover:border-line-strong hover:text-ink'
                        )}
                      >
                        {item.name}
                      </button>
                    ))}
                  </div>

                  <select
                    value={regionCode}
                    onChange={(e) => setRegionCode(e.target.value)}
                    className="w-full rounded-lg border border-line-strong bg-surface px-3 py-1.5 text-[12px] text-ink"
                  >
                    <optgroup label="亚太地区 (APAC)">
                      {APAC_PRESETS.map((preset) => (
                        <option key={preset.code} value={preset.code}>
                          {preset.label}
                        </option>
                      ))}
                    </optgroup>
                    <optgroup label="欧美及其他">
                      {GLOBAL_PRESETS.map((preset) => (
                        <option key={preset.code} value={preset.code}>
                          {preset.label}
                        </option>
                      ))}
                    </optgroup>
                  </select>
                </div>
              )}

              {/* Device OS selection (create mode) */}
              {!editingAccount && (
                <div className="mt-3 border-t border-line/70 pt-2.5">
                  <div className="mb-1.5 flex items-center justify-between gap-2 text-[11.5px] font-medium text-ink">
                    <span>设备系统画像</span>
                    <span className="text-[10.5px] font-normal text-ink-muted">
                      自动避开已有账号，macOS {MACOS_DEVICE_PRESETS.length} 套 / Windows{' '}
                      {WINDOWS_DEVICE_PRESETS.length} 套
                    </span>
                  </div>
                  <div className="grid grid-cols-3 gap-1.5">
                    {(
                      [
                        {
                          value: 'auto' as const,
                          label: `跟随本机 (${hostDefaultOs === 'macos' ? 'macOS' : 'Win'})`
                        },
                        { value: 'macos' as const, label: 'macOS' },
                        { value: 'windows' as const, label: 'Windows' }
                      ] as const
                    ).map((opt) => (
                      <button
                        key={opt.value}
                        type="button"
                        onClick={() => setDeviceOs(opt.value)}
                        className={cn(
                          'press rounded-lg border px-2 py-1.5 text-[11.5px] font-medium transition-colors',
                          deviceOs === opt.value
                            ? 'border-accent-500 bg-accent-50/70 text-ink'
                            : 'border-line bg-surface text-ink-secondary hover:border-line-strong hover:text-ink'
                        )}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {/* Effective Fingerprint Summary */}
              <div className="mt-2.5 grid grid-cols-2 gap-x-3 gap-y-1 font-mono text-[11px] text-ink-secondary">
                <div className="truncate">时区: {previewGeo.timezone}</div>
                <div className="truncate">语言: {previewGeo.locale}</div>
                {editingAccount && editingDeviceSummary ? (
                  <>
                    <div className="truncate" title={editingDeviceSummary.label}>
                      设备: {editingDeviceSummary.label}
                    </div>
                    <div className="truncate" title={editingDeviceSummary.gpuShort}>
                      显卡: {editingDeviceSummary.gpuShort}
                    </div>
                    <div className="truncate">屏幕: {editingDeviceSummary.screenText}</div>
                    <div className="truncate">硬件: {editingDeviceSummary.hardwareText}</div>
                    <div className="truncate">
                      Seed: {editingAccount.fingerprint.profileSeed.slice(0, 12)}
                    </div>
                    <div className="truncate">
                      平台:{' '}
                      {editingDeviceSummary.os === 'macos'
                        ? editingAccount.fingerprint.userAgentMetadata.architecture === 'x86'
                          ? 'macOS (Intel)'
                          : 'macOS (ARM)'
                        : 'Windows (x64)'}
                    </div>
                    <div
                      className="col-span-2 truncate text-ink-muted"
                      title={editingAccount.fingerprint.userAgent}
                    >
                      UA: {editingAccount.fingerprint.userAgent}
                    </div>
                  </>
                ) : (
                  <div className="col-span-2 font-sans text-[11px] leading-4 text-ink-muted">
                    创建时自动冻结 Profile Seed、Chrome {DEFAULT_CHROME_MAJOR} UA、WebGL
                    显卡、屏幕参数与 Canvas/Audio 微扰，时区与语言按上方地区策略生效。
                  </div>
                )}
              </div>

              {/* Optional manual device fingerprint switch / regeneration (edit mode only) */}
              {editingAccount && editingDeviceSummary && (
                <div className="mt-3 space-y-2 border-t border-line/70 pt-2.5">
                  {editingDeviceSummary.isLegacyWindowsOnMac && (
                    <div className="rounded-lg border border-line bg-surface/80 px-2.5 py-1.5 text-[11px] leading-4 text-ink-secondary">
                      旧号默认保留原 Windows UA（不断现有登录态），运行时已自动补齐匹配的 Windows
                      ANGLE 显卡、屏幕与 Canvas/Audio 微扰消除冲突。如确需切换为原生 macOS
                      设备画像，可在下方手动选择后保存。
                    </div>
                  )}
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-[11px] font-medium text-ink-secondary">
                      更换设备画像：
                    </span>
                    <button
                      type="button"
                      onClick={() => handleSelectRegenOs(null)}
                      className={cn(
                        'press rounded-md border px-2 py-0.5 text-[11px] font-medium transition-colors',
                        pendingRegenOs === null
                          ? 'border-accent-500 bg-accent-600 text-accent-fg'
                          : 'border-line bg-surface text-ink-secondary hover:border-line-strong hover:text-ink'
                      )}
                    >
                      保持当前不变
                    </button>
                    <button
                      type="button"
                      onClick={() => handleSelectRegenOs('macos')}
                      className={cn(
                        'press rounded-md border px-2 py-0.5 text-[11px] font-medium transition-colors',
                        pendingRegenOs === 'macos'
                          ? 'border-accent-500 bg-accent-600 text-accent-fg'
                          : 'border-line bg-surface text-ink-secondary hover:border-line-strong hover:text-ink'
                      )}
                    >
                      {editingDeviceSummary.os === 'macos' ? '重抽 macOS 画像' : '切为 macOS 画像'}
                    </button>
                    <button
                      type="button"
                      onClick={() => handleSelectRegenOs('windows')}
                      className={cn(
                        'press rounded-md border px-2 py-0.5 text-[11px] font-medium transition-colors',
                        pendingRegenOs === 'windows'
                          ? 'border-accent-500 bg-accent-600 text-accent-fg'
                          : 'border-line bg-surface text-ink-secondary hover:border-line-strong hover:text-ink'
                      )}
                    >
                      {editingDeviceSummary.os === 'windows'
                        ? '重抽 Windows 画像'
                        : '切为 Windows 画像'}
                    </button>
                  </div>

                  <label className="flex cursor-pointer items-start gap-2 rounded-lg border border-line bg-surface/80 px-2.5 py-2 text-[11.5px] leading-4 text-ink-secondary">
                    <input
                      type="checkbox"
                      checked={clearBrowserData}
                      onChange={(e) => setClearBrowserData(e.target.checked)}
                      className="mt-0.5 accent-accent-600"
                    />
                    <span>
                      <span className="font-medium text-ink">同时清空该账号本地 Cookie / 缓存</span>
                      <span className="block text-[10.5px] text-ink-muted">
                        清除旧系统残留的 Cookie、localStorage
                        与「一键登录」记录，保留账号名称、备注与代理绑定；Windows ↔ macOS
                        跨系统切换时默认勾选。
                      </span>
                    </span>
                  </label>
                </div>
              )}

              {willReloadView && (
                <div className="mt-2 text-[11px] text-accent-600">
                  {pendingRegenOs && clearBrowserData
                    ? `保存后将切换为新的 ${pendingRegenOs === 'macos' ? 'macOS' : 'Windows'} 设备指纹并清空该账号本地 Cookie / 缓存（下次打开为全新干净登录页，避免旧系统 Cookie 与新指纹冲突）。`
                    : pendingRegenOs
                      ? `保存后将重新生成 ${pendingRegenOs === 'macos' ? 'macOS' : 'Windows'} 设备指纹并重载该账号的隔离视图（保留现有 Cookie 分区；如跨系统切换，建议勾选上方清空 Cookie / 缓存）。`
                      : clearBrowserData
                        ? '保存后将清空该账号的本地 Cookie、localStorage 与缓存并关闭当前隔离视图（保留账号设置与代理绑定）。'
                        : '保存后将自动重载该账号的隔离视图，使新的时区与语言立即生效。'}
                </div>
              )}
            </div>

            {/* Per-Account Microphone Permission Control (edit mode) */}
            {editingAccount && (
              <div className="rounded-xl border border-line bg-main p-3.5">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 text-[12.5px] font-medium text-ink">
                    <Mic className="size-4 text-accent-500" />
                    <span>麦克风语音输入权限</span>
                  </div>
                  <span
                    className={cn(
                      'rounded-md border px-2 py-0.5 text-[11px] font-medium',
                      microphoneAccess === 'allowed'
                        ? 'border-status-online/30 bg-status-online/10 text-status-online-ink'
                        : microphoneAccess === 'blocked'
                          ? 'border-status-error/30 bg-status-error/10 text-status-error-ink'
                          : 'border-line bg-surface text-ink-secondary'
                    )}
                  >
                    {microphoneAccess === 'allowed'
                      ? '已允许'
                      : microphoneAccess === 'blocked'
                        ? '已拒绝'
                        : '首次申请时询问'}
                  </span>
                </div>

                <div className="mt-2.5 flex items-center justify-between gap-3 rounded-lg border border-line bg-surface/80 px-3 py-2">
                  <label className="flex cursor-pointer items-center gap-2 text-[12px] font-medium text-ink">
                    <input
                      type="checkbox"
                      checked={microphoneAccess === 'allowed'}
                      onChange={(e) =>
                        setMicrophoneAccess(e.target.checked ? 'allowed' : 'blocked')
                      }
                      className="accent-accent-600"
                    />
                    <span>允许该账号主页面使用麦克风</span>
                  </label>
                  {microphoneAccess !== null && (
                    <button
                      type="button"
                      onClick={() => setMicrophoneAccess(null)}
                      className="text-[11px] font-medium text-ink-secondary hover:text-ink hover:underline"
                    >
                      重置为下次询问
                    </button>
                  )}
                </div>

                <p className="mt-1.5 text-[11px] leading-4 text-ink-muted">
                  仅对 {providerSpec.name}{' '}
                  自身主页面的纯音频申请生效（关闭开关即刻收回权限）；摄像头、屏幕共享、定位、通知与读取剪贴板始终保持拒绝。
                </p>
              </div>
            )}

            {error && (
              <div className="rounded-lg border border-status-error/30 bg-status-error/10 px-3 py-2 text-[12px] text-status-error-ink">
                {error}
              </div>
            )}
          </div>

          {/* Footer */}
          <div className="flex items-center justify-end gap-2 border-t border-line px-5 py-3">
            <button
              type="button"
              onClick={closeAccountModal}
              className="press rounded-xl border border-line-strong px-3.5 py-1.5 text-[12.5px] font-medium text-ink-secondary hover:bg-hover hover:text-ink"
            >
              取消
            </button>
            <button
              type="submit"
              disabled={submitting}
              className="press rounded-xl bg-accent-600 px-4 py-1.5 text-[12.5px] font-medium text-accent-fg hover:bg-accent-700 disabled:opacity-60"
            >
              {submitting ? '保存中…' : editingAccount ? '保存更改' : '创建隔离账号'}
            </button>
          </div>
        </form>
      </div>
    </div>
  )
}
