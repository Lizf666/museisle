/**
 * Presentation cards for proxy outbound routing (TUN bypass, relay chaining, per-IP cap) and warm-pool/isolation controls.
 *
 * Responsibility: render form inputs and toggles for proxy outbound routing and isolation/stagger policies
 * Features: per-IP reuse cap selector, host TUN bypass, mainland relay chaining, CN-leak & stagger controls
 * Depends on: lucide-react, cn
 */

import { Save, Zap } from 'lucide-react'
import { cn } from '@/lib/cn'

const MAX_PER_PROXY_OPTIONS = [
  {
    value: 0,
    title: '不限（默认）',
    desc: '允许任意多号共用同一 IP，仅实时显示当前使用号数'
  },
  { value: 1, title: '1 个 · 严格 1:1', desc: '每条代理及每个出口 IP 仅绑定 1 个账号' },
  { value: 2, title: '2 个 · 轻度共享', desc: '每条代理最多 2 个账号，超限拦截' },
  { value: 3, title: '3 个 · 限额共享', desc: '每条代理最多 3 个账号，超限拦截' }
] as const

export interface RelayCardProps {
  maxAccountsPerProxy: number
  setMaxAccountsPerProxy: (v: number) => void
  bypassHostTun: boolean
  setBypassHostTun: (v: boolean) => void
  bypassTunInterface: string
  setBypassTunInterface: (v: string) => void
  detectedPhysicalInterface?: string
  relayProxyEnabled: boolean
  setRelayProxyEnabled: (v: boolean) => void
  relayProxyUrl: string
  setRelayProxyUrl: (v: string) => void
  chainCoreThroughRelay: boolean
  setChainCoreThroughRelay: (v: boolean) => void
  detectingSystemProxy: boolean
  systemProxyHint: string | null
  savingRelay: boolean
  onDetectSystemProxy: () => void
  onSaveRelayAndCapacity: () => void
}

