/**
 * Proxy health probe, Cloudflare trace / JSON IP parser, country -> timezone/locale mapper,
 * cached direct exit IP probe, and pre-launch anti-chain-ban egress verifier.
 *
 * Supports Mainland China chained relay proxies (`relay -> slot -> probe`),
 * multi-endpoint probe fallbacks, and controlled same-slot multi-account IP sharing (1..3).
 */

import {
  suggestGeoProfileForCountry,
  type GeoProfileSuggestion
} from '@shared/geoProfiles'
import { isIP } from 'node:net'
import { performance } from 'node:perf_hooks'
import { detectExitIpCollision, type ExitIpRecord } from '@shared/proxyPool'
import { isLoopbackProxyUrl, resolveChainedRelayUrl } from '@shared/proxyUrl'
import type { ExitIpCollisionCheck, MuseAccount, ProxyProbeResult } from '@shared/types'
import { directFetch, proxyFetch } from './proxyTransport'

const DEFAULT_PROBE_URLS = [
  'https://www.cloudflare.com/cdn-cgi/trace',
  'https://1.1.1.1/cdn-cgi/trace',
  'https://api.ipify.org?format=json',
  'https://www.gstatic.com/generate_204'
] as const

const DEFAULT_TIMEOUT_MS = 8_000
const DEFAULT_DIRECT_IP_TIMEOUT_MS = 3_000
const DEFAULT_BATCH_CONCURRENCY = 5
const DEFAULT_DIRECT_IP_CACHE_TTL_MS = 60_000

export interface ProxyProbeOptions {
  /** Override probe target URLs (primarily for deterministic unit tests). */
  probeUrls?: readonly string[]
  /** Per-attempt timeout in milliseconds (default 8000ms). */
  timeoutMs?: number
  /** Optional Mainland upstream relay proxy URL (e.g. `http://127.0.0.1:7890`). */
  relayProxyUrl?: string
  /** Bypass OS/Electron system proxy when `proxyUrl` is `undefined`. */
  bypassSystemProxy?: boolean
  /** Optional custom fetch implementation for tests. */
  fetchImpl?: (proxyUrl: string | undefined, url: string, init?: RequestInit) => Promise<Response>
}

export { isLoopbackProxyUrl, suggestGeoProfileForCountry, type GeoProfileSuggestion }

export function parseCloudflareTrace(body: string): { exitIp?: string; country?: string } {
  let exitIp: string | undefined
  let country: string | undefined
  for (const rawLine of body.split(/\r?\n/)) {
    const eq = rawLine.indexOf('=')
    if (eq <= 0) continue
    const key = rawLine.slice(0, eq).trim()
    const value = rawLine.slice(eq + 1).trim()
    if (key === 'ip' && isIP(value) !== 0) {
      exitIp = value
    } else if (key === 'loc' && /^[A-Z]{2}$/.test(value)) {
      country = value
    }
  }
  return {
    ...(exitIp ? { exitIp } : {}),
    ...(country ? { country } : {})
  }
}

export function parseJsonIpResponse(body: string): { exitIp?: string; country?: string } {
  try {
    const parsed = JSON.parse(body) as { ip?: unknown; country?: unknown; country_code?: unknown }
    const ip = typeof parsed.ip === 'string' && isIP(parsed.ip.trim()) !== 0 ? parsed.ip.trim() : undefined
    const rawCountry =
      typeof parsed.country === 'string'
        ? parsed.country.trim().toUpperCase()
        : typeof parsed.country_code === 'string'
          ? parsed.country_code.trim().toUpperCase()
          : undefined
    const country = rawCountry && /^[A-Z]{2}$/.test(rawCountry) ? rawCountry : undefined
    return {
      ...(ip ? { exitIp: ip } : {}),
      ...(country ? { country } : {})
    }
  } catch {
    return {}
  }
}

function extractErrorCode(err: unknown): string {
  if (!err || typeof err !== 'object') return ''
  const rec = err as { code?: unknown; cause?: unknown }
  if (typeof rec.code === 'string' && rec.code) return rec.code
  if (rec.cause && typeof rec.cause === 'object') {
    const causeCode = (rec.cause as { code?: unknown }).code
    if (typeof causeCode === 'string' && causeCode) return causeCode
  }
  return ''
}

