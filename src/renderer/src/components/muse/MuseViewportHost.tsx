import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle,
  Plus,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  ShieldOff,
  SlidersHorizontal
} from 'lucide-react'
import { getAccountEntryUrl, getSiteProviderSpec } from '@shared/siteProviders'
import type { AccountRuntimeSnapshot, MuseAccount, ProxySlot } from '@shared/types'
import { MuseIsleLogo, ProviderIcon } from '@/components/common/BrandIcons'
import { getMuseIsleApi } from '@/lib/ipcClient'
import { cn } from '@/lib/cn'
import { getNetworkNotice } from '@/lib/accountStatusText'
import { computeSplitBounds, shouldHideNativeViews } from '@/lib/viewportLayout'
import { useAppStore } from '@/store/useAppStore'
import { MuseViewportHeader } from './MuseViewportHeader'

interface BlockingBannerProps {
  account: MuseAccount
  proxySlot?: ProxySlot
  runtime?: AccountRuntimeSnapshot
  alertMessage?: string
  onReverify: () => void
  onChangeProxy: () => void
  onRestore: () => void
  verifying: boolean
}

function BlockingBanner({
  account,
  proxySlot,
  runtime,
  alertMessage,
  onReverify,
  onChangeProxy,
  onRestore,
  verifying
}: BlockingBannerProps) {
  const entryUrl = getAccountEntryUrl(account)
  const isQuarantined = account.health === 'quarantined' || account.health === 'banned'
  const isMissingProxy = !account.proxySlotId
  const reason =
    alertMessage ||
    runtime?.network.lastError ||
    (isQuarantined
      ? account.quarantinedReason || '该账号已被手动标记隔离，代理已熔断保护。'
      : isMissingProxy && account.proxyPoolId
        ? '所绑定的代理池内暂无可用节点，已断网保护（不会改走本机网络）。补充或刷新节点后，点击「重新验真出口 IP」即可。'
        : isMissingProxy
          ? `当前账号开启了「严格防连坐模式」，但尚未绑定静态代理。系统已拒绝加载 ${entryUrl} 以防止暴露本机 IP。`
          : '代理校验未通过或检测到出口 IP 撞车，已触发 Fail-Closed 黑洞断网保护（绝不回退本机直连）。')

  return (
    <div className="flex h-full w-full flex-col items-center justify-center bg-main p-6 text-center">
      <div className="max-w-md rounded-2xl border border-status-error/30 bg-surface p-6 shadow-card">
        <div className="mx-auto mb-3 grid size-12 place-items-center rounded-2xl bg-status-error/12 text-status-error-ink">
          {isQuarantined ? <ShieldOff className="size-6" /> : <ShieldAlert className="size-6" />}
        </div>
        <h3 className="text-[15px] font-semibold text-ink">
          {isQuarantined
            ? '账号已处于防连坐隔离状态'
            : isMissingProxy
              ? account.proxyPoolId
                ? '代理池内无可用节点 · Fail-Closed 已拦截'
                : '未绑定静态代理 · Fail-Closed 已拦截'
              : '网络隔离门禁已阻断加载'}
        </h3>
        {proxySlot && (
          <p className="mt-1.5 text-[12px] text-ink-muted">
            当前节点：{proxySlot.label || `${proxySlot.host}:${proxySlot.port}`}
          </p>
        )}
        <p className="mt-2 text-[12.5px] leading-relaxed break-words text-ink-secondary">
          {reason}
        </p>

        <div className="mt-5 flex flex-wrap items-center justify-center gap-2">
          {isQuarantined ? (
            <button
              type="button"
              onClick={onRestore}
              className="press inline-flex items-center gap-1.5 rounded-lg bg-accent-600 px-3.5 py-2 text-[12.5px] font-medium text-accent-fg hover:bg-accent-700"
            >
              <RotateCcw className="size-3.5" />
              解除隔离并恢复
            </button>
          ) : (
            <button
              type="button"
              disabled={verifying}
              onClick={onReverify}
              className="press inline-flex items-center gap-1.5 rounded-lg bg-accent-600 px-3.5 py-2 text-[12.5px] font-medium text-accent-fg hover:bg-accent-700 disabled:opacity-60"
            >
              <RefreshCw className={`size-3.5 ${verifying ? 'animate-spin' : ''}`} />
              {verifying ? '正在重新验真…' : '重新验真出口 IP'}
            </button>
          )}

          <button
            type="button"
            onClick={onChangeProxy}
            className="press inline-flex items-center gap-1.5 rounded-lg border border-line-strong bg-surface px-3.5 py-2 text-[12.5px] font-medium text-ink shadow-soft hover:border-accent-300 hover:bg-hover"
          >
            <SlidersHorizontal className="size-3.5" />
            更换代理槽位
          </button>
        </div>
      </div>
    </div>
  )
}

