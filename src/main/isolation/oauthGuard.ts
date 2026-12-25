/**
 * OAuth User-Agent / Client-Hints guard and strict popup confinement.
 *
 * Adapted from BotArk's `googleOAuthUaGuard.ts` with unified per-partition
 * `onBeforeSendHeaders` rewriting (avoiding Electron's single-listener overwrite pitfall)
 * and strict popup confinement keeping `muse.ai` & OAuth flows inside the account's
 * exact isolated partition, proxy bridge, and User-Agent.
 */

import { shell } from 'electron'
import {
  DEFAULT_CHROME_MAJOR,
  DEFAULT_CHROME_VERSION,
  clampRealChromeDeviceMemory
} from '@shared/deviceProfiles'
import type { FingerprintProfile, UserAgentBrand } from '@shared/types'
import { applyFingerprintViaCdp, type DebuggerHost } from './fingerprintProfile'

const GOOGLE_AUTH_EXACT_HOSTS = new Set([
  'accounts.google.com',
  'accounts.youtube.com',
  'myaccount.google.com',
  'oauth2.googleapis.com'
])

const OAUTH_AND_MUSE_DOMAIN_SUFFIXES = [
  'muse.ai',
  'accounts.google.com',
  'accounts.youtube.com',
  'myaccount.google.com',
  'meta.com',
  'facebook.com',
  'fbcdn.net',
  'appleid.apple.com',
  'github.com',
  'login.microsoftonline.com'
] as const

const OAUTH_SUBDOMAIN_PREFIXES = ['auth.', 'login.', 'oauth.', 'sso.', 'id.', 'accounts.'] as const

const LOOPBACK_PROBED_PROTOCOLS = new Set(['http:', 'https:', 'ws:', 'wss:', 'ftp:'])

export interface BeforeRequestDetailsLike {
  url: string
  resourceType?: string
  referrer?: string
  frame?: { url?: string } | null
  webContents?: { getURL?: () => string }
}

export interface SessionHeaderGuardTarget {
  webRequest: {
    onBeforeRequest?(
      listener:
        | ((
            details: BeforeRequestDetailsLike,
            callback: (response: { cancel?: boolean }) => void
          ) => void)
        | null
    ): void
    onBeforeSendHeaders(
      listener:
        | ((
            details: { url: string; requestHeaders: Record<string, string> },
            callback: (response: { requestHeaders?: Record<string, string> }) => void
          ) => void)
        | null
    ): void
  }
  setUserAgent?(userAgent: string, acceptLanguages?: string): void
}

export interface WindowOpenHandlerResult {
  action: 'allow' | 'deny'
  overrideBrowserWindowOptions?: Record<string, unknown>
}

export interface PopupGuardWebContentsLike extends DebuggerHost {
  setWindowOpenHandler(
    handler: (details: { url: string; frameName?: string; disposition?: string }) => WindowOpenHandlerResult
  ): void
  on(event: string, listener: (...args: unknown[]) => void): void
  setUserAgent?(userAgent: string): void
  setWebRTCIPHandlingPolicy?(policy: string): void
}

export interface OAuthPopupGuardOptions {
  partition: string
  fingerprint: FingerprintProfile
  /** Injectable external opener (defaults to Electron `shell.openExternal`). */
  openExternal?: (url: string) => void | Promise<void>
}

export function normalizeChromeUserAgent(userAgent: string): string {
  const cleaned = userAgent
    .replace(/\s+Electron\/[\d.]+/gi, '')
    .replace(/\s+MuseIsle\/[\d.]+/gi, '')
    .replace(/\s{2,}/g, ' ')
    .trim()
  if (cleaned) return cleaned
  return `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${DEFAULT_CHROME_VERSION} Safari/537.36`
}

export function formatBrandListHeader(brands: readonly UserAgentBrand[]): string {
  return brands.map((b) => `"${b.brand}";v="${b.version}"`).join(', ')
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
  if (!LOOPBACK_PROBED_PROTOCOLS.has(parsed.protocol)) {
    return false
  }
  const rawHost = parsed.hostname.toLowerCase().replace(/\.$/, '')
  const host = rawHost.startsWith('[') && rawHost.endsWith(']') ? rawHost.slice(1, -1) : rawHost
  if (!host) return false
  if (host === 'localhost' || host.endsWith('.localhost')) return true
  if (host === '0.0.0.0' || host === '::' || host === '::1') return true
  if (host === '::ffff:0:0' || host === '::ffff:0.0.0.0') return true
  if (
    /^127\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)$/.test(
      host
    )
  ) {
    return true
  }
  if (/^::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}$/.test(host) || /^::ffff:127\./.test(host)) {
    return true
  }
  return false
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

