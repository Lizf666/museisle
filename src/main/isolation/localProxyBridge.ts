/**
 * Per-account loopback HTTP/CONNECT proxy bridge for Electron partitions.
 * Adapted from BotArk's localProxyBridge.ts with:
 * - Strict per-account port lifecycle (1 isolated local listener per Muse account)
 * - Full HTTP / HTTPS / SOCKS5 / SOCKS5H upstream auth support (zero Chromium auth prompts)
 * - Optional Mainland China upstream relay proxy chaining (`local -> relay -> slot -> target`)
 * - Remote DNS resolution over SOCKS5 (ATYP=0x03 domain name) & HTTP CONNECT
 * - Immediate crash/error callback so bridge failures trigger Fail-Closed blocking
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import * as net from 'node:net'
import { PassThrough, type Duplex } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { ProxyCredentials } from '@shared/types'
import {
  normalizeProxyUrl,
  parseProxyLine,
  resolveChainedRelayUrl,
  unbracketProxyHost
} from '@shared/proxyUrl'
import {
  buildValidatedProxySpec,
  buildValidatedSpecUrl,
  dialProxyChain,
  type ConnectTarget,
  type UpstreamProxySpec
} from './proxyChain'
import {
  closeProxyDispatchers,
  closeProxySocket,
  proxyRequest,
  resolveTlsPolicy,
  type ProxyTlsOptions
} from './proxyTransport'

export type { UpstreamProxySpec }

export interface LocalBridgeStartOptions {
  tls?: ProxyTlsOptions
  /** Optional Mainland China upstream relay proxy URL (`http://127.0.0.1:7890`, `socks5://...`). */
  relayProxyUrl?: string
  /** Invoked immediately if the bridge server errors or closes unexpectedly so caller can Fail-Closed. */
  onBridgeError?: (accountId: string, error: Error) => void
}

export interface AccountProxyBridgeHandle {
  accountId: string
  localUrl: string
  port: number
  upstreamKey: string
  relayActive: boolean
  stop: () => Promise<void>
}

interface ActiveAccountBridge {
  accountId: string
  upstreamKey: string
  relayActive: boolean
  server: Server
  sockets: Set<Duplex>
  requests: Set<Promise<void>>
  localUrl: string
  port: number
  closing: boolean
  onBridgeError?: (accountId: string, error: Error) => void
}

const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authentication-info',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade'
])

