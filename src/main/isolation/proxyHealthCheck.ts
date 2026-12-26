/**
 * Proxy health probe, Cloudflare trace / JSON IP parser, country -> timezone/locale mapper,
 * cached direct exit IP probe, and pre-launch anti-chain-ban egress verifier.
 *
 * Supports Mainland China chained relay proxies (`relay -> slot -> probe`),
 * multi-endpoint probe fallbacks, and controlled same-slot multi-account IP sharing (1..3).
 */

import { suggestGeoProfileForCountry, type GeoProfileSuggestion } from '@shared/geoProfiles'
import { isIP } from 'node:net'
import { performance } from 'node:perf_hooks'
import { setTimeout as sleep } from 'node:timers/promises'
import { detectExitIpCollision, type ExitIpRecord } from '@shared/proxyIpUsage'
import {
  clampMaxAccountsPerProxy,
  DEFAULT_MAX_ACCOUNTS_PER_PROXY,
  UNLIMITED_ACCOUNTS_PER_PROXY
} from '@shared/proxyPool'
import { isLoopbackProxyUrl, resolveChainedRelayUrl } from '@shared/proxyUrl'
import type {
  CnLeakCheckResult,
  ExitIpCollisionCheck,
  MuseAccount,
  ProxyProbeResult
} from '@shared/types'
import { readCoreDialError } from './coreDialErrors'
import { directFetch, proxyFetch } from './proxyTransport'

const DEFAULT_PROBE_URLS = [
  'https://www.cloudflare.com/cdn-cgi/trace',
  'https://1.1.1.1/cdn-cgi/trace',
  'https://api.ipify.org?format=json',
  'https://www.gstatic.com/generate_204'
] as const

export const INSTAGRAM_CN_LEAK_URL = 'https://www.instagram.com/accounts/signup/phone/'
export const INSTAGRAM_CN_LEAK_UA = 'Mozilla/5.0 Mobile'

const REACHABILITY_URLS = [
  'https://www.gstatic.com/generate_204',
  'https://www.cloudflare.com/cdn-cgi/trace',
  'https://1.1.1.1/cdn-cgi/trace',
  'https://api.ipify.org?format=json'
] as const
/**
 * How long a node may take to answer. Shared by the settings page, subscription import, launch, failover and
 * the health check, so opening an account is not stricter than testing its node.
 */
export const NODE_CONNECT_TIMEOUT_MS = 12_000
const REACHABILITY_FALLBACK_DELAY_MS = 1_500
/** A failure slower than this is a dial timeout, not a refusal: the node may still be finishing its handshake. */
const REACHABILITY_SLOW_FAILURE_MS = 3_000
const DEFAULT_TIMEOUT_MS = 8_000
const DEFAULT_CN_LEAK_TIMEOUT_MS = 20_000
const DEFAULT_DIRECT_IP_TIMEOUT_MS = 3_000
const DEFAULT_BATCH_CONCURRENCY = 5
const DEFAULT_DIRECT_IP_CACHE_TTL_MS = 60_000
const IG_COUNTRY_CODE_RE = /"country_code"\s*:\s*"([A-Z]{2})"/

export interface ProxyProbeOptions {
  /** Override probe target URLs (primarily for deterministic unit tests). */
  probeUrls?: readonly string[]
  /** Per-attempt timeout in milliseconds (default 8000ms). */
  timeoutMs?: number
  /** Optional Mainland upstream relay proxy URL (e.g. `http://127.0.0.1:7890`). */
  relayProxyUrl?: string
  /** Bypass OS/Electron system proxy when `proxyUrl` is `undefined`. */
  bypassSystemProxy?: boolean
  /** Run Instagram `country_code` CN geo-leak ("送中") check after connectivity succeeds. */
  checkCnLeak?: boolean
  /** Override Instagram CN-leak target URL (primarily for unit tests). */
  cnLeakUrl?: string
  /** Timeout in ms for Instagram CN-leak check (default 20000ms). */
  cnLeakTimeoutMs?: number
  /** Give up after one reachability check of `timeoutMs` instead of waiting for every target to time out. */
  failFast?: boolean
  /** Optional custom fetch implementation for tests. */
  fetchImpl?: (proxyUrl: string | undefined, url: string, init?: RequestInit) => Promise<Response>
}

