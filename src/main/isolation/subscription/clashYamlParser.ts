/**
 * Clash / Mihomo YAML subscription parser with `dialer-proxy` chain resolution.
 *
 * Responsibility: parse Clash YAML proxy lists, resolve proxy-group and multi-hop `dialer-proxy` chains
 * Features: Clash YAML subscription import, chained relay (`dialer-proxy`) resolution
 * Depends on: js-yaml, proxyUrl (endpoint identity), subscription/nodeModel
 */

import { randomUUID } from 'node:crypto'
import { load as yamlLoad, YAMLException } from 'js-yaml'
import { proxyEndpointIdentity, unbracketProxyHost } from '@shared/proxyUrl'
import type { ProxyCredentials, ProxyProtocol, ProxyScheme } from '@shared/types'
import {
  computeCoreNodeFingerprint,
  createCoreParsedNode,
  deduplicateNodeName,
  INTERNAL_DIALER_CHAIN_KEY,
  isCoreProtocol,
  isRecord,
  isStandardScheme,
  normalizeProtocolName,
  toPortNumber,
  validateOpenVpnNode,
  type ParsedProxyNode,
  type ParsedSubscriptionPayload
} from './nodeModel'

const BUILTIN_CLASH_TARGETS = new Set(['DIRECT', 'REJECT', 'REJECT-DROP', 'PASS', 'COMPATIBLE'])
const MAX_DIALER_CHAIN_DEPTH = 8

