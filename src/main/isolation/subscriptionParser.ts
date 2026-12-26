/**
 * Unified proxy subscription & node parser for MuseIsle.
 *
 * Supports:
 * - Clash / Mihomo YAML subscriptions (`proxies:` list or raw YAML proxy sequence),
 *   preserving every native field verbatim (including `openvpn`, `vless` + REALITY/Vision,
 *   `hysteria2`, `anytls`, `ss`/`ss-2022`, `vmess`, `trojan`, `tuic`, `wireguard`, `snell`, `mieru`, `ssr`).
 * - Share URI lists & Base64-encoded subscriptions (`vless://`, `hysteria2://`, `hy2://`,
 *   `anytls://`, `trojan://`, `vmess://`, `ss://`, `tuic://`, `http://`, `https://`, `socks5://`, `socks5h://`).
 * - Raw OpenVPN `.ovpn` profiles (converted into native Mihomo `type: openvpn` nodes).
 */

import { createHash, randomUUID } from 'node:crypto'
import { load as yamlLoad } from 'js-yaml'
import { parseProxyLine, proxyEndpointIdentity, unbracketProxyHost } from '@shared/proxyUrl'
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

function isRecord(val: unknown): val is Record<string, unknown> {
  return Boolean(val) && typeof val === 'object' && !Array.isArray(val)
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

function decodeBase64Flexible(raw: string): string | null {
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

function toPortNumber(raw: unknown): number | null {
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

function parseBoolParam(raw: string | null): boolean | undefined {
  if (raw === null) return undefined
  const v = raw.trim().toLowerCase()
  if (v === '1' || v === 'true' || v === 'yes') return true
  if (v === '0' || v === 'false' || v === 'no') return false
  return undefined
}

function normalizeProtocolName(rawType: string): ProxyProtocol | string {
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

/**
 * Validate Mihomo `type: openvpn` mandatory fields before allowing import or batch startup.
 * Mihomo rejects any OpenVPN outbound missing `ca`, or missing both `cert+key` and `username`.
 */
export function validateOpenVpnNode(node: Record<string, unknown>): string | undefined {
  const hasCa = typeof node.ca === 'string' && node.ca.trim().length > 0
  if (!hasCa) {
    return 'OpenVPN 节点缺少必填的 CA 证书（需内联 <ca> 或 ca 字段）'
  }
  const hasCert = typeof node.cert === 'string' && node.cert.trim().length > 0
  const hasKey = typeof node.key === 'string' && node.key.trim().length > 0
  const hasUsername = typeof node.username === 'string' && node.username.trim().length > 0
  if (!(hasCert && hasKey) && !hasUsername) {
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
  const canonicalHost = unbracketProxyHost(host.trim().toLowerCase())
  const reality = isRecord(node['reality-opts']) ? node['reality-opts'] : undefined
  const ws = isRecord(node['ws-opts']) ? node['ws-opts'] : undefined
  const grpc = isRecord(node['grpc-opts']) ? node['grpc-opts'] : undefined
  const alpn = Array.isArray(node.alpn)
    ? node.alpn.filter((x): x is string => typeof x === 'string').join(',')
    : typeof node.alpn === 'string'
      ? node.alpn
      : ''
  const parts = {
    protocol: protocol.toLowerCase(),
    host: canonicalHost,
    port,
    ports:
      typeof node.ports === 'string' || typeof node.ports === 'number' ? String(node.ports) : '',
    uuid: typeof node.uuid === 'string' ? node.uuid : '',
    username: typeof node.username === 'string' ? node.username : '',
    passwordHash: shortSha256(node.password),
    privateKeyHash: shortSha256(node['private-key'] ?? node.key),
    publicKey: typeof node['public-key'] === 'string' ? node['public-key'] : '',
    wgIp: typeof node.ip === 'string' ? node.ip : '',
    alterId:
      typeof node.alterId === 'number' || typeof node.alterId === 'string'
        ? String(node.alterId)
        : '',
    network: typeof node.network === 'string' ? node.network : '',
    proto: typeof node.proto === 'string' ? node.proto : '',
    flow: typeof node.flow === 'string' ? node.flow : '',
    sni:
      typeof node.servername === 'string'
        ? node.servername
        : typeof node.sni === 'string'
          ? node.sni
          : '',
    cipher: typeof node.cipher === 'string' ? node.cipher : '',
    obfs: typeof node.obfs === 'string' ? node.obfs : '',
    obfsPasswordHash: shortSha256(node['obfs-password']),
    alpn,
    clientFingerprint:
      typeof node['client-fingerprint'] === 'string' ? node['client-fingerprint'] : '',
    skipCertVerify: Boolean(node['skip-cert-verify']),
    plugin: typeof node.plugin === 'string' ? node.plugin : '',
    pluginOptsHash: shortSha256(node['plugin-opts']),
    caHash: shortSha256(node.ca),
    certHash: shortSha256(node.cert),
    tlsCryptHash: shortSha256(node['tls-crypt'] ?? node['tls-crypt-v2'] ?? node['tls-auth']),
    dialerProxy: typeof node['dialer-proxy'] === 'string' ? node['dialer-proxy'].trim() : '',
    dialerChainHash: shortSha256(node[INTERNAL_DIALER_CHAIN_KEY]),
    pbk: typeof reality?.['public-key'] === 'string' ? reality['public-key'] : '',
    sid: typeof reality?.['short-id'] === 'string' ? reality['short-id'] : '',
    wsPath: typeof ws?.path === 'string' ? ws.path : '',
    grpcService: typeof grpc?.['grpc-service-name'] === 'string' ? grpc['grpc-service-name'] : ''
  }
  return `core_${createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 24)}`
}

export function summarizeProtocolDetail(
  protocol: string,
  node: Record<string, unknown>
): string | undefined {
  const tags: string[] = []
  const push = (val?: string): void => {
    const clean = val?.trim()
    if (clean && !tags.includes(clean)) tags.push(clean)
  }

  if (protocol === 'vless') {
    if (isRecord(node['reality-opts']) && node['reality-opts']['public-key']) {
      push('REALITY')
    } else if (node.tls) {
      push('TLS')
    }
    if (typeof node.flow === 'string' && node.flow.trim()) {
      push(node.flow.includes('vision') ? 'Vision' : node.flow.trim())
    }
    if (typeof node.network === 'string' && node.network !== 'tcp') {
      push(node.network.toUpperCase())
    }
  } else if (protocol === 'hysteria2') {
    if (typeof node.obfs === 'string' && node.obfs.trim()) {
      push(`obfs:${node.obfs.trim()}`)
    }
    if (typeof node.ports === 'string' && node.ports.trim()) {
      push('Hop')
    }
    if (tags.length === 0) push('QUIC')
  } else if (protocol === 'anytls') {
    if (typeof node['client-fingerprint'] === 'string' && node['client-fingerprint'].trim()) {
      push(`uTLS:${node['client-fingerprint'].trim()}`)
    } else {
      push('TLS')
    }
  } else if (protocol === 'openvpn') {
    const proto = typeof node.proto === 'string' ? node.proto.trim().toUpperCase() : 'UDP'
    push(proto)
    const cipher =
      typeof node.cipher === 'string' && node.cipher.trim()
        ? node.cipher.trim()
        : Array.isArray(node['data-ciphers']) && typeof node['data-ciphers'][0] === 'string'
          ? node['data-ciphers'][0]
          : undefined
    if (cipher) push(cipher)
  } else if (protocol === 'ss') {
    if (typeof node.cipher === 'string' && node.cipher.trim()) {
      push(node.cipher.trim())
    }
    if (typeof node.plugin === 'string' && node.plugin.trim()) {
      push(node.plugin.trim())
    }
  } else if (protocol === 'vmess' || protocol === 'trojan') {
    if (isRecord(node['reality-opts']) && node['reality-opts']['public-key']) {
      push('REALITY')
    } else if (node.tls || protocol === 'trojan') {
      push('TLS')
    }
    if (typeof node.network === 'string' && node.network !== 'tcp') {
      push(node.network.toUpperCase())
    }
  } else if (protocol === 'tuic') {
    if (typeof node['congestion-controller'] === 'string' && node['congestion-controller'].trim()) {
      push(node['congestion-controller'].trim().toUpperCase())
    } else {
      push('QUIC')
    }
  } else if (protocol === 'wireguard') {
    push('WG')
  }

  return tags.length > 0 ? tags.join(' · ') : undefined
}

const BUILTIN_CLASH_TARGETS = new Set(['DIRECT', 'REJECT', 'REJECT-DROP', 'PASS', 'COMPATIBLE'])
const MAX_DIALER_CHAIN_DEPTH = 8

function normalizeClashHopObject(
  rawObj: Record<string, unknown>,
  fallbackName: string
): { hopNode?: Record<string, unknown>; nextDialerProxy?: string; error?: string } {
  const rawType = typeof rawObj.type === 'string' ? rawObj.type.trim() : ''
  if (!rawType) {
    return { error: `前置节点 "${fallbackName}" 缺少 type 字段` }
  }
  const normalizedType = normalizeProtocolName(rawType)
  if (!isCoreProtocol(normalizedType) && !isStandardScheme(normalizedType)) {
    return { error: `前置节点 "${fallbackName}" 使用了暂不支持的协议: ${rawType}` }
  }
  const server = typeof rawObj.server === 'string' ? rawObj.server.trim() : ''
  const port = toPortNumber(rawObj.port ?? rawObj.ports)
  if (!server || !port) {
    return { error: `前置节点 "${fallbackName}" 缺少有效的 server 或 port` }
  }
  const name =
    typeof rawObj.name === 'string' && rawObj.name.trim() ? rawObj.name.trim() : fallbackName
  const hopNode: Record<string, unknown> = {
    ...rawObj,
    name,
    type:
      normalizedType === 'socks5h'
        ? 'socks5'
        : normalizedType === 'https'
          ? 'http'
          : normalizedType,
    server: unbracketProxyHost(server),
    port
  }
  delete hopNode[INTERNAL_DIALER_CHAIN_KEY]
  if (normalizedType === 'https') {
    hopNode.tls = true
  }
  if (normalizedType === 'openvpn') {
    const ovpnErr = validateOpenVpnNode(hopNode)
    if (ovpnErr) {
      return { error: `前置节点 "${name}" 无效：${ovpnErr}` }
    }
  }
  const nextDialerProxy =
    typeof rawObj['dialer-proxy'] === 'string' && rawObj['dialer-proxy'].trim()
      ? rawObj['dialer-proxy'].trim()
      : undefined
  return { hopNode, nextDialerProxy }
}

function buildGroupFirstProxyMap(parsed: unknown): Map<string, string> {
  const result = new Map<string, string>()
  if (!isRecord(parsed) || !Array.isArray(parsed['proxy-groups'])) return result
  for (const grp of parsed['proxy-groups']) {
    if (!isRecord(grp) || typeof grp.name !== 'string' || !Array.isArray(grp.proxies)) continue
    const groupName = grp.name.trim()
    if (!groupName) continue
    for (const member of grp.proxies) {
      if (typeof member !== 'string') continue
      const clean = member.trim()
      if (!clean || BUILTIN_CLASH_TARGETS.has(clean.toUpperCase())) continue
      result.set(groupName, clean)
      break
    }
  }
  return result
}

function resolveDialerProxyChain(
  originName: string,
  initialDialerProxy: string,
  rawProxyByName: ReadonlyMap<string, Record<string, unknown>>,
  groupFirstProxyByName: ReadonlyMap<string, string>
): { chain?: Record<string, unknown>[]; error?: string } {
  const visited = new Set<string>([originName])
  const reversedHops: Record<string, unknown>[] = []
  let currentTarget: string | undefined = initialDialerProxy.trim()

  while (currentTarget) {
    if (reversedHops.length >= MAX_DIALER_CHAIN_DEPTH) {
      return { error: `dialer-proxy 链式层级过深（超过 ${MAX_DIALER_CHAIN_DEPTH} 层）` }
    }
    if (currentTarget.toUpperCase() === 'DIRECT') {
      break
    }
    // Resolve proxy-group name indirection (e.g. `dialer-proxy: FRONT-GROUP` -> first concrete proxy).
    let resolvedName = currentTarget
    const groupVisited = new Set<string>()
    while (!rawProxyByName.has(resolvedName) && groupFirstProxyByName.has(resolvedName)) {
      if (groupVisited.has(resolvedName)) {
        return { error: `dialer-proxy 策略组存在循环引用："${resolvedName}"` }
      }
      groupVisited.add(resolvedName)
      resolvedName = groupFirstProxyByName.get(resolvedName)!
    }

    if (visited.has(resolvedName)) {
      return { error: `dialer-proxy 存在循环引用："${resolvedName}"` }
    }
    const rawDep = rawProxyByName.get(resolvedName)
    if (!rawDep) {
      return { error: `找不到同订阅前置节点 "${currentTarget}"（dialer-proxy 缺失）` }
    }
    visited.add(resolvedName)

    const normalized = normalizeClashHopObject(rawDep, resolvedName)
    if (normalized.error || !normalized.hopNode) {
      return { error: normalized.error ?? `前置节点 "${resolvedName}" 无效` }
    }
    reversedHops.push(normalized.hopNode)
    currentTarget = normalized.nextDialerProxy
  }

  // Return root-first order: [rootHop, ..., immediateParentHop]
  return { chain: reversedHops.reverse() }
}

function parseClashProxyObject(
  rawObj: Record<string, unknown>,
  index: number,
  warnings: string[]
): ParsedProxyNode | null {
  const rawType = typeof rawObj.type === 'string' ? rawObj.type.trim() : ''
  if (!rawType) {
    warnings.push(`节点 #${index + 1} 缺少 type 字段，已跳过`)
    return null
  }
  const normalizedType = normalizeProtocolName(rawType)
  const server = typeof rawObj.server === 'string' ? rawObj.server.trim() : ''
  const port = toPortNumber(rawObj.port ?? rawObj.ports)
  if (!server || !port) {
    warnings.push(
      `节点 "${String(rawObj.name ?? `#${index + 1}`)}" 缺少有效的 server 或 port，已跳过`
    )
    return null
  }

  const name =
    typeof rawObj.name === 'string' && rawObj.name.trim()
      ? rawObj.name.trim()
      : `${normalizedType.toUpperCase()}-${server}:${port}`

  // Plain standard HTTP/HTTPS/SOCKS5 without Mihomo-specific extensions can run directly via standard bridge.
  const hasAdvancedClashOpts = Boolean(
    rawObj['dialer-proxy'] ||
    rawObj['skip-cert-verify'] ||
    rawObj.fingerprint ||
    rawObj.sni ||
    rawObj['client-fingerprint'] ||
    rawObj.headers ||
    rawObj.smux
  )

  if (
    (normalizedType === 'http' ||
      normalizedType === 'https' ||
      normalizedType === 'socks5' ||
      normalizedType === 'socks5h') &&
    !hasAdvancedClashOpts
  ) {
    const scheme: ProxyScheme =
      normalizedType === 'http' && rawObj.tls === true
        ? 'https'
        : normalizedType === 'socks5'
          ? 'socks5h'
          : normalizedType
    const username =
      typeof rawObj.username === 'string' && rawObj.username ? rawObj.username : undefined
    const password =
      typeof rawObj.password === 'string' && rawObj.password ? rawObj.password : undefined
    const standardCreds: ProxyCredentials = {
      scheme,
      host: unbracketProxyHost(server),
      port,
      username,
      password
    }
    return {
      tempId: `sub_${randomUUID().slice(0, 12)}`,
      name,
      protocol: scheme,
      host: standardCreds.host,
      port,
      coreManaged: false,
      supported: true,
      nodeFingerprint: proxyEndpointIdentity(standardCreds),
      standardCreds
    }
  }

  if (isCoreProtocol(normalizedType) || isStandardScheme(normalizedType)) {
    const coreNode: Record<string, unknown> = {
      ...rawObj,
      name,
      type:
        normalizedType === 'socks5h'
          ? 'socks5'
          : normalizedType === 'https'
            ? 'http'
            : normalizedType,
      server: unbracketProxyHost(server),
      port
    }
    if (normalizedType === 'https') {
      coreNode.tls = true
    }

    const protocol: ProxyProtocol = normalizedType
    const ovpnError = protocol === 'openvpn' ? validateOpenVpnNode(coreNode) : undefined
    if (ovpnError) {
      warnings.push(`节点 "${name}"：${ovpnError}`)
      return {
        tempId: `sub_${randomUUID().slice(0, 12)}`,
        name,
        protocol,
        protocolDetail: summarizeProtocolDetail(protocol, coreNode),
        host: unbracketProxyHost(server),
        port,
        coreManaged: true,
        supported: false,
        unsupportedReason: ovpnError,
        nodeFingerprint: computeCoreNodeFingerprint(protocol, server, port, coreNode)
      }
    }

    return {
      tempId: `sub_${randomUUID().slice(0, 12)}`,
      name,
      protocol,
      protocolDetail: summarizeProtocolDetail(protocol, coreNode),
      host: unbracketProxyHost(server),
      port,
      coreManaged: true,
      supported: true,
      nodeFingerprint: computeCoreNodeFingerprint(protocol, server, port, coreNode),
      coreNode
    }
  }

  return {
    tempId: `sub_${randomUUID().slice(0, 12)}`,
    name,
    protocol: rawType.toLowerCase() as ProxyProtocol,
    host: unbracketProxyHost(server),
    port,
    coreManaged: true,
    supported: false,
    unsupportedReason: `暂不支持的代理协议: ${rawType}`,
    nodeFingerprint: computeCoreNodeFingerprint(rawType, server, port, rawObj)
  }
}

function parseVlessUri(line: string): ParsedProxyNode | null {
  let url: URL
  try {
    url = new URL(line)
  } catch {
    return null
  }
  const server = unbracketProxyHost(url.hostname)
  const port = toPortNumber(url.port || '443')
  const uuid = safeDecode(url.username)
  if (!server || !port || !uuid) return null

  const params = url.searchParams
  const name = safeDecode(url.hash.replace(/^#/, '')).trim() || `VLESS-${server}:${port}`
  const security = (params.get('security') ?? '').toLowerCase()
  const network = (params.get('type') ?? 'tcp').toLowerCase()
  const flow = params.get('flow')?.trim() || undefined
  const sni = params.get('sni')?.trim() || params.get('servername')?.trim() || undefined
  const fp = params.get('fp')?.trim() || undefined
  const pbk = params.get('pbk')?.trim() || undefined
  const sid = params.get('sid')?.trim() || undefined
  const alpnRaw = params.get('alpn')?.trim()
  const allowInsecure = parseBoolParam(params.get('allowInsecure') ?? params.get('insecure'))
  const encryption = params.get('encryption')?.trim()
  const packetEncoding = params.get('packetEncoding')?.trim()

  const coreNode: Record<string, unknown> = {
    name,
    type: 'vless',
    server,
    port,
    uuid,
    udp: true,
    tls: security === 'tls' || security === 'reality',
    network: network === 'httpupgrade' ? 'ws' : network
  }
  if (flow) coreNode.flow = flow
  if (sni) coreNode.servername = sni
  if (fp) coreNode['client-fingerprint'] = fp
  if (allowInsecure !== undefined) coreNode['skip-cert-verify'] = allowInsecure
  if (alpnRaw) {
    coreNode.alpn = alpnRaw
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
  }
  if (encryption && encryption !== 'none') {
    coreNode.encryption = encryption
  }
  if (packetEncoding) {
    coreNode['packet-encoding'] = packetEncoding
  }
  if (security === 'reality' && pbk) {
    coreNode['reality-opts'] = {
      'public-key': pbk,
      ...(sid ? { 'short-id': sid } : {})
    }
    if (!coreNode['client-fingerprint']) {
      coreNode['client-fingerprint'] = 'chrome'
    }
  }

  const hostHeader = params.get('host')?.trim()
  const pathParam = params.get('path')?.trim()
  if (network === 'ws' || network === 'httpupgrade') {
    const wsOpts: Record<string, unknown> = {}
    if (pathParam) wsOpts.path = safeDecode(pathParam)
    if (hostHeader) wsOpts.headers = { Host: hostHeader }
    if (network === 'httpupgrade') wsOpts['v2ray-http-upgrade'] = true
    if (Object.keys(wsOpts).length > 0) coreNode['ws-opts'] = wsOpts
  } else if (network === 'grpc') {
    const serviceName = params.get('serviceName')?.trim() || pathParam
    if (serviceName) coreNode['grpc-opts'] = { 'grpc-service-name': safeDecode(serviceName) }
  } else if (network === 'h2' || network === 'http') {
    coreNode.network = 'h2'
    const h2Opts: Record<string, unknown> = {}
    if (pathParam) h2Opts.path = safeDecode(pathParam)
    if (hostHeader)
      h2Opts.host = hostHeader
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
    if (Object.keys(h2Opts).length > 0) coreNode['h2-opts'] = h2Opts
  } else if (network === 'xhttp' || network === 'splithttp') {
    coreNode.network = 'xhttp'
    const xhttpOpts: Record<string, unknown> = {}
    if (pathParam) xhttpOpts.path = safeDecode(pathParam)
    if (hostHeader) xhttpOpts.host = hostHeader
    const mode = params.get('mode')?.trim()
    if (mode) xhttpOpts.mode = mode
    if (Object.keys(xhttpOpts).length > 0) coreNode['xhttp-opts'] = xhttpOpts
  }

  return {
    tempId: `sub_${randomUUID().slice(0, 12)}`,
    name,
    protocol: 'vless',
    protocolDetail: summarizeProtocolDetail('vless', coreNode),
    host: server,
    port,
    coreManaged: true,
    supported: true,
    nodeFingerprint: computeCoreNodeFingerprint('vless', server, port, coreNode),
    coreNode
  }
}

function parseHysteria2Uri(line: string): ParsedProxyNode | null {
  let url: URL
  try {
    url = new URL(line)
  } catch {
    return null
  }
  const server = unbracketProxyHost(url.hostname)
  const port = toPortNumber(url.port || '443')
  const password = url.password
    ? `${safeDecode(url.username)}:${safeDecode(url.password)}`
    : safeDecode(url.username)
  if (!server || !port || !password) return null

  const params = url.searchParams
  const name = safeDecode(url.hash.replace(/^#/, '')).trim() || `Hysteria2-${server}:${port}`
  const coreNode: Record<string, unknown> = {
    name,
    type: 'hysteria2',
    server,
    port,
    password
  }

  const sni = params.get('sni')?.trim() || params.get('peer')?.trim()
  if (sni) coreNode.sni = sni
  const obfs = params.get('obfs')?.trim()
  if (obfs && obfs !== 'none') {
    coreNode.obfs = obfs
    const obfsPassword = params.get('obfs-password')?.trim()
    if (obfsPassword) coreNode['obfs-password'] = safeDecode(obfsPassword)
  }
  const insecure = parseBoolParam(params.get('insecure') ?? params.get('allowInsecure'))
  if (insecure !== undefined) coreNode['skip-cert-verify'] = insecure
  const mport = params.get('mport')?.trim()
  if (mport) coreNode.ports = mport
  const alpn = params.get('alpn')?.trim()
  if (alpn)
    coreNode.alpn = alpn
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
  const pin = params.get('pinSHA256')?.trim()
  if (pin) coreNode.fingerprint = pin
  const up = params.get('upmbps')?.trim() || params.get('up')?.trim()
  if (up) coreNode.up = up
  const down = params.get('downmbps')?.trim() || params.get('down')?.trim()
  if (down) coreNode.down = down

  return {
    tempId: `sub_${randomUUID().slice(0, 12)}`,
    name,
    protocol: 'hysteria2',
    protocolDetail: summarizeProtocolDetail('hysteria2', coreNode),
    host: server,
    port,
    coreManaged: true,
    supported: true,
    nodeFingerprint: computeCoreNodeFingerprint('hysteria2', server, port, coreNode),
    coreNode
  }
}

function parseAnyTlsUri(line: string): ParsedProxyNode | null {
  let url: URL
  try {
    url = new URL(line)
  } catch {
    return null
  }
  const server = unbracketProxyHost(url.hostname)
  const port = toPortNumber(url.port || '443')
  const password = url.password
    ? `${safeDecode(url.username)}:${safeDecode(url.password)}`
    : safeDecode(url.username)
  if (!server || !port || !password) return null

  const params = url.searchParams
  const name = safeDecode(url.hash.replace(/^#/, '')).trim() || `AnyTLS-${server}:${port}`
  const coreNode: Record<string, unknown> = {
    name,
    type: 'anytls',
    server,
    port,
    password,
    udp: true
  }

  const sni = params.get('sni')?.trim()
  if (sni) coreNode.sni = sni
  const fp = params.get('fp')?.trim() || params.get('client-fingerprint')?.trim()
  if (fp) coreNode['client-fingerprint'] = fp
  const insecure = parseBoolParam(params.get('insecure') ?? params.get('allowInsecure'))
  if (insecure !== undefined) coreNode['skip-cert-verify'] = insecure
  const alpn = params.get('alpn')?.trim()
  if (alpn)
    coreNode.alpn = alpn
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)

  const checkInterval = Number(
    params.get('idle_session_check_interval') ?? params.get('idle-session-check-interval')
  )
  if (Number.isFinite(checkInterval) && checkInterval > 0) {
    coreNode['idle-session-check-interval'] = Math.round(checkInterval)
  }
  const timeout = Number(params.get('idle_session_timeout') ?? params.get('idle-session-timeout'))
  if (Number.isFinite(timeout) && timeout > 0) {
    coreNode['idle-session-timeout'] = Math.round(timeout)
  }
  const rawMinIdle = params.get('min_idle_session') ?? params.get('min-idle-session')
  if (rawMinIdle !== null && rawMinIdle.trim() !== '') {
    const minIdle = Number(rawMinIdle)
    if (Number.isFinite(minIdle) && minIdle >= 0) {
      coreNode['min-idle-session'] = Math.round(minIdle)
    }
  }

  return {
    tempId: `sub_${randomUUID().slice(0, 12)}`,
    name,
    protocol: 'anytls',
    protocolDetail: summarizeProtocolDetail('anytls', coreNode),
    host: server,
    port,
    coreManaged: true,
    supported: true,
    nodeFingerprint: computeCoreNodeFingerprint('anytls', server, port, coreNode),
    coreNode
  }
}

function parseTrojanUri(line: string): ParsedProxyNode | null {
  let url: URL
  try {
    url = new URL(line)
  } catch {
    return null
  }
  const server = unbracketProxyHost(url.hostname)
  const port = toPortNumber(url.port || '443')
  const password = url.password
    ? `${safeDecode(url.username)}:${safeDecode(url.password)}`
    : safeDecode(url.username)
  if (!server || !port || !password) return null

  const params = url.searchParams
  const name = safeDecode(url.hash.replace(/^#/, '')).trim() || `Trojan-${server}:${port}`
  const network = (params.get('type') ?? 'tcp').toLowerCase()
  const coreNode: Record<string, unknown> = {
    name,
    type: 'trojan',
    server,
    port,
    password,
    udp: true
  }
  const sni = params.get('sni')?.trim() || params.get('peer')?.trim()
  if (sni) coreNode.sni = sni
  const fp = params.get('fp')?.trim()
  if (fp) coreNode['client-fingerprint'] = fp
  const insecure = parseBoolParam(params.get('allowInsecure') ?? params.get('insecure'))
  if (insecure !== undefined) coreNode['skip-cert-verify'] = insecure
  const alpn = params.get('alpn')?.trim()
  if (alpn)
    coreNode.alpn = alpn
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)

  if (network === 'ws') {
    coreNode.network = 'ws'
    const wsOpts: Record<string, unknown> = {}
    if (params.get('path')) wsOpts.path = safeDecode(params.get('path')!)
    if (params.get('host')) wsOpts.headers = { Host: params.get('host')! }
    if (Object.keys(wsOpts).length > 0) coreNode['ws-opts'] = wsOpts
  } else if (network === 'grpc') {
    coreNode.network = 'grpc'
    const svc = params.get('serviceName')?.trim() || params.get('path')?.trim()
    if (svc) coreNode['grpc-opts'] = { 'grpc-service-name': safeDecode(svc) }
  }
  const pbk = params.get('pbk')?.trim()
  if (params.get('security')?.toLowerCase() === 'reality' && pbk) {
    coreNode['reality-opts'] = {
      'public-key': pbk,
      ...(params.get('sid')?.trim() ? { 'short-id': params.get('sid')!.trim() } : {})
    }
  }

  return {
    tempId: `sub_${randomUUID().slice(0, 12)}`,
    name,
    protocol: 'trojan',
    protocolDetail: summarizeProtocolDetail('trojan', coreNode),
    host: server,
    port,
    coreManaged: true,
    supported: true,
    nodeFingerprint: computeCoreNodeFingerprint('trojan', server, port, coreNode),
    coreNode
  }
}

function parseVmessUri(line: string): ParsedProxyNode | null {
  const payload = line.slice('vmess://'.length).trim()
  const decoded = decodeBase64Flexible(payload)
  if (!decoded) return null
  let obj: Record<string, unknown>
  try {
    const parsed = JSON.parse(decoded)
    if (!isRecord(parsed)) return null
    obj = parsed
  } catch {
    return null
  }
  const server = typeof obj.add === 'string' ? unbracketProxyHost(obj.add.trim()) : ''
  const port = toPortNumber(obj.port)
  const uuid = typeof obj.id === 'string' ? obj.id.trim() : ''
  if (!server || !port || !uuid) return null

  const name = (typeof obj.ps === 'string' && obj.ps.trim()) || `VMess-${server}:${port}`
  const network =
    typeof obj.net === 'string' && obj.net.trim() ? obj.net.trim().toLowerCase() : 'tcp'
  const tlsEnabled = typeof obj.tls === 'string' && obj.tls.toLowerCase() === 'tls'
  const coreNode: Record<string, unknown> = {
    name,
    type: 'vmess',
    server,
    port,
    uuid,
    alterId: Number.isFinite(Number(obj.aid)) ? Number(obj.aid) : 0,
    cipher: typeof obj.scy === 'string' && obj.scy.trim() ? obj.scy.trim() : 'auto',
    udp: true,
    tls: tlsEnabled
  }
  if (typeof obj.sni === 'string' && obj.sni.trim()) coreNode.servername = obj.sni.trim()
  if (typeof obj.fp === 'string' && obj.fp.trim()) coreNode['client-fingerprint'] = obj.fp.trim()
  if (typeof obj.alpn === 'string' && obj.alpn.trim()) {
    coreNode.alpn = obj.alpn
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
  }
  if (network === 'ws') {
    coreNode.network = 'ws'
    const wsOpts: Record<string, unknown> = {}
    if (typeof obj.path === 'string' && obj.path) wsOpts.path = obj.path
    if (typeof obj.host === 'string' && obj.host) wsOpts.headers = { Host: obj.host }
    if (Object.keys(wsOpts).length > 0) coreNode['ws-opts'] = wsOpts
  } else if (network === 'grpc') {
    coreNode.network = 'grpc'
    if (typeof obj.path === 'string' && obj.path) {
      coreNode['grpc-opts'] = { 'grpc-service-name': obj.path }
    }
  } else if (network === 'h2') {
    coreNode.network = 'h2'
    const h2Opts: Record<string, unknown> = {}
    if (typeof obj.path === 'string' && obj.path) h2Opts.path = obj.path
    if (typeof obj.host === 'string' && obj.host) {
      h2Opts.host = obj.host
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
    }
    if (Object.keys(h2Opts).length > 0) coreNode['h2-opts'] = h2Opts
  }

  return {
    tempId: `sub_${randomUUID().slice(0, 12)}`,
    name,
    protocol: 'vmess',
    protocolDetail: summarizeProtocolDetail('vmess', coreNode),
    host: server,
    port,
    coreManaged: true,
    supported: true,
    nodeFingerprint: computeCoreNodeFingerprint('vmess', server, port, coreNode),
    coreNode
  }
}

function parseShadowsocksUri(line: string): ParsedProxyNode | null {
  const rest = line.slice('ss://'.length).trim()
  const hashIdx = rest.indexOf('#')
  const nameFromHash = hashIdx >= 0 ? safeDecode(rest.slice(hashIdx + 1)).trim() : ''
  const withoutHash = hashIdx >= 0 ? rest.slice(0, hashIdx) : rest
  const queryIdx = withoutHash.indexOf('?')
  const queryStr = queryIdx >= 0 ? withoutHash.slice(queryIdx + 1) : ''
  const mainPart = queryIdx >= 0 ? withoutHash.slice(0, queryIdx) : withoutHash

  let cipher = ''
  let password = ''
  let server = ''
  let port: number | null = null

  if (mainPart.includes('@')) {
    const atIdx = mainPart.lastIndexOf('@')
    const userInfoRaw = mainPart.slice(0, atIdx)
    const hostPort = mainPart.slice(atIdx + 1)
    const decodedUserInfo = userInfoRaw.includes(':')
      ? safeDecode(userInfoRaw)
      : (decodeBase64Flexible(userInfoRaw) ?? safeDecode(userInfoRaw))
    const cIdx = decodedUserInfo.indexOf(':')
    if (cIdx <= 0) return null
    cipher = decodedUserInfo.slice(0, cIdx).trim()
    password = decodedUserInfo.slice(cIdx + 1)
    try {
      const parsedHost = new URL(`http://${hostPort}`)
      server = unbracketProxyHost(parsedHost.hostname)
      port = toPortNumber(parsedHost.port)
    } catch {
      return null
    }
  } else {
    const decoded = decodeBase64Flexible(mainPart)
    if (!decoded || !decoded.includes('@')) return null
    const atIdx = decoded.lastIndexOf('@')
    const userInfo = decoded.slice(0, atIdx)
    const hostPort = decoded.slice(atIdx + 1)
    const cIdx = userInfo.indexOf(':')
    if (cIdx <= 0) return null
    cipher = userInfo.slice(0, cIdx).trim()
    password = userInfo.slice(cIdx + 1)
    try {
      const parsedHost = new URL(`http://${hostPort}`)
      server = unbracketProxyHost(parsedHost.hostname)
      port = toPortNumber(parsedHost.port)
    } catch {
      return null
    }
  }

  if (!cipher || !server || !port) return null
  const name = nameFromHash || `SS-${server}:${port}`
  const coreNode: Record<string, unknown> = {
    name,
    type: 'ss',
    server,
    port,
    cipher,
    password,
    udp: true
  }

  if (queryStr) {
    const params = new URLSearchParams(queryStr)
    const pluginRaw = params.get('plugin')?.trim()
    if (pluginRaw) {
      const parts = pluginRaw.split(';')
      const pluginName = parts[0]?.trim()
      if (pluginName === 'obfs-local' || pluginName === 'simple-obfs') {
        coreNode.plugin = 'obfs'
        const opts: Record<string, string> = {}
        for (const p of parts.slice(1)) {
          const [k, ...v] = p.split('=')
          if (k === 'obfs') opts.mode = v.join('=')
          else if (k === 'obfs-host') opts.host = v.join('=')
        }
        if (Object.keys(opts).length > 0) coreNode['plugin-opts'] = opts
      } else if (pluginName === 'v2ray-plugin') {
        coreNode.plugin = 'v2ray-plugin'
        const opts: Record<string, unknown> = {}
        for (const p of parts.slice(1)) {
          const [k, ...v] = p.split('=')
          if (k === 'tls') opts.tls = true
          else if (k && v.length > 0) opts[k] = v.join('=')
        }
        if (Object.keys(opts).length > 0) coreNode['plugin-opts'] = opts
      }
    }
  }

  return {
    tempId: `sub_${randomUUID().slice(0, 12)}`,
    name,
    protocol: 'ss',
    protocolDetail: summarizeProtocolDetail('ss', coreNode),
    host: server,
    port,
    coreManaged: true,
    supported: true,
    nodeFingerprint: computeCoreNodeFingerprint('ss', server, port, coreNode),
    coreNode
  }
}

function parseTuicUri(line: string): ParsedProxyNode | null {
  let url: URL
  try {
    url = new URL(line)
  } catch {
    return null
  }
  const server = unbracketProxyHost(url.hostname)
  const port = toPortNumber(url.port || '443')
  const uuid = safeDecode(url.username)
  const password = safeDecode(url.password)
  if (!server || !port || !uuid) return null

  const params = url.searchParams
  const name = safeDecode(url.hash.replace(/^#/, '')).trim() || `TUIC-${server}:${port}`
  const coreNode: Record<string, unknown> = {
    name,
    type: 'tuic',
    server,
    port,
    uuid,
    ...(password ? { password } : {}),
    udp: true
  }
  const sni = params.get('sni')?.trim()
  if (sni) coreNode.sni = sni
  const cc = params.get('congestion_control')?.trim()
  if (cc) coreNode['congestion-controller'] = cc
  const udpRelay = params.get('udp_relay_mode')?.trim()
  if (udpRelay) coreNode['udp-relay-mode'] = udpRelay
  const alpn = params.get('alpn')?.trim()
  if (alpn)
    coreNode.alpn = alpn
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
  const disableSni = parseBoolParam(params.get('disable_sni'))
  if (disableSni !== undefined) coreNode['disable-sni'] = disableSni
  const reduceRtt = parseBoolParam(params.get('reduce_rtt'))
  if (reduceRtt !== undefined) coreNode['reduce-rtt'] = reduceRtt
  const insecure = parseBoolParam(params.get('allow_insecure') ?? params.get('insecure'))
  if (insecure !== undefined) coreNode['skip-cert-verify'] = insecure

  return {
    tempId: `sub_${randomUUID().slice(0, 12)}`,
    name,
    protocol: 'tuic',
    protocolDetail: summarizeProtocolDetail('tuic', coreNode),
    host: server,
    port,
    coreManaged: true,
    supported: true,
    nodeFingerprint: computeCoreNodeFingerprint('tuic', server, port, coreNode),
    coreNode
  }
}

/**
 * Detect whether a single `http://` or `https://` line looks like a remote subscription link
 * (e.g. `https://provider.example/sub.yaml` or `https://provider.example/api?token=...`)
 * rather than a static HTTP/HTTPS proxy server endpoint (`http://user:pass@1.2.3.4:8080`).
 */
export function isLikelySubscriptionHttpUrl(raw: string): boolean {
  const trimmed = raw.trim()
  if (!/^https?:\/\//i.test(trimmed) || /\s/.test(trimmed)) return false
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return false
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
  if (parsed.username || parsed.password) return false
  const hasNonRootPath = parsed.pathname.length > 1
  const hasQuery = parsed.search.length > 1
  return hasNonRootPath || hasQuery
}

function parseShareUriLine(
  rawLine: string,
  defaultScheme: ProxyScheme = 'socks5h'
): ParsedProxyNode | null {
  const line = rawLine.trim()
  if (!line || line.startsWith('#') || line.startsWith('//')) return null

  const lower = line.toLowerCase()
  if (lower.startsWith('vless://')) return parseVlessUri(line)
  if (lower.startsWith('hysteria2://') || lower.startsWith('hy2://')) return parseHysteria2Uri(line)
  if (lower.startsWith('anytls://')) return parseAnyTlsUri(line)
  if (lower.startsWith('trojan://')) return parseTrojanUri(line)
  if (lower.startsWith('vmess://')) return parseVmessUri(line)
  if (lower.startsWith('ss://')) return parseShadowsocksUri(line)
  if (lower.startsWith('tuic://')) return parseTuicUri(line)

  // Fallback to standard static proxy line (http://, https://, socks5://, socks5h://, host:port:user:pass)
  const hashIdx = line.indexOf('#')
  const lineNoHash = hashIdx > 0 ? line.slice(0, hashIdx).trim() : line
  if (isLikelySubscriptionHttpUrl(lineNoHash)) return null
  const labelFromHash = hashIdx > 0 ? safeDecode(line.slice(hashIdx + 1)).trim() : ''
  const creds = parseProxyLine(lineNoHash, defaultScheme)
  if (!creds) return null

  const cleanHost = unbracketProxyHost(creds.host)
  const standardCreds: ProxyCredentials = { ...creds, host: cleanHost }
  return {
    tempId: `sub_${randomUUID().slice(0, 12)}`,
    name: labelFromHash || `${creds.scheme.toUpperCase()}-${cleanHost}:${creds.port}`,
    protocol: creds.scheme,
    host: cleanHost,
    port: creds.port,
    coreManaged: false,
    supported: true,
    nodeFingerprint: proxyEndpointIdentity(standardCreds),
    standardCreds
  }
}

function extractXmlBlock(content: string, tag: string): string | undefined {
  const re = new RegExp(`<${tag}>\\s*([\\s\\S]*?)\\s*</${tag}>`, 'i')
  const m = re.exec(content)
  return m?.[1]?.trim() ? `${m[1].trim()}\n` : undefined
}

function looksLikeOvpn(content: string): boolean {
  const hasRemote = /^\s*remote\s+\S+/m.test(content)
  const hasOvpnDirective =
    /^\s*(?:client|dev\s+tun|proto\s+(?:tcp|udp)|<ca>|<tls-crypt>|<tls-auth>)/m.test(content)
  return hasRemote && hasOvpnDirective
}

export function parseOvpnContent(content: string, sourceLabel?: string): ParsedProxyNode | null {
  if (!looksLikeOvpn(content)) return null

  const remoteMatch = /^\s*remote\s+(\S+)(?:\s+(\d+))?(?:\s+(tcp\S*|udp\S*))?/m.exec(content)
  if (!remoteMatch) return null
  const server = unbracketProxyHost(remoteMatch[1]!.trim())
  const port = toPortNumber(remoteMatch[2] ?? '1194')
  if (!server || !port) return null

  const protoDirective = /^\s*proto\s+(\S+)/m.exec(content)?.[1] ?? remoteMatch[3] ?? 'udp'
  const proto = protoDirective.toLowerCase().startsWith('tcp') ? 'tcp' : 'udp'
  const cipher = /^\s*cipher\s+(\S+)/m.exec(content)?.[1]?.trim()
  const dataCiphersRaw = /^\s*data-ciphers\s+(\S+)/m.exec(content)?.[1]?.trim()
  const dataCiphersFallback = /^\s*data-ciphers-fallback\s+(\S+)/m.exec(content)?.[1]?.trim()
  const auth = /^\s*auth\s+(\S+)/m.exec(content)?.[1]?.trim()
  const compLzoMatch = /^\s*comp-lzo(?:\s+(\S+))?/m.exec(content)
  const keyDirectionMatch = /^\s*key-direction\s+(\d+)/m.exec(content)
  const mtuMatch = /^\s*(?:tun-mtu|mtu)\s+(\d+)/m.exec(content)

  const ca = extractXmlBlock(content, 'ca')
  const cert = extractXmlBlock(content, 'cert')
  const key = extractXmlBlock(content, 'key')
  const tlsAuth = extractXmlBlock(content, 'tls-auth')
  const tlsCrypt = extractXmlBlock(content, 'tls-crypt')
  const tlsCryptV2 = extractXmlBlock(content, 'tls-crypt-v2')
  const authUserPassBlock = extractXmlBlock(content, 'auth-user-pass')

  let username: string | undefined
  let password: string | undefined
  if (authUserPassBlock) {
    const credLines = authUserPassBlock
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
    username = credLines[0]
    password = credLines[1]
  }

  const name = sourceLabel?.replace(/\.ovpn$/i, '').trim() || `OpenVPN-${server}:${port}`

  const coreNode: Record<string, unknown> = {
    name,
    type: 'openvpn',
    server,
    port,
    proto,
    udp: proto === 'udp'
  }
  if (cipher) coreNode.cipher = cipher
  if (dataCiphersRaw) {
    coreNode['data-ciphers'] = dataCiphersRaw
      .split(':')
      .map((s) => s.trim())
      .filter(Boolean)
  }
  if (dataCiphersFallback) coreNode['data-ciphers-fallback'] = dataCiphersFallback
  if (auth) coreNode.auth = auth
  if (compLzoMatch) coreNode['comp-lzo'] = compLzoMatch[1]?.trim() || 'yes'
  if (keyDirectionMatch) coreNode['key-direction'] = Number(keyDirectionMatch[1])
  if (mtuMatch) coreNode.mtu = Number(mtuMatch[1])
  if (ca) coreNode.ca = ca
  if (cert) coreNode.cert = cert
  if (key) coreNode.key = key
  if (tlsAuth) coreNode['tls-auth'] = tlsAuth
  if (tlsCrypt) coreNode['tls-crypt'] = tlsCrypt
  if (tlsCryptV2) coreNode['tls-crypt-v2'] = tlsCryptV2
  if (username) coreNode.username = username
  if (password) coreNode.password = password

  const ovpnError = validateOpenVpnNode(coreNode)
  if (ovpnError) {
    return {
      tempId: `sub_${randomUUID().slice(0, 12)}`,
      name,
      protocol: 'openvpn',
      protocolDetail: summarizeProtocolDetail('openvpn', coreNode),
      host: server,
      port,
      coreManaged: true,
      supported: false,
      unsupportedReason: ovpnError,
      nodeFingerprint: computeCoreNodeFingerprint('openvpn', server, port, coreNode)
    }
  }

  return {
    tempId: `sub_${randomUUID().slice(0, 12)}`,
    name,
    protocol: 'openvpn',
    protocolDetail: summarizeProtocolDetail('openvpn', coreNode),
    host: server,
    port,
    coreManaged: true,
    supported: true,
    nodeFingerprint: computeCoreNodeFingerprint('openvpn', server, port, coreNode),
    coreNode
  }
}

/**
 * Parse any supported proxy subscription or raw configuration payload:
 * - Clash / Mihomo YAML (`proxies: [...]` or bare sequence of proxy objects)
 * - Raw `.ovpn` OpenVPN config
 * - Multi-line URI list (`vless://`, `hy2://`, `anytls://`, `ss://`, `vmess://`, `trojan://`, `tuic://`, `http://`, `socks5://`)
 * - Base64-encoded subscription body
 */
export function parseSubscriptionContent(
  rawText: string,
  opts?: { defaultScheme?: ProxyScheme; sourceLabel?: string }
): ParsedSubscriptionPayload {
  const warnings: string[] = []
  const trimmed = rawText.replace(/^\uFEFF/, '').trim()
  if (!trimmed) {
    return { sourceType: 'uri_list', nodes: [], warnings: ['输入内容为空'] }
  }

  // 1. Check raw OpenVPN `.ovpn` profile first (since `.ovpn` has `<ca>` tags that aren't YAML).
  if (looksLikeOvpn(trimmed)) {
    const ovpnNode = parseOvpnContent(trimmed, opts?.sourceLabel)
    if (ovpnNode) {
      if (!ovpnNode.supported && ovpnNode.unsupportedReason) {
        warnings.push(`OpenVPN 配置 "${ovpnNode.name}"：${ovpnNode.unsupportedReason}`)
      }
      return { sourceType: 'ovpn', nodes: [ovpnNode], warnings }
    }
  }

  // 2. Check if content looks like Clash / Mihomo YAML (contains `proxies:` or `- name:` + `type:` + `server:`).
  const looksLikeYaml =
    /(?:^|\n)\s*proxies\s*:/m.test(trimmed) ||
    (/(?:^|\n)\s*-\s*name\s*:/m.test(trimmed) && /(?:^|\n)\s*type\s*:/m.test(trimmed))

  if (looksLikeYaml) {
    try {
      // Preserve leading zeros, scientific-looking hex (e.g. `12e4`), hex literals (`0x...`),
      // and >16-digit numeric strings on Clash fields that MUST remain strings (like REALITY `short-id`).
      const sanitizedYaml = trimmed.replace(
        /(^|[\s,{])((?:short-id|password|username|obfs-password|uuid|public-key|private-key)\s*:\s*)((?:0[xXoObB][0-9a-fA-F_]+|[0-9][0-9_]*(?:\.[0-9_]+)?(?:[eE][+-]?[0-9_]+)?))(?=\s*(?:[,}\r\n#]|$))/gm,
        '$1$2"$3"'
      )
      const parsed = yamlLoad(sanitizedYaml)
      let proxyItems: unknown[] | undefined
      if (isRecord(parsed) && Array.isArray(parsed.proxies)) {
        proxyItems = parsed.proxies
      } else if (Array.isArray(parsed)) {
        proxyItems = parsed
      }
      if (proxyItems && proxyItems.length > 0) {
        const rawProxyByName = new Map<string, Record<string, unknown>>()
        for (const item of proxyItems) {
          if (!isRecord(item) || typeof item.name !== 'string') continue
          const rawName = item.name.trim()
          if (rawName && !rawProxyByName.has(rawName)) {
            rawProxyByName.set(rawName, item)
          }
        }
        const groupFirstProxyByName = buildGroupFirstProxyMap(parsed)

        const nodes: ParsedProxyNode[] = []
        const seenNames = new Map<string, number>()
        for (let i = 0; i < proxyItems.length; i += 1) {
          const item = proxyItems[i]
          if (!isRecord(item)) continue
          const node = parseClashProxyObject(item, i, warnings)
          if (!node) continue
          const originalName = node.name
          const count = seenNames.get(node.name) ?? 0
          seenNames.set(node.name, count + 1)
          if (count > 0) {
            node.name = `${node.name} #${count + 1}`
            if (node.coreNode) node.coreNode.name = node.name
          }

          // Resolve `dialer-proxy` chain dependencies within the same subscription so standalone
          // slot tunnels and batch probes include all upstream hop definitions automatically.
          if (
            node.supported &&
            node.coreNode &&
            typeof node.coreNode['dialer-proxy'] === 'string' &&
            node.coreNode['dialer-proxy'].trim()
          ) {
            const dialerTarget = node.coreNode['dialer-proxy'].trim()
            if (dialerTarget.toUpperCase() === 'DIRECT') {
              delete node.coreNode['dialer-proxy']
            } else if (dialerTarget !== '__museisle_relay__') {
              const resolvedChain = resolveDialerProxyChain(
                originalName,
                dialerTarget,
                rawProxyByName,
                groupFirstProxyByName
              )
              if (resolvedChain.error) {
                node.supported = false
                node.unsupportedReason = resolvedChain.error
                delete node.coreNode
                warnings.push(`节点 "${node.name}"：${resolvedChain.error}`)
              } else if (resolvedChain.chain && resolvedChain.chain.length > 0) {
                node.coreNode[INTERNAL_DIALER_CHAIN_KEY] = resolvedChain.chain
                const immediateHopName = String(
                  resolvedChain.chain[resolvedChain.chain.length - 1]?.name ?? dialerTarget
                )
                node.protocolDetail = node.protocolDetail
                  ? `${node.protocolDetail} · via ${immediateHopName}`
                  : `via ${immediateHopName}`
                node.nodeFingerprint = computeCoreNodeFingerprint(
                  node.protocol,
                  node.host,
                  node.port,
                  node.coreNode
                )
              }
            }
          }

          nodes.push(node)
        }
        return { sourceType: 'yaml', nodes, warnings }
      }
      warnings.push('YAML 中未找到有效的 proxies 节点列表')
      return { sourceType: 'yaml', nodes: [], warnings }
    } catch (err) {
      warnings.push(`YAML 解析失败：${err instanceof Error ? err.message : String(err)}`)
      return { sourceType: 'yaml', nodes: [], warnings }
    }
  }

  // 3. Check if content is a single Base64-encoded subscription blob (common for V2Ray/Clash sub URLs).
  let candidateText = trimmed
  const hasKnownUriPrefix =
    /(?:^|\n)\s*(?:vless|vmess|trojan|ss|ssr|hysteria2|hy2|anytls|tuic|https?|socks5h?):\/\//i.test(
      trimmed
    )
  const tryAdoptDecodedBase64 = (decoded: string | null): ParsedSubscriptionPayload | null => {
    if (!decoded) return null
    if (looksLikeOvpn(decoded) || /(?:^|\n)\s*proxies\s*:/m.test(decoded)) {
      return parseSubscriptionContent(decoded, opts)
    }
    if (/:\/\//.test(decoded)) {
      candidateText = decoded
    }
    return null
  }
  if (!hasKnownUriPrefix && !trimmed.includes(':') && !trimmed.includes(' ')) {
    const nested = tryAdoptDecodedBase64(decodeBase64Flexible(trimmed))
    if (nested) return nested
  } else if (!hasKnownUriPrefix && !trimmed.includes('://')) {
    const compact = trimmed.replace(/\s+/g, '')
    if (/^[A-Za-z0-9+/=_-]{24,}$/.test(compact)) {
      const nested = tryAdoptDecodedBase64(decodeBase64Flexible(compact))
      if (nested) return nested
    }
  }

  // 4. Parse line-by-line URIs / standard static proxy lines.
  const nodes: ParsedProxyNode[] = []
  const seenNames = new Map<string, number>()
  const lines = candidateText.split(/\r?\n/)
  for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
    const line = lines[lineIdx]!.trim()
    if (!line || line.startsWith('#') || line.startsWith('//')) continue
    const node = parseShareUriLine(line, opts?.defaultScheme ?? 'socks5h')
    if (node) {
      const count = seenNames.get(node.name) ?? 0
      seenNames.set(node.name, count + 1)
      if (count > 0) {
        node.name = `${node.name} #${count + 1}`
        if (node.coreNode) node.coreNode.name = node.name
      }
      nodes.push(node)
    } else if (isLikelySubscriptionHttpUrl(line)) {
      warnings.push(
        `第 ${lineIdx + 1} 行是订阅链接而非代理节点，请切到「订阅链接 (URL)」标签拉取，或单行粘贴以自动拉取`
      )
    } else {
      const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\//.exec(line)
      const safeHint = schemeMatch ? `协议 ${schemeMatch[1]!.toLowerCase()}://` : '格式不受支持'
      warnings.push(`第 ${lineIdx + 1} 行无法识别（${safeHint}），已跳过`)
    }
  }

  return { sourceType: 'uri_list', nodes, warnings }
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
