/**
 * Parsed subscription node preview, CN-leak filter bar, and target-pool import footer.
 *
 * Responsibility: render parsed nodes, probe/CN-leak statuses, quick filters, and pool import controls
 * Features: subscription import, CN-leak check, multi-pool proxy management
 * Depends on: nodeError (error formatting), useSubscriptionImport (filter and stats types)
 */

import { Activity, Plus, ShieldAlert, ShieldCheck } from 'lucide-react'
import { describeNodeError } from '@shared/nodeError'
import type {
  ParsedSubscriptionNodeSummary,
  ProxyPool,
  ProxyProbeResult,
  SubscriptionPreviewResult
} from '@shared/types'
import { cn } from '@/lib/cn'
import {
  CREATE_NEW_POOL_VALUE,
  type NodeFilter,
  type SubscriptionStats
} from './useSubscriptionImport'

const MAX_DISPLAYED_WARNINGS = 3

function formatProtocolBadge(protocol: string): string {
  switch (protocol.toLowerCase()) {
    case 'hysteria2':
      return 'HY2'
    case 'hysteria':
      return 'HY1'
    case 'wireguard':
      return 'WG'
    case 'openvpn':
      return 'OPENVPN'
    case 'anytls':
      return 'ANYTLS'
    default:
      return protocol.toUpperCase()
  }
}

function ProbeCnLeakBadge({ probe }: { probe: ProxyProbeResult }) {
  if (probe.cnLeakStatus === 'cn_leaked') {
    return (
      <span className="inline-flex items-center gap-1 rounded-full bg-status-error/15 px-2 py-0.5 text-[10.5px] font-semibold text-status-error-ink">
        <ShieldAlert className="size-3" />
        送中 (IG:{probe.igCountryCode ?? 'CN'})
      </span>
    )
  }
  if (probe.cnLeakStatus !== 'clean') {
    return (
      <span
        title={probe.cnLeakError}
        className="rounded-full bg-sunken px-2 py-0.5 text-[10.5px] text-ink-muted"
      >
        IG 未知
      </span>
    )
  }
  const hasGeoMismatch = Boolean(
    probe.country && probe.igCountryCode && probe.country !== probe.igCountryCode
  )
  if (hasGeoMismatch) {
    return (
      <span
        title={`未送中，但 Meta 识别地区 (${probe.igCountryCode}) 与出口国家 (${probe.country}) 不一致，可能影响部分地区功能`}
        className="inline-flex items-center gap-1 rounded-full bg-status-attention/15 px-2 py-0.5 text-[10.5px] font-semibold text-status-attention-ink"
      >
        <ShieldAlert className="size-3" />
        地区错配 (IG:{probe.igCountryCode}≠{probe.country})
      </span>
    )
  }
  return (
    <span className="inline-flex items-center gap-1 rounded-full bg-status-online/14 px-2 py-0.5 text-[10.5px] font-semibold text-status-online-ink">
      <ShieldCheck className="size-3" />
      未送中 (IG:{probe.igCountryCode})
    </span>
  )
}

function PreviewNodeStatus({
  node,
  probe
}: {
  node: ParsedSubscriptionNodeSummary
  probe?: ProxyProbeResult
}) {
  if (!node.supported) {
    return (
      <span className="text-[10.5px] text-status-error-ink">
        {node.unsupportedReason ?? '不支持'}
      </span>
    )
  }
  if (!probe) return <span className="text-[10.5px] text-ink-faint">待检测</span>
  if (!probe.ok) {
    return (
      <span
        title={probe.error}
        className="max-w-[180px] truncate rounded bg-status-error/12 px-1.5 py-0.5 text-[10.5px] text-status-error-ink"
      >
        不可用 · {describeNodeError(probe.error)}
      </span>
    )
  }
  return (
    <>
      {probe.country && (
        <span className="rounded border border-line bg-sunken px-1.5 py-0.2 font-mono text-[10px] font-semibold text-ink-secondary">
          {probe.country}
        </span>
      )}
      {probe.exitIp && (
        <span className="hidden font-mono text-[10.5px] text-ink-muted md:inline">
          {probe.exitIp}
        </span>
      )}
      {typeof probe.latencyMs === 'number' && (
        <span className="font-mono text-[10.5px] text-ink-muted tabular-nums">
          {Math.round(probe.latencyMs)}ms
        </span>
      )}
      <ProbeCnLeakBadge probe={probe} />
    </>
  )
}

