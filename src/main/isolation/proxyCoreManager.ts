/**
 * Built-in Mihomo (Clash Meta) proxy core manager for MuseIsle.
 *
 * Enables native userspace support for Clash YAML / URI / OpenVPN subscriptions including:
 * - VLESS + REALITY / XTLS Vision / WS / gRPC / HTTPUpgrade / XHTTP
 * - Hysteria2 / Hysteria / TUIC
 * - AnyTLS
 * - OpenVPN (`type: openvpn` with inline CA/cert/key, tls-crypt, tls-auth, user/pass, data-ciphers)
 * - Shadowsocks (incl. AEAD-2022 + plugins), VMess, Trojan, WireGuard, Snell, Mieru, SSR
 *
 * Isolation & security guarantees:
 * - Per-slot isolated subprocesses so adding/probing/stopping one slot never disturbs other active accounts.
 * - Temp configs written into `0o700` runtime directory with `0o600` permissions and immediately unlinked on stop.
 * - IP-layer tunnels (`openvpn`, `wireguard`) automatically enforce `remote-dns-resolve: true` so DNS
 *   resolves inside the tunnel instead of leaking to or getting poisoned by Mainland ISP DNS.
 * - Unexpected core process crashes fire `onTunnelError` immediately so caller triggers Fail-Closed blocking.
 * - Batch temporary listener mode (`withTempListeners`) spawns a single `mihomo` process with N local HTTP
 *   listeners to probe subscription nodes concurrently with minimal resource usage.
 */

