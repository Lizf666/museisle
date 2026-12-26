/**
 * Local Muse avatar extraction, caching, and lifecycle sync service.
 *
 * Design invariants:
 * - Works for both `team` and `standalone` Muse accounts via one-shot, read-only DOM extraction
 *   without attaching any preload bridge or persistent script to `standalone` views.
 * - Persists media atomically under `<userData>/avatars/` and deduplicates by SHA-256 hash.
 * - Never deletes an existing cached avatar when the user is logged out or the avatar node is absent.
 *
 * Responsibility: schedule avatar sync retries/polling and persist deduplicated account avatar files
 * Features: Muse avatar caching
 * Depends on: node:crypto, node:fs, node:path, siteProviders, AppStore, avatarMediaCache, runtimeProvider
 */

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { providerSupportsAvatarSync } from '@shared/siteProviders'
import type { AccountAvatar, AccountAvatarKind, MuseAccount } from '@shared/types'
import type { AppStore } from '../../store/appStore'
import {
  ALLOWED_AVATAR_FILE_RE,
  AVATAR_PROTOCOL_HOST,
  AVATAR_PROTOCOL_SCHEME,
  buildAvatarExtractionScript,
  createAvatarProtocolHandler,
  detectAvatarMediaType,
  isMuseOriginUrl,
  MAX_AVATAR_BYTES,
  sanitizeAccountFileStem,
  type DetectedMediaType
} from './avatarMediaCache'
import type { WebContentsLike } from './runtimeProvider'

export {
  AVATAR_PROTOCOL_HOST,
  AVATAR_PROTOCOL_SCHEME,
  buildAvatarExtractionScript,
  createAvatarProtocolHandler,
  detectAvatarMediaType,
  isMuseOriginUrl,
  MAX_AVATAR_BYTES
}

const DEFAULT_RETRY_DELAYS_MS = [800, 2500, 6000, 12000]
const DEFAULT_POLL_INTERVAL_MS = 15_000

export interface ExtractedAvatarPayload {
  found: boolean
  unchangedSource?: boolean
  kind?: AccountAvatarKind
  mimeType?: string
  base64?: string
  sourceUrl?: string
  reason?: string
}

export interface AvatarSyncResult {
  found: boolean
  updated: boolean
  account?: MuseAccount
  reason?: string
}

export interface AccountAvatarServiceOptions {
  userDataDir: string
  store: AppStore
  onAccountUpdated?: (account: MuseAccount) => void
  retryDelaysMs?: number[]
  pollIntervalMs?: number
}

function decodeAvatarPayload(
  extracted: ExtractedAvatarPayload
): { ok: true; buffer: Buffer; detected: DetectedMediaType } | { ok: false; reason: string } {
  if (!extracted.base64) return { ok: false, reason: extracted.reason ?? 'avatar_not_found' }
  let buffer: Buffer
  try {
    buffer = Buffer.from(extracted.base64, 'base64')
  } catch {
    return { ok: false, reason: 'invalid_base64' }
  }
  if (buffer.length === 0 || buffer.length > MAX_AVATAR_BYTES) {
    return { ok: false, reason: 'invalid_size' }
  }
  const detected = detectAvatarMediaType(buffer, extracted.mimeType)
  if (!detected) return { ok: false, reason: 'unsupported_media_type' }
  return { ok: true, buffer, detected }
}

function isIdenticalCachedAvatar(
  prevAvatar: AccountAvatar | null | undefined,
  candidate: { sha256: string; fileName: string; detected: DetectedMediaType; targetPath: string }
): boolean {
  if (!prevAvatar) return false
  return (
    prevAvatar.sha256 === candidate.sha256 &&
    prevAvatar.fileName === candidate.fileName &&
    prevAvatar.mimeType === candidate.detected.mimeType &&
    prevAvatar.kind === candidate.detected.kind &&
    existsSync(candidate.targetPath)
  )
}

export class AccountAvatarService {
  readonly avatarsDir: string

  private readonly store: AppStore
  private readonly onAccountUpdated?: (account: MuseAccount) => void
  private readonly retryDelaysMs: number[]
  private readonly pollIntervalMs: number

  private readonly retryTimers = new Map<string, ReturnType<typeof setTimeout>[]>()
  private readonly pollTimers = new Map<string, ReturnType<typeof setInterval>>()
  private readonly inFlight = new Map<string, Promise<AvatarSyncResult>>()
  private readonly syncedSources = new Map<string, { webContentsId: number; sourceUrl: string }>()
  private disposed = false

  constructor(options: AccountAvatarServiceOptions) {
    this.avatarsDir = join(options.userDataDir, 'avatars')
    this.store = options.store
    this.onAccountUpdated = options.onAccountUpdated
    this.retryDelaysMs = options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS
    mkdirSync(this.avatarsDir, { recursive: true })
  }

  /** Verify whether the local cached file referenced by `avatar` still exists on disk. */
  hasCachedFile(avatar: AccountAvatar | null | undefined): boolean {
    if (!avatar?.fileName || !ALLOWED_AVATAR_FILE_RE.test(avatar.fileName)) return false
    return existsSync(join(this.avatarsDir, avatar.fileName))
  }

