/**
 * Quick raw-text proxy batch import card (static proxies, URI lines, or Clash YAML).
 *
 * Responsibility: accept pasted proxy lines/YAML, choose target pool or create a new pool, and invoke `importProxies`
 * Features: quick batch proxy import
 * Depends on: react, lucide-react, proxyPool, types, useAppStore
 */

import { useEffect, useState } from 'react'
import { Plus } from 'lucide-react'
import { DEFAULT_PROXY_POOL_ID } from '@shared/proxyPool'
import type { ProxyScheme } from '@shared/types'
import { useAppStore } from '@/store/useAppStore'

const QUICK_IMPORT_NEW_POOL = '__quick_import_new_pool__'

export function ProxyQuickImportCard({ activePoolId }: { activePoolId?: string }) {
  const proxyPools = useAppStore((s) => s.proxyPools)
  const importProxies = useAppStore((s) => s.importProxies)
  const pushToast = useAppStore((s) => s.pushToast)

  const [quickImportPoolId, setQuickImportPoolId] = useState<string>(
    activePoolId ?? DEFAULT_PROXY_POOL_ID
  )
  const [quickImportNewPoolName, setQuickImportNewPoolName] = useState('')
  const [proxyImportText, setProxyImportText] = useState('')
  const [defaultScheme, setDefaultScheme] = useState<ProxyScheme>('socks5h')
  const [importingProxies, setImportingProxies] = useState(false)

  useEffect(() => {
    if (!activePoolId) return
    setQuickImportPoolId((prev) => (prev === QUICK_IMPORT_NEW_POOL ? prev : activePoolId))
  }, [activePoolId])

  useEffect(() => {
    if (
      quickImportPoolId !== QUICK_IMPORT_NEW_POOL &&
      proxyPools.length > 0 &&
      !proxyPools.some((p) => p.id === quickImportPoolId)
    ) {
      setQuickImportPoolId(DEFAULT_PROXY_POOL_ID)
    }
  }, [proxyPools, quickImportPoolId])

  const handleImportProxies = async () => {
    if (!proxyImportText.trim()) return
    const creatingNew = quickImportPoolId === QUICK_IMPORT_NEW_POOL
    if (creatingNew && !quickImportNewPoolName.trim()) {
      pushToast({ tone: 'warning', title: '请输入新建代理池的名称' })
      return
    }
    setImportingProxies(true)
    try {
      await importProxies(
        proxyImportText,
        defaultScheme,
        creatingNew ? undefined : quickImportPoolId,
        creatingNew ? quickImportNewPoolName.trim() : undefined
      )
      setProxyImportText('')
      if (creatingNew) {
        setQuickImportNewPoolName('')
        setQuickImportPoolId(DEFAULT_PROXY_POOL_ID)
      }
    } catch (err) {
      pushToast({
        tone: 'error',
        title: '导入代理失败',
        detail: err instanceof Error ? err.message : String(err)
      })
    } finally {
      setImportingProxies(false)
    }
  }

  return (
    <div className="space-y-3 rounded-2xl border border-line bg-surface p-5 shadow-card">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-[13.5px] font-semibold text-ink">
          快速批量导入（静态代理 / 节点链接 / YAML）
        </h3>
        <select
          value={defaultScheme}
          onChange={(e) => setDefaultScheme(e.target.value as ProxyScheme)}
          className="rounded-lg border border-line-strong bg-main px-2.5 py-1 text-[12px] text-ink"
        >
          <option value="socks5h">默认协议: socks5h (远端 DNS 推荐)</option>
          <option value="socks5">默认协议: socks5</option>
          <option value="http">默认协议: http</option>
          <option value="https">默认协议: https</option>
        </select>
      </div>

      <textarea
        rows={4}
        value={proxyImportText}
        onChange={(e) => setProxyImportText(e.target.value)}
        placeholder={`支持直接粘贴标准代理或高级节点链接 / Clash YAML：\nsocks5h://user:pass@1.2.3.4:1080\nvless://uuid@host:443?security=reality&pbk=...&flow=xtls-rprx-vision#JP\nhysteria2://pass@host:443?sni=...#SG\nanytls://pass@host:443?sni=...#US`}
        className="w-full resize-none rounded-xl border border-line-strong bg-main p-3 font-mono text-[12px] text-ink placeholder:text-ink-faint focus:border-accent-500"
      />

      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-[12px] text-ink-secondary">导入至：</span>
          <select
            value={quickImportPoolId}
            onChange={(e) => setQuickImportPoolId(e.target.value)}
            className="rounded-lg border border-line-strong bg-main px-2.5 py-1 text-[12px] text-ink"
          >
            {proxyPools.map((pool) => (
              <option key={pool.id} value={pool.id}>
                {pool.name}
              </option>
            ))}
            <option value={QUICK_IMPORT_NEW_POOL}>+ 新建代理池并导入…</option>
          </select>
          {quickImportPoolId === QUICK_IMPORT_NEW_POOL && (
            <input
              value={quickImportNewPoolName}
              onChange={(e) => setQuickImportNewPoolName(e.target.value)}
              placeholder="新代理池名称"
              className="w-44 rounded-lg border border-line-strong bg-main px-2.5 py-1 text-[12px] text-ink placeholder:text-ink-faint focus:border-accent-500"
            />
          )}
        </div>

        <button
          type="button"
          disabled={importingProxies || !proxyImportText.trim()}
          onClick={() => void handleImportProxies()}
          className="press inline-flex items-center gap-1.5 rounded-xl bg-accent-600 px-4 py-1.5 text-[12.5px] font-medium text-accent-fg hover:bg-accent-700 disabled:opacity-45"
        >
          <Plus className="size-3.5" />
          {importingProxies ? '导入中…' : '导入至所选代理池'}
        </button>
      </div>
    </div>
  )
}
