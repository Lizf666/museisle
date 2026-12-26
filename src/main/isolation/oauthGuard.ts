/**
 * OAuth User-Agent / Client-Hints guard and strict popup confinement.
 *
 * Adapted from BotArk's `googleOAuthUaGuard.ts` with unified per-partition
 * `onBeforeSendHeaders` rewriting (avoiding Electron's single-listener overwrite pitfall)
 * and strict popup confinement keeping `muse.ai` & OAuth flows inside the account's
 * exact isolated partition, proxy bridge, and User-Agent.
 */

import { BrowserWindow, clipboard, dialog, shell, systemPreferences } from 'electron'
import {
  DEFAULT_CHROME_VERSION,
  buildChromeUserAgentBrands,
  clampRealChromeDeviceMemory
} from '@shared/deviceProfiles'
import { getSiteProviderSpec, isPlatformOwnUrl } from '@shared/siteProviders'
import type {
  AccountProvider,
  FingerprintProfile,
  MicrophoneAccess,
  MuseAccount,
  UserAgentBrand
} from '@shared/types'
import { applyFingerprintViaCdp, type DebuggerHost } from './views/fingerprintProfile'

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

/**
 * Strict minimal allowlist for isolated account web views (Default-Deny for everything else).
 *
 * Permanently DENIED (never granted):
 * - `geolocation` (would expose real physical coordinates and break IP/geo isolation)
 * - `media` (camera/mic), `display-capture`, `speaker-selection`
 * - `clipboard-read`, `deprecated-sync-clipboard-read`
 * - `notifications`, `idle-detection`, `window-management`, `openExternal`, `fileSystem`
 * - `hid`, `serial`, `usb`, `midi`, `midiSysex`, `pointerLock`, `keyboardLock`, etc.
 */
export const ALLOWED_ACCOUNT_WEB_PERMISSIONS: ReadonlySet<string> = new Set([
  'fullscreen',
  'clipboard-sanitized-write',
  'mediaKeySystem'
])

