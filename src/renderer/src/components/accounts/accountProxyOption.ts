/**
 * Pure formatting and sorting helpers for account proxy slot and pool selection.
 *
 * Responsibility: format proxy option labels, filter/rank available slots, and aggregate pool stats
 * Features: multi-pool proxy management, per-IP usage display
 * Depends on: proxyIpUsage, proxyPool
 */

import { getSlotIpUsage } from '@shared/proxyIpUsage'
import {
  DEFAULT_PROXY_POOL_ID,
  getSlotAssignedAccountIds,
  normalizeSlotPoolId
} from '@shared/proxyPool'
import type { AccountRuntimeSnapshot, MuseAccount, ProxyPool, ProxySlot } from '@shared/types'

export type SlotIpUsage = ReturnType<typeof getSlotIpUsage>

export const POOL_OPTION_PREFIX = 'pool:'

export interface PoolHealthSummary {
  healthy: number
  clean: number
  failed: number
}

export interface GroupedPoolSlots {
  pool: ProxyPool
  slots: ProxySlot[]
}

function formatCnTag(slot: ProxySlot, country?: string): string {
  if (slot.lastCnLeakStatus === 'cn_leaked') return ' [⚠️送中]'
  if (slot.lastCnLeakStatus !== 'clean' || !slot.lastIgCountryCode) return ''
  if (country && slot.lastIgCountryCode !== country) {
    return ` [IG:${slot.lastIgCountryCode}≠${country}]`
  }
  return ` [IG:${slot.lastIgCountryCode}]`
}

function formatCapacityTag(
  maxPerProxy: number,
  isCurrent: boolean,
  assignedCount: number,
  effectiveCount: number
): string {
  if (maxPerProxy === 0) {
    if (isCurrent) {
      return effectiveCount > 1
        ? ` [当前 · 共 ${effectiveCount} 个号用此 IP]`
        : ' [当前 · 1 个号用此 IP]'
    }
    if (effectiveCount === 0) return ' [空闲 · 0 个号用此 IP]'
    return ` [当前 ${effectiveCount} 个号用此 IP]`
  }
  if (maxPerProxy > 1) {
    if (isCurrent) return ` [当前 · ${assignedCount}/${maxPerProxy} 号]`
    if (assignedCount === 0) return ` [空闲 0/${maxPerProxy}]`
    return ` [共享 ${assignedCount}/${maxPerProxy} 号]`
  }
  return isCurrent ? ' [当前]' : ''
}

export function formatProxyOption(
  slot: ProxySlot,
  maxPerProxy: number,
  ipUsageCount: number,
  currentAccountId?: string
): string {
  const country = slot.lastCountry?.trim().toUpperCase()
  const protoTag = slot.coreManaged && slot.protocol ? `[${slot.protocol.toUpperCase()}] ` : ''
  const cnTag = formatCnTag(slot, country)
  const failedTag = slot.lastError ? ' [⚠️上次连接失败]' : ''
  const region = country ? `[${country}] ` : ''
  const latency = slot.lastLatencyMs ? ` · ${Math.round(slot.lastLatencyMs)}ms` : ''
  const name = slot.label
    ? `${slot.label} (${slot.host}:${slot.port})`
    : `${slot.scheme}://${slot.host}:${slot.port}`
  const assignedIds = getSlotAssignedAccountIds(slot)
  const isCurrent = Boolean(currentAccountId && assignedIds.includes(currentAccountId))
  const effectiveCount = Math.max(assignedIds.length, ipUsageCount)
  const capacityTag = formatCapacityTag(maxPerProxy, isCurrent, assignedIds.length, effectiveCount)
  return `${protoTag}${region}${name}${latency}${failedTag}${cnTag}${capacityTag}`
}

export function getAccountProxySelection(account: MuseAccount): string {
  if (account.proxyPoolId) return `${POOL_OPTION_PREFIX}${account.proxyPoolId}`
  return account.proxySlotId ?? 'none'
}

export function buildIpUsageBySlotId(
  proxies: readonly ProxySlot[],
  accounts: readonly MuseAccount[],
  runtimeAccounts?: Record<string, AccountRuntimeSnapshot>
): Map<string, SlotIpUsage> {
  const map = new Map<string, SlotIpUsage>()
  for (const slot of proxies) {
    map.set(slot.id, getSlotIpUsage(slot, accounts, proxies, runtimeAccounts))
  }
  return map
}

function getCnLeakRank(status?: ProxySlot['lastCnLeakStatus']): number {
  if (status === 'clean') return 0
  if (status === 'cn_leaked') return 2
  return 1
}

export function getAvailableSortedSlots(
  proxies: readonly ProxySlot[],
  editingAccount: MuseAccount | null,
  maxAccountsPerProxy: number,
  ipUsageBySlotId: ReadonlyMap<string, SlotIpUsage>
): ProxySlot[] {
  const filtered = proxies.filter((slot) => {
    if (slot.status === 'quarantined') return false
    if (editingAccount && slot.id === editingAccount.proxySlotId) return true
    if (slot.status === 'error') return false
    if (maxAccountsPerProxy === 0) return true
    return getSlotAssignedAccountIds(slot).length < maxAccountsPerProxy
  })

  return [...filtered].sort((a, b) => {
    const currentDiff =
      (editingAccount?.proxySlotId === a.id ? 0 : 1) -
      (editingAccount?.proxySlotId === b.id ? 0 : 1)
    if (currentDiff !== 0) return currentDiff
    const failedDiff = Number(Boolean(a.lastError)) - Number(Boolean(b.lastError))
    if (failedDiff !== 0) return failedDiff
    const cnDiff = getCnLeakRank(a.lastCnLeakStatus) - getCnLeakRank(b.lastCnLeakStatus)
    if (cnDiff !== 0) return cnDiff
    const aCount = ipUsageBySlotId.get(a.id)?.count ?? getSlotAssignedAccountIds(a).length
    const bCount = ipUsageBySlotId.get(b.id)?.count ?? getSlotAssignedAccountIds(b).length
    if (aCount !== bCount) return aCount - bCount
    return a.createdAt - b.createdAt
  })
}

export function groupSlotsByPool(
  proxyPools: readonly ProxyPool[],
  availableSlots: readonly ProxySlot[]
): GroupedPoolSlots[] {
  const poolOrder: readonly ProxyPool[] =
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
    .map((pool) => ({ pool, slots: byPool.get(pool.id) ?? [] }))
    .filter((group) => group.slots.length > 0)
}

export function computePoolHealthStats(
  proxies: readonly ProxySlot[]
): Map<string, PoolHealthSummary> {
  const map = new Map<string, PoolHealthSummary>()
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
}
