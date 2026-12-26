/**
 * Avatar media magic-byte detection, extraction script builder, and `museisle-avatar://` protocol handler.
 *
 * Responsibility: inspect avatar media buffers, generate read-only extraction scripts, and serve cached avatars with Range support
 * Features: Muse avatar local caching, offline video/image serving
 * Depends on: node:crypto, node:fs, node:path
 */

import { createHash } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { basename, resolve } from 'node:path'
import type { AccountAvatarKind } from '@shared/types'

export const AVATAR_PROTOCOL_SCHEME = 'museisle-avatar'
export const AVATAR_PROTOCOL_HOST = 'cache'
export const MAX_AVATAR_BYTES = 16 * 1024 * 1024 // 16 MiB safety cap
export const ALLOWED_AVATAR_FILE_RE = /^[a-zA-Z0-9_-]+\.(webm|mp4|ogv|png|jpg|jpeg|webp|gif|avif)$/

const EXT_TO_MIME: Readonly<Record<string, string>> = {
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

export interface DetectedMediaType {
  mimeType: string
  ext: string
  kind: AccountAvatarKind
}

// A Map, not a plain object: the type is reported by the page and may be `constructor`.
const REPORTED_MIME_TYPES: ReadonlyMap<string, DetectedMediaType> = new Map([
  ['video/webm', { mimeType: 'video/webm', ext: 'webm', kind: 'video' }],
  ['video/mp4', { mimeType: 'video/mp4', ext: 'mp4', kind: 'video' }],
  ['video/quicktime', { mimeType: 'video/mp4', ext: 'mp4', kind: 'video' }],
  ['video/ogg', { mimeType: 'video/ogg', ext: 'ogv', kind: 'video' }],
  ['image/png', { mimeType: 'image/png', ext: 'png', kind: 'image' }],
  ['image/jpeg', { mimeType: 'image/jpeg', ext: 'jpg', kind: 'image' }],
  ['image/jpg', { mimeType: 'image/jpeg', ext: 'jpg', kind: 'image' }],
  ['image/webp', { mimeType: 'image/webp', ext: 'webp', kind: 'image' }],
  ['image/gif', { mimeType: 'image/gif', ext: 'gif', kind: 'image' }],
  ['image/avif', { mimeType: 'image/avif', ext: 'avif', kind: 'image' }]
])

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const WEBM_MAGIC = Buffer.from([0x1a, 0x45, 0xdf, 0xa3])
const JPEG_MAGIC = Buffer.from([0xff, 0xd8, 0xff])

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

function detectMagicBytesMediaType(buffer: Buffer): DetectedMediaType | null {
  if (buffer.subarray(0, 4).equals(WEBM_MAGIC)) {
    return { mimeType: 'video/webm', ext: 'webm', kind: 'video' }
  }
  if (buffer.toString('ascii', 4, 8) === 'ftyp') {
    const brand = buffer.toString('ascii', 8, 12)
    return brand === 'avif' || brand === 'avis'
      ? { mimeType: 'image/avif', ext: 'avif', kind: 'image' }
      : { mimeType: 'video/mp4', ext: 'mp4', kind: 'video' }
  }
  if (buffer.toString('ascii', 0, 4) === 'OggS') {
    return { mimeType: 'video/ogg', ext: 'ogv', kind: 'video' }
  }
  if (buffer.subarray(0, 8).equals(PNG_MAGIC)) {
    return { mimeType: 'image/png', ext: 'png', kind: 'image' }
  }
  if (buffer.subarray(0, 3).equals(JPEG_MAGIC)) {
    return { mimeType: 'image/jpeg', ext: 'jpg', kind: 'image' }
  }
  const gifHeader = buffer.toString('ascii', 0, 6)
  if (gifHeader === 'GIF87a' || gifHeader === 'GIF89a') {
    return { mimeType: 'image/gif', ext: 'gif', kind: 'image' }
  }
  if (buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP') {
    return { mimeType: 'image/webp', ext: 'webp', kind: 'image' }
  }
  return null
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
  const byMagic = detectMagicBytesMediaType(buffer)
  if (byMagic) return byMagic
  const normalizedMime = (reportedMimeType ?? '').split(';')[0]?.trim().toLowerCase() ?? ''
  return REPORTED_MIME_TYPES.get(normalizedMime) ?? null
}

export function sanitizeAccountFileStem(accountId: string): string {
  const cleaned = accountId.replace(/[^a-zA-Z0-9_-]/g, '')
  if (cleaned.length > 0 && cleaned === accountId) return cleaned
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

function parseSingleByteRange(
  rangeHeader: string,
  total: number
): { start: number; end: number } | null {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim())
  if (!match) return null

  const startStr = match[1] ?? ''
  const endStr = match[2] ?? ''
  let start = 0
  let end = total - 1

  if (startStr === '' && endStr !== '') {
    const suffixLen = Number.parseInt(endStr, 10)
    if (!Number.isFinite(suffixLen) || suffixLen <= 0) return null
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
    return null
  }
  return { start, end: Math.min(end, total - 1) }
}

function resolveAvatarFilePath(
  requestUrl: string,
  rootDir: string
): { ok: true; fullPath: string; fileName: string } | { ok: false; response: Response } {
  const url = new URL(requestUrl)
  if (url.protocol !== `${AVATAR_PROTOCOL_SCHEME}:`) {
    return { ok: false, response: new Response('Forbidden', { status: 403 }) }
  }
  const rawName = decodeURIComponent(url.pathname.replace(/^\/+/, ''))
  const fileName = basename(rawName)
  if (!fileName || fileName !== rawName || !ALLOWED_AVATAR_FILE_RE.test(fileName)) {
    return { ok: false, response: new Response('Not Found', { status: 404 }) }
  }
  const fullPath = resolve(rootDir, fileName)
  if (!fullPath.startsWith(rootDir)) {
    return { ok: false, response: new Response('Forbidden', { status: 403 }) }
  }
  if (!existsSync(fullPath) || !statSync(fullPath).isFile()) {
    return { ok: false, response: new Response('Not Found', { status: 404 }) }
  }
  return { ok: true, fullPath, fileName }
}

/**
 * Create an Electron `protocol.handle('museisle-avatar', ...)` callback that reads cached avatar
 * files directly from disk with strict path validation and HTTP `Range` (`206`) streaming support.
 */
export function createAvatarProtocolHandler(avatarsDir: string): (request: Request) => Response {
  const rootDir = resolve(avatarsDir)

  return (request: Request): Response => {
    try {
      const resolved = resolveAvatarFilePath(request.url, rootDir)
      if (!resolved.ok) return resolved.response

      const ext = resolved.fileName.split('.').pop()?.toLowerCase() ?? ''
      const contentType = EXT_TO_MIME[ext] ?? 'application/octet-stream'
      const fileBytes = readFileSync(resolved.fullPath)
      const total = fileBytes.byteLength
      const rangeHeader = request.headers.get('range') ?? request.headers.get('Range')

      if (rangeHeader) {
        const range = parseSingleByteRange(rangeHeader, total)
        if (!range) {
          return new Response('Range Not Satisfiable', {
            status: 416,
            headers: { 'Content-Range': `bytes */${total}` }
          })
        }
        const slice = fileBytes.subarray(range.start, range.end + 1)
        return new Response(new Uint8Array(slice), {
          status: 206,
          headers: {
            'Content-Type': contentType,
            'Content-Length': String(slice.byteLength),
            'Content-Range': `bytes ${range.start}-${range.end}/${total}`,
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