  /**
   * Called when an isolated account view (both `team` and `standalone`) finishes loading or
   * navigates in-page on `muse.ai`.
   */
  handleViewActive(accountId: string, webContents: WebContentsLike): void {
    if (this.disposed || webContents.isDestroyed()) return
    const account = this.store.getAccount(accountId)
    if (!account || !providerSupportsAvatarSync(account)) return
    if (!isMuseOriginUrl(webContents.getURL())) return

    this.scheduleRetryChecks(accountId, webContents)
    this.ensurePollWatcher(accountId, webContents)
  }

  /** Cancel scheduled timers for a destroyed view. Never deletes the local avatar file. */
  handleViewDestroyed(accountId: string): void {
    this.clearRetryTimers(accountId)
    this.syncedSources.delete(accountId)
    const poll = this.pollTimers.get(accountId)
    if (poll) {
      clearInterval(poll)
      this.pollTimers.delete(accountId)
    }
  }

  /**
   * Perform a single read-only avatar extraction from `webContents` and persist to disk if changed.
   */
  async syncFromWebContents(
    accountId: string,
    webContents: WebContentsLike,
    opts?: { force?: boolean }
  ): Promise<AvatarSyncResult> {
    if (this.disposed || webContents.isDestroyed()) {
      return { found: false, updated: false, reason: 'view_unavailable' }
    }

    const existingPromise = this.inFlight.get(accountId)
    if (existingPromise) return existingPromise

    const task = this.runSyncInternal(accountId, webContents, Boolean(opts?.force)).finally(() => {
      if (this.inFlight.get(accountId) === task) {
        this.inFlight.delete(accountId)
      }
    })
    this.inFlight.set(accountId, task)
    return task
  }

  /** Remove cached avatar files for an account and clear `account.avatar` metadata. */
  async clearAvatar(accountId: string): Promise<MuseAccount> {
    this.syncedSources.delete(accountId)
    this.deleteAvatarFiles(accountId)
    const updated = await this.store.updateAccount(accountId, { avatar: null })
    this.onAccountUpdated?.(updated)
    return updated
  }

  /** Delete any cached avatar files on disk for `accountId` (used on account deletion). */
  deleteAvatarFiles(accountId: string): void {
    const account = this.store.getAccount(accountId)
    const stem = sanitizeAccountFileStem(accountId)
    const candidates = new Set<string>()
    if (account?.avatar?.fileName && ALLOWED_AVATAR_FILE_RE.test(account.avatar.fileName)) {
      candidates.add(account.avatar.fileName)
    }

    try {
      if (existsSync(this.avatarsDir)) {
        for (const entry of readdirSync(this.avatarsDir)) {
          if (entry.startsWith(`${stem}.`) && ALLOWED_AVATAR_FILE_RE.test(entry)) {
            candidates.add(entry)
          }
        }
      }
    } catch {
      // Ignore directory read errors during cleanup.
    }

    for (const fileName of candidates) {
      try {
        const target = join(this.avatarsDir, fileName)
        if (existsSync(target)) unlinkSync(target)
      } catch {
        // Ignore best-effort file unlink errors.
      }
    }
  }

  dispose(): void {
    this.disposed = true
    for (const accountId of [...this.retryTimers.keys()]) {
      this.clearRetryTimers(accountId)
    }
    for (const timer of this.pollTimers.values()) {
      clearInterval(timer)
    }
    this.pollTimers.clear()
  }

  private scheduleRetryChecks(accountId: string, webContents: WebContentsLike): void {
    this.clearRetryTimers(accountId)
    const timers: ReturnType<typeof setTimeout>[] = []

    for (const delayMs of this.retryDelaysMs) {
      const timer = setTimeout(() => {
        if (this.disposed || webContents.isDestroyed()) {
          this.handleViewDestroyed(accountId)
          return
        }
        void this.syncFromWebContents(accountId, webContents)
          .then((res) => {
            if (res.found) this.clearRetryTimers(accountId)
          })
          .catch(() => undefined)
      }, delayMs)
      timer.unref?.()
      timers.push(timer)
    }

    this.retryTimers.set(accountId, timers)
  }

  private ensurePollWatcher(accountId: string, webContents: WebContentsLike): void {
    if (this.pollIntervalMs <= 0) return
    const prev = this.pollTimers.get(accountId)
    if (prev) clearInterval(prev)

    const timer = setInterval(() => {
      if (this.disposed || webContents.isDestroyed()) {
        this.handleViewDestroyed(accountId)
        return
      }
      if (!isMuseOriginUrl(webContents.getURL())) return
      void this.syncFromWebContents(accountId, webContents).catch(() => undefined)
    }, this.pollIntervalMs)
    timer.unref?.()
    this.pollTimers.set(accountId, timer)
  }

  private clearRetryTimers(accountId: string): void {
    const timers = this.retryTimers.get(accountId)
    if (!timers) return
    for (const timer of timers) clearTimeout(timer)
    this.retryTimers.delete(accountId)
  }

