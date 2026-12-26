/**
 * Pure form derivation, payload construction, and preview builders for AccountModal.
 *
 * Responsibility: compute geo/device previews, derive proxy/pool bindings, and build create/update payloads
 * Features: account creation and editing, proxy binding, fingerprint alignment
 * Depends on: deviceProfiles, geoProfiles, proxyPool, siteProviders, accountProxyOption
 */

import {
  clampRealChromeDeviceMemory,
  formatShortWebglRenderer,
  inferDeviceOsFromFingerprint,
  resolveEffectiveScreenMetrics,
  resolveEffectiveWebglProfile
} from '@shared/deviceProfiles'
import {
  DEFAULT_GEO_COUNTRY,
  FALLBACK_GEO_PROFILE,
  inferRegionCodeFromTimezone,
  lookupGeoProfileForCountry
} from '@shared/geoProfiles'
import { normalizeSlotPoolId, pickBestSlotInPool } from '@shared/proxyPool'
import { resolveAccountProvider, SITE_PROVIDERS } from '@shared/siteProviders'
import type {
  AccountProvider,
  AccountVisibility,
  CreateAccountInput,
  DeviceOsFamily,
  DeviceOsPreference,
  FingerprintGeoMode,
  MicrophoneAccess,
  MuseAccount,
  ProxyPool,
  ProxySlot,
  UpdateAccountInput
} from '@shared/types'
import {
  getAccountProxySelection,
  POOL_OPTION_PREFIX,
  type SlotIpUsage
} from './accountProxyOption'

export interface PreviewGeoInfo {
  regionCode: string
  timezone: string
  locale: string
  badge: string
}

export interface EditingDeviceSummary {
  os: DeviceOsFamily
  label: string
  gpuShort: string
  screenText: string
  hardwareText: string
  isLegacyWindowsOnMac: boolean
}

export interface BuildPayloadContext {
  trimmedName: string
  roleNote: string
  effectiveProvider: AccountProvider
  effectiveVisibility: AccountVisibility
  proxySelection: string
  isPoolBindingSelection: boolean
  selectedPoolIdForBinding: string | null
  resolvedSlotId: string | null
  autoFailoverOverride: boolean | null
  strictProxyOnly: boolean
  pinned: boolean
  deviceOs: DeviceOsPreference
  geoMode: FingerprintGeoMode
  regionCode: string
  microphoneAccess: MicrophoneAccess | null
  pendingRegenOs: DeviceOsFamily | null
  clearBrowserData: boolean
}

export function buildPreviewGeo(
  geoMode: FingerprintGeoMode,
  regionCode: string,
  detectedProxyCountry: string | undefined,
  editingAccount: MuseAccount | null
): PreviewGeoInfo {
  const lockedGeoPreset = lookupGeoProfileForCountry(regionCode) ?? {
    regionCode: DEFAULT_GEO_COUNTRY,
    ...FALLBACK_GEO_PROFILE
  }
  if (geoMode === 'locked') {
    return {
      regionCode: lockedGeoPreset.regionCode,
      timezone: lockedGeoPreset.timezone,
      locale: lockedGeoPreset.locale,
      badge: `已锁定 · ${lockedGeoPreset.regionCode}`
    }
  }
  const detectedProxyGeo = lookupGeoProfileForCountry(detectedProxyCountry)
  if (detectedProxyGeo) {
    return {
      regionCode: detectedProxyGeo.regionCode,
      timezone: detectedProxyGeo.timezone,
      locale: detectedProxyGeo.locale,
      badge: `跟随代理 · ${detectedProxyGeo.regionCode}`
    }
  }
  if (editingAccount) {
    return {
      regionCode:
        editingAccount.fingerprint.regionCode ??
        inferRegionCodeFromTimezone(editingAccount.fingerprint.timezone) ??
        DEFAULT_GEO_COUNTRY,
      timezone: editingAccount.fingerprint.timezone,
      locale: editingAccount.fingerprint.locale,
      badge: '待代理验真后自动对齐'
    }
  }
  return {
    regionCode: DEFAULT_GEO_COUNTRY,
    timezone: FALLBACK_GEO_PROFILE.timezone,
    locale: FALLBACK_GEO_PROFILE.locale,
    badge: '默认亚太 SG · 验真后自动对齐'
  }
}

export function buildEditingDeviceSummary(
  editingAccount: MuseAccount | null,
  hostDefaultOs: DeviceOsFamily
): EditingDeviceSummary | null {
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
}

export function buildUpdateToastTitle(
  trimmedName: string,
  pendingRegenOs: DeviceOsFamily | null,
  clearBrowserData: boolean
): string {
  const osLabel = pendingRegenOs === 'macos' ? 'macOS' : 'Windows'
  if (pendingRegenOs && clearBrowserData) {
    return `已更新「${trimmedName}」，切为 ${osLabel} 画像并清空本地 Cookie / 缓存`
  }
  if (pendingRegenOs) return `已更新「${trimmedName}」并重生成 ${osLabel} 设备指纹`
  if (clearBrowserData) return `已更新「${trimmedName}」并清空本地 Cookie / 缓存`
  return `已更新「${trimmedName}」`
}

