/**
 * Shared proxy-slot credential & built-in core node resolver for main-process services.
 *
 * Responsibility: load encrypted proxy credentials/core payloads and resolve live slot transports
 * Features: per-account proxy isolation, host TUN bypass, built-in Mihomo tunnel routing
 * Depends on: proxyUrl, SecretStore, networkInterface, proxyCoreManager, systemProxy
 */

import {
  buildProxyUrl,
  isLoopbackProxyUrl,
  normalizeProxyUrl,
  parseProxyLine,
  unbracketProxyHost
} from '@shared/proxyUrl'
import type { IsolationSettings, ProxySlot, TunBypassIssueReason } from '@shared/types'
import type { SecretStore } from '../../store/secretStore'
import type { ProxyCoreManager } from '../proxyCoreManager'
import { resolveOutboundBypassInterface } from './networkInterface'
import { resolveConfiguredRelayProxy } from './systemProxy'

export interface ResolvedSlotTransport {
  proxyUrl: string
  /** True when `proxyUrl` points to a local `mihomo` listener managed by the built-in proxy core. */
  isManagedCoreTunnel: boolean
  /** Mainland relay URL applicable to standard HTTP/SOCKS5 slots (undefined for core tunnels since mihomo handles dialer-proxy). */
  relayProxyUrl?: string
  /** NIC the core tunnel binds to; undefined when traffic follows the host routing table (incl. host TUN). */
  outboundInterface?: string
  /** Set when TUN bypass is enabled and applicable to this slot, but could not be applied. */
  tunBypassUnavailable?: Exclude<TunBypassIssueReason, 'interface_is_tun'>
}

export async function loadSlotCoreNode(
  slot: ProxySlot,
  secretStore?: SecretStore
): Promise<Record<string, unknown>> {
  if (!slot.secretRef || !secretStore) {
    throw new Error(`Encrypted core proxy node unavailable for slot ${slot.id}`)
  }
  const rawSecret = await secretStore.getSecret(slot.secretRef)
  if (rawSecret === null) {
    throw new Error(`Missing encrypted core proxy configuration for slot ${slot.id}`)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(rawSecret)
  } catch {
    throw new Error(`Corrupted encrypted core proxy configuration for slot ${slot.id}`)
  }
  if (
    parsed &&
    typeof parsed === 'object' &&
    'coreNode' in parsed &&
    parsed.coreNode &&
    typeof parsed.coreNode === 'object' &&
    !Array.isArray(parsed.coreNode)
  ) {
    return parsed.coreNode as Record<string, unknown>
  }
  throw new Error(`Invalid core proxy payload stored for slot ${slot.id}`)
}

function parseStoredProxySecret(
  slotId: string,
  rawSecret: string
): { directUrl?: string; password?: string } {
  const trimmed = rawSecret.trim()
  if (!trimmed.startsWith('{')) {
    return { password: rawSecret }
  }
  let parsed: { password?: string; url?: string }
  try {
    parsed = JSON.parse(trimmed) as { password?: string; url?: string }
  } catch {
    return { password: rawSecret }
  }
  if (parsed.url) {
    const normalized = normalizeProxyUrl(parsed.url)
    if (!normalized) {
      throw new Error(`Invalid stored proxy URL for slot ${slotId}`)
    }
    return { directUrl: normalized }
  }
  return { password: parsed.password }
}

export async function resolveStandardSlotProxyUrl(
  slot: ProxySlot,
  secretStore?: SecretStore
): Promise<string> {
  let password: string | undefined
  if (slot.hasPassword) {
    if (!slot.secretRef || !secretStore) {
      throw new Error(`Encrypted proxy password unavailable for slot ${slot.id}`)
    }
    const rawSecret = await secretStore.getSecret(slot.secretRef)
    if (rawSecret === null) {
      throw new Error(`Missing encrypted proxy credential for slot ${slot.id}`)
    }
    const decoded = parseStoredProxySecret(slot.id, rawSecret)
    if (decoded.directUrl) return decoded.directUrl
    password = decoded.password
  }

  const built = buildProxyUrl({
    scheme: slot.scheme,
    host: slot.host,
    port: slot.port,
    username: slot.username,
    password
  })
  const normalized = normalizeProxyUrl(built)
  if (!normalized) {
    throw new Error(`Proxy slot ${slot.id} produced an invalid proxy URL`)
  }
  return normalized
}

export function buildMihomoNodeFromStandardUrl(
  slotId: string,
  proxyUrl: string
): Record<string, unknown> | null {
  const creds = parseProxyLine(proxyUrl)
  if (!creds) return null
  const isSocks = creds.scheme === 'socks5' || creds.scheme === 'socks5h'
  return {
    name: slotId,
    type: isSocks ? 'socks5' : 'http',
    server: unbracketProxyHost(creds.host),
    port: creds.port,
    ...(creds.scheme === 'https' ? { tls: true } : {}),
    ...(isSocks ? { udp: true } : {}),
    ...(creds.username ? { username: creds.username } : {}),
    ...(creds.password ? { password: creds.password } : {})
  }
}