export { isLoopbackProxyUrl, suggestGeoProfileForCountry, type GeoProfileSuggestion }

/**
 * Extract ISO-3166-1 alpha-2 `country_code` from Instagram's `/accounts/signup/phone/` HTML.
 * Matches the exact pattern: `"country_code"\s*:\s*"[A-Z]{2}"`.
 */
export function parseInstagramCountryCode(body: string): string | undefined {
  const match = IG_COUNTRY_CODE_RE.exec(body)
  return match?.[1]
}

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
    const ip =
      typeof parsed.ip === 'string' && isIP(parsed.ip.trim()) !== 0 ? parsed.ip.trim() : undefined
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

  let lastError = 'Proxy connection failed'
  const probeStartedAt = Date.now()
  const failed = async (): Promise<ProxyProbeResult> => ({
    ok: false,
    error: (await readCoreDialError(proxyUrl, probeStartedAt)) ?? lastError,
    checkedAt: Date.now()
  })

  if (opts?.failFast && proxyUrl) {
    const reachable = await checkProxyReachable(proxyUrl, {
      timeoutMs,
      relayProxyUrl: opts.relayProxyUrl,
      fetchImpl: opts.fetchImpl
    })
    if (!reachable.ok) {
      return { ok: false, error: reachable.error ?? lastError, checkedAt: Date.now() }
    }
  }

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
        let cnLeak: CnLeakCheckResult | undefined
        if (opts?.checkCnLeak) {
          cnLeak = await probeInstagramCnLeak(proxyUrl, {
            relayProxyUrl: opts.relayProxyUrl,
            bypassSystemProxy: opts.bypassSystemProxy,
            cnLeakUrl: opts.cnLeakUrl,
            timeoutMs: opts.cnLeakTimeoutMs,
            fetchImpl: opts.fetchImpl
          })
        }
        return {
          ok: true,
          latencyMs,
          ...trace,
          ...(geo ? { suggestedTimezone: geo.timezone, suggestedLocale: geo.locale } : {}),
          ...(cnLeak
            ? {
                cnLeakStatus: cnLeak.status,
                igCountryCode: cnLeak.countryCode,
                cnLeakError: cnLeak.error
              }
            : {}),
          checkedAt: Date.now()
        }
      }
      await response.body?.cancel().catch(() => undefined)
      lastError = `Proxy probe returned HTTP ${response.status}`
    } catch (err) {
      lastError = formatProxyProbeError(err, timeoutMs, relayActive)
      if (isFatalProxyFailure(err)) return await failed()
    }
  }

  return await failed()
}

export interface ProxyReachabilityOptions {
  relayProxyUrl?: string
  timeoutMs?: number
  /** Delay before the fallback targets are tried alongside the first one. */
  fallbackDelayMs?: number
  /** Failures slower than this are retried until `timeoutMs`; faster ones are final. */
  slowFailureMs?: number
  urls?: readonly string[]
  fetchImpl?: ProxyProbeOptions['fetchImpl']
}

/**
 * Cheap "does this node still forward traffic" check: one tiny request, plus fallback targets when the first
 * is slow or blocked by the node. Any answer from any target counts; no exit IP or geo lookup is made.
 * Refused requests fail at once; slow ones are retried until `timeoutMs`, because the core gives up on a single
 * dial after about 5 s while a node's first handshake can take longer.
 */
