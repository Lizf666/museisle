/**
 * Blocking error banner, network notice strip, and placeholder panes for isolated account viewports.
 *
 * Responsibility: render Fail-Closed / quarantine blocking cards, live network warning strips, and loading/paused viewport placeholders
 * Features: Fail-Closed protection UX, network resilience notice, split-view pane state
 * Depends on: siteProviders, accountStatusText, BrandIcons
 */

import {
  AlertTriangle,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  ShieldOff,
  SlidersHorizontal
} from 'lucide-react'
import { getAccountEntryUrl, getSiteProviderSpec } from '@shared/siteProviders'
import type { AccountRuntimeSnapshot, MuseAccount, ProxySlot } from '@shared/types'
import { MuseIsleLogo, ProviderIcon } from '@/components/common/BrandIcons'
import { getNetworkNotice } from '@/lib/accountStatusText'
import { cn } from '@/lib/cn'

export interface BlockingBannerProps {
  account: MuseAccount
  proxySlot?: ProxySlot
  runtime?: AccountRuntimeSnapshot
  alertMessage?: string
  onReverify: () => void
  onChangeProxy: () => void
  onRestore: () => void
  verifying: boolean
}

function resolveBlockingCopy(
  account: MuseAccount,
  runtime: AccountRuntimeSnapshot | undefined,
  alertMessage: string | undefined
): { isQuarantined: boolean; title: string; reason: string } {
  const entryUrl = getAccountEntryUrl(account)
  const isQuarantined = account.health === 'quarantined' || account.health === 'banned'
  const isMissingProxy = !account.proxySlotId
  const title = isQuarantined
    ? '账号已处于防连坐隔离状态'
    : isMissingProxy
      ? account.proxyPoolId
        ? '代理池内无可用节点 · Fail-Closed 已拦截'
        : '未绑定静态代理 · Fail-Closed 已拦截'
      : '网络隔离门禁已阻断加载'

  const fallbackReason = isQuarantined
    ? account.quarantinedReason || '该账号已被手动标记隔离，代理已熔断保护。'
    : isMissingProxy && account.proxyPoolId
      ? '所绑定的代理池内暂无可用节点，已断网保护（不会改走本机网络）。补充或刷新节点后，点击「重新验真出口 IP」即可。'
      : isMissingProxy
        ? `当前账号开启了「严格防连坐模式」，但尚未绑定静态代理。系统已拒绝加载 ${entryUrl} 以防止暴露本机 IP。`
        : '代理校验未通过或检测到出口 IP 撞车，已触发 Fail-Closed 黑洞断网保护（绝不回退本机直连）。'

  return {
    isQuarantined,
    title,
    reason: alertMessage || runtime?.network.lastError || fallbackReason
  }
}

export function BlockingBanner({
  account,
  proxySlot,
  runtime,
  alertMessage,
  onReverify,
  onChangeProxy,
  onRestore,
  verifying
}: BlockingBannerProps) {
  const { isQuarantined, title, reason } = resolveBlockingCopy(account, runtime, alertMessage)

  return (
    <div className="flex h-full w-full flex-col items-center justify-center bg-main p-6 text-center">
      <div className="max-w-md rounded-2xl border border-status-error/30 bg-surface p-6 shadow-card">
        <div className="mx-auto mb-3 grid size-12 place-items-center rounded-2xl bg-status-error/12 text-status-error-ink">
          {isQuarantined ? <ShieldOff className="size-6" /> : <ShieldAlert className="size-6" />}
        </div>
        <h3 className="text-[15px] font-semibold text-ink">{title}</h3>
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

export interface NetworkNoticeBarProps {
  account: MuseAccount
  proxySlot?: ProxySlot
  runtime?: AccountRuntimeSnapshot
  onReload: () => void
  onChangeProxy: () => void
}

/** Says why an open account page is blank or stuck; the native page itself cannot show it. */
export function NetworkNoticeBar({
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

export function ViewportPaneContent(props: {
  slot: 'primary' | 'secondary'
  account: MuseAccount
  proxySlot?: ProxySlot
  runtime?: AccountRuntimeSnapshot
  blocked: boolean
  hideNative: boolean
  alertMessage?: string
  verifying: boolean
  onReverify: () => void
  onChangeProxy: () => void
  onRestore: () => void
}) {
  const { slot, account, blocked, hideNative } = props
  const spec = getSiteProviderSpec(account)
  const iconSize = slot === 'primary' ? 40 : 36

  return (
    <div
      className={cn(
        'relative flex min-w-0 flex-1 flex-col',
        slot === 'secondary' && 'border-l border-line'
      )}
    >
      {blocked ? (
        <BlockingBanner
          account={account}
          proxySlot={props.proxySlot}
          runtime={props.runtime}
          alertMessage={props.alertMessage}
          verifying={props.verifying}
          onReverify={props.onReverify}
          onChangeProxy={props.onChangeProxy}
          onRestore={props.onRestore}
        />
      ) : (
        <div className="flex h-full w-full flex-col items-center justify-center bg-main text-center text-ink-faint">
          {hideNative ? (
            <p className="text-[12.5px] text-ink-muted">
              {slot === 'primary'
                ? '弹窗或浮层打开中，原生视图已临时暂停展示…'
                : '弹窗打开中，右侧原生视图已暂停…'}
            </p>
          ) : (
            <div className="space-y-2">
              {spec.id === 'muse' ? (
                <MuseIsleLogo size={iconSize} className="mx-auto opacity-85" />
              ) : (
                <ProviderIcon provider={spec.id} size={iconSize} className="mx-auto opacity-90" />
              )}
              <p className="text-[13px] font-medium text-ink-secondary">
                {slot === 'primary'
                  ? `正在隔离容器中渲染 ${getAccountEntryUrl(account)}`
                  : `双屏右侧 · ${account.name}`}
              </p>
              <p className="font-mono text-[11.5px] text-ink-muted">
                partition: persist:muse-{account.id.slice(0, 8)}
              </p>
            </div>
          )}
        </div>
      )}
    </div>
  )
}