import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import * as net from 'node:net'
import { delimiter, dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { gunzipSync, inflateRawSync } from 'node:zlib'
import { dump as yamlDump } from 'js-yaml'
import { normalizeProxyUrl, parseProxyLine, unbracketProxyHost } from '@shared/proxyUrl'
import type { ProxyCoreStatus } from '@shared/types'
import { trackCoreDialErrors } from './coreDialErrors'
import { detectPhysicalNetworkInterface } from './networkInterface'
import { evictProxyDispatcher, proxyFetch } from './proxyTransport'
import { INTERNAL_DIALER_CHAIN_KEY, SUPPORTED_CORE_PROTOCOLS } from './subscriptionParser'

const execFileAsync = promisify(execFile)

function safeUnlink(filePath: string): void {
  try {
    rmSync(filePath, { force: true })
  } catch {
    // Ignore transient Windows EBUSY/EPERM locks (e.g. Defender scanning temp config).
  }
}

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

export const DEFAULT_MIHOMO_VERSION = 'v1.19.36'
const MAX_BATCH_LISTENERS_PER_PROCESS = 40
const LISTENER_READY_TIMEOUT_MS = 6_000
const LISTENER_POLL_INTERVAL_MS = 60

/**
 * Official SHA-256 digests published by MetaCubeX/mihomo for `v1.19.36` release archives.
 * Enforced before extracting or executing any downloaded core binary.
 */
export const MIHOMO_ASSET_SHA256: Readonly<Record<string, string>> = {
  'mihomo-windows-amd64-compatible-v1.19.36.zip':
    'db4f54de11ebc2e8dcfeb1fe5bee722a4cdcafe66c5f79fc652a55ad98911609',
  'mihomo-windows-arm64-v1.19.36.zip':
    '814bfafc43d5d5ddc51b7cf9d8c97f8a083a84b8ba9aab1a002d6ca4a69a96ed',
  'mihomo-darwin-amd64-compatible-v1.19.36.gz':
    '36cd7990fe964a73fc17d0cfa7faf95e29e2d4cdfbd7c810bdb395f3e34c3f63',
  'mihomo-darwin-arm64-v1.19.36.gz':
    '49ef7ee8877093f645c1c3b233af7846411591fca2c02c95e9626ae558536acb',
  'mihomo-linux-amd64-compatible-v1.19.36.gz':
    'fd5dffb1d8b3a9428fc63b42dc31c7620165cb46a76e0fe313eb1d41ef4d0f69',
  'mihomo-linux-arm64-v1.19.36.gz':
    '8ded8c0519e8c10cecdc0e41f1317e798c47947f7337c91a562600ab3ce60925'
}

export interface ProxyCoreManagerOptions {
  /** Base userData directory (`bin/` and `core-runtime/` created underneath). */
  userDataDir: string
  /** Additional bundled resource directories to probe for pre-packaged `mihomo` binary. */
  resourceDirs?: string[]
  /** Dynamic getter for optional user-configured custom binary path. */
  getCustomBinaryPath?: () => string | undefined
  /** Dynamic getter for optional Mainland relay proxy URL (used when downloading binary). */
  getRelayProxyUrl?: () => string | undefined
}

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

export interface SlotTunnelStartOptions extends MihomoConfigBuildOptions {
  /** Fired immediately if the core process exits unexpectedly so caller can Fail-Closed. */
  onTunnelError?: (slotId: string, error: Error) => void
}

export interface SlotTunnelHandle {
  slotId: string
  localUrl: string
  port: number
  configHash: string
  stop: () => Promise<void>
}

interface ActiveSlotTunnel {
  slotId: string
  configHash: string
  port: number
  localUrl: string
  configPath: string
  child: ChildProcess
  /** Physical NIC this tunnel's sockets are bound to (undefined when not bypassing host TUN). */
  outboundInterface?: string
  stopping: boolean
  onTunnelErrorListeners: Set<(slotId: string, error: Error) => void>
}

export function getMihomoExecutableName(platform: NodeJS.Platform = process.platform): string {
  return platform === 'win32' ? 'mihomo.exe' : 'mihomo'
}

export interface MihomoAssetDescriptor {
  assetName: string
  archiveType: 'gz' | 'zip'
  downloadUrl: string
  sha256?: string
}

/**
 * Select the official MetaCubeX/mihomo release asset for the given platform & architecture.
 * Uses `-compatible` on amd64 to guarantee compatibility across older CPUs without AVX2/v3.
 */
export function resolveMihomoReleaseAsset(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
  version: string = DEFAULT_MIHOMO_VERSION
): MihomoAssetDescriptor {
  const base = `https://github.com/MetaCubeX/mihomo/releases/download/${version}`
  let assetName: string
  let archiveType: 'gz' | 'zip'
  if (platform === 'win32') {
    assetName =
      arch === 'arm64'
        ? `mihomo-windows-arm64-${version}.zip`
        : `mihomo-windows-amd64-compatible-${version}.zip`
    archiveType = 'zip'
  } else if (platform === 'darwin') {
    assetName =
      arch === 'arm64'
        ? `mihomo-darwin-arm64-${version}.gz`
        : `mihomo-darwin-amd64-compatible-${version}.gz`
    archiveType = 'gz'
  } else {
    assetName =
      arch === 'arm64'
        ? `mihomo-linux-arm64-${version}.gz`
        : `mihomo-linux-amd64-compatible-${version}.gz`
    archiveType = 'gz'
  }
  return {
    assetName,
    archiveType,
    downloadUrl: `${base}/${assetName}`,
    sha256: MIHOMO_ASSET_SHA256[assetName]
  }
}

export function verifyArchiveSha256(buf: Buffer, expectedSha256: string | undefined, label: string): void {
  if (!expectedSha256) return
  const actual = createHash('sha256').update(buf).digest('hex')
  if (actual !== expectedSha256.toLowerCase()) {
    throw new Error(
      `核心安装包 SHA-256 校验失败（${label}），疑似下载损坏或被中转篡改`
    )
  }
}

/**
 * Minimal pure-Node ZIP single-binary extractor (supports Store method 0 and Deflate method 8)
 * so Windows `.zip` releases unpack reliably without spawning PowerShell or external unzip tools.
 */
export function extractBinaryFromZip(zipBuffer: Buffer): Buffer {
  if (!Buffer.isBuffer(zipBuffer) || zipBuffer.length < 22) {
    throw new Error('Invalid ZIP archive: buffer too short')
  }
  // Locate End of Central Directory (EOCD) signature 0x06054b50 from the end.
  let eocdOffset = -1
  const minOffset = Math.max(0, zipBuffer.length - 65557)
  for (let i = zipBuffer.length - 22; i >= minOffset; i -= 1) {
    if (zipBuffer.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i
      break
    }
  }
  if (eocdOffset < 0 || eocdOffset + 22 > zipBuffer.length) {
    throw new Error('Invalid ZIP archive: EOCD header not found')
  }

  const cdCount = zipBuffer.readUInt16LE(eocdOffset + 10)
  let cdPos = zipBuffer.readUInt32LE(eocdOffset + 16)

  for (let entryIdx = 0; entryIdx < cdCount; entryIdx += 1) {
    if (cdPos + 46 > zipBuffer.length || zipBuffer.readUInt32LE(cdPos) !== 0x02014b50) {
      throw new Error('Invalid ZIP central directory header')
    }
    const method = zipBuffer.readUInt16LE(cdPos + 10)
    const compressedSize = zipBuffer.readUInt32LE(cdPos + 20)
    const fileNameLen = zipBuffer.readUInt16LE(cdPos + 28)
    const extraLen = zipBuffer.readUInt16LE(cdPos + 30)
    const commentLen = zipBuffer.readUInt16LE(cdPos + 32)
    const localHeaderOffset = zipBuffer.readUInt32LE(cdPos + 42)
    if (cdPos + 46 + fileNameLen + extraLen + commentLen > zipBuffer.length) {
      throw new Error('Invalid ZIP central directory entry bounds')
    }
    const fileName = zipBuffer.toString('utf8', cdPos + 46, cdPos + 46 + fileNameLen)
    cdPos += 46 + fileNameLen + extraLen + commentLen

    if (fileName.endsWith('/')) continue
    if (!/mihomo/i.test(fileName) && cdCount > 1) continue

    if (
      localHeaderOffset + 30 > zipBuffer.length ||
      zipBuffer.readUInt32LE(localHeaderOffset) !== 0x04034b50
    ) {
      throw new Error('Invalid ZIP local file header')
    }
    const localNameLen = zipBuffer.readUInt16LE(localHeaderOffset + 26)
    const localExtraLen = zipBuffer.readUInt16LE(localHeaderOffset + 28)
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen
    if (dataStart < localHeaderOffset + 30 || dataStart + compressedSize > zipBuffer.length) {
      throw new Error('Invalid ZIP entry payload bounds')
    }
    const compressed = zipBuffer.subarray(dataStart, dataStart + compressedSize)

    if (method === 0) {
      return Buffer.from(compressed)
    }
    if (method === 8) {
      return inflateRawSync(compressed)
    }
    throw new Error(`Unsupported ZIP compression method: ${method}`)
  }

  throw new Error('No mihomo executable found inside ZIP archive')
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

const UDP_ONLY_PROTOCOLS = new Set(['hysteria2', 'hysteria', 'tuic', 'wireguard', 'masque'])

/**
 * Sanitize and enrich a single Mihomo outbound node before rendering YAML:
 * - Assigns deterministic internal proxy name (so listeners match cleanly even if original names have special chars).
 * - Strips internal MuseIsle metadata (`__museisle_dialer_chain`).
 * - Enforces `remote-dns-resolve: true` + tunnel DNS for `openvpn` and `wireguard` to block ISP DNS leaks/poisoning.
 * - Optionally rewrites `dialer-proxy` (for explicit chain hops or Mainland `__museisle_relay__`).
 */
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

export function prepareMihomoProxyEntry(
  rawNode: Record<string, unknown>,
  internalName: string,
  relayInfo?: { supportsUdp: boolean },
  overrideDialerProxy?: string | null
): Record<string, unknown> {
  const copy: Record<string, unknown> = {
    ...rawNode,
    name: internalName
  }
  delete copy[INTERNAL_DIALER_CHAIN_KEY]

  for (const field of MIHOMO_STRING_FIELDS) {
    if (typeof copy[field] === 'number') {
      copy[field] = String(copy[field])
    }
  }
  if (
    copy['reality-opts'] &&
    typeof copy['reality-opts'] === 'object' &&
    !Array.isArray(copy['reality-opts'])
  ) {
    const reality = { ...(copy['reality-opts'] as Record<string, unknown>) }
    if (typeof reality['short-id'] === 'number') {
      reality['short-id'] = String(reality['short-id'])
    }
    if (typeof reality['public-key'] === 'number') {
      reality['public-key'] = String(reality['public-key'])
    }
    copy['reality-opts'] = reality
  }

  const type = typeof copy.type === 'string' ? copy.type.toLowerCase() : ''

  // Ensure IP-layer tunnels (OpenVPN / WireGuard) resolve target domains inside the tunnel.
  if (type === 'openvpn' || type === 'wireguard') {
    if (copy['remote-dns-resolve'] === undefined) {
      copy['remote-dns-resolve'] = true
    }
    if (!Array.isArray(copy.dns) || copy.dns.length === 0) {
      copy.dns = ['1.1.1.1', '8.8.8.8']
    }
  }

  if (overrideDialerProxy === null) {
    delete copy['dialer-proxy']
  } else if (typeof overrideDialerProxy === 'string' && overrideDialerProxy) {
    copy['dialer-proxy'] = overrideDialerProxy
  }

  if (relayInfo && !copy['dialer-proxy']) {
    const isUdpOpenVpn =
      type === 'openvpn' &&
      (typeof copy.proto !== 'string' || copy.proto.toLowerCase() !== 'tcp')
    const requiresUdp = UDP_ONLY_PROTOCOLS.has(type) || isUdpOpenVpn
    if (!requiresUdp || relayInfo.supportsUdp) {
      copy['dialer-proxy'] = '__museisle_relay__'
    }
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

export interface MihomoListenerEntry {
  key: string
  port: number
  node: Record<string, unknown>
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

  if (relay) {
    proxies.push(relay.proxyObj)
  }

  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i]!
    const internalName = `node_${i}`
    const dialerChain = extractDialerChain(entry.node)

    let leafDialerOverride: string | undefined
    if (dialerChain.length > 0) {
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
          hopName = `chain_hop_${hopCounter}`
          hopCounter += 1
          emittedHopNames.set(hopKey, hopName)
          proxies.push({
            ...hopNormalized,
            name: hopName
          })
        }
        prevHopInternalName = hopName
      }
      leafDialerOverride = prevHopInternalName ?? undefined
    }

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

  const outboundInterface = opts?.outboundInterface?.trim() || undefined
  const hasLoopbackProxy = proxies.some((proxy) => isLoopbackHost(proxy.server))
  const effectiveTopLevelInterface =
    outboundInterface && !relay && !hasLoopbackProxy ? outboundInterface : undefined

  if (outboundInterface && !relay && hasLoopbackProxy) {
    for (const proxy of proxies) {
      if (!isLoopbackHost(proxy.server) && !proxy['interface-name']) {
        proxy['interface-name'] = outboundInterface
      }
    }
  }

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
      nameserver: [
        'https://doh.pub/dns-query',
        'https://dns.alidns.com/dns-query',
        '1.1.1.1'
      ]
    },
    listeners,
    proxies
  }

  return yamlDump(doc, {
    lineWidth: -1,
    noRefs: true
  })
}

