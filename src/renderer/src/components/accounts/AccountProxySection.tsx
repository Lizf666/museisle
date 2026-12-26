/**
 * Proxy slot/pool binding, failover, strict Fail-Closed, and pin controls for AccountModal.
 *
 * Responsibility: render proxy selection dropdown, pool binding status, shared-IP warning, and isolation toggles
 * Features: multi-pool proxy management, Fail-Closed isolation, per-IP usage display
 * Depends on: accountProxyOption
 */

import { AlertTriangle, ShieldCheck } from 'lucide-react'
import type { ProxyPool, ProxySlot } from '@shared/types'
import {
  formatProxyOption,
  POOL_OPTION_PREFIX,
  type GroupedPoolSlots,
  type PoolHealthSummary,
  type SlotIpUsage
} from './accountProxyOption'

export interface AccountProxySectionProps {
  isEditing: boolean
  editingAccountId?: string
  maxAccountsPerProxy: number
  proxyPools: readonly ProxyPool[]
  availableSlots: readonly ProxySlot[]
  groupedSlotsByPool: readonly GroupedPoolSlots[]
  poolStatsById: ReadonlyMap<string, PoolHealthSummary>
  ipUsageBySlotId: ReadonlyMap<string, SlotIpUsage>
  proxySelection: string
  isPoolBindingSelection: boolean
  selectedPoolIdForBinding: string | null
  selectedSlot: ProxySlot | null
  effectivePoolObj: ProxyPool | null
  autoFailoverOverride: boolean | null
  effectiveAutoFailoverChecked: boolean
  enforceCnLeak: boolean
  selectedSlotPeerNames: readonly string[]
  strictProxyOnly: boolean
  pinned: boolean
  onSelectProxy: (value: string) => void
  onOpenProxySettings: () => void
  onAutoFailoverChange: (checked: boolean) => void
  onStrictProxyOnlyChange: (checked: boolean) => void
  onPinnedChange: (checked: boolean) => void
}

function getProxyHeaderLabel(maxAccountsPerProxy: number): string {
  if (maxAccountsPerProxy === 0) return '代理节点选择（同 IP 不限号数）'
  if (maxAccountsPerProxy === 1) return '1:1 独占静态代理槽位'
  return `静态代理槽位（单代理最多 ${maxAccountsPerProxy} 号复用）`
}

function getFailoverDescription(
  autoFailoverOverride: boolean | null,
  pool: ProxyPool,
  enforceCnLeak: boolean
): string {
  const cnWord = enforceCnLeak ? '未送中' : ''
  if (autoFailoverOverride === null) {
    return pool.autoFailover
      ? `当前继承自代理池「${pool.name}」（已开启）；池内无可用${cnWord}节点时仍严格 Fail-Closed 断网。`
      : `当前继承自代理池「${pool.name}」（默认关闭）；勾选可单独为此账号启用，无备用${cnWord}节点时仍严格断网。`
  }
  return `已为此账号单独设为「${autoFailoverOverride ? '开启' : '关闭'}」；仅在代理池「${pool.name}」内切换${enforceCnLeak ? '未送中' : '可用'}节点，无可用节点时仍严格断网。`
}

function ProxySelectionNotices(props: {
  isPoolBindingSelection: boolean
  selectedPoolIdForBinding: string | null
  effectivePoolObj: ProxyPool | null
  selectedSlot: ProxySlot | null
  enforceCnLeak: boolean
  selectedSlotPeerNames: readonly string[]
  maxAccountsPerProxy: number
}) {
  const peerCount = props.selectedSlotPeerNames.length
  return (
    <>
      {props.isPoolBindingSelection && (
        <div className="mt-2 rounded-lg border border-accent-500/25 bg-accent-50/50 px-2.5 py-1.5 text-[11px] leading-4 text-ink-secondary">
          已按代理池「{props.effectivePoolObj?.name ?? props.selectedPoolIdForBinding}」绑定
          {props.selectedSlot
            ? `，当前池内选用节点：${props.selectedSlot.label || `${props.selectedSlot.host}:${props.selectedSlot.port}`}`
            : props.enforceCnLeak
              ? '（启动时将自动从池内挑选最优未送中节点）'
              : '（启动时将自动从池内挑选最优可用节点）'}
          。
        </div>
      )}

      {peerCount > 0 && (
        <div className="mt-2 rounded-lg border border-line bg-sunken/70 px-2.5 py-1.5 text-[11px] leading-4 text-ink-secondary">
          当前已有 {peerCount} 个其他账号使用该 IP（{props.selectedSlotPeerNames.join('、')}）
          {props.maxAccountsPerProxy > 0
            ? `，上限 ${props.maxAccountsPerProxy} 个`
            : '，已不限号数'}
          。各账号 Cookie / 存储与浏览器指纹完全隔离；若该代理被熔断隔离，同代理账号将同步断网保护。
        </div>
      )}
    </>
  )
}