export function RelayAndCapacityCard(props: RelayCardProps) {
  return (
    <div className="space-y-4 rounded-2xl border border-line bg-surface p-5 shadow-card">
      <div>
        <h3 className="text-[13.5px] font-semibold text-ink">
          单 IP/代理复用策略与大陆前置中转链路
        </h3>
        <p className="mt-0.5 text-[11.5px] text-ink-muted">
          所有账号始终保持独立的会话分区与浏览器指纹；默认不限制单个 IP
          的绑定号数并实时统计显示当前共用号数，也可按需开启上限。
        </p>
      </div>

      <div>
        <label className="mb-1.5 block text-[12.5px] font-medium text-ink">
          单个 IP / 代理槽位账号复用上限
        </label>
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-4">
          {MAX_PER_PROXY_OPTIONS.map((opt) => (
            <button
              key={opt.value}
              type="button"
              onClick={() => props.setMaxAccountsPerProxy(opt.value)}
              className={cn(
                'press rounded-xl border p-2.5 text-left transition-colors',
                props.maxAccountsPerProxy === opt.value
                  ? 'border-accent-500 bg-accent-50/70'
                  : 'border-line bg-main hover:border-line-strong'
              )}
            >
              <div className="text-[12px] font-semibold text-ink">{opt.title}</div>
              <div className="mt-0.5 text-[11px] leading-4 text-ink-muted">{opt.desc}</div>
            </button>
          ))}
        </div>
      </div>

      <div className="space-y-2.5 rounded-xl border border-accent-500/25 bg-main p-3.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <label className="flex cursor-pointer items-center gap-2 text-[12.5px] font-medium text-ink">
            <input
              type="checkbox"
              checked={props.bypassHostTun}
              onChange={(e) => props.setBypassHostTun(e.target.checked)}
              className="accent-accent-600"
            />
            自动绕过宿主机 TUN（默认开启 · 物理网卡直出）
          </label>
          <span className="rounded-full border border-line-strong bg-surface px-2.5 py-0.5 font-mono text-[11px] text-ink-secondary">
            {props.detectedPhysicalInterface
              ? `自动识别网卡：${props.detectedPhysicalInterface}`
              : '未识别到物理网卡'}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <span className="shrink-0 text-[11.5px] text-ink-secondary">指定出站网卡（可选）：</span>
          <input
            value={props.bypassTunInterface}
            onChange={(e) => props.setBypassTunInterface(e.target.value)}
            disabled={
              !props.bypassHostTun || (props.relayProxyEnabled && props.chainCoreThroughRelay)
            }
            placeholder={
              props.detectedPhysicalInterface
                ? `留空自动使用 ${props.detectedPhysicalInterface}（Mac 如 en0 / Win 如 WLAN / Linux 如 eth0）`
                : '留空自动识别，或手动填写如 en0 / WLAN / Ethernet / eth0'
            }
            className="min-w-0 flex-1 rounded-xl border border-line-strong bg-surface px-3 py-1.5 font-mono text-[12px] text-ink placeholder:text-ink-faint focus:border-accent-500 disabled:opacity-55"
          />
        </div>

        <p className="text-[11px] leading-4 text-ink-muted">
          开启后，内置 Mihomo 核心与远端代理槽位会将出站 Socket 与 DoH 解析直接绑定到物理网卡（如
          Mac 的 <code className="font-mono">en0</code> / Windows 的{' '}
          <code className="font-mono">WLAN</code>）， 自动绕过宿主机 Clash Verge / Surge / Mihomo
          的系统代理与 TUN 虚拟网卡，避免双重代理、Fake-IP 劫持与串 IP。
          {props.relayProxyEnabled && props.chainCoreThroughRelay
            ? '（当前已勾选「内置核心走前置中转」，此时自动让位于本地中转链路。）'
            : ''}
        </p>
      </div>

      <div className="space-y-2.5 rounded-xl border border-line bg-main p-3.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <label className="flex cursor-pointer items-center gap-2 text-[12.5px] font-medium text-ink">
            <input
              type="checkbox"
              checked={props.relayProxyEnabled}
              onChange={(e) => props.setRelayProxyEnabled(e.target.checked)}
              className="accent-accent-600"
            />
            启用大陆前置中转代理（链式连接海外静态代理）
          </label>
          <button
            type="button"
            disabled={props.detectingSystemProxy}
            onClick={props.onDetectSystemProxy}
            className="press inline-flex items-center gap-1.5 rounded-lg border border-line-strong bg-surface px-2.5 py-1 text-[11.5px] font-medium text-ink hover:bg-hover disabled:opacity-50"
          >
            <Zap className="size-3 text-accent-500" />
            {props.detectingSystemProxy ? '检测中…' : '自动检测系统代理'}
          </button>
        </div>

        <input
          value={props.relayProxyUrl}
          onChange={(e) => props.setRelayProxyUrl(e.target.value)}
          disabled={!props.relayProxyEnabled}
          placeholder="http://127.0.0.1:7890 或 socks5://127.0.0.1:7891"
          className="w-full rounded-xl border border-line-strong bg-surface px-3 py-2 font-mono text-[12px] text-ink placeholder:text-ink-faint focus:border-accent-500 disabled:opacity-55"
        />

        <label className="flex cursor-pointer items-center gap-2 text-[11.5px] text-ink-secondary">
          <input
            type="checkbox"
            disabled={!props.relayProxyEnabled}
            checked={props.chainCoreThroughRelay}
            onChange={(e) => props.setChainCoreThroughRelay(e.target.checked)}
            className="accent-accent-600"
          />
          同时让内置核心节点（如 OpenVPN / VLESS）经此前置中转代理出站（Hysteria2/UDP 需 SOCKS5
          中转）
        </label>

        <p className="text-[11px] leading-4 text-ink-muted">
          流量路径：账号隔离容器 → 本机回环桥接 → 内置 Mihomo 核心（默认绑定物理网卡绕过宿主机
          TUN，或经可选前置中转）→ 账号专属节点 → 目标站点（Muse / Hark / Hey Momo）。
          仅当节点本身在大陆直连不通、必须先过本机梯子前置中转时才需要开启此项；启用后若地址不可用，将严格触发
          Fail-Closed 断网保护，绝不静默直连。
        </p>

        {props.systemProxyHint && (
          <div className="rounded-lg border border-accent-500/25 bg-accent-50/60 px-2.5 py-1.5 text-[11.5px] text-ink-secondary">
            {props.systemProxyHint}
          </div>
        )}
      </div>

      <div className="flex justify-end">
        <button
          type="button"
          disabled={props.savingRelay}
          onClick={props.onSaveRelayAndCapacity}
          className="press inline-flex items-center gap-1.5 rounded-xl bg-accent-600 px-4 py-1.5 text-[12.5px] font-medium text-accent-fg hover:bg-accent-700 disabled:opacity-50"
        >
          <Save className="size-3.5" />
          {props.savingRelay ? '保存中…' : '保存出站与复用策略'}
        </button>
      </div>
    </div>
  )
}

export interface StaggerCardProps {
  warmPoolSize: number
  setWarmPoolSize: (v: number) => void
  staggerMinMs: number
  setStaggerMinMs: (v: number) => void
  staggerMaxMs: number
  setStaggerMaxMs: (v: number) => void
  proxyCoreBinaryPath: string
  setProxyCoreBinaryPath: (v: string) => void
  enforceExitIpCheck: boolean
  setEnforceExitIpCheck: (v: boolean) => void
  blockDirectIpMatch: boolean
  setBlockDirectIpMatch: (v: boolean) => void
  preLaunchProxyCheck: boolean
  setPreLaunchProxyCheck: (v: boolean) => void
  checkCnLeakOnProbe: boolean
  setCheckCnLeakOnProbe: (v: boolean) => void
  blockCnLeakedProxy: boolean
  setBlockCnLeakedProxy: (v: boolean) => void
  onSaveIsolation: () => void
}

