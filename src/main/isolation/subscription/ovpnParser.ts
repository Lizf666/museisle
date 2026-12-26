/**
 * OpenVPN `.ovpn` profile parser converting raw configs into native Mihomo `type: openvpn` nodes.
 *
 * Responsibility: detect and parse `.ovpn` files and validate mandatory Mihomo OpenVPN fields
 * Features: OpenVPN profile import
 * Depends on: proxyUrl (host unbracketing), subscription/nodeModel
 */

import { unbracketProxyHost } from '@shared/proxyUrl'
import {
  createCoreParsedNode,
  toPortNumber,
  validateOpenVpnNode,
  type ParsedProxyNode
} from './nodeModel'

const DEFAULT_OPENVPN_PORT = '1194'

function extractXmlBlock(content: string, tag: string): string | undefined {
  const re = new RegExp(`<${tag}>\\s*([\\s\\S]*?)\\s*</${tag}>`, 'i')
  const m = re.exec(content)
  return m?.[1]?.trim() ? `${m[1].trim()}\n` : undefined
}

export function looksLikeOvpn(content: string): boolean {
  const hasRemote = /^\s*remote\s+\S+/m.test(content)
  const hasOvpnDirective =
    /^\s*(?:client|dev\s+tun|proto\s+(?:tcp|udp)|<ca>|<tls-crypt>|<tls-auth>)/m.test(content)
  return hasRemote && hasOvpnDirective
}

function matchDirectiveValue(content: string, re: RegExp): string | undefined {
  return re.exec(content)?.[1]?.trim() || undefined
}

const STRING_OVPN_DIRECTIVES: ReadonlyArray<[string, RegExp]> = [
  ['cipher', /^\s*cipher\s+(\S+)/m],
  ['data-ciphers-fallback', /^\s*data-ciphers-fallback\s+(\S+)/m],
  ['auth', /^\s*auth\s+(\S+)/m]
]

function applyOvpnDirectives(coreNode: Record<string, unknown>, content: string): void {
  for (const [field, re] of STRING_OVPN_DIRECTIVES) {
    const val = matchDirectiveValue(content, re)
    if (val) coreNode[field] = val
  }
  const dataCiphersRaw = matchDirectiveValue(content, /^\s*data-ciphers\s+(\S+)/m)
  if (dataCiphersRaw) {
    coreNode['data-ciphers'] = dataCiphersRaw
      .split(':')
      .map((s) => s.trim())
      .filter(Boolean)
  }
  const compLzoMatch = /^\s*comp-lzo(?:\s+(\S+))?/m.exec(content)
  if (compLzoMatch) coreNode['comp-lzo'] = compLzoMatch[1]?.trim() || 'yes'
  const keyDir = matchDirectiveValue(content, /^\s*key-direction\s+(\d+)/m)
  if (keyDir) coreNode['key-direction'] = Number(keyDir)
  const mtu = matchDirectiveValue(content, /^\s*(?:tun-mtu|mtu)\s+(\d+)/m)
  if (mtu) coreNode.mtu = Number(mtu)
}

function applyOvpnInlineBlocks(coreNode: Record<string, unknown>, content: string): void {
  const inlineFields: ReadonlyArray<[string, string]> = [
    ['ca', 'ca'],
    ['cert', 'cert'],
    ['key', 'key'],
    ['tls-auth', 'tls-auth'],
    ['tls-crypt', 'tls-crypt'],
    ['tls-crypt-v2', 'tls-crypt-v2']
  ]
  for (const [tag, field] of inlineFields) {
    const block = extractXmlBlock(content, tag)
    if (block) coreNode[field] = block
  }

  const authUserPassBlock = extractXmlBlock(content, 'auth-user-pass')
  if (!authUserPassBlock) return
  const credLines = authUserPassBlock
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
  if (credLines[0]) coreNode.username = credLines[0]
  if (credLines[1]) coreNode.password = credLines[1]
}

export function parseOvpnContent(content: string, sourceLabel?: string): ParsedProxyNode | null {
  if (!looksLikeOvpn(content)) return null

  const remoteMatch = /^\s*remote\s+(\S+)(?:\s+(\d+))?(?:\s+(tcp\S*|udp\S*))?/m.exec(content)
  if (!remoteMatch) return null
  const server = unbracketProxyHost(remoteMatch[1]!.trim())
  const port = toPortNumber(remoteMatch[2] ?? DEFAULT_OPENVPN_PORT)
  if (!server || !port) return null

  const protoDirective = /^\s*proto\s+(\S+)/m.exec(content)?.[1] ?? remoteMatch[3] ?? 'udp'
  const proto = protoDirective.toLowerCase().startsWith('tcp') ? 'tcp' : 'udp'
  const name = sourceLabel?.replace(/\.ovpn$/i, '').trim() || `OpenVPN-${server}:${port}`

  const coreNode: Record<string, unknown> = {
    name,
    type: 'openvpn',
    server,
    port,
    proto,
    udp: proto === 'udp'
  }
  applyOvpnDirectives(coreNode, content)
  applyOvpnInlineBlocks(coreNode, content)

  const ovpnError = validateOpenVpnNode(coreNode)
  return createCoreParsedNode({
    name,
    protocol: 'openvpn',
    host: server,
    port,
    coreNode,
    unsupportedReason: ovpnError
  })
}
