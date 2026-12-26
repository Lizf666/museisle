/**
 * Proxy connectivity probe, Cloudflare trace / JSON IP parser, reachability race check,
 * cached direct exit IP probe, and bounded concurrency helper.
 *
 * Responsibility: probe proxy connectivity, latency, exit IP, geo suggestion, and reachability
 * Features: proxy health check, dead-node detection, direct IP comparison
 * Depends on: node:net, node:perf_hooks, node:timers/promises, geoProfiles, proxyUrl, coreDialErrors, probeErrors, cnLeakProbe, proxyTransport
 */

import { isIP } from 'node:net'
import { performance } from 'node:perf_hooks'
import { setTimeout as sleep } from 'node:timers/promises'
import { suggestGeoProfileForCountry, type GeoProfileSuggestion } from '@shared/geoProfiles'
import { isLoopbackProxyUrl, resolveChainedRelayUrl } from '@shared/proxyUrl'
import type { CnLeakCheckResult, ProxyProbeResult } from '@shared/types'
import { probeInstagramCnLeak } from './cnLeakProbe'
import { readCoreDialError } from './coreDialErrors'
import { formatProxyProbeError, isFatalProxyFailure } from './probeErrors'
import { directFetch, proxyFetch } from './proxyTransport'

const DEFAULT_PROBE_URLS = [
  'https://www.cloudflare.com/cdn-cgi/trace',
  'https://1.1.1.1/cdn-cgi/trace',
  'https://api.ipify.org?format=json',
  'https://www.gstatic.com/generate_204'
] as const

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
const DEFAULT_DIRECT_IP_TIMEOUT_MS = 3_000
const DEFAULT_BATCH_CONCURRENCY = 5
const DEFAULT_DIRECT_IP_CACHE_TTL_MS = 60_000
const MAX_TRACE_PARSE_CHARS = 2_048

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

async function parseTraceFromResponse(
  response: Response,
  targetUrl: string
): Promise<{ exitIp?: string; country?: string }> {
  if (response.status === 204) {
    await response.body?.cancel().catch(() => undefined)
    return {}
  }
  if (targetUrl.includes('trace')) {
    const text = await response.text().catch(() => '')
    return parseCloudflareTrace(text.slice(0, MAX_TRACE_PARSE_CHARS))
  }
  if (/ipify|ipinfo|json/i.test(targetUrl)) {
    const text = await response.text().catch(() => '')
    return parseJsonIpResponse(text.slice(0, MAX_TRACE_PARSE_CHARS))
  }
  await response.body?.cancel().catch(() => undefined)
  return {}
}

function buildProbeSuccessResult(params: {
  latencyMs: number
  trace: { exitIp?: string; country?: string }
  cnLeak?: CnLeakCheckResult
}): ProxyProbeResult {
  const { latencyMs, trace, cnLeak } = params
  const geo = trace.country ? suggestGeoProfileForCountry(trace.country) : undefined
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

function createProbeFetcher(
  opts?: ProxyProbeOptions
): (proxyUrl: string | undefined, url: string, init?: RequestInit) => Promise<Response> {
  if (opts?.fetchImpl) return opts.fetchImpl
  return (url, target, init) => {
    if (!url?.trim() && opts?.bypassSystemProxy) {
      return directFetch(target, init)
    }
    return proxyFetch(url, target, init, { relayProxyUrl: opts?.relayProxyUrl })
  }
}

async function probeSingleTarget(params: {
  proxyUrl: string | undefined
  targetUrl: string
  timeoutMs: number
  fetcher: (proxyUrl: string | undefined, url: string, init?: RequestInit) => Promise<Response>
  opts?: ProxyProbeOptions
}): Promise<{ done: true; result: ProxyProbeResult } | { done: false; error: string }> {
  const { proxyUrl, targetUrl, timeoutMs, fetcher, opts } = params
  const startedAt = performance.now()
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
      done: true,
      result: {
        ok: false,
        error: 'Proxy authentication failed (407): check username and password',
        checkedAt: Date.now()
      }
    }
  }
  if (response.status >= 200 && response.status < 400) {
    const trace = await parseTraceFromResponse(response, targetUrl)
    const cnLeak = opts?.checkCnLeak
      ? await probeInstagramCnLeak(proxyUrl, {
          relayProxyUrl: opts.relayProxyUrl,
          bypassSystemProxy: opts.bypassSystemProxy,
          cnLeakUrl: opts.cnLeakUrl,
          timeoutMs: opts.cnLeakTimeoutMs,
          fetchImpl: opts.fetchImpl
        })
      : undefined
    return { done: true, result: buildProbeSuccessResult({ latencyMs, trace, cnLeak }) }
  }
  await response.body?.cancel().catch(() => undefined)
  return { done: false, error: `Proxy probe returned HTTP ${response.status}` }
}

async function runFailFastCheck(
  proxyUrl: string | undefined,
  timeoutMs: number,
  opts?: ProxyProbeOptions
): Promise<ProxyProbeResult | null> {
  if (!opts?.failFast || !proxyUrl) return null
  const reachable = await checkProxyReachable(proxyUrl, {
    timeoutMs,
    relayProxyUrl: opts.relayProxyUrl,
    fetchImpl: opts.fetchImpl
  })
  if (reachable.ok) return null
  return { ok: false, error: reachable.error ?? 'Proxy connection failed', checkedAt: Date.now() }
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
  const relayActive = Boolean(
    proxyUrl ? resolveChainedRelayUrl(proxyUrl, opts?.relayProxyUrl) : undefined
  )
  const fetcher = createProbeFetcher(opts)

  let lastError = 'Proxy connection failed'
  const probeStartedAt = Date.now()
  const failed = async (): Promise<ProxyProbeResult> => ({
    ok: false,
    error: (await readCoreDialError(proxyUrl, probeStartedAt)) ?? lastError,
    checkedAt: Date.now()
  })

  const fastFail = await runFailFastCheck(proxyUrl, timeoutMs, opts)
  if (fastFail) return fastFail

  for (const targetUrl of targets) {
    try {
      const outcome = await probeSingleTarget({ proxyUrl, targetUrl, timeoutMs, fetcher, opts })
      if (outcome.done) return outcome.result
      lastError = outcome.error
    } catch (err) {
      lastError = formatProxyProbeError(err, timeoutMs, relayActive)
      if (isFatalProxyFailure(err)) return await failed()
    }
  }

  return await failed()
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
