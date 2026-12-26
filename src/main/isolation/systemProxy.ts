/**
 * OS / Electron system proxy detection and Mainland China relay proxy resolution.
 *
 * Uses Electron's `session.defaultSession.resolveProxy(...)` when running inside
 * Electron (detects Windows WinINet / macOS System Configuration / Clash / v2rayN
 * system proxy settings), with fallback to standard proxy environment variables.
 */

import * as electron from 'electron'
import { normalizeProxyUrl, sanitizeProxyEndpoint } from '@shared/proxyUrl'
import type { IsolationSettings, SystemProxyDetectionResult } from '@shared/types'

const PROBE_ORIGIN = 'https://www.cloudflare.com'

const PROXY_ENV_KEYS = [
  'HTTPS_PROXY',
  'https_proxy',
  'HTTP_PROXY',
  'http_proxy',
  'ALL_PROXY',
  'all_proxy'
] as const

/**
 * Parse a Chromium / PAC proxy resolution string such as:
 * - `PROXY 127.0.0.1:7890; DIRECT`
 * - `HTTPS proxy.example.com:443`
 * - `SOCKS5 127.0.0.1:7891`
 * - `SOCKS 127.0.0.1:1080`
 * - `DIRECT`
 */
export function parsePacProxyString(raw: string | undefined | null): string | undefined {
  if (!raw?.trim()) return undefined
  const directives = raw
    .split(';')
    .map((part) => part.trim())
    .filter(Boolean)

  for (const directive of directives) {
    if (/^DIRECT$/i.test(directive)) continue
    const match = /^(PROXY|HTTP|HTTPS|SOCKS5H|SOCKS5|SOCKS)\s+(.+)$/i.exec(directive)
    if (!match) continue
    const kind = match[1]!.toUpperCase()
    const hostPort = match[2]!.trim()
    const scheme =
      kind === 'HTTPS'
        ? 'https'
        : kind === 'SOCKS5H' || kind === 'SOCKS5' || kind === 'SOCKS'
          ? 'socks5h'
          : 'http'
    const normalized = normalizeProxyUrl(`${scheme}://${hostPort}`)
    if (normalized) return normalized
  }

  return undefined
}

export function detectEnvProxy(env: NodeJS.ProcessEnv = process.env): string | undefined {
  for (const key of PROXY_ENV_KEYS) {
    const value = env[key]?.trim()
    if (!value) continue
    const normalized = normalizeProxyUrl(value)
    if (normalized) return normalized
  }
  return undefined
}

export interface DetectSystemProxyOptions {
  targetUrl?: string
  env?: NodeJS.ProcessEnv
  resolveElectronProxy?: (url: string) => Promise<string>
}

export async function detectSystemProxy(
  opts?: DetectSystemProxyOptions
): Promise<SystemProxyDetectionResult> {
  const targetUrl = opts?.targetUrl ?? PROBE_ORIGIN

  let rawElectron: string | undefined
  try {
    if (opts?.resolveElectronProxy) {
      rawElectron = await opts.resolveElectronProxy(targetUrl)
    } else if (
      electron?.app &&
      typeof electron.app.isReady === 'function' &&
      electron.app.isReady() &&
      electron.session?.defaultSession &&
      typeof electron.session.defaultSession.resolveProxy === 'function'
    ) {
      rawElectron = await electron.session.defaultSession.resolveProxy(targetUrl)
    }
  } catch {
    rawElectron = undefined
  }

  const electronProxy = parsePacProxyString(rawElectron)
  if (electronProxy) {
    return {
      detected: true,
      proxyUrl: electronProxy,
      raw: rawElectron,
      source: 'electron',
      message: `已检测到系统代理：${sanitizeProxyEndpoint(electronProxy) ?? electronProxy}`
    }
  }

  const envProxy = detectEnvProxy(opts?.env)
  if (envProxy) {
    return {
      detected: true,
      proxyUrl: envProxy,
      source: 'env',
      message: `已从环境变量检测到代理：${sanitizeProxyEndpoint(envProxy) ?? envProxy}`
    }
  }

  return {
    detected: false,
    raw: rawElectron,
    source: 'none',
    message:
      '未检测到系统代理（如使用 Clash / v2rayN，请开启系统代理或手动填写本地端口如 http://127.0.0.1:7890）'
  }
}

/**
 * Resolve the configured Mainland relay proxy URL from isolation settings.
 * Fail-closed: if `relayProxyEnabled` is true and `relayProxyUrl` is missing or invalid,
 * throws an error so the caller blocks instead of silently bypassing the relay.
 */
export function resolveConfiguredRelayProxy(
  isolation?: Pick<IsolationSettings, 'relayProxyEnabled' | 'relayProxyUrl'> | null
): string | undefined {
  if (!isolation?.relayProxyEnabled) return undefined
  const raw = isolation.relayProxyUrl?.trim()
  if (!raw) {
    throw new Error('已启用大陆前置中转代理，但未填写中转代理地址（例如 http://127.0.0.1:7890）')
  }
  const normalized = normalizeProxyUrl(raw)
  if (!normalized) {
    throw new Error('前置中转代理地址格式无效，请填写 http://、https:// 或 socks5:// host:port')
  }
  return normalized
}
