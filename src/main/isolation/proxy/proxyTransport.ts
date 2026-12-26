/**
 * Node-side HTTP/HTTPS/SOCKS5/SOCKS5H fetch & request transport with strict Fail-Closed semantics.
 * Adapted from BotArk's proxyTransport.ts for MuseIsle.
 *
 * A configured but invalid proxy URL ALWAYS throws instead of silently falling back to direct.
 *
 * Responsibility: cache and manage Undici proxy dispatchers and perform Fail-Closed proxied requests
 * Features: per-account proxy transport, Mainland relay proxy chaining
 * Depends on: electron, undici, https-proxy-agent, socks-proxy-agent, proxyUrl, proxyChain, directDohFetch
 */

import { createHash } from 'node:crypto'
import type { Agent as HttpAgent } from 'node:http'
import * as net from 'node:net'
import { Socket } from 'node:net'
import type { Duplex } from 'node:stream'
import * as tls from 'node:tls'
import * as electron from 'electron'
import { HttpsProxyAgent } from 'https-proxy-agent'
import { SocksProxyAgent } from 'socks-proxy-agent'
import {
  Agent as UndiciAgent,
  buildConnector,
  fetch as undiciFetch,
  Pool,
  ProxyAgent,
  request,
  Socks5ProxyAgent,
  type Dispatcher
} from 'undici'
import {
  normalizeProxyUrl,
  proxyKind,
  remoteDnsProxyUrl,
  resolveChainedRelayUrl,
  unbracketProxyHost,
  undiciProxyUrl,
  type ProxyKind
} from '@shared/proxyUrl'
import { directFetchWithDoH, resolveIpv4ViaDirectDoH } from './directDohFetch'
import { buildValidatedProxySpec, dialProxyChain } from './proxyChain'

export { directFetchWithDoH, resolveIpv4ViaDirectDoH }

const MAX_CACHED_DISPATCHERS = 32
const SOCKS_CONNECT_TIMEOUT_MS = 5_000
const dispatchers = new Map<string, ProxyDispatcher>()
const retiredDispatchers = new Map<ProxyDispatcher, Promise<void>>()

export interface ProxyTlsOptions {
  ca?: string | Buffer | Array<string | Buffer>
  rejectUnauthorized?: boolean
}

export interface TransportTlsOptions {
  proxyTls?: ProxyTlsOptions
  requestTls?: ProxyTlsOptions
  /** Optional Mainland upstream relay proxy URL (e.g. `http://127.0.0.1:7890`). */
  relayProxyUrl?: string
}

interface ProxyDispatcher {
  dispatcher: Dispatcher
  sockets: Set<Socket>
}

export type ProxyRequestOptions = Omit<NonNullable<Parameters<typeof request>[1]>, 'dispatcher'>

type ResolvedTlsOptions = ProxyTlsOptions & { rejectUnauthorized: boolean }

export function resolveTlsPolicy(options?: ProxyTlsOptions): {
  options: ResolvedTlsOptions
  key: string
} {
  const rejectUnauthorized =
    options?.rejectUnauthorized ?? process.env.NODE_TLS_REJECT_UNAUTHORIZED !== '0'
  const ca = options?.ca
  const certificates =
    ca === undefined
      ? undefined
      : [ca].flat().map((cert) => (Buffer.isBuffer(cert) ? Buffer.from(cert) : cert))
  const fingerprints =
    certificates?.map((cert) => createHash('sha256').update(cert).digest('hex')) ?? null
  return {
    options: { ca: certificates, rejectUnauthorized },
    key: JSON.stringify([rejectUnauthorized, fingerprints])
  }
}

function requireProxy(raw: string): { url: string; kind: ProxyKind } {
  const url = normalizeProxyUrl(raw)
  const kind = url ? proxyKind(url) : null
  if (!url || !kind) {
    throw new Error('Invalid proxy URL: refusing direct fallback (fail-closed)')
  }
  return { url, kind }
}

