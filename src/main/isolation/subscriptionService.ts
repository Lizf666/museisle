/**
 * Subscription preview, batch CN-leak ("送中") checking, and selective import service.
 *
 * Security & privacy design:
 * - Raw subscription URLs and sensitive node secrets (passwords, UUIDs, OpenVPN certs/keys)
 *   stay strictly inside the main process; renderer only receives redacted node summaries
 *   keyed by ephemeral `sessionId` + `tempId`.
 * - Imported core-managed nodes are encrypted via Electron `safeStorage` (`SecretStore`).
 */

import { randomUUID } from 'node:crypto'
import * as net from 'node:net'
import {
  buildProxyUrl,
  isLoopbackProxyUrl,
  normalizeProxyUrl,
  proxyEndpointIdentity
} from '@shared/proxyUrl'
import type {
  ProxyProbeResult,
  ProxySlot,
  SubscriptionCheckInput,
  SubscriptionCheckResult,
  SubscriptionImportInput,
  SubscriptionImportResult,
  SubscriptionPreviewInput,
  SubscriptionPreviewResult
} from '@shared/types'
import type { AppStore } from '../store/appStore'
import type { SecretStore } from '../store/secretStore'
import { resolveOutboundBypassInterface } from './networkInterface'
import type { ProxyCoreManager } from './proxyCoreManager'
import { probeProxyUrl, runWithConcurrency } from './proxyHealthCheck'
import { directFetch, directFetchWithDoH, proxyFetch } from './proxyTransport'
import { buildMihomoNodeFromStandardUrl } from './slotResolver'
import {
  isLikelySubscriptionHttpUrl,
  parseSubscriptionContent,
  toNodeSummary,
  type ParsedProxyNode
} from './subscriptionParser'
import { detectSystemProxy, resolveConfiguredRelayProxy } from './systemProxy'

const MAX_PREVIEW_SESSIONS = 10
const SESSION_TTL_MS = 30 * 60 * 1000
const FETCH_USER_AGENTS = ['clash.meta/1.19.36', 'ClashForAndroid/2.5.12'] as const
const COMMON_LOCAL_PROXY_PORTS = [7897, 7890, 7891, 6152, 10809, 10808] as const

interface PreviewSession {
  id: string
  sourceType: SubscriptionPreviewResult['sourceType']
  sourceLabel?: string
  nodes: ParsedProxyNode[]
  probes: Map<string, ProxyProbeResult>
  warnings: string[]
  createdAt: number
}

export interface SubscriptionFetchFallbackResolvers {
  directFetch?: (url: string, init?: RequestInit) => Promise<Response>
  dohFetch?: (url: string, init?: RequestInit) => Promise<Response>
  detectSystemProxy?: (url: string) => Promise<string | undefined>
  probeLocalProxyUrls?: () => Promise<string[]>
}

export interface SubscriptionServiceOptions {
  appStore: AppStore
  secretStore: SecretStore
  coreManager: ProxyCoreManager
  fetchImpl?: (proxyUrl: string | undefined, url: string, init?: RequestInit) => Promise<Response>
  fallbackResolvers?: SubscriptionFetchFallbackResolvers
}

function safeHostnameLabel(rawUrl: string): string | undefined {
  try {
    const u = new URL(rawUrl)
    return u.hostname || undefined
  } catch {
    return undefined
  }
}

