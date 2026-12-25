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
import { buildProxyUrl, normalizeProxyUrl, proxyEndpointIdentity } from '@shared/proxyUrl'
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
import type { ProxyCoreManager } from './proxyCoreManager'
import { probeProxyUrl, runWithConcurrency } from './proxyHealthCheck'
import { proxyFetch } from './proxyTransport'
import {
  parseSubscriptionContent,
  toNodeSummary,
  type ParsedProxyNode
} from './subscriptionParser'
import { resolveConfiguredRelayProxy } from './systemProxy'

const MAX_PREVIEW_SESSIONS = 10
const SESSION_TTL_MS = 30 * 60 * 1000
const FETCH_USER_AGENTS = ['clash.meta/1.19.36', 'ClashForAndroid/2.5.12'] as const

interface PreviewSession {
  id: string
  sourceType: SubscriptionPreviewResult['sourceType']
  sourceLabel?: string
  nodes: ParsedProxyNode[]
  probes: Map<string, ProxyProbeResult>
  warnings: string[]
  createdAt: number
}

export interface SubscriptionServiceOptions {
  appStore: AppStore
  secretStore: SecretStore
  coreManager: ProxyCoreManager
  fetchImpl?: (proxyUrl: string | undefined, url: string, init?: RequestInit) => Promise<Response>
}

function safeHostnameLabel(rawUrl: string): string | undefined {
  try {
    const u = new URL(rawUrl)
    return u.hostname || undefined
  } catch {
    return undefined
  }
}

export class SubscriptionService {
  private readonly appStore: AppStore
  private readonly secretStore: SecretStore
  private readonly coreManager: ProxyCoreManager
  private readonly fetchImpl?: SubscriptionServiceOptions['fetchImpl']
  private readonly sessions = new Map<string, PreviewSession>()

  constructor(opts: SubscriptionServiceOptions) {
    this.appStore = opts.appStore
    this.secretStore = opts.secretStore
    this.coreManager = opts.coreManager
    this.fetchImpl = opts.fetchImpl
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

    const fetcher =
      this.fetchImpl ??
      ((proxyUrl: string | undefined, url: string, init?: RequestInit) =>
        proxyFetch(proxyUrl, url, init))

    let lastError = '拉取订阅失败'
    for (const ua of FETCH_USER_AGENTS) {
      try {
        const res = await fetcher(effectiveProxy, parsedUrl.toString(), {
          method: 'GET',
          redirect: 'follow',
          headers: {
            'User-Agent': ua,
            Accept: 'text/yaml, text/plain, */*;q=0.8',
            'Cache-Control': 'no-cache'
          },
          signal: AbortSignal.timeout(20_000)
        })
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
        return text
      } catch (err) {
        lastError = `拉取订阅失败：${err instanceof Error ? err.message : String(err)}`
      }
    }

    throw new Error(lastError)
  }

  async preview(input: SubscriptionPreviewInput): Promise<SubscriptionPreviewResult> {
    this.pruneSessions()

    const url = input.url?.trim()
    const rawContent = input.rawContent?.trim()
    if (!url && !rawContent) {
      throw new Error('请填写订阅链接、选择本地 YAML/OVPN 文件或粘贴节点内容')
    }

    let payloadText = rawContent ?? ''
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

    const coreTargets = targets.filter((n) => n.coreManaged && n.coreNode)
    const standardTargets = targets.filter((n) => !n.coreManaged && n.standardCreds)

    const results: Record<string, ProxyProbeResult> = {}

    // 1. Probe standard HTTP/HTTPS/SOCKS5 nodes directly (no core process needed).
    if (standardTargets.length > 0) {
      await runWithConcurrency(
        standardTargets,
        async (node) => {
          const url = normalizeProxyUrl(buildProxyUrl(node.standardCreds!))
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
          chainThroughRelay: chainCoreThroughRelay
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