function parseConnectTarget(rawTarget: string | undefined): ConnectTarget | null {
  const raw = (rawTarget ?? '').trim()
  const match = /^(\[[^\]]+\]|[^:\s/?#@]+)(?::([0-9]+))?$/.exec(raw)
  if (!match) return null
  const host = unbracketProxyHost(match[1]!)
  if (match[1]!.startsWith('[') && !net.isIPv6(host)) return null
  const port = Number(match[2] ?? 443)
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null
  return { host, port }
}

function trackSocket(sockets: Set<Duplex>, socket: Duplex): void {
  sockets.add(socket)
  socket.once('close', () => sockets.delete(socket))
  socket.on('error', () => socket.destroy())
}

function trackRequest(requests: Set<Promise<void>>, reqPromise: Promise<void>): void {
  requests.add(reqPromise)
  void reqPromise.then(
    () => {
      requests.delete(reqPromise)
    },
    (error: unknown) => {
      requests.delete(reqPromise)
      console.warn(
        '[localProxyBridge] request failed:',
        error instanceof Error ? error.name : 'UnknownError'
      )
    }
  )
}

async function handleConnect(
  cfg: UpstreamProxySpec,
  relayCfg: UpstreamProxySpec | undefined,
  sockets: Set<Duplex>,
  req: IncomingMessage,
  client: Duplex,
  head: Buffer,
  tlsOpts?: ProxyTlsOptions
): Promise<void> {
  const target = parseConnectTarget(req.url)
  if (!target) {
    client.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n')
    return
  }

  let upstream: net.Socket | undefined
  const createdSockets: net.Socket[] = []
  const closeAll = (): void => {
    client.destroy()
    for (const sock of createdSockets) {
      sock.destroy()
    }
  }
  client.once('close', closeAll)
  client.once('error', closeAll)
  client.once('end', closeAll)

  try {
    const { socket, extraHead } = await dialProxyChain({
      upstream: cfg,
      relay: relayCfg,
      target,
      tlsOpts,
      onSocketCreated: (sock) => {
        createdSockets.push(sock)
        trackSocket(sockets, sock)
      }
    })
    upstream = socket

    if (client.destroyed || socket.destroyed) {
      closeAll()
      return
    }

    socket.once('close', () => {
      if (!socket.readableEnded) client.destroy()
    })
    socket.once('error', closeAll)
    socket.once('end', () => client.end(() => client.destroy()))

    client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
    if (extraHead.length) client.write(extraHead)
    if (head.length) socket.write(head)
    socket.resume()
    socket.pipe(client, { end: false })
    client.pipe(socket, { end: false })
  } catch {
    upstream?.destroy()
    for (const sock of createdSockets) {
      sock.destroy()
    }
    if (!client.destroyed && client.writable) {
      client.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n')
    } else {
      client.destroy()
    }
  }
}

function endToEndHeaders(
  headers: Record<string, string | string[] | undefined>
): Record<string, string | string[]> {
  const connection = headers['connection'] ?? []
  const tokens = (Array.isArray(connection) ? connection.join(',') : connection)
    .toLowerCase()
    .split(',')
    .map((token) => token.trim())
  const forwarded: Record<string, string | string[]> = Object.create(null)
  for (const [key, value] of Object.entries(headers)) {
    if (value !== undefined && !HOP_BY_HOP_HEADERS.has(key) && !tokens.includes(key)) {
      forwarded[key] = value
    }
  }
  return forwarded
}

async function handleHttpForward(
  upstreamUrl: string,
  relayUrl: string | undefined,
  req: IncomingMessage,
  res: ServerResponse,
  tlsOpts?: ProxyTlsOptions
): Promise<void> {
  const targetUrl = req.url ?? ''
  if (!/^https?:\/\//i.test(targetUrl)) {
    res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8', connection: 'close' })
    res.end('Bad proxy request')
    return
  }

  const controller = new AbortController()
  let upload: PassThrough | undefined
  let download: Awaited<ReturnType<typeof proxyRequest>>['body'] | undefined
  const abort = (): void => {
    controller.abort()
    upload?.destroy()
  }
  const onRequestClose = (): void => {
    if (!req.complete) abort()
  }
  const onClose = (): void => {
    if (!res.writableFinished) abort()
  }
  req.once('error', abort)
  req.once('close', onRequestClose)
  res.once('close', onClose)

  try {
    if (req.destroyed || res.destroyed) return
    const headers = endToEndHeaders(req.headers)
    delete headers['expect']
    for (const [name, values] of Object.entries(req.headersDistinct)) {
      if (Object.hasOwn(headers, name) && values && values.length > 1 && name !== 'cookie') {
        headers[name] = values
      }
    }

    const hasBody = Boolean(
      req.headers['transfer-encoding'] || Number(req.headers['content-length'])
    )
    if (hasBody) upload = req.pipe(new PassThrough())

    const response = await proxyRequest(
      upstreamUrl,
      targetUrl,
      {
        method: req.method ?? 'GET',
        headers,
        body: upload,
        signal: controller.signal
      },
      tlsOpts,
      relayUrl
    )

    download = response.body
    const responseHeaders = endToEndHeaders(response.headers)
    if (hasBody && !req.readableEnded) responseHeaders['connection'] = 'close'
    res.writeHead(response.statusCode, responseHeaders)
    await pipeline(download, res, { signal: controller.signal })
  } catch {
    if (res.destroyed || controller.signal.aborted) return
    if (res.headersSent) {
      res.destroy()
    } else {
      res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8', connection: 'close' })
      res.end('Upstream proxy request failed')
    }
  } finally {
    if (upload) {
      req.unpipe(upload)
      upload.destroy()
    }
    download?.destroy()
    controller.abort()
    req.off('error', abort)
    req.off('close', onRequestClose)
    res.off('close', onClose)
  }
}

/**
 * Manages one dedicated loopback HTTP/CONNECT proxy listener per Muse account.
 */
export class LocalProxyBridgeManager {
  private readonly bridges = new Map<string, ActiveAccountBridge>()

  async startForAccount(
    accountId: string,
    credentials: ProxyCredentials,
    opts?: LocalBridgeStartOptions
  ): Promise<AccountProxyBridgeHandle> {
    const spec: UpstreamProxySpec = {
      scheme: credentials.scheme,
      host: credentials.host,
      port: credentials.port,
      username: credentials.username,
      password: credentials.password
    }
    const upstreamUrl = buildValidatedSpecUrl(spec)
    spec.host = unbracketProxyHost(new URL(upstreamUrl).hostname)

    if (opts?.relayProxyUrl?.trim() && !normalizeProxyUrl(opts.relayProxyUrl)) {
      throw new Error(`Invalid relay proxy URL for account ${accountId}`)
    }
    const effectiveRelayUrl = resolveChainedRelayUrl(upstreamUrl, opts?.relayProxyUrl)
    const relaySpec = effectiveRelayUrl
      ? buildValidatedProxySpec(effectiveRelayUrl, 'relay proxy').spec
      : undefined
    const relayActive = Boolean(relaySpec)

    const tlsPolicy = resolveTlsPolicy(opts?.tls)
    const upstreamKey = JSON.stringify([upstreamUrl, effectiveRelayUrl ?? null, tlsPolicy.key])

    const existing = this.bridges.get(accountId)
    if (
      existing &&
      !existing.closing &&
      existing.server.listening &&
      existing.upstreamKey === upstreamKey
    ) {
      existing.onBridgeError = opts?.onBridgeError ?? existing.onBridgeError
      return this.toHandle(existing)
    }
    if (existing) {
      await this.stopForAccount(accountId)
    }

    const active = await new Promise<ActiveAccountBridge>((resolve, reject) => {
      const sockets = new Set<Duplex>()
      const requests = new Set<Promise<void>>()
      let settled = false
      let record: ActiveAccountBridge | undefined

      const server = createServer((req, res) => {
        trackRequest(
          requests,
          handleHttpForward(upstreamUrl, effectiveRelayUrl, req, res, tlsPolicy.options)
        )
      })
      server.on('connection', (socket) => trackSocket(sockets, socket))
      server.on('connect', (req, client, head) => {
        trackRequest(
          requests,
          handleConnect(spec, relaySpec, sockets, req, client, head, tlsPolicy.options)
        )
      })
      server.on('error', (error) => {
        for (const socket of sockets) socket.destroy()
        if (server.listening) server.close()
        if (record && this.bridges.get(accountId) === record) {
          this.bridges.delete(accountId)
        }
        if (!settled) {
          settled = true
          reject(error)
          return
        }
        if (record && !record.closing) {
          record.onBridgeError?.(accountId, error)
        }
      })
      server.on('close', () => {
        if (record && !record.closing) {
          if (this.bridges.get(accountId) === record) {
            this.bridges.delete(accountId)
          }
          record.onBridgeError?.(
            accountId,
            new Error(`Local proxy bridge for account ${accountId} closed unexpectedly`)
          )
        }
      })

      server.listen(0, '127.0.0.1', () => {
        const addr = server.address()
        if (!addr || typeof addr === 'string') {
          server.close()
          if (!settled) {
            settled = true
            reject(new Error('Failed to bind local proxy bridge on 127.0.0.1'))
          }
          return
        }
        server.unref()
        record = {
          accountId,
          upstreamKey,
          relayActive,
          server,
          sockets,
          requests,
          localUrl: `http://127.0.0.1:${addr.port}`,
          port: addr.port,
          closing: false,
          onBridgeError: opts?.onBridgeError
        }
        this.bridges.set(accountId, record)
        settled = true
        resolve(record)
      })
    })

    return this.toHandle(active)
  }

  async start(
    accountId: string,
    upstreamProxyUrl: string,
    opts?: LocalBridgeStartOptions
  ): Promise<string> {
    const normalized = normalizeProxyUrl(upstreamProxyUrl)
    if (!normalized) {
      throw new Error(`Invalid upstream proxy URL for account ${accountId}`)
    }
    const creds = parseProxyLine(normalized)
    if (!creds) {
      throw new Error(`Unable to parse upstream proxy URL for account ${accountId}`)
    }
    const handle = await this.startForAccount(accountId, creds, opts)
    return handle.localUrl
  }

  async stop(accountId: string): Promise<void> {
    return this.stopForAccount(accountId)
  }

  getBridgeUrl(accountId: string): string | undefined {
    const active = this.bridges.get(accountId)
    return active && !active.closing && active.server.listening ? active.localUrl : undefined
  }

  async stopForAccount(accountId: string): Promise<void> {
    const active = this.bridges.get(accountId)
    if (!active) return
    active.closing = true
    this.bridges.delete(accountId)
    const closed = new Promise<void>((resolve) => {
      if (!active.server.listening) {
        resolve()
        return
      }
      active.server.close(() => resolve())
    })
    const socketClosures = [...active.sockets].map(closeProxySocket)
    await Promise.allSettled([closed, ...socketClosures, ...active.requests])
  }

  async closeAll(): Promise<void> {
    const ids = [...this.bridges.keys()]
    await Promise.allSettled(ids.map((id) => this.stopForAccount(id)))
    await Promise.resolve()
    await Promise.allSettled([closeProxyDispatchers()])
  }

  private toHandle(active: ActiveAccountBridge): AccountProxyBridgeHandle {
    return {
      accountId: active.accountId,
      localUrl: active.localUrl,
      port: active.port,
      upstreamKey: active.upstreamKey,
      relayActive: active.relayActive,
      stop: () => this.stopForAccount(active.accountId)
    }
  }
}

export const defaultLocalProxyBridgeManager = new LocalProxyBridgeManager()

export function startAccountProxyBridge(
  accountId: string,
  credentials: ProxyCredentials,
  opts?: LocalBridgeStartOptions
): Promise<AccountProxyBridgeHandle> {
  return defaultLocalProxyBridgeManager.startForAccount(accountId, credentials, opts)
}

export function stopAccountProxyBridge(accountId: string): Promise<void> {
  return defaultLocalProxyBridgeManager.stopForAccount(accountId)
}

export function getAccountProxyBridgeUrl(accountId: string): string | undefined {
  return defaultLocalProxyBridgeManager.getBridgeUrl(accountId)
}

export function closeAllLocalProxyBridges(): Promise<void> {
  return defaultLocalProxyBridgeManager.closeAll()
}