/**
 * Decide whether an outgoing request is a localhost/loopback port-scan probe that must be cancelled.
 *
 * - Remote pages (`https://muse.ai`, etc.) are NEVER allowed to hit loopback URLs.
 * - Cross-port loopback probes (`127.0.0.1:A` -> `127.0.0.1:B` or `localhost:A`) are blocked.
 * - Explicit same-port loopback pages (e.g. local diagnostic harnesses) remain functional.
 */
export function shouldBlockLoopbackProbe(details: BeforeRequestDetailsLike): boolean {
  const targetEndpoint = extractLoopbackEndpointKey(details.url)
  if (!targetEndpoint) return false

  const requesterUrl = readRequesterUrlSafely(details)
  const referrerUrl = typeof details.referrer === 'string' ? details.referrer.trim() : ''

  if (details.resourceType === 'mainFrame') {
    if (referrerUrl) {
      const refEndpoint = extractLoopbackEndpointKey(referrerUrl)
      if (refEndpoint !== targetEndpoint) return true
    }
    if (!requesterUrl || requesterUrl === 'about:blank') {
      return false
    }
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
      return path.startsWith('/signin') || path.startsWith('/o/oauth') || path.startsWith('/accounts')
    }
    return false
  } catch {
    return false
  }
}

/**
 * Determine whether a popup URL belongs to Muse or an OAuth identity provider
 * that MUST stay confined inside the account's isolated partition & proxy bridge.
 */
export function isConfinedAuthOrMuseUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim()
  if (!trimmed || trimmed === 'about:blank') return true

  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return false
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return false
  }

  const host = parsed.hostname.toLowerCase()
  if (GOOGLE_AUTH_EXACT_HOSTS.has(host)) return true

  for (const suffix of OAUTH_AND_MUSE_DOMAIN_SUFFIXES) {
    if (host === suffix || host.endsWith(`.${suffix}`)) {
      return true
    }
  }

  for (const prefix of OAUTH_SUBDOMAIN_PREFIXES) {
    if (host.startsWith(prefix)) {
      return true
    }
  }

  return false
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

function setHeaderCaseInsensitive(
  headers: Record<string, string>,
  name: string,
  value: string
): void {
  const targetLower = name.toLowerCase()
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === targetLower && key !== name) {
      delete headers[key]
    }
  }
  headers[name] = value
}

/**
 * Install unified per-partition network guards (`onBeforeRequest` + `onBeforeSendHeaders`).
 *
 * Ensures:
 * - Remote / cross-port localhost port-scan probes (`127.0.0.1`, `localhost`, `[::1]`, `0.0.0.0`)
 *   are cancelled before hitting local Clash/mihomo/bridge/CDP ports.
 * - Zero `Electron` brand leakage in `User-Agent` or `Sec-CH-UA*` headers (including Google OAuth).
 * - Consistent `Accept-Language`, Client Hints, and `Device-Memory` / `Sec-CH-Device-Memory`
 *   aligned with the frozen `FingerprintProfile`.
 */