export function isAllowedAccountWebPermission(permission: string): boolean {
  return ALLOWED_ACCOUNT_WEB_PERMISSIONS.has(permission)
}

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
  setPermissionCheckHandler?(
    handler:
      | ((wc: unknown, permission: string, requestingOrigin: string, details?: unknown) => boolean)
      | null
  ): void
  setPermissionRequestHandler?(
    handler:
      | ((
          wc: unknown,
          permission: string,
          callback: (allow: boolean) => void,
          details?: unknown
        ) => void)
      | null
  ): void
  setDevicePermissionHandler?(handler: ((details: unknown) => boolean) | null): void
  setDisplayMediaRequestHandler?(
    handler: ((request: unknown, callback: (streams: Record<string, never>) => void) => void) | null
  ): void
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
      return (
        path.startsWith('/signin') || path.startsWith('/o/oauth') || path.startsWith('/accounts')
      )
    }
    return false
  } catch {
    return false
  }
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

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return false
  }

  const host = parsed.hostname.toLowerCase()
  if (GOOGLE_AUTH_EXACT_HOSTS.has(host)) return true

  const providerSpec = getSiteProviderSpec(provider)
  for (const suffix of providerSpec.confinedDomainSuffixes) {
    if (host === suffix || host.endsWith(`.${suffix}`)) {
      return true
    }
  }

  for (const suffix of COMMON_OAUTH_DOMAIN_SUFFIXES) {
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

/**
 * Backwards-compatible Muse popup confinement helper.
 */
export function isConfinedAuthOrMuseUrl(rawUrl: string): boolean {
  return isConfinedPopupUrl(rawUrl, 'muse')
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

export interface PermissionCheckDetailsLike {
  embeddingOrigin?: string
  securityOrigin?: string
  requestingUrl?: string
  isMainFrame?: boolean
  mediaType?: 'video' | 'audio' | 'unknown'
}

export interface PermissionRequestDetailsLike {
  requestingUrl?: string
  securityOrigin?: string
  isMainFrame?: boolean
  mediaTypes?: Array<'video' | 'audio'>
}

export interface MicrophonePromptContext {
  accountId: string
  accountName: string
  platformName: string
  origin: string
}

export interface SessionPermissionGuardOptions {
  accountId?: string
  getAccount?: () => MuseAccount | undefined
  setMicrophoneAccess?: (access: MicrophoneAccess) => void | Promise<void>
  /** Return true only for the account's main view WebContents (excludes OAuth/login popups). */
  isMainAccountWebContents?: (webContents: unknown) => boolean
  /** Injectable native confirmation dialog (defaults to Electron message box). */
  confirmMicrophoneAccess?: (ctx: MicrophonePromptContext) => boolean | Promise<boolean>
  /** Injectable OS-level microphone request (defaults to macOS `askForMediaAccess`). */
  requestOsMicrophoneAccess?: () => boolean | Promise<boolean>
  /** Injectable OS-level microphone status check (defaults to macOS `getMediaAccessStatus`). */
  checkOsMicrophoneAccess?: () => boolean
}

const POPUP_WEB_CONTENTS = new WeakSet<object>()
const inflightMicrophonePrompts = new Map<string, Promise<boolean>>()

function isTrackedPopupWebContents(webContents: unknown): boolean {
  return Boolean(
    webContents && typeof webContents === 'object' && POPUP_WEB_CONTENTS.has(webContents)
  )
}

function isAllowedMainViewWebContents(
  webContents: unknown,
  options?: SessionPermissionGuardOptions
): boolean {
  if (isTrackedPopupWebContents(webContents)) return false
  if (options?.isMainAccountWebContents && !options.isMainAccountWebContents(webContents)) {
    return false
  }
  return true
}

function defaultCheckOsMicrophoneAccess(): boolean {
  if (process.platform !== 'darwin') return true
  if (!systemPreferences || typeof systemPreferences.getMediaAccessStatus !== 'function') {
    return false
  }
  try {
    return systemPreferences.getMediaAccessStatus('microphone') === 'granted'
  } catch {
    return false
  }
}

async function defaultRequestOsMicrophoneAccess(): Promise<boolean> {
  if (process.platform !== 'darwin') return true
  if (!systemPreferences || typeof systemPreferences.askForMediaAccess !== 'function') {
    return false
  }
  try {
    return Boolean(await systemPreferences.askForMediaAccess('microphone'))
  } catch {
    return false
  }
}

async function promptConfirmMicrophoneAccess(ctx: MicrophonePromptContext): Promise<boolean> {
  if (!dialog || typeof dialog.showMessageBox !== 'function') {
    return false
  }
  try {
    const parentWindow =
      typeof BrowserWindow?.getFocusedWindow === 'function'
        ? (BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows?.()?.[0])
        : undefined
    const dialogOptions = {
      type: 'question' as const,
      title: '允许此账号使用麦克风？',
      message: `账号「${ctx.accountName}」(${ctx.platformName}) 请求访问麦克风`,
      detail: `来源网站：${ctx.origin}\n\n仅授予该账号主页面的音频输入权限（摄像头、屏幕共享、定位、通知与剪贴板读取仍保持拒绝）。你的选择会按账号记住，之后可在账号编辑弹窗中随时收回。`,
      buttons: ['拒绝', '允许麦克风'],
      defaultId: 0,
      cancelId: 0,
      noLink: true
    }
    const res = parentWindow
      ? await dialog.showMessageBox(parentWindow, dialogOptions)
      : await dialog.showMessageBox(dialogOptions)
    return res.response === 1
  } catch {
    return false
  }
}

function checkMicrophonePermission(
  webContents: unknown,
  requestingOrigin: string,
  details: unknown,
  options?: SessionPermissionGuardOptions
): boolean {
  if (!options?.getAccount) return false
  if (!isAllowedMainViewWebContents(webContents, options)) return false

  const info = (details ?? {}) as PermissionCheckDetailsLike
  if (info.isMainFrame !== true || info.mediaType !== 'audio') return false

  const account = options.getAccount()
  if (!account || account.microphoneAccess !== 'allowed') return false

  const candidateUrl = info.requestingUrl || requestingOrigin || info.securityOrigin || ''
  if (!isPlatformOwnUrl(candidateUrl, account)) return false

  const checkOs = options.checkOsMicrophoneAccess ?? defaultCheckOsMicrophoneAccess
  return checkOs()
}

function handleMicrophonePermissionRequest(
  webContents: unknown,
  callback: (allow: boolean) => void,
  details: unknown,
  options?: SessionPermissionGuardOptions
): void {
  if (!options?.getAccount) {
    callback(false)
    return
  }
  if (!isAllowedMainViewWebContents(webContents, options)) {
    callback(false)
    return
  }

  const info = (details ?? {}) as PermissionRequestDetailsLike
  const mediaTypes = Array.isArray(info.mediaTypes) ? info.mediaTypes : []
  const isAudioOnly = mediaTypes.length > 0 && mediaTypes.every((t) => t === 'audio')
  if (info.isMainFrame !== true || !isAudioOnly) {
    callback(false)
    return
  }

  const account = options.getAccount()
  if (!account) {
    callback(false)
    return
  }

  const candidateUrl = info.requestingUrl || info.securityOrigin || ''
  if (!isPlatformOwnUrl(candidateUrl, account)) {
    callback(false)
    return
  }

  if (account.microphoneAccess === 'blocked') {
    callback(false)
    return
  }

  const requestOs = options.requestOsMicrophoneAccess ?? defaultRequestOsMicrophoneAccess
  if (account.microphoneAccess === 'allowed') {
    void Promise.resolve(requestOs())
      .then((granted) => callback(Boolean(granted)))
      .catch(() => callback(false))
    return
  }

  const promptKey = options.accountId ?? account.id
  const existing = inflightMicrophonePrompts.get(promptKey)
  if (existing) {
    void existing.then((allow) => callback(allow))
    return
  }

  let origin = candidateUrl
  try {
    origin = new URL(candidateUrl).origin
  } catch {
    // Keep candidateUrl fallback if URL constructor fails unexpectedly.
  }

  const confirmer = options.confirmMicrophoneAccess ?? promptConfirmMicrophoneAccess
  const promptPromise = (async (): Promise<boolean> => {
    try {
      const approved = Boolean(
        await confirmer({
          accountId: account.id,
          accountName: account.name,
          platformName: getSiteProviderSpec(account).name,
          origin
        })
      )
      const nextAccess: MicrophoneAccess = approved ? 'allowed' : 'blocked'
      if (options.setMicrophoneAccess) {
        await options.setMicrophoneAccess(nextAccess)
      }
      if (!approved) {
        return false
      }
      return Boolean(await requestOs())
    } catch {
      return false
    } finally {
      inflightMicrophonePrompts.delete(promptKey)
    }
  })()

  inflightMicrophonePrompts.set(promptKey, promptPromise)
  void promptPromise.then((allow) => callback(allow))
}

/**
 * Enforce strict default-deny web permissions on an Electron Session.
 *
 * Permanently blocks `geolocation`, camera (`video`), `display-capture`, `clipboard-read`,
 * `notifications`, `hid`/`usb`/`serial`/`midi`, `openExternal`, etc., replacing Electron's
 * unsafe allow-all default. When `options` binds the session to an account, audio-only
 * microphone requests from the account's own main frame prompt once via a native dialog
 * and remember the per-account choice.
 */
export function installSessionPermissionGuard(
  ses: Pick<
    SessionHeaderGuardTarget,
    | 'setPermissionCheckHandler'
    | 'setPermissionRequestHandler'
    | 'setDevicePermissionHandler'
    | 'setDisplayMediaRequestHandler'
  >,
  options?: SessionPermissionGuardOptions
): void {
  ses.setPermissionCheckHandler?.((webContents, permission, requestingOrigin, details) => {
    if (isAllowedAccountWebPermission(permission)) return true
    if (permission === 'media') {
      return checkMicrophonePermission(webContents, requestingOrigin, details, options)
    }
    return false
  })
  ses.setPermissionRequestHandler?.((webContents, permission, callback, details) => {
    if (isAllowedAccountWebPermission(permission)) {
      callback(true)
      return
    }
    if (permission === 'media') {
      handleMicrophonePermissionRequest(webContents, callback, details, options)
      return
    }
    callback(false)
  })
  ses.setDevicePermissionHandler?.(() => false)
  ses.setDisplayMediaRequestHandler?.((_request, callback) => {
    callback({})
  })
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
 * Install unified per-partition network & permission guards (`permissions` + `onBeforeRequest` + `onBeforeSendHeaders`).
 *
 * Ensures:
 * - Default-deny web permissions (`geolocation`, camera, `clipboard-read`, `notifications`, etc. denied;
 *   audio-only microphone on own-domain main frame prompts once per account when bound).
 * - Remote / cross-port localhost port-scan probes (`127.0.0.1`, `localhost`, `[::1]`, `0.0.0.0`)
 *   are cancelled before hitting local Clash/mihomo/bridge/CDP ports.
 * - Zero `Electron` brand leakage in `User-Agent` or `Sec-CH-UA*` headers (including Google OAuth).
 * - Consistent `Accept-Language`, Client Hints, and `Device-Memory` / `Sec-CH-Device-Memory`
 *   aligned with the frozen `FingerprintProfile`.
 */
export function installSessionHeaderGuard(
  ses: SessionHeaderGuardTarget,
  fingerprint: FingerprintProfile,
  permissionOptions?: SessionPermissionGuardOptions
): void {
  installSessionPermissionGuard(ses, permissionOptions)

  const ua = normalizeChromeUserAgent(fingerprint.userAgent)
  const meta = fingerprint.userAgentMetadata
  const deviceMemoryHeader = String(clampRealChromeDeviceMemory(fingerprint.deviceMemory))
  const fallbackBrandLists = buildChromeUserAgentBrands(DEFAULT_CHROME_VERSION)
  const brandsHeader =
    meta.brands.length > 0
      ? formatBrandListHeader(meta.brands)
      : formatBrandListHeader(fallbackBrandLists.brands)
  const fullVersionHeader =
    meta.fullVersionList && meta.fullVersionList.length > 0
      ? formatBrandListHeader(meta.fullVersionList)
      : formatBrandListHeader(fallbackBrandLists.fullVersionList)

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

const EXTERNAL_OPEN_COOLDOWN_MS = 1_500
let externalConfirmDialogInFlight = false
let lastExternalConfirmEndedAt = 0

async function promptConfirmExternalOpen(url: string): Promise<boolean> {
  // Prevent a hostile page from spamming modal dialogs or chaining silent external launches.
  const now = Date.now()
  if (
    externalConfirmDialogInFlight ||
    now - lastExternalConfirmEndedAt < EXTERNAL_OPEN_COOLDOWN_MS
  ) {
    return false
  }
  if (!dialog || typeof dialog.showMessageBox !== 'function') {
    return false
  }

  externalConfirmDialogInFlight = true
  try {
    const displayUrl = url.length > 260 ? `${url.slice(0, 257)}...` : url
    const parentWindow =
      typeof BrowserWindow?.getFocusedWindow === 'function'
        ? (BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows?.()?.[0])
        : undefined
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
      try {
        clipboard?.writeText?.(url)
      } catch {
        // Ignore clipboard errors in headless environments.
      }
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
      ;(maybePromise as Promise<void>).catch(() => undefined)
    }
  } catch {
    // Ignore shell.openExternal errors on restricted hosts.
  }
}

/**
 * Evaluate a `setWindowOpenHandler` decision for an isolated account view.
 *
 * External URLs outside the account's target platform & OAuth providers are NEVER opened silently
 * in the host browser (which would bypass the account proxy and expose the user's real IP); they
 * always require explicit confirmation first.
 */
export function evaluatePopupOpenRequest(
  url: string,
  options: OAuthPopupGuardOptions
): WindowOpenHandlerResult {
  if (isConfinedPopupUrl(url, options.provider)) {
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
    const confirmer = options.confirmExternalOpen ?? promptConfirmExternalOpen
    try {
      const decision = confirmer(url)
      if (decision === true) {
        invokeExternalOpenerSafely(opener, url)
      } else if (decision && typeof (decision as Promise<boolean>).then === 'function') {
        void (decision as Promise<boolean>)
          .then((approved) => {
            if (approved) {
              invokeExternalOpenerSafely(opener, url)
            }
          })
          .catch(() => undefined)
      }
    } catch {
      // Fail closed: never launch host browser if confirmation fails.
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
  const resolveFingerprint = (): FingerprintProfile =>
    options.getFingerprint?.() ?? options.fingerprint
  const initialUa = normalizeChromeUserAgent(resolveFingerprint().userAgent)
  webContents.setUserAgent?.(initialUa)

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

    POPUP_WEB_CONTENTS.add(childContents)
    const fp = resolveFingerprint()
    childContents.setUserAgent?.(normalizeChromeUserAgent(fp.userAgent))
    childContents.setWebRTCIPHandlingPolicy?.('disable_non_proxied_udp')
    attachOAuthPopupGuard(childContents, options)
    void applyFingerprintViaCdp(childContents, fp)
    childContents.on('devtools-closed', () => {
      if (!childContents.isDestroyed?.()) {
        void applyFingerprintViaCdp(childContents, resolveFingerprint())
      }
    })
  })
}
