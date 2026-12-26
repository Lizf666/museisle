/**
 * Instagram CN geo-leak ("送中") streaming detector.
 *
 * Streams Instagram's mobile signup page and aborts as soon as `"country_code":"XX"` is parsed
 * so slow/OpenVPN nodes stay responsive.
 *
 * Responsibility: probe and parse Instagram country_code for CN-leak detection
 * Features: CN-leak detection ("送中")
 * Depends on: proxyUrl, probeErrors, proxyTransport
 */

import { resolveChainedRelayUrl } from '@shared/proxyUrl'
import type { CnLeakCheckResult } from '@shared/types'
import { formatProxyProbeError } from './probeErrors'
import { directFetch, proxyFetch } from './proxyTransport'

export const INSTAGRAM_CN_LEAK_URL = 'https://www.instagram.com/accounts/signup/phone/'
export const INSTAGRAM_CN_LEAK_UA = 'Mozilla/5.0 Mobile'

const DEFAULT_CN_LEAK_TIMEOUT_MS = 20_000
const IG_COUNTRY_CODE_RE = /"country_code"\s*:\s*"([A-Z]{2})"/
const MAX_STREAM_SCAN_BYTES = 1_500_000
const STREAM_WINDOW_TAIL_CHARS = 128

export interface InstagramCnLeakProbeOptions {
  relayProxyUrl?: string
  bypassSystemProxy?: boolean
  cnLeakUrl?: string
  timeoutMs?: number
  fetchImpl?: (proxyUrl: string | undefined, url: string, init?: RequestInit) => Promise<Response>
}

/**
 * Extract ISO-3166-1 alpha-2 `country_code` from Instagram's `/accounts/signup/phone/` HTML.
 * Matches the exact pattern: `"country_code"\s*:\s*"[A-Z]{2}"`.
 */
export function parseInstagramCountryCode(body: string): string | undefined {
  const match = IG_COUNTRY_CODE_RE.exec(body)
  return match?.[1]
}

async function readStreamForInstagramCountryCode(
  response: Response,
  maxBytes = MAX_STREAM_SCAN_BYTES
): Promise<string | undefined> {
  if (!response.body || typeof response.body.getReader !== 'function') {
    const text = await response.text().catch(() => '')
    return parseInstagramCountryCode(text)
  }

  const reader = response.body.getReader()
  const decoder = new TextDecoder('utf-8', { fatal: false })
  let tail = ''
  let bytesRead = 0

  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      if (!value || value.byteLength === 0) continue
      bytesRead += value.byteLength
      const windowText = tail + decoder.decode(value, { stream: true })
      const found = parseInstagramCountryCode(windowText)
      if (found) {
        await reader.cancel().catch(() => undefined)
        return found
      }
      tail =
        windowText.length > STREAM_WINDOW_TAIL_CHARS
          ? windowText.slice(-STREAM_WINDOW_TAIL_CHARS)
          : windowText
      if (bytesRead >= maxBytes) {
        await reader.cancel().catch(() => undefined)
        break
      }
    }
    const finalChunk = decoder.decode()
    return finalChunk ? parseInstagramCountryCode(tail + finalChunk) : undefined
  } finally {
    try {
      reader.releaseLock()
    } catch {
      // Ignore release errors after cancel.
    }
  }
}

/**
 * Probe Instagram's mobile signup page to detect CN geo-leak ("送中").
 *
 * Equivalent to:
 * `curl -s 'https://www.instagram.com/accounts/signup/phone/' -H 'User-Agent: Mozilla/5.0 Mobile' | grep -oE '"country_code"[[:space:]]*:[[:space:]]*"[A-Z]{2}"'`
 */
export async function probeInstagramCnLeak(
  proxyUrl: string | undefined,
  opts?: InstagramCnLeakProbeOptions
): Promise<CnLeakCheckResult> {
  const targetUrl = opts?.cnLeakUrl || INSTAGRAM_CN_LEAK_URL
  const timeoutMs = Math.max(1_000, Math.min(30_000, opts?.timeoutMs ?? DEFAULT_CN_LEAK_TIMEOUT_MS))
  const effectiveRelay = proxyUrl
    ? resolveChainedRelayUrl(proxyUrl, opts?.relayProxyUrl)
    : undefined
  const relayActive = Boolean(effectiveRelay)
  const fetcher =
    opts?.fetchImpl ??
    ((url: string | undefined, target: string, init?: RequestInit) => {
      if (!url?.trim() && opts?.bypassSystemProxy) {
        return directFetch(target, init)
      }
      return proxyFetch(url, target, init, {
        relayProxyUrl: opts?.relayProxyUrl
      })
    })

  try {
    const response = await fetcher(proxyUrl, targetUrl, {
      method: 'GET',
      redirect: 'follow',
      headers: {
        'User-Agent': INSTAGRAM_CN_LEAK_UA,
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9',
        'Cache-Control': 'no-cache'
      },
      signal: AbortSignal.timeout(timeoutMs)
    })

    if (response.status >= 400) {
      await response.body?.cancel().catch(() => undefined)
      return {
        status: 'unknown',
        isCnLeaked: false,
        error: `Instagram 返回 HTTP ${response.status}`,
        checkedAt: Date.now()
      }
    }

    const code = await readStreamForInstagramCountryCode(response)
    if (!code) {
      return {
        status: 'unknown',
        isCnLeaked: false,
        error: 'Instagram 页面未包含 country_code 字段',
        checkedAt: Date.now()
      }
    }

    const isCnLeaked = code === 'CN'
    return {
      status: isCnLeaked ? 'cn_leaked' : 'clean',
      countryCode: code,
      isCnLeaked,
      checkedAt: Date.now()
    }
  } catch (err) {
    return {
      status: 'unknown',
      isCnLeaked: false,
      error: `送中检测失败：${formatProxyProbeError(err, timeoutMs, relayActive)}`,
      checkedAt: Date.now()
    }
  }
}