async function allocateFreeLoopbackPorts(count: number): Promise<number[]> {
  const servers: net.Server[] = []
  const ports: number[] = []
  try {
    for (let i = 0; i < count; i += 1) {
      const server = net.createServer()
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject)
        server.listen(0, '127.0.0.1', () => resolve())
      })
      const addr = server.address()
      if (!addr || typeof addr === 'string') {
        throw new Error('Failed to allocate loopback port for proxy core listener')
      }
      servers.push(server)
      ports.push(addr.port)
    }
    return ports
  } finally {
    await Promise.allSettled(
      servers.map(
        (srv) =>
          new Promise<void>((resolve) => {
            srv.close(() => resolve())
          })
      )
    )
  }
}

function probeTcpPortOpen(port: number, timeoutMs = 250): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = net.connect({ host: '127.0.0.1', port })
    let settled = false
    const finish = (ok: boolean): void => {
      if (settled) return
      settled = true
      sock.destroy()
      resolve(ok)
    }
    sock.setTimeout(timeoutMs)
    sock.once('connect', () => finish(true))
    sock.once('timeout', () => finish(false))
    sock.once('error', () => finish(false))
  })
}

function searchExecutableOnPath(exeName: string): string | undefined {
  const pathEnv = process.env.PATH ?? ''
  for (const dir of pathEnv.split(delimiter)) {
    const trimmed = dir.trim()
    if (!trimmed) continue
    const candidate = join(trimmed, exeName)
    if (existsSync(candidate)) return candidate
  }
  return undefined
}

