/**
 * Multi-proxy-pool manager card with pool filter tabs, scoped toolbar, and proxy slot list.
 *
 * Responsibility: filter proxy slots by pool, render pool create/edit forms, and trigger batch probe or auto-assign
 * Features: multi-proxy pools, pool filter pills, batch health & CN-leak probing, auto-assign
 * Depends on: react, lucide-react, proxyPool, types, cn, useAppStore, ProxyPoolConfigEditors, ProxySlotRow
 */

import { useState } from 'react'
import { Activity, FolderPlus, Layers, Link2, ShieldCheck } from 'lucide-react'
import {
  clampMaxAccountsPerProxy,
  getSlotAssignedAccountIds,
  normalizeSlotPoolId
} from '@shared/proxyPool'
import type { ProxyPool, ProxySlot } from '@shared/types'
import { cn } from '@/lib/cn'
import { useAppStore } from '@/store/useAppStore'
import {
  ActivePoolConfigEditor,
  CreateProxyPoolForm,
  type PoolSyncOptions
} from './ProxyPoolConfigEditors'
import { ProxySlotRow } from './ProxySlotRow'

function summarizeSlotCounts(
  visibleProxies: readonly ProxySlot[],
  isUnlimitedCap: boolean,
  savedMaxPerProxy: number
) {
  let free = 0
  let shared = 0
  let full = 0
  let quarantined = 0
  for (const p of visibleProxies) {
    if (p.status === 'quarantined') {
      quarantined += 1
      continue
    }
    if (p.status === 'error') continue
    const count = getSlotAssignedAccountIds(p).length
    if (count === 0) free += 1
    else if (isUnlimitedCap || count < savedMaxPerProxy) shared += 1
    else full += 1
  }
  return { free, shared, full, quarantined }
}

function PoolFilterPills(props: {
  proxyPools: readonly ProxyPool[]
  totalProxyCount: number
  slotCountByPoolId: ReadonlyMap<string, number>
  selectedPoolFilter: string
  onSelect: (poolId: string) => void
}) {
  const { proxyPools, totalProxyCount, slotCountByPoolId, selectedPoolFilter, onSelect } = props
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <button
        type="button"
        onClick={() => onSelect('all')}
        className={cn(
          'press inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-[12px] font-medium transition-colors',
          selectedPoolFilter === 'all'
            ? 'border-accent-500 bg-accent-600 text-accent-fg'
            : 'border-line bg-main text-ink-secondary hover:border-line-strong hover:text-ink'
        )}
      >
        <span>全部代理池</span>
        <span
          className={cn(
            'rounded-full px-1.5 py-0.2 text-[10.5px] tabular-nums',
            selectedPoolFilter === 'all' ? 'bg-white/20 text-accent-fg' : 'bg-sunken text-ink-muted'
          )}
        >
          {totalProxyCount}
        </span>
      </button>

      {proxyPools.map((pool) => {
        const count = slotCountByPoolId.get(pool.id) ?? 0
        const selected = selectedPoolFilter === pool.id
        return (
          <button
            key={pool.id}
            type="button"
            onClick={() => onSelect(pool.id)}
            className={cn(
              'press inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-[12px] font-medium transition-colors',
              selected
                ? 'border-accent-500 bg-accent-600 text-accent-fg'
                : 'border-line bg-main text-ink-secondary hover:border-line-strong hover:text-ink'
            )}
          >
            <span>{pool.name}</span>
            {pool.subscriptionUrl && (
              <Link2 className={cn('size-3', selected ? 'text-accent-fg/90' : 'text-accent-500')} />
            )}
            {pool.autoFailover && (
              <span
                className={cn(
                  'rounded px-1 py-0.2 text-[9.5px] font-semibold',
                  selected
                    ? 'bg-white/20 text-accent-fg'
                    : 'bg-status-online/14 text-status-online-ink'
                )}
              >
                自动切
              </span>
            )}
            <span
              className={cn(
                'rounded-full px-1.5 py-0.2 text-[10.5px] tabular-nums',
                selected ? 'bg-white/20 text-accent-fg' : 'bg-sunken text-ink-muted'
              )}
            >
              {count}
            </span>
          </button>
        )
      })}
    </div>
  )
}