async function resolveCoreManagedSlot(params: {
  slot: ProxySlot
  secretStore?: SecretStore
  coreManager?: ProxyCoreManager
  isolation?: IsolationSettings
  onTunnelError?: (slotId: string, error: Error) => void
}): Promise<ResolvedSlotTransport> {
  const { slot, secretStore, coreManager, isolation, onTunnelError } = params
  if (!coreManager) {
    throw new Error(
      `Built-in proxy core manager is unavailable for ${slot.protocol ?? 'core'} slot ${slot.id}`
    )
  }
  const coreNode = await loadSlotCoreNode(slot, secretStore)
  const relayProxyUrl = isolation?.chainCoreThroughRelay
    ? resolveConfiguredRelayProxy(isolation)
    : undefined
  const chainThroughRelay = Boolean(isolation?.chainCoreThroughRelay && relayProxyUrl)
  const outboundInterface = await resolveOutboundBypassInterface({
    bypassHostTun: isolation?.bypassHostTun,
    bypassTunInterface: isolation?.bypassTunInterface,
    chainThroughRelay
  })
  const handle = await coreManager.ensureSlotTunnel(slot.id, coreNode, {
    relayProxyUrl,
    chainThroughRelay,
    outboundInterface,
    onTunnelError
  })
  const bypassMissed =
    isolation?.bypassHostTun !== false && !chainThroughRelay && !outboundInterface
  return {
    proxyUrl: handle.localUrl,
    isManagedCoreTunnel: true,
    relayProxyUrl: undefined,
    outboundInterface,
    ...(bypassMissed ? { tunBypassUnavailable: 'interface_not_found' as const } : {})
  }
}

async function resolveStandardSlotWithBypass(params: {
  slot: ProxySlot
  proxyUrl: string
  relayProxyUrl?: string
  coreManager?: ProxyCoreManager
  isolation?: IsolationSettings
  onTunnelError?: (slotId: string, error: Error) => void
}): Promise<ResolvedSlotTransport> {
  const { slot, proxyUrl, relayProxyUrl, coreManager, isolation, onTunnelError } = params
  const bypassApplicable =
    isolation?.bypassHostTun !== false && !relayProxyUrl && !isLoopbackProxyUrl(proxyUrl)
  if (!bypassApplicable) {
    return { proxyUrl, isManagedCoreTunnel: false, relayProxyUrl }
  }
  if (!coreManager?.resolveCoreBinary()) {
    return {
      proxyUrl,
      isManagedCoreTunnel: false,
      relayProxyUrl,
      tunBypassUnavailable: 'core_missing'
    }
  }
  const outboundInterface = await resolveOutboundBypassInterface({
    bypassHostTun: isolation?.bypassHostTun,
    bypassTunInterface: isolation?.bypassTunInterface,
    chainThroughRelay: false
  })
  const stdCoreNode = outboundInterface ? buildMihomoNodeFromStandardUrl(slot.id, proxyUrl) : null
  if (outboundInterface && stdCoreNode) {
    const handle = await coreManager.ensureSlotTunnel(slot.id, stdCoreNode, {
      outboundInterface,
      onTunnelError
    })
    return {
      proxyUrl: handle.localUrl,
      isManagedCoreTunnel: true,
      relayProxyUrl: undefined,
      outboundInterface
    }
  }
  return {
    proxyUrl,
    isManagedCoreTunnel: false,
    relayProxyUrl,
    tunBypassUnavailable: 'interface_not_found'
  }
}

/**
 * Resolve a live proxy URL for an active account slot:
 * - Core-managed slots (`vless`/`hysteria2`/`anytls`/`openvpn`/etc.): starts or reuses a per-slot `mihomo`
 *   tunnel (with physical `interface-name` TUN bypass when enabled) and returns its loopback HTTP URL.
 * - Standard remote slots (`http`/`https`/`socks5`/`socks5h`): when `bypassHostTun` is active, no relay is
 *   configured, and a `mihomo` binary is available, tunnels through `mihomo` with `interface-name` so even
 *   static proxies bypass host TUN cleanly; otherwise returns the normalized upstream URL + optional relay.
 */
export async function resolveSlotForRuntime(params: {
  slot: ProxySlot
  secretStore?: SecretStore
  coreManager?: ProxyCoreManager
  isolation?: IsolationSettings
  onTunnelError?: (slotId: string, error: Error) => void
}): Promise<ResolvedSlotTransport> {
  if (params.slot.coreManaged) {
    return resolveCoreManagedSlot(params)
  }
  const proxyUrl = await resolveStandardSlotProxyUrl(params.slot, params.secretStore)
  const relayProxyUrl = resolveConfiguredRelayProxy(params.isolation)
  return resolveStandardSlotWithBypass({
    slot: params.slot,
    proxyUrl,
    relayProxyUrl,
    coreManager: params.coreManager,
    isolation: params.isolation,
    onTunnelError: params.onTunnelError
  })
}