function collectErrorText(err: unknown): string {
  const parts: string[] = []
  let cur: unknown = err
  for (let depth = 0; depth < 4 && cur; depth += 1) {
    if (cur instanceof Error) {
      if (cur.message) parts.push(cur.message)
      cur = cur.cause
    } else if (typeof cur === 'object') {
      const msg = (cur as { message?: unknown }).message
      if (typeof msg === 'string' && msg) parts.push(msg)
      cur = (cur as { cause?: unknown }).cause
    } else {
      parts.push(String(cur))
      break
    }
  }
  return parts.join(' | ')
}

export function formatProxyProbeError(
  err: unknown,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  relayActive = false
): string {
  const code = extractErrorCode(err)
  const text = collectErrorText(err)
  if (/Relay proxy/i.test(text)) {
    if (code === 'ECONNREFUSED' || /ECONNREFUSED/i.test(text)) {
      return '前置中转代理拒绝连接（请确认 Clash / v2rayN 已启动且端口正确）'
    }
    if (/407|auth/i.test(text)) {
      return '前置中转代理鉴权失败，请检查中转代理用户名和密码'
    }
    return `前置中转代理连接失败：${text.split(' | ')[0]}`
  }
  if (/407|Proxy Authentication Required|proxy auth/i.test(text)) {
    return 'Proxy authentication failed (407): check username and password'
  }
  if (
    code === 'UND_ERR_CONNECT_TIMEOUT' ||
    code === 'ETIMEDOUT' ||
    (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) ||
    /timed?\s*out|aborted/i.test(text)
  ) {
    const secs = Math.max(1, Math.round(timeoutMs / 1000))
    return relayActive
      ? `Proxy connection timed out (>${secs}s via relay)`
      : `Proxy connection timed out (>${secs}s)`
  }
  if (code === 'ECONNREFUSED' || /ECONNREFUSED/i.test(text)) {
    return relayActive
      ? '代理或前置中转拒绝连接（请检查中转端口与海外代理地址）'
      : 'Proxy refused connection (verify host and port)'
  }
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN' || /ENOTFOUND|EAI_AGAIN/i.test(text)) {
    return 'Could not resolve proxy hostname'
  }
  if (code === 'ECONNRESET' || /ECONNRESET|socket hang up/i.test(text)) {
    return 'Proxy connection reset by peer'
  }
  if (/ERR_TLS|CERT_|SSL|self[- ]signed|handshake/i.test(text)) {
    return 'Proxy TLS handshake failed'
  }
  if (/socks/i.test(text) && /auth|not allowed|rejected/i.test(text)) {
    return 'SOCKS5 proxy authentication failed'
  }
  return text.split(' | ')[0] || 'Proxy connection failed'
}

function isFatalProxyFailure(err: unknown): boolean {
  const code = extractErrorCode(err)
  const text = collectErrorText(err)
  return (
    code === 'ECONNREFUSED' ||
    code === 'ENOTFOUND' ||
    code === 'EAI_AGAIN' ||
    /407|Proxy Authentication Required|ECONNREFUSED|ENOTFOUND|socks.*auth|Invalid (?:relay )?proxy URL/i.test(
      text
    )
  )
}

/**
 * Probe connectivity, latency, exit IP, and geo suggestion through the specified proxy URL
 * (optionally chained via `opts.relayProxyUrl`, or direct/system network when `proxyUrl` is `undefined`).
 */
