/**
 * Per-protocol proxy share-URI parsers (`vless://`, `hysteria2://`, `anytls://`,
 * `trojan://`, `vmess://`, `ss://`, `tuic://`, plus standard `http/https/socks5` lines).
 *
 * Responsibility: parse single share URI lines into normalized `ParsedProxyNode` entries
 * Features: subscription URI list and Base64 subscription import
 * Depends on: proxyUrl (standard line parsing & identity), subscription/nodeModel, subscription/uriTransport
 */

import { randomUUID } from 'node:crypto'
import { parseProxyLine, proxyEndpointIdentity, unbracketProxyHost } from '@shared/proxyUrl'
import type { ProxyCredentials, ProxyScheme } from '@shared/types'
import {
  createCoreParsedNode,
  decodeBase64Flexible,
  isRecord,
  parseBoolParam,
  parseCsvList,
  safeDecode,
  toPortNumber,
  type ParsedProxyNode
} from './nodeModel'
import {
  applyCommonTlsParams,
  applyShadowsocksPlugin,
  applyUriTransportOptions,
  applyVmessTransport,
  getParam
} from './uriTransport'

function tryParseUrl(line: string): URL | null {
  try {
    return new URL(line)
  } catch {
    return null
  }
}

function extractUrlPassword(url: URL): string {
  return url.password
    ? `${safeDecode(url.username)}:${safeDecode(url.password)}`
    : safeDecode(url.username)
}

