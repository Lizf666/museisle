/**
 * Native Electron WebContentsView layout synchronization, overlay hiding, and re-verification hook.
 *
 * Responsibility: compute blocked/hidden viewport state, keep native bounds synced with ResizeObserver, and safely activate or hide views without overlaying open dialogs
 * Features: isolated account viewport, split view, overlay protection, exit IP verification
 * Depends on: siteProviders, ipcClient, viewportLayout, useAppStore
 */

import { useCallback, useEffect, useRef, useState, type RefObject } from 'react'
import { getSiteProviderSpec } from '@shared/siteProviders'
import type { AccountRuntimeSnapshot, MuseAccount } from '@shared/types'
import { getMuseIsleApi } from '@/lib/ipcClient'
import { computeSplitBounds, shouldHideNativeViews } from '@/lib/viewportLayout'
import { useAppStore } from '@/store/useAppStore'

export function isAccountViewBlocked(
  account: MuseAccount | null,
  runtime?: AccountRuntimeSnapshot
): boolean {
  if (!account) return false
  if (account.health === 'quarantined' || account.health === 'banned') return true
  // A pool-bound account without a node still activates: the runtime picks one, or blocks.
  if (account.strictProxyOnly && !account.proxySlotId && !account.proxyPoolId) return true
  return (
    runtime?.liveState === 'blocked' ||
    runtime?.network.proxyStatus === 'blocked_fail_closed' ||
    runtime?.network.proxyStatus === 'error'
  )
}

export function buildAccountActivationKey(account: MuseAccount | null): string {
  if (!account) return ''
  return `${account.id}|${account.proxySlotId ?? ''}|${account.strictProxyOnly}|${account.visibility}|${account.health}|${account.fingerprint.profileSeed}|${account.fingerprint.timezone}|${account.fingerprint.locale}|${account.microphoneAccess ?? ''}`
}

async function activateVisiblePanes(opts: {
  api: NonNullable<ReturnType<typeof getMuseIsleApi>>
  primaryId: string
  secondaryId: string | null
  primaryBlocked: boolean
  secondaryBlocked: boolean
  splitActive: boolean
  bounds: ReturnType<typeof computeSplitBounds>
  run: number
  layoutRunRef: RefObject<number>
}): Promise<void> {
  if (!opts.primaryBlocked) {
    await opts.api.views
      .activate(opts.primaryId, opts.bounds.primary, 'primary')
      .catch(() => undefined)
    // The first page can take seconds; a dialog may have been opened since.
    if (opts.run !== opts.layoutRunRef.current) return
  }
  if (opts.splitActive && opts.secondaryId && opts.bounds.secondary && !opts.secondaryBlocked) {
    await opts.api.views
      .activate(opts.secondaryId, opts.bounds.secondary, 'secondary')
      .catch(() => undefined)
  }
}

function getMeasurableRect(ref: RefObject<HTMLDivElement | null>): DOMRect | null {
  const rect = ref.current?.getBoundingClientRect()
  if (!rect || rect.width <= 0 || rect.height <= 0) return null
  return rect
}

function shouldHideForCurrentPanes(
  hideNative: boolean,
  primaryId: string | null,
  secondaryId: string | null,
  primaryBlocked: boolean,
  secondaryBlocked: boolean
): boolean {
  if (hideNative || !primaryId) return true
  return primaryBlocked && (!secondaryId || secondaryBlocked)
}

async function remountVerifiedAccount(opts: {
  account: MuseAccount
  viewportContainerRef: RefObject<HTMLDivElement | null>
  hideNativeRef: RefObject<boolean>
  splitViewEnabled: boolean
  secondaryAccount: MuseAccount | null
}): Promise<void> {
  const api = getMuseIsleApi()
  if (!api || opts.hideNativeRef.current) return
  const rect = getMeasurableRect(opts.viewportContainerRef)
  if (!rect) return
  const splitActive = Boolean(opts.splitViewEnabled && opts.secondaryAccount)
  const bounds = computeSplitBounds(rect, splitActive, 1)
  const isSecondary = splitActive && opts.secondaryAccount?.id === opts.account.id
  const targetBounds = isSecondary && bounds.secondary ? bounds.secondary : bounds.primary
  await api.views
    .activate(opts.account.id, targetBounds, isSecondary ? 'secondary' : 'primary')
    .catch(() => undefined)
}

