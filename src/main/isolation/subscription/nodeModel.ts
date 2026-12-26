/**
 * Shared parsed proxy node types, protocol classification, OpenVPN validation,
 * deterministic node fingerprinting, and protocol summary formatting.
 *
 * Responsibility: canonical node model and helper utilities shared across all subscription parsers
 * Features: Clash YAML / share URI / OpenVPN subscription parsing & deduplication
 * Depends on: node:crypto, types (domain contracts), proxyUrl (host unbracketing)
 */

import { createHash, randomUUID } from 'node:crypto'
import { unbracketProxyHost } from '@shared/proxyUrl'
import type {
  CoreProxyProtocol,
  ParsedSubscriptionNodeSummary,
  ProxyCredentials,
  ProxyProtocol,
  ProxyScheme
} from '@shared/types'

export const SUPPORTED_CORE_PROTOCOLS: readonly CoreProxyProtocol[] = [
  'vless',
  'hysteria2',
  'hysteria',
  'anytls',
  'openvpn',
  'ss',
  'ssr',
  'vmess',
  'trojan',
  'tuic',
  'wireguard',
  'snell',
  'mieru',
  'ssh',
  'masque',
  'sudoku',
  'trusttunnel'
] as const

export const INTERNAL_DIALER_CHAIN_KEY = '__museisle_dialer_chain'

const SUPPORTED_CORE_PROTOCOL_SET = new Set<string>(SUPPORTED_CORE_PROTOCOLS)

const PROTOCOL_ALIASES: Record<string, ProxyProtocol> = {
  hy2: 'hysteria2',
  hy: 'hysteria',
  shadowsocks: 'ss',
  shadowsocksr: 'ssr',
  wg: 'wireguard',
  ovpn: 'openvpn',
  socks: 'socks5h'
}

export interface ParsedProxyNode {
  tempId: string
  name: string
  protocol: ProxyProtocol
  protocolDetail?: string
  host: string
  port: number
  /** True when the node must be dialed through the built-in proxy core (`mihomo`). */
  coreManaged: boolean
  supported: boolean
  unsupportedReason?: string
  /** Deterministic deduplication key (safe to store in `proxy-pool.json`, never plaintext secrets). */
  nodeFingerprint: string
  /** Populated for standard `http`/`https`/`socks5`/`socks5h` nodes that don't need the core. */
  standardCreds?: ProxyCredentials
  /** Full Clash/Mihomo proxy object for core-managed nodes (stored encrypted in `SecretStore`). */
  coreNode?: Record<string, unknown>
}

export interface ParsedSubscriptionPayload {
  sourceType: 'yaml' | 'uri_list' | 'ovpn'
  nodes: ParsedProxyNode[]
  warnings: string[]
}

export function isRecord(val: unknown): val is Record<string, unknown> {
  return Boolean(val) && typeof val === 'object' && !Array.isArray(val)
}

export function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

export function decodeBase64Flexible(raw: string): string | null {
  const cleaned = raw.trim().replace(/\s+/g, '').replace(/-/g, '+').replace(/_/g, '/')
  if (!cleaned || cleaned.length < 4 || !/^[A-Za-z0-9+/=]+$/.test(cleaned)) {
    return null
  }
  const pad = cleaned.length % 4 === 0 ? '' : '='.repeat(4 - (cleaned.length % 4))
  try {
    return Buffer.from(cleaned + pad, 'base64').toString('utf8')
  } catch {
    return null
  }
}

export function toPortNumber(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isInteger(raw) && raw >= 1 && raw <= 65535) {
    return raw
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (/^\d+$/.test(trimmed)) {
      const n = Number(trimmed)
      if (Number.isInteger(n) && n >= 1 && n <= 65535) return n
    }
    // Support port hopping ranges like "20000-30000" or "443,8443" by extracting first valid port for display.
    const firstMatch = /^(\d{1,5})\s*[-,/]/.exec(trimmed)
    if (firstMatch) {
      const n = Number(firstMatch[1])
      if (Number.isInteger(n) && n >= 1 && n <= 65535) return n
    }
  }
  return null
}

export function parseBoolParam(raw: string | null): boolean | undefined {
  if (raw === null) return undefined
  const v = raw.trim().toLowerCase()
  if (v === '1' || v === 'true' || v === 'yes') return true
  if (v === '0' || v === 'false' || v === 'no') return false
  return undefined
}

export function parseCsvList(raw: string | null | undefined): string[] | undefined {
  const trimmed = raw?.trim()
  if (!trimmed) return undefined
  const items = trimmed
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
  return items.length > 0 ? items : undefined
}