export async function probeProxyUrl(
  proxyUrl: string | undefined,
  opts?: ProxyProbeOptions
): Promise<ProxyProbeResult> {
  const targets = opts?.probeUrls?.length ? opts.probeUrls : DEFAULT_PROBE_URLS
  const timeoutMs = Math.max(500, Math.min(30_000, opts?.timeoutMs ?? DEFAULT_TIMEOUT_MS))
  const effectiveRelay = proxyUrl ? resolveChainedRelayUrl(proxyUrl, opts?.relayProxyUrl) : undefined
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

  let lastError = 'Proxy connection failed'

  for (const targetUrl of targets) {
    const startedAt = performance.now()
    try {
      const response = await fetcher(proxyUrl, targetUrl, {
        method: 'GET',
        redirect: 'manual',
        headers: {
          Accept: 'application/json, text/plain, */*;q=0.1',
          'Cache-Control': 'no-cache'
        },
        signal: AbortSignal.timeout(timeoutMs)
      })
      const latencyMs = Math.max(1, Math.round(performance.now() - startedAt))
      if (response.status === 407) {
        await response.body?.cancel().catch(() => undefined)
        return {
          ok: false,
          error: 'Proxy authentication failed (407): check username and password',
          checkedAt: Date.now()
        }
      }
      if (response.status >= 200 && response.status < 400) {
        let trace: { exitIp?: string; country?: string } = {}
        if (response.status !== 204 && targetUrl.includes('trace')) {
          const text = await response.text().catch(() => '')
          trace = parseCloudflareTrace(text.slice(0, 2048))
        } else if (response.status !== 204 && /ipify|ipinfo|json/i.test(targetUrl)) {
          const text = await response.text().catch(() => '')
          trace = parseJsonIpResponse(text.slice(0, 2048))
        } else {
          await response.body?.cancel().catch(() => undefined)
        }
        const geo = trace.country ? suggestGeoProfileForCountry(trace.country) : undefined
        return {
          ok: true,
          latencyMs,
          ...trace,
          ...(geo ? { suggestedTimezone: geo.timezone, suggestedLocale: geo.locale } : {}),
          checkedAt: Date.now()
        }
      }
      await response.body?.cancel().catch(() => undefined)
      lastError = `Proxy probe returned HTTP ${response.status}`
    } catch (err) {
      lastError = formatProxyProbeError(err, timeoutMs, relayActive)
      if (isFatalProxyFailure(err)) {
        return {
          ok: false,
          error: lastError,
          checkedAt: Date.now()
        }
      }
    }
  }

  return {
    ok: false,
    error: lastError,
    checkedAt: Date.now()
  }
}

let cachedDirectIp: { ip?: string; fetchedAt: number } | undefined

export function clearDirectExitIpCache(): void {
  cachedDirectIp = undefined
}

/**
 * Probe the host machine's direct egress IP (briefly cached) so strict-proxy accounts can
 * verify their proxy actually changed the egress IP.
 *
 * Uses a fast timeout (`3000ms` by default) so Mainland environments where direct Cloudflare
 * access is blocked fail fast without stalling account launch.
 */
export async function getDirectExitIp(
  opts?: ProxyProbeOptions & { cacheTtlMs?: number; forceRefresh?: boolean }
): Promise<string | undefined> {
  const ttl = opts?.cacheTtlMs ?? DEFAULT_DIRECT_IP_CACHE_TTL_MS
  const now = Date.now()
  if (!opts?.forceRefresh && cachedDirectIp && now - cachedDirectIp.fetchedAt < ttl) {
    return cachedDirectIp.ip
  }
  const result = await probeProxyUrl(undefined, {
    ...opts,
    relayProxyUrl: undefined,
    timeoutMs: opts?.timeoutMs ?? DEFAULT_DIRECT_IP_TIMEOUT_MS,
    bypassSystemProxy: true,
    probeUrls: opts?.probeUrls ?? [DEFAULT_PROBE_URLS[0]]
  })
  const ip = result.ok ? result.exitIp : undefined
  cachedDirectIp = { ip, fetchedAt: Date.now() }
  return ip
}

export interface VerifyAccountEgressParams {
  account: MuseAccount
  proxyUrl: string | undefined
  otherAccounts: readonly MuseAccount[]
  enforceExitIpCheck: boolean
  /** Max accounts allowed to share one proxy slot (1..3, default 1 for backward compatibility). */
  maxAccountsPerProxy?: number
  /** Optional Mainland upstream relay proxy URL. */
  relayProxyUrl?: string
  /** Optional explicit direct IP override (if omitted and `strictProxyOnly`, probes host direct IP). */
  directExitIp?: string
  /** Whether to probe host direct IP when `directExitIp` is not supplied (default true). */
  checkDirectIp?: boolean
  probeOptions?: ProxyProbeOptions
}

export interface AccountEgressVerification {
  ok: boolean
  probe?: ProxyProbeResult
  collision: ExitIpCollisionCheck
  directExitIp?: string
  suggestedTimezone?: string
  suggestedLocale?: string
  error?: string
}

