/**
 * OAuth User-Agent / Client-Hints guard and strict popup confinement.
 *
 * Adapted from BotArk's `googleOAuthUaGuard.ts` with unified per-partition
 * `onBeforeSendHeaders` rewriting (avoiding Electron's single-listener overwrite pitfall)
 * and strict popup confinement keeping `muse.ai` & OAuth flows inside the account's
 * exact isolated partition, proxy bridge, and User-Agent.
 */

import { shell } from 'electron'
import { DEFAULT_CHROME_MAJOR, DEFAULT_CHROME_VERSION } from '@shared/deviceProfiles'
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

export interface SessionHeaderGuardTarget {
  webRequest: {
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
 * Install a single unified `onBeforeSendHeaders` listener on the account's partition session.
 *
 * Ensures:
 * - Zero `Electron` brand leakage in `User-Agent` or `Sec-CH-UA*` headers (including Google OAuth).
 * - Consistent `Accept-Language` and Client Hints aligned with the frozen `FingerprintProfile`.
 */
export function installSessionHeaderGuard(
  ses: SessionHeaderGuardTarget,
  fingerprint: FingerprintProfile
): void {
  const ua = normalizeChromeUserAgent(fingerprint.userAgent)
  const meta = fingerprint.userAgentMetadata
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
    attachOAuthPopupGuard(childContents, options)
    void applyFingerprintViaCdp(childContents, options.fingerprint)
  })
}