function PreviewNodeRow({
  node,
  probe,
  checked,
  onToggle
}: {
  node: ParsedSubscriptionNodeSummary
  probe?: ProxyProbeResult
  checked: boolean
  onToggle: (node: ParsedSubscriptionNodeSummary) => void
}) {
  return (
    <label
      className={cn(
        'flex cursor-pointer flex-wrap items-center justify-between gap-2 px-3 py-2 text-[11.5px] transition-colors hover:bg-hover/60',
        !node.supported && 'cursor-not-allowed opacity-55'
      )}
    >
      <div className="flex min-w-0 flex-1 items-center gap-2">
        <input
          type="checkbox"
          disabled={!node.supported}
          checked={checked}
          onChange={() => onToggle(node)}
          className="accent-accent-600"
        />
        <span className="shrink-0 rounded bg-accent-50 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-accent-700">
          {formatProtocolBadge(node.protocol)}
        </span>
        <span className="truncate font-medium text-ink">{node.name}</span>
        {node.protocolDetail && (
          <span className="hidden shrink-0 rounded bg-sunken px-1.5 py-0.5 font-mono text-[10px] text-ink-muted sm:inline">
            {node.protocolDetail}
          </span>
        )}
        <span className="truncate font-mono text-[10.5px] text-ink-faint">
          {node.host}:{node.port}
        </span>
      </div>

      <div className="flex shrink-0 items-center gap-1.5">
        <PreviewNodeStatus node={node} probe={probe} />
      </div>
    </label>
  )
}

