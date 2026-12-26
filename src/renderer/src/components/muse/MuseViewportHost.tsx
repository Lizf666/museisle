/**
 * Host container mounting native isolated WebContentsViews alongside control headers and banners.
 *
 * Responsibility: coordinate primary/secondary split panes, render headers and alerts, and delegate native view syncing to useViewportSync
 * Features: isolated multi-platform browser views, split view, Fail-Closed overlays
 * Depends on: siteProviders, BrandIcons, ipcClient, useViewportSync, ViewportBanners, MuseViewportHeader, useAppStore
 */

import { useMemo, useRef } from 'react'
import { AlertTriangle, Plus } from 'lucide-react'
import { getSiteProviderSpec } from '@shared/siteProviders'
import type { ProxySlot } from '@shared/types'
import { MuseIsleLogo } from '@/components/common/BrandIcons'
import { getMuseIsleApi } from '@/lib/ipcClient'
import { useAppStore } from '@/store/useAppStore'
import { MuseViewportHeader } from './MuseViewportHeader'
import { useViewportSync } from './useViewportSync'
import { NetworkNoticeBar, ViewportPaneContent } from './ViewportBanners'

function EmptyAccountViewport({ onCreate }: { onCreate: () => void }) {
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
          onClick={onCreate}
          className="press mt-2 inline-flex items-center gap-1.5 rounded-xl bg-accent-600 px-4 py-2 text-[13px] font-medium text-accent-fg shadow-soft hover:bg-accent-700"
        >
          <Plus className="size-4" />
          添加首个隔离账号
        </button>
      </div>
    </div>
  )
}

function AdapterDegradedBanner({ warning }: { warning?: string }) {
  if (!warning) return null
  return (
    <div className="flex shrink-0 items-center justify-between gap-2 border-b border-status-attention/25 bg-status-attention/10 px-3 py-1.5 text-[12px] text-status-attention-ink">
      <div className="flex items-center gap-1.5">
        <AlertTriangle className="size-3.5 shrink-0" />
        <span>站点适配层降级提示：{warning}（手动使用与防连坐隔离 100% 不受影响）</span>
      </div>
    </div>
  )
}

function getSlotForAccount(
  account: { proxySlotId: string | null } | null,
  proxyMap: ReadonlyMap<string, ProxySlot>
): ProxySlot | undefined {
  return account?.proxySlotId ? proxyMap.get(account.proxySlotId) : undefined
}

export function MuseViewportHost() {
  const accounts = useAppStore((s) => s.accounts)
  const proxies = useAppStore((s) => s.proxies)
  const selectedAccountId = useAppStore((s) => s.selectedAccountId)
  const splitViewEnabled = useAppStore((s) => s.splitViewEnabled)
  const secondaryAccountId = useAppStore((s) => s.secondaryAccountId)
  const runtimeStatus = useAppStore((s) => s.runtimeStatus)
  const isolationAlerts = useAppStore((s) => s.isolationAlerts)
  const openCreateAccountModal = useAppStore((s) => s.openCreateAccountModal)
  const openEditAccountModal = useAppStore((s) => s.openEditAccountModal)
  const restoreAccount = useAppStore((s) => s.restoreAccount)

  const viewportContainerRef = useRef<HTMLDivElement>(null)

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

  const { primaryBlocked, secondaryBlocked, hideNative, verifyingId, handleReverify } =
    useViewportSync({
      viewportContainerRef,
      primaryAccount,
      secondaryAccount,
      primaryRuntime,
      secondaryRuntime,
      splitViewEnabled
    })

  if (!primaryAccount) {
    return <EmptyAccountViewport onCreate={() => openCreateAccountModal('team', 'muse')} />
  }

  const primarySpec = getSiteProviderSpec(primaryAccount)
  const primarySlot = getSlotForAccount(primaryAccount, proxyMap)
  const secondarySlot = getSlotForAccount(secondaryAccount, proxyMap)
  const primaryAlert = isolationAlerts.find((a) => a.accountId === primaryAccount.id)
  const secondaryAlert = secondaryAccount
    ? isolationAlerts.find((a) => a.accountId === secondaryAccount.id)
    : undefined
  const adapterWarning =
    primarySpec.supportsTeamMode && primaryRuntime && !primaryRuntime.adapterHealthy
      ? primaryRuntime.adapterWarning
      : undefined
  const unblockedPanes = [
    {
      account: primaryAccount,
      slot: primarySlot,
      runtime: primaryRuntime,
      blocked: primaryBlocked
    },
    {
      account: secondaryAccount,
      slot: secondarySlot,
      runtime: secondaryRuntime,
      blocked: secondaryBlocked
    }
  ].filter((item): item is typeof item & { account: NonNullable<typeof item.account> } =>
    Boolean(item.account && !item.blocked)
  )

  return (
    <div className="flex h-full min-w-0 flex-1 flex-col bg-main">
      <div className="flex shrink-0">
        <div className="min-w-0 flex-1">
          <MuseViewportHeader
            account={primaryAccount}
            proxySlot={primarySlot}
            runtime={primaryRuntime}
            slot="primary"
            compact={Boolean(secondaryAccount)}
          />
        </div>
        {secondaryAccount && (
          <div className="min-w-0 flex-1 border-l border-line">
            <MuseViewportHeader
              account={secondaryAccount}
              proxySlot={secondarySlot}
              runtime={secondaryRuntime}
              slot="secondary"
              compact
            />
          </div>
        )}
      </div>

      <AdapterDegradedBanner warning={adapterWarning} />

      {unblockedPanes.map(({ account, slot, runtime }) => (
        <NetworkNoticeBar
          key={account.id}
          account={account}
          proxySlot={slot}
          runtime={runtime}
          onReload={() =>
            void getMuseIsleApi()
              ?.views.reload(account.id)
              .catch(() => undefined)
          }
          onChangeProxy={() => openEditAccountModal(account.id)}
        />
      ))}

      <div ref={viewportContainerRef} className="relative flex min-h-0 flex-1">
        <ViewportPaneContent
          slot="primary"
          account={primaryAccount}
          proxySlot={primarySlot}
          runtime={primaryRuntime}
          blocked={primaryBlocked}
          hideNative={hideNative}
          alertMessage={primaryAlert?.message}
          verifying={verifyingId === primaryAccount.id}
          onReverify={() => void handleReverify(primaryAccount)}
          onChangeProxy={() => openEditAccountModal(primaryAccount.id)}
          onRestore={() => void restoreAccount(primaryAccount.id)}
        />

        {secondaryAccount && (
          <ViewportPaneContent
            slot="secondary"
            account={secondaryAccount}
            proxySlot={secondarySlot}
            runtime={secondaryRuntime}
            blocked={secondaryBlocked}
            hideNative={hideNative}
            alertMessage={secondaryAlert?.message}
            verifying={verifyingId === secondaryAccount.id}
            onReverify={() => void handleReverify(secondaryAccount)}
            onChangeProxy={() => openEditAccountModal(secondaryAccount.id)}
            onRestore={() => void restoreAccount(secondaryAccount.id)}
          />
        )}
      </div>
    </div>
  )
}
