/**
 * Cross-platform physical network interface detection for bypassing host TUN interfaces
 * (e.g. Clash Verge TUN, Mihomo Party TUN, Surge Enhanced Mode, Sing-box TUN, Tailscale).
 *
 * When Mihomo is configured with `interface-name: <physicalNic>`:
 * - macOS uses `IP_BOUND_IF` / `IPV6_BOUND_IF`, forcing sockets out the physical NIC (e.g. `en0`)
 *   and completely bypassing `utun*` TUN routes (`0/1`, `128.0/1`).
 * - Windows uses `IP_UNICAST_IF`, bypassing `wintun` / `Meta` / `Clash` virtual adapters.
 * - Linux binds directly to the physical NIC, bypassing `tun*` / `utun*` / `Meta`.
 *
 * Responsibility: detect physical NICs and host TUN adapters to bind outbound tunnels safely
 * Features: host TUN bypass, NIC change recovery
 * Depends on: node:child_process, node:net, node:os
 */

import { execFile } from 'node:child_process'
import { isIP } from 'node:net'
import { networkInterfaces, type NetworkInterfaceInfo } from 'node:os'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

export interface PhysicalNetworkInterface {
  name: string
  address: string
}

export interface DetectPhysicalInterfaceOptions {
  platform?: NodeJS.Platform
  interfaces?: NodeJS.Dict<NetworkInterfaceInfo[]>
  execRouteCmd?: (cmd: string, args: readonly string[]) => Promise<string>
  forceRefresh?: boolean
}

const VIRTUAL_OR_TUN_NAME_RE =
  /^(?:lo\d*|utun\d*|tun\d*|tap\d*|ppp\d*|ipsec\d*|gif\d*|stf\d*|awdl\d*|llw\d*|anpi\d*|ap\d*|bridge\d*|vmnet\d*|veth\S*|docker\S*|br-[0-9a-f]+|cni\S*|flannel\S*|podman\S*|virbr\S*|tailscale\S*|ts\d+|wg\d*|zt\S*|meta|mihomo|clash|sing[-_]?box|surge|shadowrocket|nekobox|v2ray|xray|feth\d*)$/i

const VIRTUAL_OR_TUN_SUBSTRING_RE =
  /(?:wintun|utun|tun\b|tap\b|clash|mihomo|meta\b|sing[-_ ]?box|surge|tailscale|wireguard|zerotier|vethernet|hyper-v|vmware|virtualbox|vbox|wsl|loopback|pseudo|teredo|isatap|bluetooth|vpn|npcap|docker|bridge)/i

const PROXY_TUN_NAME_RE =
  /(?:meta\b|mihomo|clash|sing[-_ ]?box|surge|shadowrocket|neko(?:box|ray)|v2ray|xray)/i

const ROUTE_CMD_TIMEOUT_MS = 1_500
const CACHE_TTL_MS = 5_000

/**
 * Returns true if the interface name looks like a loopback, TUN/TAP, VPN, container, or virtual adapter.
 */
export function isVirtualOrTunInterfaceName(name: string): boolean {
  const trimmed = name.trim()
  if (!trimmed) return true
  if (VIRTUAL_OR_TUN_NAME_RE.test(trimmed)) return true
  if (VIRTUAL_OR_TUN_SUBSTRING_RE.test(trimmed)) return true
  return false
}

/**
 * Returns true if an IPv4 address belongs to loopback (`127.0.0.0/8`), APIPA link-local
 * (`169.254.0.0/16`), or Clash/Mihomo/Surge Fake-IP benchmark range (`198.18.0.0/15`).
 */
export function isNonRoutableOrFakeIpv4(ip: string): boolean {
  if (isIP(ip) !== 4) return true
  const parts = ip.split('.').map(Number)
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n))) return true
  const [a, b] = parts as [number, number, number, number]
  if (a === 127 || a === 0) return true
  if (a === 169 && b === 254) return true
  if (a === 198 && (b === 18 || b === 19)) return true
  return false
}

/**
 * Detect a proxy-client TUN adapter that currently captures host traffic (Clash/Mihomo/Surge/Sing-box).
 * Matches the Fake-IP range, known client adapter names, or Sing-box's default TUN addresses. Generic
 * VPN/mesh adapters (Tailscale, WireGuard, corporate VPN) are not reported: they are usually split-tunnel.
 */
export function detectHostTunInterface(
  ifaces: NodeJS.Dict<NetworkInterfaceInfo[]> = networkInterfaces()
): string | undefined {
  for (const [name, addrs] of Object.entries(ifaces)) {
    const ipv4 = (addrs ?? [])
      .filter((a) => (a.family === 'IPv4' || (a.family as unknown) === 4) && !a.internal)
      .map((a) => a.address)
    if (ipv4.length === 0) continue
    if (ipv4.some((ip) => /^198\.1[89]\./.test(ip))) return name
    if (PROXY_TUN_NAME_RE.test(name)) return name
    if (/^u?tun\d*$/i.test(name) && ipv4.some((ip) => /^172\.1[89]\.0\.1$/.test(ip))) return name
  }
  return undefined
}

