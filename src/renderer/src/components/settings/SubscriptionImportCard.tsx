/**
 * Built-in proxy core status and subscription import card in Proxy Settings.
 *
 * Responsibility: compose mihomo core status bar, URL/raw/local file input, and node preview panel
 * Features: subscription import, CN-leak check, built-in proxy core management
 * Depends on: useSubscriptionImport (state and actions), SubscriptionPreviewPanel (node table)
 */

import {
  AlertTriangle,
  CheckCircle2,
  Cpu,
  Download,
  FileUp,
  Globe,
  Link2,
  RefreshCw
} from 'lucide-react'
import type { ProxyCoreStatus } from '@shared/types'
import { cn } from '@/lib/cn'
import { SubscriptionPreviewPanel } from './SubscriptionPreviewPanel'
import { useSubscriptionImport } from './useSubscriptionImport'

interface SubscriptionImportCardProps {
  /** False while the settings tab is hidden; the core status is read again on every entry. */
  active: boolean
  defaultPoolId?: string
  onImportedPool?: (poolId: string) => void
}

function CoreStatusHeader(props: {
  coreStatus: ProxyCoreStatus | null
  loadingCore: boolean
  installingCore: boolean
  tunBypassLabel: string | null
  onRefresh: () => void
  onInstall: () => void
}) {
  const { coreStatus, loadingCore, installingCore, tunBypassLabel } = props
  return (
    <>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 className="flex items-center gap-2 text-[14px] font-semibold text-ink">
            <Cpu className="size-4 text-accent-500" />
            内置代理核心（Mihomo）· Clash 订阅与送中检测
          </h3>
          <p className="mt-0.5 text-[11.5px] text-ink-muted">
            原生运行 VLESS+REALITY / Hysteria2 / AnyTLS / OpenVPN / SS / VMess / Trojan / TUIC /
            WireGuard；支持直拉订阅、导入本地 YAML/.ovpn，并基于 Instagram
            移动端接口检测节点是否送中（CN）。
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {tunBypassLabel && (
            <span
              title="内置代理核心已绑定至物理网卡直出，自动绕过宿主机 Clash/Surge TUN"
              className="inline-flex items-center gap-1 rounded-full border border-accent-500/30 bg-accent-50/70 px-2.5 py-1 font-mono text-[10.5px] font-medium text-accent-700"
            >
              绕 TUN: {tunBypassLabel}
            </span>
          )}
          <button
            type="button"
            disabled={loadingCore}
            onClick={props.onRefresh}
            title="刷新核心状态"
            className="press-icon rounded-lg border border-line-strong bg-main p-1.5 text-ink-muted hover:bg-hover hover:text-ink"
          >
            <RefreshCw className={cn('size-3.5', loadingCore && 'animate-spin')} />
          </button>

          {coreStatus?.available ? (
            <span className="inline-flex items-center gap-1.5 rounded-full border border-status-online/35 bg-status-online/10 px-2.5 py-1 text-[11px] font-medium text-status-online-ink">
              <CheckCircle2 className="size-3.5" />
              mihomo {coreStatus.version}
            </span>
          ) : (
            <button
              type="button"
              disabled={installingCore}
              onClick={props.onInstall}
              className="press inline-flex items-center gap-1.5 rounded-xl bg-accent-600 px-3 py-1.5 text-[12px] font-medium text-accent-fg hover:bg-accent-700 disabled:opacity-50"
            >
              <Download className={cn('size-3.5', installingCore && 'animate-bounce')} />
              {installingCore ? '正在下载核心…' : '一键安装内置核心'}
            </button>
          )}
        </div>
      </div>

      {coreStatus && !coreStatus.available && coreStatus.error && (
        <div className="flex items-start gap-2 rounded-xl border border-status-attention/30 bg-status-attention/10 px-3 py-2 text-[11.5px] text-status-attention-ink">
          <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
          <span>{coreStatus.error}</span>
        </div>
      )}
    </>
  )
}

