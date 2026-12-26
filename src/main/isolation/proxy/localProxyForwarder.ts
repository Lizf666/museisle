/**
 * HTTP and CONNECT request forwarders for the per-account local proxy bridge.
 *
 * Responsibility: forward HTTP requests and raw TCP CONNECT tunnels through the upstream proxy chain
 * Features: per-account proxy isolation, Mainland relay chaining
 * Depends on: node:http, node:net, node:stream, proxyUrl, proxyChain, proxyTransport
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import * as net from 'node:net'
import { PassThrough, type Duplex } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { unbracketProxyHost } from '@shared/proxyUrl'
import { dialProxyChain, type ConnectTarget, type UpstreamProxySpec } from './proxyChain'
import { proxyRequest, type ProxyTlsOptions } from './proxyTransport'

export interface ConnectRequestParams {
  cfg: UpstreamProxySpec
  relayCfg?: UpstreamProxySpec
  sockets: Set<Duplex>
  req: IncomingMessage
  client: Duplex
  head: Buffer
  tlsOpts?: ProxyTlsOptions
}

export interface HttpForwardParams {
  upstreamUrl: string
  relayUrl?: string
  req: IncomingMessage
  res: ServerResponse
  tlsOpts?: ProxyTlsOptions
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

export function trackBridgeSocket(sockets: Set<Duplex>, socket: Duplex): void {
  sockets.add(socket)
  socket.once('close', () => sockets.delete(socket))
  socket.on('error', () => socket.destroy())
}

export async function handleBridgeConnect(params: ConnectRequestParams): Promise<void> {
  const { cfg, relayCfg, sockets, req, client, head, tlsOpts } = params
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
        trackBridgeSocket(sockets, sock)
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

function buildForwardedRequestHeaders(req: IncomingMessage): Record<string, string | string[]> {
  const headers = endToEndHeaders(req.headers)
  delete headers['expect']
  for (const [name, values] of Object.entries(req.headersDistinct)) {
    if (Object.hasOwn(headers, name) && values && values.length > 1 && name !== 'cookie') {
      headers[name] = values
    }
  }
  return headers
}

function writeUpstreamForwardError(res: ServerResponse, aborted: boolean): void {
  if (res.destroyed || aborted) return
  if (res.headersSent) {
    res.destroy()
    return
  }
  res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8', connection: 'close' })
  res.end('Upstream proxy request failed')
}

export async function handleBridgeHttpForward(params: HttpForwardParams): Promise<void> {
  const { upstreamUrl, relayUrl, req, res, tlsOpts } = params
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
    const headers = buildForwardedRequestHeaders(req)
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
    writeUpstreamForwardError(res, controller.signal.aborted)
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