export function normalizeProtocolName(rawType: string): ProxyProtocol | string {
  const lower = rawType.trim().toLowerCase()
  if (lower in PROTOCOL_ALIASES) {
    return PROTOCOL_ALIASES[lower]!
  }
  return lower
}

export function isCoreProtocol(protocol: string): protocol is CoreProxyProtocol {
  return SUPPORTED_CORE_PROTOCOL_SET.has(protocol)
}

export function isStandardScheme(protocol: string): protocol is ProxyScheme {
  return (
    protocol === 'http' || protocol === 'https' || protocol === 'socks5' || protocol === 'socks5h'
  )
}

function shortSha256(val: unknown): string {
  if (typeof val === 'string' && val.length > 0) {
    return createHash('sha256').update(val).digest('hex').slice(0, 12)
  }
  if (val && typeof val === 'object') {
    return createHash('sha256').update(JSON.stringify(val)).digest('hex').slice(0, 12)
  }
  return ''
}

function asString(val: unknown): string {
  return typeof val === 'string' ? val : ''
}

function asTrimmedString(val: unknown): string {
  return typeof val === 'string' ? val.trim() : ''
}

function asStringOrNumber(val: unknown): string {
  return typeof val === 'string' || typeof val === 'number' ? String(val) : ''
}

function serializeAlpn(val: unknown): string {
  if (Array.isArray(val)) {
    return val.filter((x): x is string => typeof x === 'string').join(',')
  }
  return asString(val)
}

/**
 * Validate Mihomo `type: openvpn` mandatory fields before allowing import or batch startup.
 * Mihomo rejects any OpenVPN outbound missing `ca`, or missing both `cert+key` and `username`.
 */
export function validateOpenVpnNode(node: Record<string, unknown>): string | undefined {
  if (!asTrimmedString(node.ca)) {
    return 'OpenVPN 节点缺少必填的 CA 证书（需内联 <ca> 或 ca 字段）'
  }
  const hasCertAndKey = Boolean(asTrimmedString(node.cert) && asTrimmedString(node.key))
  const hasUsername = Boolean(asTrimmedString(node.username))
  if (!hasCertAndKey && !hasUsername) {
    return 'OpenVPN 节点缺少认证信息（需同时提供内联 cert+key，或提供 username 账号密码）'
  }
  return undefined
}

export function computeCoreNodeFingerprint(
  protocol: string,
  host: string,
  port: number,
  node: Record<string, unknown>
): string {
  const reality = isRecord(node['reality-opts']) ? node['reality-opts'] : {}
  const ws = isRecord(node['ws-opts']) ? node['ws-opts'] : {}
  const grpc = isRecord(node['grpc-opts']) ? node['grpc-opts'] : {}
  const parts = {
    protocol: protocol.toLowerCase(),
    host: unbracketProxyHost(host.trim().toLowerCase()),
    port,
    ports: asStringOrNumber(node.ports),
    uuid: asString(node.uuid),
    username: asString(node.username),
    passwordHash: shortSha256(node.password),
    privateKeyHash: shortSha256(node['private-key'] ?? node.key),
    publicKey: asString(node['public-key']),
    wgIp: asString(node.ip),
    alterId: asStringOrNumber(node.alterId),
    network: asString(node.network),
    proto: asString(node.proto),
    flow: asString(node.flow),
    sni: asString(node.servername) || asString(node.sni),
    cipher: asString(node.cipher),
    obfs: asString(node.obfs),
    obfsPasswordHash: shortSha256(node['obfs-password']),
    alpn: serializeAlpn(node.alpn),
    clientFingerprint: asString(node['client-fingerprint']),
    skipCertVerify: Boolean(node['skip-cert-verify']),
    plugin: asString(node.plugin),
    pluginOptsHash: shortSha256(node['plugin-opts']),
    caHash: shortSha256(node.ca),
    certHash: shortSha256(node.cert),
    tlsCryptHash: shortSha256(node['tls-crypt'] ?? node['tls-crypt-v2'] ?? node['tls-auth']),
    dialerProxy: asTrimmedString(node['dialer-proxy']),
    dialerChainHash: shortSha256(node[INTERNAL_DIALER_CHAIN_KEY]),
    pbk: asString(reality['public-key']),
    sid: asString(reality['short-id']),
    wsPath: asString(ws.path),
    grpcService: asString(grpc['grpc-service-name'])
  }
  return `core_${createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 24)}`
}

function pushUniqueTag(tags: string[], val?: string): void {
  const clean = val?.trim()
  if (clean && !tags.includes(clean)) tags.push(clean)
}

function hasRealityPublicKey(node: Record<string, unknown>): boolean {
  return isRecord(node['reality-opts']) && Boolean(node['reality-opts']['public-key'])
}