async function probeOpenLoopbackProxyUrls(
  ports: readonly number[] = COMMON_LOCAL_PROXY_PORTS,
  timeoutMs = 180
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

export class SubscriptionService {
  private readonly appStore: AppStore
  private readonly secretStore: SecretStore
  private readonly coreManager: ProxyCoreManager
  private readonly fetchImpl?: SubscriptionServiceOptions['fetchImpl']
  private readonly fallbackResolvers?: SubscriptionFetchFallbackResolvers
  private readonly sessions = new Map<string, PreviewSession>()

  constructor(opts: SubscriptionServiceOptions) {
    this.appStore = opts.appStore
    this.secretStore = opts.secretStore
    this.coreManager = opts.coreManager
    this.fetchImpl = opts.fetchImpl
    this.fallbackResolvers = opts.fallbackResolvers
  }

  private pruneSessions(): void {
    const now = Date.now()
    for (const [id, sess] of this.sessions.entries()) {
      if (now - sess.createdAt > SESSION_TTL_MS) {
        this.sessions.delete(id)
      }
    }
    while (this.sessions.size >= MAX_PREVIEW_SESSIONS) {
      const oldest = this.sessions.keys().next().value
      if (!oldest) break
      this.sessions.delete(oldest)
    }
  }

  private async tryFetchWithTransport(
    doFetch: (init: RequestInit) => Promise<Response>
  ): Promise<{ text?: string; reachedServer: boolean; error?: string }> {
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
          signal: AbortSignal.timeout(15_000)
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

  private async fetchSubscriptionText(
    rawUrl: string,
    fetchProxyUrl?: string
  ): Promise<string> {
    let parsedUrl: URL
    try {
      parsedUrl = new URL(rawUrl.trim())
    } catch {
      throw new Error('订阅链接格式无效，请输入完整的 http:// 或 https:// 地址')
    }
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
      throw new Error(`不支持的订阅链接协议: ${parsedUrl.protocol}`)
    }

    let effectiveProxy: string | undefined
    if (fetchProxyUrl?.trim()) {
      const normalized = normalizeProxyUrl(fetchProxyUrl)
      if (!normalized) {
        throw new Error('拉取订阅所使用的代理地址格式无效')
      }
      effectiveProxy = normalized
    } else {
      try {
        effectiveProxy = resolveConfiguredRelayProxy(this.appStore.getSettings().isolation)
      } catch {
        effectiveProxy = undefined
      }
    }

    const urlStr = parsedUrl.toString()
    const baseFetcher =
      this.fetchImpl ??
      ((proxyUrl: string | undefined, url: string, init?: RequestInit) =>
        proxyFetch(proxyUrl, url, init))

    // Explicit proxy configured (fail-closed: never bypass user-specified proxy).
    if (effectiveProxy) {
      const attempt = await this.tryFetchWithTransport((init) =>
        baseFetcher(effectiveProxy, urlStr, init)
      )
      if (attempt.text !== undefined) return attempt.text
      throw new Error(attempt.error ?? '拉取订阅失败')
    }

    // Stage 1: Electron system-aware fetch (or test-injected fetchImpl).
    const stage1 = await this.tryFetchWithTransport((init) => baseFetcher(undefined, urlStr, init))
    if (stage1.text !== undefined) return stage1.text

    // Keep deterministic behavior in unit tests that mock `fetchImpl` without configuring fallbacks.
    if (this.fetchImpl && !this.fallbackResolvers) {
      throw new Error(stage1.error ?? '拉取订阅失败')
    }

    let primaryError = stage1.error ?? '拉取订阅失败'
    let serverError = stage1.reachedServer ? stage1.error : undefined

    // Stage 2: Direct Node/undici fetch (bypasses Electron Chromium AsyncDNS issues).
    const directFn =
      this.fallbackResolvers?.directFetch ?? ((u: string, init?: RequestInit) => directFetch(u, init))
    const stage2 = await this.tryFetchWithTransport((init) => directFn(urlStr, init))
    if (stage2.text !== undefined) return stage2.text
    if (stage2.reachedServer && stage2.error) serverError = stage2.error

    // Stage 3: Literal-IP DoH (223.5.5.5 / 1.1.1.1) + SNI direct connect
    // (bypasses ISP DNS poisoning and host Clash TUN Fake-IP 198.18.0.0/15 failures).
    const dohFn =
      this.fallbackResolvers?.dohFetch ??
      ((u: string, init?: RequestInit) => directFetchWithDoH(u, init))
    const stage3 = await this.tryFetchWithTransport((init) => dohFn(urlStr, init))
    if (stage3.text !== undefined) return stage3.text
    if (stage3.reachedServer && stage3.error) serverError = stage3.error

    // Stage 4: Auto-detected OS/env system proxy.
    const triedProxies = new Set<string>()
    const detectSysProxy =
      this.fallbackResolvers?.detectSystemProxy ??
      (async (u: string) => {
        const res = await detectSystemProxy({ targetUrl: u }).catch(() => undefined)
        return res?.detected ? res.proxyUrl : undefined
      })
    const sysProxy = await detectSysProxy(urlStr).catch(() => undefined)
    if (sysProxy) {
      triedProxies.add(sysProxy)
      const stage4 = await this.tryFetchWithTransport((init) => baseFetcher(sysProxy, urlStr, init))
      if (stage4.text !== undefined) return stage4.text
      if (stage4.reachedServer && stage4.error) serverError = stage4.error
    }

    // Stage 5: Last-resort probe of common local Clash/Surge/v2rayN mixed ports on 127.0.0.1
    // (helps when host Clash Verge is in TUN-only mode with System Proxy disabled).
    const probeLocalProxies =
      this.fallbackResolvers?.probeLocalProxyUrls ?? (() => probeOpenLoopbackProxyUrls())
    const localProxyUrls = await probeLocalProxies().catch(() => [])
    for (const localProxyUrl of localProxyUrls) {
      if (triedProxies.has(localProxyUrl)) continue
      triedProxies.add(localProxyUrl)
      const stage5 = await this.tryFetchWithTransport((init) =>
        baseFetcher(localProxyUrl, urlStr, init)
      )
      if (stage5.text !== undefined) return stage5.text
      if (stage5.reachedServer && stage5.error) serverError = stage5.error
    }

    if (serverError) {
      throw new Error(serverError)
    }
    if (!primaryError) {
      primaryError = '拉取订阅失败'
    }
    throw new Error(
      `${primaryError}（已自动尝试直连、DoH 解析与本机代理；若需走特定代理拉取，可在下方「拉取订阅时临时走代理」填入端口，或先在浏览器下载 YAML 后通过「本地文件」导入）`
    )
  }

  async preview(input: SubscriptionPreviewInput): Promise<SubscriptionPreviewResult> {
    this.pruneSessions()

    let url = input.url?.trim() || ''
    const rawContent = input.rawContent?.trim() || ''
    if (!url && !rawContent) {
      throw new Error('请填写订阅链接、选择本地 YAML/OVPN 文件或粘贴节点内容')
    }

    // Auto-detect a single subscription URL pasted into the raw-text tab and fetch it properly.
    if (!url && rawContent && !/[\r\n]/.test(rawContent) && isLikelySubscriptionHttpUrl(rawContent)) {
      url = rawContent
    }

    let payloadText = rawContent
    let sourceLabel = input.sourceLabel?.trim() || undefined
    let sourceType: SubscriptionPreviewResult['sourceType'] = 'uri_list'

    if (url) {
      payloadText = await this.fetchSubscriptionText(url, input.fetchProxyUrl)
      sourceLabel = sourceLabel || safeHostnameLabel(url)
      sourceType = 'url'
    }

    const parsed = parseSubscriptionContent(payloadText, { sourceLabel })
    if (!url) {
      sourceType = parsed.sourceType
    }

    const sessionId = `subsess_${randomUUID().slice(0, 12)}`
    const session: PreviewSession = {
      id: sessionId,
      sourceType,
      sourceLabel,
      nodes: parsed.nodes,
      probes: new Map(),
      warnings: parsed.warnings,
      createdAt: Date.now()
    }
    this.sessions.set(sessionId, session)

    const supportedCount = parsed.nodes.filter((n) => n.supported).length
    const unsupportedCount = parsed.nodes.length - supportedCount

    return {
      sessionId,
      sourceType,
      sourceLabel,
      totalParsed: parsed.nodes.length,
      supportedCount,
      unsupportedCount,
      nodes: parsed.nodes.map((node) => toNodeSummary(node)),
      warnings: parsed.warnings
    }
  }

  async check(input: SubscriptionCheckInput): Promise<SubscriptionCheckResult> {
    const session = this.sessions.get(input.sessionId)
    if (!session) {
      throw new Error('订阅预览会话已过期，请重新解析订阅链接或文件')
    }

    const selectedSet = input.tempIds?.length ? new Set(input.tempIds) : null
    const targets = session.nodes.filter(
      (node) => node.supported && (!selectedSet || selectedSet.has(node.tempId))
    )

    const checkCnLeak = input.checkCnLeak !== false
    const concurrency = Math.max(1, Math.min(10, Math.round(input.concurrency ?? 5)))
    const timeoutMs = Math.max(2_000, Math.min(30_000, Math.round(input.timeoutMs ?? 12_000)))
    const cnLeakTimeoutMs = Math.max(timeoutMs, 20_000)

    const isolation = this.appStore.getSettings().isolation
    let relayProxyUrl: string | undefined
    try {
      relayProxyUrl = resolveConfiguredRelayProxy(isolation)
    } catch {
      relayProxyUrl = undefined
    }
    const chainCoreThroughRelay = Boolean(isolation.chainCoreThroughRelay && relayProxyUrl)
    const coreOutboundInterface = await resolveOutboundBypassInterface({
      bypassHostTun: isolation.bypassHostTun,
      bypassTunInterface: isolation.bypassTunInterface,
      chainThroughRelay: chainCoreThroughRelay
    })

    const coreTargets = targets.filter((n) => n.coreManaged && n.coreNode)
    const standardTargets = targets.filter((n) => !n.coreManaged && n.standardCreds)

    const results: Record<string, ProxyProbeResult> = {}

    // 1. Probe standard HTTP/HTTPS/SOCKS5 nodes (using Mihomo + physical interface bypass when enabled & available).
    if (standardTargets.length > 0) {
      const canBypassStdViaCore =
        !this.fetchImpl &&
        isolation.bypassHostTun !== false &&
        !relayProxyUrl &&
        Boolean(this.coreManager.resolveCoreBinary())
      const stdOutboundInterface = canBypassStdViaCore
        ? await resolveOutboundBypassInterface({
            bypassHostTun: isolation.bypassHostTun,
            bypassTunInterface: isolation.bypassTunInterface,
            chainThroughRelay: false
          })
        : undefined

      const directStandardNodes: Array<{ node: ParsedProxyNode; url: string | null }> = []
      const tunBypassStandardNodes: Array<{
        node: ParsedProxyNode
        coreNode: Record<string, unknown>
      }> = []

      for (const node of standardTargets) {
        const url = normalizeProxyUrl(buildProxyUrl(node.standardCreds!))
        if (url && stdOutboundInterface && !isLoopbackProxyUrl(url)) {
          const stdCoreNode = buildMihomoNodeFromStandardUrl(node.tempId, url)
          if (stdCoreNode) {
            tunBypassStandardNodes.push({ node, coreNode: stdCoreNode })
            continue
          }
        }
        directStandardNodes.push({ node, url })
      }

      if (directStandardNodes.length > 0) {
        await runWithConcurrency(
          directStandardNodes,
          async ({ node, url }) => {
            const probe: ProxyProbeResult = url
              ? await probeProxyUrl(url, {
                  relayProxyUrl,
                  checkCnLeak,
                  timeoutMs,
                  cnLeakTimeoutMs,
                  fetchImpl: this.fetchImpl
                })
              : { ok: false, error: '无效的代理地址', checkedAt: Date.now() }
            results[node.tempId] = probe
            session.probes.set(node.tempId, probe)
          },
          concurrency
        )
      }

      if (tunBypassStandardNodes.length > 0) {
        await this.coreManager.withTempListeners(
          tunBypassStandardNodes.map((item) => ({ key: item.node.tempId, node: item.coreNode })),
          async (localUrlByKey, startupErrorByKey) => {
            await runWithConcurrency(
              tunBypassStandardNodes,
              async ({ node }) => {
                const localUrl = localUrlByKey.get(node.tempId)
                const startupErr = startupErrorByKey.get(node.tempId)
                const probe: ProxyProbeResult = localUrl
                  ? await probeProxyUrl(localUrl, {
                      checkCnLeak,
                      timeoutMs,
                      cnLeakTimeoutMs
                    })
                  : {
                      ok: false,
                      error: startupErr || '未能分配本地核心监听端口',
                      checkedAt: Date.now()
                    }
                results[node.tempId] = probe
                session.probes.set(node.tempId, probe)
              },
              concurrency
            )
          },
          { outboundInterface: stdOutboundInterface }
        )
      }
    }

    // 2. Probe core-managed nodes via temporary shared `mihomo` listeners.
    if (coreTargets.length > 0) {
      await this.coreManager.withTempListeners(
        coreTargets.map((n) => ({ key: n.tempId, node: n.coreNode! })),
        async (localUrlByKey, startupErrorByKey) => {
          await runWithConcurrency(
            coreTargets,
            async (node) => {
              const localUrl = localUrlByKey.get(node.tempId)
              const startupErr = startupErrorByKey.get(node.tempId)
              const probe: ProxyProbeResult = localUrl
                ? await probeProxyUrl(localUrl, {
                    checkCnLeak,
                    timeoutMs,
                    cnLeakTimeoutMs,
                    fetchImpl: this.fetchImpl
                  })
                : {
                    ok: false,
                    error: startupErr || '未能分配本地核心监听端口',
                    checkedAt: Date.now()
                  }
              results[node.tempId] = probe
              session.probes.set(node.tempId, probe)
            },
            concurrency
          )
        },
        {
          relayProxyUrl,
          chainThroughRelay: chainCoreThroughRelay,
          outboundInterface: coreOutboundInterface
        }
      )
    }

    let reachableCount = 0
    let cleanCount = 0
    let cnLeakedCount = 0
    let unknownCnCount = 0
    for (const probe of Object.values(results)) {
      if (!probe.ok) continue
      reachableCount += 1
      if (probe.cnLeakStatus === 'clean') cleanCount += 1
      else if (probe.cnLeakStatus === 'cn_leaked') cnLeakedCount += 1
      else unknownCnCount += 1
    }

    return {
      sessionId: session.id,
      checkedCount: targets.length,
      reachableCount,
      cleanCount,
      cnLeakedCount,
      unknownCnCount,
      results
    }
  }

  async importSelected(input: SubscriptionImportInput): Promise<SubscriptionImportResult> {
    const session = this.sessions.get(input.sessionId)
    if (!session) {
      throw new Error('订阅预览会话已过期，请重新解析订阅链接或文件')
    }

    const selectedSet = input.tempIds?.length ? new Set(input.tempIds) : null
    let candidates = session.nodes.filter(
      (node) => node.supported && (!selectedSet || selectedSet.has(node.tempId))
    )

    let skippedCnLeaked = 0
    if (input.excludeCnLeaked) {
      const filtered: ParsedProxyNode[] = []
      for (const node of candidates) {
        const probe = session.probes.get(node.tempId)
        if (probe?.cnLeakStatus === 'cn_leaked') {
          skippedCnLeaked += 1
          continue
        }
        filtered.push(node)
      }
      candidates = filtered
    }

    if (input.onlyReachable) {
      candidates = candidates.filter((node) => session.probes.get(node.tempId)?.ok === true)
    }

    const entries: Parameters<AppStore['addProxySlots']>[0] = []
    const secretPayloadByIdentity = new Map<string, string>()

    for (const node of candidates) {
      const probe = session.probes.get(node.tempId)
      const probeMeta = probe
        ? {
            lastExitIp: probe.exitIp,
            lastCountry: probe.country,
            lastLatencyMs: probe.latencyMs,
            lastCheckedAt: probe.checkedAt,
            lastError: probe.ok ? undefined : probe.error,
            lastCnLeakStatus: probe.cnLeakStatus,
            lastIgCountryCode: probe.igCountryCode,
            lastCnLeakError: probe.cnLeakError,
            lastCnLeakCheckedAt: probe.cnLeakStatus ? probe.checkedAt : undefined
          }
        : undefined

      if (node.coreManaged && node.coreNode) {
        entries.push({
          creds: {
            scheme: 'socks5h',
            host: node.host,
            port: node.port,
            password: 'core'
          },
          label: node.name,
          protocol: node.protocol,
          coreManaged: true,
          protocolDetail: node.protocolDetail,
          sourceLabel: session.sourceLabel,
          nodeFingerprint: node.nodeFingerprint,
          ...probeMeta
        })
        secretPayloadByIdentity.set(
          node.nodeFingerprint,
          JSON.stringify({ coreNode: node.coreNode })
        )
      } else if (node.standardCreds) {
        const idKey = proxyEndpointIdentity(node.standardCreds)
        entries.push({
          creds: node.standardCreds,
          label: node.name,
          protocol: node.standardCreds.scheme,
          coreManaged: false,
          sourceLabel: session.sourceLabel,
          nodeFingerprint: idKey,
          ...probeMeta
        })
        if (node.standardCreds.password) {
          secretPayloadByIdentity.set(idKey, node.standardCreds.password)
        }
      }
    }

    const res = await this.appStore.addProxySlots(entries)

    const persistedSecretRefs: string[] = []
    try {
      for (const slot of res.added) {
        const lookupKey = slot.nodeFingerprint || proxyEndpointIdentity(slot)
        const payload = secretPayloadByIdentity.get(lookupKey)
        if (payload) {
          const secretRef = `proxy.${slot.id}`
          await this.secretStore.setSecret(secretRef, payload)
          persistedSecretRefs.push(secretRef)
          await this.appStore.updateProxySlot(slot.id, { secretRef })
        }
      }
    } catch (err) {
      for (const slot of res.added) {
        await this.appStore.removeProxySlot(slot.id).catch(() => undefined)
      }
      for (const ref of persistedSecretRefs) {
        await this.secretStore.deleteSecret(ref).catch(() => undefined)
      }
      throw new Error(
        `加密保存节点凭据失败，已回滚本次导入：${err instanceof Error ? err.message : String(err)}`
      )
    }

    const items: ProxySlot[] = this.appStore.listProxySlots()
    return {
      added: res.added.length,
      skippedDuplicates: Math.max(0, candidates.length - res.added.length),
      skippedCnLeaked,
      total: items.length,
      items
    }
  }
}