/**
 * Pre-launch anti-chain-ban egress verification gate:
 * 1. Probes real `exitIp` & `country` through the account's assigned proxy (and optional relay).
 * 2. When `strictProxyOnly` & `enforceExitIpCheck`, verifies `exitIp !== directExitIp`.
 * 3. Calls `detectExitIpCollision` against all other active/recent accounts; allows intentional
 *    same-slot sharing up to `maxAccountsPerProxy` (1..3) while blocking cross-slot collisions.
 * 4. Maps detected `country` to suggested `timezone` & `locale`.
 */
export async function verifyAccountEgress(
  params: VerifyAccountEgressParams
): Promise<AccountEgressVerification> {
  const { account, proxyUrl, otherAccounts, enforceExitIpCheck } = params

  if (account.strictProxyOnly && !proxyUrl?.trim()) {
    const message = 'Strict proxy mode requires an assigned proxy; direct egress is blocked'
    return {
      ok: false,
      collision: { ok: false, reason: 'probe_failed', message },
      error: message
    }
  }

  const mergedProbeOptions: ProxyProbeOptions = {
    ...params.probeOptions,
    relayProxyUrl: params.relayProxyUrl ?? params.probeOptions?.relayProxyUrl
  }

  const probe = await probeProxyUrl(proxyUrl, mergedProbeOptions)
  if (!probe.ok) {
    const message = probe.error ?? 'Proxy egress probe failed'
    return {
      ok: false,
      probe,
      collision: { ok: false, reason: 'probe_failed', message },
      error: message
    }
  }

  const loopbackProxy = isLoopbackProxyUrl(proxyUrl)

  let directExitIp = loopbackProxy ? undefined : params.directExitIp
  if (
    !loopbackProxy &&
    enforceExitIpCheck &&
    account.strictProxyOnly &&
    !directExitIp &&
    params.checkDirectIp !== false
  ) {
    directExitIp = await getDirectExitIp({
      ...params.probeOptions,
      relayProxyUrl: undefined
    }).catch(() => undefined)
  }

  const others: ExitIpRecord[] = otherAccounts
    .filter((other) => other.id !== account.id && Boolean(other.lastVerifiedExitIp))
    .map((other) => ({
      accountId: other.id,
      accountName: other.name,
      exitIp: other.lastVerifiedExitIp,
      proxySlotId: other.proxySlotId
    }))

  if (enforceExitIpCheck) {
    const collision = detectExitIpCollision({
      accountId: account.id,
      proxySlotId: account.proxySlotId,
      exitIp: probe.exitIp,
      directExitIp: account.strictProxyOnly && !loopbackProxy ? directExitIp : undefined,
      otherAccounts: others,
      maxAccountsPerProxy: params.maxAccountsPerProxy
    })
    if (!collision.ok) {
      return {
        ok: false,
        probe,
        collision,
        directExitIp,
        suggestedTimezone: probe.suggestedTimezone,
        suggestedLocale: probe.suggestedLocale,
        error: collision.message ?? 'Exit IP verification blocked launch'
      }
    }
    return {
      ok: true,
      probe,
      collision,
      directExitIp,
      suggestedTimezone: probe.suggestedTimezone,
      suggestedLocale: probe.suggestedLocale
    }
  }

  return {
    ok: true,
    probe,
    collision: { ok: true, exitIp: probe.exitIp, directExitIp },
    directExitIp,
    suggestedTimezone: probe.suggestedTimezone,
    suggestedLocale: probe.suggestedLocale
  }
}

/**
 * Run async proxy checks with bounded concurrency to avoid socket starvation.
 */
export async function runWithConcurrency<T, R>(
  items: readonly T[],
  worker: (item: T) => Promise<R>,
  concurrency = DEFAULT_BATCH_CONCURRENCY
): Promise<R[]> {
  if (items.length === 0) return []
  const limit = Math.max(1, Math.min(concurrency, items.length))
  const results = new Array<R>(items.length)
  let nextIndex = 0
  const runWorker = async (): Promise<void> => {
    while (true) {
      const idx = nextIndex
      nextIndex += 1
      if (idx >= items.length) return
      results[idx] = await worker(items[idx]!)
    }
  }
  await Promise.all(Array.from({ length: limit }, () => runWorker()))
  return results
}