function ScopedSlotToolbar(props: {
  activePool: ProxyPool | null
  visibleCount: number
  statusSummary: string
  isUnlimitedCap: boolean
  savedMaxPerProxy: number
  probingAll: boolean
  onProbeAll: () => void
  onAutoAssign: () => void
}) {
  const { activePool, visibleCount, isUnlimitedCap, savedMaxPerProxy, probingAll } = props
  const probeLabel = probingAll
    ? '探活与送中检测中…'
    : activePool
      ? '探活本池 + 送中检测'
      : '全部探活 + 送中检测'

  return (
    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line bg-main/40 px-4 py-2.5">
      <div className="flex flex-wrap items-center gap-2 text-[12px]">
        <span className="font-semibold text-ink">
          {activePool ? `${activePool.name} 槽位` : '全部槽位'} ({visibleCount})
        </span>
        <span className="text-[11.5px] text-ink-muted">{props.statusSummary}</span>
      </div>

      <div className="flex flex-wrap items-center gap-1.5">
        <button
          type="button"
          disabled={probingAll || visibleCount === 0}
          onClick={props.onProbeAll}
          className="press inline-flex items-center gap-1.5 rounded-lg border border-line-strong bg-surface px-2.5 py-1 text-[11.5px] font-medium text-ink hover:bg-hover disabled:opacity-50"
        >
          <Activity className={cn('size-3.5', probingAll && 'animate-pulse')} />
          {probeLabel}
        </button>

        <button
          type="button"
          disabled={visibleCount === 0}
          onClick={props.onAutoAssign}
          title={
            isUnlimitedCap
              ? '优先均衡分散到空闲/未送中代理，不限制每条代理上限'
              : `按当前上限（每条代理最多 ${savedMaxPerProxy} 个账号）优先分散绑定未分配账号`
          }
          className="press inline-flex items-center gap-1.5 rounded-lg border border-line-strong bg-surface px-2.5 py-1 text-[11.5px] font-medium text-ink hover:bg-hover disabled:opacity-50"
        >
          <ShieldCheck className="size-3.5 text-status-online-ink" />
          {activePool ? '用本池自动分配未绑号' : '自动分配未绑定账号'}
        </button>
      </div>
    </div>
  )
}

/** Outlives the pool editor, which is reused across pools and unmounted under "all pools". */
function usePoolSyncState() {
  const [syncingPoolIds, setSyncingPoolIds] = useState<readonly string[]>([])
  const [options, setOptions] = useState<PoolSyncOptions>({
    probeAfterSync: true,
    pruneUnboundRemoved: false
  })
  const setSyncing = (poolId: string, syncing: boolean) =>
    setSyncingPoolIds((prev) => (syncing ? [...prev, poolId] : prev.filter((id) => id !== poolId)))
  return { syncingPoolIds, setSyncing, options, setOptions }
}

