/**
 * Multi-stage remote subscription fetcher with DoH, system proxy, and local loopback fallbacks.
 *
 * Responsibility: fetch remote subscription text safely while respecting explicit proxy settings (fail-closed)
 * Features: subscription URL preview, one-click proxy pool refresh
 * Depends on: node:net, proxyUrl (normalization), proxyTransport, systemProxy
 */

import * as net from 'node:net'
import { normalizeProxyUrl } from '@shared/proxyUrl'
import type { IsolationSettings } from '@shared/types'
import { directFetch, directFetchWithDoH, proxyFetch } from '../proxy/proxyTransport'
import { detectSystemProxy, resolveConfiguredRelayProxy } from '../proxy/systemProxy'

const FETCH_TIMEOUT_MS = 15_000
const LOOPBACK_PROBE_TIMEOUT_MS = 180
const FETCH_USER_AGENTS = ['clash.meta/1.19.36', 'ClashForAndroid/2.5.12'] as const
const COMMON_LOCAL_PROXY_PORTS = [7897, 7890, 7891, 6152, 10809, 10808] as const

export interface SubscriptionFetchFallbackResolvers {
  directFetch?: (url: string, init?: RequestInit) => Promise<Response>
  dohFetch?: (url: string, init?: RequestInit) => Promise<Response>
  detectSystemProxy?: (url: string) => Promise<string | undefined>
  probeLocalProxyUrls?: () => Promise<string[]>
}

export type SubscriptionFetchFn = (
  proxyUrl: string | undefined,
  url: string,
  init?: RequestInit
) => Promise<Response>

interface FetchAttemptResult {
  text?: string
  reachedServer: boolean
  error?: string
}

export function safeHostnameLabel(rawUrl: string): string | undefined {
  try {
    const u = new URL(rawUrl)
    return u.hostname || undefined
  } catch {
    return undefined
  }
}

export async function probeOpenLoopbackProxyUrls(
  ports: readonly number[] = COMMON_LOCAL_PROXY_PORTS,
  timeoutMs = LOOPBACK_PROBE_TIMEOUT_MS
): Promise<string[]> {
  const results = await Promise.all(
    ports.map(
      (port) =>
        new Promise<string | null>((resolve) => {
          const sock = net.connect({ host: '127.0.0.1', port })
          let settled = false
          const finish = (ok: boolean): void => {
            if (settled) return
            settled = true
            sock.destroy()
            resolve(ok ? `http://127.0.0.1:${port}` : null)
          }
          sock.setTimeout(timeoutMs)
          sock.once('connect', () => finish(true))
          sock.once('timeout', () => finish(false))
          sock.once('error', () => finish(false))
        })
    )
  )
  return results.filter((u): u is string => u !== null)
}

async function tryFetchWithTransport(
  doFetch: (init: RequestInit) => Promise<Response>
): Promise<FetchAttemptResult> {
  let reachedServer = false
  let lastError = '拉取订阅失败'

  for (const ua of FETCH_USER_AGENTS) {
    try {
      const res = await doFetch({
        method: 'GET',
        redirect: 'follow',
        headers: {
          'User-Agent': ua,
          Accept: 'text/yaml, text/plain, */*;q=0.8',
          'Cache-Control': 'no-cache'
        },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
      })
      reachedServer = true
      if (!res.ok) {
        await res.body?.cancel().catch(() => undefined)
        lastError = `订阅服务器返回 HTTP ${res.status}`
        continue
      }
      const text = await res.text()
      if (!text.trim()) {
        lastError = '订阅内容为空'
        continue
      }
      return { text, reachedServer: true }
    } catch (err) {
      lastError = `拉取订阅失败：${err instanceof Error ? err.message : String(err)}`
      if (!reachedServer) {
        return { reachedServer: false, error: lastError }
      }
    }
  }

  return { reachedServer, error: lastError }
}

function parseSubscriptionHttpUrl(rawUrl: string): string {
  let parsedUrl: URL
  try {
    parsedUrl = new URL(rawUrl.trim())
  } catch {
    throw new Error('订阅链接格式无效，请输入完整的 http:// 或 https:// 地址')
  }
  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    throw new Error(`不支持的订阅链接协议: ${parsedUrl.protocol}`)
  }
  return parsedUrl.toString()
}

function resolveEffectiveFetchProxy(
  fetchProxyUrl: string | undefined,
  isolation: IsolationSettings
): string | undefined {
  if (fetchProxyUrl?.trim()) {
    const normalized = normalizeProxyUrl(fetchProxyUrl)
    if (!normalized) {
      throw new Error('拉取订阅所使用的代理地址格式无效')
    }
    return normalized
  }
  try {
    return resolveConfiguredRelayProxy(isolation)
  } catch {
    return undefined
  }
}