export function useViewportSync(opts: {
  viewportContainerRef: RefObject<HTMLDivElement | null>
  primaryAccount: MuseAccount | null
  secondaryAccount: MuseAccount | null
  primaryRuntime?: AccountRuntimeSnapshot
  secondaryRuntime?: AccountRuntimeSnapshot
  splitViewEnabled: boolean
}) {
  const activeRoute = useAppStore((s) => s.activeRoute)
  const overlayLockCount = useAppStore((s) => s.overlayLockCount)
  const accountModalOpen = useAppStore((s) => s.accountModal.open)
  const visibilityModalOpen = useAppStore((s) => s.visibilityModal.open)
  const commandPaletteOpen = useAppStore((s) => s.commandPaletteOpen)
  const pendingApprovals = useAppStore((s) => s.pendingApprovals)
  const dismissIsolationAlert = useAppStore((s) => s.dismissIsolationAlert)
  const pushToast = useAppStore((s) => s.pushToast)

  /** Identifies the latest show/hide request, so an older one stops once it is outdated. */
  const layoutRunRef = useRef(0)
  const hideNativeRef = useRef(false)
  const lastActivationSignatureRef = useRef('')
  const [verifyingId, setVerifyingId] = useState<string | null>(null)

  const primaryBlocked = isAccountViewBlocked(opts.primaryAccount, opts.primaryRuntime)
  const secondaryBlocked = isAccountViewBlocked(opts.secondaryAccount, opts.secondaryRuntime)

  const hideNative = shouldHideNativeViews({
    activeRoute,
    overlayLockCount,
    hasActiveModal: accountModalOpen || visibilityModalOpen || commandPaletteOpen,
    hasPendingApprovalBanner: pendingApprovals.length > 0,
    hasSelectedAccount: Boolean(opts.primaryAccount)
  })
  hideNativeRef.current = hideNative

  const primaryId = opts.primaryAccount?.id ?? null
  const secondaryId = opts.secondaryAccount?.id ?? null
  const activationSignature = `${buildAccountActivationKey(opts.primaryAccount)}::${buildAccountActivationKey(opts.secondaryAccount)}`

  const syncLayout = useCallback(
    async (activateViews: boolean) => {
      const api = getMuseIsleApi()
      if (!api) return
      if (activateViews) layoutRunRef.current += 1
      const run = layoutRunRef.current

      if (
        shouldHideForCurrentPanes(
          hideNative,
          primaryId,
          secondaryId,
          primaryBlocked,
          secondaryBlocked
        )
      ) {
        await api.views.hideAll().catch(() => undefined)
        return
      }

      const rect = getMeasurableRect(opts.viewportContainerRef)
      if (!rect || !primaryId) return

      const splitActive = Boolean(opts.splitViewEnabled && secondaryId)
      const bounds = computeSplitBounds(rect, splitActive, 1)

      if (!activateViews) {
        api.views.setBounds({
          primary: primaryBlocked ? undefined : bounds.primary,
          secondary: splitActive && !secondaryBlocked ? bounds.secondary : undefined
        })
        return
      }
      await activateVisiblePanes({
        api,
        primaryId,
        secondaryId,
        primaryBlocked,
        secondaryBlocked,
        splitActive,
        bounds,
        run,
        layoutRunRef
      })
    },
    [
      opts.viewportContainerRef,
      opts.splitViewEnabled,
      hideNative,
      primaryId,
      secondaryId,
      primaryBlocked,
      secondaryBlocked
    ]
  )

  // Activate or hide native WebContentsView whenever route/selection/modal/account-config changes.
  useEffect(() => {
    lastActivationSignatureRef.current = activationSignature
    void syncLayout(true)
  }, [syncLayout, activationSignature])

  // Track exact bounding rect via ResizeObserver & window resize.
  useEffect(() => {
    const container = opts.viewportContainerRef.current
    if (!container || typeof ResizeObserver === 'undefined') return

    const observer = new ResizeObserver(() => {
      void syncLayout(false)
    })
    observer.observe(container)

    const onResize = () => {
      void syncLayout(false)
    }
    window.addEventListener('resize', onResize)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', onResize)
    }
  }, [syncLayout, opts.viewportContainerRef])

  const handleReverify = async (account: MuseAccount) => {
    const api = getMuseIsleApi()
    if (!api) return
    setVerifyingId(account.id)
    try {
      const check = await api.accounts.checkCollision(account.id)
      if (!check.ok) {
        pushToast({
          tone: 'error',
          title: '出口 IP 验真未通过',
          detail: check.message || '检测到 IP 撞车或代理不可用'
        })
        return
      }
      dismissIsolationAlert(account.id)
      const targetSpec = getSiteProviderSpec(account)
      pushToast({
        tone: 'success',
        title: `验真通过 · 出口 ${check.exitIp ?? '--'}`,
        detail: `正在重新挂载原生 ${targetSpec.name} 视图`
      })
      await remountVerifiedAccount({
        account,
        viewportContainerRef: opts.viewportContainerRef,
        hideNativeRef,
        splitViewEnabled: opts.splitViewEnabled,
        secondaryAccount: opts.secondaryAccount
      })
    } catch (err) {
      pushToast({
        tone: 'error',
        title: '验真请求失败',
        detail: err instanceof Error ? err.message : String(err)
      })
    } finally {
      setVerifyingId(null)
    }
  }

  return { primaryBlocked, secondaryBlocked, hideNative, verifyingId, handleReverify }
}
