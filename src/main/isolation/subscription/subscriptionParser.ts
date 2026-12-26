/**
 * Unified proxy subscription & node parser facade.
 *
 * Responsibility: detect payload format (OpenVPN, Clash YAML, Base64, URI list) and dispatch to protocol parsers
 * Features: subscription import, Clash YAML / share URI / OpenVPN parsing
 * Depends on: subscription/nodeModel, subscription/clashYamlParser, subscription/uriParsers, subscription/ovpnParser
 */

import type { ProxyScheme } from '@shared/types'
import { looksLikeClashYaml, parseClashYamlSubscription } from './clashYamlParser'
import {
  decodeBase64Flexible,
  deduplicateNodeName,
  type ParsedProxyNode,
  type ParsedSubscriptionPayload
} from './nodeModel'
import { looksLikeOvpn, parseOvpnContent } from './ovpnParser'
import { isLikelySubscriptionHttpUrl, parseShareUriLine } from './uriParsers'

export {
  computeCoreNodeFingerprint,
  INTERNAL_DIALER_CHAIN_KEY,
  isCoreProtocol,
  isStandardScheme,
  summarizeProtocolDetail,
  SUPPORTED_CORE_PROTOCOLS,
  toNodeSummary,
  validateOpenVpnNode,
  type ParsedProxyNode,
  type ParsedSubscriptionPayload
} from './nodeModel'
export { parseOvpnContent } from './ovpnParser'
export { isLikelySubscriptionHttpUrl } from './uriParsers'

const KNOWN_URI_PREFIX_RE =
  /(?:^|\n)\s*(?:vless|vmess|trojan|ss|ssr|hysteria2|hy2|anytls|tuic|https?|socks5h?):\/\//i
const COMPACT_BASE64_RE = /^[A-Za-z0-9+/=_-]{24,}$/

function tryDecodeBase64Blob(trimmed: string): string | null {
  if (KNOWN_URI_PREFIX_RE.test(trimmed)) return null
  if (!trimmed.includes(':') && !trimmed.includes(' ')) {
    return decodeBase64Flexible(trimmed)
  }
  if (!trimmed.includes('://')) {
    const compact = trimmed.replace(/\s+/g, '')
    if (COMPACT_BASE64_RE.test(compact)) {
      return decodeBase64Flexible(compact)
    }
  }
  return null
}

function parseUriLines(
  candidateText: string,
  defaultScheme: ProxyScheme,
  warnings: string[]
): ParsedSubscriptionPayload {
  const nodes: ParsedProxyNode[] = []
  const seenNames = new Map<string, number>()
  const lines = candidateText.split(/\r?\n/)

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
    const line = lines[lineIdx]!.trim()
    if (!line || line.startsWith('#') || line.startsWith('//')) continue

    const node = parseShareUriLine(line, defaultScheme)
    if (node) {
      deduplicateNodeName(node, seenNames)
      nodes.push(node)
      continue
    }

    if (isLikelySubscriptionHttpUrl(line)) {
      warnings.push(
        `第 ${lineIdx + 1} 行是订阅链接而非代理节点，请切到「订阅链接 (URL)」标签拉取，或单行粘贴以自动拉取`
      )
      continue
    }

    const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\//.exec(line)
    const safeHint = schemeMatch ? `协议 ${schemeMatch[1]!.toLowerCase()}://` : '格式不受支持'
    warnings.push(`第 ${lineIdx + 1} 行无法识别（${safeHint}），已跳过`)
  }

  return { sourceType: 'uri_list', nodes, warnings }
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

  if (looksLikeOvpn(trimmed)) {
    const ovpnNode = parseOvpnContent(trimmed, opts?.sourceLabel)
    if (ovpnNode) {
      if (!ovpnNode.supported && ovpnNode.unsupportedReason) {
        warnings.push(`OpenVPN 配置 "${ovpnNode.name}"：${ovpnNode.unsupportedReason}`)
      }
      return { sourceType: 'ovpn', nodes: [ovpnNode], warnings }
    }
  }

  if (looksLikeClashYaml(trimmed)) {
    return parseClashYamlSubscription(trimmed, warnings)
  }

  let candidateText = trimmed
  const decodedBase64 = tryDecodeBase64Blob(trimmed)
  if (decodedBase64) {
    if (looksLikeOvpn(decodedBase64) || /(?:^|\n)\s*proxies\s*:/m.test(decodedBase64)) {
      return parseSubscriptionContent(decodedBase64, opts)
    }
    if (/:\/\//.test(decodedBase64)) {
      candidateText = decodedBase64
    }
  }

  return parseUriLines(candidateText, opts?.defaultScheme ?? 'socks5h', warnings)
}