async function terminateChildProcess(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.killed) return
  await new Promise<void>((resolve) => {
    let settled = false
    const done = (): void => {
      if (settled) return
      settled = true
      clearTimeout(killTimer)
      resolve()
    }
    child.once('exit', done)
    child.once('close', done)
    try {
      child.kill('SIGTERM')
    } catch {
      done()
      return
    }
    const killTimer = setTimeout(() => {
      try {
        child.kill('SIGKILL')
      } catch {
        // Ignore kill failures on already-exited processes.
      }
      done()
    }, 2_000)
    killTimer.unref()
  })
}

export class ProxyCoreManager {
  private readonly binDir: string
  private readonly runtimeDir: string
  private readonly homeDir: string
  private readonly resourceDirs: string[]
  private readonly getCustomBinaryPath?: () => string | undefined
  private readonly getRelayProxyUrl?: () => string | undefined

  private readonly slotTunnels = new Map<string, ActiveSlotTunnel>()
  private readonly pendingStarts = new Map<string, Promise<SlotTunnelHandle>>()
  private readonly slotGenerations = new Map<string, number>()
  private readonly tempChildren = new Set<ChildProcess>()
  private cachedVersion: { binaryPath: string; stamp: string; version: string } | undefined
  private inflightDownload: Promise<ProxyCoreStatus> | undefined

  constructor(opts: ProxyCoreManagerOptions) {
    this.binDir = join(opts.userDataDir, 'bin')
    this.runtimeDir = join(opts.userDataDir, 'core-runtime')
    this.homeDir = join(opts.userDataDir, 'core-home')
    this.resourceDirs = opts.resourceDirs ?? []
    this.getCustomBinaryPath = opts.getCustomBinaryPath
    this.getRelayProxyUrl = opts.getRelayProxyUrl

    this.cleanupStaleTempConfigs()
  }

  private bumpSlotGeneration(slotId: string): number {
    const next = (this.slotGenerations.get(slotId) ?? 0) + 1
    this.slotGenerations.set(slotId, next)
    return next
  }

  private ensureDirs(): void {
    mkdirSync(this.binDir, { recursive: true, mode: 0o700 })
    mkdirSync(this.runtimeDir, { recursive: true, mode: 0o700 })
    mkdirSync(this.homeDir, { recursive: true, mode: 0o700 })
  }

  private cleanupStaleTempConfigs(): void {
    try {
      if (!existsSync(this.runtimeDir)) return
      for (const file of readdirSync(this.runtimeDir)) {
        if (file.endsWith('.yaml') || file.endsWith('.yml')) {
          safeUnlink(join(this.runtimeDir, file))
        }
      }
    } catch {
      // Best-effort cleanup of stale configs from crashed sessions.
    }
  }

  private findBundledBinary(exeName: string): string | undefined {
    for (const resDir of this.resourceDirs) {
      const candidates = [
        join(resDir, 'bin', `${process.platform}-${process.arch}`, exeName),
        join(resDir, 'bin', exeName),
        join(resDir, exeName)
      ]
      for (const candidate of candidates) {
        if (existsSync(candidate)) {
          return candidate
        }
      }
    }
    return undefined
  }

  private readSidecarVersion(binaryPath: string): string | undefined {
    try {
      const text = readFileSync(`${binaryPath}.version`, 'utf8').trim()
      return text || undefined
    } catch {
      return undefined
    }
  }

  private static compareSemverTag(a: string, b: string): number {
    const parse = (raw: string): number[] =>
      raw
        .trim()
        .replace(/^v/i, '')
        .split(/[-+]/)[0]!
        .split('.')
        .map((n) => Number.parseInt(n, 10) || 0)
    const pa = parse(a)
    const pb = parse(b)
    const len = Math.max(pa.length, pb.length)
    for (let i = 0; i < len; i += 1) {
      const diff = (pa[i] ?? 0) - (pb[i] ?? 0)
      if (diff !== 0) return diff
    }
    return 0
  }

