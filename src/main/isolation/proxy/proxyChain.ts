/**
 * Shared 1-hop and 2-hop (relay -> upstream) proxy tunnel dialer.
 *
 * Supports HTTP CONNECT, HTTPS CONNECT, SOCKS5, and SOCKS5H (always sending
 * target hostnames via ATYP=0x03 so DNS resolution occurs on the exit proxy).
 *
 * Responsibility: negotiate raw TCP/TLS proxy hops over HTTP CONNECT or SOCKS5
 * Features: per-account proxy chaining, Mainland relay proxy
 * Depends on: node:net, node:tls, proxyUrl
 */

import * as net from 'node:net'
import * as tls from 'node:tls'
import type { ProxyScheme } from '@shared/types'
import {
  buildProxyUrl,
  normalizeProxyUrl,
  parseProxyLine,
  unbracketProxyHost
} from '@shared/proxyUrl'

export interface UpstreamProxySpec {
  scheme: ProxyScheme
  host: string
  port: number
  username?: string
  password?: string
}

export interface ConnectTarget {
  host: string
  port: number
}

export interface ProxyChainTlsOptions {
  ca?: string | Buffer | Array<string | Buffer>
  rejectUnauthorized?: boolean
}

export interface DialProxyChainResult {
  socket: net.Socket
  extraHead: Buffer
}

const CONNECT_TIMEOUT_MS = 20_000
const MAX_CONNECT_HEADER_BYTES = 16_384

export function buildValidatedProxySpec(
  rawUrl: string,
  label = 'upstream proxy'
): {
  spec: UpstreamProxySpec
  url: string
} {
  const normalized = normalizeProxyUrl(rawUrl)
  if (!normalized) {
    throw new Error(`Invalid ${label} URL`)
  }
  const parsed = parseProxyLine(normalized)
  if (!parsed) {
    throw new Error(`Unable to parse ${label} URL`)
  }
  if (parsed.password && !parsed.username) {
    throw new Error(`Proxy password requires a username (${label})`)
  }
  const spec: UpstreamProxySpec = {
    scheme: parsed.scheme,
    host: unbracketProxyHost(new URL(normalized).hostname),
    port: parsed.port,
    username: parsed.username,
    password: parsed.password
  }
  return { spec, url: normalized }
}

export function buildValidatedSpecUrl(cfg: UpstreamProxySpec): string {
  if (cfg.password && !cfg.username) {
    throw new Error('Proxy password requires a username')
  }
  const built = buildProxyUrl(cfg)
  const normalized = normalizeProxyUrl(built)
  if (!normalized) {
    throw new Error('Invalid upstream proxy configuration')
  }
  return normalized
}

function withConnectTimeout<T>(
  socket: net.Socket,
  timeoutMs: number,
  label: string,
  fn: () => Promise<T>
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.destroy(new Error(`${label} timed out`))
    }, timeoutMs)
    timer.unref()

    const cleanup = (): void => {
      clearTimeout(timer)
      socket.off('error', onError)
    }
    const onError = (err: Error): void => {
      cleanup()
      reject(err)
    }
    socket.once('error', onError)

    fn().then(
      (value) => {
        cleanup()
        resolve(value)
      },
      (err) => {
        cleanup()
        reject(err)
      }
    )
  })
}

function waitForSocketReady(
  socket: net.Socket,
  event: 'connect' | 'secureConnect',
  label: string
): Promise<void> {
  return new Promise((resolve, reject) => {
    const cleanup = (): void => {
      socket.off(event, onReady)
      socket.off('error', onError)
      socket.off('close', onClose)
    }
    const onReady = (): void => {
      cleanup()
      resolve()
    }
    const onError = (err: Error): void => {
      cleanup()
      reject(err)
    }
    const onClose = (): void => {
      cleanup()
      reject(new Error(`${label} closed before connection established`))
    }
    socket.once(event, onReady)
    socket.once('error', onError)
    socket.once('close', onClose)
  })
}

