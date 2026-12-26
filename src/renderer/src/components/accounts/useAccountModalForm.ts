/**
 * Form state and submission hook for AccountModal.
 *
 * Responsibility: manage controlled fields, initialize once per open session, and submit create/update calls
 * Features: account creation and editing, proxy binding, fingerprint alignment, microphone permissions
 * Depends on: deviceProfiles, geoProfiles, proxyPool, siteProviders, accountFormHelpers, accountProxyOption, useAppStore
 */

import { useEffect, useMemo, useRef, useState } from 'react'
import { resolveHostDefaultDeviceOs } from '@shared/deviceProfiles'
import { DEFAULT_GEO_COUNTRY } from '@shared/geoProfiles'
import { clampMaxAccountsPerProxy } from '@shared/proxyPool'
import {
  getSiteProviderSpec,
  providerEnforcesCnLeakBlock,
  resolveAccountProvider,
  SITE_PROVIDERS
} from '@shared/siteProviders'
import type {
  AccountProvider,
  AccountVisibility,
  DeviceOsFamily,
  DeviceOsPreference,
  FingerprintGeoMode,
  MicrophoneAccess,
  MuseAccount
} from '@shared/types'
import { getMuseIsleApi } from '@/lib/ipcClient'
import { useAppStore } from '@/store/useAppStore'
import {
  buildCreatePayload,
  buildEditingDeviceSummary,
  buildPreviewGeo,
  buildUpdatePayload,
  buildUpdateToastTitle,
  deriveProxySelectionState,
  resolveAccountModalFields,
  type BuildPayloadContext
} from './accountFormHelpers'
import {
  buildIpUsageBySlotId,
  computePoolHealthStats,
  getAvailableSortedSlots,
  groupSlotsByPool
} from './accountProxyOption'

export type { EditingDeviceSummary, PreviewGeoInfo } from './accountFormHelpers'

function useAccountFormFields(
  accountModal: ReturnType<typeof useAppStore.getState>['accountModal'],
  editingAccount: MuseAccount | null
) {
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

  /** Guards initialization so background store updates never wipe active typing. */
  const initializedSessionKeyRef = useRef<string | null>(null)
  const modalSessionKey = accountModal.open
    ? `${accountModal.mode}:${editingAccount?.id ?? ''}:${accountModal.defaultProvider ?? ''}:${accountModal.defaultVisibility ?? ''}`
    : null

  useEffect(() => {
    if (!modalSessionKey) {
      initializedSessionKeyRef.current = null
      return
    }
    if (initializedSessionKeyRef.current === modalSessionKey) return
    initializedSessionKeyRef.current = modalSessionKey

    const initial = resolveAccountModalFields(
      editingAccount,
      accountModal.defaultProvider,
      accountModal.defaultVisibility
    )
    setError(null)
    setSubmitting(false)
    setPendingRegenOs(null)
    setClearBrowserData(false)
    setChosenProxySelection(null)
    setProvider(initial.provider)
    setName(initial.name)
    setRoleNote(initial.roleNote)
    setVisibility(initial.visibility)
    setAutoFailoverOverride(initial.autoFailoverOverride)
    setStrictProxyOnly(initial.strictProxyOnly)
    setPinned(initial.pinned)
    setGeoMode(initial.geoMode)
    setRegionCode(initial.regionCode)
    setDeviceOs(initial.deviceOs)
    setMicrophoneAccess(initial.microphoneAccess)
  }, [
    modalSessionKey,
    editingAccount,
    accountModal.defaultProvider,
    accountModal.defaultVisibility
  ])

  return {
    provider,
    setProvider,
    name,
    setName,
    roleNote,
    setRoleNote,
    visibility,
    setVisibility,
    chosenProxySelection,
    setChosenProxySelection,
    autoFailoverOverride,
    setAutoFailoverOverride,
    strictProxyOnly,
    setStrictProxyOnly,
    pinned,
    setPinned,
    geoMode,
    setGeoMode,
    regionCode,
    setRegionCode,
    deviceOs,
    setDeviceOs,
    pendingRegenOs,
    setPendingRegenOs,
    clearBrowserData,
    setClearBrowserData,
    microphoneAccess,
    setMicrophoneAccess,
    submitting,
    setSubmitting,
    error,
    setError
  }
}

function useAccountModalResources() {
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
  const ipUsageBySlotId = useMemo(
    () => buildIpUsageBySlotId(proxies, accounts, runtimeStatus?.accounts),
    [proxies, accounts, runtimeStatus?.accounts]
  )
  const availableSlots = useMemo(
    () => getAvailableSortedSlots(proxies, editingAccount, maxAccountsPerProxy, ipUsageBySlotId),
    [proxies, editingAccount, maxAccountsPerProxy, ipUsageBySlotId]
  )
  const groupedSlotsByPool = useMemo(
    () => groupSlotsByPool(proxyPools, availableSlots),
    [proxyPools, availableSlots]
  )
  const poolStatsById = useMemo(() => computePoolHealthStats(proxies), [proxies])
  const hostDefaultOs: DeviceOsFamily = resolveHostDefaultDeviceOs(
    getMuseIsleApi()?.platform ??
      (typeof navigator !== 'undefined' ? navigator.platform : undefined)
  )

  return {
    accountModal,
    closeAccountModal,
    proxies,
    proxyPools,
    settings,
    createAccount,
    updateAccount,
    openSettings,
    pushToast,
    maxAccountsPerProxy,
    editingAccount,
    ipUsageBySlotId,
    availableSlots,
    groupedSlotsByPool,
    poolStatsById,
    hostDefaultOs
  }
}

