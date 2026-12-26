/**
 * Local Muse avatar extraction, caching, and protocol-serving service.
 *
 * Design invariants:
 * - Works for both `team` and `standalone` accounts via one-shot, read-only DOM extraction
 *   (`webContents.executeJavaScript`) without attaching any preload bridge or persistent script
 *   to `standalone` views (`VisibilityGuard` 5-layer airgap stays intact).
 * - Reads directly from the isolated view's in-memory `blob:https://muse.ai/...` video/image
 *   (zero extra network traffic; if an `https://` URL is ever used, `fetch()` runs strictly
 *   inside the account's isolated proxy session).
 * - Persists media atomically under `<userData>/avatars/` and deduplicates by SHA-256 hash.
 * - Never deletes an existing cached avatar when the user is logged out or the avatar node is
 *   absent; updates automatically once logged in and a different avatar hash is detected.
 * - Serves cached files to the renderer over `museisle-avatar://cache/<fileName>?v=<hash>`
 *   with full HTTP `Range` (`206 Partial Content`) support so `<video>` loops smoothly offline.
 */

import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { resolveAccountProvider } from '@shared/siteProviders'
import type { AccountAvatar, AccountAvatarKind, MuseAccount } from '@shared/types'
import type { AppStore } from '../store/appStore'
import type { WebContentsLike } from './runtimeProvider'

export const AVATAR_PROTOCOL_SCHEME = 'museisle-avatar'
export const AVATAR_PROTOCOL_HOST = 'cache'
export const MAX_AVATAR_BYTES = 16 * 1024 * 1024 // 16 MiB safety cap

const DEFAULT_RETRY_DELAYS_MS = [800, 2500, 6000, 12000]
const DEFAULT_POLL_INTERVAL_MS = 15_000

const ALLOWED_FILE_RE = /^[a-zA-Z0-9_-]+\.(webm|mp4|ogv|png|jpg|jpeg|webp|gif|avif)$/

const EXT_TO_MIME: Record<string, string> = {
  webm: 'video/webm',
  mp4: 'video/mp4',
  ogv: 'video/ogg',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  avif: 'image/avif'
}

interface DetectedMediaType {
  mimeType: string
  ext: string
  kind: AccountAvatarKind
}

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

/**
 * Validate whether a URL belongs to `muse.ai` (so we never run extraction on `about:blank`
 * or external OAuth login domains).
 */
export function isMuseOriginUrl(rawUrl: string | undefined): boolean {
  if (!rawUrl) return false
  try {
    const parsed = new URL(rawUrl)
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false
    const host = parsed.hostname.toLowerCase()
    return host === 'muse.ai' || host.endsWith('.muse.ai')
  } catch {
    return false
  }
}

/**
 * Inspect media magic bytes first (reliable even when `blob:` has no MIME type), then fall back
 * to a strictly allowlisted reported MIME type.
 */