export function AccountProxySection(props: AccountProxySectionProps) {
  return (
    <div className="rounded-xl border border-line bg-main p-3.5">
      <div className="mb-2 flex items-center justify-between">
        <label className="flex items-center gap-1.5 text-[12.5px] font-medium text-ink">
          <ShieldCheck className="size-4 text-status-online-ink" />
          {getProxyHeaderLabel(props.maxAccountsPerProxy)}
        </label>
        <button
          type="button"
          onClick={props.onOpenProxySettings}
          className="text-[11.5px] font-medium text-accent-500 hover:underline"
        >
          管理代理池 ({props.availableSlots.length} 可选)
        </button>
      </div>

      <select
        value={props.proxySelection}
        onChange={(e) => props.onSelectProxy(e.target.value)}
        className="w-full rounded-lg border border-line-strong bg-surface px-3 py-2 text-[12.5px] text-ink"
      >
        {!props.isEditing && props.availableSlots.length > 0 && (
          <option value="auto">
            自动分配最优代理槽位（推荐 · 首选{' '}
            {formatProxyOption(
              props.availableSlots[0]!,
              props.maxAccountsPerProxy,
              props.ipUsageBySlotId.get(props.availableSlots[0]!.id)?.count ?? 0
            )}
            ）
          </option>
        )}
        <option value="none">暂不绑定代理（仅限测试或稍后绑定）</option>

        {props.proxyPools.length > 0 && (
          <optgroup label="按代理池绑定（从该池内自动择优分配）">
            {props.proxyPools.map((pool) => {
              const st = props.poolStatsById.get(pool.id) ?? { healthy: 0, clean: 0, failed: 0 }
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

        {props.groupedSlotsByPool.map(({ pool, slots }) => (
          <optgroup key={pool.id} label={`代理池：${pool.name}（${slots.length} 节点）`}>
            {slots.map((slot) => (
              <option key={slot.id} value={slot.id}>
                {formatProxyOption(
                  slot,
                  props.maxAccountsPerProxy,
                  props.ipUsageBySlotId.get(slot.id)?.count ?? 0,
                  props.editingAccountId
                )}
              </option>
            ))}
          </optgroup>
        ))}
      </select>

      <ProxySelectionNotices
        isPoolBindingSelection={props.isPoolBindingSelection}
        selectedPoolIdForBinding={props.selectedPoolIdForBinding}
        effectivePoolObj={props.effectivePoolObj}
        selectedSlot={props.selectedSlot}
        enforceCnLeak={props.enforceCnLeak}
        selectedSlotPeerNames={props.selectedSlotPeerNames}
        maxAccountsPerProxy={props.maxAccountsPerProxy}
      />

      {props.proxySelection !== 'none' && props.effectivePoolObj && (
        <div className="mt-3 flex items-start justify-between gap-3">
          <label className="flex cursor-pointer items-start gap-2 text-[12px] text-ink-secondary">
            <input
              type="checkbox"
              checked={props.effectiveAutoFailoverChecked}
              onChange={(e) => props.onAutoFailoverChange(e.target.checked)}
              className="mt-0.5 accent-accent-600"
            />
            <span>
              <strong className="font-medium text-ink">
                {props.enforceCnLeak
                  ? '节点不可用或送中时，自动切换同池下一个未送中节点（可选）'
                  : '节点不可用时，自动切换同池下一个可用节点（可选）'}
              </strong>
              <span className="block text-[11px] text-ink-muted">
                {getFailoverDescription(
                  props.autoFailoverOverride,
                  props.effectivePoolObj,
                  props.enforceCnLeak
                )}
              </span>
            </span>
          </label>
        </div>
      )}

      <div className="mt-3 flex items-start justify-between gap-3">
        <label className="flex cursor-pointer items-start gap-2 text-[12px] text-ink-secondary">
          <input
            type="checkbox"
            checked={props.strictProxyOnly}
            onChange={(e) => props.onStrictProxyOnlyChange(e.target.checked)}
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

      {!props.strictProxyOnly && (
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
          checked={props.pinned}
          onChange={(e) => props.onPinnedChange(e.target.checked)}
          className="accent-accent-600"
        />
        <span>创建后置顶常驻热保活 (Pin)，切号永不休眠重载</span>
      </label>
    </div>
  )
}
