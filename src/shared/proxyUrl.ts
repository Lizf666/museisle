/**
 * Pure helpers for parsing, normalizing, and formatting proxy URLs.
 * Zero Electron / Node network dependencies so it is safe in shared & unit tests.
 */

import type { ProxyCredentials, ProxyScheme } from './types'

export type ProxyKind = 'http' | 'https' | 'socks'

/** Unreachable blackhole proxy used for Fail-Closed isolation enforcement. */
export const BLOCKING_PROXY_RULE = 'http://127.0.0.1:9'

function safeDecodeURIComponent(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

export function formatHostForUrl(host: string): string {
  const clean = host.trim()
  if (clean.includes(':') && !clean.startsWith('[')) return `[${clean}]`
  return clean
}

/** URL hostnames keep IPv6 brackets that raw TCP sockets do not accept. */
export function unbracketProxyHost(host: string): string {
  return host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host
}

function proxyKindOf(protocol: string): ProxyKind | null {
  switch (protocol) {
    case 'http:':
      return 'http'
    case 'https:':
      return 'https'
    case 'socks:':
    case 'socks5:':
    case 'socks5h:':
      return 'socks'
    default:
      return null
  }
}

export function proxyKind(normalizedUrl: string): ProxyKind | null {
  try {
    return proxyKindOf(new URL(normalizedUrl).protocol)
  } catch {
    return null
  }
}

/**
 * Normalize a proxy URL string (`host:port` -> `http://host:port`, preserves `https://` and
 * `socks5://` / `socks5h://`, rejects missing ports or malformed credentials).
 */
export function normalizeProxyUrl(raw: string | undefined | null): string | null {
  const text = (raw ?? '').trim()
  if (!text) return null
  const hasExplicitScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(text)
  const withScheme = hasExplicitScheme ? text : `http://${text}`
  let url: URL
  try {
    url = new URL(withScheme)
  } catch {
    return null
  }
  const kind = proxyKindOf(url.protocol)
  if (!url.hostname || !kind || (url.password && !url.username)) return null

  const afterScheme = withScheme.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').replace(/[/?#].*$/, '')
  const hostPort = afterScheme.includes('@')
    ? afterScheme.slice(afterScheme.lastIndexOf('@') + 1)
    : afterScheme
  const explicitPortMatch = /:(\d+)$/.exec(hostPort)

  if (!hasExplicitScheme && !explicitPortMatch) return null
  if (kind === 'socks' && !url.port && !explicitPortMatch) return null
  if (kind === 'http' && !url.port && !explicitPortMatch) return null

  const rawPort = url.port || explicitPortMatch?.[1] || (kind === 'https' ? '443' : '')
  const portNum = Number(rawPort)
  if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) return null

  const auth =
    url.username && url.password
      ? `${url.username}:${url.password}@`
      : url.username
        ? `${url.username}@`
        : ''
  return `${url.protocol}//${auth}${url.hostname}:${portNum}`
}

/** For saving user input: empty -> undefined, invalid -> throw (never store junk that later goes direct). */
export function requireValidProxyUrl(raw: string | undefined | null): string | undefined {
  if (!(raw ?? '').trim()) return undefined
  const url = normalizeProxyUrl(raw)
  if (!url) {
    throw new Error(
      'Invalid proxy URL: expected http://, https://, socks5://, or socks5h:// with host:port'
    )
  }
  return url
}