  resolveCoreBinary(): {
    binaryPath: string
    source: NonNullable<ProxyCoreStatus['source']>
  } | null {
    const exeName = getMihomoExecutableName()

    const custom = this.getCustomBinaryPath?.()?.trim()
    if (custom && existsSync(custom)) {
      return { binaryPath: custom, source: 'custom' }
    }

    const bundled = this.findBundledBinary(exeName)
    const userDataBin = join(this.binDir, exeName)
    if (existsSync(userDataBin)) {
      const userDataVersion = this.readSidecarVersion(userDataBin)
      // Prefer userData over bundled so "force re-download core" takes effect immediately,
      // while allowing newer app releases to supersede stale older userData binaries.
      const userDataStale =
        Boolean(bundled) &&
        Boolean(userDataVersion) &&
        ProxyCoreManager.compareSemverTag(userDataVersion!, DEFAULT_MIHOMO_VERSION) < 0
      if (!userDataStale) {
        return { binaryPath: userDataBin, source: 'userData' }
      }
    }

    if (bundled) {
      return { binaryPath: bundled, source: 'bundled' }
    }

    const onPath = searchExecutableOnPath(exeName)
    if (onPath) {
      return { binaryPath: onPath, source: 'path' }
    }

    return null
  }

  private async readBinaryVersion(binaryPath: string): Promise<string | undefined> {
    let stamp = ''
    try {
      const st = statSync(binaryPath)
      stamp = `${st.size}:${Math.trunc(st.mtimeMs)}`
    } catch {
      return undefined
    }
    if (
      this.cachedVersion &&
      this.cachedVersion.binaryPath === binaryPath &&
      this.cachedVersion.stamp === stamp
    ) {
      return this.cachedVersion.version
    }
    try {
      const { stdout, stderr } = await execFileAsync(binaryPath, ['-v'], { timeout: 5_000 })
      const output = `${stdout}\n${stderr}`
      const match = /v\d+\.\d+\.\d+[^\s]*/i.exec(output)
      const version = match?.[0] ?? output.trim().split(/\r?\n/)[0]?.slice(0, 64)
      if (version) {
        this.cachedVersion = { binaryPath, stamp, version }
      }
      return version
    } catch {
      return undefined
    }
  }

  async getStatus(): Promise<ProxyCoreStatus> {
    const detectedPhysicalInterface = await detectPhysicalNetworkInterface()
      .then((res) => res?.name)
      .catch(() => undefined)
    const resolved = this.resolveCoreBinary()
    if (!resolved) {
      return {
        available: false,
        engine: 'mihomo',
        detectedPhysicalInterface,
        supportedProtocols: [...SUPPORTED_CORE_PROTOCOLS],
        error: '尚未安装内置代理核心（mihomo），请点击「一键安装内置核心」或指定本地核心路径'
      }
    }
    const version = await this.readBinaryVersion(resolved.binaryPath)
    if (!version) {
      return {
        available: false,
        engine: 'mihomo',
        binaryPath: resolved.binaryPath,
        source: resolved.source,
        detectedPhysicalInterface,
        supportedProtocols: [...SUPPORTED_CORE_PROTOCOLS],
        error: `代理核心无法执行：${resolved.binaryPath}`
      }
    }
    return {
      available: true,
      engine: 'mihomo',
      binaryPath: resolved.binaryPath,
      version,
      source: resolved.source,
      detectedPhysicalInterface,
      supportedProtocols: [...SUPPORTED_CORE_PROTOCOLS]
    }
  }

  /**
   * Ensure a working `mihomo` binary is available, downloading the official release
   * for the current OS/arch into `userData/bin/` if missing (or when `forceDownload` is true).
   */
  async ensureCoreBinary(opts?: { forceDownload?: boolean }): Promise<ProxyCoreStatus> {
    if (!opts?.forceDownload) {
      const current = await this.getStatus()
      if (current.available) return current
    }

    if (this.inflightDownload) {
      return this.inflightDownload
    }

    const run = this.downloadAndInstallCore(Boolean(opts?.forceDownload)).finally(() => {
      this.inflightDownload = undefined
    })
    this.inflightDownload = run
    return run
  }