export function negotiateHttpConnect(
  socket: net.Socket,
  cfg: UpstreamProxySpec,
  target: ConnectTarget,
  label = 'Upstream proxy'
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    let header = Buffer.alloc(0)
    const cleanup = (): void => {
      socket.off('data', onData)
      socket.off('close', onClose)
      socket.off('error', onError)
    }
    const onError = (err: Error): void => {
      cleanup()
      reject(err)
    }
    const onClose = (): void => {
      cleanup()
      reject(new Error(`${label} closed before CONNECT response`))
    }
    const onData = (chunk: Buffer): void => {
      header = Buffer.concat([header, chunk])
      const end = header.indexOf('\r\n\r\n')
      if ((end < 0 ? header.length : end + 4) > MAX_CONNECT_HEADER_BYTES) {
        cleanup()
        reject(new Error(`${label} CONNECT response header too large`))
        return
      }
      if (end < 0) return

      socket.pause()
      cleanup()
      const status = /^HTTP\/1\.[01]\s+(\d{3})\b/.exec(header.toString('latin1', 0, end))
      if (status?.[1] !== '200') {
        reject(new Error(`${label} rejected CONNECT with HTTP ${status?.[1] ?? 'invalid'}`))
        return
      }
      resolve(header.subarray(end + 4))
    }

    const authority = net.isIPv6(target.host)
      ? `[${target.host}]:${target.port}`
      : `${target.host}:${target.port}`
    const auth = cfg.username
      ? `Proxy-Authorization: Basic ${Buffer.from(`${cfg.username}:${cfg.password ?? ''}`).toString('base64')}\r\n`
      : ''
    socket.on('data', onData)
    socket.once('close', onClose)
    socket.once('error', onError)
    socket.resume()
    socket.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n${auth}\r\n`)
  })
}

function encodeIpv4(ip: string): Buffer {
  return Buffer.from(ip.split('.').map((octet) => Number(octet)))
}

function encodeIpv6(ip: string): Buffer {
  const normalized = ip.toLowerCase()
  const halves = normalized.split('::')
  const left = halves[0] ? halves[0].split(':').filter(Boolean) : []
  const right = halves[1] ? halves[1].split(':').filter(Boolean) : []
  const missing = 8 - (left.length + right.length)
  const groups = [...left, ...Array.from({ length: Math.max(0, missing) }, () => '0'), ...right]
  const buf = Buffer.alloc(16)
  for (let i = 0; i < 8; i += 1) {
    buf.writeUInt16BE(parseInt(groups[i] ?? '0', 16), i * 2)
  }
  return buf
}

function buildSocks5ConnectPacket(target: ConnectTarget): Buffer {
  let addrBuf: Buffer
  let atyp: number
  const ipVersion = net.isIP(target.host)
  if (ipVersion === 4) {
    atyp = 0x01
    addrBuf = encodeIpv4(target.host)
  } else if (ipVersion === 6) {
    atyp = 0x04
    addrBuf = encodeIpv6(target.host)
  } else {
    atyp = 0x03
    const hostBytes = Buffer.from(target.host, 'utf8')
    if (hostBytes.length > 255) {
      throw new Error('SOCKS5 target hostname exceeds 255 bytes')
    }
    addrBuf = Buffer.concat([Buffer.from([hostBytes.length]), hostBytes])
  }
  const portBuf = Buffer.alloc(2)
  portBuf.writeUInt16BE(target.port, 0)
  return Buffer.concat([Buffer.from([0x05, 0x01, 0x00, atyp]), addrBuf, portBuf])
}

function buildSocks5UserPassPacket(cfg: UpstreamProxySpec): Buffer {
  const userBytes = Buffer.from(cfg.username ?? '', 'utf8')
  const passBytes = Buffer.from(cfg.password ?? '', 'utf8')
  if (userBytes.length > 255 || passBytes.length > 255) {
    throw new Error('SOCKS5 credentials exceed 255 bytes')
  }
  return Buffer.concat([
    Buffer.from([0x01, userBytes.length]),
    userBytes,
    Buffer.from([passBytes.length]),
    passBytes
  ])
}

function parseSocks5ConnectReply(
  buffer: Buffer,
  label: string
): { ready: boolean; remaining?: Buffer; error?: Error } {
  if (buffer.length < 4) return { ready: false }
  const ver = buffer[0]
  const rep = buffer[1]
  const atyp = buffer[3]
  if (ver !== 0x05) {
    return { ready: true, error: new Error(`Invalid SOCKS5 connect response version: ${ver}`) }
  }
  if (rep !== 0x00) {
    return {
      ready: true,
      error: new Error(`${label} CONNECT failed with reply code 0x${rep?.toString(16)}`)
    }
  }
  let needed = 0
  if (atyp === 0x01) {
    needed = 4 + 4 + 2
  } else if (atyp === 0x04) {
    needed = 4 + 16 + 2
  } else if (atyp === 0x03) {
    if (buffer.length < 5) return { ready: false }
    needed = 4 + 1 + buffer[4]! + 2
  } else {
    return { ready: true, error: new Error(`Unknown SOCKS5 ATYP: ${atyp}`) }
  }
  if (buffer.length < needed) return { ready: false }
  return { ready: true, remaining: buffer.subarray(needed) }
}

/**
 * Pure RFC 1928 + RFC 1929 SOCKS5 CONNECT handshake.
 * Sends domain names via ATYP=0x03 so DNS resolution ALWAYS happens remotely on the SOCKS5 proxy.
 */
export function negotiateSocks5Connect(
  socket: net.Socket,
  cfg: UpstreamProxySpec,
  target: ConnectTarget,
  label = 'SOCKS5 proxy'
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    let buffer = Buffer.alloc(0)
    let stage: 'greeting' | 'auth' | 'connect' = 'greeting'

    const cleanup = (): void => {
      socket.off('data', onData)
      socket.off('close', onClose)
      socket.off('error', fail)
    }
    const fail = (err: Error): void => {
      cleanup()
      reject(err)
    }
    const onClose = (): void => fail(new Error(`${label} closed during handshake`))

    const sendConnectRequest = (): void => {
      stage = 'connect'
      try {
        socket.write(buildSocks5ConnectPacket(target))
      } catch (err) {
        fail(err instanceof Error ? err : new Error(String(err)))
      }
    }

    const handleGreeting = (): void => {
      if (buffer.length < 2) return
      const ver = buffer[0]
      const method = buffer[1]
      buffer = buffer.subarray(2)
      if (ver !== 0x05) {
        fail(new Error(`Invalid SOCKS5 greeting version: ${ver}`))
        return
      }
      if (method === 0x00) {
        sendConnectRequest()
        return
      }
      if (method === 0x02) {
        try {
          stage = 'auth'
          socket.write(buildSocks5UserPassPacket(cfg))
        } catch (err) {
          fail(err instanceof Error ? err : new Error(String(err)))
        }
        return
      }
      fail(new Error(`${label} rejected authentication methods (0x${method?.toString(16)})`))
    }

    const handleAuth = (): void => {
      if (buffer.length < 2) return
      const authStatus = buffer[1]
      buffer = buffer.subarray(2)
      if (authStatus !== 0x00) {
        fail(new Error(`${label} authentication rejected (invalid username or password)`))
        return
      }
      sendConnectRequest()
    }

    const onData = (chunk: Buffer): void => {
      buffer = Buffer.concat([buffer, chunk])
      if (stage === 'greeting') {
        handleGreeting()
        return
      }
      if (stage === 'auth') {
        handleAuth()
        return
      }
      const reply = parseSocks5ConnectReply(buffer, label)
      if (!reply.ready) return
      if (reply.error) {
        fail(reply.error)
        return
      }
      socket.pause()
      cleanup()
      resolve(reply.remaining!)
    }

    socket.on('data', onData)
    socket.once('close', onClose)
    socket.once('error', fail)
    socket.resume()

    const methods = cfg.username ? [0x00, 0x02] : [0x00]
    socket.write(Buffer.from([0x05, methods.length, ...methods]))
  })
}

function negotiateHop(
  socket: net.Socket,
  cfg: UpstreamProxySpec,
  target: ConnectTarget,
  label: string
): Promise<Buffer> {
  return cfg.scheme === 'socks5' || cfg.scheme === 'socks5h'
    ? negotiateSocks5Connect(socket, cfg, target, label)
    : negotiateHttpConnect(socket, cfg, target, label)
}

function openBaseSocket(
  cfg: UpstreamProxySpec,
  tlsOpts?: ProxyChainTlsOptions
): { socket: net.Socket; readyEvent: 'connect' | 'secureConnect' } {
  const host = unbracketProxyHost(cfg.host)
  const secure = cfg.scheme === 'https'
  const socket = secure
    ? tls.connect({
        ...tlsOpts,
        host,
        port: cfg.port,
        ALPNProtocols: ['http/1.1'],
        ...(net.isIP(host) ? {} : { servername: host })
      })
    : net.connect({ host, port: cfg.port })
  return { socket, readyEvent: secure ? 'secureConnect' : 'connect' }
}

/**
 * Dial `target` through `upstream` (directly, or chained via `relay -> upstream -> target`).
 * Returns a connected raw tunnel socket paused right after the final proxy handshake,
 * along with any trailing `extraHead` bytes already read from the target.
 */
export async function dialProxyChain(params: {
  upstream: UpstreamProxySpec
  target: ConnectTarget
  relay?: UpstreamProxySpec
  tlsOpts?: ProxyChainTlsOptions
  timeoutMs?: number
  onSocketCreated?: (socket: net.Socket) => void
}): Promise<DialProxyChainResult> {
  const { upstream, target, relay, tlsOpts, onSocketCreated } = params
  const timeoutMs = params.timeoutMs ?? CONNECT_TIMEOUT_MS

  if (!relay) {
    const { socket, readyEvent } = openBaseSocket(upstream, tlsOpts)
    onSocketCreated?.(socket)
    try {
      const extraHead = await withConnectTimeout(
        socket,
        timeoutMs,
        'Upstream proxy CONNECT',
        async () => {
          await waitForSocketReady(socket, readyEvent, 'Upstream proxy')
          return negotiateHop(socket, upstream, target, 'Upstream proxy')
        }
      )
      return { socket, extraHead }
    } catch (err) {
      socket.destroy()
      throw err
    }
  }

  // 2-hop tunnel: local -> relay -> upstream -> target
  const { socket: relaySocket, readyEvent: relayReadyEvent } = openBaseSocket(relay, tlsOpts)
  onSocketCreated?.(relaySocket)
  let activeSocket: net.Socket = relaySocket

  try {
    const upstreamTarget: ConnectTarget = {
      host: unbracketProxyHost(upstream.host),
      port: upstream.port
    }

    const relayHead = await withConnectTimeout(
      relaySocket,
      timeoutMs,
      'Relay proxy CONNECT',
      async () => {
        await waitForSocketReady(relaySocket, relayReadyEvent, 'Relay proxy')
        return negotiateHop(relaySocket, relay, upstreamTarget, 'Relay proxy')
      }
    )

    if (relayHead.length > 0) {
      relaySocket.unshift(relayHead)
    }

    if (upstream.scheme === 'https') {
      const upstreamHost = unbracketProxyHost(upstream.host)
      const wrapped = tls.connect({
        ...tlsOpts,
        socket: relaySocket,
        ALPNProtocols: ['http/1.1'],
        ...(net.isIP(upstreamHost) ? {} : { servername: upstreamHost })
      })
      activeSocket = wrapped
      onSocketCreated?.(wrapped)

      const extraHead = await withConnectTimeout(
        wrapped,
        timeoutMs,
        'Upstream proxy CONNECT',
        async () => {
          await waitForSocketReady(wrapped, 'secureConnect', 'Upstream proxy')
          return negotiateHop(wrapped, upstream, target, 'Upstream proxy')
        }
      )
      return { socket: wrapped, extraHead }
    }

    const extraHead = await withConnectTimeout(
      relaySocket,
      timeoutMs,
      'Upstream proxy CONNECT',
      () => negotiateHop(relaySocket, upstream, target, 'Upstream proxy')
    )
    return { socket: relaySocket, extraHead }
  } catch (err) {
    activeSocket.destroy()
    if (activeSocket !== relaySocket) relaySocket.destroy()
    throw err
  }
}