function buildDispatcher(
  url: string,
  kind: ProxyKind,
  tlsOptions?: TransportTlsOptions
): ProxyDispatcher {
  const sockets = new Set<Socket>()
  const trackConnector =
    (connect: buildConnector.connector): buildConnector.connector =>
    (options, callback) => {
      const hostname = unbracketProxyHost(options.hostname)
      const socket: unknown = connect({ ...options, hostname }, callback)
      if (socket instanceof Socket) {
        sockets.add(socket)
        socket.once('close', () => sockets.delete(socket))
      }
    }

  let dispatcher: Dispatcher
  if (kind === 'socks') {
    dispatcher = new Socks5ProxyAgent(undiciProxyUrl(url), {
      connect: trackConnector(
        buildConnector({ ...tlsOptions?.requestTls, timeout: SOCKS_CONNECT_TIMEOUT_MS })
      )
    })
  } else {
    // Force HTTP/1.1 ALPN to HTTPS proxies so CONNECT tunneling never hangs on H2 proxies.
    // Set proxyTunnel: false so plain http:// requests over an http:// proxy use standard
    // HTTP/1.1 proxy-form forwarding while https:// targets still tunnel via CONNECT.
    const pool = (origin: URL | string, options: object): Pool => {
      const { connect } = options as { connect?: buildConnector.connector }
      const baseConnect = typeof connect === 'function' ? connect : buildConnector()
      return new Pool(origin, { ...options, connect: trackConnector(baseConnect) })
    }
    dispatcher = new ProxyAgent({
      uri: url,
      proxyTunnel: false,
      proxyTls: kind === 'https' ? { ...tlsOptions?.proxyTls, allowH2: false } : undefined,
      requestTls: tlsOptions?.requestTls,
      clientFactory: pool,
      factory: pool
    })
  }
  return { dispatcher, sockets }
}

function buildChainedDispatcher(
  upstreamUrl: string,
  relayUrl: string,
  tlsOptions?: TransportTlsOptions
): ProxyDispatcher {
  const { spec: upstreamSpec } = buildValidatedProxySpec(upstreamUrl, 'upstream proxy')
  const { spec: relaySpec } = buildValidatedProxySpec(relayUrl, 'relay proxy')
  const sockets = new Set<Socket>()

  const track = (socket: Socket): void => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
  }

  const connect: buildConnector.connector = (options, callback) => {
    const hostname = unbracketProxyHost(options.hostname)
    const isHttps = options.protocol === 'https:'
    const port = Number(options.port) || (isHttps ? 443 : 80)

    void dialProxyChain({
      upstream: upstreamSpec,
      relay: relaySpec,
      target: { host: hostname, port },
      tlsOpts: tlsOptions?.proxyTls,
      onSocketCreated: track
    }).then(
      ({ socket, extraHead }) => {
        if (extraHead.length > 0) {
          socket.unshift(extraHead)
        }
        if (!isHttps) {
          socket.resume()
          callback(null, socket)
          return
        }

        const servername = options.servername || (!net.isIP(hostname) ? hostname : undefined)
        const tlsSocket = tls.connect({
          ...tlsOptions?.requestTls,
          socket,
          ALPNProtocols: ['http/1.1'],
          ...(servername ? { servername } : {})
        })
        track(tlsSocket)

        let done = false
        const finish = (err: Error | null, res: Socket | null): void => {
          if (done) return
          done = true
          tlsSocket.off('secureConnect', onSecure)
          tlsSocket.off('error', onError)
          tlsSocket.off('close', onClose)
          if (err) {
            callback(err, null)
          } else {
            callback(null, res!)
          }
        }
        const onSecure = (): void => finish(null, tlsSocket)
        const onError = (err: Error): void => {
          tlsSocket.destroy()
          finish(err, null)
        }
        const onClose = (): void =>
          finish(new Error('TLS socket closed before secureConnect'), null)

        tlsSocket.once('secureConnect', onSecure)
        tlsSocket.once('error', onError)
        tlsSocket.once('close', onClose)
      },
      (err) => {
        callback(err instanceof Error ? err : new Error(String(err)), null)
      }
    )
  }

  return {
    dispatcher: new UndiciAgent({ connect }),
    sockets
  }
}

function retireOldestDispatcherIfNeeded(): void {
  if (dispatchers.size <= MAX_CACHED_DISPATCHERS) return
  const oldest = dispatchers.entries().next().value
  if (!oldest) return
  const [retiredKey, retired] = oldest
  dispatchers.delete(retiredKey)
  const done = retired.dispatcher
    .close()
    .catch(() => retired.dispatcher.destroy())
    .catch(() => undefined)
    .finally(() => {
      retiredDispatchers.delete(retired)
    })
  retiredDispatchers.set(retired, done)
}

function dispatcherFor(raw: string, tlsOptions?: TransportTlsOptions): Dispatcher {
  const { url, kind } = requireProxy(raw)
  const rawRelay = tlsOptions?.relayProxyUrl?.trim()
  if (rawRelay && !normalizeProxyUrl(rawRelay)) {
    throw new Error('Invalid relay proxy URL: refusing direct fallback (fail-closed)')
  }
  const effectiveRelay = resolveChainedRelayUrl(url, rawRelay)
  const relayKind = effectiveRelay ? proxyKind(effectiveRelay) : null
  const proxyTls =
    kind === 'https' || relayKind === 'https' ? resolveTlsPolicy(tlsOptions?.proxyTls) : undefined
  const requestTls = resolveTlsPolicy(tlsOptions?.requestTls)
  const key = JSON.stringify([url, effectiveRelay ?? null, proxyTls?.key, requestTls.key])
  let entry = dispatchers.get(key)
  if (entry) {
    dispatchers.delete(key)
  } else {
    const resolvedOpts = { proxyTls: proxyTls?.options, requestTls: requestTls.options }
    entry = effectiveRelay
      ? buildChainedDispatcher(url, effectiveRelay, resolvedOpts)
      : buildDispatcher(url, kind, resolvedOpts)
  }
  dispatchers.set(key, entry)
  retireOldestDispatcherIfNeeded()
  return entry.dispatcher
}

