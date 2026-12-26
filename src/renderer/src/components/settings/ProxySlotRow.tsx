/**
 * Single proxy slot row component showing protocol, exit IP usage, CN-leak badges, and slot actions.
 *
 * Responsibility: render one proxy slot entry inside the proxy pool list with probe, move, quarantine, and delete actions
 * Features: IP sharing badge, CN-leak/mismatch badges, slot probing & quarantine controls
 * Depends on: lucide-react, nodeError, proxyIpUsage, proxyPool, types, cn
 */

import { RefreshCw, RotateCcw, ShieldAlert, ShieldCheck, Trash2 } from 'lucide-react'
import { describeNodeError } from '@shared/nodeError'
import { getSlotIpUsage } from '@shared/proxyIpUsage'
import { getSlotAssignedAccountIds, normalizeSlotPoolId } from '@shared/proxyPool'
import type { AccountRuntimeSnapshot, MuseAccount, ProxyPool, ProxySlot } from '@shared/types'
import { cn } from '@/lib/cn'

function getSlotStatusBadge(
  slot: ProxySlot,
  assignedCount: number,
  isUnlimitedCap: boolean,
  savedMaxPerProxy: number
): { label: string; cls: string } {
  if (slot.status === 'quarantined') {
    return { label: '已熔断隔离', cls: 'bg-status-error/14 text-status-error-ink' }
  }
  if (slot.status === 'error') {
    return { label: '异常', cls: 'bg-status-attention/15 text-status-attention-ink' }
  }
  if (assignedCount === 0) {
    return { label: '空闲', cls: 'bg-status-online/12 text-status-online-ink' }
  }
  if (isUnlimitedCap) {
    return {
      label: `${assignedCount} 号在用`,
      cls:
        assignedCount > 1
          ? 'bg-status-attention/15 text-status-attention-ink'
          : 'bg-accent-50 text-accent-700'
    }
  }
  if (assignedCount >= savedMaxPerProxy) {
    return {
      label: `已满 ${assignedCount}/${savedMaxPerProxy}`,
      cls: 'bg-accent-50 text-accent-700'
    }
  }
  return {
    label: `共享 ${assignedCount}/${savedMaxPerProxy}`,
    cls: 'bg-status-online/12 text-status-online-ink'
  }
}

function SlotCnLeakBadge({ slot }: { slot: ProxySlot }) {
  if (slot.lastCnLeakStatus === 'cn_leaked') {
    return (
      <span className="inline-flex items-center gap-1 rounded-full bg-status-error/14 px-2 py-0.2 text-[10.5px] font-semibold text-status-error-ink">
        <ShieldAlert className="size-3" />
        送中 (IG:{slot.lastIgCountryCode ?? 'CN'})
      </span>
    )
  }
  if (slot.lastCnLeakStatus === 'clean' && slot.lastError) {
    return (
      <span
        title="节点最近一次连接失败，未送中是之前的检测结果，恢复连接后会重新确认"
        className="rounded-full bg-sunken px-2 py-0.2 text-[10.5px] text-ink-faint"
      >
        连接失败 · 上次未送中 (IG:{slot.lastIgCountryCode ?? '--'})
      </span>
    )
  }
  if (slot.lastCnLeakStatus === 'clean' && !slot.lastError) {
    const isRegionMismatch = Boolean(
      slot.lastCountry && slot.lastIgCountryCode && slot.lastCountry !== slot.lastIgCountryCode
    )
    if (isRegionMismatch) {
      return (
        <span
          title={`未送中，但 Meta 识别地区 (${slot.lastIgCountryCode}) 与代理出口国家 (${slot.lastCountry}) 不一致`}
          className="inline-flex items-center gap-1 rounded-full bg-status-attention/15 px-2 py-0.2 text-[10.5px] font-semibold text-status-attention-ink"
        >
          <ShieldAlert className="size-3" />
          地区错配 (IG:{slot.lastIgCountryCode}≠{slot.lastCountry})
        </span>
      )
    }
    return (
      <span className="inline-flex items-center gap-1 rounded-full bg-status-online/14 px-2 py-0.2 text-[10.5px] font-semibold text-status-online-ink">
        <ShieldCheck className="size-3" />
        未送中 (IG:{slot.lastIgCountryCode ?? '--'})
      </span>
    )
  }
  if (slot.lastCnLeakStatus === 'unknown') {
    return (
      <span
        title={slot.lastCnLeakError}
        className="rounded-full bg-sunken px-1.5 py-0.2 text-[10.5px] text-ink-faint"
      >
        IG 未知
      </span>
    )
  }
  return null
}