function summarizeVless(node: Record<string, unknown>, tags: string[]): void {
  if (hasRealityPublicKey(node)) pushUniqueTag(tags, 'REALITY')
  else if (node.tls) pushUniqueTag(tags, 'TLS')
  const flow = asTrimmedString(node.flow)
  if (flow) pushUniqueTag(tags, flow.includes('vision') ? 'Vision' : flow)
  if (typeof node.network === 'string' && node.network !== 'tcp') {
    pushUniqueTag(tags, node.network.toUpperCase())
  }
}

function summarizeHysteria2(node: Record<string, unknown>, tags: string[]): void {
  const obfs = asTrimmedString(node.obfs)
  if (obfs) pushUniqueTag(tags, `obfs:${obfs}`)
  if (asTrimmedString(node.ports)) pushUniqueTag(tags, 'Hop')
  if (tags.length === 0) pushUniqueTag(tags, 'QUIC')
}

function summarizeOpenVpn(node: Record<string, unknown>, tags: string[]): void {
  const proto = asTrimmedString(node.proto).toUpperCase() || 'UDP'
  pushUniqueTag(tags, proto)
  const cipher =
    asTrimmedString(node.cipher) ||
    (Array.isArray(node['data-ciphers']) && typeof node['data-ciphers'][0] === 'string'
      ? node['data-ciphers'][0]
      : undefined)
  if (cipher) pushUniqueTag(tags, cipher)
}

function summarizeVmessOrTrojan(
  protocol: string,
  node: Record<string, unknown>,
  tags: string[]
): void {
  if (hasRealityPublicKey(node)) pushUniqueTag(tags, 'REALITY')
  else if (node.tls || protocol === 'trojan') pushUniqueTag(tags, 'TLS')
  if (typeof node.network === 'string' && node.network !== 'tcp') {
    pushUniqueTag(tags, node.network.toUpperCase())
  }
}

export function summarizeProtocolDetail(
  protocol: string,
  node: Record<string, unknown>
): string | undefined {
  const tags: string[] = []
  if (protocol === 'vless') summarizeVless(node, tags)
  else if (protocol === 'hysteria2') summarizeHysteria2(node, tags)
  else if (protocol === 'anytls') {
    const fp = asTrimmedString(node['client-fingerprint'])
    pushUniqueTag(tags, fp ? `uTLS:${fp}` : 'TLS')
  } else if (protocol === 'openvpn') summarizeOpenVpn(node, tags)
  else if (protocol === 'ss') {
    pushUniqueTag(tags, asTrimmedString(node.cipher))
    pushUniqueTag(tags, asTrimmedString(node.plugin))
  } else if (protocol === 'vmess' || protocol === 'trojan') {
    summarizeVmessOrTrojan(protocol, node, tags)
  } else if (protocol === 'tuic') {
    const cc = asTrimmedString(node['congestion-controller'])
    pushUniqueTag(tags, cc ? cc.toUpperCase() : 'QUIC')
  } else if (protocol === 'wireguard') {
    pushUniqueTag(tags, 'WG')
  }
  return tags.length > 0 ? tags.join(' · ') : undefined
}

export function createCoreParsedNode(params: {
  name: string
  protocol: ProxyProtocol
  host: string
  port: number
  coreNode: Record<string, unknown>
  unsupportedReason?: string
}): ParsedProxyNode {
  const { name, protocol, host, port, coreNode, unsupportedReason } = params
  return {
    tempId: `sub_${randomUUID().slice(0, 12)}`,
    name,
    protocol,
    protocolDetail: summarizeProtocolDetail(protocol, coreNode),
    host,
    port,
    coreManaged: true,
    supported: !unsupportedReason,
    ...(unsupportedReason ? { unsupportedReason } : { coreNode }),
    nodeFingerprint: computeCoreNodeFingerprint(protocol, host, port, coreNode)
  }
}

export function deduplicateNodeName(node: ParsedProxyNode, seenNames: Map<string, number>): void {
  const count = seenNames.get(node.name) ?? 0
  seenNames.set(node.name, count + 1)
  if (count > 0) {
    node.name = `${node.name} #${count + 1}`
    if (node.coreNode) node.coreNode.name = node.name
  }
}

export function toNodeSummary(node: ParsedProxyNode): ParsedSubscriptionNodeSummary {
  return {
    tempId: node.tempId,
    name: node.name,
    protocol: node.protocol,
    protocolDetail: node.protocolDetail,
    host: node.host,
    port: node.port,
    coreManaged: node.coreManaged,
    supported: node.supported,
    unsupportedReason: node.unsupportedReason
  }
}
