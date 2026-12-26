/**
 * Mihomo YAML configuration generator with dialer-proxy chaining, Mainland relay support,
 * physical-NIC TUN bypass (`interface-name`), and DNS poisoning / Fake-IP protection.
 *
 * Responsibility: sanitize Clash proxy nodes and render ephemeral Mihomo YAML configs
 * Features: multi-protocol proxy core, dialer-proxy chains, host TUN bypass
 * Depends on: node:crypto, js-yaml, proxyUrl, subscriptionParser
 */

import { createHash } from 'node:crypto'
import { dump as yamlDump } from 'js-yaml'
import { normalizeProxyUrl, parseProxyLine, unbracketProxyHost } from '@shared/proxyUrl'
import { INTERNAL_DIALER_CHAIN_KEY } from '../subscription/subscriptionParser'

export interface MihomoConfigBuildOptions {
  /** Optional Mainland relay proxy URL; only attached when `chainThroughRelay` is true. */
  relayProxyUrl?: string
  /** Chain compatible outbound nodes via `dialer-proxy: __museisle_relay__`. */
  chainThroughRelay?: boolean
  /**
   * Bind Mihomo outbound sockets & DNS directly to a physical network interface
   * (e.g. `en0`, `WLAN`, `eth0`) to bypass host Clash/Surge/Mihomo TUN virtual adapters.
   * Ignored automatically when `chainThroughRelay` is active or any proxy targets loopback.
   */
  outboundInterface?: string
}

export interface MihomoListenerEntry {
  key: string
  port: number
  node: Record<string, unknown>
}

const UDP_ONLY_PROTOCOLS = new Set(['hysteria2', 'hysteria', 'tuic', 'wireguard', 'masque'])

const MIHOMO_STRING_FIELDS = [
  'password',
  'username',
  'obfs-password',
  'uuid',
  'sni',
  'servername',
  'cipher',
  'flow',
  'public-key',
  'private-key'
] as const

function isLoopbackHost(host: unknown): boolean {
  if (typeof host !== 'string') return false
  const normalized = unbracketProxyHost(host).trim().toLowerCase()
  return (
    normalized === 'localhost' ||
    normalized === '::1' ||
    normalized === '0:0:0:0:0:0:0:1' ||
    normalized === '127.0.0.1' ||
    /^127(?:\.\d{1,3}){3}$/.test(normalized)
  )
}

function buildRelayClashProxy(relayProxyUrl: string): {
  proxyObj: Record<string, unknown>
  supportsUdp: boolean
} | null {
  const normalized = normalizeProxyUrl(relayProxyUrl)
  if (!normalized) return null
  const creds = parseProxyLine(normalized)
  if (!creds) return null
  const isSocks = creds.scheme === 'socks5' || creds.scheme === 'socks5h'
  const proxyObj: Record<string, unknown> = {
    name: '__museisle_relay__',
    type: isSocks ? 'socks5' : 'http',
    server: unbracketProxyHost(creds.host),
    port: creds.port,
    ...(creds.scheme === 'https' ? { tls: true } : {}),
    ...(isSocks ? { udp: true } : {}),
    ...(creds.username ? { username: creds.username } : {}),
    ...(creds.password ? { password: creds.password } : {})
  }
  return { proxyObj, supportsUdp: isSocks }
}

function coerceMihomoStringFields(copy: Record<string, unknown>): void {
  for (const field of MIHOMO_STRING_FIELDS) {
    if (typeof copy[field] === 'number') {
      copy[field] = String(copy[field])
    }
  }
  const rawReality = copy['reality-opts']
  if (rawReality && typeof rawReality === 'object' && !Array.isArray(rawReality)) {
    const reality = { ...(rawReality as Record<string, unknown>) }
    if (typeof reality['short-id'] === 'number') reality['short-id'] = String(reality['short-id'])
    if (typeof reality['public-key'] === 'number') {
      reality['public-key'] = String(reality['public-key'])
    }
    copy['reality-opts'] = reality
  }
}