export async function checkProxyReachable(
  proxyUrl: string,
  opts?: ProxyReachabilityOptions
): Promise<{ ok: boolean; error?: string }> {
  const timeoutMs = opts?.timeoutMs ?? NODE_CONNECT_TIMEOUT_MS
  const fallbackDelayMs = opts?.fallbackDelayMs ?? REACHABILITY_FALLBACK_DELAY_MS
  const slowFailureMs = opts?.slowFailureMs ?? REACHABILITY_SLOW_FAILURE_MS
  const relayActive = Boolean(resolveChainedRelayUrl(proxyUrl, opts?.relayProxyUrl))
  const fetcher =
    opts?.fetchImpl ??
    ((url: string | undefined, target: string, init?: RequestInit) =>
      proxyFetch(url, target, init, { relayProxyUrl: opts?.relayProxyUrl }))
  const checkStartedAt = Date.now()
  const done = new AbortController()
  const signal = AbortSignal.any([done.signal, AbortSignal.timeout(timeoutMs)])

  const request = async (target: string): Promise<void> => {
    const response = await fetcher(proxyUrl, target, { method: 'GET', redirect: 'manual', signal })
    await response.body?.cancel().catch(() => undefined)
    if (response.status === 407) throw new Error('407 Proxy Authentication Required')
    if (response.status === 502 || response.status === 503 || response.status === 504) {
      throw new Error(`Proxy returned HTTP ${response.status}`)
    }
  }
  const attempt = async (target: string, delayMs: number): Promise<void> => {
    if (delayMs > 0) await sleep(delayMs, undefined, { signal })
    while (true) {
      const startedAt = performance.now()
      try {
        return await request(target)
      } catch (err) {
        if (signal.aborted || performance.now() - startedAt < slowFailureMs) throw err
      }
    }
  }

  try {
    await Promise.any(
      (opts?.urls ?? REACHABILITY_URLS).map((url, index) =>
        attempt(url, index === 0 ? 0 : fallbackDelayMs)
      )
    )
    return { ok: true }
  } catch (err) {
    const first = err instanceof AggregateError ? err.errors[0] : err
    const cause = await readCoreDialError(proxyUrl, checkStartedAt)
    return { ok: false, error: cause ?? formatProxyProbeError(first, timeoutMs, relayActive) }
  } finally {
    done.abort()
  }
}

export interface InstagramCnLeakProbeOptions {
  relayProxyUrl?: string
  bypassSystemProxy?: boolean
  cnLeakUrl?: string
  timeoutMs?: number
  fetchImpl?: (proxyUrl: string | undefined, url: string, init?: RequestInit) => Promise<Response>
}

async function readStreamForInstagramCountryCode(
  response: Response,
  maxBytes = 1_500_000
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
      const chunkText = decoder.decode(value, { stream: true })
      const windowText = tail + chunkText
      const found = parseInstagramCountryCode(windowText)
      if (found) {
        await reader.cancel().catch(() => undefined)
        return found
      }
      tail = windowText.length > 128 ? windowText.slice(-128) : windowText
      if (bytesRead >= maxBytes) {
        await reader.cancel().catch(() => undefined)
        break
      }
    }
    const finalChunk = decoder.decode()
    if (finalChunk) {
      return parseInstagramCountryCode(tail + finalChunk)
    }
    return undefined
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
 *
 * Streams the response and cancels as soon as `"country_code":"XX"` is seen to stay fast on slow/OpenVPN nodes.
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
    checkCnLeak: false,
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
  /**
   * Block launch when the proxy exit IP equals the host's current direct/TUN exit IP.
   * Defaults to `true` when omitted for direct unit-test compatibility, while AppStore defaults
   * `isolation.blockDirectIpMatch` to `false` so accounts can intentionally share the host TUN node.
   */
  blockDirectIpMatch?: boolean
  /** True when `proxyUrl` points to MuseIsle's own built-in core loopback listener (so direct-IP check still applies when enabled). */
  isManagedCoreTunnel?: boolean
  /** Run Instagram CN geo-leak ("送中") detection during pre-launch verification. */
  checkCnLeak?: boolean
  /** Block account launch when Instagram reports `country_code === 'CN'`. */
  blockCnLeakedProxy?: boolean
  probeOptions?: ProxyProbeOptions
}

