/**
 * Default-deny web permission guard with per-account audio-only microphone prompting.
 *
 * Permanently blocks geolocation, camera (`video`), screen capture, clipboard-read,
 * notifications, HID/USB/Serial/MIDI, and external protocol launches. When bound to an account,
 * audio-only microphone requests from the account's own main frame prompt once via a native
 * dialog and persist the per-account choice.
 *
 * Responsibility: enforce session permission check/request handlers and macOS media access
 * Features: per-account microphone prompt, strict default-deny web permissions
 * Depends on: electron, siteProviders
 */

import { BrowserWindow, dialog, systemPreferences } from 'electron'
import { getSiteProviderSpec, isPlatformOwnUrl } from '@shared/siteProviders'
import type { MicrophoneAccess, MuseAccount } from '@shared/types'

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

export interface SessionPermissionTarget {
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

export function markPopupWebContents(webContents: object): void {
  POPUP_WEB_CONTENTS.add(webContents)
}

export function isTrackedPopupWebContents(webContents: unknown): boolean {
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

export async function defaultRequestOsMicrophoneAccess(): Promise<boolean> {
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
  if (!dialog || typeof dialog.showMessageBox !== 'function') return false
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

function validateEligibleMicrophoneRequest(
  webContents: unknown,
  details: unknown,
  options?: SessionPermissionGuardOptions
): { account: MuseAccount; candidateUrl: string } | null {
  if (!options?.getAccount || !isAllowedMainViewWebContents(webContents, options)) return null
  const info = (details ?? {}) as PermissionRequestDetailsLike
  const mediaTypes = Array.isArray(info.mediaTypes) ? info.mediaTypes : []
  const isAudioOnly = mediaTypes.length > 0 && mediaTypes.every((t) => t === 'audio')
  if (info.isMainFrame !== true || !isAudioOnly) return null

  const account = options.getAccount()
  if (!account) return null

  const candidateUrl = info.requestingUrl || info.securityOrigin || ''
  if (!isPlatformOwnUrl(candidateUrl, account)) return null
  return { account, candidateUrl }
}

function formatOriginForPrompt(candidateUrl: string): string {
  try {
    return new URL(candidateUrl).origin
  } catch {
    return candidateUrl
  }
}

function startMicrophonePromptOnce(params: {
  account: MuseAccount
  candidateUrl: string
  options: SessionPermissionGuardOptions
  requestOs: () => boolean | Promise<boolean>
}): Promise<boolean> {
  const { account, candidateUrl, options, requestOs } = params
  const promptKey = options.accountId ?? account.id
  const existing = inflightMicrophonePrompts.get(promptKey)
  if (existing) return existing

  const confirmer = options.confirmMicrophoneAccess ?? promptConfirmMicrophoneAccess
  const promptPromise = (async (): Promise<boolean> => {
    try {
      const approved = Boolean(
        await confirmer({
          accountId: account.id,
          accountName: account.name,
          platformName: getSiteProviderSpec(account).name,
          origin: formatOriginForPrompt(candidateUrl)
        })
      )
      const nextAccess: MicrophoneAccess = approved ? 'allowed' : 'blocked'
      if (options.setMicrophoneAccess) {
        await options.setMicrophoneAccess(nextAccess)
      }
      if (!approved) return false
      return Boolean(await requestOs())
    } catch {
      return false
    } finally {
      inflightMicrophonePrompts.delete(promptKey)
    }
  })()

  inflightMicrophonePrompts.set(promptKey, promptPromise)
  return promptPromise
}

function handleMicrophonePermissionRequest(
  webContents: unknown,
  callback: (allow: boolean) => void,
  details: unknown,
  options?: SessionPermissionGuardOptions
): void {
  const eligible = validateEligibleMicrophoneRequest(webContents, details, options)
  if (!eligible || !options) {
    callback(false)
    return
  }
  const { account, candidateUrl } = eligible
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

  void startMicrophonePromptOnce({ account, candidateUrl, options, requestOs }).then((allow) =>
    callback(allow)
  )
}

/**
 * Enforce strict default-deny web permissions on an Electron Session.
 */
export function installSessionPermissionGuard(
  ses: SessionPermissionTarget,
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