function SubscriptionSourceInput(props: {
  inputMode: 'url' | 'raw'
  subUrl: string
  subFetchProxy: string
  rawText: string
  parsing: boolean
  onModeChange: (mode: 'url' | 'raw') => void
  onSubUrlChange: (value: string) => void
  onSubFetchProxyChange: (value: string) => void
  onRawTextChange: (value: string) => void
  onPickLocalFile: () => void
  onPreviewUrl: () => void
  onPreviewRaw: () => void
}) {
  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="inline-flex rounded-xl border border-line bg-main p-0.5 text-[12px]">
          <button
            type="button"
            onClick={() => props.onModeChange('url')}
            className={cn(
              'press inline-flex items-center gap-1.5 rounded-lg px-3 py-1 font-medium transition-colors',
              props.inputMode === 'url'
                ? 'bg-surface text-ink shadow-hairline'
                : 'text-ink-muted hover:text-ink'
            )}
          >
            <Link2 className="size-3.5" />
            订阅链接 (URL)
          </button>
          <button
            type="button"
            onClick={() => props.onModeChange('raw')}
            className={cn(
              'press inline-flex items-center gap-1.5 rounded-lg px-3 py-1 font-medium transition-colors',
              props.inputMode === 'raw'
                ? 'bg-surface text-ink shadow-hairline'
                : 'text-ink-muted hover:text-ink'
            )}
          >
            <Globe className="size-3.5" />
            粘贴 YAML / 节点链接 / .ovpn
          </button>
        </div>

        <button
          type="button"
          disabled={props.parsing}
          onClick={props.onPickLocalFile}
          className="press inline-flex items-center gap-1.5 rounded-xl border border-line-strong bg-main px-3 py-1.5 text-[12px] font-medium text-ink hover:bg-hover disabled:opacity-50"
        >
          <FileUp className="size-3.5 text-accent-500" />
          导入本地 YAML / OVPN 文件
        </button>
      </div>

      {props.inputMode === 'url' ? (
        <div className="space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <input
              value={props.subUrl}
              onChange={(e) => props.onSubUrlChange(e.target.value)}
              placeholder="https://example.com/sub.yaml（支持 Clash / Mihomo YAML 与 Base64 订阅链接，仅本机使用不落仓库）"
              className="min-w-0 flex-1 rounded-xl border border-line-strong bg-main px-3 py-2 font-mono text-[12px] text-ink placeholder:text-ink-faint focus:border-accent-500"
            />
            <button
              type="button"
              disabled={props.parsing || !props.subUrl.trim()}
              onClick={props.onPreviewUrl}
              className="press inline-flex shrink-0 items-center gap-1.5 rounded-xl bg-accent-600 px-4 py-2 text-[12px] font-medium text-accent-fg hover:bg-accent-700 disabled:opacity-45"
            >
              <RefreshCw className={cn('size-3.5', props.parsing && 'animate-spin')} />
              {props.parsing ? '拉取解析中…' : '拉取并解析'}
            </button>
          </div>
          <div className="flex flex-wrap items-center gap-2 text-[11px] text-ink-muted">
            <span className="shrink-0">拉取订阅临时代理（可选）：</span>
            <input
              value={props.subFetchProxy}
              onChange={(e) => props.onSubFetchProxyChange(e.target.value)}
              placeholder="留空自动依次尝试：直连 → DoH防污染 → 系统代理/本机Clash端口（也可手动填如 http://127.0.0.1:7897）"
              className="min-w-0 flex-1 rounded-lg border border-line bg-main px-2.5 py-1 font-mono text-[11px] text-ink placeholder:text-ink-faint focus:border-accent-500"
            />
          </div>
        </div>
      ) : (
        <div className="space-y-2">
          <textarea
            rows={4}
            value={props.rawText}
            onChange={(e) => props.onRawTextChange(e.target.value)}
            placeholder={`粘贴 Clash/Mihomo YAML（含 openvpn / vless / hysteria2 / anytls 等）、.ovpn 文件内容、节点链接，或直接粘贴单条订阅 URL（将自动拉取）：\nvless://uuid@host:443?security=reality&pbk=...&flow=xtls-rprx-vision#JP\nhysteria2://pass@host:443?sni=...#SG\nanytls://pass@host:443?sni=...#US`}
            className="w-full resize-y rounded-xl border border-line-strong bg-main p-3 font-mono text-[11.5px] text-ink placeholder:text-ink-faint focus:border-accent-500"
          />
          <div className="flex justify-end">
            <button
              type="button"
              disabled={props.parsing || !props.rawText.trim()}
              onClick={props.onPreviewRaw}
              className="press inline-flex items-center gap-1.5 rounded-xl bg-accent-600 px-4 py-1.5 text-[12px] font-medium text-accent-fg hover:bg-accent-700 disabled:opacity-45"
            >
              <RefreshCw className={cn('size-3.5', props.parsing && 'animate-spin')} />
              {props.parsing ? '解析中…' : '解析节点列表'}
            </button>
          </div>
        </div>
      )}
    </>
  )
}