  private async downloadAndInstallCore(forceDownload: boolean): Promise<ProxyCoreStatus> {
    this.ensureDirs()
    const asset = resolveMihomoReleaseAsset()
    const exeName = getMihomoExecutableName()
    const targetPath = join(this.binDir, exeName)
    const tempPath = join(this.binDir, `${exeName}.${randomUUID().slice(0, 8)}.tmp`)
    const relayProxyUrl = this.getRelayProxyUrl?.()?.trim() || undefined

    try {
      const response = await proxyFetch(relayProxyUrl, asset.downloadUrl, {
        method: 'GET',
        redirect: 'follow',
        headers: {
          'User-Agent': 'MuseIsle-CoreInstaller/1.0'
        },
        signal: AbortSignal.timeout(90_000)
      })
      if (!response.ok) {
        throw new Error(`下载 mihomo 核心失败 (HTTP ${response.status})：${asset.downloadUrl}`)
      }
      const rawBuf = Buffer.from(await response.arrayBuffer())
      verifyArchiveSha256(rawBuf, asset.sha256, asset.assetName)
      const binaryBuf =
        asset.archiveType === 'gz' ? gunzipSync(rawBuf) : extractBinaryFromZip(rawBuf)

      mkdirSync(dirname(targetPath), { recursive: true, mode: 0o700 })
      writeFileSync(tempPath, binaryBuf)
      if (process.platform !== 'win32') {
        chmodSync(tempPath, 0o755)
      }
      if (forceDownload && process.platform === 'win32') {
        await this.closeAll().catch(() => undefined)
      }
      renameSync(tempPath, targetPath)
      try {
        writeFileSync(`${targetPath}.version`, `${DEFAULT_MIHOMO_VERSION}\n`, { mode: 0o600 })
      } catch {
        // Non-fatal sidecar metadata write.
      }
      this.cachedVersion = undefined

      const status = await this.getStatus()
      if (!status.available) {
        const directVersion = await this.readBinaryVersion(targetPath)
        if (directVersion) {
          return {
            available: true,
            engine: 'mihomo',
            binaryPath: targetPath,
            version: directVersion,
            source: 'userData',
            supportedProtocols: [...SUPPORTED_CORE_PROTOCOLS]
          }
        }
        throw new Error(status.error ?? '下载的核心无法运行')
      }
      return status
    } catch (err) {
      safeUnlink(tempPath)
      return {
        available: false,
        engine: 'mihomo',
        supportedProtocols: [...SUPPORTED_CORE_PROTOCOLS],
        error: err instanceof Error ? err.message : String(err)
      }
    }
  }

  private async requireBinaryPath(): Promise<string> {
    const resolved = this.resolveCoreBinary()
    if (resolved) return resolved.binaryPath
    throw new Error(
      '内置代理核心（mihomo）未安装。请在「设置 → 代理池与防连坐」中点击「一键安装内置核心」后重试。'
    )
  }

  private async spawnMihomoAndWait(
    binaryPath: string,
    configYaml: string,
    ports: readonly number[],
    label: string
  ): Promise<{ child: ChildProcess; configPath: string; stderrRef: { text: string } }> {
    this.ensureDirs()
    const configPath = join(this.runtimeDir, `${label}-${randomUUID().slice(0, 8)}.yaml`)
    writeFileSync(configPath, configYaml, { mode: 0o600 })

    const stderrRef = { text: '' }
    const child = spawn(binaryPath, ['-d', this.homeDir, '-f', configPath], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true
    })

    const dialErrors = trackCoreDialErrors(ports.map((port) => `http://127.0.0.1:${port}`))
    const appendLog = (chunk: Buffer): void => {
      const text = chunk.toString('utf8')
      // Keep the end of the log: a crash or failure is explained by its last lines.
      stderrRef.text = (stderrRef.text + text).slice(-4096)
      dialErrors.append(text)
    }
    child.once('exit', dialErrors.dispose)
    child.stdout?.on('data', appendLog)
    child.stderr?.on('data', appendLog)

    let exitedEarly: string | null = null
    const onEarlyExit = (code: number | null, signal: NodeJS.Signals | null): void => {
      exitedEarly = `mihomo 提前退出 (code=${code ?? 'null'}, signal=${signal ?? 'null'}): ${stderrRef.text.trim().slice(-400)}`
    }
    child.once('exit', onEarlyExit)
    child.once('error', (err) => {
      exitedEarly = `无法启动 mihomo 核心: ${err.message}`
    })