interface NetworkNoticeBarProps {
  account: MuseAccount
  proxySlot?: ProxySlot
  runtime?: AccountRuntimeSnapshot
  onReload: () => void
  onChangeProxy: () => void
}

/** Says why an open account page is blank or stuck; the native page itself cannot show it. */
function NetworkNoticeBar({
  account,
  proxySlot,
  runtime,
  onReload,
  onChangeProxy
}: NetworkNoticeBarProps) {
  const providerSpec = getSiteProviderSpec(account)
  const notice = getNetworkNotice(runtime, providerSpec.name)
  if (!notice) return null
  const nodeName = proxySlot && (proxySlot.label || `${proxySlot.host}:${proxySlot.port}`)
  return (
    <div
      role="status"
      className={cn(
        'flex shrink-0 items-center justify-between gap-3 border-b px-3 py-1.5 text-[12px]',
        notice.tone === 'error'
          ? 'border-status-error/25 bg-status-error/10 text-status-error-ink'
          : 'border-status-attention/25 bg-status-attention/10 text-status-attention-ink'
      )}
    >
      <div className="flex min-w-0 items-center gap-1.5">
        <AlertTriangle className="size-3.5 shrink-0" />
        <span className="min-w-0">
          {account.name}
          {nodeName ? ` · 节点「${nodeName}」` : ''}：{notice.text}
        </span>
      </div>
      <div className="flex shrink-0 items-center gap-1.5">
        <button
          type="button"
          onClick={onReload}
          className="press rounded-md border border-current/25 px-2 py-0.5 text-[11.5px] font-medium"
        >
          重新加载
        </button>
        <button
          type="button"
          onClick={onChangeProxy}
          className="press rounded-md border border-current/25 px-2 py-0.5 text-[11.5px] font-medium"
        >
          更换节点
        </button>
      </div>
    </div>
  )
}

