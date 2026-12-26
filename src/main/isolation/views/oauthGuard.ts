/**
 * OAuth User-Agent / Client-Hints guard, loopback port-scan shield, and strict popup confinement.
 *
 * Adapted from BotArk's `googleOAuthUaGuard.ts` with unified per-partition
 * `onBeforeSendHeaders` rewriting (avoiding Electron's single-listener overwrite pitfall)
 * and strict popup confinement keeping platform & OAuth flows inside the account's
 * exact isolated partition, proxy bridge, and User-Agent.
 *
 * Responsibility: rewrite UA/Client-Hints headers, attach session guards, confine OAuth popups, and gate external links
 * Features: OAuth popup isolation, localhost port-scan shield, Client Hints consistency
 * Depends on: electron, deviceProfiles, fingerprintProfile, permissionGuard, urlConfinement
 */

import { BrowserWindow, clipboard, dialog, shell } from 'electron'
import {
  DEFAULT_CHROME_VERSION,
  buildChromeUserAgentBrands,
  clampRealChromeDeviceMemory
} from '@shared/deviceProfiles'
import type { AccountProvider, FingerprintProfile, UserAgentBrand } from '@shared/types'
import { applyFingerprintViaCdp, type DebuggerHost } from './fingerprintProfile'
import {
  ALLOWED_ACCOUNT_WEB_PERMISSIONS,
  installSessionPermissionGuard,
  isAllowedAccountWebPermission,
  isTrackedPopupWebContents,
  markPopupWebContents,
  type MicrophonePromptContext,
  type PermissionCheckDetailsLike,
  type PermissionRequestDetailsLike,
  type SessionPermissionGuardOptions,
  type SessionPermissionTarget
} from './permissionGuard'
import {
  isConfinedPopupUrl,
  isGoogleAuthUrl,
  isLoopbackHostUrl,
  isSafeExternalHttpUrl,
  shouldBlockLoopbackProbe,
  type BeforeRequestDetailsLike,
  type LoopbackProbeOptions
} from './urlConfinement'

export {
  ALLOWED_ACCOUNT_WEB_PERMISSIONS,
  installSessionPermissionGuard,
  isAllowedAccountWebPermission,
  isConfinedPopupUrl,
  isGoogleAuthUrl,
  isLoopbackHostUrl,
  isSafeExternalHttpUrl,
  shouldBlockLoopbackProbe,
  type BeforeRequestDetailsLike,
  type LoopbackProbeOptions,
  type MicrophonePromptContext,
  type PermissionCheckDetailsLike,
  type PermissionRequestDetailsLike,
  type SessionPermissionGuardOptions
}

const EXTERNAL_OPEN_COOLDOWN_MS = 1_500
const EXTERNAL_DISPLAY_URL_MAX_LEN = 260
const POPUP_DEFAULT_WIDTH = 540
const POPUP_DEFAULT_HEIGHT = 700

export interface SessionHeaderGuardTarget extends SessionPermissionTarget {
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
    handler: (details: {
      url: string
      frameName?: string
      disposition?: string
    }) => WindowOpenHandlerResult
  ): void
  on(event: string, listener: (...args: unknown[]) => void): void
  setUserAgent?(userAgent: string): void
  setWebRTCIPHandlingPolicy?(policy: string): void
}