function buildFingerprintPatch(geoMode: FingerprintGeoMode, regionCode: string) {
  if (geoMode !== 'locked') return { geoMode: 'auto_proxy' as const }
  const preset = lookupGeoProfileForCountry(regionCode) ?? {
    regionCode: DEFAULT_GEO_COUNTRY,
    ...FALLBACK_GEO_PROFILE
  }
  return {
    geoMode: 'locked' as const,
    regionCode: preset.regionCode,
    timezone: preset.timezone,
    locale: preset.locale,
    acceptLanguage: preset.acceptLanguage
  }
}

export function buildUpdatePayload(
  editingAccount: MuseAccount,
  ctx: BuildPayloadContext
): UpdateAccountInput {
  const proxyPatch: Partial<UpdateAccountInput> = ctx.isPoolBindingSelection
    ? { proxyPoolId: ctx.selectedPoolIdForBinding, autoFailoverInPool: ctx.autoFailoverOverride }
    : ctx.proxySelection === 'none'
      ? { proxySlotId: null, proxyPoolId: null, autoFailoverInPool: null }
      : {
          proxySlotId: ctx.resolvedSlotId,
          proxyPoolId: null,
          autoFailoverInPool: ctx.autoFailoverOverride
        }
  return {
    name: ctx.trimmedName,
    roleNote: ctx.roleNote.trim(),
    visibility: ctx.effectiveVisibility,
    ...proxyPatch,
    strictProxyOnly: ctx.strictProxyOnly,
    pinned: ctx.pinned,
    fingerprint: buildFingerprintPatch(ctx.geoMode, ctx.regionCode),
    ...((editingAccount.microphoneAccess ?? null) !== ctx.microphoneAccess
      ? { microphoneAccess: ctx.microphoneAccess }
      : {}),
    ...(ctx.pendingRegenOs ? { regenerateDeviceFingerprint: ctx.pendingRegenOs } : {}),
    ...(ctx.clearBrowserData ? { clearBrowserData: true } : {})
  }
}

export function buildCreatePayload(ctx: BuildPayloadContext): CreateAccountInput {
  const failoverPatch =
    ctx.autoFailoverOverride !== null &&
    (ctx.isPoolBindingSelection || ctx.proxySelection !== 'none')
      ? { autoFailoverInPool: ctx.autoFailoverOverride }
      : {}
  return {
    provider: ctx.effectiveProvider,
    name: ctx.trimmedName,
    roleNote: ctx.roleNote.trim(),
    visibility: ctx.effectiveVisibility,
    ...(ctx.isPoolBindingSelection
      ? { proxyPoolId: ctx.selectedPoolIdForBinding }
      : { proxySlotId: ctx.resolvedSlotId }),
    ...failoverPatch,
    strictProxyOnly: ctx.strictProxyOnly,
    pinned: ctx.pinned,
    deviceOs: ctx.deviceOs,
    fingerprint: buildFingerprintPatch(ctx.geoMode, ctx.regionCode)
  }
}

export function resolveAccountModalFields(
  editingAccount: MuseAccount | null,
  defaultProvider?: AccountProvider,
  defaultVisibility?: AccountVisibility
) {
  if (editingAccount) {
    const resolvedProvider = resolveAccountProvider(editingAccount)
    return {
      provider: resolvedProvider,
      name: editingAccount.name,
      roleNote: editingAccount.roleNote,
      visibility: SITE_PROVIDERS[resolvedProvider].supportsTeamMode
        ? editingAccount.visibility
        : ('standalone' as const),
      autoFailoverOverride:
        editingAccount.autoFailoverInPool !== undefined
          ? Boolean(editingAccount.autoFailoverInPool)
          : null,
      strictProxyOnly: editingAccount.strictProxyOnly,
      pinned: editingAccount.pinned,
      geoMode: (editingAccount.fingerprint.geoMode ?? 'auto_proxy') as FingerprintGeoMode,
      regionCode:
        editingAccount.fingerprint.regionCode ??
        inferRegionCodeFromTimezone(editingAccount.fingerprint.timezone) ??
        editingAccount.lastVerifiedCountry?.trim().toUpperCase() ??
        DEFAULT_GEO_COUNTRY,
      deviceOs: inferDeviceOsFromFingerprint(editingAccount.fingerprint) as DeviceOsPreference,
      microphoneAccess: editingAccount.microphoneAccess ?? null
    }
  }
  const initialProvider = resolveAccountProvider(defaultProvider)
  const spec = SITE_PROVIDERS[initialProvider]
  return {
    provider: initialProvider,
    name: '',
    roleNote: '',
    visibility: spec.supportsTeamMode
      ? (defaultVisibility ?? ('team' as const))
      : ('standalone' as const),
    autoFailoverOverride: null,
    strictProxyOnly: true,
    pinned: false,
    geoMode: 'auto_proxy' as FingerprintGeoMode,
    regionCode: DEFAULT_GEO_COUNTRY,
    deviceOs: 'auto' as DeviceOsPreference,
    microphoneAccess: null as MicrophoneAccess | null
  }
}