function SlotActionControls(props: {
  slot: ProxySlot
  slotPoolId: string
  proxyPools: readonly ProxyPool[]
  isProbing: boolean
  onMoveToPool: (slotId: string, poolId: string) => void
  onProbe: (slotId: string) => void
  onQuarantine: (slotId: string) => void
  onUnquarantine: (slotId: string) => void
  onRemove: (slotId: string) => void
}) {
  const { slot, slotPoolId, proxyPools, isProbing } = props
  return (
    <div className="flex shrink-0 items-center gap-1.5">
      {proxyPools.length > 1 && (
        <select
          value={slotPoolId}
          onChange={(e) => {
            if (e.target.value !== slotPoolId) props.onMoveToPool(slot.id, e.target.value)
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
        disabled={isProbing}
        onClick={() => props.onProbe(slot.id)}
        title="探测出口 IP、延迟与 Instagram 送中状态"
        className="press-icon rounded-lg p-1.5 text-ink-muted hover:bg-hover hover:text-ink"
      >
        <RefreshCw className={cn('size-3.5', isProbing && 'animate-spin')} />
      </button>

      {slot.status === 'quarantined' ? (
        <button
          type="button"
          onClick={() => props.onUnquarantine(slot.id)}
          title="解除该代理槽位的熔断隔离状态"
          className="press inline-flex items-center gap-1 rounded-full border border-status-online/35 bg-status-online/10 px-2.5 py-1 text-[11px] font-medium text-status-online-ink transition-colors hover:bg-status-online/18"
        >
          <RotateCcw className="size-3" />
          <span>解封</span>
        </button>
      ) : (
        <button
          type="button"
          onClick={() => props.onQuarantine(slot.id)}
          title="点击后手动熔断隔离该代理槽位，并断网保护所有同槽账号（当前节点未熔断）"
          className="press inline-flex items-center gap-1 rounded-full border border-line-strong bg-surface px-2.5 py-1 text-[11px] font-medium text-ink-secondary transition-colors hover:border-status-error/40 hover:bg-status-error/10 hover:text-status-error-ink"
        >
          <ShieldAlert className="size-3" />
          <span>手动熔断</span>
        </button>
      )}

      <button
        type="button"
        onClick={() => props.onRemove(slot.id)}
        title="删除代理槽位"
        className="press-icon rounded-lg p-1.5 text-ink-muted hover:bg-status-error/10 hover:text-status-error-ink"
      >
        <Trash2 className="size-3.5" />
      </button>
    </div>
  )
}

export interface ProxySlotRowProps {
  slot: ProxySlot
  showPoolTag: boolean
  poolName: string
  proxyPools: readonly ProxyPool[]
  accounts: readonly MuseAccount[]
  allProxies: readonly ProxySlot[]
  accountNameById: ReadonlyMap<string, string>
  runtimeAccounts?: Record<string, AccountRuntimeSnapshot>
  isUnlimitedCap: boolean
  savedMaxPerProxy: number
  isProbing: boolean
  onMoveToPool: (slotId: string, poolId: string) => void
  onProbe: (slotId: string) => void
  onQuarantine: (slotId: string) => void
  onUnquarantine: (slotId: string) => void
  onRemove: (slotId: string) => void
}

function SlotTitleLine({
  slot,
  showPoolTag,
  poolName,
  statusBadge,
  protocolLabel
}: {
  slot: ProxySlot
  showPoolTag: boolean
  poolName: string
  statusBadge: { label: string; cls: string }
  protocolLabel: string
}) {
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {showPoolTag && (
        <span className="shrink-0 rounded-md border border-line bg-sunken px-1.5 py-0.5 text-[10px] font-medium text-ink-secondary">
          {poolName}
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
          slot.coreManaged ? 'bg-accent-50 text-accent-700' : 'bg-sunken text-ink-secondary'
        )}
      >
        {protocolLabel}
      </span>
      {slot.label ? (
        <>
          <span className="truncate font-medium text-ink">{slot.label}</span>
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
  )
}

function getIpUsageDisplay(ipUsage: ReturnType<typeof getSlotIpUsage>) {
  const title =
    ipUsage.accountNames.length > 0
      ? `当前使用此 IP 的账号：${ipUsage.accountNames.join('、')}`
      : '当前无账号使用此 IP'
  const cls =
    ipUsage.count >= 2
      ? 'bg-status-attention/15 font-semibold text-status-attention-ink'
      : ipUsage.count === 1
        ? 'bg-accent-50 text-accent-700'
        : 'bg-sunken text-ink-faint'
  const text =
    ipUsage.count >= 2
      ? `${ipUsage.count} 个号共用此 IP${ipUsage.crossSlotCount > 0 ? '（含跨槽）' : ''}`
      : `${ipUsage.count} 个号用此 IP`
  return { title, cls, text }
}

function SlotMetadataLine({
  slot,
  countryCode,
  ipUsage,
  assignedNames,
  isUnlimitedCap,
  savedMaxPerProxy
}: {
  slot: ProxySlot
  countryCode?: string
  ipUsage: ReturnType<typeof getSlotIpUsage>
  assignedNames: string[]
  isUnlimitedCap: boolean
  savedMaxPerProxy: number
}) {
  const ipUsageDisplay = getIpUsageDisplay(ipUsage)
  return (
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
        title={ipUsageDisplay.title}
        className={cn(
          'inline-flex items-center rounded-full px-2 py-0.2 text-[10.5px] font-medium tabular-nums',
          ipUsageDisplay.cls
        )}
      >
        {ipUsageDisplay.text}
      </span>
      {typeof slot.lastLatencyMs === 'number' && (
        <span className="tabular-nums">{Math.round(slot.lastLatencyMs)}ms</span>
      )}
      <SlotCnLeakBadge slot={slot} />
      {assignedNames.length > 0 && (
        <span className="text-ink-secondary">
          绑定账号 ({assignedNames.length}
          {isUnlimitedCap ? '' : `/${savedMaxPerProxy}`}): {assignedNames.join('、')}
        </span>
      )}
      {slot.lastError && (
        <span className="text-status-error-ink" title={slot.lastError}>
          {describeNodeError(slot.lastError)}
        </span>
      )}
    </div>
  )
}

export function ProxySlotRow(props: ProxySlotRowProps) {
  const { slot, isUnlimitedCap, savedMaxPerProxy } = props
  const slotPoolId = normalizeSlotPoolId(slot.poolId)
  const assignedIds = getSlotAssignedAccountIds(slot)
  const assignedNames = assignedIds.map((id) => props.accountNameById.get(id) ?? id.slice(0, 8))
  const ipUsage = getSlotIpUsage(slot, props.accounts, props.allProxies, props.runtimeAccounts)
  const countryCode = slot.lastCountry?.trim().toUpperCase()
  const protocolLabel = (slot.protocol ?? slot.scheme).toUpperCase()
  const statusBadge = getSlotStatusBadge(slot, assignedIds.length, isUnlimitedCap, savedMaxPerProxy)

  return (
    <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 text-[12px]">
      <div className="min-w-0 flex-1">
        <SlotTitleLine
          slot={slot}
          showPoolTag={props.showPoolTag}
          poolName={props.poolName}
          statusBadge={statusBadge}
          protocolLabel={protocolLabel}
        />

        {slot.status === 'quarantined' && slot.quarantinedReason && (
          <div className="mt-1.5 inline-flex max-w-full items-center gap-1.5 rounded-lg border border-status-error/25 bg-status-error/8 px-2 py-0.5 text-[11px] text-status-error-ink">
            <ShieldAlert className="size-3 shrink-0" />
            <span className="truncate">隔离原因：{slot.quarantinedReason}</span>
          </div>
        )}

        <SlotMetadataLine
          slot={slot}
          countryCode={countryCode}
          ipUsage={ipUsage}
          assignedNames={assignedNames}
          isUnlimitedCap={isUnlimitedCap}
          savedMaxPerProxy={savedMaxPerProxy}
        />
      </div>

      <SlotActionControls
        slot={slot}
        slotPoolId={slotPoolId}
        proxyPools={props.proxyPools}
        isProbing={props.isProbing}
        onMoveToPool={props.onMoveToPool}
        onProbe={props.onProbe}
        onQuarantine={props.onQuarantine}
        onUnquarantine={props.onUnquarantine}
        onRemove={props.onRemove}
      />
    </div>
  )
}