    try {
      const deadline = Date.now() + LISTENER_READY_TIMEOUT_MS
      const readyPorts = new Set<number>()
      while (Date.now() < deadline) {
        if (exitedEarly) {
          throw new Error(exitedEarly)
        }
        const pendingPorts = ports.filter((p) => !readyPorts.has(p))
        if (pendingPorts.length > 0) {
          const results = await Promise.all(
            pendingPorts.map(async (p) => ({ port: p, open: await probeTcpPortOpen(p, 200) }))
          )
          for (const res of results) {
            if (res.open) readyPorts.add(res.port)
          }
        }
        if (readyPorts.size === ports.length) {
          // mihomo binds its listener sockets slightly before finishing provider/outbound registration;
          // wait briefly so the first request never hits a transient 502/ECONNRESET startup window.
          await new Promise((r) => setTimeout(r, 100))
          if (exitedEarly) {
            throw new Error(exitedEarly)
          }
          child.off('exit', onEarlyExit)
          // mihomo reads and closes `-f configPath` completely before binding listeners;
          // unlink immediately so decrypted proxy secrets do not linger on disk.
          safeUnlink(configPath)
          return { child, configPath, stderrRef }
        }
        await new Promise((r) => setTimeout(r, LISTENER_POLL_INTERVAL_MS))
      }
      throw new Error(
        `mihomo 核心监听端口启动超时（>${Math.round(LISTENER_READY_TIMEOUT_MS / 1000)}s）${
          stderrRef.text.trim() ? `: ${stderrRef.text.trim().slice(-300)}` : ''
        }`
      )
    } catch (err) {
      child.off('exit', onEarlyExit)
      await terminateChildProcess(child)
      safeUnlink(configPath)
      throw err
    }
  }

  /**
   * Ensure a dedicated, long-lived local HTTP proxy tunnel (`http://127.0.0.1:<port>`)
   * backed by `mihomo` is running for `slotId`. Reuses the live tunnel if config is unchanged.
   */
  async ensureSlotTunnel(
    slotId: string,
    coreNode: Record<string, unknown>,
    opts?: SlotTunnelStartOptions
  ): Promise<SlotTunnelHandle> {
    const configHash = createHash('sha256')
      .update(
        JSON.stringify([
          coreNode,
          Boolean(opts?.chainThroughRelay),
          opts?.chainThroughRelay ? (opts?.relayProxyUrl ?? '') : '',
          opts?.chainThroughRelay ? '' : (opts?.outboundInterface?.trim() ?? '')
        ])
      )
      .digest('hex')

    while (true) {
      const existing = this.slotTunnels.get(slotId)
      if (
        existing &&
        !existing.stopping &&
        existing.child.exitCode === null &&
        existing.configHash === configHash
      ) {
        if (opts?.onTunnelError) {
          existing.onTunnelErrorListeners.add(opts.onTunnelError)
        }
        return this.toHandle(existing)
      }

      const inflight = this.pendingStarts.get(slotId)
      if (inflight) {
        try {
          const handle = await inflight
          const active = this.slotTunnels.get(slotId)
          if (
            handle.configHash === configHash &&
            active &&
            !active.stopping &&
            active.child.exitCode === null
          ) {
            if (opts?.onTunnelError) {
              active.onTunnelErrorListeners.add(opts.onTunnelError)
            }
            return handle
          }
        } catch {
          // Previous start attempt failed or was cancelled; loop to retry cleanly.
        }
        continue
      }

      const startGen = this.bumpSlotGeneration(slotId)
      const run = this.doStartSlotTunnel(slotId, coreNode, configHash, startGen, opts).finally(
        () => {
          if (this.pendingStarts.get(slotId) === run) {
            this.pendingStarts.delete(slotId)
          }
        }
      )
      this.pendingStarts.set(slotId, run)
      return run
    }
  }

  private async doStartSlotTunnel(
    slotId: string,
    coreNode: Record<string, unknown>,
    configHash: string,
    startGen: number,
    opts?: SlotTunnelStartOptions
  ): Promise<SlotTunnelHandle> {
    const previous = this.slotTunnels.get(slotId)
    if (previous) {
      previous.stopping = true
      this.slotTunnels.delete(slotId)
      await terminateChildProcess(previous.child)
      await evictProxyDispatcher(previous.localUrl).catch(() => undefined)
      safeUnlink(previous.configPath)
    }

    const binaryPath = await this.requireBinaryPath()
    if (this.slotGenerations.get(slotId) !== startGen) {
      throw new Error(`Proxy core tunnel startup cancelled for slot ${slotId}`)
    }

    const [port] = await allocateFreeLoopbackPorts(1)
    const configYaml = buildMihomoConfigYaml(
      [{ key: slotId, port: port!, node: coreNode }],
      {
        relayProxyUrl: opts?.relayProxyUrl,
        chainThroughRelay: opts?.chainThroughRelay,
        outboundInterface: opts?.outboundInterface
      }
    )

    const { child, configPath, stderrRef } = await this.spawnMihomoAndWait(
      binaryPath,
      configYaml,
      [port!],
      `slot-${slotId.replace(/[^a-zA-Z0-9_-]/g, '')}`
    )

    // If stopSlotTunnel() or closeAll() ran while mihomo was starting, terminate immediately.
    if (this.slotGenerations.get(slotId) !== startGen) {
      await terminateChildProcess(child)
      safeUnlink(configPath)
      throw new Error(`Proxy core tunnel startup cancelled for slot ${slotId}`)
    }

    const listeners = new Set<(slotId: string, error: Error) => void>()
    if (opts?.onTunnelError) {
      listeners.add(opts.onTunnelError)
    }
    const record: ActiveSlotTunnel = {
      slotId,
      configHash,
      port: port!,
      localUrl: `http://127.0.0.1:${port!}`,
      configPath,
      child,
      outboundInterface: opts?.chainThroughRelay
        ? undefined
        : opts?.outboundInterface?.trim() || undefined,
      stopping: false,
      onTunnelErrorListeners: listeners
    }

    child.once('exit', (code, signal) => {
      safeUnlink(configPath)
      void evictProxyDispatcher(record.localUrl).catch(() => undefined)
      if (this.slotTunnels.get(slotId) === record) {
        this.slotTunnels.delete(slotId)
      }
      if (!record.stopping) {
        const detail = stderrRef.text.trim().slice(-240)
        const crashErr = new Error(
          `内置代理核心隧道异常退出 (code=${code ?? 'null'}, signal=${signal ?? 'null'})${
            detail ? `: ${detail}` : ''
          }`
        )
        for (const cb of record.onTunnelErrorListeners) {
          try {
            cb(slotId, crashErr)
          } catch {
            // Isolate individual crash callback failures.
          }
        }
      }
    })

    this.slotTunnels.set(slotId, record)
    return this.toHandle(record)
  }

  getSlotTunnelUrl(slotId: string): string | undefined {
    return this.getSlotTunnelRoute(slotId)?.localUrl
  }

  /** Current loopback URL and bound NIC of a live slot tunnel, used to spot stale account bridges. */
  getSlotTunnelRoute(
    slotId: string
  ): { localUrl: string; outboundInterface?: string } | undefined {
    const active = this.slotTunnels.get(slotId)
    if (!active || active.stopping || active.child.exitCode !== null) return undefined
    return { localUrl: active.localUrl, outboundInterface: active.outboundInterface }
  }

  async stopSlotTunnel(slotId: string): Promise<void> {
    this.bumpSlotGeneration(slotId)
    const inflight = this.pendingStarts.get(slotId)
    const active = this.slotTunnels.get(slotId)
    if (active) {
      active.stopping = true
      this.slotTunnels.delete(slotId)
      await terminateChildProcess(active.child)
      await evictProxyDispatcher(active.localUrl).catch(() => undefined)
      safeUnlink(active.configPath)
    }
    if (inflight) {
      await inflight.catch(() => undefined)
      const afterInflight = this.slotTunnels.get(slotId)
      if (afterInflight) {
        afterInflight.stopping = true
        this.slotTunnels.delete(slotId)
        await terminateChildProcess(afterInflight.child)
        await evictProxyDispatcher(afterInflight.localUrl).catch(() => undefined)
        safeUnlink(afterInflight.configPath)
      }
    }
  }

  /**
   * Run a batch operation against multiple core-managed nodes using temporary shared `mihomo`
   * process(es) (one process per 40 nodes), automatically bisecting any chunk containing an
   * invalid node config so healthy nodes still start and probe cleanly.
   */
  async withTempListeners<R>(
    items: ReadonlyArray<{ key: string; node: Record<string, unknown> }>,
    fn: (
      localUrlByKey: Map<string, string>,
      startupErrorByKey: Map<string, string>
    ) => Promise<R>,
    opts?: MihomoConfigBuildOptions
  ): Promise<R> {
    if (items.length === 0) {
      return await fn(new Map(), new Map())
    }

    const binaryPath = await this.requireBinaryPath()
    const spawned: Array<{ child: ChildProcess; configPath: string }> = []
    const localUrlByKey = new Map<string, string>()
    const startupErrorByKey = new Map<string, string>()

    const spawnChunkWithIsolation = async (
      chunk: ReadonlyArray<{ key: string; node: Record<string, unknown> }>,
      label: string
    ): Promise<void> => {
      if (chunk.length === 0) return
      const ports = await allocateFreeLoopbackPorts(chunk.length)
      const entries: MihomoListenerEntry[] = chunk.map((item, idx) => ({
        key: item.key,
        port: ports[idx]!,
        node: item.node
      }))
      const configYaml = buildMihomoConfigYaml(entries, opts)
      try {
        const { child, configPath } = await this.spawnMihomoAndWait(
          binaryPath,
          configYaml,
          ports,
          label
        )
        spawned.push({ child, configPath })
        this.tempChildren.add(child)
        child.once('exit', () => this.tempChildren.delete(child))
        for (const entry of entries) {
          localUrlByKey.set(entry.key, `http://127.0.0.1:${entry.port}`)
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        // Binary itself could not be spawned (e.g. ENOENT / EACCES): do not waste time bisecting.
        if (msg.startsWith('无法启动 mihomo 核心')) {
          throw err
        }
        if (chunk.length === 1) {
          startupErrorByKey.set(chunk[0]!.key, msg)
          return
        }
        const mid = Math.ceil(chunk.length / 2)
        await spawnChunkWithIsolation(chunk.slice(0, mid), `${label}a`)
        await spawnChunkWithIsolation(chunk.slice(mid), `${label}b`)
      }
    }

    try {
      for (let offset = 0; offset < items.length; offset += MAX_BATCH_LISTENERS_PER_PROCESS) {
        const chunk = items.slice(offset, offset + MAX_BATCH_LISTENERS_PER_PROCESS)
        await spawnChunkWithIsolation(chunk, `batch-${offset}`)
      }

      return await fn(localUrlByKey, startupErrorByKey)
    } finally {
      await Promise.allSettled([
        ...Array.from(localUrlByKey.values()).map((url) => evictProxyDispatcher(url)),
        ...spawned.map(async ({ child, configPath }) => {
          this.tempChildren.delete(child)
          await terminateChildProcess(child)
          safeUnlink(configPath)
        })
      ])
    }
  }

  async closeAll(): Promise<void> {
    const slotIds = new Set<string>([
      ...this.slotTunnels.keys(),
      ...this.pendingStarts.keys()
    ])
    const tempProcs = Array.from(this.tempChildren)
    this.tempChildren.clear()
    await Promise.allSettled([
      ...Array.from(slotIds).map((id) => this.stopSlotTunnel(id)),
      ...tempProcs.map((child) => terminateChildProcess(child))
    ])
    this.cleanupStaleTempConfigs()
  }

  private toHandle(active: ActiveSlotTunnel): SlotTunnelHandle {
    return {
      slotId: active.slotId,
      localUrl: active.localUrl,
      port: active.port,
      configHash: active.configHash,
      stop: () => this.stopSlotTunnel(active.slotId)
    }
  }
}