/**
 * Collect live non-virtual IPv4 interfaces from `os.networkInterfaces()`.
 */
export function listPhysicalNetworkInterfaces(
  ifaces: NodeJS.Dict<NetworkInterfaceInfo[]> = networkInterfaces()
): PhysicalNetworkInterface[] {
  const result: PhysicalNetworkInterface[] = []
  for (const [name, addrs] of Object.entries(ifaces)) {
    if (!addrs || isVirtualOrTunInterfaceName(name)) continue
    const ipv4 = addrs.find(
      (a) =>
        (a.family === 'IPv4' || (a.family as unknown) === 4) &&
        !a.internal &&
        !isNonRoutableOrFakeIpv4(a.address)
    )
    if (ipv4) {
      result.push({ name, address: ipv4.address })
    }
  }
  return result
}

/**
 * Parse macOS `netstat -rn -f inet` output to extract physical default-route interface names
 * in priority order (ignoring `0/1` & `128.0/1` TUN split-default routes and `198.18.x.x` gateways).
 */
export function parseMacOsNetstatDefaultInterfaces(stdout: string): string[] {
  const found: string[] = []
  const seen = new Set<string>()
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!/^default\s+/i.test(trimmed)) continue
    const cols = trimmed.split(/\s+/)
    // Typical columns: Destination Gateway Flags Netif [Expire]
    if (cols.length < 4) continue
    const gateway = cols[1] ?? ''
    const netif = cols[3] ?? ''
    if (!netif || isVirtualOrTunInterfaceName(netif)) continue
    if (isIP(gateway) === 4 && isNonRoutableOrFakeIpv4(gateway)) continue
    if (!seen.has(netif)) {
      seen.add(netif)
      found.push(netif)
    }
  }
  return found
}

/**
 * Parse Linux `ip -4 route show default` output to extract physical default-route interface names.
 */
export function parseLinuxDefaultRouteInterfaces(stdout: string): string[] {
  const found: string[] = []
  const seen = new Set<string>()
  for (const line of stdout.split(/\r?\n/)) {
    if (!/^\s*default\b/i.test(line)) continue
    const devMatch = /\bdev\s+(\S+)/.exec(line)
    const viaMatch = /\bvia\s+(\S+)/.exec(line)
    const netif = devMatch?.[1]
    if (!netif || isVirtualOrTunInterfaceName(netif)) continue
    if (viaMatch?.[1] && isIP(viaMatch[1]) === 4 && isNonRoutableOrFakeIpv4(viaMatch[1])) continue
    if (!seen.has(netif)) {
      seen.add(netif)
      found.push(netif)
    }
  }
  return found
}

/**
 * Parse Windows `route print -4` output to extract default-route local interface IPv4 addresses
 * sorted by metric ascending (ignoring `198.18.x.x` TUN gateways).
 */
export function parseWindowsDefaultRouteLocalIps(stdout: string): string[] {
  const candidates: Array<{ localIp: string; metric: number }> = []
  for (const line of stdout.split(/\r?\n/)) {
    const match =
      /^\s*0\.0\.0\.0\s+0\.0\.0\.0\s+(\d+\.\d+\.\d+\.\d+)\s+(\d+\.\d+\.\d+\.\d+)\s+(\d+)/.exec(line)
    if (!match) continue
    const gateway = match[1]!
    const localIp = match[2]!
    const metric = Number.parseInt(match[3]!, 10) || 9999
    if (isNonRoutableOrFakeIpv4(gateway) || isNonRoutableOrFakeIpv4(localIp)) continue
    candidates.push({ localIp, metric })
  }
  candidates.sort((a, b) => a.metric - b.metric)
  return candidates.map((c) => c.localIp)
}

function rankFallbackPhysicalInterface(name: string, platform: NodeJS.Platform): number {
  const lower = name.toLowerCase()
  if (platform === 'darwin') {
    if (lower === 'en0') return 0
    if (/^en\d+$/.test(lower)) return 10 + Number.parseInt(lower.slice(2), 10)
    return 100
  }
  if (platform === 'win32') {
    if (/^(?:wi-fi|wlan|ethernet|以太网)/i.test(name)) return 0
    return 50
  }
  if (/^(?:eth|enp|eno|ens|wlan|wlp)/i.test(lower)) return 0
  return 50
}

let cachedDetection: { result?: PhysicalNetworkInterface; at: number } | undefined

export function clearPhysicalInterfaceCache(): void {
  cachedDetection = undefined
}

function findFirstMapped<T>(keys: readonly string[], map: Map<string, T>): T | undefined {
  for (const key of keys) {
    const hit = map.get(key)
    if (hit) return hit
  }
  return undefined
}