export interface OAuthPopupGuardOptions {
  partition: string
  provider?: AccountProvider
  fingerprint: FingerprintProfile
  /** Optional dynamic getter so popups opened after geo/fingerprint updates receive the latest profile. */
  getFingerprint?: () => FingerprintProfile
  /** Injectable external opener (defaults to Electron `shell.openExternal`). */
  openExternal?: (url: string) => void | Promise<void>
  /**
   * Injectable confirmation prompt before launching an external URL in the host browser.
   * Defaults to a rate-limited native Electron warning dialog explaining the real-IP risk.
   */
  confirmExternalOpen?: (url: string) => boolean | Promise<boolean>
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

interface PreparedHeaderSet {
  ua: string
  acceptLanguage: string
  brandsHeader: string
  fullVersionHeader: string
  deviceMemoryHeader: string
  meta: FingerprintProfile['userAgentMetadata']
}

function rewriteRequestHeaders(
  url: string,
  requestHeaders: Record<string, string>,
  prepared: PreparedHeaderSet
): Record<string, string> {
  const headers: Record<string, string> = { ...requestHeaders }
  const { meta } = prepared

  setHeaderCaseInsensitive(headers, 'User-Agent', prepared.ua)
  setHeaderCaseInsensitive(headers, 'Accept-Language', prepared.acceptLanguage)
  setHeaderCaseInsensitive(headers, 'Sec-CH-UA', prepared.brandsHeader)
  setHeaderCaseInsensitive(headers, 'Sec-CH-UA-Mobile', meta.mobile ? '?1' : '?0')
  setHeaderCaseInsensitive(headers, 'Sec-CH-UA-Platform', `"${meta.platform}"`)

  const lowerKeys = new Set(Object.keys(headers).map((k) => k.toLowerCase()))
  const isGoogleAuth = isGoogleAuthUrl(url)

  const highEntropyPairs: ReadonlyArray<[string, string, boolean]> = [
    ['Sec-CH-UA-Full-Version-List', prepared.fullVersionHeader, isGoogleAuth],
    ['Sec-CH-UA-Arch', `"${meta.architecture}"`, isGoogleAuth],
    ['Sec-CH-UA-Bitness', `"${meta.bitness ?? '64'}"`, isGoogleAuth],
    ['Sec-CH-UA-Platform-Version', `"${meta.platformVersion}"`, isGoogleAuth],
    ['Sec-CH-UA-Model', `"${meta.model ?? ''}"`, false],
    ['Sec-CH-UA-WoW64', meta.wow64 ? '?1' : '?0', false],
    ['Sec-CH-Device-Memory', prepared.deviceMemoryHeader, false],
    ['Device-Memory', prepared.deviceMemoryHeader, false]
  ]
  for (const [name, value, forceOnGoogleAuth] of highEntropyPairs) {
    if (forceOnGoogleAuth || lowerKeys.has(name.toLowerCase())) {
      setHeaderCaseInsensitive(headers, name, value)
    }
  }
  return headers
}

/**
 * Install unified per-partition network & permission guards (`permissions` + `onBeforeRequest` + `onBeforeSendHeaders`).
 */
export function installSessionHeaderGuard(
  ses: SessionHeaderGuardTarget,
  fingerprint: FingerprintProfile,
  permissionOptions?: SessionPermissionGuardOptions
): void {
  installSessionPermissionGuard(ses, permissionOptions)

  const ua = normalizeChromeUserAgent(fingerprint.userAgent)
  const meta = fingerprint.userAgentMetadata
  const fallbackBrandLists = buildChromeUserAgentBrands(DEFAULT_CHROME_VERSION)
  const prepared: PreparedHeaderSet = {
    ua,
    acceptLanguage: fingerprint.acceptLanguage,
    brandsHeader: formatBrandListHeader(
      meta.brands.length > 0 ? meta.brands : fallbackBrandLists.brands
    ),
    fullVersionHeader: formatBrandListHeader(
      meta.fullVersionList && meta.fullVersionList.length > 0
        ? meta.fullVersionList
        : fallbackBrandLists.fullVersionList
    ),
    deviceMemoryHeader: String(clampRealChromeDeviceMemory(fingerprint.deviceMemory)),
    meta
  }

  ses.setUserAgent?.(ua, fingerprint.acceptLanguage)

  ses.webRequest.onBeforeRequest?.((details, callback) => {
    const isPopup = isTrackedPopupWebContents(details.webContents)
    callback(shouldBlockLoopbackProbe(details, { isPopup }) ? { cancel: true } : {})
  })

  ses.webRequest.onBeforeSendHeaders((details, callback) => {
    callback({
      requestHeaders: rewriteRequestHeaders(details.url, details.requestHeaders, prepared)
    })
  })
}

let externalConfirmDialogInFlight = false
let lastExternalConfirmEndedAt = 0

function resolveFocusedParentWindow(): BrowserWindow | undefined {
  if (typeof BrowserWindow?.getFocusedWindow !== 'function') return undefined
  return BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows?.()?.[0]
}

function copyUrlToClipboardSafely(url: string): void {
  try {
    void Promise.resolve(clipboard?.writeText?.(url)).catch(() => undefined)
  } catch {
    // Ignore clipboard errors in headless environments.
  }
}

async function promptConfirmExternalOpen(url: string): Promise<boolean> {
  // Prevent a hostile page from spamming modal dialogs or chaining silent external launches.
  const now = Date.now()
  if (
    externalConfirmDialogInFlight ||
    now - lastExternalConfirmEndedAt < EXTERNAL_OPEN_COOLDOWN_MS
  ) {
    return false
  }
  if (!dialog || typeof dialog.showMessageBox !== 'function') return false

  externalConfirmDialogInFlight = true
  try {
    const displayUrl =
      url.length > EXTERNAL_DISPLAY_URL_MAX_LEN
        ? `${url.slice(0, EXTERNAL_DISPLAY_URL_MAX_LEN - 3)}...`
        : url
    const parentWindow = resolveFocusedParentWindow()
    const dialogOptions = {
      type: 'warning' as const,
      title: '在系统默认浏览器中打开外部链接？',
      message: '隔离账号页面请求在系统默认浏览器中打开外部链接',
      detail: `目标链接：\n${displayUrl}\n\n注意：系统默认浏览器不走当前账号的代理池与指纹隔离，直接打开可能会暴露你的本机真实 IP 或关联账号。`,
      buttons: ['取消', '仅复制链接', '仍在系统浏览器打开'],
      defaultId: 0,
      cancelId: 0,
      noLink: true
    }
    const res = parentWindow
      ? await dialog.showMessageBox(parentWindow, dialogOptions)
      : await dialog.showMessageBox(dialogOptions)

    if (res.response === 1) {
      copyUrlToClipboardSafely(url)
      return false
    }
    return res.response === 2
  } catch {
    return false
  } finally {
    externalConfirmDialogInFlight = false
    lastExternalConfirmEndedAt = Date.now()
  }
}

function invokeExternalOpenerSafely(
  opener: (targetUrl: string) => void | Promise<void>,
  url: string
): void {
  try {
    const maybePromise = opener(url)
    if (maybePromise && typeof (maybePromise as Promise<void>).catch === 'function') {
      void (maybePromise as Promise<void>).catch(() => undefined)
    }
  } catch {
    // Ignore shell.openExternal errors on restricted hosts.
  }
}

/**
 * Evaluate a `setWindowOpenHandler` decision for an isolated account view.
 */
export function evaluatePopupOpenRequest(
  url: string,
  options: OAuthPopupGuardOptions
): WindowOpenHandlerResult {
  if (isConfinedPopupUrl(url, options.provider)) {
    return {
      action: 'allow',
      overrideBrowserWindowOptions: {
        width: POPUP_DEFAULT_WIDTH,
        height: POPUP_DEFAULT_HEIGHT,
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
    const confirmer = options.confirmExternalOpen ?? promptConfirmExternalOpen
    try {
      const decision = confirmer(url)
      if (decision === true) {
        invokeExternalOpenerSafely(opener, url)
      } else if (decision && typeof (decision as Promise<boolean>).then === 'function') {
        void (decision as Promise<boolean>)
          .then((approved) => {
            if (approved) invokeExternalOpenerSafely(opener, url)
          })
          .catch(() => undefined)
      }
    } catch {
      // Fail closed: never launch host browser if confirmation fails.
    }
  }

  return { action: 'deny' }
}

function blockLoopbackNavigation(event: unknown, url: unknown): void {
  if (typeof url !== 'string' || !isLoopbackHostUrl(url)) return
  const navEvent = event as { preventDefault?: () => void } | null
  navEvent?.preventDefault?.()
}

/**
 * Attach strict OAuth popup confinement and recursive UA/fingerprint inheritance to a WebContents.
 */
export function attachOAuthPopupGuard(
  webContents: PopupGuardWebContentsLike,
  options: OAuthPopupGuardOptions
): void {
  const resolveFingerprint = (): FingerprintProfile =>
    options.getFingerprint?.() ?? options.fingerprint
  webContents.setUserAgent?.(normalizeChromeUserAgent(resolveFingerprint().userAgent))

  webContents.setWindowOpenHandler((details) =>
    evaluatePopupOpenRequest(details.url, {
      ...options,
      fingerprint: resolveFingerprint()
    })
  )

  webContents.on('did-create-window', (childWindow: unknown) => {
    const win = childWindow as { webContents?: PopupGuardWebContentsLike } | null
    const childContents = win?.webContents
    if (!childContents) return

    markPopupWebContents(childContents)
    const fp = resolveFingerprint()
    childContents.setUserAgent?.(normalizeChromeUserAgent(fp.userAgent))
    childContents.setWebRTCIPHandlingPolicy?.('disable_non_proxied_udp')
    if (typeof childContents.on === 'function') {
      childContents.on('will-navigate', blockLoopbackNavigation)
      childContents.on('will-redirect', blockLoopbackNavigation)
    }
    attachOAuthPopupGuard(childContents, options)
    void applyFingerprintViaCdp(childContents, fp)
    if (typeof childContents.on === 'function') {
      childContents.on('devtools-closed', () => {
        if (!childContents.isDestroyed?.()) {
          void applyFingerprintViaCdp(childContents, resolveFingerprint())
        }
      })
    }
  })
}