// Preserve leading zeros, scientific-looking hex (e.g. `12e4`), hex literals (`0x...`),
// and >16-digit numeric strings on Clash fields that MUST remain strings (like REALITY `short-id`).
const YAML_STRING_FIELD_SANITIZE_RE =
  /(^|[\s,{])((?:short-id|password|username|obfs-password|uuid|public-key|private-key)\s*:\s*)((?:0[xXoObB][0-9a-fA-F_]+|[0-9][0-9_]*(?:\.[0-9_]+)?(?:[eE][+-]?[0-9_]+)?))(?=\s*(?:[,}\r\n#]|$))/gm

export function looksLikeClashYaml(trimmed: string): boolean {
  return (
    /(?:^|\n)\s*proxies\s*:/m.test(trimmed) ||
    (/(?:^|\n)\s*-\s*name\s*:/m.test(trimmed) && /(?:^|\n)\s*type\s*:/m.test(trimmed))
  )
}

function toMihomoProxyType(normalizedType: string): string {
  if (normalizedType === 'socks5h') return 'socks5'
  if (normalizedType === 'https') return 'http'
  return normalizedType
}

function hasAdvancedClashOptions(rawObj: Record<string, unknown>): boolean {
  return Boolean(
    rawObj['dialer-proxy'] ||
    rawObj['skip-cert-verify'] ||
    rawObj.fingerprint ||
    rawObj.sni ||
    rawObj['client-fingerprint'] ||
    rawObj.headers ||
    rawObj.smux
  )
}

function readTrimmedString(val: unknown): string {
  return typeof val === 'string' ? val.trim() : ''
}

function normalizeClashHopObject(
  rawObj: Record<string, unknown>,
  fallbackName: string
): { hopNode?: Record<string, unknown>; nextDialerProxy?: string; error?: string } {
  const rawType = readTrimmedString(rawObj.type)
  if (!rawType) return { error: `前置节点 "${fallbackName}" 缺少 type 字段` }

  const normalizedType = normalizeProtocolName(rawType)
  if (!isCoreProtocol(normalizedType) && !isStandardScheme(normalizedType)) {
    return { error: `前置节点 "${fallbackName}" 使用了暂不支持的协议: ${rawType}` }
  }
  const server = readTrimmedString(rawObj.server)
  const port = toPortNumber(rawObj.port ?? rawObj.ports)
  if (!server || !port) {
    return { error: `前置节点 "${fallbackName}" 缺少有效的 server 或 port` }
  }

  const name = readTrimmedString(rawObj.name) || fallbackName
  const hopNode: Record<string, unknown> = {
    ...rawObj,
    name,
    type: toMihomoProxyType(normalizedType),
    server: unbracketProxyHost(server),
    port
  }
  delete hopNode[INTERNAL_DIALER_CHAIN_KEY]
  if (normalizedType === 'https') hopNode.tls = true

  const ovpnErr = normalizedType === 'openvpn' ? validateOpenVpnNode(hopNode) : undefined
  if (ovpnErr) return { error: `前置节点 "${name}" 无效：${ovpnErr}` }

  return { hopNode, nextDialerProxy: readTrimmedString(rawObj['dialer-proxy']) || undefined }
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

function resolveGroupTarget(
  target: string,
  rawProxyByName: ReadonlyMap<string, Record<string, unknown>>,
  groupFirstProxyByName: ReadonlyMap<string, string>
): { resolvedName?: string; error?: string } {
  let resolvedName = target
  const groupVisited = new Set<string>()
  while (!rawProxyByName.has(resolvedName) && groupFirstProxyByName.has(resolvedName)) {
    if (groupVisited.has(resolvedName)) {
      return { error: `dialer-proxy 策略组存在循环引用："${resolvedName}"` }
    }
    groupVisited.add(resolvedName)
    resolvedName = groupFirstProxyByName.get(resolvedName)!
  }
  return { resolvedName }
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
    if (currentTarget.toUpperCase() === 'DIRECT') break

    const groupRes = resolveGroupTarget(currentTarget, rawProxyByName, groupFirstProxyByName)
    if (groupRes.error || !groupRes.resolvedName) return { error: groupRes.error }
    const resolvedName = groupRes.resolvedName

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

  return { chain: reversedHops.reverse() }
}

function buildStandardClashNode(
  rawObj: Record<string, unknown>,
  normalizedType: ProxyScheme,
  name: string,
  server: string,
  port: number
): ParsedProxyNode {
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

function parseClashProxyObject(
  rawObj: Record<string, unknown>,
  index: number,
  warnings: string[]
): ParsedProxyNode | null {
  const rawType = readTrimmedString(rawObj.type)
  if (!rawType) {
    warnings.push(`节点 #${index + 1} 缺少 type 字段，已跳过`)
    return null
  }
  const normalizedType = normalizeProtocolName(rawType)
  const server = readTrimmedString(rawObj.server)
  const port = toPortNumber(rawObj.port ?? rawObj.ports)
  if (!server || !port) {
    warnings.push(
      `节点 "${String(rawObj.name ?? `#${index + 1}`)}" 缺少有效的 server 或 port，已跳过`
    )
    return null
  }

  const name = readTrimmedString(rawObj.name) || `${normalizedType.toUpperCase()}-${server}:${port}`
  if (isStandardScheme(normalizedType) && !hasAdvancedClashOptions(rawObj)) {
    return buildStandardClashNode(rawObj, normalizedType, name, server, port)
  }

  const host = unbracketProxyHost(server)
  if (isCoreProtocol(normalizedType) || isStandardScheme(normalizedType)) {
    const coreNode: Record<string, unknown> = {
      ...rawObj,
      name,
      type: toMihomoProxyType(normalizedType),
      server: host,
      port
    }
    if (normalizedType === 'https') coreNode.tls = true

    const ovpnError = normalizedType === 'openvpn' ? validateOpenVpnNode(coreNode) : undefined
    if (ovpnError) warnings.push(`节点 "${name}"：${ovpnError}`)
    return createCoreParsedNode({
      name,
      protocol: normalizedType,
      host,
      port,
      coreNode,
      unsupportedReason: ovpnError
    })
  }

  return {
    tempId: `sub_${randomUUID().slice(0, 12)}`,
    name,
    protocol: rawType.toLowerCase() as ProxyProtocol,
    host,
    port,
    coreManaged: true,
    supported: false,
    unsupportedReason: `暂不支持的代理协议: ${rawType}`,
    nodeFingerprint: computeCoreNodeFingerprint(rawType, server, port, rawObj)
  }
}

function attachDialerProxyChain(params: {
  node: ParsedProxyNode
  originalName: string
  rawProxyByName: ReadonlyMap<string, Record<string, unknown>>
  groupFirstProxyByName: ReadonlyMap<string, string>
  warnings: string[]
}): void {
  const { node, originalName, rawProxyByName, groupFirstProxyByName, warnings } = params
  if (!node.supported || !node.coreNode) return
  const rawDialer = node.coreNode['dialer-proxy']
  const dialerTarget = typeof rawDialer === 'string' ? rawDialer.trim() : ''
  if (!dialerTarget || dialerTarget === '__museisle_relay__') return

  if (dialerTarget.toUpperCase() === 'DIRECT') {
    delete node.coreNode['dialer-proxy']
    return
  }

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
    return
  }

  if (resolvedChain.chain && resolvedChain.chain.length > 0) {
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

function buildRawProxyMap(proxyItems: readonly unknown[]): Map<string, Record<string, unknown>> {
  const map = new Map<string, Record<string, unknown>>()
  for (const item of proxyItems) {
    if (!isRecord(item) || typeof item.name !== 'string') continue
    const rawName = item.name.trim()
    if (rawName && !map.has(rawName)) map.set(rawName, item)
  }
  return map
}

/** The parser's own message quotes the source lines, which may hold node passwords. */
function describeYamlError(err: unknown): string {
  if (!(err instanceof YAMLException)) return 'YAML 解析失败：内容格式不受支持'
  const line = err.mark ? `第 ${err.mark.line + 1} 行附近` : '内容'
  return `YAML 解析失败：${line}格式有误，请检查缩进、引号与特殊字符`
}

export function parseClashYamlSubscription(
  trimmed: string,
  warnings: string[]
): ParsedSubscriptionPayload {
  try {
    const sanitizedYaml = trimmed.replace(YAML_STRING_FIELD_SANITIZE_RE, '$1$2"$3"')
    const parsed = yamlLoad(sanitizedYaml)
    const proxyItems =
      isRecord(parsed) && Array.isArray(parsed.proxies)
        ? parsed.proxies
        : Array.isArray(parsed)
          ? parsed
          : undefined

    if (!proxyItems || proxyItems.length === 0) {
      warnings.push('YAML 中未找到有效的 proxies 节点列表')
      return { sourceType: 'yaml', nodes: [], warnings }
    }

    const rawProxyByName = buildRawProxyMap(proxyItems)
    const groupFirstProxyByName = buildGroupFirstProxyMap(parsed)
    const nodes: ParsedProxyNode[] = []
    const seenNames = new Map<string, number>()

    for (let i = 0; i < proxyItems.length; i += 1) {
      const item = proxyItems[i]
      if (!isRecord(item)) continue
      const node = parseClashProxyObject(item, i, warnings)
      if (!node) continue
      const originalName = node.name
      deduplicateNodeName(node, seenNames)
      attachDialerProxyChain({
        node,
        originalName,
        rawProxyByName,
        groupFirstProxyByName,
        warnings
      })
      nodes.push(node)
    }

    return { sourceType: 'yaml', nodes, warnings }
  } catch (err) {
    warnings.push(describeYamlError(err))
    return { sourceType: 'yaml', nodes: [], warnings }
  }
}