function PreviewToolbar(props: {
  preview: SubscriptionPreviewResult
  stats: SubscriptionStats
  selectedCount: number
  checking: boolean
  onCheckSelected: () => void
  onCheckAll: () => void
}) {
  const { preview, stats, selectedCount, checking } = props
  return (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div className="flex flex-wrap items-center gap-1.5 text-[11.5px]">
        <span className="font-semibold text-ink">
          解析结果：{stats.total} 节点
          {preview.sourceLabel ? ` (${preview.sourceLabel})` : ''}
        </span>
        {stats.reachable > 0 && (
          <span className="rounded-md bg-sunken px-1.5 py-0.5 text-ink-secondary">
            可用 {stats.reachable}
          </span>
        )}
        {stats.clean > 0 && (
          <span className="rounded-md bg-status-online/12 px-1.5 py-0.5 font-medium text-status-online-ink">
            未送中 {stats.clean}
          </span>
        )}
        {stats.cnLeaked > 0 && (
          <span className="rounded-md bg-status-error/14 px-1.5 py-0.5 font-medium text-status-error-ink">
            送中(CN) {stats.cnLeaked}
          </span>
        )}
        {stats.failed > 0 && (
          <span className="rounded-md bg-status-attention/14 px-1.5 py-0.5 text-status-attention-ink">
            失败 {stats.failed}
          </span>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-1.5">
        {selectedCount > 0 && selectedCount < preview.supportedCount && (
          <button
            type="button"
            disabled={checking}
            onClick={props.onCheckSelected}
            className="press inline-flex items-center gap-1.5 rounded-lg border border-line-strong bg-surface px-2.5 py-1.5 text-[11.5px] font-medium text-ink hover:bg-hover disabled:opacity-50"
          >
            <Activity className={cn('size-3.5 text-accent-500', checking && 'animate-pulse')} />
            仅检测选中 ({selectedCount})
          </button>
        )}
        <button
          type="button"
          disabled={checking || preview.supportedCount === 0}
          onClick={props.onCheckAll}
          className="press inline-flex items-center gap-1.5 rounded-lg border border-accent-500/40 bg-accent-50/70 px-3 py-1.5 text-[11.5px] font-semibold text-accent-700 hover:bg-accent-50 disabled:opacity-50"
        >
          <Activity className={cn('size-3.5', checking && 'animate-pulse')} />
          {checking ? '检测连通性与送中…' : '检测全部节点（含送中检测）'}
        </button>
      </div>
    </div>
  )
}

function PreviewFilterBar(props: {
  stats: SubscriptionStats
  filter: NodeFilter
  onFilterChange: (filter: NodeFilter) => void
  onSelectClean: () => void
  onSelectReachableNonCn: () => void
  onSelectAll: () => void
  onClear: () => void
}) {
  const { stats, filter } = props
  const filterTabs: Array<{ id: NodeFilter; label: string }> = [
    { id: 'all', label: `全部 (${stats.total})` },
    { id: 'clean', label: `未送中 (${stats.clean})` },
    { id: 'cn_leaked', label: `已送中 (${stats.cnLeaked})` },
    { id: 'reachable', label: `可用 (${stats.reachable})` },
    { id: 'failed', label: `不可用 (${stats.failed})` }
  ]
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
      <div className="flex flex-wrap items-center gap-1">
        {filterTabs.map((item) => (
          <button
            key={item.id}
            type="button"
            onClick={() => props.onFilterChange(item.id)}
            className={cn(
              'rounded-md border px-2 py-0.5 font-medium transition-colors',
              filter === item.id
                ? 'border-accent-500 bg-accent-50 text-accent-700'
                : 'border-line bg-surface text-ink-muted hover:text-ink'
            )}
          >
            {item.label}
          </button>
        ))}
      </div>

      <div className="flex flex-wrap items-center gap-1.5 text-ink-muted">
        {stats.clean > 0 && (
          <button
            type="button"
            onClick={props.onSelectClean}
            className="font-medium text-status-online-ink hover:underline"
          >
            仅选未送中
          </button>
        )}
        {stats.reachable > 0 && (
          <button
            type="button"
            onClick={props.onSelectReachableNonCn}
            className="hover:text-ink hover:underline"
          >
            选可用非送中
          </button>
        )}
        <button
          type="button"
          onClick={props.onSelectAll}
          className="hover:text-ink hover:underline"
        >
          全选
        </button>
        <button type="button" onClick={props.onClear} className="hover:text-ink hover:underline">
          清空
        </button>
      </div>
    </div>
  )
}

function PreviewImportFooter(props: {
  preview: SubscriptionPreviewResult
  proxyPools: readonly ProxyPool[]
  targetPoolId: string
  newPoolName: string
  newPoolAutoFailover: boolean
  excludeCnLeaked: boolean
  saveSubscriptionToPool: boolean
  selectedCount: number
  importing: boolean
  onTargetPoolChange: (poolId: string) => void
  onNewPoolNameChange: (name: string) => void
  onNewPoolAutoFailoverChange: (enabled: boolean) => void
  onExcludeCnLeakedChange: (exclude: boolean) => void
  onSaveSubscriptionChange: (save: boolean) => void
  onImport: () => void
}) {
  return (
    <div className="space-y-2.5 rounded-xl border border-line bg-surface p-3">
      <div className="flex flex-wrap items-center gap-2">
        <span className="shrink-0 text-[11.5px] font-medium text-ink">导入目标代理池：</span>
        <select
          value={props.targetPoolId}
          onChange={(e) => props.onTargetPoolChange(e.target.value)}
          className="min-w-[160px] rounded-lg border border-line-strong bg-main px-2.5 py-1 text-[12px] text-ink focus:border-accent-500"
        >
          {props.proxyPools.map((pool) => (
            <option key={pool.id} value={pool.id}>
              {pool.name}
              {pool.isDefault ? '（默认）' : ''}
            </option>
          ))}
          <option value={CREATE_NEW_POOL_VALUE}>+ 新建代理池并导入…</option>
        </select>

        {props.targetPoolId === CREATE_NEW_POOL_VALUE && (
          <>
            <input
              value={props.newPoolName}
              onChange={(e) => props.onNewPoolNameChange(e.target.value)}
              placeholder={
                props.preview.sourceLabel
                  ? `新代理池名称（默认：${props.preview.sourceLabel}）`
                  : '输入新代理池名称，例如：日本专线 / 主力机场'
              }
              className="min-w-[200px] flex-1 rounded-lg border border-line-strong bg-main px-2.5 py-1 text-[12px] text-ink placeholder:text-ink-faint focus:border-accent-500"
            />
            <label className="flex cursor-pointer items-center gap-1.5 text-[11.5px] text-ink-secondary">
              <input
                type="checkbox"
                checked={props.newPoolAutoFailover}
                onChange={(e) => props.onNewPoolAutoFailoverChange(e.target.checked)}
                className="accent-accent-600"
              />
              故障/送中自动切同池下一未送中节点
            </label>
          </>
        )}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
        <div className="flex flex-wrap items-center gap-3">
          <label className="flex cursor-pointer items-center gap-1.5 text-[11.5px] text-ink-secondary">
            <input
              type="checkbox"
              checked={props.excludeCnLeaked}
              onChange={(e) => props.onExcludeCnLeakedChange(e.target.checked)}
              className="accent-accent-600"
            />
            导入时跳过「送中 (IG: CN)」节点
          </label>

          {props.preview.sourceType === 'url' && (
            <label className="flex cursor-pointer items-center gap-1.5 text-[11.5px] text-ink-secondary">
              <input
                type="checkbox"
                checked={props.saveSubscriptionToPool}
                onChange={(e) => props.onSaveSubscriptionChange(e.target.checked)}
                className="accent-accent-600"
              />
              同时将该订阅链接绑定到此代理池（本地保存，可随时编辑与一键刷新）
            </label>
          )}
        </div>

        <button
          type="button"
          disabled={props.importing || props.selectedCount === 0}
          onClick={props.onImport}
          className="press inline-flex items-center gap-1.5 rounded-xl bg-accent-600 px-4 py-1.5 text-[12px] font-medium text-accent-fg hover:bg-accent-700 disabled:opacity-45"
        >
          <Plus className="size-3.5" />
          {props.importing ? '正在加密导入…' : `导入选中节点 (${props.selectedCount})`}
        </button>
      </div>
    </div>
  )
}

export interface SubscriptionPreviewPanelProps {
  preview: SubscriptionPreviewResult
  stats: SubscriptionStats
  filteredNodes: readonly ParsedSubscriptionNodeSummary[]
  probeMap: Record<string, ProxyProbeResult>
  selectedIds: ReadonlySet<string>
  filter: NodeFilter
  proxyPools: readonly ProxyPool[]
  targetPoolId: string
  newPoolName: string
  newPoolAutoFailover: boolean
  excludeCnLeaked: boolean
  saveSubscriptionToPool: boolean
  checking: boolean
  importing: boolean
  onFilterChange: (filter: NodeFilter) => void
  onToggleNode: (node: ParsedSubscriptionNodeSummary) => void
  onSelectClean: () => void
  onSelectReachableNonCn: () => void
  onSelectAll: () => void
  onClearSelection: () => void
  onCheckSelected: () => void
  onCheckAll: () => void
  onTargetPoolChange: (poolId: string) => void
  onNewPoolNameChange: (name: string) => void
  onNewPoolAutoFailoverChange: (enabled: boolean) => void
  onExcludeCnLeakedChange: (exclude: boolean) => void
  onSaveSubscriptionChange: (save: boolean) => void
  onImport: () => void
}

export function SubscriptionPreviewPanel(props: SubscriptionPreviewPanelProps) {
  const { preview, stats, filteredNodes, probeMap, selectedIds } = props
  return (
    <div className="space-y-3 rounded-xl border border-line bg-main p-3.5">
      <PreviewToolbar
        preview={preview}
        stats={stats}
        selectedCount={selectedIds.size}
        checking={props.checking}
        onCheckSelected={props.onCheckSelected}
        onCheckAll={props.onCheckAll}
      />

      {preview.warnings.length > 0 && (
        <div className="rounded-lg border border-status-attention/25 bg-status-attention/8 px-2.5 py-1.5 text-[11px] text-status-attention-ink">
          {preview.warnings.slice(0, MAX_DISPLAYED_WARNINGS).join('；')}
          {preview.warnings.length > MAX_DISPLAYED_WARNINGS
            ? ` 等 ${preview.warnings.length} 条提示`
            : ''}
        </div>
      )}

      <PreviewFilterBar
        stats={stats}
        filter={props.filter}
        onFilterChange={props.onFilterChange}
        onSelectClean={props.onSelectClean}
        onSelectReachableNonCn={props.onSelectReachableNonCn}
        onSelectAll={props.onSelectAll}
        onClear={props.onClearSelection}
      />

      <div className="max-h-72 divide-y divide-line overflow-y-auto rounded-xl border border-line bg-surface">
        {filteredNodes.length === 0 ? (
          <div className="py-6 text-center text-[12px] text-ink-faint">当前筛选条件下无节点</div>
        ) : (
          filteredNodes.map((node) => (
            <PreviewNodeRow
              key={node.tempId}
              node={node}
              probe={probeMap[node.tempId]}
              checked={selectedIds.has(node.tempId)}
              onToggle={props.onToggleNode}
            />
          ))
        )}
      </div>

      <PreviewImportFooter
        preview={preview}
        proxyPools={props.proxyPools}
        targetPoolId={props.targetPoolId}
        newPoolName={props.newPoolName}
        newPoolAutoFailover={props.newPoolAutoFailover}
        excludeCnLeaked={props.excludeCnLeaked}
        saveSubscriptionToPool={props.saveSubscriptionToPool}
        selectedCount={selectedIds.size}
        importing={props.importing}
        onTargetPoolChange={props.onTargetPoolChange}
        onNewPoolNameChange={props.onNewPoolNameChange}
        onNewPoolAutoFailoverChange={props.onNewPoolAutoFailoverChange}
        onExcludeCnLeakedChange={props.onExcludeCnLeakedChange}
        onSaveSubscriptionChange={props.onSaveSubscriptionChange}
        onImport={props.onImport}
      />
    </div>
  )
}
