/**
 * Transport and TLS option mappers shared across share-URI protocol parsers.
 *
 * Responsibility: map query parameters and VMess JSON fields into Mihomo transport/plugin/TLS options
 * Features: VLESS / Trojan / VMess / Shadowsocks share-URI parsing
 * Depends on: subscription/nodeModel
 */

import { parseBoolParam, parseCsvList, safeDecode } from './nodeModel'

export function getParam(params: URLSearchParams, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const val = params.get(key)?.trim()
    if (val) return val
  }
  return undefined
}

export function applyCommonTlsParams(
  coreNode: Record<string, unknown>,
  params: URLSearchParams,
  opts: {
    sniField: 'sni' | 'servername'
    sniKeys: string[]
    fpKeys: string[]
    insecureKeys: string[]
  }
): void {
  const sni = getParam(params, ...opts.sniKeys)
  if (sni) coreNode[opts.sniField] = sni
  const fp = getParam(params, ...opts.fpKeys)
  if (fp) coreNode['client-fingerprint'] = fp
  const insecureRaw = opts.insecureKeys.map((k) => params.get(k)).find((v) => v !== null) ?? null
  const insecure = parseBoolParam(insecureRaw)
  if (insecure !== undefined) coreNode['skip-cert-verify'] = insecure
  const alpn = parseCsvList(params.get('alpn'))
  if (alpn) coreNode.alpn = alpn
}

function applyWsTransport(
  coreNode: Record<string, unknown>,
  pathParam: string | undefined,
  hostHeader: string | undefined,
  isHttpUpgrade: boolean
): void {
  const wsOpts: Record<string, unknown> = {}
  if (pathParam) wsOpts.path = safeDecode(pathParam)
  if (hostHeader) wsOpts.headers = { Host: hostHeader }
  if (isHttpUpgrade) wsOpts['v2ray-http-upgrade'] = true
  if (Object.keys(wsOpts).length > 0) coreNode['ws-opts'] = wsOpts
}

function applyH2Transport(
  coreNode: Record<string, unknown>,
  pathParam: string | undefined,
  hostHeader: string | undefined
): void {
  coreNode.network = 'h2'
  const h2Opts: Record<string, unknown> = {}
  if (pathParam) h2Opts.path = safeDecode(pathParam)
  const hosts = parseCsvList(hostHeader)
  if (hosts) h2Opts.host = hosts
  if (Object.keys(h2Opts).length > 0) coreNode['h2-opts'] = h2Opts
}

function applyXhttpTransport(
  coreNode: Record<string, unknown>,
  pathParam: string | undefined,
  hostHeader: string | undefined,
  mode: string | undefined
): void {
  coreNode.network = 'xhttp'
  const xhttpOpts: Record<string, unknown> = {}
  if (pathParam) xhttpOpts.path = safeDecode(pathParam)
  if (hostHeader) xhttpOpts.host = hostHeader
  if (mode) xhttpOpts.mode = mode
  if (Object.keys(xhttpOpts).length > 0) coreNode['xhttp-opts'] = xhttpOpts
}

export function applyUriTransportOptions(
  coreNode: Record<string, unknown>,
  network: string,
  params: URLSearchParams
): void {
  const hostHeader = getParam(params, 'host')
  const pathParam = getParam(params, 'path')

  if (network === 'ws' || network === 'httpupgrade') {
    applyWsTransport(coreNode, pathParam, hostHeader, network === 'httpupgrade')
  } else if (network === 'grpc') {
    const serviceName = getParam(params, 'serviceName') || pathParam
    if (serviceName) coreNode['grpc-opts'] = { 'grpc-service-name': safeDecode(serviceName) }
  } else if (network === 'h2' || network === 'http') {
    applyH2Transport(coreNode, pathParam, hostHeader)
  } else if (network === 'xhttp' || network === 'splithttp') {
    applyXhttpTransport(coreNode, pathParam, hostHeader, getParam(params, 'mode'))
  }
}

export function applyVmessTransport(
  coreNode: Record<string, unknown>,
  network: string,
  obj: Record<string, unknown>
): void {
  const pathVal = typeof obj.path === 'string' && obj.path ? obj.path : undefined
  const hostVal = typeof obj.host === 'string' && obj.host ? obj.host : undefined
  if (network === 'ws') {
    coreNode.network = 'ws'
    const wsOpts: Record<string, unknown> = {}
    if (pathVal) wsOpts.path = pathVal
    if (hostVal) wsOpts.headers = { Host: hostVal }
    if (Object.keys(wsOpts).length > 0) coreNode['ws-opts'] = wsOpts
    return
  }
  if (network === 'grpc') {
    coreNode.network = 'grpc'
    if (pathVal) coreNode['grpc-opts'] = { 'grpc-service-name': pathVal }
    return
  }
  if (network === 'h2') {
    coreNode.network = 'h2'
    const h2Opts: Record<string, unknown> = {}
    if (pathVal) h2Opts.path = pathVal
    const hosts = parseCsvList(hostVal)
    if (hosts) h2Opts.host = hosts
    if (Object.keys(h2Opts).length > 0) coreNode['h2-opts'] = h2Opts
  }
}

function parseObfsPluginOpts(parts: readonly string[]): Record<string, string> {
  const opts: Record<string, string> = {}
  for (const p of parts) {
    const [k, ...v] = p.split('=')
    if (k === 'obfs') opts.mode = v.join('=')
    else if (k === 'obfs-host') opts.host = v.join('=')
  }
  return opts
}

function parseV2rayPluginOpts(parts: readonly string[]): Record<string, unknown> {
  const opts: Record<string, unknown> = {}
  for (const p of parts) {
    const [k, ...v] = p.split('=')
    if (k === 'tls') opts.tls = true
    else if (k && v.length > 0) opts[k] = v.join('=')
  }
  return opts
}

export function applyShadowsocksPlugin(coreNode: Record<string, unknown>, queryStr: string): void {
  if (!queryStr) return
  const pluginRaw = new URLSearchParams(queryStr).get('plugin')?.trim()
  if (!pluginRaw) return

  const [rawName, ...restParts] = pluginRaw.split(';')
  const pluginName = rawName?.trim()
  if (pluginName === 'obfs-local' || pluginName === 'simple-obfs') {
    coreNode.plugin = 'obfs'
    const opts = parseObfsPluginOpts(restParts)
    if (Object.keys(opts).length > 0) coreNode['plugin-opts'] = opts
    return
  }
  if (pluginName === 'v2ray-plugin') {
    coreNode.plugin = 'v2ray-plugin'
    const opts = parseV2rayPluginOpts(restParts)
    if (Object.keys(opts).length > 0) coreNode['plugin-opts'] = opts
  }
}