export function useAccountModalForm() {
  const res = useAccountModalResources()
  const {
    accountModal,
    closeAccountModal,
    proxies,
    proxyPools,
    settings,
    createAccount,
    updateAccount,
    openSettings,
    pushToast,
    maxAccountsPerProxy,
    editingAccount,
    ipUsageBySlotId,
    availableSlots,
    groupedSlotsByPool,
    poolStatsById,
    hostDefaultOs
  } = res

  const fields = useAccountFormFields(accountModal, editingAccount)

  useEffect(() => {
    if (!accountModal.open) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !fields.submitting) closeAccountModal()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [accountModal.open, fields.submitting, closeAccountModal])

  const effectiveProvider: AccountProvider = editingAccount
    ? resolveAccountProvider(editingAccount)
    : fields.provider
  const providerSpec = getSiteProviderSpec(effectiveProvider)
  const supportsTeamMode = providerSpec.supportsTeamMode
  const enforceCnLeak = providerEnforcesCnLeakBlock(effectiveProvider)
  const effectiveVisibility: AccountVisibility = supportsTeamMode ? fields.visibility : 'standalone'

  const proxyState = deriveProxySelectionState({
    chosenProxySelection: fields.chosenProxySelection,
    editingAccount,
    proxies,
    proxyPools,
    availableSlots,
    ipUsageBySlotId,
    autoFailoverOverride: fields.autoFailoverOverride,
    excludeCnLeaked: Boolean(enforceCnLeak && settings.isolation.blockCnLeakedProxy),
    maxAccountsPerProxy
  })

  const previewGeo = buildPreviewGeo(
    fields.geoMode,
    fields.regionCode,
    proxyState.detectedProxyCountry,
    editingAccount
  )
  const editingDeviceSummary = buildEditingDeviceSummary(editingAccount, hostDefaultOs)
  const willReloadGeo = Boolean(
    editingAccount &&
    (editingAccount.fingerprint.timezone !== previewGeo.timezone ||
      editingAccount.fingerprint.locale !== previewGeo.locale)
  )
  const willReloadView = Boolean(
    willReloadGeo || (editingAccount && (fields.pendingRegenOs || fields.clearBrowserData))
  )

  const handleSelectRegenOs = (nextOs: DeviceOsFamily | null) => {
    fields.setPendingRegenOs(nextOs)
    fields.setClearBrowserData(
      Boolean(nextOs && editingDeviceSummary && nextOs !== editingDeviceSummary.os)
    )
  }

  const handleSelectProvider = (pid: AccountProvider) => {
    fields.setProvider(pid)
    fields.setVisibility(
      SITE_PROVIDERS[pid].supportsTeamMode
        ? (accountModal.defaultVisibility ?? 'team')
        : 'standalone'
    )
  }

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    const trimmedName = fields.name.trim()
    if (!trimmedName) {
      fields.setError('请填写账号展示名称')
      return
    }
    const payloadCtx: BuildPayloadContext = {
      trimmedName,
      roleNote: fields.roleNote,
      effectiveProvider,
      effectiveVisibility,
      proxySelection: proxyState.proxySelection,
      isPoolBindingSelection: proxyState.isPoolBindingSelection,
      selectedPoolIdForBinding: proxyState.selectedPoolIdForBinding,
      resolvedSlotId: proxyState.resolvedDirectSlotId,
      autoFailoverOverride: fields.autoFailoverOverride,
      strictProxyOnly: fields.strictProxyOnly,
      pinned: fields.pinned,
      deviceOs: fields.deviceOs,
      geoMode: fields.geoMode,
      regionCode: fields.regionCode,
      microphoneAccess: fields.microphoneAccess,
      pendingRegenOs: fields.pendingRegenOs,
      clearBrowserData: fields.clearBrowserData
    }
    fields.setSubmitting(true)
    fields.setError(null)
    try {
      if (editingAccount) {
        await updateAccount(editingAccount.id, buildUpdatePayload(editingAccount, payloadCtx))
        pushToast({
          tone: 'success',
          title: buildUpdateToastTitle(trimmedName, fields.pendingRegenOs, fields.clearBrowserData)
        })
      } else {
        await createAccount(buildCreatePayload(payloadCtx))
      }
      closeAccountModal()
    } catch (err) {
      fields.setError(err instanceof Error ? err.message : String(err))
    } finally {
      fields.setSubmitting(false)
    }
  }

  return {
    ...fields,
    ...proxyState,
    open: accountModal.open,
    editingAccount,
    closeAccountModal,
    openSettings,
    maxAccountsPerProxy,
    proxyPools,
    availableSlots,
    groupedSlotsByPool,
    poolStatsById,
    ipUsageBySlotId,
    hostDefaultOs,
    effectiveProvider,
    providerSpec,
    supportsTeamMode,
    enforceCnLeak,
    previewGeo,
    editingDeviceSummary,
    willReloadView,
    handleSelectProvider,
    handleSelectRegenOs,
    handleSubmit
  }
}
