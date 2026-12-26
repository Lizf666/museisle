/**
 * Proxy pools, subscription import, and isolation policies settings tab.
 *
 * Responsibility: coordinate active pool filter across subscription import, pool manager, quick import, and isolation policy cards
 * Features: multi-proxy pools, subscription import, TUN bypass, isolation policies
 * Depends on: react, useAppStore, SubscriptionImportCard, ProxyPoolManagerCard, ProxyQuickImportCard, ProxyIsolationPolicyCards
 */

import { useEffect, useState } from 'react'
import { useAppStore } from '@/store/useAppStore'
import { ProxyIsolationPolicyCards } from './ProxyIsolationPolicyCards'
import { ProxyPoolManagerCard } from './ProxyPoolManagerCard'
import { ProxyQuickImportCard } from './ProxyQuickImportCard'
import { SubscriptionImportCard } from './SubscriptionImportCard'

export function ProxySettingsTab({ active }: { active: boolean }) {
  const proxyPools = useAppStore((s) => s.proxyPools)
  const [selectedPoolFilter, setSelectedPoolFilter] = useState<string>('all')

  useEffect(() => {
    if (selectedPoolFilter !== 'all' && !proxyPools.some((p) => p.id === selectedPoolFilter)) {
      setSelectedPoolFilter('all')
    }
  }, [selectedPoolFilter, proxyPools])

  const activePoolId = selectedPoolFilter !== 'all' ? selectedPoolFilter : undefined

  return (
    <>
      <div>
        <h2 className="text-[16px] font-semibold text-ink">多代理池、内置核心与防连坐隔离策略</h2>
        <p className="mt-1 text-[12.5px] text-ink-muted">
          支持建立多个独立代理池（可各自绑定订阅链接一键刷新、按需开启故障/送中自动切换），内置
          Mihomo 核心原生运行 Clash 订阅与 OpenVPN，实时检测 Instagram 送中（CN）与同 IP 绑定号数。
        </p>
      </div>

      <SubscriptionImportCard
        active={active}
        defaultPoolId={activePoolId}
        onImportedPool={(poolId) => setSelectedPoolFilter(poolId)}
      />

      <ProxyPoolManagerCard
        selectedPoolFilter={selectedPoolFilter}
        onSelectPoolFilter={setSelectedPoolFilter}
      />

      <ProxyQuickImportCard activePoolId={activePoolId} />

      <ProxyIsolationPolicyCards active={active} />
    </>
  )
}