function applyIpLayerTunnelDnsDefaults(copy: Record<string, unknown>, type: string): void {
  if (type !== 'openvpn' && type !== 'wireguard') return
  // Ensure IP-layer tunnels (OpenVPN / WireGuard) resolve target domains inside the tunnel.
  if (copy['remote-dns-resolve'] === undefined) {
    copy['remote-dns-resolve'] = true
  }
  if (!Array.isArray(copy.dns) || copy.dns.length === 0) {
    copy.dns = ['1.1.1.1', '8.8.8.8']
  }
}

function applyRelayDialerIfEligible(
  copy: Record<string, unknown>,
  type: string,
  relayInfo: { supportsUdp: boolean }
): void {
  if (copy['dialer-proxy']) return
  const isUdpOpenVpn =
    type === 'openvpn' && (typeof copy.proto !== 'string' || copy.proto.toLowerCase() !== 'tcp')
  const requiresUdp = UDP_ONLY_PROTOCOLS.has(type) || isUdpOpenVpn
  if (!requiresUdp || relayInfo.supportsUdp) {
    copy['dialer-proxy'] = '__museisle_relay__'
  }
}

const STRIPPED_PROXY_ROUTING_FIELDS = new Set(['interface-name', 'routing-mark'])

function stripUntrustedRoutingFields(copy: Record<string, unknown>): void {
  // Mihomo decodes proxy YAML keys case-insensitively (`strings.EqualFold`), so strip
  // `interface-name` and `routing-mark` regardless of casing to keep TUN bypass authoritative.
  for (const key of Object.keys(copy)) {
    if (STRIPPED_PROXY_ROUTING_FIELDS.has(key.toLowerCase())) {
      delete copy[key]
    }
  }
}

/**
 * Sanitize and enrich a single Mihomo outbound node before rendering YAML:
 * - Assigns deterministic internal proxy name (so listeners match cleanly even if original names have special chars).
 * - Strips internal MuseIsle metadata (`__museisle_dialer_chain`) and any subscription-supplied
 *   `interface-name` / `routing-mark` (case-insensitively), which would override TUN bypass.
 * - Enforces `remote-dns-resolve: true` + tunnel DNS for `openvpn` and `wireguard` to block ISP DNS leaks/poisoning.
 * - Optionally rewrites `dialer-proxy` (for explicit chain hops or Mainland `__museisle_relay__`).
 */
export function prepareMihomoProxyEntry(
  rawNode: Record<string, unknown>,
  internalName: string,
  relayInfo?: { supportsUdp: boolean },
  overrideDialerProxy?: string | null
): Record<string, unknown> {
  const copy: Record<string, unknown> = { ...rawNode, name: internalName }
  delete copy[INTERNAL_DIALER_CHAIN_KEY]
  stripUntrustedRoutingFields(copy)

  coerceMihomoStringFields(copy)
  const type = typeof copy.type === 'string' ? copy.type.toLowerCase() : ''
  applyIpLayerTunnelDnsDefaults(copy, type)

  if (overrideDialerProxy === null) {
    delete copy['dialer-proxy']
  } else if (typeof overrideDialerProxy === 'string' && overrideDialerProxy) {
    copy['dialer-proxy'] = overrideDialerProxy
  }

  if (relayInfo) {
    applyRelayDialerIfEligible(copy, type, relayInfo)
  }

  return copy
}

function extractDialerChain(node: Record<string, unknown>): Record<string, unknown>[] {
  const raw = node[INTERNAL_DIALER_CHAIN_KEY]
  if (!Array.isArray(raw)) return []
  return raw.filter(
    (item): item is Record<string, unknown> =>
      Boolean(item) && typeof item === 'object' && !Array.isArray(item)
  )
}

