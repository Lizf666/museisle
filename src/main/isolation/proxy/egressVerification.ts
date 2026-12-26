/**
 * Pre-launch anti-chain-ban egress verification gate.
 *
 * Verifies real proxy egress IP, optional Instagram CN-leak ("送中") gate, direct-IP match guard,
 * and cross-account exit IP sharing limits before loading any account webview.
 *
 * Responsibility: validate account egress safety and detect IP collisions before page load
 * Features: Fail-Closed proxy isolation, CN-leak interception, IP collision check
 * Depends on: proxyIpUsage, proxyPool, proxyUrl, proxyProbe
 */

import { detectExitIpCollision, type ExitIpRecord } from '@shared/proxyIpUsage'
import {
  clampMaxAccountsPerProxy,
  DEFAULT_MAX_ACCOUNTS_PER_PROXY,
  UNLIMITED_ACCOUNTS_PER_PROXY
} from '@shared/proxyPool'
import { isLoopbackProxyUrl } from '@shared/proxyUrl'
import type { ExitIpCollisionCheck, MuseAccount, ProxyProbeResult } from '@shared/types'
import {
  getDirectExitIp,
  NODE_CONNECT_TIMEOUT_MS,
  probeProxyUrl,
  type ProxyProbeOptions
} from './proxyProbe'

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

function handleMissingExitIp(
  probe: ProxyProbeResult,
  maxAccountsPerProxy: number | undefined,
  shouldEnforceDirectIpMatch: boolean
): AccountEgressVerification {
  const hasSharingLimit =
    clampMaxAccountsPerProxy(maxAccountsPerProxy, DEFAULT_MAX_ACCOUNTS_PER_PROXY) !==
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

async function resolveOptionalDirectExitIp(
  params: VerifyAccountEgressParams,
  shouldEnforceDirectIpMatch: boolean
): Promise<string | undefined> {
  if (!shouldEnforceDirectIpMatch) return undefined
  if (params.directExitIp) return params.directExitIp
  if (!params.enforceExitIpCheck || params.checkDirectIp === false) return undefined
  return getDirectExitIp({
    ...params.probeOptions,
    relayProxyUrl: undefined,
    checkCnLeak: false
  }).catch(() => undefined)
}

function collectOtherExitIpRecords(
  accountId: string,
  otherAccounts: readonly MuseAccount[]
): ExitIpRecord[] {
  return otherAccounts
    .filter((other) => other.id !== accountId && Boolean(other.lastVerifiedExitIp))
    .map((other) => ({
      accountId: other.id,
      accountName: other.name,
      exitIp: other.lastVerifiedExitIp,
      proxySlotId: other.proxySlotId
    }))
}

function buildCnLeakBlockedResult(probe: ProxyProbeResult): AccountEgressVerification {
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

async function verifyExitIpPolicy(
  params: VerifyAccountEgressParams,
  probe: ProxyProbeResult
): Promise<AccountEgressVerification> {
  const { account, proxyUrl, otherAccounts, enforceExitIpCheck } = params
  const skipDirectIpDueToLoopback = !params.isManagedCoreTunnel && isLoopbackProxyUrl(proxyUrl)
  const shouldEnforceDirectIpMatch =
    params.blockDirectIpMatch !== false && account.strictProxyOnly && !skipDirectIpDueToLoopback

  // The node works but blocks every IP lookup site: only refuse it when a rule has to compare the exit IP.
  if (enforceExitIpCheck && !probe.exitIp) {
    return handleMissingExitIp(probe, params.maxAccountsPerProxy, shouldEnforceDirectIpMatch)
  }

  const directExitIp = await resolveOptionalDirectExitIp(params, shouldEnforceDirectIpMatch)
  if (!enforceExitIpCheck) {
    return {
      ok: true,
      probe,
      collision: { ok: true, exitIp: probe.exitIp, directExitIp },
      directExitIp,
      suggestedTimezone: probe.suggestedTimezone,
      suggestedLocale: probe.suggestedLocale
    }
  }

  const collision = detectExitIpCollision({
    accountId: account.id,
    proxySlotId: account.proxySlotId,
    exitIp: probe.exitIp,
    directExitIp: shouldEnforceDirectIpMatch ? directExitIp : undefined,
    otherAccounts: collectOtherExitIpRecords(account.id, otherAccounts),
    maxAccountsPerProxy: params.maxAccountsPerProxy
  })
  return {
    ok: collision.ok,
    probe,
    collision,
    directExitIp,
    suggestedTimezone: probe.suggestedTimezone,
    suggestedLocale: probe.suggestedLocale,
    ...(collision.ok ? {} : { error: collision.message ?? 'Exit IP verification blocked launch' })
  }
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
  const { account, proxyUrl } = params

  if (account.strictProxyOnly && !proxyUrl?.trim()) {
    const message = 'Strict proxy mode requires an assigned proxy; direct egress is blocked'
    return {
      ok: false,
      collision: { ok: false, reason: 'probe_failed', message },
      error: message
    }
  }

  const probe = await probeProxyUrl(proxyUrl, {
    timeoutMs: NODE_CONNECT_TIMEOUT_MS,
    ...params.probeOptions,
    relayProxyUrl: params.relayProxyUrl ?? params.probeOptions?.relayProxyUrl,
    checkCnLeak: Boolean(
      params.checkCnLeak || params.blockCnLeakedProxy || params.probeOptions?.checkCnLeak
    )
  })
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
    return buildCnLeakBlockedResult(probe)
  }

  return verifyExitIpPolicy(params, probe)
}
