/**
 * URL safety and confinement predicates for isolated account partitions.
 *
 * Responsibility: classify loopback port-scan probes, Google OAuth URLs, confined popup URLs, and safe external links
 * Features: localhost port-scan shield, OAuth popup confinement
 * Depends on: siteProviders
 */

import { getSiteProviderSpec } from '@shared/siteProviders'
import type { AccountProvider } from '@shared/types'

export interface BeforeRequestDetailsLike {
  url: string
  resourceType?: string
  referrer?: string
  frame?: { url?: string } | null
  webContents?: { getURL?: () => string }
}

const GOOGLE_AUTH_EXACT_HOSTS = new Set([
  'accounts.google.com',
  'accounts.youtube.com',
  'myaccount.google.com',
  'oauth2.googleapis.com'
])

const COMMON_OAUTH_DOMAIN_SUFFIXES = [
  'accounts.google.com',
  'accounts.youtube.com',
  'myaccount.google.com',
  'appleid.apple.com',
  'idmsa.apple.com',
  'github.com',
  'login.microsoftonline.com'
] as const

const OAUTH_SUBDOMAIN_PREFIXES = ['auth.', 'login.', 'oauth.', 'sso.', 'id.', 'accounts.'] as const
const LOOPBACK_PROBED_PROTOCOLS = new Set(['http:', 'https:', 'ws:', 'wss:', 'ftp:'])
const LOOPBACK_LITERAL_HOSTS = new Set([
  'localhost',
  '0.0.0.0',
  '::',
  '::1',
  '::ffff:0:0',
  '::ffff:0.0.0.0'
])
const LOOPBACK_IPV4_RE =
  /^127\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)$/
const LOOPBACK_MAPPED_V6_RE = /^::ffff:(?:7f[0-9a-f]{2}:[0-9a-f]{1,4}|127\.)/

function isLoopbackHostString(host: string): boolean {
  if (!host) return false
  if (LOOPBACK_LITERAL_HOSTS.has(host) || host.endsWith('.localhost')) return true
  return LOOPBACK_IPV4_RE.test(host) || LOOPBACK_MAPPED_V6_RE.test(host)
}

/**
 * Detect whether a URL targets a local loopback / unspecified host (`127.0.0.0/8`,
 * `localhost`, `*.localhost`, `[::1]`, `[::]`, `0.0.0.0`, or IPv4-mapped IPv6 loopback).
 *
 * Used to block browser-based localhost port scanning (e.g. probing Clash/mihomo/CDP ports)
 * without interfering with Chromium's session-level `setProxy` loopback tunnel.
 */
export function isLoopbackHostUrl(rawUrl: string): boolean {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    return false
  }
  if (!LOOPBACK_PROBED_PROTOCOLS.has(parsed.protocol)) return false
  const rawHost = parsed.hostname.toLowerCase().replace(/\.$/, '')
  const host = rawHost.startsWith('[') && rawHost.endsWith(']') ? rawHost.slice(1, -1) : rawHost
  return isLoopbackHostString(host)
}

function getEffectivePort(parsed: URL): string {
  if (parsed.port) return parsed.port
  if (parsed.protocol === 'https:' || parsed.protocol === 'wss:') return '443'
  if (parsed.protocol === 'http:' || parsed.protocol === 'ws:') return '80'
  if (parsed.protocol === 'ftp:') return '21'
  return ''
}

function extractLoopbackEndpointKey(rawUrl: string): string | null {
  if (!isLoopbackHostUrl(rawUrl)) return null
  try {
    const parsed = new URL(rawUrl)
    const host = parsed.hostname.toLowerCase().replace(/\.$/, '')
    return `${host}:${getEffectivePort(parsed)}`
  } catch {
    return null
  }
}

function readRequesterUrlSafely(details: BeforeRequestDetailsLike): string {
  try {
    if (details.frame && typeof details.frame.url === 'string' && details.frame.url.trim()) {
      return details.frame.url.trim()
    }
  } catch {
    // Ignore disposed WebFrameMain access.
  }
  try {
    const wcUrl = details.webContents?.getURL?.()
    if (typeof wcUrl === 'string' && wcUrl.trim()) {
      return wcUrl.trim()
    }
  } catch {
    // Ignore destroyed WebContents access.
  }
  return typeof details.referrer === 'string' ? details.referrer.trim() : ''
}

export interface LoopbackProbeOptions {
  isPopup?: boolean
}

/**
 * Decide whether an outgoing request is a localhost/loopback port-scan probe that must be cancelled.
 */
export function shouldBlockLoopbackProbe(
  details: BeforeRequestDetailsLike,
  options?: LoopbackProbeOptions
): boolean {
  const targetEndpoint = extractLoopbackEndpointKey(details.url)
  if (!targetEndpoint) return false
  // Popups only host platform/OAuth login; never let `about:blank` popups pivot to loopback.
  if (options?.isPopup) return true

  const requesterUrl = readRequesterUrlSafely(details)
  const referrerUrl = typeof details.referrer === 'string' ? details.referrer.trim() : ''

  if (details.resourceType === 'mainFrame') {
    if (referrerUrl) {
      const refEndpoint = extractLoopbackEndpointKey(referrerUrl)
      if (refEndpoint !== targetEndpoint) return true
    }
    if (!requesterUrl || requesterUrl === 'about:blank') return false
    return extractLoopbackEndpointKey(requesterUrl) !== targetEndpoint
  }

  if (!requesterUrl) return true
  return extractLoopbackEndpointKey(requesterUrl) !== targetEndpoint
}

export function isGoogleAuthUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl)
    const host = parsed.hostname.toLowerCase()
    if (GOOGLE_AUTH_EXACT_HOSTS.has(host)) return true
    if (host === 'google.com' || host.endsWith('.google.com')) {
      const path = parsed.pathname.toLowerCase()
      return (
        path.startsWith('/signin') || path.startsWith('/o/oauth') || path.startsWith('/accounts')
      )
    }
    return false
  } catch {
    return false
  }
}

function matchesAnyDomainSuffix(host: string, suffixes: readonly string[]): boolean {
  return suffixes.some((suffix) => host === suffix || host.endsWith(`.${suffix}`))
}

/**
 * Determine whether a popup URL belongs to the account's target platform (`muse`, `hark`, `heymomo`)
 * or a common OAuth identity provider that MUST stay confined inside the account's isolated
 * partition, proxy bridge, and fingerprint.
 */
export function isConfinedPopupUrl(rawUrl: string, provider: AccountProvider = 'muse'): boolean {
  const trimmed = rawUrl.trim()
  if (!trimmed || trimmed === 'about:blank') return true

  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return false
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false
  // `auth.localhost` would match the `auth.` prefix below but points at this machine.
  if (isLoopbackHostUrl(trimmed)) return false

  const host = parsed.hostname.toLowerCase()
  if (GOOGLE_AUTH_EXACT_HOSTS.has(host)) return true
  if (matchesAnyDomainSuffix(host, getSiteProviderSpec(provider).confinedDomainSuffixes)) {
    return true
  }
  if (matchesAnyDomainSuffix(host, COMMON_OAUTH_DOMAIN_SUFFIXES)) return true
  return OAUTH_SUBDOMAIN_PREFIXES.some((prefix) => host.startsWith(prefix))
}

export function isSafeExternalHttpUrl(rawUrl: string): boolean {
  if (isLoopbackHostUrl(rawUrl)) return false
  try {
    const parsed = new URL(rawUrl)
    return parsed.protocol === 'https:' || parsed.protocol === 'http:'
  } catch {
    return false
  }
}