export function detectAvatarMediaType(
  buffer: Buffer,
  reportedMimeType?: string
): DetectedMediaType | null {
  if (buffer.length < 12) return null

  // WebM / Matroska EBML header: 1A 45 DF A3
  if (buffer[0] === 0x1a && buffer[1] === 0x45 && buffer[2] === 0xdf && buffer[3] === 0xa3) {
    return { mimeType: 'video/webm', ext: 'webm', kind: 'video' }
  }

  // ISO BMFF (`ftyp` at offset 4..7): MP4 / M4V / MOV / AVIF
  if (buffer.toString('ascii', 4, 8) === 'ftyp') {
    const brand = buffer.toString('ascii', 8, 12)
    if (brand === 'avif' || brand === 'avis') {
      return { mimeType: 'image/avif', ext: 'avif', kind: 'image' }
    }
    return { mimeType: 'video/mp4', ext: 'mp4', kind: 'video' }
  }

  // Ogg container
  if (buffer.toString('ascii', 0, 4) === 'OggS') {
    return { mimeType: 'video/ogg', ext: 'ogv', kind: 'video' }
  }

  // PNG
  if (
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return { mimeType: 'image/png', ext: 'png', kind: 'image' }
  }

  // JPEG
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return { mimeType: 'image/jpeg', ext: 'jpg', kind: 'image' }
  }

  // GIF87a / GIF89a
  const gifHeader = buffer.toString('ascii', 0, 6)
  if (gifHeader === 'GIF87a' || gifHeader === 'GIF89a') {
    return { mimeType: 'image/gif', ext: 'gif', kind: 'image' }
  }

  // WebP: RIFF....WEBP
  if (buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP') {
    return { mimeType: 'image/webp', ext: 'webp', kind: 'image' }
  }

  const normalizedMime = (reportedMimeType ?? '').split(';')[0]?.trim().toLowerCase()
  switch (normalizedMime) {
    case 'video/webm':
      return { mimeType: 'video/webm', ext: 'webm', kind: 'video' }
    case 'video/mp4':
    case 'video/quicktime':
      return { mimeType: 'video/mp4', ext: 'mp4', kind: 'video' }
    case 'video/ogg':
      return { mimeType: 'video/ogg', ext: 'ogv', kind: 'video' }
    case 'image/png':
      return { mimeType: 'image/png', ext: 'png', kind: 'image' }
    case 'image/jpeg':
    case 'image/jpg':
      return { mimeType: 'image/jpeg', ext: 'jpg', kind: 'image' }
    case 'image/webp':
      return { mimeType: 'image/webp', ext: 'webp', kind: 'image' }
    case 'image/gif':
      return { mimeType: 'image/gif', ext: 'gif', kind: 'image' }
    case 'image/avif':
      return { mimeType: 'image/avif', ext: 'avif', kind: 'image' }
    default:
      return null
  }
}

function sanitizeAccountFileStem(accountId: string): string {
  const cleaned = accountId.replace(/[^a-zA-Z0-9_-]/g, '')
  if (cleaned.length > 0 && cleaned === accountId) {
    return cleaned
  }
  return createHash('sha256').update(accountId).digest('hex').slice(0, 32)
}

/**
 * Pure read-only JavaScript snippet executed inside an isolated Muse view to capture the active
 * Muse avatar video/image bytes without mutating DOM or installing any persistent globals.
 */
export function buildAvatarExtractionScript(
  maxBytes = MAX_AVATAR_BYTES,
  skipSourceUrl?: string
): string {
  const skipUrlLiteral = JSON.stringify(skipSourceUrl ?? '')
  return `(async () => {
    try {
      const MAX_BYTES = ${Math.floor(maxBytes)};
      const SKIP_SOURCE_URL = ${skipUrlLiteral};
      const videoSelectors = [
        '[data-hatch-status-sidebar-avatar="true"] video[data-hatch-avatar-slot="current"][data-hatch-avatar-layer="ready"]',
        '[data-hatch-status-sidebar-avatar="true"] video[data-hatch-avatar-slot="current"]',
        '[data-hatch-status-sidebar-avatar="true"] video[data-hatch-media-owner="avatar-layer"]',
        '[data-hatch-status-sidebar-avatar="true"] video',
        '[data-hatch-avatar-interaction="true"] video[data-hatch-avatar-slot="current"][data-hatch-avatar-layer="ready"]',
        '[data-hatch-avatar-interaction="true"] video[data-hatch-avatar-slot="current"]',
        '[data-hatch-avatar-interaction="true"] video',
        'video[data-hatch-media-owner="avatar-layer"][data-hatch-avatar-slot="current"]'
      ];

      const imageSelectors = [
        '[data-hatch-status-sidebar-avatar="true"] img[data-hatch-avatar-slot="current"]',
        '[data-hatch-status-sidebar-avatar="true"] img[data-hatch-media-owner="avatar-layer"]',
        '[data-hatch-status-sidebar-avatar="true"] img',
        '[data-hatch-avatar-interaction="true"] img'
      ];

      const pickVideo = () => {
        for (const sel of videoSelectors) {
          const nodes = Array.from(document.querySelectorAll(sel));
          for (const node of nodes) {
            if (!(node instanceof HTMLVideoElement)) continue;
            const src = node.currentSrc || node.getAttribute('src') || node.querySelector('source')?.getAttribute('src') || '';
            if (!src) continue;
            const style = window.getComputedStyle(node);
            if (style && style.display === 'none') continue;
            return { el: node, src };
          }
        }
        return null;
      };

      const pickImage = () => {
        for (const sel of imageSelectors) {
          const nodes = Array.from(document.querySelectorAll(sel));
          for (const node of nodes) {
            if (!(node instanceof HTMLImageElement)) continue;
            const src = node.currentSrc || node.getAttribute('src') || '';
            if (!src) continue;
            const style = window.getComputedStyle(node);
            if (style && style.display === 'none') continue;
            return { el: node, src };
          }
        }
        return null;
      };

      let kind = 'video';
      let picked = pickVideo();
      if (!picked) {
        picked = pickImage();
        kind = 'image';
      }
      if (!picked || !picked.src) {
        return { found: false, reason: 'avatar_element_not_found' };
      }

      const src = picked.src;
      if (SKIP_SOURCE_URL && src === SKIP_SOURCE_URL) {
        return { found: true, unchangedSource: true, kind, sourceUrl: src };
      }

      const response = await fetch(src, { credentials: 'include' });
      if (!response.ok) {
        return { found: false, reason: 'fetch_status_' + response.status };
      }

      const blob = await response.blob();
      if (!blob || blob.size === 0) {
        return { found: false, reason: 'empty_blob' };
      }
      if (blob.size > MAX_BYTES) {
        return { found: false, reason: 'avatar_too_large' };
      }

      const bytes = new Uint8Array(await blob.arrayBuffer());
      const CHUNK_SIZE = 0x8000;
      const chunks = [];
      for (let i = 0; i < bytes.length; i += CHUNK_SIZE) {
        chunks.push(String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK_SIZE)));
      }

      return {
        found: true,
        kind,
        mimeType: blob.type || response.headers.get('content-type') || '',
        base64: btoa(chunks.join('')),
        sourceUrl: src
      };
    } catch (err) {
      return {
        found: false,
        reason: err && err.message ? String(err.message) : 'extraction_error'
      };
    }
  })()`
}