export function installSessionHeaderGuard(
  ses: SessionHeaderGuardTarget,
  fingerprint: FingerprintProfile
): void {
  const ua = normalizeChromeUserAgent(fingerprint.userAgent)
  const meta = fingerprint.userAgentMetadata
  const deviceMemoryHeader = String(clampRealChromeDeviceMemory(fingerprint.deviceMemory))
  const brandsHeader =
    meta.brands.length > 0
      ? formatBrandListHeader(meta.brands)
      : `"Chromium";v="${DEFAULT_CHROME_MAJOR}", "Google Chrome";v="${DEFAULT_CHROME_MAJOR}", "Not:A-Brand";v="24"`
  const notABrandFullVersion = ['24', '0', '0', '0'].join('.')
  const fullVersionHeader =
    meta.fullVersionList && meta.fullVersionList.length > 0
      ? formatBrandListHeader(meta.fullVersionList)
      : `"Chromium";v="${DEFAULT_CHROME_VERSION}", "Google Chrome";v="${DEFAULT_CHROME_VERSION}", "Not:A-Brand";v="${notABrandFullVersion}"`

  ses.setUserAgent?.(ua, fingerprint.acceptLanguage)

  ses.webRequest.onBeforeRequest?.((details, callback) => {
    if (shouldBlockLoopbackProbe(details)) {
      callback({ cancel: true })
      return
    }
    callback({})
  })

  ses.webRequest.onBeforeSendHeaders((details, callback) => {
    const headers: Record<string, string> = { ...details.requestHeaders }

    setHeaderCaseInsensitive(headers, 'User-Agent', ua)
    setHeaderCaseInsensitive(headers, 'Accept-Language', fingerprint.acceptLanguage)
    setHeaderCaseInsensitive(headers, 'Sec-CH-UA', brandsHeader)
    setHeaderCaseInsensitive(headers, 'Sec-CH-UA-Mobile', meta.mobile ? '?1' : '?0')
    setHeaderCaseInsensitive(headers, 'Sec-CH-UA-Platform', `"${meta.platform}"`)

    // Rewrite any high-entropy Client Hints requested by the site (or inject full set on Google OAuth).
    const lowerHeaderKeys = new Set(Object.keys(headers).map((k) => k.toLowerCase()))
    const isGoogleAuth = isGoogleAuthUrl(details.url)
    if (isGoogleAuth || lowerHeaderKeys.has('sec-ch-ua-full-version-list')) {
      setHeaderCaseInsensitive(headers, 'Sec-CH-UA-Full-Version-List', fullVersionHeader)
    }
    if (isGoogleAuth || lowerHeaderKeys.has('sec-ch-ua-arch')) {
      setHeaderCaseInsensitive(headers, 'Sec-CH-UA-Arch', `"${meta.architecture}"`)
    }
    if (isGoogleAuth || lowerHeaderKeys.has('sec-ch-ua-bitness')) {
      setHeaderCaseInsensitive(headers, 'Sec-CH-UA-Bitness', `"${meta.bitness ?? '64'}"`)
    }
    if (isGoogleAuth || lowerHeaderKeys.has('sec-ch-ua-platform-version')) {
      setHeaderCaseInsensitive(headers, 'Sec-CH-UA-Platform-Version', `"${meta.platformVersion}"`)
    }
    if (lowerHeaderKeys.has('sec-ch-ua-model')) {
      setHeaderCaseInsensitive(headers, 'Sec-CH-UA-Model', `"${meta.model ?? ''}"`)
    }
    if (lowerHeaderKeys.has('sec-ch-ua-wow64')) {
      setHeaderCaseInsensitive(headers, 'Sec-CH-UA-WoW64', meta.wow64 ? '?1' : '?0')
    }
    if (lowerHeaderKeys.has('sec-ch-device-memory')) {
      setHeaderCaseInsensitive(headers, 'Sec-CH-Device-Memory', deviceMemoryHeader)
    }
    if (lowerHeaderKeys.has('device-memory')) {
      setHeaderCaseInsensitive(headers, 'Device-Memory', deviceMemoryHeader)
    }

    callback({ requestHeaders: headers })
  })
}

/**
 * Evaluate a `setWindowOpenHandler` decision for an isolated Muse account view.
 * Exported as a pure-ish helper for direct unit testing.
 */
export function evaluatePopupOpenRequest(
  url: string,
  options: OAuthPopupGuardOptions
): WindowOpenHandlerResult {
  if (isConfinedAuthOrMuseUrl(url)) {
    return {
      action: 'allow',
      overrideBrowserWindowOptions: {
        width: 540,
        height: 700,
        autoHideMenuBar: true,
        webPreferences: {
          partition: options.partition,
          contextIsolation: true,
          nodeIntegration: false,
          sandbox: true,
          // NEVER attach museTeamPreload to OAuth popups (neither team nor standalone).
          preload: undefined
        }
      }
    }
  }

  if (isSafeExternalHttpUrl(url)) {
    const opener = options.openExternal ?? ((targetUrl: string) => shell.openExternal(targetUrl))
    try {
      const maybePromise = opener(url)
      if (maybePromise && typeof (maybePromise as Promise<void>).catch === 'function') {
        ;(maybePromise as Promise<void>).catch(() => undefined)
      }
    } catch {
      // Ignore shell.openExternal errors on restricted hosts.
    }
  }

  return { action: 'deny' }
}

/**
 * Attach strict OAuth popup confinement and recursive UA/fingerprint inheritance to a WebContents.
 */
export function attachOAuthPopupGuard(
  webContents: PopupGuardWebContentsLike,
  options: OAuthPopupGuardOptions
): void {
  const ua = normalizeChromeUserAgent(options.fingerprint.userAgent)
  webContents.setUserAgent?.(ua)

  webContents.setWindowOpenHandler((details) => evaluatePopupOpenRequest(details.url, options))

  webContents.on('did-create-window', (childWindow: unknown) => {
    const win = childWindow as { webContents?: PopupGuardWebContentsLike } | null
    const childContents = win?.webContents
    if (!childContents) return

    childContents.setUserAgent?.(ua)
    childContents.setWebRTCIPHandlingPolicy?.('disable_non_proxied_udp')
    attachOAuthPopupGuard(childContents, options)
    void applyFingerprintViaCdp(childContents, options.fingerprint)
  })
}