function extractUrlFragmentName(url: URL, fallback: string): string {
  return safeDecode(url.hash.replace(/^#/, '')).trim() || fallback
}

function parsePositiveIntParam(params: URLSearchParams, ...keys: string[]): number | undefined {
  for (const key of keys) {
    const raw = params.get(key)
    if (raw === null) continue
    const num = Number(raw)
    if (Number.isFinite(num) && num > 0) return Math.round(num)
  }
  return undefined
}

function readTrimmedField(obj: Record<string, unknown>, key: string): string {
  const val = obj[key]
  return typeof val === 'string' ? val.trim() : ''
}

function applyVlessExtraParams(
  coreNode: Record<string, unknown>,
  params: URLSearchParams,
  security: string
): void {
  const flow = getParam(params, 'flow')
  if (flow) coreNode.flow = flow
  const encryption = getParam(params, 'encryption')
  if (encryption && encryption !== 'none') coreNode.encryption = encryption
  const packetEncoding = getParam(params, 'packetEncoding')
  if (packetEncoding) coreNode['packet-encoding'] = packetEncoding

  const pbk = getParam(params, 'pbk')
  const sid = getParam(params, 'sid')
  if (security === 'reality' && pbk) {
    coreNode['reality-opts'] = { 'public-key': pbk, ...(sid ? { 'short-id': sid } : {}) }
    if (!coreNode['client-fingerprint']) coreNode['client-fingerprint'] = 'chrome'
  }
}

function parseVlessUri(line: string): ParsedProxyNode | null {
  const url = tryParseUrl(line)
  if (!url) return null
  const server = unbracketProxyHost(url.hostname)
  const port = toPortNumber(url.port || '443')
  const uuid = safeDecode(url.username)
  if (!server || !port || !uuid) return null

  const params = url.searchParams
  const name = extractUrlFragmentName(url, `VLESS-${server}:${port}`)
  const security = (params.get('security') ?? '').toLowerCase()
  const network = (params.get('type') ?? 'tcp').toLowerCase()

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
  applyCommonTlsParams(coreNode, params, {
    sniField: 'servername',
    sniKeys: ['sni', 'servername'],
    fpKeys: ['fp'],
    insecureKeys: ['allowInsecure', 'insecure']
  })
  applyVlessExtraParams(coreNode, params, security)
  applyUriTransportOptions(coreNode, network, params)
  return createCoreParsedNode({ name, protocol: 'vless', host: server, port, coreNode })
}

function parseHysteria2Uri(line: string): ParsedProxyNode | null {
  const url = tryParseUrl(line)
  if (!url) return null
  const server = unbracketProxyHost(url.hostname)
  const port = toPortNumber(url.port || '443')
  const password = extractUrlPassword(url)
  if (!server || !port || !password) return null

  const params = url.searchParams
  const name = extractUrlFragmentName(url, `Hysteria2-${server}:${port}`)
  const coreNode: Record<string, unknown> = { name, type: 'hysteria2', server, port, password }

  applyCommonTlsParams(coreNode, params, {
    sniField: 'sni',
    sniKeys: ['sni', 'peer'],
    fpKeys: [],
    insecureKeys: ['insecure', 'allowInsecure']
  })
  const obfs = getParam(params, 'obfs')
  if (obfs && obfs !== 'none') {
    coreNode.obfs = obfs
    const obfsPassword = getParam(params, 'obfs-password')
    if (obfsPassword) coreNode['obfs-password'] = safeDecode(obfsPassword)
  }
  const mport = getParam(params, 'mport')
  if (mport) coreNode.ports = mport
  const pin = getParam(params, 'pinSHA256')
  if (pin) coreNode.fingerprint = pin
  const up = getParam(params, 'upmbps', 'up')
  if (up) coreNode.up = up
  const down = getParam(params, 'downmbps', 'down')
  if (down) coreNode.down = down

  return createCoreParsedNode({ name, protocol: 'hysteria2', host: server, port, coreNode })
}

function parseAnyTlsUri(line: string): ParsedProxyNode | null {
  const url = tryParseUrl(line)
  if (!url) return null
  const server = unbracketProxyHost(url.hostname)
  const port = toPortNumber(url.port || '443')
  const password = extractUrlPassword(url)
  if (!server || !port || !password) return null

  const params = url.searchParams
  const name = extractUrlFragmentName(url, `AnyTLS-${server}:${port}`)
  const coreNode: Record<string, unknown> = {
    name,
    type: 'anytls',
    server,
    port,
    password,
    udp: true
  }
  applyCommonTlsParams(coreNode, params, {
    sniField: 'sni',
    sniKeys: ['sni'],
    fpKeys: ['fp', 'client-fingerprint'],
    insecureKeys: ['insecure', 'allowInsecure']
  })

  const checkInterval = parsePositiveIntParam(
    params,
    'idle_session_check_interval',
    'idle-session-check-interval'
  )
  if (checkInterval !== undefined) coreNode['idle-session-check-interval'] = checkInterval
  const timeout = parsePositiveIntParam(params, 'idle_session_timeout', 'idle-session-timeout')
  if (timeout !== undefined) coreNode['idle-session-timeout'] = timeout
  const rawMinIdle = getParam(params, 'min_idle_session', 'min-idle-session')
  if (rawMinIdle !== undefined) {
    const minIdle = Number(rawMinIdle)
    if (Number.isFinite(minIdle) && minIdle >= 0) {
      coreNode['min-idle-session'] = Math.round(minIdle)
    }
  }

  return createCoreParsedNode({ name, protocol: 'anytls', host: server, port, coreNode })
}

function parseTrojanUri(line: string): ParsedProxyNode | null {
  const url = tryParseUrl(line)
  if (!url) return null
  const server = unbracketProxyHost(url.hostname)
  const port = toPortNumber(url.port || '443')
  const password = extractUrlPassword(url)
  if (!server || !port || !password) return null

  const params = url.searchParams
  const name = extractUrlFragmentName(url, `Trojan-${server}:${port}`)
  const network = (params.get('type') ?? 'tcp').toLowerCase()
  const coreNode: Record<string, unknown> = {
    name,
    type: 'trojan',
    server,
    port,
    password,
    udp: true
  }
  applyCommonTlsParams(coreNode, params, {
    sniField: 'sni',
    sniKeys: ['sni', 'peer'],
    fpKeys: ['fp'],
    insecureKeys: ['allowInsecure', 'insecure']
  })
  if (network === 'ws' || network === 'grpc') {
    coreNode.network = network
    applyUriTransportOptions(coreNode, network, params)
  }
  const pbk = getParam(params, 'pbk')
  const sid = getParam(params, 'sid')
  if (params.get('security')?.toLowerCase() === 'reality' && pbk) {
    coreNode['reality-opts'] = { 'public-key': pbk, ...(sid ? { 'short-id': sid } : {}) }
  }

  return createCoreParsedNode({ name, protocol: 'trojan', host: server, port, coreNode })
}

function decodeVmessJson(line: string): Record<string, unknown> | null {
  const decoded = decodeBase64Flexible(line.slice('vmess://'.length).trim())
  if (!decoded) return null
  try {
    const parsed = JSON.parse(decoded)
    return isRecord(parsed) ? parsed : null
  } catch {
    return null
  }
}

function parseVmessUri(line: string): ParsedProxyNode | null {
  const obj = decodeVmessJson(line)
  if (!obj) return null
  const server = unbracketProxyHost(readTrimmedField(obj, 'add'))
  const port = toPortNumber(obj.port)
  const uuid = readTrimmedField(obj, 'id')
  if (!server || !port || !uuid) return null

  const name = readTrimmedField(obj, 'ps') || `VMess-${server}:${port}`
  const network = readTrimmedField(obj, 'net').toLowerCase() || 'tcp'
  const coreNode: Record<string, unknown> = {
    name,
    type: 'vmess',
    server,
    port,
    uuid,
    alterId: Number.isFinite(Number(obj.aid)) ? Number(obj.aid) : 0,
    cipher: readTrimmedField(obj, 'scy') || 'auto',
    udp: true,
    tls: readTrimmedField(obj, 'tls').toLowerCase() === 'tls'
  }
  const sni = readTrimmedField(obj, 'sni')
  if (sni) coreNode.servername = sni
  const fp = readTrimmedField(obj, 'fp')
  if (fp) coreNode['client-fingerprint'] = fp
  const alpn = parseCsvList(readTrimmedField(obj, 'alpn'))
  if (alpn) coreNode.alpn = alpn
  applyVmessTransport(coreNode, network, obj)

  return createCoreParsedNode({ name, protocol: 'vmess', host: server, port, coreNode })
}

function parseHostPortViaUrl(hostPort: string): { server: string; port: number } | null {
  const parsedHost = tryParseUrl(`http://${hostPort}`)
  if (!parsedHost) return null
  const server = unbracketProxyHost(parsedHost.hostname)
  const port = toPortNumber(parsedHost.port)
  return server && port ? { server, port } : null
}

function parseShadowsocksCredentials(
  mainPart: string
): { cipher: string; password: string; server: string; port: number } | null {
  let userInfo: string
  let hostPort: string

  if (mainPart.includes('@')) {
    const atIdx = mainPart.lastIndexOf('@')
    const userInfoRaw = mainPart.slice(0, atIdx)
    hostPort = mainPart.slice(atIdx + 1)
    userInfo = userInfoRaw.includes(':')
      ? safeDecode(userInfoRaw)
      : (decodeBase64Flexible(userInfoRaw) ?? safeDecode(userInfoRaw))
  } else {
    const decoded = decodeBase64Flexible(mainPart)
    if (!decoded || !decoded.includes('@')) return null
    const atIdx = decoded.lastIndexOf('@')
    userInfo = decoded.slice(0, atIdx)
    hostPort = decoded.slice(atIdx + 1)
  }

  const cIdx = userInfo.indexOf(':')
  if (cIdx <= 0) return null
  const cipher = userInfo.slice(0, cIdx).trim()
  const password = userInfo.slice(cIdx + 1)
  const endpoint = parseHostPortViaUrl(hostPort)
  if (!cipher || !endpoint) return null
  return { cipher, password, ...endpoint }
}

function parseShadowsocksUri(line: string): ParsedProxyNode | null {
  const rest = line.slice('ss://'.length).trim()
  const hashIdx = rest.indexOf('#')
  const nameFromHash = hashIdx >= 0 ? safeDecode(rest.slice(hashIdx + 1)).trim() : ''
  const withoutHash = hashIdx >= 0 ? rest.slice(0, hashIdx) : rest
  const queryIdx = withoutHash.indexOf('?')
  const queryStr = queryIdx >= 0 ? withoutHash.slice(queryIdx + 1) : ''
  const mainPart = queryIdx >= 0 ? withoutHash.slice(0, queryIdx) : withoutHash

  const creds = parseShadowsocksCredentials(mainPart)
  if (!creds) return null

  const name = nameFromHash || `SS-${creds.server}:${creds.port}`
  const coreNode: Record<string, unknown> = {
    name,
    type: 'ss',
    server: creds.server,
    port: creds.port,
    cipher: creds.cipher,
    password: creds.password,
    udp: true
  }
  applyShadowsocksPlugin(coreNode, queryStr)
  return createCoreParsedNode({
    name,
    protocol: 'ss',
    host: creds.server,
    port: creds.port,
    coreNode
  })
}

function parseTuicUri(line: string): ParsedProxyNode | null {
  const url = tryParseUrl(line)
  if (!url) return null
  const server = unbracketProxyHost(url.hostname)
  const port = toPortNumber(url.port || '443')
  const uuid = safeDecode(url.username)
  const password = safeDecode(url.password)
  if (!server || !port || !uuid) return null

  const params = url.searchParams
  const name = extractUrlFragmentName(url, `TUIC-${server}:${port}`)
  const coreNode: Record<string, unknown> = {
    name,
    type: 'tuic',
    server,
    port,
    uuid,
    ...(password ? { password } : {}),
    udp: true
  }
  applyCommonTlsParams(coreNode, params, {
    sniField: 'sni',
    sniKeys: ['sni'],
    fpKeys: [],
    insecureKeys: ['allow_insecure', 'insecure']
  })
  const cc = getParam(params, 'congestion_control')
  if (cc) coreNode['congestion-controller'] = cc
  const udpRelay = getParam(params, 'udp_relay_mode')
  if (udpRelay) coreNode['udp-relay-mode'] = udpRelay
  const disableSni = parseBoolParam(params.get('disable_sni'))
  if (disableSni !== undefined) coreNode['disable-sni'] = disableSni
  const reduceRtt = parseBoolParam(params.get('reduce_rtt'))
  if (reduceRtt !== undefined) coreNode['reduce-rtt'] = reduceRtt

  return createCoreParsedNode({ name, protocol: 'tuic', host: server, port, coreNode })
}

/**
 * Detect whether a single `http://` or `https://` line looks like a remote subscription link
 * (e.g. `https://provider.example/sub.yaml` or `https://provider.example/api?token=...`)
 * rather than a static HTTP/HTTPS proxy server endpoint (`http://user:pass@1.2.3.4:8080`).
 */
export function isLikelySubscriptionHttpUrl(raw: string): boolean {
  const trimmed = raw.trim()
  if (!/^https?:\/\//i.test(trimmed) || /\s/.test(trimmed)) return false
  const parsed = tryParseUrl(trimmed)
  if (!parsed) return false
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
  if (parsed.username || parsed.password) return false
  return parsed.pathname.length > 1 || parsed.search.length > 1
}

const URI_PARSERS: ReadonlyArray<{
  prefixes: readonly string[]
  parse: (line: string) => ParsedProxyNode | null
}> = [
  { prefixes: ['vless://'], parse: parseVlessUri },
  { prefixes: ['hysteria2://', 'hy2://'], parse: parseHysteria2Uri },
  { prefixes: ['anytls://'], parse: parseAnyTlsUri },
  { prefixes: ['trojan://'], parse: parseTrojanUri },
  { prefixes: ['vmess://'], parse: parseVmessUri },
  { prefixes: ['ss://'], parse: parseShadowsocksUri },
  { prefixes: ['tuic://'], parse: parseTuicUri }
]

export function parseShareUriLine(
  rawLine: string,
  defaultScheme: ProxyScheme = 'socks5h'
): ParsedProxyNode | null {
  const line = rawLine.trim()
  if (!line || line.startsWith('#') || line.startsWith('//')) return null

  const lower = line.toLowerCase()
  for (const entry of URI_PARSERS) {
    if (entry.prefixes.some((p) => lower.startsWith(p))) {
      return entry.parse(line)
    }
  }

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