async function detectViaRoutingTable(params: {
  platform: NodeJS.Platform
  physical: readonly PhysicalNetworkInterface[]
  runCmd: (cmd: string, args: readonly string[]) => Promise<string>
}): Promise<PhysicalNetworkInterface | undefined> {
  const { platform, physical, runCmd } = params
  const byName = new Map(physical.map((p) => [p.name, p]))
  const byAddr = new Map(physical.map((p) => [p.address, p]))

  try {
    if (platform === 'darwin') {
      const out = await runCmd('netstat', ['-rn', '-f', 'inet'])
      return findFirstMapped(parseMacOsNetstatDefaultInterfaces(out), byName)
    }
    if (platform === 'linux') {
      const out = await runCmd('ip', ['-4', 'route', 'show', 'default'])
      return findFirstMapped(parseLinuxDefaultRouteInterfaces(out), byName)
    }
    if (platform === 'win32') {
      const out = await runCmd('route', ['print', '-4'])
      return findFirstMapped(parseWindowsDefaultRouteLocalIps(out), byAddr)
    }
  } catch {
    // Routing table inspection is best-effort; fall back to ranked live physical interfaces.
  }
  return undefined
}

function getFreshCachedDetection(
  physical: readonly PhysicalNetworkInterface[],
  now: number
): { hit: boolean; result?: PhysicalNetworkInterface } {
  if (!cachedDetection || now - cachedDetection.at >= CACHE_TTL_MS) {
    return { hit: false }
  }
  // Never serve a cached NIC that has since gone down (or a cached miss once a NIC came up).
  const cachedName = cachedDetection.result?.name
  const stillValid = cachedName
    ? physical.some((p) => p.name === cachedName)
    : physical.length === 0
  return stillValid ? { hit: true, result: cachedDetection.result } : { hit: false }
}

async function selectPrimaryPhysicalInterface(params: {
  platform: NodeJS.Platform
  physical: readonly PhysicalNetworkInterface[]
  runCmd: (cmd: string, args: readonly string[]) => Promise<string>
}): Promise<PhysicalNetworkInterface | undefined> {
  if (params.physical.length === 0) return undefined
  const viaRoute = await detectViaRoutingTable(params)
  if (viaRoute) return viaRoute
  const sorted = [...params.physical].sort(
    (a, b) =>
      rankFallbackPhysicalInterface(a.name, params.platform) -
      rankFallbackPhysicalInterface(b.name, params.platform)
  )
  return sorted[0]
}

function defaultExecRouteCmd(cmd: string, args: readonly string[]): Promise<string> {
  return execFileAsync(cmd, [...args], {
    timeout: ROUTE_CMD_TIMEOUT_MS,
    windowsHide: true
  }).then(({ stdout }) => stdout)
}

/**
 * Detect the host's primary physical outbound network interface (e.g. `en0` on macOS,
 * `WLAN`/`Ethernet` on Windows, `eth0`/`enp*` on Linux), ignoring virtual/TUN adapters
 * so Mihomo can bind directly to it via `interface-name` and bypass host TUN hijacking.
 */
export async function detectPhysicalNetworkInterface(
  opts: DetectPhysicalInterfaceOptions = {}
): Promise<PhysicalNetworkInterface | undefined> {
  const isDefaultCall = !opts.platform && !opts.interfaces && !opts.execRouteCmd
  const physical = listPhysicalNetworkInterfaces(opts.interfaces)
  if (isDefaultCall && !opts.forceRefresh) {
    const cached = getFreshCachedDetection(physical, Date.now())
    if (cached.hit) return cached.result
  }

  const chosen = await selectPrimaryPhysicalInterface({
    platform: opts.platform ?? process.platform,
    physical,
    runCmd: opts.execRouteCmd ?? defaultExecRouteCmd
  })

  if (isDefaultCall) {
    cachedDetection = { result: chosen, at: Date.now() }
  }
  return chosen
}

/**
 * Resolve the effective outbound interface name to pass to Mihomo `interface-name`:
 * - Returns `undefined` when `bypassHostTun === false`, or when `chainThroughRelay === true`
 *   (because local loopback relay `127.0.0.1` must not be bound to a physical NIC).
 * - Uses explicit `bypassTunInterface` if configured, otherwise auto-detects the physical NIC.
 */
export async function resolveOutboundBypassInterface(opts?: {
  bypassHostTun?: boolean
  bypassTunInterface?: string
  chainThroughRelay?: boolean
}): Promise<string | undefined> {
  if (opts?.bypassHostTun === false || opts?.chainThroughRelay) {
    return undefined
  }
  const explicit = opts?.bypassTunInterface?.trim()
  if (explicit) {
    return explicit
  }
  const detected = await detectPhysicalNetworkInterface()
  return detected?.name
}
