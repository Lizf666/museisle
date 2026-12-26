/**
 * Per-account loopback HTTP/CONNECT proxy bridge for Electron partitions.
 * Adapted from BotArk's localProxyBridge.ts with:
 * - Strict per-account port lifecycle (1 isolated local listener per account)
 * - Full HTTP / HTTPS / SOCKS5 / SOCKS5H upstream auth support (zero Chromium auth prompts)
 * - Optional Mainland China upstream relay proxy chaining (`local -> relay -> slot -> target`)
 * - Remote DNS resolution over SOCKS5 (ATYP=0x03 domain name) & HTTP CONNECT
 * - Immediate crash/error callback so bridge failures trigger Fail-Closed blocking
 *
 * Responsibility: manage per-account loopback proxy listener lifecycles
 * Features: per-account proxy isolation, Fail-Closed bridge guard
 * Depends on: node:http, node:stream, proxyUrl, proxyChain, proxyTransport, localProxyForwarder
 */

import { createServer, type Server } from 'node:http'
import type { Duplex } from 'node:stream'
import type { ProxyCredentials } from '@shared/types'
import {
  normalizeProxyUrl,
  parseProxyLine,
  resolveChainedRelayUrl,
  unbracketProxyHost
} from '@shared/proxyUrl'
import {
  handleBridgeConnect,
  handleBridgeHttpForward,
  trackBridgeSocket
} from './localProxyForwarder'
import {
  buildValidatedProxySpec,
  buildValidatedSpecUrl,
  type UpstreamProxySpec
} from './proxyChain'
import {
  closeProxyDispatchers,
  closeProxySocket,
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

function resolveBridgeConfig(
  accountId: string,
  credentials: ProxyCredentials,
  opts?: LocalBridgeStartOptions
): {
  spec: UpstreamProxySpec
  upstreamUrl: string
  effectiveRelayUrl?: string
  relaySpec?: UpstreamProxySpec
  tlsPolicy: ReturnType<typeof resolveTlsPolicy>
  upstreamKey: string
} {
  const spec: UpstreamProxySpec = {
    scheme: credentials.scheme,
    host: credentials.host,
    port: credentials.port,
    username: credentials.username,
    password: credentials.password
  }
  const upstreamUrl = buildValidatedSpecUrl(spec)
  spec.host = unbracketProxyHost(new URL(upstreamUrl).hostname)

  const rawRelay = opts?.relayProxyUrl?.trim()
  if (rawRelay && !normalizeProxyUrl(rawRelay)) {
    throw new Error(`Invalid relay proxy URL for account ${accountId}`)
  }
  const effectiveRelayUrl = resolveChainedRelayUrl(upstreamUrl, rawRelay)
  const relaySpec = effectiveRelayUrl
    ? buildValidatedProxySpec(effectiveRelayUrl, 'relay proxy').spec
    : undefined
  const tlsPolicy = resolveTlsPolicy(opts?.tls)
  const upstreamKey = JSON.stringify([upstreamUrl, effectiveRelayUrl ?? null, tlsPolicy.key])
  return { spec, upstreamUrl, effectiveRelayUrl, relaySpec, tlsPolicy, upstreamKey }
}

/**
 * Manages one dedicated loopback HTTP/CONNECT proxy listener per account.
 */
export class LocalProxyBridge {
  private readonly bridges = new Map<string, ActiveAccountBridge>()

  async startForAccount(
    accountId: string,
    credentials: ProxyCredentials,
    opts?: LocalBridgeStartOptions
  ): Promise<AccountProxyBridgeHandle> {
    const cfg = resolveBridgeConfig(accountId, credentials, opts)
    const existing = this.bridges.get(accountId)
    if (
      existing &&
      !existing.closing &&
      existing.server.listening &&
      existing.upstreamKey === cfg.upstreamKey
    ) {
      existing.onBridgeError = opts?.onBridgeError ?? existing.onBridgeError
      return this.toHandle(existing)
    }
    if (existing) {
      await this.stopForAccount(accountId)
    }

    const active = await this.listenAccountBridge(accountId, cfg, opts?.onBridgeError)
    return this.toHandle(active)
  }

  private listenAccountBridge(
    accountId: string,
    cfg: ReturnType<typeof resolveBridgeConfig>,
    onBridgeError?: (accountId: string, error: Error) => void
  ): Promise<ActiveAccountBridge> {
    return new Promise<ActiveAccountBridge>((resolve, reject) => {
      const sockets = new Set<Duplex>()
      const requests = new Set<Promise<void>>()
      let settled = false
      let record: ActiveAccountBridge | undefined

      const server = createServer((req, res) => {
        trackRequest(
          requests,
          handleBridgeHttpForward({
            upstreamUrl: cfg.upstreamUrl,
            relayUrl: cfg.effectiveRelayUrl,
            req,
            res,
            tlsOpts: cfg.tlsPolicy.options
          })
        )
      })
      server.on('connection', (socket) => trackBridgeSocket(sockets, socket))
      server.on('connect', (req, client, head) => {
        trackRequest(
          requests,
          handleBridgeConnect({
            cfg: cfg.spec,
            relayCfg: cfg.relaySpec,
            sockets,
            req,
            client,
            head,
            tlsOpts: cfg.tlsPolicy.options
          })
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
          upstreamKey: cfg.upstreamKey,
          relayActive: Boolean(cfg.relaySpec),
          server,
          sockets,
          requests,
          localUrl: `http://127.0.0.1:${addr.port}`,
          port: addr.port,
          closing: false,
          onBridgeError
        }
        this.bridges.set(accountId, record)
        settled = true
        resolve(record)
      })
    })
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

export const defaultLocalProxyBridge = new LocalProxyBridge()

export function startAccountProxyBridge(
  accountId: string,
  credentials: ProxyCredentials,
  opts?: LocalBridgeStartOptions
): Promise<AccountProxyBridgeHandle> {
  return defaultLocalProxyBridge.startForAccount(accountId, credentials, opts)
}

export function stopAccountProxyBridge(accountId: string): Promise<void> {
  return defaultLocalProxyBridge.stopForAccount(accountId)
}

export function getAccountProxyBridgeUrl(accountId: string): string | undefined {
  return defaultLocalProxyBridge.getBridgeUrl(accountId)
}

export function closeAllLocalProxyBridges(): Promise<void> {
  return defaultLocalProxyBridge.closeAll()
}
