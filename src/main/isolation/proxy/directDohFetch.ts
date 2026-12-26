/**
 * Direct literal-IP DoH IPv4 resolution and SNI-preserving direct HTTP(S) fetch.
 *
 * Bypasses broken OS/Chromium stub DNS and Clash/Mihomo Fake-IP (`198.18.0.0/15`) loops
 * when pulling subscriptions directly without a proxy.
 *
 * Responsibility: resolve public IPv4 via literal-IP DoH / public DNS and connect directly
 * Features: subscription fetch fallback
 * Depends on: node:dns, node:net, undici, proxyUrl, networkInterface
 */

import * as dns from 'node:dns'
import * as net from 'node:net'
import { Agent as UndiciAgent, fetch as undiciFetch } from 'undici'
import { unbracketProxyHost } from '@shared/proxyUrl'
import { isNonRoutableOrFakeIpv4 } from './networkInterface'

const DIRECT_DOH_ENDPOINTS = [
  'https://223.5.5.5/resolve',
  'https://1.1.1.1/dns-query',
  'https://223.6.6.6/resolve'
] as const

const FALLBACK_PUBLIC_DNS_SERVERS = ['223.5.5.5', '119.29.29.29', '1.1.1.1', '8.8.8.8'] as const
const DEFAULT_DOH_TIMEOUT_MS = 5_000

interface DohJsonResponse {
  Status?: number
  Answer?: Array<{ type?: number; data?: string }>
}

async function queryDohEndpoint(
  endpoint: string,
  cleanHost: string,
  timeoutMs: number,
  fetcher: (url: string, init?: RequestInit) => Promise<Response>
): Promise<string[]> {
  try {
    const res = await fetcher(`${endpoint}?name=${encodeURIComponent(cleanHost)}&type=A`, {
      method: 'GET',
      headers: { Accept: 'application/dns-json' },
      signal: AbortSignal.timeout(timeoutMs)
    })
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined)
      return []
    }
    const data = (await res.json()) as DohJsonResponse
    const ips = (data.Answer ?? [])
      .filter((ans) => ans.type === 1 && typeof ans.data === 'string')
      .map((ans) => ans.data!.trim())
      .filter((ip) => net.isIPv4(ip) && !isNonRoutableOrFakeIpv4(ip))
    return Array.from(new Set(ips))
  } catch {
    return []
  }
}

async function resolveViaPublicDns(cleanHost: string, timeoutMs: number): Promise<string[]> {
  try {
    const resolver = new dns.promises.Resolver()
    resolver.setServers([...FALLBACK_PUBLIC_DNS_SERVERS])
    const resolved = await Promise.race([
      resolver.resolve4(cleanHost),
      new Promise<string[]>((resolve) => setTimeout(() => resolve([]), timeoutMs))
    ])
    return Array.from(
      new Set(resolved.filter((ip) => net.isIPv4(ip) && !isNonRoutableOrFakeIpv4(ip)))
    )
  } catch {
    return []
  }
}

/**
 * Resolve public IPv4 addresses for `hostname` directly via literal-IP DoH servers
 * (no OS/Chromium stub DNS lookup required, filtering out Fake-IP `198.18.0.0/15`),
 * with secondary fallback to direct public DNS resolvers.
 */
export async function resolveIpv4ViaDirectDoH(
  hostname: string,
  timeoutMs = DEFAULT_DOH_TIMEOUT_MS,
  dohFetchImpl?: (url: string, init?: RequestInit) => Promise<Response>
): Promise<string[]> {
  const cleanHost = unbracketProxyHost(hostname).trim()
  if (!cleanHost) return []
  if (net.isIPv4(cleanHost)) {
    return isNonRoutableOrFakeIpv4(cleanHost) ? [] : [cleanHost]
  }
  if (net.isIP(cleanHost)) return []

  const fetcher =
    dohFetchImpl ??
    ((url: string, init?: RequestInit) =>
      undiciFetch(url, init as never) as unknown as Promise<Response>)

  for (const endpoint of DIRECT_DOH_ENDPOINTS) {
    const ips = await queryDohEndpoint(endpoint, cleanHost, timeoutMs, fetcher)
    if (ips.length > 0) return ips
  }

  return dohFetchImpl ? [] : resolveViaPublicDns(cleanHost, timeoutMs)
}

/**
 * Fetch an HTTP(S) URL by resolving its domain via direct-IP DoH and connecting straight
 * to the resolved IPv4 while preserving original TLS SNI, certificate validation, and `Host`.
 * Bypasses broken Chromium/OS stub DNS and host Clash TUN Fake-IP (`198.18.0.0/15`) loops.
 */
export async function directFetchWithDoH(
  input: string,
  init?: RequestInit,
  opts?: { resolveIps?: (hostname: string) => Promise<string[]> }
): Promise<Response> {
  const parsed = new URL(input)
  const resolveIps = opts?.resolveIps ?? ((host: string) => resolveIpv4ViaDirectDoH(host))
  const hostCache = new Map<string, string[]>()

  const initialIps = await resolveIps(parsed.hostname)
  if (initialIps.length === 0) {
    throw new Error(`DoH 无法解析域名 ${parsed.hostname}`)
  }
  hostCache.set(unbracketProxyHost(parsed.hostname).toLowerCase(), initialIps)

  const lookup = (
    hostname: string,
    lookupOpts: dns.LookupOptions,
    callback: (
      err: NodeJS.ErrnoException | null,
      address: string | dns.LookupAddress[],
      family?: number
    ) => void
  ): void => {
    const key = unbracketProxyHost(hostname).toLowerCase()
    const reply = (ips: string[]): void => {
      if (lookupOpts?.all) {
        callback(
          null,
          ips.map((address) => ({ address, family: 4 }))
        )
      } else {
        callback(null, ips[0]!, 4)
      }
    }

    const cached = hostCache.get(key)
    if (cached && cached.length > 0) {
      reply(cached)
      return
    }

    void resolveIps(key)
      .then((ips) => {
        if (ips.length > 0) {
          hostCache.set(key, ips)
          reply(ips)
        } else {
          dns.lookup(hostname, lookupOpts, callback as never)
        }
      })
      .catch(() => {
        dns.lookup(hostname, lookupOpts, callback as never)
      })
  }

  const agent = new UndiciAgent({
    connect: {
      lookup: lookup as never
    }
  })

  try {
    const res = (await undiciFetch(input, {
      ...(init as object),
      dispatcher: agent
    } as never)) as unknown as Response
    const nullBodyStatus = res.status === 204 || res.status === 205 || res.status === 304
    const body = nullBodyStatus ? null : await res.arrayBuffer()
    return new Response(body, {
      status: res.status,
      statusText: res.statusText,
      headers: new Headers(res.headers)
    })
  } finally {
    await agent.close().catch(() => undefined)
  }
}