async function tryProxyCandidateList(params: {
  urlStr: string
  baseFetcher: SubscriptionFetchFn
  candidates: string[]
  recordServerErr: (res: FetchAttemptResult) => void
}): Promise<string | undefined> {
  const { urlStr, baseFetcher, candidates, recordServerErr } = params
  const tried = new Set<string>()
  for (const proxyUrl of candidates) {
    if (!proxyUrl || tried.has(proxyUrl)) continue
    tried.add(proxyUrl)
    const stage = await tryFetchWithTransport((init) => baseFetcher(proxyUrl, urlStr, init))
    if (stage.text !== undefined) return stage.text
    recordServerErr(stage)
  }
  return undefined
}

async function detectFallbackSystemProxy(
  urlStr: string,
  fallbackResolvers?: SubscriptionFetchFallbackResolvers
): Promise<string | undefined> {
  const detectSys =
    fallbackResolvers?.detectSystemProxy ??
    (async (u: string) => {
      const res = await detectSystemProxy({ targetUrl: u }).catch(() => undefined)
      return res?.detected ? res.proxyUrl : undefined
    })
  return detectSys(urlStr).catch(() => undefined)
}

async function tryFallbackFetchStages(params: {
  urlStr: string
  baseFetcher: SubscriptionFetchFn
  fallbackResolvers?: SubscriptionFetchFallbackResolvers
  initialServerError?: string
}): Promise<{ text?: string; serverError?: string }> {
  const { urlStr, baseFetcher, fallbackResolvers } = params
  let serverError = params.initialServerError
  const recordServerErr = (res: FetchAttemptResult): void => {
    if (res.reachedServer && res.error) serverError = res.error
  }

  const directFn =
    fallbackResolvers?.directFetch ?? ((u: string, init?: RequestInit) => directFetch(u, init))
  const stage2 = await tryFetchWithTransport((init) => directFn(urlStr, init))
  if (stage2.text !== undefined) return { text: stage2.text }
  recordServerErr(stage2)

  const dohFn =
    fallbackResolvers?.dohFetch ?? ((u: string, init?: RequestInit) => directFetchWithDoH(u, init))
  const stage3 = await tryFetchWithTransport((init) => dohFn(urlStr, init))
  if (stage3.text !== undefined) return { text: stage3.text }
  recordServerErr(stage3)

  const sysProxy = await detectFallbackSystemProxy(urlStr, fallbackResolvers)
  const viaSystemProxy = await tryProxyCandidateList({
    urlStr,
    baseFetcher,
    candidates: sysProxy ? [sysProxy] : [],
    recordServerErr
  })
  if (viaSystemProxy !== undefined) return { text: viaSystemProxy }

  const probeLocal = fallbackResolvers?.probeLocalProxyUrls ?? (() => probeOpenLoopbackProxyUrls())
  const localProxyUrls = await probeLocal().catch((): string[] => [])
  const viaLocalPort = await tryProxyCandidateList({
    urlStr,
    baseFetcher,
    candidates: localProxyUrls.filter((url) => url !== sysProxy),
    recordServerErr
  })
  return viaLocalPort !== undefined ? { text: viaLocalPort } : { serverError }
}

export async function fetchSubscriptionText(params: {
  rawUrl: string
  fetchProxyUrl?: string
  isolation: IsolationSettings
  fetchImpl?: SubscriptionFetchFn
  fallbackResolvers?: SubscriptionFetchFallbackResolvers
}): Promise<string> {
  const { rawUrl, fetchProxyUrl, isolation, fetchImpl, fallbackResolvers } = params
  const urlStr = parseSubscriptionHttpUrl(rawUrl)
  const effectiveProxy = resolveEffectiveFetchProxy(fetchProxyUrl, isolation)
  const baseFetcher: SubscriptionFetchFn =
    fetchImpl ?? ((proxyUrl, url, init) => proxyFetch(proxyUrl, url, init))

  if (effectiveProxy) {
    const attempt = await tryFetchWithTransport((init) => baseFetcher(effectiveProxy, urlStr, init))
    if (attempt.text !== undefined) return attempt.text
    throw new Error(attempt.error ?? '拉取订阅失败')
  }

  const stage1 = await tryFetchWithTransport((init) => baseFetcher(undefined, urlStr, init))
  if (stage1.text !== undefined) return stage1.text

  // Keep deterministic behavior in unit tests that mock `fetchImpl` without configuring fallbacks.
  if (fetchImpl && !fallbackResolvers) {
    throw new Error(stage1.error ?? '拉取订阅失败')
  }

  const fallback = await tryFallbackFetchStages({
    urlStr,
    baseFetcher,
    fallbackResolvers,
    initialServerError: stage1.reachedServer ? stage1.error : undefined
  })
  if (fallback.text !== undefined) return fallback.text
  if (fallback.serverError) throw new Error(fallback.serverError)

  const primaryError = stage1.error || '拉取订阅失败'
  throw new Error(
    `${primaryError}（已自动尝试直连、DoH 解析与本机代理；若需走特定代理拉取，可在下方「拉取订阅时临时走代理」填入端口，或先在浏览器下载 YAML 后通过「本地文件」导入）`
  )
}