export function SubscriptionImportCard({
  active,
  defaultPoolId,
  onImportedPool
}: SubscriptionImportCardProps) {
  const state = useSubscriptionImport(active, defaultPoolId, onImportedPool)
  const tunBypassLabel =
    state.bypassHostTun && state.coreStatus?.available && !state.chainCoreThroughRelay
      ? state.bypassTunInterface.trim() || state.coreStatus.detectedPhysicalInterface || null
      : null

  return (
    <div className="space-y-4 rounded-2xl border border-accent-500/25 bg-surface p-5 shadow-card">
      <CoreStatusHeader
        coreStatus={state.coreStatus}
        loadingCore={state.loadingCore}
        installingCore={state.installingCore}
        tunBypassLabel={tunBypassLabel}
        onRefresh={() => void state.loadCoreStatus()}
        onInstall={() => void state.handleInstallCore(false)}
      />

      <SubscriptionSourceInput
        inputMode={state.inputMode}
        subUrl={state.subUrl}
        subFetchProxy={state.subFetchProxy}
        rawText={state.rawText}
        parsing={state.parsing}
        onModeChange={state.setInputMode}
        onSubUrlChange={state.setSubUrl}
        onSubFetchProxyChange={state.setSubFetchProxy}
        onRawTextChange={state.setRawText}
        onPickLocalFile={() => void state.handlePickLocalFile()}
        onPreviewUrl={() => void state.handlePreviewUrl()}
        onPreviewRaw={() => void state.handlePreviewRaw()}
      />

      {state.preview && (
        <SubscriptionPreviewPanel
          preview={state.preview}
          stats={state.stats}
          filteredNodes={state.filteredNodes}
          probeMap={state.probeMap}
          selectedIds={state.selectedIds}
          filter={state.filter}
          proxyPools={state.proxyPools}
          targetPoolId={state.targetPoolId}
          newPoolName={state.newPoolName}
          newPoolAutoFailover={state.newPoolAutoFailover}
          excludeCnLeaked={state.excludeCnLeaked}
          saveSubscriptionToPool={state.saveSubscriptionToPool}
          checking={state.checking}
          importing={state.importing}
          onFilterChange={state.setFilter}
          onToggleNode={state.toggleNode}
          onSelectClean={state.selectCleanNodes}
          onSelectReachableNonCn={state.selectReachableNonCn}
          onSelectAll={state.selectAllSupported}
          onClearSelection={state.clearSelection}
          onCheckSelected={() => void state.handleCheckNodes(true)}
          onCheckAll={() => void state.handleCheckNodes(false)}
          onTargetPoolChange={state.setTargetPoolId}
          onNewPoolNameChange={state.setNewPoolName}
          onNewPoolAutoFailoverChange={state.setNewPoolAutoFailover}
          onExcludeCnLeakedChange={state.setExcludeCnLeaked}
          onSaveSubscriptionChange={state.setSaveSubscriptionToPool}
          onImport={() => void state.handleImportSelected()}
        />
      )}
    </div>
  )
}