/** undici only understands `socks5://`; remote name resolution is handled by the proxy. */
export function undiciProxyUrl(normalizedUrl: string): string {
  return normalizedUrl.replace(/^socks5h:\/\//i, 'socks5://').replace(/^socks:\/\//i, 'socks5://')
}

/** For socks-proxy-agent: force `socks5h://` so DNS resolves remotely on the proxy (no local DNS leak). */
export function remoteDnsProxyUrl(normalizedUrl: string): string {
  return normalizedUrl.replace(/^socks5?:\/\//i, 'socks5h://')
}

function splitHostAndPort(
  hostPort: string,
  fallbackPort?: number
): { host: string; port: number; extraParts?: string[] } | null {
  const raw = hostPort.trim()
  if (!raw) return null

  if (raw.startsWith('[')) {
    const closeIdx = raw.indexOf(']')
    if (closeIdx <= 1) return null
    const host = raw.slice(0, closeIdx + 1)
    const rest = raw.slice(closeIdx + 1)
    if (!rest) {
      if (!fallbackPort) return null
      return { host, port: fallbackPort }
    }
    if (!rest.startsWith(':')) return null
    const afterColon = rest.slice(1).split(':')
    const port = Number(afterColon[0])
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null
    return {
      host,
      port,
      extraParts: afterColon.length > 1 ? afterColon.slice(1) : undefined
    }
  }

  const parts = raw.split(':')
  if (parts.length === 1) {
    if (!fallbackPort) return null
    const host = parts[0]!.trim()
    if (!host) return null
    return { host, port: fallbackPort }
  }

  const host = parts[0]!.trim()
  const port = Number(parts[1])
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return null
  return {
    host,
    port,
    extraParts: parts.length > 2 ? parts.slice(2) : undefined
  }
}

/**
 * Parse a single proxy line in common vendor formats:
 * - `https://user:pass@host:port`
 * - `socks5h://user:pass@host:port`
 * - `http://host:port`
 * - `user:pass@host:port`
 * - `host:port:user:pass`
 * - `host:port`
 */
export function parseProxyLine(
  line: string,
  defaultScheme: ProxyScheme = 'socks5h'
): ProxyCredentials | null {
  const trimmed = line.trim()
  if (!trimmed || trimmed.startsWith('#')) return null

  const schemeMatch = /^(https?|socks5h?|socks):\/\/(.+)$/i.exec(trimmed)
  if (schemeMatch) {
    const rawScheme = schemeMatch[1]!.toLowerCase()
    const scheme: ProxyScheme =
      rawScheme === 'https'
        ? 'https'
        : rawScheme === 'http'
          ? 'http'
          : rawScheme === 'socks5h'
            ? 'socks5h'
            : 'socks5'
    const rest = schemeMatch[2]!.replace(/[/?#].*$/, '')
    const atIdx = rest.lastIndexOf('@')
    const hostPortPart = atIdx >= 0 ? rest.slice(atIdx + 1) : rest
    const authPart = atIdx >= 0 ? rest.slice(0, atIdx) : ''
    const defaultPort = scheme === 'https' ? 443 : scheme === 'http' ? 80 : undefined
    const parsedHostPort = splitHostAndPort(hostPortPart, defaultPort)
    if (!parsedHostPort) return null

    let username: string | undefined
    let password: string | undefined
    if (authPart) {
      const cIdx = authPart.indexOf(':')
      if (cIdx >= 0) {
        username = safeDecodeURIComponent(authPart.slice(0, cIdx))
        password = safeDecodeURIComponent(authPart.slice(cIdx + 1))
      } else {
        username = safeDecodeURIComponent(authPart)
      }
    } else if (parsedHostPort.extraParts && parsedHostPort.extraParts.length > 0) {
      username = safeDecodeURIComponent(parsedHostPort.extraParts[0]?.trim() ?? '')
      password =
        parsedHostPort.extraParts.length > 1
          ? safeDecodeURIComponent(parsedHostPort.extraParts.slice(1).join(':'))
          : undefined
    }
    return {
      scheme,
      host: parsedHostPort.host,
      port: parsedHostPort.port,
      username: username || undefined,
      password: password || undefined
    }
  }

  if (trimmed.includes('@')) {
    const atIdx = trimmed.lastIndexOf('@')
    const authPart = trimmed.slice(0, atIdx)
    const hostPort = trimmed.slice(atIdx + 1)
    const parsedHostPort = splitHostAndPort(hostPort)
    if (!parsedHostPort) return null
    const cIdx = authPart.indexOf(':')
    const username =
      cIdx >= 0
        ? safeDecodeURIComponent(authPart.slice(0, cIdx)).trim()
        : safeDecodeURIComponent(authPart).trim()
    const password = cIdx >= 0 ? safeDecodeURIComponent(authPart.slice(cIdx + 1)) : undefined
    return {
      scheme: defaultScheme,
      host: parsedHostPort.host,
      port: parsedHostPort.port,
      username: username || undefined,
      password: password || undefined
    }
  }

  const parsedHostPort = splitHostAndPort(trimmed)
  if (parsedHostPort) {
    const username = parsedHostPort.extraParts?.[0]?.trim() || undefined
    const password =
      parsedHostPort.extraParts && parsedHostPort.extraParts.length > 1
        ? parsedHostPort.extraParts.slice(1).join(':')
        : undefined
    return {
      scheme: defaultScheme,
      host: parsedHostPort.host,
      port: parsedHostPort.port,
      username,
      password
    }
  }

  return null
}

/** Build a normalized proxy URL from decrypted credentials. */
export function buildProxyUrl(creds: ProxyCredentials): string {
  const auth =
    creds.username && creds.password
      ? `${encodeURIComponent(creds.username)}:${encodeURIComponent(creds.password)}@`
      : creds.username
        ? `${encodeURIComponent(creds.username)}@`
        : ''
  const host = formatHostForUrl(creds.host)
  return `${creds.scheme}://${auth}${host}:${creds.port}`
}

/** Build a canonical deduplication identity for a proxy endpoint (excluding password). */
export function proxyEndpointIdentity(
  creds: Pick<ProxyCredentials, 'scheme' | 'host' | 'port' | 'username'>
): string {
  const host = unbracketProxyHost(creds.host.trim().toLowerCase())
  return JSON.stringify([creds.scheme, host, creds.port, creds.username?.trim() ?? ''])
}

/**
 * Returns true when `raw` targets a local loopback proxy listener
 * (`127.0.0.0/8`, `localhost`, or `::1`, e.g. Clash / Mihomo / v2rayN).
 */
export function isLoopbackProxyUrl(raw: string | undefined | null): boolean {
  const trimmed = raw?.trim()
  if (!trimmed) return false
  const normalized = normalizeProxyUrl(trimmed) ?? trimmed
  try {
    const parsed = new URL(normalized)
    const host = unbracketProxyHost(parsed.hostname).toLowerCase()
    return host === 'localhost' || host === '::1' || host === '127.0.0.1' || host.startsWith('127.')
  } catch {
    return false
  }
}

/**
 * Return a credential-free display endpoint (`scheme://host:port`) for logging and UI badges.
 */
export function sanitizeProxyEndpoint(raw: string | undefined | null): string | undefined {
  const normalized = normalizeProxyUrl(raw)
  if (!normalized) return undefined
  try {
    const parsed = new URL(normalized)
    return `${parsed.protocol}//${parsed.hostname}:${parsed.port || (parsed.protocol === 'https:' ? '443' : '80')}`
  } catch {
    return undefined
  }
}

/**
 * Determine whether `relayProxyUrl` should be skipped for `upstreamProxyUrl`
 * (e.g., when upstream is already a loopback proxy or identical to the relay itself).
 */
export function resolveChainedRelayUrl(
  upstreamProxyUrl: string | undefined | null,
  relayProxyUrl: string | undefined | null
): string | undefined {
  const normalizedRelay = normalizeProxyUrl(relayProxyUrl)
  if (!normalizedRelay) return undefined
  const normalizedUpstream = normalizeProxyUrl(upstreamProxyUrl)
  if (!normalizedUpstream) return undefined
  if (isLoopbackProxyUrl(normalizedUpstream)) return undefined
  if (normalizedUpstream === normalizedRelay) return undefined
  return normalizedRelay
}