function emitDialerChainHops(params: {
  dialerChain: readonly Record<string, unknown>[]
  relayInfo?: { supportsUdp: boolean }
  emittedHopNames: Map<string, string>
  proxies: Record<string, unknown>[]
  nextHopName: () => string
}): string | undefined {
  const { dialerChain, relayInfo, emittedHopNames, proxies, nextHopName } = params
  if (dialerChain.length === 0) return undefined

  let prevHopInternalName: string | null = null
  for (let hopIdx = 0; hopIdx < dialerChain.length; hopIdx += 1) {
    const hopRaw = dialerChain[hopIdx]!
    // Root hop (`hopIdx === 0`) strips any original dialer-proxy and may attach `__museisle_relay__`;
    // downstream hops chain explicitly to the previous internal hop name.
    const hopNormalized = prepareMihomoProxyEntry(
      hopRaw,
      '__hop_hash__',
      hopIdx === 0 ? relayInfo : undefined,
      hopIdx === 0 ? null : prevHopInternalName
    )
    const hopKey = createHash('sha256').update(JSON.stringify(hopNormalized)).digest('hex')
    let hopName = emittedHopNames.get(hopKey)
    if (!hopName) {
      hopName = nextHopName()
      emittedHopNames.set(hopKey, hopName)
      proxies.push({ ...hopNormalized, name: hopName })
    }
    prevHopInternalName = hopName
  }
  return prevHopInternalName ?? undefined
}

function applyOutboundInterfaceBinding(
  proxies: Record<string, unknown>[],
  outboundInterface: string | undefined,
  hasRelay: boolean
): string | undefined {
  if (!outboundInterface || hasRelay) return undefined
  const hasLoopbackProxy = proxies.some((proxy) => isLoopbackHost(proxy.server))
  if (!hasLoopbackProxy) return outboundInterface

  for (const proxy of proxies) {
    if (!isLoopbackHost(proxy.server)) {
      proxy['interface-name'] = outboundInterface
    }
  }
  return undefined
}

export function buildMihomoConfigYaml(
  entries: readonly MihomoListenerEntry[],
  opts?: MihomoConfigBuildOptions
): string {
  const relay =
    opts?.chainThroughRelay && opts.relayProxyUrl?.trim()
      ? buildRelayClashProxy(opts.relayProxyUrl)
      : null
  const relayInfo = relay ? { supportsUdp: relay.supportsUdp } : undefined

  const proxies: Record<string, unknown>[] = []
  const listeners: Record<string, unknown>[] = []
  const emittedHopNames = new Map<string, string>()
  let hopCounter = 0

  if (relay) proxies.push(relay.proxyObj)

  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i]!
    const internalName = `node_${i}`
    const leafDialerOverride = emitDialerChainHops({
      dialerChain: extractDialerChain(entry.node),
      relayInfo,
      emittedHopNames,
      proxies,
      nextHopName: () => `chain_hop_${hopCounter++}`
    })

    proxies.push(
      prepareMihomoProxyEntry(
        entry.node,
        internalName,
        leafDialerOverride ? undefined : relayInfo,
        leafDialerOverride
      )
    )
    listeners.push({
      name: `listener_${i}`,
      type: 'http',
      port: entry.port,
      listen: '127.0.0.1',
      proxy: internalName
    })
  }

  const effectiveTopLevelInterface = applyOutboundInterfaceBinding(
    proxies,
    opts?.outboundInterface?.trim() || undefined,
    Boolean(relay)
  )

  const doc: Record<string, unknown> = {
    'log-level': 'warning',
    'allow-lan': false,
    ipv6: false,
    mode: 'global',
    // Never open `<homeDir>/cache.db` (bbolt exclusive flock), so multiple concurrent per-slot
    // mihomo instances and temporary probe/failover listeners never block or 502 each other.
    profile: {
      'store-selected': false,
      'store-fake-ip': false
    },
    ...(effectiveTopLevelInterface ? { 'interface-name': effectiveTopLevelInterface } : {}),
    // Resolve proxy server domains via clean DoH/public DNS (no `listen` port bound)
    // to bypass Mainland ISP DNS poisoning and host Clash Verge Fake-IP (198.18.x.x) loops.
    dns: {
      enable: true,
      ipv6: false,
      'enhanced-mode': 'normal',
      'default-nameserver': ['223.5.5.5', '119.29.29.29', '1.1.1.1'],
      'proxy-server-nameserver': [
        'https://doh.pub/dns-query',
        'https://dns.alidns.com/dns-query',
        'https://cloudflare-dns.com/dns-query',
        '223.5.5.5'
      ],
      nameserver: ['https://doh.pub/dns-query', 'https://dns.alidns.com/dns-query', '1.1.1.1']
    },
    listeners,
    proxies
  }

  return yamlDump(doc, { lineWidth: -1, noRefs: true })
}