export function MuseViewportHost() {
  const activeRoute = useAppStore((s) => s.activeRoute)
  const accounts = useAppStore((s) => s.accounts)
  const proxies = useAppStore((s) => s.proxies)
  const selectedAccountId = useAppStore((s) => s.selectedAccountId)
  const splitViewEnabled = useAppStore((s) => s.splitViewEnabled)
  const secondaryAccountId = useAppStore((s) => s.secondaryAccountId)
  const runtimeStatus = useAppStore((s) => s.runtimeStatus)
  const isolationAlerts = useAppStore((s) => s.isolationAlerts)
  const overlayLockCount = useAppStore((s) => s.overlayLockCount)
  const accountModalOpen = useAppStore((s) => s.accountModal.open)
  const visibilityModalOpen = useAppStore((s) => s.visibilityModal.open)
  const commandPaletteOpen = useAppStore((s) => s.commandPaletteOpen)
  const pendingApprovals = useAppStore((s) => s.pendingApprovals)
  const openCreateAccountModal = useAppStore((s) => s.openCreateAccountModal)
  const openEditAccountModal = useAppStore((s) => s.openEditAccountModal)
  const restoreAccount = useAppStore((s) => s.restoreAccount)
  const dismissIsolationAlert = useAppStore((s) => s.dismissIsolationAlert)
  const pushToast = useAppStore((s) => s.pushToast)

  const viewportContainerRef = useRef<HTMLDivElement>(null)
  /** Identifies the latest show/hide request, so an older one stops once it is outdated. */
  const layoutRunRef = useRef(0)
  const hideNativeRef = useRef(false)
  const [verifyingId, setVerifyingId] = useState<string | null>(null)

  const proxyMap = useMemo(() => {
    const map = new Map<string, ProxySlot>()
    for (const p of proxies) map.set(p.id, p)
    return map
  }, [proxies])

  const primaryAccount = useMemo(
    () => accounts.find((a) => a.id === selectedAccountId) ?? null,
    [accounts, selectedAccountId]
  )
  const secondaryAccount = useMemo(
    () =>
      splitViewEnabled && secondaryAccountId
        ? (accounts.find((a) => a.id === secondaryAccountId) ?? null)
        : null,
    [accounts, splitViewEnabled, secondaryAccountId]
  )

  const primaryRuntime = primaryAccount ? runtimeStatus?.accounts[primaryAccount.id] : undefined
  const secondaryRuntime = secondaryAccount
    ? runtimeStatus?.accounts[secondaryAccount.id]
    : undefined

  const isAccountBlocked = useCallback(
    (account: MuseAccount | null, runtime?: AccountRuntimeSnapshot): boolean => {
      if (!account) return false
      if (account.health === 'quarantined' || account.health === 'banned') return true
      // A pool-bound account without a node still activates: the runtime picks one, or blocks.
      if (account.strictProxyOnly && !account.proxySlotId && !account.proxyPoolId) return true
      if (
        runtime?.liveState === 'blocked' ||
        runtime?.network.proxyStatus === 'blocked_fail_closed' ||
        runtime?.network.proxyStatus === 'error'
      ) {
        return true
      }
      return false
    },
    []
  )

  const primaryBlocked = isAccountBlocked(primaryAccount, primaryRuntime)
  const secondaryBlocked = isAccountBlocked(secondaryAccount, secondaryRuntime)

  const hideNative = shouldHideNativeViews({
    activeRoute,
    overlayLockCount,
    hasActiveModal: accountModalOpen || visibilityModalOpen || commandPaletteOpen,
    hasPendingApprovalBanner: pendingApprovals.length > 0,
    hasSelectedAccount: Boolean(primaryAccount)
  })
  hideNativeRef.current = hideNative

  const primaryId = primaryAccount?.id ?? null
  const secondaryId = secondaryAccount?.id ?? null
  const primaryActivationKey = primaryAccount
    ? `${primaryAccount.id}|${primaryAccount.proxySlotId ?? ''}|${primaryAccount.strictProxyOnly}|${primaryAccount.visibility}|${primaryAccount.health}|${primaryAccount.fingerprint.profileSeed}|${primaryAccount.fingerprint.timezone}|${primaryAccount.fingerprint.locale}`
    : ''
  const secondaryActivationKey = secondaryAccount
    ? `${secondaryAccount.id}|${secondaryAccount.proxySlotId ?? ''}|${secondaryAccount.strictProxyOnly}|${secondaryAccount.visibility}|${secondaryAccount.health}|${secondaryAccount.fingerprint.profileSeed}|${secondaryAccount.fingerprint.timezone}|${secondaryAccount.fingerprint.locale}`
    : ''

  const syncLayout = useCallback(
    async (activateViews: boolean) => {
      const api = getMuseIsleApi()
      if (!api) return
      if (activateViews) layoutRunRef.current += 1
      const run = layoutRunRef.current

      if (hideNative || !primaryId || (primaryBlocked && (!secondaryId || secondaryBlocked))) {
        await api.views.hideAll().catch(() => undefined)
        return
      }

      const container = viewportContainerRef.current
      if (!container) return
      const rect = container.getBoundingClientRect()
      if (rect.width <= 0 || rect.height <= 0) return

      const splitActive = Boolean(splitViewEnabled && secondaryId)
      const bounds = computeSplitBounds(rect, splitActive, 1)

      if (activateViews) {
        if (!primaryBlocked) {
          await api.views.activate(primaryId, bounds.primary, 'primary').catch(() => undefined)
          // The first page can take seconds; a dialog may have been opened since.
          if (run !== layoutRunRef.current) return
        }
        if (splitActive && secondaryId && bounds.secondary && !secondaryBlocked) {
          await api.views
            .activate(secondaryId, bounds.secondary, 'secondary')
            .catch(() => undefined)
        }
      } else {
        api.views.setBounds({
          primary: primaryBlocked ? undefined : bounds.primary,
          secondary: splitActive && !secondaryBlocked ? bounds.secondary : undefined
        })
      }
    },
    [
      hideNative,
      primaryId,
      secondaryId,
      primaryActivationKey,
      secondaryActivationKey,
      splitViewEnabled,
      primaryBlocked,
      secondaryBlocked
    ]
  )

  // Activate or hide native WebContentsView whenever route/selection/modal state changes
  useEffect(() => {
    void syncLayout(true)
  }, [syncLayout])

  // Track exact bounding rect via ResizeObserver & window resize
  useEffect(() => {
    const container = viewportContainerRef.current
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
  }, [syncLayout])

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
      } else {
        dismissIsolationAlert(account.id)
        const targetSpec = getSiteProviderSpec(account)
        pushToast({
          tone: 'success',
          title: `验真通过 · 出口 ${check.exitIp ?? '--'}`,
          detail: `正在重新挂载原生 ${targetSpec.name} 视图`
        })
        const container = viewportContainerRef.current
        if (!hideNativeRef.current && container) {
          const rect = container.getBoundingClientRect()
          if (rect.width > 0 && rect.height > 0) {
            const splitActive = Boolean(splitViewEnabled && secondaryAccount)
            const bounds = computeSplitBounds(rect, splitActive, 1)
            const isSecondary = splitActive && secondaryAccount?.id === account.id
            const targetBounds = isSecondary && bounds.secondary ? bounds.secondary : bounds.primary
            await api.views
              .activate(account.id, targetBounds, isSecondary ? 'secondary' : 'primary')
              .catch(() => undefined)
          }
        }
      }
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

  if (!primaryAccount) {
    return (
      <div className="flex h-full flex-1 flex-col items-center justify-center bg-main p-8 text-center">
        <div className="max-w-md space-y-3 rounded-3xl border border-line bg-surface p-8 shadow-card">
          <MuseIsleLogo size={56} className="mx-auto drop-shadow-sm" />
          <h2 className="text-[17px] font-semibold text-ink">尚未选择隔离账号</h2>
          <p className="text-[13px] leading-relaxed text-ink-secondary">
            创建并绑定代理后，MuseIsle 将在原生隔离容器中加载{' '}
            <code className="rounded border border-line bg-sunken px-1.5 py-0.5 font-mono text-[12px] text-ink">
              Muse
            </code>
            {' / '}
            <code className="rounded border border-line bg-sunken px-1.5 py-0.5 font-mono text-[12px] text-ink">
              Hark
            </code>
            {' / '}
            <code className="rounded border border-line bg-sunken px-1.5 py-0.5 font-mono text-[12px] text-ink">
              Hey Momo
            </code>
            ，完整保留所有官方功能与防连坐保护。
          </p>
          <button
            type="button"
            onClick={() => openCreateAccountModal('team', 'muse')}
            className="press mt-2 inline-flex items-center gap-1.5 rounded-xl bg-accent-600 px-4 py-2 text-[13px] font-medium text-accent-fg shadow-soft hover:bg-accent-700"
          >
            <Plus className="size-4" />
            添加首个隔离账号
          </button>
        </div>
      </div>
    )
  }

  const primarySpec = getSiteProviderSpec(primaryAccount)
  const primaryEntryUrl = getAccountEntryUrl(primaryAccount)
  const secondarySpec = secondaryAccount ? getSiteProviderSpec(secondaryAccount) : null
  const primaryAlert = isolationAlerts.find((a) => a.accountId === primaryAccount.id)
  const secondaryAlert = secondaryAccount
    ? isolationAlerts.find((a) => a.accountId === secondaryAccount.id)
    : undefined

  return (
    <div className="flex h-full min-w-0 flex-1 flex-col bg-main">
      {/* Ultra-thin Control Headers */}
      <div className="flex shrink-0">
        <div className="min-w-0 flex-1">
          <MuseViewportHeader
            account={primaryAccount}
            proxySlot={
              primaryAccount.proxySlotId ? proxyMap.get(primaryAccount.proxySlotId) : undefined
            }
            runtime={primaryRuntime}
            slot="primary"
            compact={Boolean(secondaryAccount)}
          />
        </div>
        {secondaryAccount && (
          <div className="min-w-0 flex-1 border-l border-line">
            <MuseViewportHeader
              account={secondaryAccount}
              proxySlot={
                secondaryAccount.proxySlotId
                  ? proxyMap.get(secondaryAccount.proxySlotId)
                  : undefined
              }
              runtime={secondaryRuntime}
              slot="secondary"
              compact
            />
          </div>
        )}
      </div>

      {/* Adapter degraded notice (non-blocking, Muse team accounts only) */}
      {primarySpec.supportsTeamMode &&
        primaryRuntime &&
        !primaryRuntime.adapterHealthy &&
        primaryRuntime.adapterWarning && (
          <div className="flex shrink-0 items-center justify-between gap-2 border-b border-status-attention/25 bg-status-attention/10 px-3 py-1.5 text-[12px] text-status-attention-ink">
            <div className="flex items-center gap-1.5">
              <AlertTriangle className="size-3.5 shrink-0" />
              <span>
                站点适配层降级提示：{primaryRuntime.adapterWarning}（手动使用与防连坐隔离 100%
                不受影响）
              </span>
            </div>
          </div>
        )}

      {[
        { account: primaryAccount, runtime: primaryRuntime, blocked: primaryBlocked },
        { account: secondaryAccount, runtime: secondaryRuntime, blocked: secondaryBlocked }
      ].map(
        ({ account, runtime, blocked }) =>
          account &&
          !blocked && (
            <NetworkNoticeBar
              key={account.id}
              account={account}
              proxySlot={account.proxySlotId ? proxyMap.get(account.proxySlotId) : undefined}
              runtime={runtime}
              onReload={() =>
                void getMuseIsleApi()
                  ?.views.reload(account.id)
                  .catch(() => undefined)
              }
              onChangeProxy={() => openEditAccountModal(account.id)}
            />
          )
      )}

      {/* Native Electron WebContentsView Host Area */}
      <div ref={viewportContainerRef} className="relative flex min-h-0 flex-1">
        {/* Primary Pane */}
        <div className="relative flex min-w-0 flex-1 flex-col">
          {primaryBlocked ? (
            <BlockingBanner
              account={primaryAccount}
              proxySlot={
                primaryAccount.proxySlotId ? proxyMap.get(primaryAccount.proxySlotId) : undefined
              }
              runtime={primaryRuntime}
              alertMessage={primaryAlert?.message}
              verifying={verifyingId === primaryAccount.id}
              onReverify={() => void handleReverify(primaryAccount)}
              onChangeProxy={() => openEditAccountModal(primaryAccount.id)}
              onRestore={() => void restoreAccount(primaryAccount.id)}
            />
          ) : (
            <div className="flex h-full w-full flex-col items-center justify-center bg-main text-center text-ink-faint">
              {hideNative ? (
                <p className="text-[12.5px] text-ink-muted">
                  弹窗或浮层打开中，原生视图已临时暂停展示…
                </p>
              ) : (
                <div className="space-y-2">
                  {primarySpec.id === 'muse' ? (
                    <MuseIsleLogo size={40} className="mx-auto opacity-85" />
                  ) : (
                    <ProviderIcon
                      provider={primarySpec.id}
                      size={40}
                      className="mx-auto opacity-90"
                    />
                  )}
                  <p className="text-[13px] font-medium text-ink-secondary">
                    正在隔离容器中渲染 {primaryEntryUrl}
                  </p>
                  <p className="font-mono text-[11.5px] text-ink-muted">
                    partition: persist:muse-{primaryAccount.id.slice(0, 8)}
                  </p>
                </div>
              )}
            </div>
          )}
        </div>

        {/* Optional Secondary Split Pane */}
        {secondaryAccount && secondarySpec && (
          <div className="relative flex min-w-0 flex-1 flex-col border-l border-line">
            {secondaryBlocked ? (
              <BlockingBanner
                account={secondaryAccount}
                proxySlot={
                  secondaryAccount.proxySlotId
                    ? proxyMap.get(secondaryAccount.proxySlotId)
                    : undefined
                }
                runtime={secondaryRuntime}
                alertMessage={secondaryAlert?.message}
                verifying={verifyingId === secondaryAccount.id}
                onReverify={() => void handleReverify(secondaryAccount)}
                onChangeProxy={() => openEditAccountModal(secondaryAccount.id)}
                onRestore={() => void restoreAccount(secondaryAccount.id)}
              />
            ) : (
              <div className="flex h-full w-full flex-col items-center justify-center bg-main text-center text-ink-faint">
                {hideNative ? (
                  <p className="text-[12.5px] text-ink-muted">弹窗打开中，右侧原生视图已暂停…</p>
                ) : (
                  <div className="space-y-2">
                    {secondarySpec.id === 'muse' ? (
                      <MuseIsleLogo size={36} className="mx-auto opacity-85" />
                    ) : (
                      <ProviderIcon
                        provider={secondarySpec.id}
                        size={36}
                        className="mx-auto opacity-90"
                      />
                    )}
                    <p className="text-[13px] font-medium text-ink-secondary">
                      双屏右侧 · {secondaryAccount.name}
                    </p>
                    <p className="font-mono text-[11.5px] text-ink-muted">
                      partition: persist:muse-{secondaryAccount.id.slice(0, 8)}
                    </p>
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  )
}