export interface AccountEgressVerification {
  ok: boolean
  probe?: ProxyProbeResult
  collision: ExitIpCollisionCheck
  cnLeakBlocked?: boolean
  directExitIp?: string
  suggestedTimezone?: string
  suggestedLocale?: string
  error?: string
}

/**
 * Pre-launch anti-chain-ban egress verification gate:
 * 1. Probes real `exitIp` & `country` through the account's assigned proxy (and optional relay).
 * 2. Optionally checks Instagram `country_code` ("送中") and blocks launch if `blockCnLeakedProxy` is enabled.
 * 3. When `strictProxyOnly`, `enforceExitIpCheck`, and `blockDirectIpMatch !== false`, verifies `exitIp !== directExitIp`.
 * 4. Calls `detectExitIpCollision` against all other active/recent accounts; allows unlimited sharing when
 *    `maxAccountsPerProxy === 0` or caps up to `1..3`.
 * 5. Maps detected `country` to suggested `timezone` & `locale`.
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

  const shouldCheckCnLeak = Boolean(
    params.checkCnLeak || params.blockCnLeakedProxy || params.probeOptions?.checkCnLeak
  )
  const mergedProbeOptions: ProxyProbeOptions = {
    timeoutMs: NODE_CONNECT_TIMEOUT_MS,
    ...params.probeOptions,
    relayProxyUrl: params.relayProxyUrl ?? params.probeOptions?.relayProxyUrl,
    checkCnLeak: shouldCheckCnLeak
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

  if (params.blockCnLeakedProxy && probe.cnLeakStatus === 'cn_leaked') {
    const message = `检测到代理节点已送中（Instagram country_code: ${probe.igCountryCode ?? 'CN'}），已触发防连坐拦截`
    return {
      ok: false,
      probe,
      cnLeakBlocked: true,
      collision: { ok: false, exitIp: probe.exitIp, reason: 'probe_failed', message },
      suggestedTimezone: probe.suggestedTimezone,
      suggestedLocale: probe.suggestedLocale,
      error: message
    }
  }

  const skipDirectIpDueToLoopback = !params.isManagedCoreTunnel && isLoopbackProxyUrl(proxyUrl)
  const shouldEnforceDirectIpMatch =
    params.blockDirectIpMatch !== false && account.strictProxyOnly && !skipDirectIpDueToLoopback

  // The node works but blocks every IP lookup site: only refuse it when a rule has to compare the exit IP.
  if (enforceExitIpCheck && !probe.exitIp) {
    const hasSharingLimit =
      clampMaxAccountsPerProxy(params.maxAccountsPerProxy, DEFAULT_MAX_ACCOUNTS_PER_PROXY) !==
      UNLIMITED_ACCOUNTS_PER_PROXY
    if (!hasSharingLimit && !shouldEnforceDirectIpMatch) {
      return { ok: true, probe, collision: { ok: true } }
    }
    const rule = hasSharingLimit ? '每个 IP 的账号上限' : '拦截与本机当前出口 IP 相同'
    const message = `节点可以连通，但查不到它的出口 IP，无法核对「${rule}」，已拦截启动。请更换节点，或在设置中关闭该限制`
    return {
      ok: false,
      probe,
      collision: { ok: false, reason: 'probe_failed', message },
      error: message
    }
  }

  let directExitIp = shouldEnforceDirectIpMatch ? params.directExitIp : undefined
  if (
    shouldEnforceDirectIpMatch &&
    enforceExitIpCheck &&
    !directExitIp &&
    params.checkDirectIp !== false
  ) {
    directExitIp = await getDirectExitIp({
      ...params.probeOptions,
      relayProxyUrl: undefined,
      checkCnLeak: false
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
      directExitIp: shouldEnforceDirectIpMatch ? directExitIp : undefined,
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