function resolveDirectSlotId(
  proxySelection: string,
  isPoolBindingSelection: boolean,
  availableSlots: readonly ProxySlot[]
): string | null {
  if (proxySelection === 'none' || isPoolBindingSelection) return null
  if (proxySelection === 'auto') return availableSlots[0]?.id ?? null
  return proxySelection
}

function resolveEffectiveSlotId(opts: {
  isPoolBindingSelection: boolean
  selectedPoolIdForBinding: string | null
  resolvedDirectSlotId: string | null
  editingAccount: MuseAccount | null
  proxies: readonly ProxySlot[]
  excludeCnLeaked: boolean
  maxAccountsPerProxy: number
}): string | null {
  if (!opts.isPoolBindingSelection) return opts.resolvedDirectSlotId
  if (opts.editingAccount && opts.editingAccount.proxyPoolId === opts.selectedPoolIdForBinding) {
    return opts.editingAccount.proxySlotId
  }
  return (
    pickBestSlotInPool(opts.proxies, opts.selectedPoolIdForBinding!, {
      excludeCnLeaked: opts.excludeCnLeaked,
      maxAccountsPerProxy: opts.maxAccountsPerProxy,
      forAccountId: opts.editingAccount?.id
    })?.id ?? null
  )
}

function resolveProxySelectionValue(
  chosenProxySelection: string | null,
  editingAccount: MuseAccount | null,
  availableSlotCount: number
): string {
  if (chosenProxySelection !== null) return chosenProxySelection
  if (editingAccount) return getAccountProxySelection(editingAccount)
  return availableSlotCount > 0 ? 'auto' : 'none'
}

function resolveSelectedSlotPeerNames(
  selectedSlot: ProxySlot | null,
  ipUsageBySlotId: ReadonlyMap<string, SlotIpUsage>,
  editingAccountId: string | undefined
): string[] {
  if (!selectedSlot) return []
  const usage = ipUsageBySlotId.get(selectedSlot.id)
  if (!usage) return []
  return usage.accountNames.filter((_, idx) => usage.accountIds[idx] !== editingAccountId)
}

export function deriveProxySelectionState(opts: {
  chosenProxySelection: string | null
  editingAccount: MuseAccount | null
  proxies: readonly ProxySlot[]
  proxyPools: readonly ProxyPool[]
  availableSlots: readonly ProxySlot[]
  ipUsageBySlotId: ReadonlyMap<string, SlotIpUsage>
  autoFailoverOverride: boolean | null
  excludeCnLeaked: boolean
  maxAccountsPerProxy: number
}) {
  const proxySelection = resolveProxySelectionValue(
    opts.chosenProxySelection,
    opts.editingAccount,
    opts.availableSlots.length
  )
  const isPoolBindingSelection = proxySelection.startsWith(POOL_OPTION_PREFIX)
  const selectedPoolIdForBinding = isPoolBindingSelection
    ? proxySelection.slice(POOL_OPTION_PREFIX.length)
    : null
  const resolvedDirectSlotId = resolveDirectSlotId(
    proxySelection,
    isPoolBindingSelection,
    opts.availableSlots
  )
  const effectiveSlotId = resolveEffectiveSlotId({
    isPoolBindingSelection,
    selectedPoolIdForBinding,
    resolvedDirectSlotId,
    editingAccount: opts.editingAccount,
    proxies: opts.proxies,
    excludeCnLeaked: opts.excludeCnLeaked,
    maxAccountsPerProxy: opts.maxAccountsPerProxy
  })
  const selectedSlot = effectiveSlotId
    ? (opts.proxies.find((slot) => slot.id === effectiveSlotId) ?? null)
    : null
  const effectivePoolId =
    selectedPoolIdForBinding ?? (selectedSlot ? normalizeSlotPoolId(selectedSlot.poolId) : null)
  const effectivePoolObj = effectivePoolId
    ? (opts.proxyPools.find((p) => p.id === effectivePoolId) ?? null)
    : null
  const effectiveAutoFailoverChecked =
    opts.autoFailoverOverride !== null
      ? opts.autoFailoverOverride
      : Boolean(effectivePoolObj?.autoFailover)
  const selectedSlotPeerNames = resolveSelectedSlotPeerNames(
    selectedSlot,
    opts.ipUsageBySlotId,
    opts.editingAccount?.id
  )
  const fallbackCountry =
    opts.editingAccount && effectiveSlotId === opts.editingAccount.proxySlotId
      ? opts.editingAccount.lastVerifiedCountry
      : undefined

  return {
    proxySelection,
    isPoolBindingSelection,
    selectedPoolIdForBinding,
    resolvedDirectSlotId,
    selectedSlot,
    effectivePoolObj,
    effectiveAutoFailoverChecked,
    selectedSlotPeerNames,
    detectedProxyCountry: selectedSlot?.lastCountry ?? fallbackCountry
  }
}