  private recordSyncedSource(accountId: string, webContentsId: number, sourceUrl?: string): void {
    if (!sourceUrl) return
    this.syncedSources.set(accountId, { webContentsId, sourceUrl })
  }

  private resolveSkipSourceUrl(
    accountId: string,
    account: MuseAccount,
    webContentsId: number,
    force: boolean
  ): string | undefined {
    if (force || !this.hasCachedFile(account.avatar)) return undefined
    const cachedSource = this.syncedSources.get(accountId)
    return cachedSource?.webContentsId === webContentsId ? cachedSource.sourceUrl : undefined
  }

  private writeAvatarFileAndPruneOld(
    targetPath: string,
    fileName: string,
    buffer: Buffer,
    prevFileName?: string
  ): void {
    // Atomic write to disk so readers never observe a half-written video/image.
    mkdirSync(this.avatarsDir, { recursive: true })
    const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`
    writeFileSync(tmpPath, buffer)
    renameSync(tmpPath, targetPath)

    if (prevFileName && prevFileName !== fileName && ALLOWED_AVATAR_FILE_RE.test(prevFileName)) {
      const oldPath = join(this.avatarsDir, prevFileName)
      if (existsSync(oldPath)) {
        try {
          unlinkSync(oldPath)
        } catch {
          // Best-effort cleanup of replaced extension file.
        }
      }
    }
  }

  private async extractFromPage(
    webContents: WebContentsLike,
    skipSourceUrl?: string
  ): Promise<{ ok: true; payload: ExtractedAvatarPayload | null | undefined } | { ok: false }> {
    try {
      const payload = await webContents.executeJavaScript<
        ExtractedAvatarPayload | null | undefined
      >(buildAvatarExtractionScript(MAX_AVATAR_BYTES, skipSourceUrl), false)
      return { ok: true, payload }
    } catch {
      return { ok: false }
    }
  }

  private async persistExtractedAvatar(params: {
    accountId: string
    account: MuseAccount
    webContentsId: number
    buffer: Buffer
    detected: DetectedMediaType
    sourceUrl?: string
  }): Promise<AvatarSyncResult> {
    const { accountId, account, webContentsId, buffer, detected, sourceUrl } = params
    const sha256 = createHash('sha256').update(buffer).digest('hex')
    const fileName = `${sanitizeAccountFileStem(accountId)}.${detected.ext}`
    const targetPath = join(this.avatarsDir, fileName)

    if (isIdenticalCachedAvatar(account.avatar, { sha256, fileName, detected, targetPath })) {
      this.recordSyncedSource(accountId, webContentsId, sourceUrl)
      return { found: true, updated: false, account }
    }

    this.writeAvatarFileAndPruneOld(targetPath, fileName, buffer, account.avatar?.fileName)

    if (!this.store.getAccount(accountId)) {
      try {
        unlinkSync(targetPath)
      } catch {
        // Ignore cleanup failure for deleted account.
      }
      return { found: false, updated: false, reason: 'account_deleted' }
    }

    const nextAvatar: AccountAvatar = {
      fileName,
      mimeType: detected.mimeType,
      kind: detected.kind,
      sha256,
      sizeBytes: buffer.length,
      updatedAt: Date.now()
    }
    const updatedAccount = await this.store.updateAccount(accountId, { avatar: nextAvatar })
    this.recordSyncedSource(accountId, webContentsId, sourceUrl)
    this.onAccountUpdated?.(updatedAccount)
    return { found: true, updated: true, account: updatedAccount }
  }

  private async runSyncInternal(
    accountId: string,
    webContents: WebContentsLike,
    force: boolean
  ): Promise<AvatarSyncResult> {
    const account = this.store.getAccount(accountId)
    if (!account) return { found: false, updated: false, reason: 'account_not_found' }
    if (!providerSupportsAvatarSync(account)) {
      return { found: false, updated: false, account, reason: 'unsupported_provider' }
    }
    if (webContents.isDestroyed() || !isMuseOriginUrl(webContents.getURL())) {
      return { found: false, updated: false, account, reason: 'not_on_muse_origin' }
    }

    const skipSourceUrl = this.resolveSkipSourceUrl(accountId, account, webContents.id, force)
    const extraction = await this.extractFromPage(webContents, skipSourceUrl)
    if (!extraction.ok) {
      return { found: false, updated: false, account, reason: 'execute_js_failed' }
    }
    // A page that reloads or navigates mid-script yields no payload at all.
    const extracted = extraction.payload
    if (extracted?.found && extracted.unchangedSource) {
      return { found: true, updated: false, account }
    }
    if (!extracted?.found) {
      return {
        found: false,
        updated: false,
        account,
        reason: extracted?.reason ?? 'avatar_not_found'
      }
    }

    const decoded = decodeAvatarPayload(extracted)
    if (!decoded.ok) {
      return { found: false, updated: false, account, reason: decoded.reason }
    }

    return this.persistExtractedAvatar({
      accountId,
      account,
      webContentsId: webContents.id,
      buffer: decoded.buffer,
      detected: decoded.detected,
      sourceUrl: extracted.sourceUrl
    })
  }
}