export function WarmPoolAndStaggerCard(props: StaggerCardProps) {
  return (
    <div className="space-y-4 rounded-2xl border border-line bg-surface p-5 shadow-card">
      <h3 className="text-[13.5px] font-semibold text-ink">
        热保活池容量、送中拦截与跨号防关联错峰调度
      </h3>
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
        <div>
          <label className="mb-1 block text-[12px] font-medium text-ink">
            热保活视图池容量 (1~8)
          </label>
          <input
            type="number"
            min={1}
            max={8}
            value={props.warmPoolSize}
            onChange={(e) => props.setWarmPoolSize(Number(e.target.value))}
            className="w-full rounded-xl border border-line-strong bg-main px-3 py-2 text-[12.5px] text-ink"
          />
        </div>
        <div>
          <label className="mb-1 block text-[12px] font-medium text-ink">错峰最小延迟 (ms)</label>
          <input
            type="number"
            step={500}
            min={500}
            value={props.staggerMinMs}
            onChange={(e) => props.setStaggerMinMs(Number(e.target.value))}
            className="w-full rounded-xl border border-line-strong bg-main px-3 py-2 text-[12.5px] text-ink"
          />
        </div>
        <div>
          <label className="mb-1 block text-[12px] font-medium text-ink">错峰最大延迟 (ms)</label>
          <input
            type="number"
            step={500}
            min={1000}
            value={props.staggerMaxMs}
            onChange={(e) => props.setStaggerMaxMs(Number(e.target.value))}
            className="w-full rounded-xl border border-line-strong bg-main px-3 py-2 text-[12.5px] text-ink"
          />
        </div>
      </div>

      <div>
        <label className="mb-1 block text-[12px] font-medium text-ink">
          自定义 Mihomo 核心路径（可选，留空自动使用内置/自动下载核心）
        </label>
        <input
          value={props.proxyCoreBinaryPath}
          onChange={(e) => props.setProxyCoreBinaryPath(e.target.value)}
          placeholder="例如：C:\tools\mihomo.exe 或 /usr/local/bin/mihomo（留空自动查找）"
          className="w-full rounded-xl border border-line-strong bg-main px-3 py-2 font-mono text-[12px] text-ink placeholder:text-ink-faint"
        />
      </div>

      <div className="space-y-2 pt-1 text-[12.5px]">
        <label className="flex cursor-pointer items-center gap-2 text-ink-secondary">
          <input
            type="checkbox"
            checked={props.enforceExitIpCheck}
            onChange={(e) => props.setEnforceExitIpCheck(e.target.checked)}
            className="accent-accent-600"
          />
          启动前校验出口 IP（验证代理连通并同步地区/时区；当设置了复用上限时同步拦截超限复用）
        </label>
        <label className="flex cursor-pointer items-center gap-2 text-ink-secondary">
          <input
            type="checkbox"
            checked={props.blockDirectIpMatch}
            onChange={(e) => props.setBlockDirectIpMatch(e.target.checked)}
            className="accent-accent-600"
          />
          拦截与本机当前出口 IP 相同的代理（默认关闭；若允许账号与宿主机 TUN 共用同一节点 IP
          请保持关闭）
        </label>
        <label className="flex cursor-pointer items-center gap-2 text-ink-secondary">
          <input
            type="checkbox"
            checked={props.preLaunchProxyCheck}
            onChange={(e) => props.setPreLaunchProxyCheck(e.target.checked)}
            className="accent-accent-600"
          />
          首次激活账号视图前自动运行代理健康探测
        </label>
        <label className="flex cursor-pointer items-center gap-2 text-ink-secondary">
          <input
            type="checkbox"
            checked={props.checkCnLeakOnProbe}
            onChange={(e) => props.setCheckCnLeakOnProbe(e.target.checked)}
            className="accent-accent-600"
          />
          探活时自动检测节点是否送中（通过 Instagram 移动端接口检查 country_code）
        </label>
        <label className="flex cursor-pointer items-center gap-2 text-ink-secondary">
          <input
            type="checkbox"
            checked={props.blockCnLeakedProxy}
            onChange={(e) => props.setBlockCnLeakedProxy(e.target.checked)}
            className="accent-accent-600"
          />
          启动账号前拦截已送中节点（仅对 Muse 账号生效；若 Instagram 返回 CN 则触发 Fail-Closed
          断网保护）
        </label>
      </div>

      <div className="flex justify-end">
        <button
          type="button"
          onClick={props.onSaveIsolation}
          className="press inline-flex items-center gap-1.5 rounded-xl bg-accent-600 px-4 py-1.5 text-[12.5px] font-medium text-accent-fg hover:bg-accent-700"
        >
          <Save className="size-3.5" />
          保存隔离与调度参数
        </button>
      </div>
    </div>
  )
}