/**
 * Create an Electron `protocol.handle('museisle-avatar', ...)` callback that reads cached avatar
 * files directly from disk with strict path validation and HTTP `Range` (`206`) streaming support.
 */
export function createAvatarProtocolHandler(avatarsDir: string): (request: Request) => Response {
  const rootDir = resolve(avatarsDir)

  return (request: Request): Response => {
    try {
      const url = new URL(request.url)
      if (url.protocol !== `${AVATAR_PROTOCOL_SCHEME}:`) {
        return new Response('Forbidden', { status: 403 })
      }

      const rawName = decodeURIComponent(url.pathname.replace(/^\/+/, ''))
      const fileName = basename(rawName)
      if (!fileName || fileName !== rawName || !ALLOWED_FILE_RE.test(fileName)) {
        return new Response('Not Found', { status: 404 })
      }

      const fullPath = resolve(rootDir, fileName)
      if (!fullPath.startsWith(rootDir)) {
        return new Response('Forbidden', { status: 403 })
      }
      if (!existsSync(fullPath)) {
        return new Response('Not Found', { status: 404 })
      }

      const stat = statSync(fullPath)
      if (!stat.isFile()) {
        return new Response('Not Found', { status: 404 })
      }

      const ext = fileName.split('.').pop()?.toLowerCase() ?? ''
      const contentType = EXT_TO_MIME[ext] ?? 'application/octet-stream'
      const total = stat.size
      const fileBytes = readFileSync(fullPath)
      const rangeHeader = request.headers.get('range') ?? request.headers.get('Range')

      if (rangeHeader) {
        const match = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim())
        if (!match) {
          return new Response('Range Not Satisfiable', {
            status: 416,
            headers: { 'Content-Range': `bytes */${total}` }
          })
        }

        const startStr = match[1] ?? ''
        const endStr = match[2] ?? ''
        let start = 0
        let end = total - 1

        if (startStr === '' && endStr !== '') {
          const suffixLen = Number.parseInt(endStr, 10)
          if (!Number.isFinite(suffixLen) || suffixLen <= 0) {
            return new Response('Range Not Satisfiable', {
              status: 416,
              headers: { 'Content-Range': `bytes */${total}` }
            })
          }
          start = Math.max(0, total - suffixLen)
        } else {
          start = Number.parseInt(startStr, 10)
          end = endStr ? Number.parseInt(endStr, 10) : total - 1
        }

        if (
          !Number.isFinite(start) ||
          !Number.isFinite(end) ||
          start < 0 ||
          start >= total ||
          end < start
        ) {
          return new Response('Range Not Satisfiable', {
            status: 416,
            headers: { 'Content-Range': `bytes */${total}` }
          })
        }

        end = Math.min(end, total - 1)
        const slice = fileBytes.subarray(start, end + 1)

        return new Response(new Uint8Array(slice), {
          status: 206,
          headers: {
            'Content-Type': contentType,
            'Content-Length': String(slice.byteLength),
            'Content-Range': `bytes ${start}-${end}/${total}`,
            'Accept-Ranges': 'bytes',
            'Cache-Control': 'private, max-age=31536000, immutable'
          }
        })
      }

      return new Response(new Uint8Array(fileBytes), {
        status: 200,
        headers: {
          'Content-Type': contentType,
          'Content-Length': String(total),
          'Accept-Ranges': 'bytes',
          'Cache-Control': 'private, max-age=31536000, immutable'
        }
      })
    } catch {
      return new Response('Internal Server Error', { status: 500 })
    }
  }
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
    if (!avatar?.fileName || !ALLOWED_FILE_RE.test(avatar.fileName)) return false
    return existsSync(join(this.avatarsDir, avatar.fileName))
  }

  /**
   * Called when an isolated account view (both `team` and `standalone`) finishes loading or
   * navigates in-page on `muse.ai`. Schedules bounded SPA retries and starts a low-frequency
   * background watcher so avatar changes made while logged in are picked up automatically.
   */
  handleViewActive(accountId: string, webContents: WebContentsLike): void {
    if (this.disposed || webContents.isDestroyed()) return
    const account = this.store.getAccount(accountId)
    if (!account || resolveAccountProvider(account) !== 'muse') return
    const url = webContents.getURL()
    if (!isMuseOriginUrl(url)) return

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
   * Safe to call on both `team` and `standalone` views.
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
    if (existingPromise) {
      return existingPromise
    }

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
    if (account?.avatar?.fileName && ALLOWED_FILE_RE.test(account.avatar.fileName)) {
      candidates.add(account.avatar.fileName)
    }

    try {
      if (existsSync(this.avatarsDir)) {
        for (const entry of readdirSync(this.avatarsDir)) {
          if (entry.startsWith(`${stem}.`) && ALLOWED_FILE_RE.test(entry)) {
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
        if (existsSync(target)) {
          unlinkSync(target)
        }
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
        void this.syncFromWebContents(accountId, webContents).then((res) => {
          if (res.found) {
            this.clearRetryTimers(accountId)
          }
        })
      }, delayMs)
      timer.unref?.()
      timers.push(timer)
    }

    this.retryTimers.set(accountId, timers)
  }

  private ensurePollWatcher(accountId: string, webContents: WebContentsLike): void {
    if (this.pollIntervalMs <= 0) return
    const prev = this.pollTimers.get(accountId)
    if (prev) {
      clearInterval(prev)
    }

    const timer = setInterval(() => {
      if (this.disposed || webContents.isDestroyed()) {
        this.handleViewDestroyed(accountId)
        return
      }
      if (!isMuseOriginUrl(webContents.getURL())) return
      void this.syncFromWebContents(accountId, webContents)
    }, this.pollIntervalMs)
    timer.unref?.()
    this.pollTimers.set(accountId, timer)
  }

  private clearRetryTimers(accountId: string): void {
    const timers = this.retryTimers.get(accountId)
    if (!timers) return
    for (const timer of timers) {
      clearTimeout(timer)
    }
    this.retryTimers.delete(accountId)
  }

  private async runSyncInternal(
    accountId: string,
    webContents: WebContentsLike,
    force: boolean
  ): Promise<AvatarSyncResult> {
    const account = this.store.getAccount(accountId)
    if (!account) {
      return { found: false, updated: false, reason: 'account_not_found' }
    }
    if (resolveAccountProvider(account) !== 'muse') {
      return { found: false, updated: false, account, reason: 'unsupported_provider' }
    }

    if (webContents.isDestroyed() || !isMuseOriginUrl(webContents.getURL())) {
      return { found: false, updated: false, account, reason: 'not_on_muse_origin' }
    }

    const cachedSource = this.syncedSources.get(accountId)
    const skipSourceUrl =
      !force &&
      cachedSource &&
      cachedSource.webContentsId === webContents.id &&
      this.hasCachedFile(account.avatar)
        ? cachedSource.sourceUrl
        : undefined

    let extracted: ExtractedAvatarPayload | null = null
    try {
      extracted = await webContents.executeJavaScript<ExtractedAvatarPayload>(
        buildAvatarExtractionScript(MAX_AVATAR_BYTES, skipSourceUrl),
        false
      )
    } catch {
      return { found: false, updated: false, account, reason: 'execute_js_failed' }
    }

    if (extracted?.found && extracted.unchangedSource) {
      return { found: true, updated: false, account }
    }

    if (!extracted || !extracted.found || !extracted.base64) {
      return {
        found: false,
        updated: false,
        account,
        reason: extracted?.reason ?? 'avatar_not_found'
      }
    }

    let buffer: Buffer
    try {
      buffer = Buffer.from(extracted.base64, 'base64')
    } catch {
      return { found: false, updated: false, account, reason: 'invalid_base64' }
    }

    if (buffer.length === 0 || buffer.length > MAX_AVATAR_BYTES) {
      return { found: false, updated: false, account, reason: 'invalid_size' }
    }

    const detected = detectAvatarMediaType(buffer, extracted.mimeType)
    if (!detected) {
      return { found: false, updated: false, account, reason: 'unsupported_media_type' }
    }

    const sha256 = createHash('sha256').update(buffer).digest('hex')
    const stem = sanitizeAccountFileStem(accountId)
    const fileName = `${stem}.${detected.ext}`
    const targetPath = join(this.avatarsDir, fileName)

    // Skip disk write & store update when the exact same avatar is already cached on disk.
    const prevAvatar = account.avatar
    if (
      prevAvatar &&
      prevAvatar.sha256 === sha256 &&
      prevAvatar.fileName === fileName &&
      prevAvatar.mimeType === detected.mimeType &&
      prevAvatar.kind === detected.kind &&
      existsSync(targetPath)
    ) {
      if (extracted.sourceUrl) {
        this.syncedSources.set(accountId, {
          webContentsId: webContents.id,
          sourceUrl: extracted.sourceUrl
        })
      }
      return { found: true, updated: false, account }
    }

    // Atomic write to disk so readers never observe a half-written video/image.
    mkdirSync(this.avatarsDir, { recursive: true })
    const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`
    writeFileSync(tmpPath, buffer)
    renameSync(tmpPath, targetPath)

    // Remove stale file if the file extension changed (e.g. png -> webm or mp4).
    if (
      prevAvatar?.fileName &&
      prevAvatar.fileName !== fileName &&
      ALLOWED_FILE_RE.test(prevAvatar.fileName)
    ) {
      const oldPath = join(this.avatarsDir, prevAvatar.fileName)
      if (existsSync(oldPath)) {
        try {
          unlinkSync(oldPath)
        } catch {
          // Best-effort cleanup
        }
      }
    }

    const nextAvatar: AccountAvatar = {
      fileName,
      mimeType: detected.mimeType,
      kind: detected.kind,
      sha256,
      sizeBytes: buffer.length,
      updatedAt: Date.now()
    }

    // Re-check account still exists before persisting metadata (in case deleted mid-extraction).
    if (!this.store.getAccount(accountId)) {
      try {
        unlinkSync(targetPath)
      } catch {
        // ignore
      }
      return { found: false, updated: false, reason: 'account_deleted' }
    }

    const updatedAccount = await this.store.updateAccount(accountId, { avatar: nextAvatar })
    if (extracted.sourceUrl) {
      this.syncedSources.set(accountId, {
        webContentsId: webContents.id,
        sourceUrl: extracted.sourceUrl
      })
    }
    this.onAccountUpdated?.(updatedAccount)
    return { found: true, updated: true, account: updatedAccount }
  }
}