export function ProxyPoolManagerCard(props: {
  selectedPoolFilter: string
  onSelectPoolFilter: (poolId: string) => void
}) {
  const { selectedPoolFilter, onSelectPoolFilter } = props
  const maxPerProxyRaw = useAppStore((s) => s.settings.isolation.maxAccountsPerProxy)
  const accounts = useAppStore((s) => s.accounts)
  const proxies = useAppStore((s) => s.proxies)
  const proxyPools = useAppStore((s) => s.proxyPools)
  const runtimeStatus = useAppStore((s) => s.runtimeStatus)
  const moveSlotsToPool = useAppStore((s) => s.moveSlotsToPool)
  const probeProxy = useAppStore((s) => s.probeProxy)
  const probeAllProxies = useAppStore((s) => s.probeAllProxies)
  const autoAssignProxies = useAppStore((s) => s.autoAssignProxies)
  const quarantineProxy = useAppStore((s) => s.quarantineProxy)
  const unquarantineProxy = useAppStore((s) => s.unquarantineProxy)
  const removeProxy = useAppStore((s) => s.removeProxy)

  const [creatingPool, setCreatingPool] = useState(false)
  const [probingAll, setProbingAll] = useState(false)
  const [probingSlotId, setProbingSlotId] = useState<string | null>(null)
  const poolSync = usePoolSyncState()

  const savedMaxPerProxy = clampMaxAccountsPerProxy(maxPerProxyRaw)
  const isUnlimitedCap = savedMaxPerProxy === 0
  const poolById = new Map(proxyPools.map((pool) => [pool.id, pool]))
  const accountNameById = new Map(accounts.map((a) => [a.id, a.name]))
  const slotCountByPoolId = new Map<string, number>()
  for (const slot of proxies) {
    const pid = normalizeSlotPoolId(slot.poolId)
    slotCountByPoolId.set(pid, (slotCountByPoolId.get(pid) ?? 0) + 1)
  }

  const activePool =
    selectedPoolFilter !== 'all' ? (poolById.get(selectedPoolFilter) ?? null) : null
  const visibleProxies = activePool
    ? proxies.filter((slot) => normalizeSlotPoolId(slot.poolId) === activePool.id)
    : proxies
  const counts = summarizeSlotCounts(visibleProxies, isUnlimitedCap, savedMaxPerProxy)
  const statusSummary = isUnlimitedCap
    ? `空闲 ${counts.free} · 使用中 ${counts.shared} · 已熔断隔离 ${counts.quarantined}`
    : `空闲 ${counts.free}${savedMaxPerProxy > 1 ? ` · 可复用 ${counts.shared}` : ''} · 已满 ${counts.full} · 已熔断隔离 ${counts.quarantined}`

  const handleProbeAll = async () => {
    setProbingAll(true)
    try {
      await probeAllProxies(activePool ? visibleProxies.map((s) => s.id) : undefined)
    } finally {
      setProbingAll(false)
    }
  }

  const handleProbeOne = async (slotId: string) => {
    setProbingSlotId(slotId)
    try {
      await probeProxy(slotId)
    } finally {
      setProbingSlotId(null)
    }
  }

  return (
    <div className="overflow-hidden rounded-2xl border border-line bg-surface shadow-card">
      <div className="space-y-3 border-b border-line p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Layers className="size-4 text-accent-500" />
            <h3 className="text-[13.5px] font-semibold text-ink">代理池管理与槽位列表</h3>
            <span className="rounded-full bg-sunken px-2 py-0.5 text-[11px] font-medium text-ink-secondary">
              {proxyPools.length || 1} 个代理池 · 共 {proxies.length} 节点
            </span>
          </div>
          <button
            type="button"
            onClick={() => setCreatingPool((v) => !v)}
            className="press inline-flex items-center gap-1.5 rounded-xl bg-accent-600 px-3 py-1.5 text-[12px] font-medium text-accent-fg hover:bg-accent-700"
          >
            <FolderPlus className="size-3.5" />
            {creatingPool ? '收起新建表单' : '新建代理池'}
          </button>
        </div>

        {creatingPool && (
          <CreateProxyPoolForm
            onCreated={(poolId) => {
              onSelectPoolFilter(poolId)
              setCreatingPool(false)
            }}
            onCancel={() => setCreatingPool(false)}
          />
        )}

        <PoolFilterPills
          proxyPools={proxyPools}
          totalProxyCount={proxies.length}
          slotCountByPoolId={slotCountByPoolId}
          selectedPoolFilter={selectedPoolFilter}
          onSelect={onSelectPoolFilter}
        />

        {activePool && (
          <ActivePoolConfigEditor
            pool={activePool}
            slotCount={visibleProxies.length}
            syncing={poolSync.syncingPoolIds.includes(activePool.id)}
            syncOptions={poolSync.options}
            onSyncingChange={poolSync.setSyncing}
            onSyncOptionsChange={poolSync.setOptions}
            onDeleted={() => onSelectPoolFilter('all')}
          />
        )}
      </div>

      <ScopedSlotToolbar
        activePool={activePool}
        visibleCount={visibleProxies.length}
        statusSummary={statusSummary}
        isUnlimitedCap={isUnlimitedCap}
        savedMaxPerProxy={savedMaxPerProxy}
        probingAll={probingAll}
        onProbeAll={() => void handleProbeAll()}
        onAutoAssign={() => void autoAssignProxies(activePool?.id)}
      />

      {visibleProxies.length === 0 ? (
        <div className="py-10 text-center text-[12.5px] text-ink-faint">
          {activePool
            ? `代理池「${activePool.name}」暂无节点，可在上方订阅导入或点击「一键刷新订阅」拉取节点`
            : '代理池为空，请在上方导入 Clash 订阅、OpenVPN 配置或静态代理'}
        </div>
      ) : (
        <div className="divide-y divide-line">
          {visibleProxies.map((slot) => {
            const slotPoolId = normalizeSlotPoolId(slot.poolId)
            return (
              <ProxySlotRow
                key={slot.id}
                slot={slot}
                showPoolTag={selectedPoolFilter === 'all' && proxyPools.length > 1}
                poolName={poolById.get(slotPoolId)?.name ?? '默认代理池'}
                proxyPools={proxyPools}
                accounts={accounts}
                allProxies={proxies}
                accountNameById={accountNameById}
                runtimeAccounts={runtimeStatus?.accounts}
                isUnlimitedCap={isUnlimitedCap}
                savedMaxPerProxy={savedMaxPerProxy}
                isProbing={probingSlotId === slot.id}
                onMoveToPool={(id, targetPool) => void moveSlotsToPool([id], targetPool)}
                onProbe={(id) => void handleProbeOne(id)}
                onQuarantine={(id) => void quarantineProxy(id, '手动熔断隔离')}
                onUnquarantine={(id) => void unquarantineProxy(id)}
                onRemove={(id) => void removeProxy(id)}
              />
            )
          })}
        </div>
      )}
    </div>
  )
}