export function closeProxySocket(socket: Duplex): Promise<void> {
  return new Promise((resolve) => {
    if (socket.closed) {
      resolve()
      return
    }
    socket.once('close', resolve)
    socket.destroy()
  })
}

/**
 * Evict and close any cached Undici dispatcher bound to a stopped/temporary proxy URL
 * (e.g. ephemeral `http://127.0.0.1:<port>` listeners spun up by `MihomoCore`).
 */
export async function evictProxyDispatcher(proxyUrl: string): Promise<void> {
  const normalized = normalizeProxyUrl(proxyUrl)
  if (!normalized) return
  const matching: Array<[string, ProxyDispatcher]> = []
  for (const [key, entry] of dispatchers.entries()) {
    if (key.startsWith(`["${normalized}"`)) {
      matching.push([key, entry])
    }
  }
  for (const [key] of matching) {
    dispatchers.delete(key)
  }
  await Promise.allSettled(
    matching.map(async ([, { dispatcher, sockets }]) => {
      const destroyed = dispatcher.destroy()
      const socketClosures = [...sockets].map(closeProxySocket)
      await Promise.all([destroyed, ...socketClosures])
    })
  )
}

export async function closeProxyDispatchers(): Promise<void> {
  const entries = [...dispatchers.values(), ...retiredDispatchers.keys()]
  const closing = [...retiredDispatchers.values()]
  dispatchers.clear()
  await Promise.allSettled([
    ...closing,
    ...entries.map(async ({ dispatcher, sockets }) => {
      const destroyed = dispatcher.destroy()
      const socketClosures = [...sockets].map(closeProxySocket)
      await Promise.all([destroyed, ...socketClosures])
    })
  ])
}

function systemAwareFetch(input: string, init?: RequestInit): Promise<Response> {
  try {
    if (
      electron?.app &&
      typeof electron.app.isReady === 'function' &&
      electron.app.isReady() &&
      electron.net &&
      typeof electron.net.fetch === 'function'
    ) {
      return electron.net.fetch(input, init as never) as unknown as Promise<Response>
    }
  } catch {
    /* fallback to global fetch in plain Node / Vitest */
  }
  return fetch(input, init)
}

/**
 * Direct Node-side fetch via undici with NO proxy dispatcher.
 * Bypasses OS/Electron system proxy settings (e.g. Windows WinINet / Clash HTTP proxy),
 * used by `getDirectExitIp()` to probe true host egress without system-proxy contamination.
 */
export function directFetch(input: string, init?: RequestInit): Promise<Response> {
  return undiciFetch(input, init as never) as unknown as Promise<Response>
}

export function proxyFetch(
  proxyUrl: string | undefined,
  input: string,
  init?: RequestInit,
  tlsOpts?: TransportTlsOptions & { bypassSystemProxy?: boolean }
): Promise<Response> {
  if (!proxyUrl?.trim()) {
    return tlsOpts?.bypassSystemProxy ? directFetch(input, init) : systemAwareFetch(input, init)
  }
  const dispatcher = dispatcherFor(proxyUrl, tlsOpts)
  return undiciFetch(input, {
    ...(init as object),
    dispatcher
  } as never) as unknown as Promise<Response>
}

/** Forward an HTTP exchange preserving original encoding and repeated headers. */
export function proxyRequest(
  proxyUrl: string,
  input: string,
  options: ProxyRequestOptions,
  proxyTls?: ProxyTlsOptions,
  relayProxyUrl?: string
): ReturnType<typeof request> {
  return request(input, {
    ...options,
    dispatcher: dispatcherFor(proxyUrl, { proxyTls, relayProxyUrl })
  })
}

export function proxyWsAgent(
  proxyUrl: string | undefined,
  tlsOpts?: ProxyTlsOptions
): HttpAgent | undefined {
  if (!proxyUrl?.trim()) return undefined
  const { url, kind } = requireProxy(proxyUrl)
  if (kind === 'http' || kind === 'https') {
    return new HttpsProxyAgent(url, tlsOpts) as unknown as HttpAgent
  }
  const agent = new SocksProxyAgent(remoteDnsProxyUrl(url))
  if (agent.proxy.host) agent.proxy.host = unbracketProxyHost(agent.proxy.host)
  return agent as unknown as HttpAgent
}
